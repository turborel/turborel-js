/**
 * Tests of a cluster's ranges as connecting by settings meets them,
 * against scripted servers on loopback: the capability `range` asked by
 * every Hello, the setting `range` sent as Hello's attribute, a refusal
 * of 08T03 followed to the node it names, and one of 08T05 passed
 * (Turborel's RULES.md D3610, D3619; RULES.md R-TEST-1).
 */

import assert from 'node:assert/strict';
import type { Socket } from 'node:net';
import { test } from 'node:test';

import { Reader } from '../../src/codec/reader.js';
import { TurborelError } from '../../src/error.js';
import { RANGE } from '../../src/session/capabilities.js';
import { SENDS, sentOn } from '../../src/settings/sent-on.js';
import { Settings } from '../../src/settings/settings.js';
import { Options } from '../../src/settings/options.js';
import { Peer, scripted } from '../support/fake-server.js';
import { isFailure } from '../support/failures.js';
import { listen, serve, settings } from '../support/hosts.js';

/**
 * A refusal of `sqlstate`, its detail `detail` where given.
 *
 * @param sqlstate - its SQLSTATE
 * @param detail - its detail, tag 8
 * @returns the refusal
 */
function refusal(sqlstate: string, detail?: string): TurborelError {
  return new TurborelError(
    -919,
    sqlstate,
    `refused ${sqlstate}`,
    detail === undefined ? {} : { diagnostics: { detail } },
  );
}

/**
 * Answers a connection's Hello with `failure`.
 *
 * @param socket - the connection
 * @param failure - the refusal
 */
function refuse(socket: Socket, failure: TurborelError): void {
  const peer = new Peer(socket);
  void (async () => {
    await peer.frame();
    peer.error(failure);
  })().catch(() => undefined);
}

/**
 * The URI of hosts on loopback at `ports`.
 *
 * @param ports - each host's port
 * @returns the URI, of no TLS
 */
function uriOf(...ports: number[]): string {
  return `turborel://ann@${ports.map((p) => `127.0.0.1:${String(p)}`).join(',')}/?tls_mode=disable`;
}

/** Verifies: [CLIENT Connecting] [CLIENT Where settings come from] `range` is a whole number from 1, read from the program, a URI or TURBOREL_RANGE; anything else refused as an invalid setting (08001) (C-OPT-28). */
test('the range setting', () => {
  const resolved = (uri: string, env: [string, string][] = []): Settings =>
    Settings.resolveIn(Options.fromUri(uri), (name) => new Map(env).get(name));
  assert.equal(resolved('turborel://a@b').range, undefined);
  assert.equal(resolved('turborel://a@b/?range=3').range, 3n);
  assert.equal(resolved('turborel://a@b/?range=18446744073709551615').range, 2n ** 64n - 1n);
  assert.equal(resolved('turborel://a@b', [['TURBOREL_RANGE', '7']]).range, 7n);
  for (const bad of ['0', '-1', 'x', '1.5', '', '18446744073709551616']) {
    assert.throws(() => resolved(`turborel://a@b/?range=${bad}`), isFailure(-919, '08001'), bad);
  }
});

/** Verifies: [PROTOCOL Hello 'H'] every Hello asks for `range`, a range named or not; settings naming one send the attribute `range`, its decimal value, in place of any of that name (P-CAP-27, C-OPT-29). */
test('Hello asks for range, and names one', async () => {
  const hellos: { capabilities: string[]; attributes: string[][] }[] = [];
  const port = await listen((socket) => {
    const peer = new Peer(socket);
    void (async () => {
      const r = new Reader((await peer.frame()).body, 'request');
      r.u32();
      [r.string(), r.string(), r.bytesField()].forEach(() => undefined);
      const capabilities = r.strings();
      const attributes = r.atEnd() ? [] : (r.u8(), r.list((x) => [x.string(), x.string()]));
      hellos.push({ capabilities, attributes });
      peer.ready(['notices', RANGE]);
    })().catch(() => undefined);
  });
  for (const uri of [uriOf(port), `${uriOf(port)}&range=3&application_name=app`])
    (await settings(uri).connect()).destroy();
  assert.ok(
    hellos.every((h) => h.capabilities.includes(RANGE)),
    'asked by each',
  );
  assert.deepEqual(
    hellos.map((h) => h.attributes),
    [
      [],
      [
        ['application', 'app'],
        ['range', '3'],
      ],
    ],
  );
});

/** Verifies: [CLIENT Several servers] an 08T03's detail is `host:port`, an IPv6 address in brackets; one of no detail, no port, an empty host or a port out of range, or a refusal of another SQLSTATE, names no node (C-HOSTS-14). */
test('where 08T03 sends a connection', () => {
  assert.deepEqual(sentOn(refusal('08T03', 'w1:7422')), { kind: 'tcp', name: 'w1', port: 7422 });
  assert.deepEqual(sentOn(refusal('08T03', '[::1]:7500')), { kind: 'tcp', name: '::1', port: 7500 });
  for (const detail of [undefined, 'w1', ':7422', '[]:7500', 'w1:0', 'w1:70000', '::1:7500', 'w1:port']) {
    assert.equal(sentOn(refusal('08T03', detail)), undefined, String(detail));
  }
  assert.equal(sentOn(refusal('08T01', 'w1:7422')), undefined, 'by SQLSTATE');
  assert.equal(SENDS, 3);
});

