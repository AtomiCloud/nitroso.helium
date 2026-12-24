import { describe, expect, test } from 'bun:test';
import { createCipheriv } from 'node:crypto';
import type Redis from 'ioredis';
import pino from 'pino';
import type { StreamSpec } from '../domain/interface.ts';
import { ZincDate } from '../util/zinc_date.ts';
import { Poller } from './poller.ts';
import {
  type AccountRef,
  DEAD_SESSION_ALARM,
  SessionWatchdog,
  accountOf,
  deadKey,
  fingerprint,
  isAuthFailure,
  openSessions,
  unseal,
} from './session_pool.ts';

// test-only keys (the test vectors below were sealed with them), built from pieces so no secret scanner mistakes them for real ones
const HEX16 = ['0123', '4567', '89ab', 'cdef'].join('');
const KEY16 = HEX16;
const KEY32 = HEX16 + HEX16;
const TOKEN = 'fake-userData-token-for-tests';
// Made by tin's own encryptor (lib/encryptor, Go) with the keys above: the two sides must agree.
const FROM_GO_32 =
  '5ce79f868aeee36ce380068c:a259957bb2228681532f3cc6cda67a3287620cf426b6d52d7571345210de52e64df939221add182ebf29199b7d';
const FROM_GO_16 =
  '031dffb452136a76d08f0636:cb53773d407feefbd0c7250e8026a42258e1d3c72ea084fe35ae52c31bbe1bcb982ac98633104f321a86401b5b';

const seal = (plain: string, key: string): string => {
  const nonce = Buffer.alloc(12, 7);
  const c = createCipheriv(`aes-${key.length * 8}-gcm` as 'aes-256-gcm', Buffer.from(key), nonce);
  const enc = Buffer.concat([c.update(plain, 'utf8'), c.final(), c.getAuthTag()]);
  return `${nonce.toString('hex')}:${enc.toString('hex')}`;
};

// A logger that keeps what it is told, to check what lands in the logs.
const capture = () => {
  const lines: string[] = [];
  const logger = pino({ level: 'debug' }, { write: (s: string) => void lines.push(s) });
  return { logger, lines };
};

describe('unseal', () => {
  test('opens what tin sealed (AES-256 and AES-128 keys)', () => {
    expect(unseal(FROM_GO_32, KEY32)).toBe(TOKEN);
    expect(unseal(FROM_GO_16, KEY16)).toBe(TOKEN);
  });

  test('round trip with the same format', () => {
    expect(unseal(seal(TOKEN, KEY32), KEY32)).toBe(TOKEN);
  });

  test('wrong key, bad text or odd key length fail without the secrets in the message', () => {
    const bad: Array<() => string> = [
      () => unseal(FROM_GO_32, 'fedcba9876543210fedcba9876543210'),
      () => unseal('not-sealed', KEY32),
      () => unseal(FROM_GO_32, 'short'),
      () => unseal('aa:bb', KEY32),
    ];
    for (const f of bad) {
      let message = '';
      try {
        f();
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message).not.toBe('');
      for (const secret of [TOKEN, KEY32, FROM_GO_32]) expect(message).not.toContain(secret);
    }
  });
});

