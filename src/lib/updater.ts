import type { Api } from './zinc/Api.ts';
import type { From } from '../domain/interface.ts';
import type { Utility } from '../utility.ts';
import type { ZincDate } from '../util/zinc_date.ts';
import type { Checker, CheckResult } from './checker.ts';
import type { Logger } from 'pino';
import type { Populator } from './populator.ts';
import { Ok, type Result } from './core/result.ts';
import type { TimingRes } from './zinc/data-contracts.ts';
import type { RetrieveResult } from './interfaces.ts';
import type { ProblemDetails } from '../errors/problem_details.ts';
import type { ReleaseBoost } from './release_boost.ts';
import type { Rechecker } from './rechecker.ts';
import { nextExclusions } from './exclusions.ts';

// Dates KTMB has newly opened: retrieved with trains, not open before.
const newlyReleased = (retrieved: RetrieveResult[], open: Set<string>, toZinc: (d: Date) => string): string[] =>
  retrieved
    .filter(r => r.jToW.length > 0 || r.wToJ.length > 0)
    .map(r => toZinc(r.date))
    .filter(d => !open.has(d));

class Updater {
  constructor(
    private readonly zinc: Api,
    private readonly utility: Utility,
    private readonly zincDate: ZincDate,
    private readonly checker: Checker,
    private readonly logger: Logger,
    private readonly populator: Populator,
    private readonly boost: ReleaseBoost,
    private readonly rechecker: Pick<Rechecker, 'Recheck'>,
  ) {}

  getAll(): Result<[TimingRes, TimingRes, CheckResult, RetrieveResult[]], ProblemDetails> {
    return this.utility
      .toResult(() => this.zinc.vTimingDetail('JToW', '1.0'), 'Failed to get JToW train timings')
      .andThen(j2w =>
        this.utility
          .toResult(() => this.zinc.vTimingDetail('WToJ', '1.0'), 'Failed to get WToJ train timings')
          .andThen(w2j =>
            this.checker.Check(j2w.principal?.timings ?? [], w2j.principal?.timings ?? []).map(async check => {
              this.logger.info({ from: check.from, to: check.to, open: check.open.size }, 'Walking KTMB schedule');
              const retrieved = await this.populator.Retrieve(check.from, check.to);
              return [j2w, w2j, check, retrieved] as [TimingRes, TimingRes, CheckResult, RetrieveResult[]];
            }),
          ),
      );
  }

  async Update(): Promise<void> {
    const r = this.getAll();
    // open dates this run saw for the first time, whether zinc saved them or not
    let found: string[] = [];
    let recheck: (() => Promise<void>) | undefined;

    const rr = r.andThen(async ([j2w, w2j, check, retrieved]): Promise<Result<string[], ProblemDetails>> => {
      this.logger.info({ retrieved: retrieved.length }, 'Retrieved schedules');

      const j = j2w.principal?.timings ?? [];
      const w = w2j.principal?.timings ?? [];

      const walked = new Set(retrieved.map(r => this.zincDate.to(r.date)));
      recheck = () => this.rechecker.Recheck(j, w, check.open, walked);

      // Nothing new on KTMB (the usual 10-minute run): nothing to store.
      if (retrieved.length === 0) return Ok([] as string[]);
      found = newlyReleased(retrieved, check.open, d => this.zincDate.to(d));

      return this.utility
        .toResult(
          () =>
            this.zinc.vScheduleBulkUpdate('1.0', {
              schedules: retrieved.map(r => {
                const date = this.zincDate.to(r.date);
                const stored = check.stored.get(date);
                return {
                  date,
                  record: {
                    confirmed: true,
                    jToWExcluded: this.exclusions(date, 'JToW', j, r.jToW, stored && (stored.jToWExcluded ?? [])),
                    wToJExcluded: this.exclusions(date, 'WToJ', w, r.wToJ, stored && (stored.wToJExcluded ?? [])),
                  },
                };
              }),
            }),
          'Failed to update Zinc API on new schedules',
        )
        .map(() => found);
    });
    let released: string[] = [];
    if (await rr.isErr()) {
      const e = await rr.unwrapErr();
      this.logger.error(e, 'Failed to update Zinc API on new schedules');
    } else {
      released = await rr.unwrap();
      this.logger.info({ released: released.length }, 'Successfully updated Zinc API on new schedules');
    }
    // Always run: announced releases must boost even if the KTMB walk failed.
    try {
      await this.boost.Add(released);
    } catch (e) {
      this.logger.error({ error: e }, 'Failed to write release boost');
    }
    // Last, so it can never hold up a new release; and not at all in a run that
    // found one, saved or not: KTMB is busy then, and the next look should come on time.
    if (found.length > 0) return;
    try {
      await recheck?.();
    } catch (e) {
      this.logger.error({ error: e }, 'Failed to recheck open dates');
    }
  }

  // A date KTMB just opened is stored as read. The walk also re-reads the last
  // open date: that row is only overwritten with an answer that makes sense.
  private exclusions(date: string, direction: From, timetable: string[], running: string[], stored?: string[]) {
    if (stored == null) return timetable.filter(t => !running.includes(t));
    const change = nextExclusions(timetable, stored, running);
    if (change.refused)
      this.logger.warn(
        { date, direction, refused: change.refused, missing: change.added },
        'Walk: answer for an open date not believed; no train taken off',
      );
    return change.excluded;
  }
}

export { Updater, newlyReleased };
