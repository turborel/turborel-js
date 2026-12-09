/**
 * Tests of how a session ends and how its statement is cancelled, against
 * a scripted server on loopback (RULES.md R-TEST-1).
 */

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createConnection } from 'node:net';
import { after, test } from 'node:test';

import { Trust } from '../../src/auth/mechanism.js';
import { writeFailure } from '../../src/codec/composite.js';
import { REQUEST } from '../../src/codec/kinds.js';
import { Reader } from '../../src/codec/reader.js';
import { CANCEL_WITHIN, Canceller } from '../../src/session/cancel.js';
import { Client } from '../../src/api/client.js';
import { connectTo } from '../../src/session/connect.js';
import { Connection, TERMINATE_WITHIN } from '../../src/session/connection.js';
import type { OpenOptions } from '../../src/session/link.js';
import { FrameStream } from '../../src/transport/frames.js';
import { TurborelError } from '../../src/error.js';
import { tcp } from '../../src/transport/target.js';
import { type Peer, type Scripted, scripted } from '../support/fake-server.js';
import { isConnectionFailure, isFailure } from '../support/failures.js';

const servers: Scripted[] = [];

after(async () => {
  await Promise.all(servers.map((s) => s.close()));
});

/**
 * A server whose connections log in by trust, then run `then`.
 *
 * @param then - what follows the login
 * @returns the server
 */
async function server(then: (peer: Peer) => Promise<void>): Promise<Scripted> {
  const s = await scripted(async (peer) => {
    const first = await peer.frame();
    if (first.kind === REQUEST.CANCEL) {
      await then(Object.assign(peer, { cancel: first.body }));
      return;
    }
    peer.ready();
    await then(peer);
  });
  servers.push(s);
  return s;
}

/** Verifies: [CLIENT Connecting] Terminate waits for the server to close, at most the read timeout, else 60 seconds. */
test('terminate', async () => {
  assert.equal(TERMINATE_WITHIN, 60_000);
  const s = await server(async (peer) => {
    assert.equal((await peer.frame()).kind, REQUEST.TERMINATE);
    peer.end();
  });
  const conn = await connectTo(s.target, 'ann', new Trust());
  await conn.terminate();
  assert.equal(conn.isLost, true);
});

/** Verifies: [PROTOCOL Terminate 'X'] a commit that fails as the session ends is sent as an Error before the close, and given. */
test('terminate with a failing commit', async () => {
  const s = await server(async (peer) => {
    await peer.frame();
    peer.reply('N', (w) => w.string('01000').string('told first'));
    peer.end();
  });
  await (await connectTo(s.target, 'ann', new Trust())).terminate();
  const failing = await server(async (peer) => {
    await peer.frame();
    peer.reply('E', (w) => {
      writeFailure(w, new TurborelError(-913, '40002', 'a deferred constraint is not satisfied'));
    });
    peer.end();
  });
  await assert.rejects((await connectTo(failing.target, 'ann', new Trust())).terminate(), isFailure(-913, '40002'));
  const answering = await server(async (peer) => {
    await peer.frame();
    peer.reply('S');
    peer.end();
  });
  await assert.rejects((await connectTo(answering.target, 'ann', new Trust())).terminate(), isConnectionFailure);
});

/** Verifies: [CLIENT Connecting] ending a connection with a transaction open rolls it back first, ROLLBACK then Terminate, whatever SESSION.COMMIT_AT_END says, by `end` and `await using`; with none open, Terminate alone; a ROLLBACK refused leaves the connection kept and not ended; `terminate` sends Terminate alone, the session's end as COMMIT_AT_END says. */
test('end rolls back a transaction open, terminate does not', async () => {
  const asked: string[] = [];
  const s = await server(async (peer) => {
    for (;;) {
      const frame = await peer.frame();
      if (frame.kind === REQUEST.TERMINATE) {
        asked.push('terminate');
        peer.end();
        return;
      }
      const sql = new Reader(frame.body, 'request').string();
      asked.push(sql);
      if (sql === 'ROLLBACK' && asked.length > 3) {
        peer.reply('E', (w) => {
          writeFailure(w, new TurborelError(-910, 'TB910', 'refused', { active: true }));
        });
      } else peer.complete({ active: sql !== 'ROLLBACK' });
    }
  });
  const open = await connectTo(s.target, 'ann', new Trust());
  await open.query('INSERT INTO T VALUES (1)');
  assert.equal(open.inTransaction, true);
  await open.end();
  assert.deepEqual(asked, ['INSERT INTO T VALUES (1)', 'ROLLBACK', 'terminate']);
  asked.length = 0;
  {
    await using disposed = await connectTo(s.target, 'ann', new Trust());
    await disposed.query('INSERT INTO T VALUES (2)');
  }
  assert.deepEqual(asked, ['INSERT INTO T VALUES (2)', 'ROLLBACK', 'terminate'], 'as await using disposes of it');
  asked.length = 0;
  const kept = await connectTo(s.target, 'ann', new Trust());
  await kept.query('INSERT INTO T VALUES (3)');
  await kept.terminate();
  assert.deepEqual(asked, ['INSERT INTO T VALUES (3)', 'terminate'], 'terminate, as COMMIT_AT_END says');
  asked.length = 0;
  const idle = await connectTo(s.target, 'ann', new Trust());
  await idle.end();
  assert.deepEqual(asked, ['terminate'], 'none open, Terminate alone');
  asked.length = 0;
  const refused = await connectTo(s.target, 'ann', new Trust());
  await refused.query('A');
  await refused.query('B');
  await refused.query('C');
  await assert.rejects(refused.end(), isFailure(-910, 'TB910'));
  assert.deepEqual([asked.at(-1), refused.isLost], ['ROLLBACK', false], 'not ended, so nothing commits');
  refused.destroy();
});

