/**
 * Tests of scrollable cursors against a scripted server on loopback that
 * keeps a cursor's place as the server does: Execute's tag 23 opening it
 * scrollable, Fetch's tag 24 moving it, a Suspended for a move that found
 * a row and a Complete for one that found none (RULES.md R-TEST-1).
 */

import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { Readable } from 'node:stream';

import { Client } from '../../src/api/client.js';
import { ClientPool } from '../../src/api/pool.js';
import { Pool } from '../../src/pool/pool.js';
import { Trust } from '../../src/auth/mechanism.js';
import type { Column } from '../../src/codec/composite.js';
import { REQUEST } from '../../src/codec/kinds.js';
import { Reader } from '../../src/codec/reader.js';
import { readValues } from '../../src/codec/value-codec.js';
import { writeColumns } from '../../src/codec/declared.js';
import { SCROLL } from '../../src/session/capabilities.js';
import { connectTo } from '../../src/session/connect.js';
import { TurborelError } from '../../src/error.js';
import { type Peer, type Scripted, scripted } from '../support/fake-server.js';
import { isConnectionFailure, isFailure } from '../support/failures.js';

const servers: Scripted[] = [];
after(async () => {
  await Promise.all(servers.map((s) => s.close()));
});

/** The one column of the server's query. */
const ID: Column = { name: 'ID', type: { kind: 'varying', length: 10, units: 'characters' }, notNull: true };
/** The rows of its query, in order. */
const ROWS = ['a', 'b', 'c', 'd', 'e'];

/** Where a request's tail moves a cursor, and whether it opens one scrollable. */
interface Tail {
  scroll: boolean;
  orientation: { code: number; n: bigint } | undefined;
}

/**
 * Reads a request's tail: tag 1's attributes, tag 3's cursor, 23 and 24.
 *
 * @param r - the reader, at the tail
 * @returns what it says of scrolling
 */
function tailOf(r: Reader): Tail {
  const tail: Tail = { scroll: false, orientation: undefined };
  while (!r.atEnd()) {
    const tag = r.u8();
    if (tag === 3) r.u32();
    else if (tag === 23) tail.scroll = true;
    else if (tag === 24) {
      const code = r.u8();
      tail.orientation = { code, n: code === 4 || code === 5 ? r.i64() : 0n };
    } else throw new Error(`tag ${String(tag)}`);
  }
  return tail;
}

/**
 * Where a cursor at `at` of `count` rows moves, 0 before the first and `count + 1` past the last.
 *
 * @param at - where it is
 * @param count - its rows
 * @param o - the orientation
 * @returns where it moves
 */
function moved(at: number, count: number, o: { code: number; n: bigint }): number {
  const n = Number(o.n);
  const to = [at - 1, 1, count, n < 0 ? count + 1 + n : n, at + n][o.code - 1] ?? at;
  return Math.min(Math.max(to, 0), count + 1);
}

/** A cursor the server keeps: its place, and whether it scrolls. */
interface Kept {
  at: number;
  scroll: boolean;
}

/**
 * Sends the rows from `from`, at most `rows` (all for 0), and gives where the cursor is then.
 *
 * @param peer - the peer
 * @param from - the first row's place, from 1
 * @param rows - the most rows
 * @param scroll - whether the cursor scrolls, and so stays open past its last row
 * @returns the cursor's place after the last row sent
 */
function send(peer: Peer, from: number, rows: number, scroll: boolean): number {
  const sent = ROWS.slice(from - 1, rows === 0 ? undefined : from - 1 + rows);
  if (sent.length > 0) peer.rows(sent.map((v) => [v]));
  const at = from - 1 + sent.length;
  if (sent.length > 0 && (at < ROWS.length || scroll)) peer.reply('S');
  else if (sent.length === 0) peer.complete({ sqlcode: 100, sqlstate: '02000', active: true });
  else peer.complete({ active: true });
  return at;
}

/**
 * Answers a Fetch of cursor `kept`.
 *
 * @param peer - the peer
 * @param kept - the cursor
 * @param r - the reader, past the statement
 */
function fetch(peer: Peer, kept: Kept, r: Reader): void {
  const rows = r.u32();
  const { orientation } = tailOf(r);
  if (orientation !== undefined && !kept.scroll) {
    peer.error(new TurborelError(-103, '42000', 'the cursor is not scrollable'));
    return;
  }
  if (orientation?.n === 99n) {
    peer.error(new TurborelError(-104, '22003', 'a failed move'));
    return;
  }
  const to = orientation === undefined ? kept.at + 1 : moved(kept.at, ROWS.length, orientation);
  if (to < 1 || to > ROWS.length) {
    kept.at = to;
    peer.complete({ sqlcode: 100, sqlstate: '02000', active: true });
  } else kept.at = send(peer, to, rows, kept.scroll);
}

/**
 * Answers a peer whose every statement is a query of `ROWS`, a cursor at a time.
 *
 * @param peer - the peer
 */
