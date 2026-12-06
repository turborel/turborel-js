/**
 * A cursor of the standard API (RULES.md D2, D22): an async iterator of a
 * query's rows, read by `for await`, a batch fetched as the rows before it
 * are taken, so a result of any size is held a batch at a time. Its
 * statement is the cursor's own, destroyed as it closes, or a prepared
 * statement's, kept. A cursor opened with `scroll` is scrollable where
 * the server granted `scroll`, and forward-only where it did not, as
 * `scrollable` tells. A scrollable cursor moves by `first`, `last`,
 * `prior`, `absolute` and `relative` too, a row at a time, and stays
 * open past its last row until it is closed.
 *
 * @packageDocumentation
 */

import type { Client } from './client.js';
import { type ResultColumn, resultColumns } from './columns.js';
import type { Orientation } from '../codec/requests.js';
import type { Value } from '../codec/values.js';
import { TurborelError, apiMisuse } from '../error.js';
import { SCROLL } from '../session/capabilities.js';
import type { Statement } from '../session/statements.js';
import { heldBy, kept, releasedWith } from './released.js';

/** SQLCODE -501, of SQLSTATE 24000, a cursor not open, as the server gives it. */
const SQLCODE_CURSOR = -501;
/** SQLSTATE 24000, invalid cursor state. */
const INVALID_CURSOR_STATE = '24000';

/**
 * Awaits a Close, a cursor its transaction's end closed already taken as closed (Turborel's RULES.md D3680).
 *
 * @param close - the Close
 * @throws {@link TurborelError} any failure but 24000
 */
async function closed(close: Promise<void>): Promise<void> {
  try {
    await close;
  } catch (e) {
    if (!(e instanceof TurborelError && e.sqlstate === INVALID_CURSOR_STATE)) throw e;
  }
}

/** The rows a cursor fetches at a time unless told. */
export const DEFAULT_CURSOR_BATCH = 100;

/** How a cursor reads its rows. */
export interface CursorReadOptions {
  /** The rows fetched at a time: 100 by default. */
  readonly batch?: number;
  /** Cancels the statement as it is aborted, as it opens or fetches. */
  readonly signal?: AbortSignal;
  /** Opened scrollable where the server granted `scroll`, else forward-only: read-only, a row at a time, and moved by any orientation. */
  readonly scroll?: boolean;
}

/** How a cursor opens: as it reads, whether its statement is its own, and the prepared statement it is of. */
interface Opening extends CursorReadOptions {
  readonly owned: boolean;
  readonly holder?: object;
}

/** A query's rows, as they are asked for. */
export class Cursor implements AsyncIterable<readonly Value[]> {
  readonly #client: Client;
  readonly #statement: Statement;
  readonly #owned: boolean;
  /** Its own statement's release once it is collected unclosed; none, of a prepared statement's. */
  readonly #releasing: object | undefined;
  readonly #batch: number;
  readonly #signal: AbortSignal | undefined;
  readonly #scroll: boolean;
  #rows: (readonly Value[])[] = [];
  #more = true;
  #closed = false;
  #opening: number | undefined;