/** Verifies: [CLIENT Connecting] a Notice and a Status before the Error that ends Terminate are read past, and the Error given. */
test('terminate reads past a notice to its error', async () => {
  const s = await server(async (peer) => {
    await peer.frame();
    peer.reply('N', (w) => w.string('01000').string('a warning'));
    peer.reply('T', (w) => w.string('SCHEMA').string('S'));
    peer.reply('E', (w) => {
      writeFailure(w, new TurborelError(-913, '40002', 'the commit failed'));
    });
    peer.end();
  });
  await assert.rejects((await connectTo(s.target, 'ann', new Trust())).terminate(), isFailure(-913, '40002'));
});

/**
 * Opens a connection over a socket of the program's own to `s`, given to `Connection.open`.
 *
 * @param s - the server
 * @param options - how it is opened
 * @returns the connection
 */
async function ownStream(s: Scripted, options: OpenOptions): Promise<Connection> {
  const target = s.target as { port: number };
  const socket = createConnection({ host: '127.0.0.1', port: target.port });
  await once(socket, 'connect');
  return Connection.open(new FrameStream(socket), 'ann', new Trust(), options);
}

/** Verifies: [CLIENT Timeouts] a stream of the program's own given to `open` within timeouts is bounded as they say, its read timeout settable as a connection's; Terminate on it waits at most that read timeout; opened unbounded, as its maker set it, Terminate waits as long as it must. */
test("a program's own stream is bounded as it is opened", async () => {
  const silent = await server(async (peer) => {
    await peer.frame();
    await peer.frame();
  });
  const bounded = await ownStream(silent, { timeouts: { connect: 1000, read: 50 } });
  assert.equal(bounded.readTimeout, 50);
  await assert.rejects(bounded.receive(), isConnectionFailure, 'a read past 50 ms');
  const set = await ownStream(silent, { timeouts: { connect: 1000, read: undefined } });
  set.setReadTimeout(50);
  const started = Date.now();
  await assert.rejects(set.terminate(), isConnectionFailure, 'Terminate past 50 ms');
  assert.ok(Date.now() - started < TERMINATE_WITHIN / 2);
  const late = await server(async (peer) => {
    await peer.frame();
    await new Promise((resolve) => setTimeout(resolve, 150));
    peer.end();
  });
  const unbounded = await ownStream(late, { timeouts: { connect: 1000, read: 50 }, boundedReads: false });
  await unbounded.terminate();
  assert.equal(unbounded.isLost, true);
});

/** Verifies: [CLIENT Connecting] a server that does not close after Terminate loses the connection once the read timeout runs out. */
test('terminate with no close', async () => {
  const s = await server(async (peer) => {
    await peer.frame();
  });
  const conn = await connectTo(s.target, 'ann', new Trust(), { timeouts: { connect: 1000, read: 50 } });
  await assert.rejects(conn.terminate(), isConnectionFailure);
});

/** Verifies: [PROTOCOL Cancel 'Z'] Cancel is the key Ready gave, the first and only message of a connection of its own, closed with no reply. */
test('cancel', async () => {
  const keys: Uint8Array[] = [];
  const s = await server(async (peer) => {
    const sent = (peer as Peer & { cancel?: Uint8Array }).cancel;
    if (sent === undefined) {
      await peer.frame();
      return;
    }
    keys.push(sent);
    peer.end();
  });
  const conn = await connectTo(s.target, 'ann', new Trust());
  const canceller = Canceller.of(conn);
  assert.ok(canceller !== undefined);
  await canceller.cancel();
  assert.deepEqual(keys, [new Uint8Array(16).fill(7)]);
  assert.equal(String(canceller), 'Canceller(..)');
  assert.equal(CANCEL_WITHIN, 10_000);
  conn.destroy();
});

