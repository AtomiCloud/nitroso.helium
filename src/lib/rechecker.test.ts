import 'reflect-metadata';
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import { rm } from 'node:fs/promises';
import pino from 'pino';
import type { From } from '../domain/interface.ts';
import type { SearcherBuilder } from '../domain/searcher/builder.ts';
import type { DetailFactory } from '../errors/error_utility.ts';
import { RootConfig } from '../config/root.config.ts';
import { ConfigLoader } from '../system/loader.ts';
import { ZincDate } from '../util/zinc_date.ts';
import { Utility } from '../utility.ts';
import { Checker } from './checker.ts';
import { nextExclusions } from './exclusions.ts';
import type { RecheckTarget } from './interfaces.ts';
import { Populator } from './populator.ts';
import { FAR_SLOTS, NEAR_SLOTS, Rechecker, SLOT_MS, recheckTargets } from './rechecker.ts';
import type { ReleaseBoost } from './release_boost.ts';
import { Updater } from './updater.ts';
import type { Api } from './zinc/Api.ts';
import type {
  BookingCountRes,
  SchedulePrincipalReq,
  SchedulePrincipalRes,
  TrainReadingReq,
} from './zinc/data-contracts.ts';

const T = ['05:00:00', '08:30:00', '12:00:00', '18:00:00', '21:30:00'];
const DAY = 86_400_000;
const MORNING = Date.parse('2027-01-04T02:00:00Z'); // 10:00 in Singapore
const iso = (d: string) => d.split('-').reverse().join('-');
// the first run from `from` on in which this date is due
const dueFrom = (from: number, date: string): number => {
  for (let i = 0; i < FAR_SLOTS; i++) {
    const at = from + i * SLOT_MS;
    if (
      recheckTargets(
        [{ date, direction: 'JToW', time: '08:30:00', ticketsNeeded: 1 } as BookingCountRes],
        new Set([date]),
        new Set(),
        at,
        1,
      ).length
    )
      return at;
  }
  throw new Error(`${date} is never due`);
};
// 25 Feb is FAR_SLOTS days after 20 Jan: a run in which it is due is one for 20 Jan too, near or far
const NOW = dueFrom(MORNING, '25-02-2027');
const without = (...gone: string[]) => T.filter(t => !gone.includes(t));

describe('nextExclusions', () => {
  test('an empty answer for an open direction changes nothing', () => {
    expect(nextExclusions(T, ['05:00:00'], [])).toEqual({
      excluded: ['05:00:00'],
      refused: 'empty',
      added: [],
      removed: [],
    });
  });
  test('an empty answer for a direction that is not open yet is normal', () => {
    expect(nextExclusions(T, T, []).refused).toBeUndefined();
  });
  test('one or two missing trains are taken off', () => {
    const c = nextExclusions(T, ['05:00:00'], without('05:00:00', '08:30:00', '12:00:00'));
    expect(c.refused).toBeUndefined();
    expect(c.excluded).toEqual(['05:00:00', '08:30:00', '12:00:00']);
  });
  test('three missing trains are not taken off', () => {
    const c = nextExclusions(T, [], without('05:00:00', '08:30:00', '12:00:00'));
    expect(c.refused).toBe('too-many');
    expect(c.excluded).toEqual([]);
  });
  test('trains KTMB added always come back, however many', () => {
    const c = nextExclusions(T, ['05:00:00', '08:30:00', '12:00:00', '18:00:00'], T);
    expect(c.refused).toBeUndefined();
    expect(c.excluded).toEqual([]);
  });
  test('a train that is listed comes back even when the rest of the answer is refused', () => {
    const c = nextExclusions(T, ['05:00:00'], ['05:00:00']);
    expect(c.refused).toBe('too-many');
    expect(c.excluded).toEqual([]);
  });
  test('several runs of bad answers cannot take off more than four trains in all', () => {
    const six = [...T, '23:00:00'];
    const listed = (...gone: string[]) => six.filter(t => !gone.includes(t));
    let stored: string[] = [];
    for (let i = 1; i <= six.length; i++) stored = nextExclusions(six, stored, listed(...six.slice(0, i))).excluded;
    expect(stored).toEqual(six.slice(0, 4));
    // one more, and trains that came back
    expect(nextExclusions(six, stored, listed(...six.slice(0, 5))).refused).toBe('too-many');
    expect(nextExclusions(six, stored, listed(...six.slice(0, 1)))).toMatchObject({ excluded: six.slice(0, 1) });
  });
  test('a direction that already has more than four off is left as it is', () => {
    const c = nextExclusions(T, T.slice(0, 5), []);
    expect(c.excluded).toEqual(T);
    const six = [...T, '23:00:00'];
    expect(nextExclusions(six, T, ['23:00:00'])).toEqual({ excluded: T, added: [], removed: [] });
  });
  test('an answer in another time format takes nothing off', () => {
    const c = nextExclusions(T, ['05:00:00'], ['5:00 AM', '8:30 AM']);
    expect(c.refused).toBe('too-many');
    expect(c.excluded).toEqual(['05:00:00']);
  });
});

