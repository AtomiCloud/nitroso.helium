import type { Logger } from 'pino';
import type Redis from 'ioredis';
import type { From, IScheduleSearcher, TrainSchedule } from '../domain/interface.ts';
import type { ZincDate } from '../util/zinc_date.ts';
import { type Swapper, Turns } from './turns.ts';
import { type AccountRef, GIVE_UP_AFTER, type SessionWatchdog } from './session_pool.ts';
import { scheduleChannel } from './poller_lists.ts';

// departure_time -> available seats, what the reservers read
const toTiming = (schedule: TrainSchedule[]): Record<string, number> => {
  const timing: Record<string, number> = {};
  for (const s of schedule) timing[s.departure_time] = s.available_seats;
  return timing;
};

/**
 * Runs a single stream: repeatedly polls one searcher against a fixed
 * date+direction, publishing availability to redis, until the run duration
 * elapses. Pacing is the stream's own `delayMs`. Injected dependencies keep it
 * unit-testable with a mock searcher and redis.
 */
class Poller {
  constructor(
    private readonly logger: Logger,
    private readonly redis: Redis,
    private readonly zincDate: ZincDate,
    /** Where the poller sets of the same date take turns (see Turns); left out = each at its own pace. */
    private readonly marks?: Swapper,
    /** Notices a pool session KTMB no longer accepts (see SessionWatchdog); left out = no alarm. */
    private readonly watchdog?: SessionWatchdog,
  ) {}

  async Poll(
    searcher: IScheduleSearcher,
    label: string,
    d: Date,
    from: From,
    startTime: number,
    durationMs: number,
    delayMs: number,
    // When true, log the fetched schedule instead of publishing to redis.
    // Useful for local testing where `live` redis is unreachable.
    dryRun = false,
    // The pool account this stream polls with, if any.
    account?: AccountRef,
  ): Promise<{ polls: number; fails: number }> {
    const od = this.zincDate.to(d);
    const key = scheduleChannel(from, od);

    const turns =
      this.marks && !dryRun ? new Turns(this.marks, `${key}:turn`, crypto.randomUUID(), delayMs) : undefined;

    // the pool account to watch for a dead session (none for a dry run or a stream with no pool account)
    const watch = account != null && !dryRun ? account : undefined;
    if (watch) this.watchdog?.start(watch, label);
    let gaveUp = false;
    let failureCount = 0;
    let polls = 0;
    let fails = 0;

    while (true) {
      const elapsed = Date.now() - startTime;
      if (elapsed >= durationMs) break;
      let extra = 0;

      try {
        const sch = await searcher.Search(from, d);
        const timing = toTiming(sch);
        polls++;
        failureCount = 0;
        if (watch) this.watchdog?.ok(watch, label);

        // dry-run: surface the schedule (testing). Production: just publish —
        // per-poll logging is expensive at high poll rates.
        if (dryRun) {
          this.logger.info({ label, key, timing }, 'Polled schedule (dry-run)');
        } else {
          try {
            await this.redis.publish(key, JSON.stringify(timing));
            // After the publish: seats first. Not awaited: the mark is set during the pause, and an answer
            // that comes later than that is not used, so a slow Redis never slows the polling.
            turns?.extraWait().then(
              ms => {
                extra = ms;
              },
              e => this.logger.debug({ err: e, label, key }, 'No turn mark'),
            );
          } catch (e) {
            this.logger.warn({ err: e, label, key }, 'Failed to publish schedule to redis');
          }
        }
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        this.logger.error({ err: e, label, message }, 'Failed to poll schedule');
        failureCount++;
        fails++;
        if (watch) this.watchdog?.failed(watch, label, message);
        if (failureCount >= GIVE_UP_AFTER) {
          this.logger.error({ label }, 'Failed to poll schedule too many times, stopping poller');
          gaveUp = true;
          break;
        }
      }

      await new Promise(resolve => setTimeout(resolve, delayMs));
      if (extra > 0) await new Promise(resolve => setTimeout(resolve, extra));
    }

    if (watch) {
      if (gaveUp) await this.watchdog?.gaveUp(watch, label);
      else this.watchdog?.end(watch, label);
    }
    this.logger.info({ label, polls, fails }, 'Poller complete');
    return { polls, fails };
  }
}

export { Poller, toTiming };