/** Verifies: [CLIENT Running statements] a cancel gives up after its limit if the server does not close, or cannot be reached. */
test('a cancel gives up', async () => {
  const s = await server(async (peer) => {
    await peer.frame();
  });
  await assert.rejects(new Canceller(s.target, new Uint8Array(16)).cancel(50), isConnectionFailure);
  await assert.rejects(new Canceller(tcp('127.0.0.1', 9), new Uint8Array(16)).cancel(50), isConnectionFailure);
});

/** Verifies: [PROTOCOL Errors and notices] a COMMIT answered 08007, in doubt, is given whole to the program, by the low-level client and the standard API alike, and never sent again: no retry, replay or round. */
test('a commit in doubt is given whole, never retried', async () => {
  const commits: string[] = [];
  const s = await server(async (peer) => {
    for (;;) {
      const frame = await peer.frame();
      if (frame.kind !== REQUEST.QUERY) return;
      const sql = new Reader(frame.body, 'request').string();
      if (sql !== 'COMMIT') {
        peer.complete({ active: true });
        continue;
      }
      commits.push(sql);
      peer.reply('E', (w) => {
        writeFailure(w, new TurborelError(-922, '08007', 'the commit is in doubt: its outcome is unknown'));
      });
      peer.end();
      return;
    }
  });
  const inDoubt = (e: unknown): boolean =>
    e instanceof TurborelError && e.sqlcode === -922 && e.sqlstate === '08007' && e.message.includes('in doubt');
  const conn = await connectTo(s.target, 'ann', new Trust());
  await conn.query('INSERT INTO T VALUES (1)');
  await assert.rejects(conn.query('COMMIT'), inDoubt);
  assert.deepEqual(commits, ['COMMIT'], 'sent once');
  const client = new Client(await connectTo(s.target, 'ann', new Trust()));
  await client.query('INSERT INTO T VALUES (2)');
  await assert.rejects(client.commit(), inDoubt);
  assert.deepEqual(commits, ['COMMIT', 'COMMIT'], 'once for each');
});

/** The server's failures that leave the connection: each SQLSTATE, its SQLCODE, and whether its transaction is still active. */
const KEPT_FAILURES: readonly [string, number, boolean][] = [
  ['40000', -911, false],
  ['40001', -911, false],
  ['40002', -911, false],
  ['TB911', -911, true],
  ['TB918', -918, true],
  ['TB910', -910, true],
  ['TB912', -912, false],
  ['TB914', -914, true],
  ['TB915', -915, false],
  ['TB916', -916, true],
  ['25000', -917, true],
  ['25001', -917, true],
  ['25006', -917, false],
  ['25007', -917, true],
  ['28T02', -104, true],
  ['28000', -104, true],
  ['53100', -904, true],
];

/** Verifies: [PROTOCOL Errors and notices] a failure of class 40, the transaction rolled back, and TB911, TB918, TB910, TB912, TB914, TB915, TB916, class 25, 25007 of a transaction over ranges among them, a statement's class 28, 28T02 and the 28000 of SET SESSION AUTHORIZATION, of SQLCODE -104 (Turborel's RULES.md D3720), and 53100 of a statement are each given whole as the server sent it, never as class 08, by the low-level client and the standard API alike; the connection is kept, the transaction active as the Error's flag says, and the statement never sent again (P-ERRN-13 to P-ERRN-18). */
test("the server's failures that keep the connection", async () => {
  const sent: string[] = [];
  const s = await server(async (peer) => {
    for (;;) {
      const frame = await peer.frame();
      if (frame.kind !== REQUEST.QUERY) {
        peer.end();
        return;
      }
      const sql = new Reader(frame.body, 'request').string();
      sent.push(sql);
      const kept = KEPT_FAILURES.find(([state]) => sql === `FAIL ${state}`);
      if (kept === undefined) peer.complete({ active: true });
      else peer.error(new TurborelError(kept[1], kept[0], `failed ${kept[0]}`, { active: kept[2] }));
    }
  });
  const conn = await connectTo(s.target, 'ann', new Trust());
  const client = new Client(await connectTo(s.target, 'ann', new Trust()));
  for (const [state, sqlcode, active] of KEPT_FAILURES) {
    for (const [run, of] of [
      [(sql: string) => conn.query(sql), conn],
      [(sql: string) => client.query(sql), client.connection],
    ] as const) {
      await run('BEGIN WORK');
      const before = sent.length;
      await assert.rejects(run(`FAIL ${state}`), isFailure(sqlcode, state), state);
      assert.deepEqual([of.isLost, of.inTransaction], [false, active], state);
      await run('VALUES 1');
      assert.deepEqual(sent.slice(before), [`FAIL ${state}`, 'VALUES 1'], `${state}: never sent again`);
    }
  }
  conn.destroy();
  await client.close();
});

