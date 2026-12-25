import type { Logger } from 'pino';
import type { From } from '../domain/interface.ts';
import type { ZincDate } from '../util/zinc_date.ts';
import type { Utility } from '../utility.ts';
import { nextExclusions } from './exclusions.ts';
import type { DirectionReading, RecheckTarget } from './interfaces.ts';
import type { PollerLists } from './poller_lists.ts';
import type { Populator } from './populator.ts';
import type { Api } from './zinc/Api.ts';
import type { BookingCountRes, SchedulePrincipalReq } from './zinc/data-contracts.ts';

const RECHECK_DATES = 0;
// The job runs every 10 minutes and never twice at once: a recheck that takes
// longer would cost the next look for newly opened dates.
const RECHECK_BUDGET_MS = 2 * 60 * 1000;
const SLOT_MS = 10 * 60 * 1000;
const SINGAPORE_MS = 8 * 3_600_000;
const DAY_MS = 24 * 3_600_000;
// A date is read once in this many 10-minute slots: every 3 hours when it is at
// most NEAR_DAYS away, every 6 hours later.
const NEAR_DAYS = 28;
const NEAR_SLOTS = 18;
const FAR_SLOTS = 36;

// dd-mm-yyyy -> yyyy-mm-dd, which sorts and compares as text
const iso = (zincDate: string): string => zincDate.split('-').reverse().join('-');

// The dates (with the directions wanted) to read again this run: open dates
// with waiting bookings, from tomorrow in Singapore on. Not today: KTMB no
// longer lists the trains that have left. The date itself says in which slot it
// is due, so nothing is remembered between runs and neighbouring dates never
// come together. At most `cap` dates; when more are due, or a run ends early,
// the first one moves on every time, so others are skipped then.
const recheckTargets = (
  counts: BookingCountRes[],
  open: Set<string>,
  walked: Set<string>,
  nowMs: number,
  cap: number,
): { date: string; directions: From[] }[] => {
  const today = new Date(nowMs + SINGAPORE_MS).toISOString().slice(0, 10);
  const wanted = new Map<string, Set<From>>();
  for (const c of counts) {
    if (c.date == null || c.ticketsNeeded <= 0) continue;
    if (c.direction !== 'JToW' && c.direction !== 'WToJ') continue;
    if (!open.has(c.date) || walked.has(c.date) || iso(c.date) <= today) continue;
    wanted.set(c.date, (wanted.get(c.date) ?? new Set<From>()).add(c.direction));
  }
  const slot = Math.floor(nowMs / SLOT_MS);
  const due = [...wanted]
    .filter(([date]) => {
      const day = Date.parse(iso(date)) / DAY_MS;
      const every = day - Date.parse(today) / DAY_MS <= NEAR_DAYS ? NEAR_SLOTS : FAR_SLOTS;
      return day % every === slot % every;
    })
    .map(([date, directions]) => ({ date, directions: [...directions].sort() }))
    .sort((a, b) => iso(a.date).localeCompare(iso(b.date)));
  const start = Math.floor(slot / NEAR_SLOTS);
  return Array.from({ length: Math.min(cap, due.length) }, (_, i) => due[(start + i) % due.length]);
};

// Dates KTMB already opened are not walked again by the updater, so a train
// added or dropped later would never be noticed. This reads them again, but
// only where somebody is waiting, and only believes answers that make sense
// (see nextExclusions).
class Rechecker {
  constructor(
    private readonly zinc: Api,
    private readonly utility: Utility,
    private readonly zincDate: ZincDate,
    private readonly logger: Logger,
    private readonly populator: Pick<Populator, 'RetrieveDirections'>,
    // what the pollers read from KTMB anyway; asked first
    private readonly pollers: Pick<PollerLists, 'Read'>,
    // dates per run; 0 turns the recheck off
    private readonly cap: number = RECHECK_DATES,
    private readonly budgetMs: number = RECHECK_BUDGET_MS,
    private readonly now: () => number = Date.now,
  ) {}

