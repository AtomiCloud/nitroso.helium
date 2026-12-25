import type DescopeClient from '@descope/node-sdk';
import type { From } from '../domain/interface.ts';

interface RetrieveResult {
  date: Date;

  jToW: string[];

  wToJ: string[];
}

// one already-open date to read again, in the directions somebody waits for
interface RecheckTarget {
  date: Date;

  directions: From[];
}

// the trains KTMB lists for one date and direction (empty = "no trains")
interface DirectionReading {
  date: Date;

  direction: From;

  times: string[];
}

type Descope = ReturnType<typeof DescopeClient>;

interface Auth {
  Token(): Promise<string>;
}

export type { RetrieveResult, RecheckTarget, DirectionReading, Auth, Descope };
