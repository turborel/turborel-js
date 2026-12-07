/**
 * Connecting as settings say, to one of several servers
 * (`[CLIENT Several servers]`, `[CLIENT TLS by mode]`), as
 * turborel-client's `failover.rs` and `role.rs` connect: each host tried in
 * the order given, or in an order drawn at random for each connection
 * under `load_balance=random`, and each address a host's name resolves to
 * in turn, every step within the connect timeout. A server reached,
 * logged in to and of the role asked is kept; another is left and the
 * next tried. No server kept, the failure says why each was not.
 *
 * @packageDocumentation
 */

import { randomBytes } from 'node:crypto';
import { lookup } from 'node:dns/promises';

import type { Host, Settings } from './settings.js';
import { textOf } from '../codec/text.js';
import { invalid } from './options.js';
import { SENDS, sentOn } from './sent-on.js';
import { Certificate, type Mechanism, Trust } from '../auth/mechanism.js';
import { Scram } from '../auth/scram.js';
import { SQLSTATE_INVALID_AUTHORIZATION } from '../auth/scram-exchange.js';
import { TurborelError, connectionFailure } from '../error.js';
import { SERVER_READ_ONLY } from '../session/capabilities.js';
import { logIn, refuseInTheClear } from '../session/connect.js';
import { servesNothing } from '../session/requests.js';
import type { Connection } from '../session/connection.js';
import { APPLICATION, Offer } from '../session/told.js';
import { type TlsConfig } from '../tls/config.js';
import { modeConfig } from '../tls/modes.js';
import { type Target, isPlainTcp, local, open, openPreferring, overTls, tcp } from '../transport/target.js';

/** SQLCODE of a connection exception. */
const SQLCODE_CONNECTION = -919;
/** SQLSTATE 08001, the client unable to connect. */
const UNABLE_TO_CONNECT = '08001';
/** The SQLSTATE class of a user refused. */
const REFUSED_CLASS = '28';
/** SQLSTATE 08T01: the connection refused while the database is held REFUSED, not to be retried. */
const NOT_RETRIED = '08T01';
/** SQLSTATE 08T02: a login refused while the database is opened again in place, or a replica's made anew awaits its group's state; it passes once open. */
const REOPENING = '08T02';
/** SQLSTATE 08T04: refused as the client did not ask for `range`, not to be made again. */
const RANGE_NOT_ASKED = '08T04';
/** Each wait before a round made again is twice the one before. */
const DOUBLED = 2;
/** The least wait before a round made again: a millisecond. */
const LEAST_WAIT = 1;

/** The multiplier and increment of the generator that orders hosts at random (Knuth's MMIX). */
const MULTIPLIER = 6_364_136_223_846_793_005n;
const INCREMENT = 1_442_695_040_888_963_407n;
/** The high bits of its state taken for each draw. */
const DRAW_SHIFT = 33n;
/** The bits of its state. */
const STATE_BITS = 64;
/** The octets of a seed. */
const SEED_OCTETS = 8;

/** The query of a server's own role in its group. */
export const ROLE_QUERY = "SELECT ROLE FROM INFORMATION_SCHEMA.REPLICAS WHERE IS_SELF = 'YES'";
/** The role REPLICAS shows of the group's primary. */
const PRIMARY = 'PRIMARY';
/** The SQLSTATE classes of a table that does not exist, as a server alone answers the query. */
const NO_SUCH_TABLE = ['2A', '42'];

/** What a server is, to a connection's session. */
export type Role = 'read-write' | 'read-only' | 'unknown';

/**
 * `items` in an order drawn from `seed` (Fisher and Yates, as Durstenfeld gives it).
 *
 * @param items - the items, reordered in place
 * @param seed - the seed, a u64
 */
