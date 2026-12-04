/**
 * How a connection is opened: the protocol's version, how long it waits,
 * and what it is opened with beyond its stream, user and mechanism.
 *
 * @packageDocumentation
 */

import type { Offer } from './told.js';
import type { Target } from '../transport/target.js';

/** The protocol's version, Hello's first field. */
export const VERSION = 1;

/** How long a connection waits to connect, begin TLS and for each step of its login, unless told: 30 seconds. */
export const CONNECT_WITHIN = 30_000;

/** How long Terminate waits for the server to close, if the read timeout sets no limit: 60 seconds. */
export const TERMINATE_WITHIN = 60_000;

/** How long a connection waits on its server, in milliseconds; undefined for no limit. */
export interface Timeouts {
  /** To connect, begin TLS and for each step of the login: 30 seconds by default. */
  readonly connect: number | undefined;
  /** For each read or write after: no limit by default, as a statement may run as long as it must. */
  readonly read: number | undefined;
}

/** The timeouts a connection waits by unless told. */
export const DEFAULT_TIMEOUTS: Timeouts = { connect: CONNECT_WITHIN, read: undefined };

/** How a connection is opened beyond its stream, user and mechanism. */
export interface OpenOptions {
  /** What it asks for; every capability but compression by default. */
  readonly offer?: Offer;
  /** How long it waits; 30 seconds each step to log in, then no limit, by default. */
  readonly timeouts?: Timeouts;
  /** Where its server is, so it can be reached again to cancel. */
  readonly target?: Target;
  /** Whether its reads and writes after the login are bounded by its read timeout; a named pipe's are not. */
  readonly boundedReads?: boolean;
}
