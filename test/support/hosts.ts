/**
 * Servers on loopback for the tests of connecting by settings: each takes
 * its connections by a handler, each socket closed and each server closed
 * once the file's tests are done (RULES.md R-TEST-1).
 */

import { type AddressInfo, type Server, type Socket, createServer } from 'node:net';
import { after } from 'node:test';

import { Options } from '../../src/settings/options.js';
import { Settings } from '../../src/settings/settings.js';
import { Peer } from './fake-server.js';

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
export async function listen(handle: (socket: Socket, n: number) => void): Promise<number> {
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
export function serve(socket: Socket, then: (peer: Peer) => Promise<void> = () => Promise.resolve()): void {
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
export function settings(uri: string): Settings {
  return Settings.resolveIn(Options.fromUri(uri), () => undefined);
}
