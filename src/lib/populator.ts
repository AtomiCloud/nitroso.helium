import type { Logger } from 'pino';
import type { SearcherBuilder } from '../domain/searcher/builder.ts';
import { addDays, differenceInDays } from 'date-fns';
import type { DirectionReading, RecheckTarget, RetrieveResult } from './interfaces.ts';
import type { PopulatorConfig } from '../config/populator.config.ts';
import { __ } from '../utility.ts';

// failed dates in a row that end a recheck
const MAX_FAILURES = 3;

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

  // Read single dates again, for at most `budgetMs`. Unlike the walk, "no
  // trains" is reported, not acted on: these dates are open, so the caller must
  // decide what to believe. A date that fails is left out; MAX_FAILURES in a row
  // end it (KTMB is likely down). Whatever was read before the end is returned.
  async RetrieveDirections(targets: RecheckTarget[], budgetMs: number): Promise<DirectionReading[]> {
    const ret: DirectionReading[] = [];
    if (targets.length === 0) return ret;
    let over = false;
    const read = async () => {
      const searcher = await this.builder.BuildLoaded(undefined, true, false);
      let failures = 0;
      for (const { date, directions } of targets) {
        try {
          for (const direction of directions) {
            if (over) return;
            const trains = await searcher.Search(direction, date);
            // an answer after the end is too late: the caller already has the list
            if (over) return;
            ret.push({ date, direction, times: trains.map(s => `${s.departure_time}:00`) });
          }
          failures = 0;
        } catch (e) {
          if (over) return;
          failures++;
          this.logger.error({ error: e, date, failures }, 'Failed to read an open date again');
          if (failures >= MAX_FAILURES) return;
        }
        await __(this.config.delay);
      }
    };
    // KTMB requests have no timeout of their own, so the clock must be able to
    // end a request that never answers.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const clock = new Promise<void>(resolve => {
      timer = setTimeout(() => {
        over = true;
        this.logger.warn({ budgetMs, read: ret.length }, 'Recheck: out of time; the rest waits for a later run');
        resolve();
      }, budgetMs);
    });
    try {
      await Promise.race([read(), clock]);
    } catch (e) {
      this.logger.error({ error: e }, 'Failed to open KTMB to read open dates again');
    } finally {
      clearTimeout(timer);
    }
    return ret;
  }
}

export { Populator };
