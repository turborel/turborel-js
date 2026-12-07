/**
 * Server statements released as the program lets go of them: a standard
 * API statement or cursor of its own statement that is collected
 * unclosed has its statement closed and destroyed on its connection
 * before the next statement request, so a program that prepares a statement per
 * request never reaches SERVER.MAX_STATEMENTS. Closing it, or
 * `await using`, releases it at once.
 *
 * @packageDocumentation
 */

import type { Connection } from '../session/connection.js';

/** What a collected owner leaves to release: its connection, its statement's number, and the life of the session's statements it was prepared in. */
interface Held {
  readonly connection: Connection;
  readonly number: number;
  readonly of: number;
}

/** Each owner's statement, abandoned to its connection as the owner is collected. */
const registry = new FinalizationRegistry<Held>((held) => {
  held.connection.abandon(held.number, held.of);
});

/**
 * Releases statement `number` of `connection` once `owner` is collected, unless kept before.
 *
 * @param owner - what holds the statement
 * @param connection - its connection
 * @param number - its number
 * @returns the token `kept` takes, once the owner releases it itself
 */
export function releasedWith(owner: object, connection: Connection, number: number): object {
  const token = {};
  registry.register(owner, { connection, number, of: connection.statementsOf }, token);
  return token;
}

/**
 * No longer releases the statement `token` stands for, its owner having released it.
 *
 * @param token - the token `releasedWith` gave
 */
export function kept(token: object): void {
  registry.unregister(token);
}

/** Each holder, kept alive by what it holds. */
const holders = new WeakMap<object, object>();

/**
 * Keeps `holder` from collection as long as `by` lives, as a prepared statement while a cursor of it is read.
 *
 * @param holder - what is kept
 * @param by - what keeps it
 */
export function heldBy(holder: object, by: object): void {
  holders.set(by, holder);
}
