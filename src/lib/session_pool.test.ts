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
  GIVE_UP_AFTER,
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
  test('only the KTMB session answer counts', () => {
    expect(isAuthFailure('KTMB mobile API error on https://x/Station: ["Please login to continue."]')).toBe(true);
    expect(isAuthFailure('KTMB mobile API error on https://x/Trip: ["Too many requests"]')).toBe(false);
    expect(isAuthFailure('Unauthorized')).toBe(false);
    expect(isAuthFailure('fetch failed')).toBe(false);
  });
});

const acct: AccountRef = { id: 'a1b2c3d4e5f6', fp: '5ce79f86' };
const deadText = 'KTMB mobile API error on https://x/Station: ["Please login to continue."]';

// A fake Redis with real SET NX EX semantics (one key, no clock needed)
const fakeRedis = () => {
  const keys = new Map<string, { value: string; ex: number }>();
  const calls: unknown[][] = [];
  const redis = {
    publish: async () => 1,
    set: async (k: string, v: string, ...args: unknown[]) => {
      await Bun.sleep(5); // a network round trip
      calls.push([k, v, ...args]);
      if (args.includes('NX') && keys.has(k)) return null;
      keys.set(k, { value: v, ex: Number(args[args.indexOf('EX') + 1]) });
      return 'OK';
    },
  } as unknown as Redis;
  return { redis, keys, calls };
};
const tick = () => Bun.sleep(10);
const alarmsIn = (lines: string[]) => lines.filter(l => l.includes(DEAD_SESSION_ALARM));

// Runs `n` parallel streams of one account through the real Poller, like Streamer does.
// `answer(stream, call)` throws a message to fail that poll, or returns to succeed.
const runStreams = async (
  n: number,
  answer: (stream: number, call: number) => void,
  opts: {
    watchdog?: SessionWatchdog;
    redis?: ReturnType<typeof fakeRedis>;
    account?: AccountRef;
    dryRun?: boolean;
  } = {},
) => {
  const cap = capture();
  const fake = opts.redis ?? fakeRedis();
  const watchdog = opts.watchdog ?? new SessionWatchdog(cap.logger, fake.redis);
  const poller = new Poller(cap.logger, fake.redis, new ZincDate(), undefined, watchdog);
  const results = await Promise.all(
    Array.from({ length: n }, (_, i) => {
      let call = 0;
      const searcher = {
        Search: async () => {
          answer(i, call++);
          return [];
        },
      };
      const account = 'account' in opts ? opts.account : acct;
      return poller.Poll(
        searcher,
        `s#${i}`,
        new Date('2027-01-01'),
        'JToW',
        Date.now(),
        150,
        1,
        opts.dryRun ?? false,
        account,
      );
    }),
  );
  // no wait here: the alarm and the marker must be out when the last stream returns, as cli.ts exits then
  return { results, lines: cap.lines, sets: fake.calls, keys: fake.keys };
};
const fail = () => {
  throw new Error(deadText);
};