  async Recheck(jToW: string[], wToJ: string[], open: Set<string>, walked: Set<string>): Promise<void> {
    if (this.cap <= 0) return;
    // without a timetable every stored exclusion would look wrong
    if (jToW.length === 0 || wToJ.length === 0) {
      this.logger.warn('Recheck skipped: no train timings');
      return;
    }

    const counts = await this.read(() => this.zinc.vBookingCountsDetail('1.0'), 'Failed to get booking counts');
    if (counts == null) return;
    const targets = recheckTargets(counts, open, walked, this.now(), this.cap);
    if (targets.length === 0) return;

    const wanted = targets.map(
      t => ({ date: this.zincDate.from(t.date), directions: t.directions }) satisfies RecheckTarget,
    );
    const heard = await this.pollers.Read(wanted);
    const silent = wanted
      .map(({ date, directions }) => ({
        date,
        directions: directions.filter(d => !heard.some(h => h.date === date && h.direction === d)),
      }))
      .filter(t => t.directions.length > 0);
    const readings = [...heard, ...(await this.populator.RetrieveDirections(silent, this.budgetMs))];
    if (readings.length === 0) return;
    await this.report(readings);

    // Read what is stored AFTER the slow KTMB part, so a change made meanwhile
    // is compared against, not overwritten.
    const days = readings.map(r => r.date.getTime());
    const from = this.zincDate.to(new Date(Math.min(...days)));
    const to = this.zincDate.to(new Date(Math.max(...days)));
    const rows = await this.read(
      () => this.zinc.vScheduleRangeDetail(from, to, '1.0'),
      'Failed to get stored schedules to recheck',
    );
    if (rows == null) return;
    const stored = new Map(rows.map(r => [r.date, r]));

    const summary = {
      dates: targets.length,
      readings: readings.length,
      fromPollers: heard.length,
      added: 0,
      removed: 0,
      empty: 0,
      tooMany: 0,
    };
    const updates = new Map<string, SchedulePrincipalReq>();
    for (const { date: day, direction, times } of readings) {
      const date = this.zincDate.to(day);
      const row = updates.get(date)?.record ?? stored.get(date);
      if (row == null) continue;
      const before = (direction === 'JToW' ? row.jToWExcluded : row.wToJExcluded) ?? [];
      const change = nextExclusions(direction === 'JToW' ? jToW : wToJ, before, times);

      if (change.refused === 'empty') {
        summary.empty++;
        this.logger.warn({ date, direction }, 'Recheck: no trains for an open date; kept what is stored');
      }
      if (change.refused === 'too-many') {
        summary.tooMany++;
        this.logger.warn(
          { date, direction, missing: change.added },
          'Recheck: too many trains missing for an open date; none taken off, please check by hand',
        );
      }
      const added = change.refused ? [] : change.added;
      if (added.length === 0 && change.removed.length === 0) continue;
      summary.added += added.length;
      summary.removed += change.removed.length;
      this.logger.info({ date, direction, added, removed: change.removed }, 'Recheck: trains changed on an open date');
      updates.set(date, {
        date,
        record: {
          confirmed: true,
          jToWExcluded: direction === 'JToW' ? change.excluded : row.jToWExcluded,
          wToJExcluded: direction === 'WToJ' ? change.excluded : row.wToJExcluded,
        },
      });
    }

    if (updates.size > 0) {
      const schedules = [...updates.values()];
      const saved = await this.utility
        .toResult(() => this.zinc.vScheduleBulkUpdate('1.0', { schedules }), 'Failed to store rechecked schedules')
        .isOk();
      if (!saved) {
        this.logger.error({ ...summary, changed: updates.size }, 'Recheck: failed to store changes');
        return;
      }
    }
    this.logger.info({ ...summary, changed: updates.size }, 'Rechecked open dates');
  }

  // What KTMB listed, as read: zinc keeps since when a train is missing and
  // decides by itself what to believe. It works without the rest, and the rest
  // without it.
  private async report(readings: DirectionReading[]): Promise<void> {
    const body = {
      readings: readings.map(r => ({ date: this.zincDate.to(r.date), direction: r.direction, times: r.times })),
    };
    const what = 'Failed to report what KTMB listed';
    const r = this.utility.toResult(() => this.zinc.vScheduleReadingsUpdate('1.0', body), what);
    if (!(await r.isOk())) this.logger.error(await r.unwrapErr(), what);
  }

  private async read<T>(f: Parameters<typeof this.utility.toResult<T>>[0], what: string): Promise<T | undefined> {
    const r = this.utility.toResult(f, what);
    if (await r.isOk()) return r.unwrap();
    this.logger.error(await r.unwrapErr(), what);
    return undefined;
  }
}

export { Rechecker, recheckTargets, SLOT_MS, NEAR_SLOTS, FAR_SLOTS };