describe('openSessions', () => {
  const base: StreamSpec = { mode: 'mobile', type: 'held', delay: 10, spoofIp: true };

  test('a sealed spec gets its token in memory; the sealed text is gone; the account is named by a fingerprint', () => {
    const [s] = openSessions([{ ...base, sealed: FROM_GO_32, account: 'a1b2c3d4e5f6' }], KEY32);
    expect(s.token).toBe(TOKEN);
    expect(s.sealed).toBeUndefined();
    expect(accountOf(s)).toEqual({ id: 'a1b2c3d4e5f6', fp: fingerprint(FROM_GO_32) });
  });

  test('the session fingerprint tin sends wins; a plain token with an account is named too', () => {
    const [s] = openSessions([{ ...base, sealed: FROM_GO_32, account: 'a1b2c3d4e5f6', accountFp: 'cafe0001' }], KEY32);
    expect(accountOf(s)).toEqual({ id: 'a1b2c3d4e5f6', fp: 'cafe0001' });
    const plain = { ...base, token: TOKEN, account: 'a1b2c3d4e5f6', accountFp: 'cafe0001' };
    expect(accountOf(openSessions([plain], undefined)[0])).toEqual({ id: 'a1b2c3d4e5f6', fp: 'cafe0001' });
  });

  test('a plain token (the old way) passes through, with no key needed', () => {
    const spec = { ...base, token: TOKEN };
    expect(openSessions([spec], undefined)).toEqual([spec]);
    expect(accountOf(spec)).toBeUndefined();
  });

  test('sealed without a key stops with a clear message', () => {
    expect(() => openSessions([{ ...base, sealed: FROM_GO_32 }], undefined)).toThrow(/ENCRYPTOR__KEY/);
    expect(() => openSessions([{ ...base, sealed: FROM_GO_32 }], '')).toThrow(/ENCRYPTOR__KEY/);
  });
});

describe('isAuthFailure', () => {
  test('KTMB session answers count, other errors do not', () => {
    expect(isAuthFailure('KTMB mobile API error on https://x/Station: ["Please login to continue."]')).toBe(true);
    expect(isAuthFailure('Unauthorized')).toBe(true);
    expect(isAuthFailure('KTMB mobile API error on https://x/Trip: ["Too many requests"]')).toBe(false);
    expect(isAuthFailure('fetch failed')).toBe(false);
  });
});

describe('SessionWatchdog', () => {
  const acct: AccountRef = { id: 'a1b2c3d4e5f6', fp: '5ce79f86' };
  const dead = 'KTMB mobile API error on https://x/Station: ["Please login to continue."]';

  // A fake Redis with real SET NX EX semantics (one key, no clock needed)
  const fakeRedis = () => {
    const keys = new Map<string, { value: string; ex: number }>();
    const calls: unknown[][] = [];
    const redis = {
      set: async (k: string, v: string, ...args: unknown[]) => {
        calls.push([k, v, ...args]);
        if (args.includes('NX') && keys.has(k)) return null;
        keys.set(k, { value: v, ex: Number(args[args.indexOf('EX') + 1]) });
        return 'OK';
      },
    } as unknown as Redis;
    return { redis, keys, calls };
  };
  const tick = () => Bun.sleep(5);

  test('raises one alarm for the account and marks it dead for an hour', async () => {
    const { logger, lines } = capture();
    const { redis, keys } = fakeRedis();
    const w = new SessionWatchdog(logger, redis);
    for (let i = 0; i < 50; i++) w.failed(acct, dead);
    await tick();
    const alarms = lines.filter(l => l.includes(DEAD_SESSION_ALARM));
    expect(alarms.length).toBe(1);
    expect(JSON.parse(alarms[0])).toMatchObject({
      level: 50,
      event: 'ktmb_pool_session_dead',
      account: acct.id,
      fp: acct.fp,
    });
    expect(keys.get(deadKey(acct))?.ex).toBe(3600);
  });

  test('a second pod within the hour sees the marker and stays quiet', async () => {
    const { logger, lines } = capture();
    const { redis } = fakeRedis();
    const pod1 = new SessionWatchdog(logger, redis);
    const pod2 = new SessionWatchdog(logger, redis);
    for (let i = 0; i < 5; i++) pod1.failed(acct, dead);
    await tick();
    for (let i = 0; i < 5; i++) pod2.failed(acct, dead);
    await tick();
    expect(lines.filter(l => l.includes(DEAD_SESSION_ALARM)).length).toBe(1);
  });

  test('a new session for the same account (new fingerprint) is a new alarm', async () => {
    const { logger, lines } = capture();
    const { redis } = fakeRedis();
    for (const fp of ['11111111', '22222222']) {
      const w = new SessionWatchdog(logger, redis);
      for (let i = 0; i < 3; i++) w.failed({ ...acct, fp }, dead);
      await tick();
    }
    expect(lines.filter(l => l.includes(DEAD_SESSION_ALARM)).length).toBe(2);
  });

  test('no alarm for other errors, for fewer than 3 in a row, or after a good poll', async () => {
    const { logger, lines } = capture();
    const { redis, calls } = fakeRedis();
    const w = new SessionWatchdog(logger, redis);
    for (let i = 0; i < 20; i++) w.failed(acct, 'fetch failed');
    w.failed(acct, dead);
    w.failed(acct, dead);
    w.ok(acct);
    w.failed(acct, dead);
    w.failed(acct, dead);
    await tick();
    expect(calls.length).toBe(0);
    expect(lines.filter(l => l.includes(DEAD_SESSION_ALARM)).length).toBe(0);
  });

  test('Redis down: still one alarm for this pod, polling is not touched', async () => {
    const { logger, lines } = capture();
    const redis = { set: async () => Promise.reject(new Error('down')) } as unknown as Redis;
    const w = new SessionWatchdog(logger, redis);
    for (let i = 0; i < 10; i++) w.failed(acct, dead);
    await tick();
    expect(lines.filter(l => l.includes(DEAD_SESSION_ALARM)).length).toBe(1);
  });

  test('nothing the watchdog logs holds the token, the sealed text or the key', async () => {
    const { logger, lines } = capture();
    const { redis } = fakeRedis();
    const [spec] = openSessions(
      [{ mode: 'mobile', type: 'held', delay: 1, sealed: FROM_GO_32, account: acct.id }],
      KEY32,
    );
    const w = new SessionWatchdog(logger, redis);
    for (let i = 0; i < 5; i++) w.failed(accountOf(spec)!, dead);
    await tick();
    const all = lines.join('\n');
    expect(all).toContain(DEAD_SESSION_ALARM);
    for (const secret of [TOKEN, KEY32, FROM_GO_32]) expect(all).not.toContain(secret);
  });
});

