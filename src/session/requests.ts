/**
 * What a connection asks of each request before it is sent, and of each
 * failure as it comes, as turborel-client's `session.rs` (`needs`) and
 * `Failure::ends_connection` ask it: the capabilities a request needs
 * granted, and whether a failure loses the connection.
 *
 * @packageDocumentation
 */

import * as cap from './capabilities.js';
import type { Request } from '../codec/requests.js';
import type { TurborelError } from '../error.js';

/** The SQLSTATE class of a connection exception, which loses the connection. */
const CONNECTION_CLASS = '08';
/** SQLSTATE 08003, connection does not exist, which names another connection and loses none. */
const ANOTHER_CONNECTION = '08003';
/** SQLSTATE TBS01, a database whose store a newer opener took, and TBR04, a member removed from its replica group: either serves nothing until it is stopped. */
const SERVES_NOTHING = new Set(['TBS01', 'TBR04']);
/** The SQLSTATE class of invalid authorization, which of SQLCODE -919 loses the connection. */
const AUTHORIZATION_CLASS = '28';
/** SQLCODE of a connection exception. */
const SQLCODE_CONNECTION = -919;
/** SQLSTATE 28T02, a node's certificate bound to other ranges, of SQLCODE -919, whose session the server keeps. */
const OTHER_RANGES = '28T02';

/** The capability each request with one needs, by its kind. */
const NEEDED: Readonly<Partial<Record<Request['kind'], string>>> = {
  describe: cap.DESCRIBE,
  ping: cap.PING,
  reset: cap.RESET,
  changeUser: cap.CHANGE_USER,
  copyIn: cap.COPY,
  copyData: cap.COPY,
  copyColumns: cap.COLUMNS,
  copyEnd: cap.COPY,
  debug: cap.DEBUGGER,
};

/**
 * Whether `request` scrolls: an Execute opening a scrollable cursor, or a Fetch moving one.
 *
 * @param request - the request
 * @returns true if it needs `scroll`
 */
function scrolls(request: Request): boolean {
  return (
    (request.kind === 'execute' && request.scroll === true) ||
    (request.kind === 'fetch' && request.orientation !== undefined)
  );
}

/**
 * The capabilities `request` needs granted, its tail fields' among them.
 *
 * @param request - the request
 * @returns their names
 */
export function capabilitiesOf(request: Request): string[] {
  const needed: string[] = [];
  const own = NEEDED[request.kind];
  if (own !== undefined) needed.push(own);
  if ((request.kind === 'query' || request.kind === 'execute') && request.attributes.length > 0)
    needed.push(cap.QUERY_ATTRIBUTES);
  if (request.kind === 'query' && request.multi) needed.push(cap.MULTI_STATEMENT);
  if (request.kind === 'changeUser' && request.role !== undefined) needed.push(cap.ROLE);
  if (scrolls(request)) needed.push(cap.SCROLL);
  if ((request.kind === 'execute' || request.kind === 'fetch' || request.kind === 'close') && request.cursor !== 0) {
    needed.push(cap.CURSORS);
  }
  return needed;
}

/**
 * Whether `failure` loses the connection it came on: a connection
 * exception but 08003; a server that serves nothing more
 * (`servesNothing`), which the driver drops, never retries on, and a pool
 * takes back no more; or a refusal of class 28 of SQLCODE -919, as of
 * credentials at login or of a user dropped while its session is open
 * (turborel#121),
 * but 28T02 of a statement on a compute node, whose session the server
 * keeps (turborel-client drops it, turborel#120). A login or a change of
 * user refused loses the connection as that request's refusal too.
 *
 * @param failure - the failure
 * @returns true if the server closes the connection after it
 */
export function endsConnection(failure: TurborelError): boolean {
  const another = failure.sqlstate === ANOTHER_CONNECTION;
  const refused =
    failure.sqlcode === SQLCODE_CONNECTION &&
    failure.sqlstate.startsWith(AUTHORIZATION_CLASS) &&
    failure.sqlstate !== OTHER_RANGES;
  return (failure.sqlstate.startsWith(CONNECTION_CLASS) && !another) || refused || servesNothing(failure);
}

/**
 * Whether `failure` says its server serves nothing until it is stopped:
 * TBS01, its database's store taken by a newer opener, or TBR04, a member
 * removed from its group. The server is as good as gone, and connecting
 * by settings passes it for the next host from then on.
 *
 * @param failure - the failure
 * @returns true if the server serves nothing
 */
export function servesNothing(failure: TurborelError): boolean {
  return SERVES_NOTHING.has(failure.sqlstate);
}
