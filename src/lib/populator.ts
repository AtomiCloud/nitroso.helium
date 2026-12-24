import type { Logger } from 'pino';
import type { SearcherBuilder } from '../domain/searcher/builder.ts';
import { addDays, differenceInDays } from 'date-fns';
import type { DirectionReading, RecheckTarget, RetrieveResult } from './interfaces.ts';
import type { PopulatorConfig } from '../config/populator.config.ts';
import { __ } from '../utility.ts';

class Populator {
  constructor(
    private readonly config: PopulatorConfig,
    private readonly logger: Logger,
    private readonly builder: SearcherBuilder,
  ) {}

  async Retrieve(from: Date, to: Date): Promise<RetrieveResult[]> {
    // Direct to KTMB with a spoofed X-Real-IP, like the live multi-watch
    // streams. The legacy proxy pool answers 407 for every proxy (Nov 2026),
    // and a failed date stops the walk, so a dead pool froze new dates.
    const searcher = await this.builder.BuildLoaded(undefined, true, false);

    const ret: RetrieveResult[] = [];

    // Calculate the number of days between the two dates
    const totalDays = differenceInDays(to, from);

    this.logger.info({ totalDays }, 'Retrieving schedule for days');
    // Iterate over each day
    for (let i = 0; i <= totalDays; i++) {
      // Create a new date by adding i days to the initial date
      const currentDate = addDays(from, i);

      this.logger.info({ currentDate, progress: `${i}/${totalDays}` }, 'Retrieving schedule for date');

      try {
        const j2w = await searcher.Search('JToW', currentDate);
        const w2j = await searcher.Search('WToJ', currentDate);

        const j2wR = j2w.map(s => `${s.departure_time}:00`);
        const w2jR = w2j.map(s => `${s.departure_time}:00`);

        // KTMB answers "no trains" (not an error) for dates it has not
        // released yet. Stop there: storing them as empty would hide them from
        // the next run, which starts from the last date that has trains.
        if (j2wR.length === 0 && w2jR.length === 0) {
          // The first date can be today with every train already gone (late
          // at night): skip it rather than mistake it for the release edge.
          if (i === 0) {
            await __(this.config.delay);
            continue;
          }
          this.logger.info({ currentDate }, 'No trains yet; stopping at the release edge');
          break;
        }

        ret.push({
          date: currentDate,
          jToW: j2wR,
          wToJ: w2jR,
        });
      } catch (e) {
        this.logger.error({ error: e }, 'Failed to retrieve schedule');
        break;
      }
      await __(this.config.delay);
    }
    return ret;
  }

  // Read single dates again. Unlike the walk, "no trains" is reported, not
  // acted on: these dates are open, so the caller must decide what to believe.
  // The first error ends it, keeping what was read (KTMB is likely down).
  async RetrieveDirections(targets: RecheckTarget[]): Promise<DirectionReading[]> {
    const ret: DirectionReading[] = [];
    if (targets.length === 0) return ret;
    try {
      const searcher = await this.builder.BuildLoaded(undefined, true, false);
      for (const { date, directions } of targets) {
        for (const direction of directions) {
          const trains = await searcher.Search(direction, date);
          ret.push({ date, direction, times: trains.map(s => `${s.departure_time}:00`) });
        }
        await __(this.config.delay);
      }
    } catch (e) {
      this.logger.error({ error: e, read: ret.length }, 'Failed to read open dates again');
    }
    return ret;
  }
}

export { Populator };
