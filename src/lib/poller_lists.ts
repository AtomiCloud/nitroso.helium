import type Redis from 'ioredis';
import type { Logger } from 'pino';
import type { From } from '../domain/interface.ts';
import type { ZincDate } from '../util/zinc_date.ts';
import type { DirectionReading, RecheckTarget } from './interfaces.ts';

const MAX_LISTEN_MS = 20_000;

// where the pollers publish what KTMB lists for a date and direction
const scheduleChannel = (from: From, zincDate: string): string => `ktmb:schedule:${from}:${zincDate}`;

// the departures of one published list ({"08:30": 4}); none when it is not one.
// A dead KTMB session can answer without trains: that never means "none run".
const departures = (text: string): string[] => {
  try {
    const list: unknown = JSON.parse(text);
    if (list == null || typeof list !== 'object' || Array.isArray(list)) return [];
    const times = Object.keys(list);
    return times.every(t => /^\d{2}:\d{2}$/.test(t)) ? times.map(t => `${t}:00`) : [];
  } catch {
    return [];
  }
};

// The lists the pollers read from KTMB anyway, heard on a connection of its own
// that only listens: exact channels, the first list of each, then gone.
class PollerLists {
  constructor(
    private readonly redis: Pick<Redis, 'duplicate'>,
    private readonly zincDate: ZincDate,
    private readonly logger: Logger,
    // 0 = off
    private readonly listenMs: number,
  ) {}

  // Whoever stays silent, or sends no trains, is left out: ask KTMB for those.
  async Read(targets: RecheckTarget[]): Promise<DirectionReading[]> {
    if (this.listenMs <= 0 || targets.length === 0) return [];
    const waiting = new Map(
      targets.flatMap(({ date, directions }) =>
        directions.map(direction => [scheduleChannel(direction, this.zincDate.to(date)), { date, direction }] as const),
      ),
    );
    const channels = [...waiting.keys()];
    const heard: DirectionReading[] = [];
    const client = this.redis.duplicate({
      lazyConnect: true,
      // no INFO, no second try: SUBSCRIBE and UNSUBSCRIBE are all it says
      enableReadyCheck: false,
      autoResubscribe: false,
      retryStrategy: () => null,
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        timer = setTimeout(resolve, Math.min(this.listenMs, MAX_LISTEN_MS));
        client.on('error', reject);
        client.on('end', resolve);
        client.on('message', (channel: string, text: string) => {
          const from = waiting.get(channel);
          if (from == null) return;
          waiting.delete(channel);
          client.unsubscribe(channel).catch(() => {});
          const times = departures(text);
          if (times.length > 0) heard.push({ ...from, times });
          if (waiting.size === 0) resolve();
        });
        client
          .connect()
          .then(() => client.subscribe(...channels))
          .catch(reject);
      });
    } catch (e) {
      // by name only: ioredis hangs the command on its errors, AUTH and password included
      this.logger.warn({ failure: e instanceof Error ? e.name : typeof e }, 'Recheck: could not listen to the pollers');
    } finally {
      clearTimeout(timer);
      client.disconnect();
    }
    this.logger.info({ channels: channels.length, heard: heard.length }, 'Recheck: listened to the pollers');
    return heard;
  }
}

export { PollerLists, scheduleChannel, departures, MAX_LISTEN_MS };