const count = (date: string, direction: From = 'JToW', ticketsNeeded = 1): BookingCountRes => ({
  date,
  direction,
  time: '08:30:00',
  ticketsNeeded,
});

const days = (n: number, from = '2027-01-10'): string[] =>
  Array.from({ length: n }, (_, i) =>
    new Date(Date.parse(from) + i * 86_400_000).toISOString().slice(0, 10).split('-').reverse().join('-'),
  );

const byDate = (a: { date: string }, b: { date: string }) => a.date.localeCompare(b.date);

describe('recheckTargets', () => {
  // every date read in the 24 hours from `from`, with the runs it was read in
  const aDay = (counts: BookingCountRes[], open: Set<string>, walked = new Set<string>(), from = MORNING, cap = 30) => {
    const read = new Map<string, number[]>();
    const directions = new Map<string, From[]>();
    let most = 0;
    for (let i = 0; i < 144; i++) {
      const targets = recheckTargets(counts, open, walked, from + i * SLOT_MS, cap);
      most = Math.max(most, targets.length);
      for (const t of targets) {
        read.set(t.date, [...(read.get(t.date) ?? []), i]);
        directions.set(t.date, t.directions);
      }
    }
    return { read, directions, most };
  };

  test('only open dates with waiting bookings, with the directions wanted', () => {
    const counts = [
      count('12-01-2027', 'WToJ'),
      count('10-01-2027'),
      count('12-01-2027'),
      count('12-01-2027'),
      count('01-06-2027'), // not open
      count('11-01-2027', 'JToW', 0), // nobody waiting
      count('13-01-2027'), // the walk has just read it
    ];
    const open = new Set(['10-01-2027', '11-01-2027', '12-01-2027', '13-01-2027', '14-01-2027']);
    expect([...aDay(counts, open, new Set(['13-01-2027'])).directions].sort()).toEqual([
      ['10-01-2027', ['JToW']],
      ['12-01-2027', ['JToW', 'WToJ']],
    ]);
  });

  test('every 3 hours in the next 28 days, every 6 hours later', () => {
    // 5 Jan is tomorrow; 1 Feb is 28 days away
    const all = days(60, '2027-01-05');
    const { read } = aDay(
      all.map(d => count(d)),
      new Set(all),
      undefined,
      Date.parse('2027-01-04T16:00:00Z') - DAY, // a whole Singapore day, so "28 days" does not move
    );
    for (const d of all) {
      const near = Date.parse(iso(d)) <= Date.parse('2027-02-01');
      const runs = read.get(d) ?? [];
      expect([d, runs.length]).toEqual([d, near ? 8 : 4]);
      for (let i = 1; i < runs.length; i++) expect(runs[i] - runs[i - 1]).toBe(near ? NEAR_SLOTS : FAR_SLOTS);
    }
  });

  test('130 dates in a row, all waiting, are never more than 5 in one run', () => {
    const all = days(130, '2027-01-05');
    const { read, most } = aDay(
      all.map(d => count(d)),
      new Set(all),
    );
    expect(read.size).toBe(130);
    expect(most).toBeLessThanOrEqual(5);
  });

  test('never today in Singapore, whose departed trains KTMB no longer lists', () => {
    const open = new Set(['04-01-2027', '05-01-2027', '06-01-2027']);
    const counts = [...open].map(d => count(d));
    const dates = (from: string) => {
      const seen = new Set<string>();
      const start = Date.parse(from);
      for (let i = 0; i < NEAR_SLOTS; i++)
        for (const t of recheckTargets(counts, open, new Set(), start + i * SLOT_MS, 30)) seen.add(t.date.slice(0, 2));
      return [...seen].sort();
    };
    expect(dates('2027-01-04T13:00:00Z')).toEqual(['05', '06']); // the last 3 hours of the 4th
    expect(dates('2027-01-04T16:00:00Z')).toEqual(['06']); // already the 5th
  });

  test('when more are due than the cap, each one gets its turn', () => {
    // six dates that are always due together
    const all = Array.from({ length: 6 }, (_, i) => days(1 + i * FAR_SLOTS, '2027-02-01')[i * FAR_SLOTS]);
    const seen = new Map<string, number>();
    for (let day = 0; day < 6; day++)
      for (const [d, runs] of aDay(
        all.map(d => count(d)),
        new Set(all),
        undefined,
        MORNING + day * DAY,
        4,
      ).read)
        seen.set(d, (seen.get(d) ?? 0) + runs.length);
    expect([...seen.keys()].sort()).toEqual([...all].sort());
    expect(Math.min(...seen.values())).toBeGreaterThanOrEqual(8);
  });
});