export function shuffle(items: unknown[], seed: bigint): void {
  let state = BigInt.asUintN(STATE_BITS, seed);
  for (let i = items.length - 1; i >= 1; i -= 1) {
    state = BigInt.asUintN(STATE_BITS, state * MULTIPLIER + INCREMENT);
    const j = Number((state >> DRAW_SHIFT) % BigInt(i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }
}

/** @returns a seed of the system's randomness */
function seed(): bigint {
  return randomBytes(SEED_OCTETS).readBigUInt64LE();
}

/**
 * The role a SERVER_READ_ONLY status shows.
 *
 * @param told - YES or NO
 * @returns the role
 */
export function roleTold(told: string): Role {
  return told === 'YES' ? 'read-only' : 'read-write';
}

/**
 * The role of a connection's server, as its session sees it: as its
 * SERVER_READ_ONLY status last told it, if the server tells it; else
 * asked of INFORMATION_SCHEMA.REPLICAS as a statement that is its own
 * transaction, so it leaves none open.
 *
 * @param conn - the connection
 * @returns its role
 * @throws {@link TurborelError} 08006 if the connection is lost; the query's failure, but of a server alone
 */
export async function role(conn: Connection): Promise<Role> {
  const told = conn.setting(SERVER_READ_ONLY);
  if (told !== undefined) return roleTold(told);
  const autocommit = conn.autocommit;
  conn.setAutocommit(true);
  try {
    const answer = await conn.query(ROLE_QUERY);
    const [row] = answer.kind === 'rows' ? answer.rows : [];
    if (row === undefined) return 'unknown';
    return textOf(row[0] ?? null).trimEnd() === PRIMARY ? 'read-write' : 'read-only';
  } catch (e) {
    if (e instanceof TurborelError && NO_SUCH_TABLE.some((c) => e.sqlstate.startsWith(c))) return 'read-write';
    throw e;
  } finally {
    conn.setAutocommit(autocommit);
  }
}

/**
 * A role in words.
 *
 * @param r - the role
 * @returns as `read-only`
 */
function described(r: Role): string {
  return r === 'unknown' ? 'of a role this session cannot see' : r;
}

/**
 * Each target of `host`, named: its local socket, or each address its name resolves to, over TLS as `tls` says.
 *
 * @param host - the host
 * @param tls - the TLS of the settings' mode, if any
 * @param serverName - the name its certificate is checked against, if not the host's
 * @returns each target and its name, or why none
 */
async function targets(
  host: Host,
  tls: TlsConfig | undefined,
  serverName: string | undefined,
): Promise<[string, Target | TurborelError][]> {
  if (host.kind === 'local') return [[host.path, local(host.path)]];
  let found: { address: string }[];
  try {
    found = await lookup(host.name, { all: true, order: 'verbatim' });
  } catch (e) {
    return [
      [`${host.name}:${String(host.port)}`, connectionFailure(`cannot resolve the name: ${(e as Error).message}`, e)],
    ];
  }
  const secured = tls === undefined ? undefined : { ...tls, serverName: serverName ?? host.name };
  return found.map(({ address }) => [
    `${host.name} (${address}:${String(host.port)})`,
    secured === undefined ? tcp(address, host.port) : overTls(address, secured, host.port),
  ]);
}

/**
 * What proves the user at `host` over `target`.
 *
 * @param settings - the settings
 * @param host - the server
 * @param target - how it is reached
 * @returns the mechanism
 * @throws {@link TurborelError} 28000 for a channel binding required that cannot be
 */
function proof(settings: Settings, host: Host, target: Target): Mechanism {
  const password = settings.passwordFor(host);
  const mechanism: Mechanism =
    password !== undefined
      ? new Scram(password, { channelBinding: settings.bindingFor(target.kind === 'tls'), cache: settings.keyCache })
      : settings.tls.certificate === undefined && settings.tls.identity === undefined
        ? new Trust()
        : new Certificate();
  if (settings.channelBinding === 'require' && !(mechanism instanceof Scram && target.kind === 'tls')) {
    throw new TurborelError(
      SQLCODE_CONNECTION,
      SQLSTATE_INVALID_AUTHORIZATION,
      'channel binding is required: SCRAM over TLS alone binds one',
    );
  }
  return mechanism;
}

/**
 * A connection to `host` over `target`, logged in and of the role asked; under `prefer`, over plain TCP if TLS cannot be begun.
 *
 * @param settings - the settings
 * @param host - the server
 * @param target - how it is reached
 * @returns the connection
 */
async function attempt(settings: Settings, host: Host, target: Target): Promise<Connection> {
  const ms = settings.connectTimeout;
  const { target: reached, opened } =
    settings.tlsMode === 'prefer' ? await openPreferring(target, ms) : { target, opened: await open(target, ms) };
  let conn: Connection;
  try {
    const mechanism = proof(settings, host, reached);
    if (isPlainTcp(reached)) refuseInTheClear(reached, mechanism);
    let offer =
      settings.applicationName === undefined
        ? Offer.default()
        : Offer.default().attribute(APPLICATION, settings.applicationName);
    if (settings.database !== undefined) offer = offer.ofDatabase(settings.database);
    if (settings.role !== undefined) offer = offer.withRole(settings.role);
    if (settings.range !== undefined) offer = offer.inRange(settings.range);
    conn = await logIn(reached, opened, settings.user, mechanism, {
      offer,
      timeouts: { connect: ms, read: undefined },
    });
  } catch (e) {
    opened.socket.destroy();
    throw e;
  }
  if (settings.target === 'any') return conn;
  const found = await role(conn).catch((e: unknown) => {
    conn.destroy();
    throw e;
  });
  if (found === settings.target) return conn;
  conn.destroy();
  throw invalid(`the server is ${described(found)}, and ${settings.target} is asked`);
}

/**
 * The failure of a connection none of `tried` gave: the one's own, of one; else 08001 naming each and why, 28000 if the last refused the user.
 *
 * @param tried - each address, and why it was not kept
 * @returns the failure
 */
export function noneKept(tried: readonly [string, TurborelError][]): TurborelError {
  const [only] = tried;
  if (tried.length === 1 && only !== undefined) return only[1];
  const refused = tried[tried.length - 1]?.[1].sqlstate.startsWith(REFUSED_CLASS) === true;
  const reasons = tried.map(([at, f]) => `${at}: ${f.message}`);
  const message = reasons.length === 0 ? 'no server is named' : `no server was kept: ${reasons.join('; ')}`;
  return new TurborelError(SQLCODE_CONNECTION, refused ? SQLSTATE_INVALID_AUTHORIZATION : UNABLE_TO_CONNECT, message);
}

/**
 * A connection to the first server, of the hosts in the order the settings
 * say, that can be reached, logs the user in and is of the role asked. A
 * round of the hosts that kept none, one refusing with 08T02 as its
 * database is opened again or awaits its group's state, is made again after a wait, as
 * turborel-client's `failover/again.rs` makes it (`again`).
 *
 * @param settings - the settings
 * @returns the connection
 * @throws {@link TurborelError} 08T01 as the server told it, no host after it tried; else the one server's failure, if there was one; else 08001, or 28000 where the last refused the user
 */
export async function connectBy(settings: Settings): Promise<Connection> {
  // A fine clock: a round measured coarsely as 0 would make every wait 0.
  const began = performance.now();
  let wait = 0;
  // Each place that refused with 08T04, not made again in a later round.
  const refused = new Map<string, TurborelError>();
  for (;;) {
    const round = performance.now();
    const kept = await roundOf(settings, refused);
    if (!Array.isArray(kept)) return kept;
    wait = pause(wait, performance.now() - round);
    if (!again(kept, performance.now() - began, wait, settings.connectTimeout)) throw noneKept(kept);
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
}

/** The TLS of the settings' mode, made once a TCP host needs it. */
type TlsFor = (host: Host) => TlsConfig | undefined;

/** What a round keeps: each place refused with 08T04, and the TLS for a host. */
interface Round {
  readonly refused: Map<string, TurborelError>;
  readonly tlsFor: TlsFor;
}

/**
 * One round of the hosts, in the order the settings say.
 *
 * @param settings - the settings
 * @param refused - each place that refused with 08T04, passed
 * @returns a connection kept, or each failure in turn
 * @throws {@link TurborelError} 08T01, not to be retried, or a failure of the settings' TLS
 */
async function roundOf(
  settings: Settings,
  refused: Map<string, TurborelError>,
): Promise<Connection | [string, TurborelError][]> {
  const hosts = [...settings.hosts];
  if (settings.loadBalance === 'random') shuffle(hosts, seed());
  // A Unix socket or a named pipe uses no TLS, so TLS is made for a TCP host alone.
  let tls: TlsConfig | undefined;
  const tlsFor: TlsFor = (host) =>
    host.kind === 'tcp' ? (tls ??= modeConfig(settings.tlsMode, settings.tls)) : undefined;
  const tried: [string, TurborelError][] = [];
  for (const host of hosts) {
    for (const [at, target] of await targets(host, tlsFor(host), settings.tls.serverName)) {
      const kept = await reach(settings, host, target, { refused, tlsFor });
      if (!(kept instanceof TurborelError)) return kept;
      tried.push([at, kept]);
    }
  }
  return tried;
}

/**
 * A connection to `target`, or why none was made: a server passed as
 * gone or as refusing with 08T04, or the attempt's failure, an 08T03
 * followed to the node it names (Turborel's RULES.md D3610).
 *
 * @param settings - the settings
 * @param host - the host
 * @param target - where it is reached, or why it cannot be
 * @param round - each place refused with 08T04, and the TLS for a host
 * @returns the connection, or the failure
 * @throws {@link TurborelError} 08T01, not to be retried
 */
async function reach(
  settings: Settings,
  host: Host,
  target: Target | TurborelError,
  round: Round,
): Promise<Connection | TurborelError> {
  if (target instanceof TurborelError) return target;
  const passed = settings.gone.get(placeOf(target)) ?? round.refused.get(placeOf(target));
  if (passed !== undefined) return passed;
  let failure = await tryAt(settings, host, target, round.refused);
  for (let sends = 0; sends < SENDS && failure instanceof TurborelError; sends += 1) {
    const next = sentOn(failure);
    if (next === undefined) return failure;
    // The node's certificate is verified for the host its address names.
    for (const [, sent] of await targets(next, round.tlsFor(next), undefined)) {
      failure = sent instanceof TurborelError ? sent : await tryAt(settings, next, sent, round.refused);
      if (!(failure instanceof TurborelError)) return failure;
    }
  }
  return failure;
}

/**
 * One attempt at `target`, its server noted as gone or as refusing with 08T04.
 *
 * @param settings - the settings
 * @param host - the host
 * @param target - where it is reached
 * @param refused - each place refused with 08T04
 * @returns the connection, or the failure
 * @throws {@link TurborelError} 08T01, not to be retried, here or at the next host
 */
async function tryAt(
  settings: Settings,
  host: Host,
  target: Target,
  refused: Map<string, TurborelError>,
): Promise<Connection | TurborelError> {
  try {
    return goneAs(await attempt(settings, host, target), settings, target);
  } catch (e) {
    if (e instanceof TurborelError && e.sqlstate === NOT_RETRIED) throw e;
    const failure = e instanceof TurborelError ? e : connectionFailure(String(e), e);
    if (servesNothing(failure)) settings.gone.set(placeOf(target), failure);
    if (failure.sqlstate === RANGE_NOT_ASKED) refused.set(placeOf(target), failure);
    return failure;
  }
}

/**
 * Where `target` is: its address and port, or its path.
 *
 * @param target - the target
 * @returns the place, as `Settings.gone` keys it
 */
function placeOf(target: Target): string {
  return target.kind === 'local' ? target.path : `${target.host}:${String(target.port)}`;
}

/**
 * `conn`, its server passed by `settings` from then on should it come to serve nothing.
 *
 * @param conn - a connection made by `settings`
 * @param settings - the settings
 * @param target - where it reached
 * @returns the connection
 */
function goneAs(conn: Connection, settings: Settings, target: Target): Connection {
  conn.whenLost((failure) => {
    if (servesNothing(failure)) settings.gone.set(placeOf(target), failure);
  });
  return conn;
}

/**
 * The wait before the next round: twice the one before, at least as long
 * as the round took, and at least a millisecond, so rounds never spin.
 *
 * @param before - the wait before, in milliseconds; 0 before the first
 * @param round - how long the round took
 * @returns the wait
 */
export function pause(before: number, round: number): number {
  return Math.max(before * DOUBLED, round, LEAST_WAIT);
}

/**
 * Whether a round that kept none is made again: one of its hosts refused
 * with 08T02, its database opened again or awaiting its group's state, and the wait ends within the
 * connect timeout from the first round; with no timeout, never.
 *
 * @param tried - each host and why it was not kept
 * @param spent - the milliseconds since the first round began
 * @param wait - the wait before the next
 * @param limit - the connect timeout, undefined for none
 * @returns true to make the round again
 */
export function again(
  tried: readonly [string, TurborelError][],
  spent: number,
  wait: number,
  limit: number | undefined,
): boolean {
  const within = limit !== undefined && spent + wait < limit;
  return within && tried.some(([, f]) => f.sqlstate === REOPENING);
}
