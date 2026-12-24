import { describe, expect, test } from 'bun:test';
import pino from 'pino';
import type { RootConfig } from '../config/root.config.ts';
import { ZincDate } from '../util/zinc_date.ts';
import { Cli } from './cli.ts';

// test-only values, built from pieces so no secret scanner mistakes them for real ones
const KEY = ['0123', '4567', '89ab', 'cdef'].join('').repeat(2);
const CACHE_PW = ['cache', 'pass', 'word', 'fixture'].join('-');
const DESCOPE = ['descope', 'key', 'fixture'].join('-');

const cfg = {
  app: { platform: 'nitroso', service: 'helium', module: 'pollee', landscape: 'test' },
  cache: new Map([['live', { password: CACHE_PW }]]),
  encryptor: { key: KEY },
  auth: { descope: { id: 'x', key: DESCOPE } },
} as unknown as RootConfig;

// commander keeps one global program, so each case here is one run of it, in this order.
// Runs the real Cli with a debug logger; process.exit is stubbed to throw so a refused run ends the test.
const runCli = async (...argv: string[]) => {
  const lines: string[] = [];
  const logger = pino({ level: 'debug' }, { write: (s: string) => void lines.push(s) });
  const nothing = {} as never;
  const streamed: unknown[] = [];
  const streamer = { Run: async (e: unknown) => void streamed.push(e) } as never;
  const cli = new Cli(logger, cfg, new ZincDate(), nothing, nothing, nothing, nothing, nothing, streamer, nothing);
  const realExit = process.exit;
  const realArgv = process.argv;
  let code: number | undefined;
  process.exit = ((c?: number) => {
    code = c ?? 0;
    throw new Error('exit');
  }) as never;
  process.argv = ['bun', 'index.js', ...argv];
  try {
    await cli.start();
  } catch {
    // the stubbed exit
  } finally {
    process.exit = realExit;
    process.argv = realArgv;
  }
  return { lines: lines.join('\n'), code, streamed };
};

describe('the real CLI logs no secret', () => {
  test('a sealed session that cannot be opened stops at once and logs none of the values', async () => {
    const sealed = 'aabbccdd:00112233445566778899aabbccddeeff00';
    const r = await runCli(
      'multi-watch',
      '-d',
      '[{"date":"01-01-2027","from":"JToW"}]',
      '-s',
      JSON.stringify([{ mode: 'mobile', type: 'held', delay: 10, sealed, account: 'a1b2c3d4e5f6' }]),
      '-i',
      '1',
    );
    expect(r.code).toBe(1);
    expect(r.streamed).toEqual([]); // nothing was polled
    expect(r.lines).toContain('could not be opened');
    for (const secret of [KEY, CACHE_PW, DESCOPE, sealed]) expect(r.lines).not.toContain(secret);
  });

  test('the start-up debug line does not hold the passwords or the key', async () => {
    const r = await runCli('get'); // a command with missing arguments ends right after start-up
    expect(r.lines).toContain('Starting CLI');
    for (const secret of [KEY, CACHE_PW, DESCOPE]) expect(r.lines).not.toContain(secret);
  });
});
