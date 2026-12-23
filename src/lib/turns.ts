/** The one Redis command it needs: store a value for `ms` and return the one before it. */
interface Swapper {
  set(key: string, value: string, px: 'PX', ms: number, get: 'GET'): Promise<string | null>;
}

/**
 * Lets the poller sets that watch the same date take turns.
 *
 * Two sets of pollers overlap. Each waits for its own answer, so they drift: at times both ask KTMB at the same
 * moment, and then the second one brings nothing new. Here each poll leaves a mark, and a poll that comes less than
 * half a beat after the OTHER set waits a little longer, until the two are about half a beat apart.
 *
 * It only ever waits longer, never shorter: KTMB gets a few calls less, not more.
 */
class Turns {
  #last?: number;
  /** Own time between two polls (ms), averaged over the last few. */
  #beat = 0;

  constructor(
    private readonly redis: Swapper,
    private readonly key: string,
    private readonly id: string,
    /** The normal pause between two polls (ms); an answer of KTMB may take up to a second on top. */
    private readonly pauseMs: number,
    private readonly now: () => number = () => Date.now(),
  ) {}

  /** Call once per poll, after its publish. Returns how much longer to wait (ms) before the next one; 0 when nothing is known. */
  async extraWait(): Promise<number> {
    const now = this.now();
    if (this.#last !== undefined) {
      const gap = now - this.#last;
      // a long gap (KTMB stood still, polls failed, the clock moved) counts as two beats at most: otherwise the
      // average, and with it the extra wait, stays high just when the seats come back
      if (this.#beat > 0 && gap > 0) this.#beat += (Math.min(gap, 2 * this.#beat) - this.#beat) / 8;
      // the first beat has no average to compare with: only a plausible one starts it
      else if (gap > 0 && gap < this.pauseMs + 1000) this.#beat = gap;
    }
    this.#last = now;

    const mark = await this.redis.set(this.key, `${this.id} ${now}`, 'PX', 10_000, 'GET');
    const [id, at] = (mark ?? '').split(' ');
    const since = now - Number(at);
    // the last mark is our own (no other set, or it is just asking), or it makes no sense
    if (!id || id === this.id || !Number.isFinite(since) || since < 0) return 0;
    // half of what is missing, so the two settle instead of chasing each other
    return Math.max(0, Math.min((this.#beat / 2 - since) / 2, this.#beat / 4));
  }
}

export { type Swapper, Turns };
