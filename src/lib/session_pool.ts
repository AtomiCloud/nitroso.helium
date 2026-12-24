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

// What KTMB answers when a session is gone ("Please login to continue." and the like).
const AUTH_FAILURE = [
  /please\s+login/i,
  /login\s+to\s+continue/i,
  /session\s+(has\s+)?(expired|invalid|not\s+found)/i,
  /unauthori[sz]ed/i,
  /not\s+logged\s+in/i,
];

const isAuthFailure = (message: string): boolean => AUTH_FAILURE.some(r => r.test(message));

// The one alarm line. Stable on purpose: alerts match on this text.
const DEAD_SESSION_ALARM = 'KTMB pool session is dead, needs a new login';

const deadKey = (a: AccountRef): string => `ktmb:pool:dead:${a.id}:${a.fp}`;

/**
 * Notices a pool session that KTMB no longer accepts and raises ONE alarm per account per hour, across
 * all pods, with a Redis `SET NX EX` marker. The same marker is what tin reads to stop handing the
 * account to new jobs. It never logs in again: KTMB allows one session per account, and a wrong login
 * locks the account out.
 */
class SessionWatchdog {
  #streak = new Map<string, number>();
  #reported = new Set<string>();

  constructor(
    private readonly logger: Logger,
    private readonly redis: Pick<Redis, 'set'> | undefined,
    // consecutive auth failures on an account (in this pod) before it counts as dead
    private readonly threshold = 3,
    private readonly ttlSeconds = 3600,
  ) {}

  ok(a: AccountRef): void {
    if (this.#streak.size > 0) this.#streak.delete(a.id);
  }

  // Not awaited by the polling loop: a slow Redis never slows polling.
  failed(a: AccountRef, message: string): void {
    if (!isAuthFailure(message)) {
      this.ok(a);
      return;
    }
    const n = (this.#streak.get(a.id) ?? 0) + 1;
    this.#streak.set(a.id, n);
    if (n < this.threshold || this.#reported.has(a.id)) return;
    this.#reported.add(a.id);
    void this.#raise(a);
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
};