  /**
   * A cursor of `statement`, not yet open.
   *
   * @param client - its client
   * @param statement - its statement
   * @param options - its batch, its signal, and whether its statement is its own
   */
  private constructor(client: Client, statement: Statement, options: Opening) {
    [this.#client, this.#statement, this.#owned] = [client, statement, options.owned];
    this.#releasing = options.owned ? releasedWith(this, client.connection, statement.number) : undefined;
    // The prepared statement it is of lives as long as it does, its statement not released while it is read.
    if (options.holder !== undefined) heldBy(options.holder, this);
    this.#scroll = options.scroll === true && client.connection.has(SCROLL);
    // A scrollable cursor reads a row at a time, so where it is on the server is where its reader is.
    this.#batch = this.#scroll ? 1 : (options.batch ?? DEFAULT_CURSOR_BATCH);
    this.#signal = options.signal;
  }

  /**
   * Opens a cursor of `statement` with `params`, taking its first batch.
   *
   * @param client - the client
   * @param statement - a query it prepared
   * @param params - a value for each `?`
   * @param options - its batch, its signal, and whether its statement is its own
   * @returns the cursor
   */
  static async open(client: Client, statement: Statement, params: readonly Value[], options: Opening): Promise<Cursor> {
    const cursor = new Cursor(client, statement, options);
    try {
      const batch = await client.turn(
        () => client.connection.openCursor(statement, params, { rows: cursor.#batch, scroll: cursor.#scroll }),
        options.signal,
      );
      [cursor.#rows, cursor.#more] = [[...batch.rows], batch.more];
      cursor.#opening = client.connection.cursorOpening(statement);
    } catch (e) {
      await cursor.#release(false);
      throw e;
    }
    return cursor;
  }

  /** @returns whether it is scrollable: opened with `scroll`, which the server granted */
  get scrollable(): boolean {
    return this.#scroll;
  }

  /** @returns the columns of its rows */
  get columns(): readonly ResultColumn[] {
    return resultColumns(this.#statement.columns);
  }

  /**
   * The next row, a batch fetched when the rows before it are taken.
   *
   * @returns the row, or undefined once all are read
   */
  async next(): Promise<readonly Value[] | undefined> {
    if (this.#scroll) return this.#move(undefined);
    if (this.#rows.length === 0 && this.#more && !this.#closed) {
      this.#notSuperseded();
      const batch = await this.#client.turn(
        () => this.#client.connection.fetch(this.#statement, { rows: this.#batch }),
        this.#signal,
      );
      [this.#rows, this.#more] = [[...batch.rows], batch.more];
    }
    const row = this.#rows.shift();
    if (row === undefined) await this.close();
    return row;
  }

  /**
   * Moves a scrollable cursor, and gives the row it moved to: its first
   * row taken where the cursor opened, else a Fetch of one row, moved
   * first as `to` says, or to the next row.
   *
   * @param to - where it moves; none, the next row
   * @returns the row, or undefined if the move found none, the cursor left there and open
   */
  async #move(to: Orientation | undefined): Promise<readonly Value[] | undefined> {
    if (!this.#scroll)
      throw apiMisuse('the cursor is forward-only: open it with scroll, where the server grants scroll');
    if (this.#closed) return undefined;
    if (to === undefined && this.#rows.length > 0) return this.#rows.shift();
    this.#rows = [];
    this.#notSuperseded();
    const orientation = to === undefined ? {} : { orientation: to };
    const batch = await this.#client.turn(
      () => this.#client.connection.fetch(this.#statement, { rows: 1, ...orientation }),
      this.#signal,
    );
    return batch.rows[0];
  }

  /**
   * Moves a scrollable cursor to its first row.
   *
   * @returns the row, or undefined if it has none
   * @throws {@link TurborelError} TB910 of a forward-only cursor, nothing sent; each move alike
   */
  first(): Promise<readonly Value[] | undefined> {
    return this.#move({ to: 'first' });
  }

  /** @returns the row a scrollable cursor moves to as it moves to its last, or undefined if it has none */
  last(): Promise<readonly Value[] | undefined> {
    return this.#move({ to: 'last' });
  }

  /** @returns the row a scrollable cursor moves to as it moves back one, or undefined before the first */
  prior(): Promise<readonly Value[] | undefined> {
    return this.#move({ to: 'prior' });
  }

  /**
   * Moves a scrollable cursor to its `n`th row, from 1, or from the last if `n` is negative.
   *
   * @param n - the row's number
   * @returns the row, or undefined if there is none there
   */
  absolute(n: bigint): Promise<readonly Value[] | undefined> {
    return this.#move({ to: 'absolute', n });
  }

  /**
   * Moves a scrollable cursor `n` rows on, or back if `n` is negative.
   *
   * @param n - how many rows
   * @returns the row, or undefined if there is none there
   */
  relative(n: bigint): Promise<readonly Value[] | undefined> {
    return this.#move({ to: 'relative', n });
  }

  /**
   * Its rows, read by `for await`; leaving the loop early closes it.
   *
   * @returns an async iterator of its rows
   */
  async *[Symbol.asyncIterator](): AsyncGenerator<readonly Value[]> {
    try {
      for (let row = await this.next(); row !== undefined; row = await this.next()) yield row;
    } finally {
      await this.close();
    }
  }

  /**
   * Whether a later opening of its statement's cursor took its place, it
   * closed as its transaction ended (Turborel's RULES.md D3680).
   *
   * @returns true if one did
   */
  #superseded(): boolean {
    return this.#client.connection.cursorOpening(this.#statement) !== this.#opening;
  }

  /**
   * Throws if a later opening took its place, so it never reads that one's rows.
   *
   * @throws {@link TurborelError} 24000, the cursor closed as its transaction ended
   */
  #notSuperseded(): void {
    if (this.#superseded()) {
      throw new TurborelError(SQLCODE_CURSOR, INVALID_CURSOR_STATE, 'the cursor was closed when its transaction ended');
    }
  }

  /**
   * Ends the cursor, closing it on the server if it is open, and its own statement.
   *
   * @param open - whether the cursor may be open on the server
   */
  async #release(open: boolean): Promise<void> {
    this.#closed = true;
    if (this.#client.closed) return;
    const conn = this.#client.connection;
    await this.#client.turn(async () => {
      if (open && !this.#superseded()) await closed(conn.close(this.#statement));
      if (this.#releasing !== undefined) kept(this.#releasing);
      if (this.#owned) await conn.deallocate(this.#statement);
    });
  }

  /** Closes it; again, nothing. */
  async close(): Promise<void> {
    if (this.#closed) return;
    // A scrollable cursor stays open past its last row, until it is closed.
    const open = this.#more || this.#scroll;
    [this.#rows, this.#more] = [[], false];
    await this.#release(open);
  }

  /** Closes it, as `await using` disposes of it. */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}
