/**
 * Tests of a refusal not to be retried, SQLSTATE 08T01, against scripted
 * servers on loopback: sent before Hello is read or in reply to it,
 * given as the server sent it, with no other server tried and none tried
 * again (RULES.md R-TEST-1).
 */

import assert from 'node:assert/strict';
import { connect as dial } from 'node:net';
import { after, test } from 'node:test';

import { Trust } from '../../src/auth/mechanism.js';
import { TurborelError } from '../../src/error.js';
import { Pool } from '../../src/pool/pool.js';
import { Connection } from '../../src/session/connection.js';
import { Options } from '../../src/settings/options.js';
import { Settings } from '../../src/settings/settings.js';
import { FrameStream } from '../../src/transport/frames.js';
import { type Peer, type Scripted, scripted } from '../support/fake-server.js';
import { isConnectionFailure } from '../support/failures.js';

/** The message of the refusals these tests send. */
const REFUSAL = 'the database is held: the account is suspended, call support';

const servers: Scripted[] = [];

after(async () => {
  await Promise.all(servers.map((s) => s.close()));
});

/**
 * A scripted server, closed after the tests.
 *
 * @param script - what each connection is answered with
 * @returns the server
 */
async function server(script: (peer: Peer) => Promise<void>): Promise<Scripted> {
  const s = await scripted(script);
  servers.push(s);
  return s;
}

/**
 * Sends the refusal, then waits for the client to close.
 *
 * @param peer - the peer
 */
async function refuse(peer: Peer): Promise<void> {
  const closed = new Promise((resolve) => peer.socket.once('close', resolve));
  peer.error(new TurborelError(-919, '08T01', REFUSAL));
  await closed;
}

/**
 * Whether a thrown error is the refusal, as the server sent it.
 *
 * @param error - what was thrown
 * @returns true if it is
 */
function isRefusal(error: unknown): boolean {
  return (
    error instanceof TurborelError && error.sqlcode === -919 && error.sqlstate === '08T01' && error.message === REFUSAL
  );
}

/**
 * The port of a scripted server on loopback.
 *
 * @param s - the server
 * @returns its port
 */
function portOf(s: Scripted): string {
  return s.target.kind === 'local' ? '' : String(s.target.port);
}

/** Verifies: [CLIENT Several servers] a refusal of SQLSTATE 08T01, sent as the connection is made before Hello is read or in reply to Hello, is given as the server sent it, its message unchanged; the next host is not tried, the same host not tried again, and a pool's get fails after one attempt. */
test('a refusal not to be retried ends the connect', async () => {
  const scripts: [string, (peer: Peer) => Promise<void>][] = [
    ['before Hello', refuse],
    [
      'after Hello',
      async (peer) => {
        await peer.frame();
        await refuse(peer);
      },
    ],
  ];
  for (const [name, script] of scripts) {
    const refusing = await server(script);
    const next = await server(async (peer) => {
      await peer.frame();
      peer.ready();
    });
    const settings = Settings.resolveIn(
      Options.fromUri(`turborel://ann@127.0.0.1:${portOf(refusing)},127.0.0.1:${portOf(next)}/?tls_mode=disable`),
      () => undefined,
    );
    await assert.rejects(settings.connect(), isRefusal, name);
    await assert.rejects(new Pool(settings).get(), isRefusal, name);
    assert.deepEqual([refusing.peers.length, next.peers.length], [2, 0], name);
  }
});

/** Verifies: [PROTOCOL Opening a connection] a server that sent an Error as the connection was made and closed before reading Hello gives that Error, not the write's failure; with nothing to read, the write's failure (SQLSTATE 08006) is given. */
test('a refusal read when Hello cannot be written', async () => {
  for (const sent of [true, false]) {
    const s = await server((peer) => {
      if (sent) peer.error(new TurborelError(-919, '08T01', REFUSAL));
      peer.socket.end();
      return Promise.resolve();
    });
    const socket = dial(Number(portOf(s)), '127.0.0.1');
    const stream = new FrameStream(socket);
    await new Promise((resolve) => socket.once('close', resolve));
    await assert.rejects(Connection.open(stream, 'ann', new Trust()), sent ? isRefusal : isConnectionFailure);
  }
});
