/**
 * Tests of connecting by settings against scripted servers on loopback:
 * `prefer` connecting again without TLS, a login refused with 08004 trying
 * the next server, the connect timeout, and a role
 * read from INFORMATION_SCHEMA.REPLICAS where no status tells it
 * (RULES.md R-TEST-1).
 */

import assert from 'node:assert/strict';
import { type AddressInfo, type Server, type Socket, createServer } from 'node:net';
import { after, test } from 'node:test';

import { REQUEST } from '../../src/codec/kinds.js';
import { TurborelError } from '../../src/error.js';
import { again, pause, role } from '../../src/settings/failover.js';
import { Options } from '../../src/settings/options.js';
import { Settings } from '../../src/settings/settings.js';
import { Peer, scripted } from '../support/fake-server.js';
import { isFailure } from '../support/failures.js';

const servers: Server[] = [];
const sockets: Socket[] = [];

after(async () => {
  for (const s of sockets) s.destroy();
  await Promise.all(servers.map((s) => new Promise((resolve) => s.close(resolve))));
});

/**
 * A server on loopback whose connections `handle` takes.
 *
 * @param handle - what each connection is answered with
 * @returns its port
 */
async function listen(handle: (socket: Socket, n: number) => void): Promise<number> {
  let n = 0;
  const server = createServer((socket) => {
    sockets.push(socket);
    socket.on('error', () => undefined);
    n += 1;
    handle(socket, n);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

/**
 * A peer answered as a server of no TLS and no status: Ready, then `then`.
 *
 * @param socket - the connection
 * @param then - what follows the login
 */
function serve(socket: Socket, then: (peer: Peer) => Promise<void> = () => Promise.resolve()): void {
  const peer = new Peer(socket);
  void (async () => {
    await peer.frame();
    peer.ready(['notices']);
    await then(peer);
  })().catch(() => undefined);
}

/**
 * The settings of `uri`, read with no environment.
 *
 * @param uri - the URI
 * @returns the settings
 */
function settings(uri: string): Settings {
  return Settings.resolveIn(Options.fromUri(uri), () => undefined);
}

/** Verifies: [CLIENT TLS by mode] under `prefer`, a server reached whose TLS handshake fails is connected to again over plain TCP. */
test('prefer connects again without TLS', async () => {
  const port = await listen((socket, n) => {
    if (n === 2) serve(socket);
    else socket.once('data', () => socket.destroy());
  });
  const conn = await settings(`turborel://ann@127.0.0.1:${String(port)}/?tls_mode=prefer`).connect();
  assert.deepEqual([conn.authorization, conn.target?.kind], ['ANN', 'tcp']);
  conn.destroy();
  await assert.rejects(
    settings(`turborel://ann@127.0.0.1:${String(port)}/?tls_mode=require`).connect(),
    isFailure(-919, '08006'),
  );
});

/** Verifies: [CLIENT Several servers] a login refused with 08004, as of a database opened again meanwhile, is a refusal to connect again, not credentials refused: the next server is tried, and where none is kept the failure is 08001, not 28000. */
test('a login refused with 08004 tries the next server', async () => {
  const reopening = (socket: Socket): void => {
    const peer = new Peer(socket);
    void (async () => {
      await peer.frame();
      peer.error(new TurborelError(-919, '08004', 'the database was opened again: connect again'));
      peer.end();
    })().catch(() => undefined);
  };
  const busy = await listen(reopening);
  const good = await listen((socket) => {
    serve(socket);
  });
  const conn = await settings(
    `turborel://ann@127.0.0.1:${String(busy)},127.0.0.1:${String(good)}/?tls_mode=disable`,
  ).connect();
  assert.equal(conn.authorization, 'ANN');
  conn.destroy();
  const other = await listen(reopening);
  await assert.rejects(
    settings(`turborel://ann@127.0.0.1:${String(busy)},127.0.0.1:${String(other)}/?tls_mode=disable`).connect(),
    isFailure(-919, '08001'),
  );
});

/** Verifies: [PROTOCOL Opening a connection] [PROTOCOL Errors and notices] 08T01 at login, the database held REFUSED, given whole and never retried: no next host is tried. */
test('a login refused with 08T01 tries no next server', async () => {
  let reached = 0;
  const refusing = await listen((socket) => {
    const peer = new Peer(socket);
    void (async () => {
      await peer.frame();
      peer.error(new TurborelError(-919, '08T01', 'the database is held REFUSED: closed for maintenance'));
      peer.end();
    })().catch(() => undefined);
  });
  const good = await listen((socket) => {
    reached += 1;
    serve(socket);
  });
  await assert.rejects(
    settings(`turborel://ann@127.0.0.1:${String(refusing)},127.0.0.1:${String(good)}/?tls_mode=disable`).connect(),
    (e: unknown) => e instanceof TurborelError && e.sqlstate === '08T01' && e.message.includes('maintenance'),
  );
  assert.equal(reached, 0, 'the next server never tried');
});

/** Verifies: [PROTOCOL Opening a connection] [PROTOCOL The end of a connection] a refusal before Hello, one Error with no tail as past SERVER.MAX_CONNECTIONS or of a server of TLS alone to a client in the clear, read before the end of the stream and given though the Hello cannot be written. */
test('a refusal before Hello is given', async () => {
  const full = await listen((socket) => {
    const peer = new Peer(socket);
    peer.error(new TurborelError(-919, '08004', 'the server serves its most connections'));
    peer.end();
  });
  await assert.rejects(
    settings(`turborel://ann@127.0.0.1:${String(full)}/?tls_mode=disable`).connect(),
    isFailure(-919, '08004'),
  );
  const tlsAlone = await listen((socket) => {
    const peer = new Peer(socket);
    peer.error(new TurborelError(-919, '08004', 'this server takes TCP connections over TLS only'));
    peer.end();
  });
  await assert.rejects(
    settings(`turborel://ann@127.0.0.1:${String(tlsAlone)}/?tls_mode=disable`).connect(),
    (e: unknown) => e instanceof TurborelError && e.sqlstate === '08004' && e.message.includes('TLS only'),
  );
});

/** Verifies: [PROTOCOL Hello 'H'] [PROTOCOL Opening a connection] Hello names the database, tag 21, and the role, tag 22, as the settings say; a Notice of 01T03 before Ready, the user's default role passed over, kept as any notice is. */
test('Hello names a database and a role', async () => {
  let tail: number[] = [];
  const port = await listen((socket) => {
    const peer = new Peer(socket);
    void (async () => {
      const hello = await peer.frame();
      tail = [...hello.body];
      peer.reply('N', (w) => w.string('01T03').string('the default role R was passed over').u8(7).string('WARNING'));
      peer.ready(['notices']);
    })().catch(() => undefined);
  });
  const conn = await settings(`turborel://ann@127.0.0.1:${String(port)}/sales?tls_mode=disable&role=clerk`).connect();
  const expected = [21, 5, 0, 0, 0, ...Buffer.from('sales'), 22, 5, 0, 0, 0, ...Buffer.from('clerk')];
  assert.deepEqual(tail.slice(-expected.length), expected);
  assert.deepEqual(
    conn.takeNotices().map((n) => [n.sqlstate, n.diagnostics?.severity]),
    [['01T03', 'WARNING']],
  );
  conn.destroy();
});

/** Verifies: [CLIENT TLS by mode] a server offering no TLS, met by the default `verify-full`, refused saying how to go on: offer TLS by SERVER.TLS, or connect over plain TCP knowingly; a Unix socket uses no TLS whatever the mode, so needs no authority. */
test('the default refused, saying how to go on', async () => {
  const port = await listen((socket) => {
    socket.once('data', () => socket.destroy());
  });
  await assert.rejects(
    settings(`turborel://ann@127.0.0.1:${String(port)}/?tls_system_roots=true`).connect(),
    (e: unknown) =>
      /offers no TLS here: offer it by the server's SERVER.TLS, or connect over plain TCP knowingly/u.test(
        (e as Error).message,
      ),
  );
  const local = await scripted(async (peer) => {
    await peer.frame();
    peer.ready([]);
  }, 'local');
  assert.ok(local.target.kind === 'local');
  const socket = await settings(`turborel://ann@${encodeURIComponent(local.target.path)}`).connect();
  assert.equal(socket.target?.kind, 'local', 'no TLS, so no authority');
  socket.destroy();
  await local.close();
});

/**
 * A server that refuses each login with 08T02, its database opened again, for its first `rounds` connections, then serves.
 *
 * @param rounds - the connections refused
 * @returns its port, and how many connections it took
 */
async function reopening(rounds: number): Promise<[number, () => number]> {
  let seen = 0;
  const port = await listen((socket, n) => {
    seen = n;
    if (n > rounds) {
      serve(socket);
      return;
    }
    const peer = new Peer(socket);
    void (async () => {
      await peer.frame();
      peer.error(new TurborelError(-919, '08T02', 'the database is opened again: a replica taking over'));
      peer.end();
    })().catch(() => undefined);
  });
  return [port, () => seen];
}

/** Verifies: [PROTOCOL Errors and notices] [CLIENT Several servers] a round refused with 08T02 is made again after a doubling wait until the server serves, within the connect timeout; with `connect_timeout=0` no round again, the 08T02 given; past the timeout, the 08T02 given. */
test('a login refused with 08T02 is tried again', async () => {
  const [port, seen] = await reopening(3);
  const conn = await settings(
    `turborel://ann@127.0.0.1:${String(port)}/?tls_mode=disable&connect_timeout=10`,
  ).connect();
  assert.equal(seen(), 4, 'three rounds refused, the fourth kept');
  conn.destroy();
  const [once, onceSeen] = await reopening(1);
  await assert.rejects(
    settings(`turborel://ann@127.0.0.1:${String(once)}/?tls_mode=disable&connect_timeout=0`).connect(),
    isFailure(-919, '08T02'),
  );
  assert.equal(onceSeen(), 1, 'no round again with no timeout');
  const [always] = await reopening(1_000_000);
  const began = Date.now();
  await assert.rejects(
    settings(`turborel://ann@127.0.0.1:${String(always)}/?tls_mode=disable&connect_timeout=1`).connect(),
    isFailure(-919, '08T02'),
  );
  assert.ok(Date.now() - began < 1500, 'within the timeout');
});

/** Verifies: [CLIENT Several servers] each wait is twice the one before, at least the round's time and a millisecond, so a round measured as 0 never spins; a round is made again only for 08T02 and within the timeout, never with none. */
test('the waits between rounds', () => {
  const of = (state: string): [string, TurborelError] => ['a', new TurborelError(-919, state, 'refused')];
  const reopened = [of('08004'), of('08T02')];
  assert.equal(again(reopened, 1000, 1000, 3000), true);
  assert.equal(again(reopened, 2000, 1000, 3000), false, 'the wait would end at the timeout');
  assert.equal(again(reopened, 0, 0, undefined), false, 'no bound to keep');
  for (const other of ['08004', '08T01', '08006']) assert.equal(again([of(other)], 0, 0, 1000), false, other);
  assert.deepEqual([pause(0, 3), pause(3, 1), pause(6, 20)], [3, 6, 20]);
  assert.deepEqual([pause(0, 0), pause(1, 0)], [1, 2], 'a round measured as 0 waits a millisecond, then doubles');
});

/** Verifies: [CLIENT Several servers] each step of connecting waits at most the connect timeout. */
test('the connect timeout', async () => {
  const port = await listen(() => undefined);
  const began = Date.now();
  await assert.rejects(
    settings(`turborel://ann@127.0.0.1:${String(port)}/?tls_mode=disable&connect_timeout=1`).connect(),
    isFailure(-919, '08006'),
  );
  assert.ok(Date.now() - began < 5000);
});

/** Verifies: [CLIENT Several servers] a server that tells no SERVER_READ_ONLY has its role read from INFORMATION_SCHEMA.REPLICAS: PRIMARY read-write, another read-only, no row unknown, no table a server alone. */
test('a role read from REPLICAS', async () => {
  const answers: ((peer: Peer) => void)[] = [
    (peer) => {
      peer.description([{ name: 'ROLE', type: { kind: 'varying', length: 10, units: 'characters' }, notNull: false }]);
      peer.rows([['PRIMARY']]);
      peer.complete();
    },
    (peer) => {
      peer.description([{ name: 'ROLE', type: { kind: 'varying', length: 10, units: 'characters' }, notNull: false }]);
      peer.rows([['BACKUP ']]);
      peer.complete();
    },
    (peer) => {
      peer.description([{ name: 'ROLE', type: { kind: 'varying', length: 10, units: 'characters' }, notNull: false }]);
      peer.complete();
    },
    (peer) => {
      peer.error(new TurborelError(-103, '42000', 'no table REPLICAS'));
    },
    (peer) => {
      peer.error(new TurborelError(-301, '22000', 'no role to give'));
    },
  ];
  let i = 0;
  const port = await listen((socket) => {
    const answer = answers[i];
    i += 1;
    serve(socket, async (peer) => {
      const frame = await peer.frame();
      assert.equal(frame.kind, REQUEST.QUERY);
      answer?.(peer);
    });
  });
  const uri = `turborel://ann@127.0.0.1:${String(port)}/?tls_mode=disable`;
  const seen = [];
  for (let n = 0; n < 4; n += 1) {
    const conn = await settings(uri).connect();
    seen.push(await role(conn));
    assert.equal(conn.autocommit, false, 'autocommit as it was');
    conn.destroy();
  }
  assert.deepEqual(seen, ['read-write', 'read-only', 'unknown', 'read-write']);
  await assert.rejects(settings(`${uri}&target=read-only`).connect(), isFailure(-301, '22000'), "the query's failure");
});
