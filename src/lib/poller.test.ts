import { describe, expect, test } from 'bun:test';
import type Redis from 'ioredis';
import pino from 'pino';
import { ZincDate } from '../util/zinc_date.ts';
import { Poller } from './poller.ts';

describe('Poller taking turns', () => {
  type Mark = () => Promise<string | null>;
  const run = async (mark?: Mark, dryRun = false, delay = 10) => {
    const order: string[] = [];
    const at: number[] = [];
    const redis = { publish: async () => order.push('publish') } as unknown as Redis;
    const marks = mark && {
      set: async () => {
        order.push('mark');
        return mark();
      },
    };
    const poller = new Poller(pino({ enabled: false }), redis, new ZincDate(), marks);
    const searcher = {
      Search: async () => {
        at.push(performance.now());
        await Bun.sleep(30);
        return [];
      },
    };
    const r = await poller.Poll(searcher, 'l', new Date('2027-01-01'), 'JToW', Date.now(), 500, delay, dryRun);
    const gaps = at.slice(1).map((t, i) => t - at[i]);
    return { order, polls: r.polls, fails: r.fails, gap: gaps.reduce((x, y) => x + y, 0) / gaps.length };
  };

  test('off: nothing is marked', async () => {
    const r = await run();
    expect(new Set(r.order)).toEqual(new Set(['publish']));
  });

  test('on: publishes first, then waits longer when the other set has just polled', async () => {
    const off = await run();
    const on = await run(async () => `other ${Date.now()}`);
    expect(on.order.slice(0, 2)).toEqual(['publish', 'mark']);
    expect(on.gap).toBeGreaterThan(off.gap + 4); // a quarter of a beat of 40 ms, less the noise of timers
  });

  test('on: a store that fails, answers late or never answers does not slow the polling', async () => {
    const off = await run();
    for (const mark of [
      () => Promise.reject(new Error('down')),
      () => Bun.sleep(35).then(() => `other ${Date.now()}`),
      () => new Promise<string | null>(() => {}),
    ] as Mark[]) {
      const on = await run(mark);
      expect(on.fails).toBe(0);
      expect(on.polls).toBeGreaterThanOrEqual(off.polls - 2);
    }
  });

  test('on: a dry run leaves no mark', async () => {
    const r = await run(async () => null, true);
    expect(r.order).toEqual([]);
  });
});