// The real updater, checker, populator and rechecker over a fake KTMB and a fake zinc.
type Answers = Record<string, Partial<Record<From, string[] | Error | 'never'>>>;

const setup = (o: {
  stored: SchedulePrincipalRes[];
  counts?: BookingCountRes[] | Error;
  ktmb: Answers;
  cap?: number;
  budgetMs?: number;
  reportFails?: boolean;
  saveFails?: boolean;
  // what the pollers publish
  heard?: Partial<Record<string, string[]>>;
}) => {
  const zincDate = new ZincDate();
  const stored = new Map(o.stored.map(r => [r.date as string, r]));
  const writes: SchedulePrincipalReq[][] = [];
  const asked: string[] = [];
  const reported: TrainReadingReq[] = [];
  const logs: Record<string, unknown>[] = [];
  const logger = pino({ level: 'debug' }, { write: (s: string) => void logs.push(JSON.parse(s)) });
  const key = (d: string) => Date.parse(d.split('-').reverse().join('-'));
  const ok = <V>(data: V) => Promise.resolve({ ok: true, data, error: null });
  const zinc = {
    vTimingDetail: (direction: string) => ok({ principal: { direction, timings: T } }),
    vScheduleLatestDetail: () => ok({ date: [...stored.keys()].sort((a, b) => key(a) - key(b)).at(-1) }),
    vScheduleRangeDetail: (from: string, to: string) =>
      ok([...stored.values()].filter(r => key(r.date as string) >= key(from) && key(r.date as string) <= key(to))),
    vBookingCountsDetail: () => (o.counts instanceof Error ? Promise.reject(o.counts) : ok(o.counts ?? [])),
    vScheduleReadingsUpdate: (_: string, req: { readings: TrainReadingReq[] }) => {
      if (o.reportFails) return Promise.reject(new Error('zinc does not know this'));
      reported.push(...req.readings);
      return ok(undefined);
    },
    vScheduleBulkUpdate: (_: string, req: { schedules: SchedulePrincipalReq[] }) => {
      if (o.saveFails) return Promise.reject(new Error('zinc did not save it'));
      writes.push(req.schedules);
      for (const s of req.schedules) stored.set(s.date as string, { date: s.date, ...s.record });
      return ok(undefined);
    },
  } as unknown as Api;
  const builder = {
    BuildLoaded: async () => ({
      Search: async (from: From, d: Date) => {
        const date = zincDate.to(d);
        asked.push(`${date} ${from}`);
        const a = o.ktmb[date]?.[from] ?? [];
        if (a instanceof Error) throw a;
        if (a === 'never') return new Promise<never>(() => {});
        return a.map(t => ({ departure_time: t.slice(0, 5) }));
      },
    }),
  } as unknown as SearcherBuilder;
  const utility = new Utility({ toDetail: (p: unknown) => p } as unknown as DetailFactory);
  const populator = new Populator({ delay: 0.001 }, logger, builder);
  const listened: string[] = [];
  const pollers = {
    Read: async (targets: RecheckTarget[]) =>
      targets.flatMap(({ date, directions }) =>
        directions.flatMap(direction => {
          const slot = `${zincDate.to(date)} ${direction}`;
          listened.push(slot);
          const times = o.heard?.[slot];
          return times ? [{ date, direction, times }] : [];
        }),
      ),
  };
  const boost = { Add: async () => {} } as unknown as ReleaseBoost;
  const updater = new Updater(
    zinc,
    utility,
    zincDate,
    new Checker(zinc, utility, zincDate),
    logger,
    populator,
    boost,
    new Rechecker(zinc, utility, zincDate, logger, populator, pollers, o.cap ?? 30, o.budgetMs),
  );
  const refusals = () => logs.filter(l => (l.level as number) === 40).map(l => l.msg as string);
  const summary = () => logs.find(l => l.msg === 'Rechecked open dates');
  return {
    ktmb: o.ktmb,
    listened,
    run: () => updater.Update(),
    reported,

    writes,
    asked,
    stored,
    refusals,
    summary,
    logs,
  };
};