describe('a dead session, seen through the real Poller with parallel streams', () => {
  test('15 streams that each fail once on a healthy account: no alarm, no marker', async () => {
    const r = await runStreams(15, (_s, call) => call === 0 && fail());
    expect(r.results.every(x => x.fails === 1 && x.polls > 1)).toBe(true);
    expect(r.sets).toEqual([]);
    expect(alarmsIn(r.lines).length).toBe(0);
  });

  test('15 streams that each fail 10 times in a row, then recover: still no alarm', async () => {
    const r = await runStreams(15, (_s, call) => call < 10 && fail());
    expect(r.results.every(x => x.fails === 10 && x.polls > 1)).toBe(true);
    expect(r.sets).toEqual([]);
  });

  test('every stream gives up on "please login": exactly one alarm, one marker for an hour', async () => {
    const r = await runStreams(15, fail);
    expect(r.results.every(x => x.fails === GIVE_UP_AFTER && x.polls === 0)).toBe(true);
    expect(r.sets.length).toBe(1);
    expect(r.keys.get(deadKey(acct))?.ex).toBe(3600);
    const alarms = alarmsIn(r.lines);
    expect(alarms.length).toBe(1);
    expect(JSON.parse(alarms[0])).toMatchObject({
      level: 50,
      event: 'ktmb_pool_session_dead',
      account: acct.id,
      fp: acct.fp,
    });
  });

  test('one healthy stream among dead ones: the account is alive, no alarm', async () => {
    const r = await runStreams(15, s => s === 7 || fail());
    expect(r.sets).toEqual([]);
    expect(alarmsIn(r.lines).length).toBe(0);
  });

  test('a stream that gave up on another error as well does not count the account dead', async () => {
    const r = await runStreams(3, (_s, call) => {
      if (call === 5) throw new Error('fetch failed');
      fail();
    });
    expect(r.sets).toEqual([]);
  });

  test('a stream with no pool account, or a dry run, never marks anything', async () => {
    expect((await runStreams(3, fail, { account: undefined })).sets).toEqual([]);
    expect((await runStreams(3, fail, { dryRun: true })).sets).toEqual([]);
  });

  test('a second pod within the hour sees the marker and stays quiet; a new session alarms again', async () => {
    const fake = fakeRedis();
    const one = await runStreams(2, fail, { redis: fake });
    const two = await runStreams(2, fail, { redis: fake });
    expect(alarmsIn(one.lines).length).toBe(1);
    expect(alarmsIn(two.lines).length).toBe(0);
    const three = await runStreams(2, fail, { redis: fake, account: { ...acct, fp: '22222222' } });
    expect(alarmsIn(three.lines).length).toBe(1);
  });

  test('Redis down: still one alarm for this pod, polling is not touched', async () => {
    const down = {
      publish: async () => 1,
      set: async () => Promise.reject(new Error('down')),
    } as unknown as Redis;
    const r = await runStreams(3, fail, { redis: { redis: down, keys: new Map(), calls: [] } });
    expect(alarmsIn(r.lines).length).toBe(1);
  });

  test('nothing logged holds the token, the sealed text or the key', async () => {
    const [spec] = openSessions(
      [{ mode: 'mobile', type: 'held', delay: 1, sealed: FROM_GO_32, account: acct.id }],
      KEY32,
    );
    const r = await runStreams(3, fail, { account: accountOf(spec) });
    const all = r.lines.join('\n');
    expect(all).toContain(DEAD_SESSION_ALARM);
    for (const secret of [TOKEN, KEY32, FROM_GO_32]) expect(all).not.toContain(secret);
  });
});

describe('SessionWatchdog on its own', () => {
  test('a stream that finished healthy still counts: one that gives up right after cannot mark the account', async () => {
    const cap = capture();
    const { redis, calls } = fakeRedis();
    const w = new SessionWatchdog(cap.logger, redis);
    w.start(acct, 'a');
    w.start(acct, 'b');
    w.ok(acct, 'a');
    w.end(acct, 'a'); // a finished with good polls
    for (let i = 0; i < GIVE_UP_AFTER; i++) w.failed(acct, 'b', deadText);
    await w.gaveUp(acct, 'b');
    expect(calls).toEqual([]);
  });

  test('a stream that ends its run without giving up clears the others that did', async () => {
    const cap = capture();
    const { redis, calls } = fakeRedis();
    const w = new SessionWatchdog(cap.logger, redis);
    w.start(acct, 'a');
    w.start(acct, 'b');
    for (let i = 0; i < GIVE_UP_AFTER; i++) w.failed(acct, 'a', deadText);
    w.gaveUp(acct, 'a');
    w.end(acct, 'b'); // b ended fine: the account is alive
    await tick();
    expect(calls).toEqual([]);
  });

  test('a good poll after others gave up clears them', async () => {
    const cap = capture();
    const { redis, calls } = fakeRedis();
    const w = new SessionWatchdog(cap.logger, redis);
    w.start(acct, 'a');
    w.start(acct, 'b');
    for (let i = 0; i < GIVE_UP_AFTER; i++) w.failed(acct, 'a', deadText);
    w.gaveUp(acct, 'a');
    w.ok(acct, 'b');
    for (let i = 0; i < GIVE_UP_AFTER; i++) w.failed(acct, 'b', deadText);
    w.gaveUp(acct, 'b');
    await tick();
    expect(calls).toEqual([]); // 'a' was cleared by b's good poll; b alone is not everyone
  });
});