describe('Poller with a pool account', () => {
  const run = async (searchError: string | undefined, account?: AccountRef, dryRun = false) => {
    const { logger, lines } = capture();
    const sets: string[] = [];
    const redis = {
      publish: async () => 1,
      set: async (k: string) => {
        sets.push(k);
        return 'OK';
      },
    } as unknown as Redis;
    const poller = new Poller(logger, redis, new ZincDate(), undefined, new SessionWatchdog(logger, redis));
    const searcher = {
      Search: async () => {
        if (searchError) throw new Error(searchError);
        return [];
      },
    };
    const r = await poller.Poll(searcher, 'l', new Date('2027-01-01'), 'JToW', Date.now(), 200, 1, dryRun, account);
    await Bun.sleep(5);
    return { r, lines, sets };
  };
  const acct: AccountRef = { id: 'a1b2c3d4e5f6', fp: '5ce79f86' };

  test('a dead session ends the stream after 11 failures and raises one alarm', async () => {
    const { r, lines, sets } = await run('KTMB mobile API error: ["Please login to continue."]', acct);
    expect(r.fails).toBe(11);
    expect(sets).toEqual([deadKey(acct)]);
    expect(lines.filter(l => l.includes(DEAD_SESSION_ALARM)).length).toBe(1);
  });

  test('a healthy session raises nothing', async () => {
    const { sets, lines } = await run(undefined, acct);
    expect(sets).toEqual([]);
    expect(lines.some(l => l.includes(DEAD_SESSION_ALARM))).toBe(false);
  });

  test('a stream with no pool account, or a dry run, never marks anything', async () => {
    expect((await run('Please login to continue.', undefined)).sets).toEqual([]);
    expect((await run('Please login to continue.', acct, true)).sets).toEqual([]);
  });
});