const row = (date: string, j: string[] = [], w: string[] = []): SchedulePrincipalRes => ({
  date,
  confirmed: true,
  jToWExcluded: j,
  wToJExcluded: w,
});
const full = { JToW: T, WToJ: T };

describe('a run over open dates', () => {
  beforeEach(() => {
    setSystemTime(new Date(NOW));
  });
  afterEach(() => {
    setSystemTime();
  });

  // 10-02 is always the last open date: the walk reads it, and stops at 11-02
  test('a train KTMB dropped or added since the date opened is stored, only for the wanted direction', async () => {
    const s = setup({
      stored: [row('20-01-2027', ['05:00:00'], ['21:30:00']), row('21-01-2027'), row('10-02-2027')],
      counts: [count('20-01-2027')],
      ktmb: { '20-01-2027': { JToW: without('08:30:00') }, '10-02-2027': full },
    });
    await s.run();
    expect(s.stored.get('20-01-2027')).toEqual(row('20-01-2027', ['08:30:00'], ['21:30:00']));
    // nobody waits for 21-01, nor for 20-01 the other way
    expect(s.asked).toEqual([
      '10-02-2027 JToW',
      '10-02-2027 WToJ',
      '11-02-2027 JToW',
      '11-02-2027 WToJ',
      '20-01-2027 JToW',
    ]);
    expect(s.refusals()).toEqual([]);
    expect(s.summary()).toMatchObject({ dates: 1, added: 1, removed: 1, empty: 0, tooMany: 0, changed: 1 });
  });

  test('what the pollers publish is used as it is; only what they are silent about is read from KTMB', async () => {
    const s = setup({
      stored: [row('20-01-2027'), row('10-02-2027')],
      counts: [count('20-01-2027'), count('20-01-2027', 'WToJ')],
      ktmb: { '20-01-2027': { JToW: T, WToJ: without('21:30:00') }, '10-02-2027': full },
      heard: { '20-01-2027 JToW': without('08:30:00') },
    });
    await s.run();
    expect(s.listened).toEqual(['20-01-2027 JToW', '20-01-2027 WToJ']);
    expect(s.asked.filter(a => a.startsWith('20-01'))).toEqual(['20-01-2027 WToJ']);
    expect(s.reported).toEqual([
      { date: '20-01-2027', direction: 'JToW', times: without('08:30:00') },
      { date: '20-01-2027', direction: 'WToJ', times: without('21:30:00') },
    ]);
    expect(s.stored.get('20-01-2027')).toEqual(row('20-01-2027', ['08:30:00'], ['21:30:00']));
    expect(s.summary()).toMatchObject({ readings: 2, fromPollers: 1 });
  });

  test('KTMB is not asked at all when the pollers have everything', async () => {
    const s = setup({
      stored: [row('20-01-2027'), row('10-02-2027')],
      counts: [count('20-01-2027')],
      ktmb: { '10-02-2027': full },
      heard: { '20-01-2027 JToW': T },
    });
    await s.run();
    expect(s.asked.filter(a => a.startsWith('20-01'))).toEqual([]);
    expect(s.reported).toHaveLength(1);
  });

  test("today's trains leave the list one by one: today is neither listened to nor read", async () => {
    const today = '05-01-2027';
    const read: string[] = [];
    for (let i = 0; i < NEAR_SLOTS; i++) {
      setSystemTime(new Date(Date.parse('2027-01-05T06:00:00Z') + i * SLOT_MS)); // from 14:00 in Singapore
      const s = setup({
        stored: [row(today), row('10-02-2027')],
        counts: [count(today)],
        ktmb: { [today]: { JToW: ['21:30:00'] }, '10-02-2027': full },
        heard: { [`${today} JToW`]: ['21:30:00'] },
      });
      await s.run();
      read.push(...s.listened, ...s.asked.filter(a => a.startsWith(today)));
      expect(s.stored.get(today)).toEqual(row(today));
    }
    expect(read).toEqual([]);
  });

  test('nothing is written when nothing changed', async () => {
    const s = setup({
      stored: [row('20-01-2027', ['05:00:00']), row('10-02-2027')],
      counts: [count('20-01-2027')],
      ktmb: { '20-01-2027': { JToW: without('05:00:00') }, '10-02-2027': full },
    });
    await s.run();
    expect(s.writes.flat().map(w => w.date)).toEqual(['10-02-2027']);
  });

  test('a fake empty KTMB answer for an open date is never written, and is counted', async () => {
    const s = setup({
      stored: [row('20-01-2027', ['05:00:00']), row('10-02-2027')],
      counts: [count('20-01-2027'), count('20-01-2027', 'WToJ')],
      ktmb: { '20-01-2027': { JToW: [], WToJ: [] }, '10-02-2027': full },
    });
    await s.run();
    expect(s.stored.get('20-01-2027')).toEqual(row('20-01-2027', ['05:00:00']));
    expect(s.writes.flat().map(w => w.date)).toEqual(['10-02-2027']);
    expect(s.refusals().length).toBe(2);
    expect(s.summary()).toMatchObject({ empty: 2, changed: 0 });
  });

  test('a partial KTMB answer is refused for its direction; the other direction is still stored', async () => {
    const s = setup({
      stored: [row('20-01-2027'), row('10-02-2027')],
      counts: [count('20-01-2027'), count('20-01-2027', 'WToJ')],
      ktmb: { '20-01-2027': { JToW: ['21:30:00'], WToJ: without('05:00:00') }, '10-02-2027': full },
    });
    await s.run();
    expect(s.stored.get('20-01-2027')).toEqual(row('20-01-2027', [], ['05:00:00']));
    expect(s.refusals().length).toBe(1);
    expect(s.summary()).toMatchObject({ tooMany: 1, added: 1, changed: 1 });
  });

  test('added trains always come back', async () => {
    const s = setup({
      stored: [row('20-01-2027', without('21:30:00')), row('10-02-2027')],
      counts: [count('20-01-2027')],
      ktmb: { '20-01-2027': { JToW: T }, '10-02-2027': full },
    });
    await s.run();
    expect(s.stored.get('20-01-2027')?.jToWExcluded).toEqual([]);
  });

  test('both directions of one date are stored together', async () => {
    const s = setup({
      stored: [row('20-01-2027'), row('10-02-2027')],
      counts: [count('20-01-2027'), count('20-01-2027', 'WToJ')],
      ktmb: { '20-01-2027': { JToW: without('05:00:00'), WToJ: without('21:30:00') }, '10-02-2027': full },
    });
    await s.run();
    expect(s.stored.get('20-01-2027')).toEqual(row('20-01-2027', ['05:00:00'], ['21:30:00']));
  });

  const down = new Error('KTMB is down');
  // dates that are due in the same run
  const five = Array.from({ length: 5 }, (_, i) => days(1 + i * FAR_SLOTS, '2027-01-20')[i * FAR_SLOTS]);
  const isFive = (a: string) => five.some(d => a.startsWith(d));
  const errors = (failing: string[]) =>
    setup({
      stored: [...five.map(d => row(d)), row('20-06-2027')],
      counts: five.map(d => count(d)),
      ktmb: {
        ...Object.fromEntries(five.map(d => [d, { JToW: failing.includes(d) ? down : without('05:00:00') }])),
        '20-06-2027': full,
      },
    });

  test('a date that always fails does not keep the others from being read', async () => {
    const s = errors([five[0]]);
    await s.run();
    for (const d of five.slice(1)) expect(s.stored.get(d)?.jToWExcluded).toEqual(['05:00:00']);
    expect(s.stored.get(five[0])?.jToWExcluded).toEqual([]);
  });

  test('three failed dates in a row end the recheck', async () => {
    const s = errors(five);
    await s.run();
    expect(s.asked.filter(isFive).length).toBe(3);
  });

  test('a request that never answers ends at the time limit; what was read before is stored', async () => {
    const s = setup({
      stored: [...five.map(d => row(d)), row('20-06-2027')],
      counts: five.map(d => count(d)),
      ktmb: { ...Object.fromEntries(five.map(d => [d, { JToW: without('05:00:00') }])), '20-06-2027': full },
      budgetMs: 150,
    });
    // which date is third depends on the clock, so make the third request hang
    let asked = 0;
    const answers = s.ktmb;
    for (const d of five) {
      Object.defineProperty(answers, d, {
        get: () => (++asked === 3 ? { JToW: 'never' } : { JToW: without('05:00:00') }),
      });
    }
    const began = performance.now();
    await s.run();
    expect(performance.now() - began).toBeLessThan(2000);
    expect(five.filter(d => s.stored.get(d)?.jToWExcluded?.length === 1).length).toBe(2);
    expect(s.asked.filter(isFive).length).toBe(3);
  });

  test('what KTMB listed goes to zinc as read, whatever is stored', async () => {
    const s = setup({
      stored: [row('20-01-2027'), row('10-02-2027')],
      counts: [count('20-01-2027'), count('20-01-2027', 'WToJ')],
      ktmb: { '20-01-2027': { JToW: ['21:30:00'], WToJ: [] }, '10-02-2027': full },
    });
    await s.run();
    expect(s.writes.flat().map(w => w.date)).toEqual(['10-02-2027']);
    expect(s.reported).toEqual([
      { date: '20-01-2027', direction: 'JToW', times: ['21:30:00'] },
      { date: '20-01-2027', direction: 'WToJ', times: [] },
    ]);
  });

  test('a failed read is not reported; a zinc that refuses the report still gets the schedule', async () => {
    const s = setup({
      stored: [row('20-01-2027'), row('10-02-2027')],
      counts: [count('20-01-2027'), count('20-01-2027', 'WToJ')],
      ktmb: { '20-01-2027': { JToW: without('05:00:00'), WToJ: down }, '10-02-2027': full },
    });
    await s.run();
    expect(s.reported.map(r => r.direction)).toEqual(['JToW']);

    const old = setup({
      stored: [row('20-01-2027'), row('10-02-2027')],
      counts: [count('20-01-2027')],
      ktmb: { '20-01-2027': { JToW: without('05:00:00') }, '10-02-2027': full },
      reportFails: true,
    });
    await old.run();
    expect(old.stored.get('20-01-2027')?.jToWExcluded).toEqual(['05:00:00']);
  });

  test('a run that found a newly opened date does not recheck', async () => {
    const s = setup({
      stored: [row('20-01-2027'), row('10-02-2027')],
      counts: [count('20-01-2027')],
      ktmb: { '20-01-2027': { JToW: without('05:00:00') }, '10-02-2027': full, '11-02-2027': full },
    });
    await s.run();
    expect(s.stored.has('11-02-2027')).toBe(true);
    expect(s.asked.some(a => a.startsWith('20-01'))).toBe(false);
    // the next run has nothing new, and does
    await s.run();
    expect(s.stored.get('20-01-2027')?.jToWExcluded).toEqual(['05:00:00']);
  });

  test('nor does one that found a new date and could not save it', async () => {
    const s = setup({
      stored: [row('20-01-2027'), row('10-02-2027')],
      counts: [count('20-01-2027')],
      ktmb: { '20-01-2027': { JToW: without('05:00:00') }, '10-02-2027': full, '11-02-2027': full },
      saveFails: true,
    });
    await s.run();
    expect(s.stored.has('11-02-2027')).toBe(false);
    expect(s.asked.some(a => a.startsWith('11-02'))).toBe(true);
    expect(s.asked.some(a => a.startsWith('20-01'))).toBe(false);
  });

  test('a change made while KTMB was being read is kept', async () => {
    const ktmb: Answers = { '10-02-2027': full };
    const s = setup({ stored: [row('20-01-2027'), row('10-02-2027')], counts: [count('20-01-2027')], ktmb });
    Object.defineProperty(ktmb, '20-01-2027', {
      get: () => {
        s.stored.set('20-01-2027', row('20-01-2027', [], ['12:00:00']));
        return { JToW: without('05:00:00') };
      },
    });
    await s.run();
    expect(s.stored.get('20-01-2027')).toEqual(row('20-01-2027', ['05:00:00'], ['12:00:00']));
  });

  test('failed booking counts leave the walk done and the open dates alone', async () => {
    const s = setup({
      stored: [row('20-01-2027'), row('10-02-2027')],
      counts: new Error('zinc is down'),
      ktmb: { '10-02-2027': full },
    });
    await s.run();
    expect(s.writes.flat().map(w => w.date)).toEqual(['10-02-2027']);
    expect(s.asked.some(a => a.startsWith('20-01'))).toBe(false);
  });

  test('a cap of 0 turns the recheck off', async () => {
    const s = setup({
      stored: [row('20-01-2027'), row('10-02-2027')],
      counts: [count('20-01-2027')],
      ktmb: { '20-01-2027': { JToW: without('05:00:00') }, '10-02-2027': full },
      cap: 0,
    });
    await s.run();
    expect(s.stored.get('20-01-2027')).toEqual(row('20-01-2027'));
    expect(s.asked.some(a => a.startsWith('20-01'))).toBe(false);
    expect(s.reported).toEqual([]);
  });
});