async function answer(peer: Peer): Promise<void> {
  let kept: Kept = { at: 0, scroll: false };
  // A transaction's end closes the cursor (Turborel's RULES.md D3680).
  let open = false;
  for (;;) {
    const frame = await peer.frame();
    const r = new Reader(frame.body, 'request');
    if (frame.kind === REQUEST.TERMINATE) {
      peer.end();
      return;
    }
    if (frame.kind === REQUEST.PREPARE) {
      const number = r.u32();
      peer.reply('P', (w) => {
        writeColumns(w.u32(number).u32(0), [ID]);
      });
    } else if (frame.kind === REQUEST.EXECUTE) {
      r.u32();
      readValues(r);
      const rows = r.u32();
      r.flag();
      if (open) {
        peer.error(new TurborelError(-501, '24000', 'the cursor is open', { active: true }));
        continue;
      }
      kept = { at: 0, scroll: tailOf(r).scroll };
      kept.at = send(peer, 1, rows, kept.scroll);
      open = kept.scroll || (rows !== 0 && kept.at < ROWS.length);
    } else if (frame.kind === REQUEST.FETCH) {
      r.u32();
      if (open) fetch(peer, kept, r);
      else
        peer.error(
          new TurborelError(-501, '24000', 'the cursor was closed when its transaction ended', { active: true }),
        );
    } else if (frame.kind === REQUEST.CLOSE) {
      sent.push('close');
      if (open) peer.complete({ active: true });
      else peer.error(new TurborelError(-501, '24000', 'the cursor is not open', { active: true }));
      open = false;
    } else if (frame.kind === REQUEST.QUERY) {
      const sql = r.string();
      sent.push(sql);
      const ends = ['COMMIT', 'ROLLBACK'].includes(sql);
      if (ends) open = false;
      peer.complete({ active: !ends });
    } else peer.complete({ active: true });
  }
}

/** The Close requests and the queries each server took, in order. */
const sent: string[] = [];

/**
 * A client of a scripted server that grants `granted`.
 *
 * @param granted - the capabilities it grants
 * @returns the client
 */
async function client(granted: readonly string[]): Promise<Client> {
  const s = await scripted(async (peer) => {
    await peer.frame();
    peer.ready(granted);
    await answer(peer);
  });
  servers.push(s);
  return new Client(await connectTo(s.target, 'ann', new Trust()));
}

/** Verifies: [CLIENT Prepared statements] a scrollable cursor moved Next, Prior, First, Last, Absolute(j) and Relative(j), the row moved to given first; a move off either end gives none and leaves it open until it is closed (C-SCROLL-1, P-SCROLL-1, P-SCROLL-2, P-SCROLL-3). */
test('a scrollable cursor moves by each orientation', async () => {
  const c = await client([SCROLL]);
  const s = await c.prepare('SELECT ID FROM T');
  const cursor = await s.cursor([], { scroll: true, batch: 50 });
  assert.equal(cursor.scrollable, true);
  const at = async (move: Promise<readonly unknown[] | undefined>): Promise<unknown> => (await move)?.[0];
  assert.equal(await at(cursor.next()), 'a', 'its first row, sent as it opened');
  assert.equal(await at(cursor.next()), 'b');
  assert.equal(await at(cursor.last()), 'e');
  assert.equal(await at(cursor.next()), undefined, 'past the last');
  assert.equal(await at(cursor.prior()), 'e', 'still open');
  assert.equal(await at(cursor.first()), 'a');
  assert.equal(await at(cursor.prior()), undefined, 'before the first');
  assert.equal(await at(cursor.absolute(-2n)), 'd');
  assert.equal(await at(cursor.relative(-2n)), 'b');
  assert.equal(await at(cursor.relative(1n)), 'c');
  assert.equal(await at(cursor.absolute(4n)), 'd');
  assert.equal(await at(cursor.absolute(9n)), undefined);
  await cursor.close();
  assert.equal(await at(cursor.first()), undefined, 'closed');
  const all: unknown[] = [];
  for await (const [v] of await s.cursor([], { scroll: true })) all.push(v);
  assert.deepEqual(all, ROWS, 'read forward by for await');
  await c.close();
});

/** Verifies: [CLIENT Prepared statements] without `scroll` granted a cursor asked to scroll opens forward-only, and a move of a forward-only cursor is refused before it is sent (TB910); forward-only is the default (C-SCROLL-1). */
test('a cursor falls back to forward-only', async () => {
  const c = await client([]);
  const s = await c.prepare('SELECT ID FROM T');
  const asked = await s.cursor([], { scroll: true, batch: 2 });
  assert.equal(asked.scrollable, false);
  await assert.rejects(asked.first(), isFailure(-910, 'TB910'));
  assert.deepEqual(await asked.next(), ['a']);
  await asked.close();
  await assert.rejects(
    c.connection.openCursor(await c.connection.prepare('SELECT ID FROM T'), [], { scroll: true }),
    isConnectionFailure,
    'tag 23 not sent',
  );
  await assert.rejects(
    c.connection.fetch(await c.connection.prepare('SELECT ID FROM T'), { orientation: { to: 'first' } }),
    isConnectionFailure,
    'nor tag 24',
  );
  assert.equal(c.connection.isLost, false);
  await c.close();
});

