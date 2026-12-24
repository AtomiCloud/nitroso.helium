import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import pino from 'pino';
import type { From } from '../domain/interface.ts';
import type { SearcherBuilder } from '../domain/searcher/builder.ts';
import type { DetailFactory } from '../errors/error_utility.ts';
import { ZincDate } from '../util/zinc_date.ts';
import { Utility } from '../utility.ts';
import { Checker } from './checker.ts';
import { nextExclusions } from './exclusions.ts';
import { Populator } from './populator.ts';
import { RECHECK_DATES, Rechecker, SLOT_MS, recheckTargets } from './rechecker.ts';
import type { ReleaseBoost } from './release_boost.ts';
import { Updater } from './updater.ts';
import type { Api } from './zinc/Api.ts';
import type { BookingCountRes, SchedulePrincipalReq, SchedulePrincipalRes } from './zinc/data-contracts.ts';

const T = ['05:00:00', '08:30:00', '12:00:00', '18:00:00', '21:30:00'];
const NOW = Date.parse('2027-01-04T02:00:00Z'); // 10:00 in Singapore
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

describe('recheckTargets', () => {
  test('only open dates with waiting bookings, once each, with the directions wanted', () => {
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
    expect(recheckTargets(counts, open, new Set(['13-01-2027']), NOW, 30)).toEqual([
      { date: '10-01-2027', directions: ['JToW'] },
      { date: '12-01-2027', directions: ['JToW', 'WToJ'] },
    ]);
  });

  test('never today in Singapore, whose departed trains KTMB no longer lists', () => {
    const open = new Set(['04-01-2027', '05-01-2027', '06-01-2027']);
    const counts = [...open].map(d => count(d));
    const dates = (now: string) =>
      recheckTargets(counts, open, new Set(), Date.parse(now), 30).map(t => t.date.slice(0, 2));
    expect(dates('2027-01-04T15:59:00Z')).toEqual(['05', '06']);
    // already the 5th in Singapore
    expect(dates('2027-01-04T16:00:00Z')).toEqual(['06']);
  });

  test('at most the cap per run, and every date gets its turn', () => {
    const all = days(70);
    const run = (i: number) =>
      recheckTargets(
        all.map(d => count(d)),
        new Set(all),
        new Set(),
        NOW + i * SLOT_MS,
        RECHECK_DATES,
      ).map(t => t.date);
    const runs = [run(0), run(1), run(2)];
    for (const r of runs) {
      expect(r.length).toBe(30);
      expect(new Set(r).size).toBe(30);
    }
    expect(new Set(runs.flat()).size).toBe(70);
  });
});

// The real updater, checker, populator and rechecker over a fake KTMB and a fake zinc.
type Answers = Record<string, Partial<Record<From, string[] | Error>>>;

const setup = (o: {
  stored: SchedulePrincipalRes[];
  counts?: BookingCountRes[] | Error;
  ktmb: Answers;
  cap?: number;
}) => {
  const zincDate = new ZincDate();
  const stored = new Map(o.stored.map(r => [r.date as string, r]));
  const writes: SchedulePrincipalReq[][] = [];
  const asked: string[] = [];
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
    vScheduleBulkUpdate: (_: string, req: { schedules: SchedulePrincipalReq[] }) => {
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
        return a.map(t => ({ departure_time: t.slice(0, 5) }));
      },
    }),
  } as unknown as SearcherBuilder;
  const utility = new Utility({ toDetail: (p: unknown) => p } as unknown as DetailFactory);
  const populator = new Populator({ delay: 0.001 }, logger, builder);
  const boost = { Add: async () => {} } as unknown as ReleaseBoost;
  const updater = new Updater(
    zinc,
    utility,
    zincDate,
    new Checker(zinc, utility, zincDate),
    logger,
    populator,
    boost,
    new Rechecker(zinc, utility, zincDate, logger, populator, o.cap),
  );
  const refusals = () => logs.filter(l => (l.level as number) === 40).map(l => l.msg as string);
  const summary = () => logs.find(l => l.msg === 'Rechecked open dates');
  return { run: () => updater.Update(), writes, asked, stored, refusals, summary, logs };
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

  test('a KTMB error keeps what was read before it', async () => {
    const s = setup({
      stored: [row('20-01-2027'), row('21-01-2027'), row('22-01-2027'), row('10-02-2027')],
      counts: ['20', '21', '22'].map(d => count(`${d}-01-2027`)),
      ktmb: {
        '20-01-2027': { JToW: without('05:00:00') },
        '21-01-2027': { JToW: new Error('KTMB is down') },
        '22-01-2027': { JToW: without('05:00:00') },
        '10-02-2027': full,
      },
    });
    await s.run();
    expect(s.stored.get('20-01-2027')?.jToWExcluded).toEqual(['05:00:00']);
    expect(s.asked).not.toContain('22-01-2027 JToW');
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
      ktmb: { '10-02-2027': full, '11-02-2027': full },
    });
    await s.run();
    expect(s.writes.flat().map(w => w.date)).toEqual(['10-02-2027', '11-02-2027']);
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
