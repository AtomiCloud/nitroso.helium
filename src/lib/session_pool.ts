import { createDecipheriv, createHash } from 'node:crypto';
import type Redis from 'ioredis';
import type { Logger } from 'pino';
import type { StreamSpec } from '../domain/interface.ts';

// A pool account as the pollee knows it: tin's short id (a hash of the email, never the email) and a
// fingerprint of the sealed session, so a re-login (a new session) is a new account for the alarm.
interface AccountRef {
  id: string;
  fp: string;
}

const fingerprint = (s: string): string => createHash('sha256').update(s).digest('hex').slice(0, 8);

const GCM_TAG_BYTES = 16;

/**
 * Opens a session sealed by tin (lib/encryptor): `nonceHex:cipherHex`, AES-GCM, the key's own bytes
 * as the AES key (16, 24 or 32 bytes), the 16-byte tag at the end of the cipher. Throws without ever
 * putting the sealed text, the key or the plain session into the message.
 */
const unseal = (sealed: string, key: string): string => {
  const keyBytes = Buffer.from(key, 'utf8');
  if (![16, 24, 32].includes(keyBytes.length)) throw new Error('encryptor key has the wrong length');
  const parts = sealed.split(':');
  if (parts.length !== 2) throw new Error('sealed session is not nonce:cipher');
  const nonce = Buffer.from(parts[0], 'hex');
  const cipher = Buffer.from(parts[1], 'hex');
  if (nonce.length === 0 || cipher.length <= GCM_TAG_BYTES) throw new Error('sealed session is too short');
  try {
    const d = createDecipheriv(`aes-${keyBytes.length * 8}-gcm` as 'aes-256-gcm', keyBytes, nonce);
    d.setAuthTag(cipher.subarray(cipher.length - GCM_TAG_BYTES));
    return Buffer.concat([d.update(cipher.subarray(0, cipher.length - GCM_TAG_BYTES)), d.final()]).toString('utf8');
  } catch {
    throw new Error('sealed session could not be opened (wrong key?)');
  }
};

/**
 * Turns every spec that carries a sealed session into one that carries the plain token, in memory only.
 * A spec with a plain `token` (the old way) is left as it is. The sealed text is dropped from the result.
 */
const openSessions = (specs: StreamSpec[], key: string | undefined): StreamSpec[] =>
  specs.map(spec => {
    if (spec.sealed == null) return spec;
    if (key == null || key.length === 0) throw new Error('sealed session given but ATOMI_ENCRYPTOR__KEY is not set');
    const { sealed, ...rest } = spec;
    return { ...rest, token: unseal(sealed, key), accountFp: rest.accountFp ?? fingerprint(sealed) };
  });

/** The account a stream polls with, if it came from the pool. */
const accountOf = (spec: StreamSpec): AccountRef | undefined =>
  spec.account != null && spec.accountFp != null ? { id: spec.account, fp: spec.accountFp } : undefined;

// What KTMB answers when a session is gone: "Please login to continue." (the text tin's own client
// matches too). Only texts with a source: a guess here would raise false alarms.
const AUTH_FAILURE = [/please\s+login/i, /login\s+to\s+continue/i];

const isAuthFailure = (message: string): boolean => AUTH_FAILURE.some(r => r.test(message));

// A stream gives up after this many failures in a row (the poller stops it).
const GIVE_UP_AFTER = 11;

// The one alarm line. Stable on purpose: alerts match on this text.
const DEAD_SESSION_ALARM = 'KTMB pool session is dead, needs a new login';

const deadKey = (a: AccountRef): string => `ktmb:pool:dead:${a.id}:${a.fp}`;

/**
 * Notices a pool session that KTMB no longer accepts and raises ONE alarm per account per hour, across
 * all pods, with a Redis `SET NX EX` marker. The same marker is what tin reads to stop handing the
 * account to new jobs. It never logs in again: KTMB allows one session per account, and a wrong login
 * locks the account out.
 *
 * An account counts as dead only when EVERY stream of it in this pod has given up on "please login"
 * answers alone (GIVE_UP_AFTER in a row, no other error and no good poll in between), and no stream
 * of it has had a good poll since. A short hiccup that fails each of 15 parallel streams once never
 * does: every stream recovers on its next poll.
 */
class SessionWatchdog {
  // per stream (by label): auth failures in a row
  #streak = new Map<string, number>();
  // per account: the streams that are running, and those that gave up on auth failures
  #running = new Map<string, Set<string>>();
  #gaveUp = new Map<string, Set<string>>();
  #reported = new Set<string>();

  constructor(
    private readonly logger: Logger,
    private readonly redis: Pick<Redis, 'set'> | undefined,
    private readonly ttlSeconds = 3600,
  ) {}

  // A stream of the account starts polling.
  start(a: AccountRef, label: string): void {
    this.#set(this.#running, a.id).add(label);
    this.#streak.set(label, 0);
  }

  // A good poll: the session is alive.
  ok(a: AccountRef, label: string): void {
    if ((this.#streak.get(label) ?? 0) > 0) this.#streak.set(label, 0);
    if (this.#gaveUp.size > 0) this.#gaveUp.delete(a.id);
  }

  failed(_a: AccountRef, label: string, message: string): void {
    this.#streak.set(label, isAuthFailure(message) ? (this.#streak.get(label) ?? 0) + 1 : 0);
  }

  // The stream gave up (GIVE_UP_AFTER failures in a row). Dead only if all of the account's streams did, on auth answers.
  async gaveUp(a: AccountRef, label: string): Promise<void> {
    if ((this.#streak.get(label) ?? 0) < GIVE_UP_AFTER) return;
    const gone = this.#set(this.#gaveUp, a.id);
    gone.add(label);
    const running = this.#running.get(a.id);
    if (running == null || [...running].some(l => !gone.has(l))) return;
    if (this.#reported.has(a.id)) return;
    this.#reported.add(a.id);
    // awaited: the process exits when the last stream is done, and the marker and the log line must be out by then
    await this.#raise(a);
  }

  // The stream finished its run without giving up: the account was alive. It stays counted among the
  // account's streams (and never among those that gave up), so a stream that gives up right after
  // cannot make the account look dead.
  end(a: AccountRef, label: string): void {
    this.#streak.delete(label);
    this.#gaveUp.delete(a.id);
  }

  #set(m: Map<string, Set<string>>, id: string): Set<string> {
    const have = m.get(id);
    if (have != null) return have;
    const v = new Set<string>();
    m.set(id, v);
    return v;
  }

  async #raise(a: AccountRef): Promise<void> {
    const fields = { event: 'ktmb_pool_session_dead', account: a.id, fp: a.fp };
    if (this.redis == null) {
      this.logger.error({ ...fields, throttle: 'off' }, DEAD_SESSION_ALARM);
      return;
    }
    try {
      const first = await this.redis.set(deadKey(a), new Date().toISOString(), 'EX', this.ttlSeconds, 'NX');
      if (first === 'OK') this.logger.error(fields, DEAD_SESSION_ALARM);
      else this.logger.debug(fields, 'KTMB pool session already reported dead in the last hour');
    } catch (e) {
      // Cannot throttle without Redis: one alarm per pod is better than none.
      this.logger.error(
        { ...fields, throttle: 'unavailable', err: e instanceof Error ? e.message : String(e) },
        DEAD_SESSION_ALARM,
      );
    }
  }
}

export {
  type AccountRef,
  SessionWatchdog,
  accountOf,
  deadKey,
  fingerprint,
  isAuthFailure,
  openSessions,
  unseal,
  DEAD_SESSION_ALARM,
  GIVE_UP_AFTER,
};
