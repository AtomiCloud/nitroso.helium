import type Redis from 'ioredis';
import type { Logger } from 'pino';
import type { ZincDate } from '../util/zinc_date.ts';
import { Poller } from './poller.ts';
import { SessionWatchdog } from './session_pool.ts';

/**
 * The poller of a run, with the dead-session watchdog wired in. One place, so a test can check that
 * what index.ts builds really raises the alarm.
 */
const buildPoller = (logger: Logger, live: Redis, zincDate: ZincDate, takeTurns: boolean): Poller =>
  new Poller(logger, live, zincDate, takeTurns ? live : undefined, new SessionWatchdog(logger, live));

export { buildPoller };