/** Verifies: [PROTOCOL Fetch 'F'] tag 24 of a cursor not scrollable fails (42000), the cursor left open as it was; a Fetch that fails leaves a scrollable cursor where it was (P-SCROLL-3, P-SCROLL-4). */
test('a failed move leaves the cursor where it was', async () => {
  const c = await client([SCROLL]);
  const conn = c.connection;
  const s = await conn.prepare('SELECT ID FROM T');
  assert.deepEqual((await conn.openCursor(s, [], { rows: 2 })).rows, [['a'], ['b']]);
  await assert.rejects(conn.fetch(s, { rows: 1, orientation: { to: 'first' } }), isFailure(-103, '42000'));
  assert.deepEqual(await conn.fetch(s, { rows: 1 }), { rows: [['c']], more: true }, 'open as it was');
  await conn.close(s);
  assert.deepEqual(await conn.openCursor(s, [], { rows: 2, scroll: true }), { rows: [['a'], ['b']], more: true });
  await assert.rejects(conn.fetch(s, { rows: 1, orientation: { to: 'relative', n: 99n } }), isFailure(-104, '22003'));
  assert.deepEqual(await conn.fetch(s, { rows: 1, orientation: { to: 'relative', n: 1n } }), {
    rows: [['c']],
    more: true,
  });
  await c.close();
});

/** Verifies: [CLIENT Prepared statements] every surface of the standard API scrolls alike: a client's own cursor, a pooled client's, and a scrollable cursor read as a Node.js stream; a pooled client of a server not granting `scroll` falls back to forward-only and refuses a move (TB910) (C-SCROLL-1). */
test('every surface scrolls', async () => {
  const c = await client([SCROLL]);
  const own = await c.cursor('SELECT ID FROM T', [], { scroll: true });
  assert.deepEqual([own.scrollable, await own.last(), await own.prior()], [true, ['e'], ['d']]);
  await own.close();
  const streamed: unknown[] = [];
  for await (const row of Readable.from(await c.cursor('SELECT ID FROM T', [], { scroll: true }))) {
    streamed.push((row as unknown[])[0]);
  }
  assert.deepEqual(streamed, ROWS, 'a stream of its rows');
  await c.close();
  for (const granted of [[SCROLL], []]) {
    const s = await scripted(async (peer) => {
      await peer.frame();
      peer.ready(granted);
      await answer(peer);
    });
    servers.push(s);
    const pool = new ClientPool('turborel://ann@h/?tls_mode=disable');
    Object.defineProperty(pool, 'pool', { value: new Pool(() => connectTo(s.target, 'ann', new Trust())) });
    {
      await using pooled = await pool.connect();
      const cursor = await pooled.cursor('SELECT ID FROM T', [], { scroll: true });
      if (granted.length > 0) assert.deepEqual(await cursor.absolute(-1n), ['e']);
      else await assert.rejects(cursor.absolute(-1n), isFailure(-910, 'TB910'));
      await cursor.close();
    }
    await pool[Symbol.asyncDispose]();
  }
});

/** Verifies: [PROTOCOL Execute 'E'] a transaction's end closes the cursor, forward or scrollable: its statement opens it anew with no Close sent; the standard API's reader of the closed cursor fails 24000, never reading the new one's rows, and its close fails nothing; the low-level client gives the server's 24000 of a Fetch and of a Close (P-EXEC-6, C-SCROLL-1). */
test("a transaction's end closes its cursors", async () => {
  const c = await client([SCROLL]);
  const s = await c.prepare('SELECT ID FROM T');
  for (const [end, scroll] of [
    ['COMMIT', false],
    ['ROLLBACK', true],
  ] as const) {
    sent.length = 0;
    const left = await s.cursor([], { batch: 2, scroll });
    assert.deepEqual(await left.next(), ['a']);
    await c.query(end);
    const again = await s.cursor([], { batch: 2, scroll });
    assert.deepEqual(await again.next(), ['a'], 'opened anew');
    if (!scroll) assert.deepEqual(await left.next(), ['b'], 'a row it took before');
    await assert.rejects(scroll ? left.first() : left.next(), isFailure(-501, '24000'));
    await left.close();
    await again.close();
    assert.deepEqual(sent, [end, 'close'], 'no Close but the open one');
    const alone = await s.cursor([], { batch: 2, scroll });
    await c.query(end);
    if (!scroll) assert.deepEqual([await alone.next(), await alone.next()], [['a'], ['b']], 'the rows it took');
    await assert.rejects(scroll ? alone.last() : alone.next(), isFailure(-501, '24000'), 'the server says so');
    await alone.close();
  }
  const conn = c.connection;
  const raw = await conn.prepare('SELECT ID FROM T');
  assert.equal(conn.cursorOpening(raw), undefined);
  await conn.openCursor(raw, [], { rows: 1 });
  await conn.query('COMMIT');
  await assert.rejects(conn.fetch(raw, { rows: 1 }), isFailure(-501, '24000'));
  await assert.rejects(conn.close(raw), isFailure(-501, '24000'));
  await conn.deallocate(raw);
  await c.close();
});
