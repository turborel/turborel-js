/**
 * Where a refusal of SQLSTATE 08T03 sends a connection: the node of a
 * cluster that writes the range the settings name, its host and port the
 * refusal's detail, which a client connects to next (Turborel's RULES.md
 * D3610).
 *
 * @packageDocumentation
 */

import type { TurborelError } from '../error.js';
import type { Host } from './settings.js';

/** SQLSTATE 08T03: sent on to the node that writes the range named. */
export const SENT_ON = '08T03';
/** How many times in a row a connection follows 08T03 before the next host of the settings. */
export const SENDS = 3;
/** The largest port. */
const MAX_PORT = 65_535;
/** `host:port`, the host an IPv6 address in brackets. */
const ADDRESS = /^(?:\[(?<v6>[^\]]+)\]|(?<name>[^:[\]]+)):(?<port>\d+)$/u;

/**
 * The node a refusal sends the connection on to.
 *
 * @param failure - the refusal
 * @returns its detail's host and port, if it is an 08T03 naming one; else undefined, a refusal like any other
 */
export function sentOn(failure: TurborelError): Host | undefined {
  if (failure.sqlstate !== SENT_ON) return undefined;
  const found = ADDRESS.exec(failure.diagnostics?.detail ?? '');
  if (found === null) return undefined;
  const name = found.groups?.['v6'] ?? found.groups?.['name'] ?? '';
  const port = Number(found.groups?.['port']);
  return name === '' || port < 1 || port > MAX_PORT ? undefined : { kind: 'tcp', name, port };
}