describe('the walk over the last open date', () => {
  beforeEach(() => {
    setSystemTime(new Date(NOW));
  });
  afterEach(() => {
    setSystemTime();
  });

  test('is guarded too, while a date KTMB just opened is stored as read', async () => {
    const s = setup({
      stored: [row('10-02-2027', ['05:00:00'])],
      ktmb: {
        '10-02-2027': { JToW: ['21:30:00'], WToJ: [] },
        '11-02-2027': { JToW: ['21:30:00'], WToJ: T },
      },
    });
    await s.run();
    expect(s.stored.get('10-02-2027')).toEqual(row('10-02-2027', ['05:00:00']));
    expect(s.stored.get('11-02-2027')).toEqual(row('11-02-2027', without('21:30:00')));
    expect(s.refusals().length).toBe(2);
  });
});

describe('the setting', () => {
  const NAME = 'ATOMI_APP__POPULATOR__RECHECK';
  const load = async (value?: string, extra: string[] = []) => {
    if (value == null) delete process.env[NAME];
    else process.env[NAME] = value;
    try {
      const paths = ['config/app/config.yaml', 'config/app/raichu.config.yaml', ...extra];
      return (await new ConfigLoader('ATOMI_', '__', paths, RootConfig).load()).app.populator.recheck;
    } finally {
      delete process.env[NAME];
    }
  };

  test('is off in the shipped files, and the environment turns it on', async () => {
    expect(await load()).toBe(0);
    expect(await load('5')).toBe(5);
  });

  test('0 in the environment turns it off when a file has it on', async () => {
    const on = `${process.env.TMPDIR ?? '/tmp'}/recheck-on-${process.pid}.yaml`;
    await Bun.write(on, 'app:\n  populator:\n    recheck: 30\n');
    try {
      expect(await load(undefined, [on])).toBe(30);
      expect(await load('0', [on])).toBe(0);
    } finally {
      await rm(on);
    }
  });

  test('listening to the pollers is off in the shipped files, and never longer than 20 seconds', async () => {
    const seconds = 'ATOMI_APP__POPULATOR__POLLERLISTS';
    const paths = ['config/app/config.yaml', 'config/app/raichu.config.yaml'];
    const loaded = async (value?: string) => {
      if (value != null) process.env[seconds] = value;
      try {
        return (await new ConfigLoader('ATOMI_', '__', paths, RootConfig).load()).app.populator.pollerlists;
      } finally {
        delete process.env[seconds];
      }
    };
    expect(await loaded()).toBe(0);
    expect(await loaded('20')).toBe(20);
    await expect(loaded('21')).rejects.toThrow('pollerlists');
    await expect(loaded('false')).rejects.toThrow('pollerlists');
  });

  test('is off when it is not set at all', async () => {
    const asked: string[] = [];
    const zinc = { vBookingCountsDetail: () => asked.push('counts') } as unknown as Api;
    const nothing = {} as never;
    await new Rechecker(zinc, nothing, nothing, nothing, nothing, nothing).Recheck(
      T,
      T,
      new Set(['20-01-2027']),
      new Set(),
    );
    expect(asked).toEqual([]);
  });
});