/** Verifies: [CLIENT Several servers] a refusal of 08T03 is followed to the node its detail names, at once, as far as three times in a row; a fourth, or one naming no node, is a refusal like any other, the next host of the settings tried (C-HOSTS-14). */
test('08T03 is followed, three times at most', async () => {
  const taken: string[] = [];
  const writer = await listen((socket) => {
    taken.push('writer');
    serve(socket);
  });
  const chain: number[] = [writer];
  for (const name of ['third', 'second', 'first']) {
    const to = chain[0] ?? 0;
    chain.unshift(
      await listen((socket) => {
        taken.push(name);
        refuse(socket, refusal('08T03', `127.0.0.1:${String(to)}`));
      }),
    );
  }
  const [first = 0] = chain;
  const conn = await settings(uriOf(first)).connect();
  assert.equal(conn.authorization, 'ANN');
  conn.destroy();
  assert.deepEqual(taken, ['first', 'second', 'third', 'writer'], 'three sends, then the writer');
  taken.length = 0;
  const fourth = await listen((socket) => {
    taken.push('fourth');
    refuse(socket, refusal('08T03', `127.0.0.1:${String(first)}`));
  });
  const next = await listen((socket) => {
    taken.push('next host');
    serve(socket);
  });
  (await settings(uriOf(fourth, next)).connect()).destroy();
  assert.deepEqual(taken, ['fourth', 'first', 'second', 'third', 'next host'], 'a fourth 08T03 not followed');
  taken.length = 0;
  const bare = await listen((socket) => {
    taken.push('bare');
    refuse(socket, refusal('08T03'));
  });
  const noPort = await listen((socket) => {
    taken.push('no port');
    refuse(socket, refusal('08T03', '127.0.0.1'));
  });
  await assert.rejects(settings(uriOf(bare, noPort)).connect(), isFailure(-919, '08001'));
  assert.deepEqual(taken, ['bare', 'no port'], 'neither followed');
  await assert.rejects(settings(uriOf(bare)).connect(), isFailure(-919, '08T03'), 'the one server its refusal');
});

/** Verifies: [CLIENT Several servers] 08T05, a node of several ranges with no default range and a connection naming no range and no database, passes to the next host as any refusal does, and is given as the server told it, its message naming the ranges, where it is the last; 08T04, which no server sends any longer, is a refusal like any other, made again in a later round (C-HOSTS-15; Turborel's RULES.md D3619). */
test('08T05 passes to the next host', async () => {
  const taken: string[] = [];
  const several = new TurborelError(-919, '08T05', 'the node serves ranges 1, 2 and 3 and has no default range');
  const noDefault = await listen((socket) => {
    taken.push('08T05');
    refuse(socket, several);
  });
  const next = await listen((socket) => {
    taken.push('next');
    serve(socket);
  });
  (await settings(uriOf(noDefault, next)).connect()).destroy();
  assert.deepEqual(taken, ['08T05', 'next']);
  await assert.rejects(
    settings(uriOf(noDefault)).connect(),
    (e: unknown) => e instanceof TurborelError && e.sqlstate === '08T05' && e.message === several.message,
    'given as told',
  );
  taken.length = 0;
  const old = await listen((socket) => {
    taken.push('08T04');
    refuse(socket, refusal('08T04'));
  });
  const reopening = await listen((socket, n) => {
    taken.push('08T02');
    if (n === 1) refuse(socket, refusal('08T02'));
    else serve(socket);
  });
  (await settings(`${uriOf(old, reopening)}&connect_timeout=5`).connect()).destroy();
  assert.deepEqual(taken, ['08T04', '08T02', '08T04', '08T02'], 'tried again in the second round');
});

/** Verifies: [CLIENT Several servers] the node an 08T03 names is reached over the settings' TLS, its certificate verified for the host its address names, not the settings' `server_name` (C-HOSTS-14). */
test('a node sent on to is verified for its own name', async () => {
  let hello = '';
  const node = await listen((socket) => {
    socket.once('data', (bytes: Buffer) => {
      hello = bytes.toString('latin1');
      socket.destroy();
    });
  });
  const sender = await scripted(async (peer) => {
    await peer.frame();
    peer.error(refusal('08T03', `localhost:${String(node)}`));
  }, 'local');
  if (sender.target.kind !== 'local') throw new Error('a local socket');
  const uri = `turborel://ann@${encodeURIComponent(sender.target.path)}/?tls_mode=require&server_name=db.example`;
  await assert.rejects(settings(uri).connect());
  await sender.close();
  assert.ok(hello.includes('localhost'), 'its TLS names the host the address names');
  assert.ok(!hello.includes('db.example'), "not the settings' server_name");
});
