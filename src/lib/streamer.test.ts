import { describe, expect, test } from 'bun:test';
import { createCipheriv } from 'node:crypto';
import type Redis from 'ioredis';
import pino from 'pino';
import type { SearcherBuilder } from '../domain/searcher/builder.ts';
import type { StreamSpec } from '../domain/interface.ts';
import { ZincDate } from '../util/zinc_date.ts';
import { buildPoller } from './poller_factory.ts';
import { DEAD_SESSION_ALARM, openSessions } from './session_pool.ts';
import { Streamer } from './streamer.ts';

// test-only key, built from pieces so no secret scanner mistakes it for a real one
const KEY = ['0123', '4567', '89ab', 'cdef'].join('').repeat(2);
const TOKEN = 'fake-userData-token-for-tests';

const seal = (plain: string): string => {
  const nonce = Buffer.alloc(12, 3);
  const c = createCipheriv('aes-256-gcm', Buffer.from(KEY), nonce);
  const enc = Buffer.concat([c.update(plain, 'utf8'), c.final(), c.getAuthTag()]);
  return `${nonce.toString('hex')}:${enc.toString('hex')}`;
};

// What `multi-watch` does with the -s it was given, end to end: open the sealed session, build the
// stream, poll, and (when KTMB says "please login" to every stream) raise the alarm. Real Streamer,
// real poller as index.ts builds it; only KTMB and Redis are fakes.
describe('multi-watch with a sealed session, through Streamer and the poller index.ts builds', () => {
  const run = async (answer: (token: string | undefined) => void, spec: Partial<StreamSpec>) => {
    const lines: string[] = [];
    const logger = pino({ level: 'debug' }, { write: (s: string) => void lines.push(s) });
    const sets: string[] = [];
    const redis = {
      publish: async () => 1,
      set: async (k: string) => {
        await Bun.sleep(5); // a network round trip
        sets.push(k);
        return 'OK';
      },
    } as unknown as Redis;
    const used: Array<string | undefined> = [];
    const builder = {
      BuildForStream: async (s: StreamSpec) => ({
        Search: async () => {
          used.push(s.token);
          answer(s.token);
          return [];
        },
      }),
    } as unknown as SearcherBuilder;
    const specs = openSessions([{ mode: 'mobile', type: 'held', delay: 1, ...spec }], KEY);
    const entries = [0, 1, 2].map(i => ({ d: new Date(`2027-01-0${i + 1}`), from: 'JToW' as const, spec: specs[0] }));
    const streamer = new Streamer(logger, builder, buildPoller(logger, redis, new ZincDate(), false), new ZincDate());
    // no wait after Run: cli.ts exits as soon as it returns, so the alarm and marker must be out
    await streamer.Run(entries, Date.now(), 150);
    return { lines, sets, used };
  };
  const dead = () => {
    throw new Error('KTMB mobile API error on https://x/Station: ["Please login to continue."]');
  };

  test('the stream polls with the opened token, and a dead session raises one alarm and one marker', async () => {
    const r = await run(dead, { sealed: seal(TOKEN), account: 'a1b2c3d4e5f6' });
    expect(new Set(r.used)).toEqual(new Set([TOKEN]));
    expect(r.sets.length).toBe(1);
    expect(r.sets[0]).toMatch(/^ktmb:pool:dead:a1b2c3d4e5f6:[0-9a-f]{8}$/);
    expect(r.lines.filter(l => l.includes(DEAD_SESSION_ALARM)).length).toBe(1);
    const all = r.lines.join('\n');
    expect(all).not.toContain(TOKEN);
    expect(all).not.toContain(KEY);
  });

  test('a healthy session raises nothing', async () => {
    const r = await run(() => {}, { sealed: seal(TOKEN), account: 'a1b2c3d4e5f6' });
    expect(r.sets).toEqual([]);
    expect(r.lines.some(l => l.includes(DEAD_SESSION_ALARM))).toBe(false);
  });

  test('the old way (a plain token, no account) polls with it and watches nothing', async () => {
    const r = await run(dead, { token: TOKEN });
    expect(new Set(r.used)).toEqual(new Set([TOKEN]));
    expect(r.sets).toEqual([]);
  });
});