/** Verifies: [CLIENT Timeouts] a signal that interrupts a wait neither fails the connection nor begins its limit again: Node.js makes an interrupted read, write, accept or connect again, and each limit is a timer of the monotonic clock set as the wait began, so a wait a signal interrupts ends with the time left of its limit (C-TIME-8). */
test('a signal interrupts no wait', { skip: process.platform === 'win32' && 'POSIX signals' }, async () => {
  const signals: string[] = [];
  const caught = (): void => {
    signals.push('SIGWINCH');
  };
  process.on('SIGWINCH', caught);
  const s = await server(async (peer) => {
    const frame = await peer.frame();
    if (frame.kind !== REQUEST.QUERY) return;
    await new Promise((resolve) => setTimeout(resolve, 120));
    peer.complete();
    await peer.frame();
  });
  const conn = await connectTo(s.target, 'ann', new Trust(), { timeouts: { connect: 5000, read: 1000 } });
  const raise = setInterval(() => process.kill(process.pid, 'SIGWINCH'), 20);
  try {
    assert.equal((await conn.query('VALUES 1')).kind, 'done', 'answered through the signals');
    conn.setReadTimeout(150);
    const began = performance.now();
    await assert.rejects(conn.receive(), isConnectionFailure);
    const waited = performance.now() - began;
    assert.ok(waited >= 140 && waited < 600, `the limit's time, not begun again: ${String(waited)} ms`);
  } finally {
    clearInterval(raise);
    process.off('SIGWINCH', caught);
  }
  assert.ok(signals.length >= 3, 'signals raised during the waits');
});

/** Verifies: [PROTOCOL Cancel 'Z'] a Cancel names the session, not the statement, so the standard API's turn of a statement whose signal aborted ends only once the server took its Cancel: a Cancel that arrives late, the statement ended, never meets the next; a Cancel the server is not known to have taken loses the connection, which runs no other statement. (C-RUN-11). */
test('a late Cancel never meets the next statement', async () => {
  const log: string[] = [];
  const s = await server(async (peer) => {
    if ((peer as Peer & { cancel?: Uint8Array }).cancel !== undefined) {
      log.push('cancel arrived');
      await new Promise((resolve) => setTimeout(resolve, 80));
      log.push('cancel taken');
      peer.end();
      return;
    }
    for (;;) {
      const frame = await peer.frame();
      if (frame.kind !== REQUEST.QUERY) {
        peer.end();
        return;
      }
      const sql = new Reader(frame.body, 'request').string();
      log.push(`query ${sql}`);
      if (sql === 'SLOW') await new Promise((resolve) => setTimeout(resolve, 30));
      peer.complete();
    }
  });
  const client = new Client(await connectTo(s.target, 'ann', new Trust()));
  const done = await client.query('SLOW', [], { signal: AbortSignal.timeout(5) });
  assert.equal(done.completion?.sqlstate, '00000', 'the statement ended before its Cancel took effect');
  await client.query('NEXT');
  assert.deepEqual(
    log,
    ['query SLOW', 'cancel arrived', 'cancel taken', 'query NEXT'],
    'the next statement after the Cancel was taken',
  );
  log.length = 0;
  const cancel = Object.getOwnPropertyDescriptor(Canceller.prototype, 'cancel');
  // A Cancel that cannot be sent, or whose server does not close in time.
  Canceller.prototype.cancel = () => Promise.reject(new TurborelError(-919, '08006', 'cannot cancel'));
  try {
    await client.query('SLOW', [], { signal: AbortSignal.timeout(5) });
  } finally {
    if (cancel !== undefined) Object.defineProperty(Canceller.prototype, 'cancel', cancel);
  }
  assert.equal(client.connection.isLost, true, 'a Cancel not known to be taken loses the connection');
  await assert.rejects(client.query('NEXT'));
  assert.deepEqual(log, ['query SLOW'], 'nothing more sent');
  await assert.rejects(client.close(), isConnectionFailure, 'its connection lost');
});
