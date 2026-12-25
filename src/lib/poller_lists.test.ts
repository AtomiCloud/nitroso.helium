import { afterEach, describe, expect, test } from 'bun:test';
import Redis from 'ioredis';
import pino from 'pino';
import type { From } from '../domain/interface.ts';
import { ZincDate } from '../util/zinc_date.ts';
import { MAX_LISTEN_MS, PollerLists, departures, scheduleChannel } from './poller_lists.ts';

const SECRET = 'made-up-password';
const bulk = (s: string) => `$${Buffer.byteLength(s)}\r\n${s}\r\n`;
const message = (channel: string, text: string) => `*3\r\n${bulk('message')}${bulk(channel)}${bulk(text)}`;

const stop: (() => void)[] = [];
afterEach(() => {
  for (const f of stop.splice(0)) f();
});

// A pretend Redis on this machine. It notes every command and publishes `lists`
// to whoever subscribes, twice, as busy pollers do.
const pretend = (lists: Record<string, string>, refuse = false) => {
  const commands: string[][] = [];
  const state = { open: 0 };
  const server = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      open() {
        state.open++;
      },
      close() {
        state.open--;
      },
      data(socket, bytes) {
        const words = bytes.toString().split('\r\n');
        for (let i = 0; i < words.length; ) {
          if (!words[i].startsWith('*')) {
            i++;
            continue;
          }
          const n = Number(words[i].slice(1));
          const command = Array.from({ length: n }, (_, k) => words[i + 2 + 2 * k]);
          i += 1 + 2 * n;
          commands.push(command);
          const [name, ...args] = command;
          if (name === 'auth') socket.write(refuse ? '-WRONGPASS invalid password\r\n' : '+OK\r\n');
          else if (refuse) socket.write('-NOAUTH Authentication required.\r\n');
          else if (name === 'subscribe') {
            args.forEach((c, k) => {
              socket.write(`*3\r\n${bulk('subscribe')}${bulk(c)}:${k + 1}\r\n`);
            });
            for (const c of args) if (lists[c] != null) socket.write(message(c, lists[c]) + message(c, '{"23:59":1}'));
          } else if (name === 'unsubscribe') socket.write(`*3\r\n${bulk('unsubscribe')}${bulk(args[0])}:0\r\n`);
          else socket.write('+OK\r\n');
        }
      },
    },
  });
  const redis = new Redis({
    host: '127.0.0.1',
    port: server.port,
    password: SECRET,
    keyPrefix: 'some:',
    lazyConnect: true,
    retryStrategy: () => null,
  });
  stop.push(() => {
    redis.disconnect();
    server.stop(true);
  });
  return { redis, commands, state, names: () => [...new Set(commands.map(c => c[0]))] };
};

const J = scheduleChannel('JToW', '20-01-2027');
const W = scheduleChannel('WToJ', '20-01-2027');
const date = new ZincDate().from('20-01-2027');
const both = [{ date, directions: ['JToW', 'WToJ'] as From[] }];

const reader = (redis: Redis, ms = 200) => {
  const logs: string[] = [];
  const logger = pino({ level: 'trace' }, { write: (s: string) => void logs.push(s) });
  return { logs, lists: new PollerLists(redis, new ZincDate(), logger, ms) };
};

describe('PollerLists', () => {
  test('takes the first list of each channel, sold-out trains included, then leaves at once', async () => {
    const p = pretend({ [J]: '{"08:30":0,"05:00":4}', [W]: '{"11:00":2}' });
    const began = performance.now();
    expect(await reader(p.redis, 5000).lists.Read(both)).toEqual([
      { date, direction: 'JToW', times: ['08:30:00', '05:00:00'] },
      { date, direction: 'WToJ', times: ['11:00:00'] },
    ]);
    expect(performance.now() - began).toBeLessThan(2000);
    await Bun.sleep(50);
    expect(p.state.open).toBe(0);
  });

  test('says nothing to Redis but AUTH, SUBSCRIBE and UNSUBSCRIBE, with exact channel names', async () => {
    const p = pretend({ [J]: '{"08:30":0}' });
    await reader(p.redis).lists.Read(both);
    expect(p.names().sort()).toEqual(['auth', 'subscribe', 'unsubscribe']);
    expect(p.commands.filter(c => c[0] === 'subscribe')).toEqual([['subscribe', J, W]]);
    expect(p.commands.filter(c => c[0] === 'unsubscribe')).toEqual([['unsubscribe', J]]);
  });

  test('a silent channel is left out when the time is up, and the connection is closed', async () => {
    const p = pretend({ [J]: '{"08:30":3}' });
    const began = performance.now();
    const heard = await reader(p.redis, 300).lists.Read(both);
    expect(heard.map(h => h.direction)).toEqual(['JToW']);
    expect(performance.now() - began).toBeGreaterThanOrEqual(290);
    await Bun.sleep(50);
    expect(p.state.open).toBe(0);
  });

  test('never listens longer than 20 seconds, whatever is configured', async () => {
    expect(MAX_LISTEN_MS).toBe(20_000);
    const p = pretend({});
    const real = globalThis.setTimeout;
    const waits: number[] = [];
    globalThis.setTimeout = ((f: () => void, ms: number) => {
      waits.push(ms);
      return real(f, Math.min(ms, 100));
    }) as unknown as typeof setTimeout;
    try {
      expect(await reader(p.redis, 3_600_000).lists.Read(both)).toEqual([]);
    } finally {
      globalThis.setTimeout = real;
    }
    expect(Math.max(...waits)).toBe(20_000);
  });

  test('a list without trains, or that is not a list, is silence: KTMB is asked', async () => {
    for (const bad of ['{}', '[]', 'null', '7', 'oops', '{"error":1}', '{"08:30":1,"x":2}']) {
      expect(departures(bad)).toEqual([]);
      expect(await reader(pretend({ [J]: bad, [W]: bad }).redis, 2000).lists.Read(both)).toEqual([]);
    }
  });

  test('a refused login or no Redis at all is silence too, and no password is logged', async () => {
    const refused = reader(pretend({ [J]: '{"08:30":1}' }, true).redis, 500);
    expect(await refused.lists.Read(both)).toEqual([]);
    const gone = reader(new Redis({ host: '127.0.0.1', port: 1, password: SECRET, lazyConnect: true }), 500);
    expect(await gone.lists.Read(both)).toEqual([]);
    for (const { logs } of [refused, gone]) {
      expect(logs.join('')).toContain('could not listen to the pollers');
      expect(logs.join('')).not.toContain(SECRET);
    }
  });

  test('off, or nothing to ask: no connection', async () => {
    const p = pretend({ [J]: '{"08:30":1}' });
    expect(await reader(p.redis, 0).lists.Read(both)).toEqual([]);
    expect(await reader(p.redis).lists.Read([])).toEqual([]);
    expect(p.commands).toEqual([]);
  });
});
