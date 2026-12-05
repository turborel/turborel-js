/**
 * The cursors a connection left open on the server, so it closes each
 * once its transaction has ended. A cursor ends with its transaction, but
 * the server keeps it in the connection's table until it is closed, so
 * the next Execute of its statement fails 24000 (turborel#119). The
 * driver sends a Close for each such cursor as the transaction ends, and
 * takes a later close of it as done.
 *
 * @packageDocumentation
 */

/** A cursor, as `statement:cursor`, its statement's number and its own. */
export type CursorKey = string;

/**
 * The key of cursor `cursor` of statement `statement`.
 *
 * @param statement - the statement's number
 * @param cursor - the cursor's number
 * @returns the key
 */
export function cursorKey(statement: number, cursor: number): CursorKey {
  return `${String(statement)}:${String(cursor)}`;
}

/** The cursors left open, and those the driver closed as their transaction ended. */
export class OpenCursors {
  /** Each open cursor, and whether it is scrollable, open past its last row. */
  readonly #open = new Map<CursorKey, boolean>();
  /** Each the driver closed as its transaction ended, not yet closed by the program. */
  readonly #ended = new Set<CursorKey>();
  /** The serial number of each cursor's latest opening. */
  readonly #serials = new Map<CursorKey, number>();
  #openings = 0;

  /**
   * Notes a cursor opened, or read to its end.
   *
   * @param key - the cursor
   * @param more - whether it has more rows
   * @param scroll - whether it is scrollable, so open past its last row
   */
  opened(key: CursorKey, more: boolean, scroll: boolean): void {
    this.#ended.delete(key);
    this.#openings += 1;
    this.#serials.set(key, this.#openings);
    if (more || scroll) this.#open.set(key, scroll);
    else this.#open.delete(key);
  }

  /**
   * Notes a fetch of a cursor.
   *
   * @param key - the cursor
   * @param more - whether it has more rows
   */
  fetched(key: CursorKey, more: boolean): void {
    if (!more && this.#open.get(key) === false) this.#open.delete(key);
  }

  /**
   * Notes a cursor about to be closed by the program.
   *
   * @param key - the cursor
   * @returns true if the driver closed it already, so nothing is to be sent
   */
  closing(key: CursorKey): boolean {
    this.#open.delete(key);
    return this.#ended.delete(key);
  }

  /**
   * Forgets the cursors of a statement deallocated, or of every statement where none is given.
   *
   * @param statement - the statement's number
   */
  forget(statement?: number): void {
    for (const set of [this.#open, this.#ended]) {
      for (const key of set.keys())
        if (statement === undefined || key.startsWith(`${String(statement)}:`)) set.delete(key);
    }
  }

  /**
   * Takes the cursors left open as their transaction ended, each closed by the driver from now on.
   *
   * @returns each one's statement and cursor numbers
   */
  ended(): [number, number][] {
    const keys = [...this.#open.keys()];
    this.#open.clear();
    for (const key of keys) this.#ended.add(key);
    return keys.map((key) => key.split(':').map(Number) as [number, number]);
  }

  /**
   * The serial number of a cursor's opening, while it is open.
   *
   * @param key - the cursor
   * @returns its opening's serial number, or undefined if it is not open
   */
  serial(key: CursorKey): number | undefined {
    return this.#open.has(key) ? this.#serials.get(key) : undefined;
  }

  /** @returns whether any is left open */
  get any(): boolean {
    return this.#open.size > 0;
  }
}
