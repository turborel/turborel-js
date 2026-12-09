# Connections

[Contents](README.md)

## NAME

`connectTo`, `Connection`, targets, mechanisms, TLS, `Offer`,
`Canceller`: connecting to a server, and the session it gives.

## SYNOPSIS

```ts
function tcp(host: string, port?: number): Target;
function local(path: string): Target;
function overTls(host: string, tls: TlsConfig, port?: number): Target;
function isPlainTcp(target: Target): boolean;
function isTls(target: Target): boolean;
function open(target: Target, ms: number | undefined): Promise<Opened>;
function connectTo(target: Target, user: string, mechanism: Mechanism,
  options?: { offer?: Offer; timeouts?: Timeouts }): Promise<Connection>;

class Trust; class Password; class Certificate;
class Scram { constructor(password: string, options?: ScramOptions) }
class KeyCache { size: number; isEmpty: boolean; lookups(): Lookups; clear(): void }

function trusting(file: string): TlsConfig;
function roots(file: string | undefined, platform: boolean): string[];
function config(authorities: readonly string[], serverName?: string): TlsConfig;
function presenting(file: string, identity: { chain: string; key: string }): TlsConfig;

class Offer {
  static default(): Offer; static none(): Offer;
  compressed(): Offer; attribute(name: string, value: string): Offer;
  ofDatabase(name: string): Offer; withRole(name: string): Offer;
}

class Connection {
  static open(stream: FrameStream, user: string, mechanism: Mechanism, options?: OpenOptions): Promise<Connection>;
  readonly authorization: string; readonly server: string;
  readonly granted: readonly string[]; readonly inTransaction: boolean; readonly isLost: boolean;
  has(capability: string): boolean;
  setting(name: string): string | undefined; settings(): ReadonlyMap<string, string>;
  setNoticeHandler(handler?: (notice: Notice) => void): void; takeNotices(): Notice[];
  readTimeout: number | undefined; setReadTimeout(ms?: number): void; setMaxBody(bytes: number): void;
  ping(): Promise<void>; reset(): Promise<void>;
  changeUser(user: string, mechanism: Mechanism, role?: string): Promise<void>;
  canceller(): Canceller | undefined;
  terminate(): Promise<void>; end(): Promise<void>; destroy(): void;
  [Symbol.asyncDispose](): Promise<void>;
}

class Canceller {
  static of(connection: Connection): Canceller | undefined;
  cancel(ms?: number): Promise<void>;
}
```

## DESCRIPTION

`connectTo` connects to `target` and logs in as `user`, proved by
`mechanism`, as [Connecting](../user/02-connecting.md) tells. It asks
for what `options.offer` asks, every capability but compression by
default, and waits as `options.timeouts` says: 30 seconds to connect,
begin TLS and for each step of the login, then without limit. Each
limit is a timer of the monotonic clock, set as its wait begins; a
signal interrupts no wait, Node.js making an interrupted read, write,
accept or connect again, so a wait ends with the time left of its
limit and the connection is not failed. Over TLS,
1.3 alone unless the configuration says otherwise, it binds the
mechanism to the connection's channel before the login. An offer's
`ofDatabase` names the database the connection is of, and `withRole` the
role its session sets as it begins. A notice before Ready, as 01T03 of
a default role passed over, is kept as any notice. The server ends
every connection after its last reply, and the driver reads up to the
end of the stream before it takes the connection as gone, so an Error
there is given, not 08006, though Hello could not be written, as past
the server's most connections or in the clear to a server of TLS alone,
or requests were pipelined behind it.

`open` opens a socket to a target, TLS begun, within `ms`; `isPlainTcp`
and `isTls` say how a target is reached. `Connection.open` logs in over a
stream the program opened itself, a
`FrameStream` of its socket; a TLS stream's channel is bound by
`mechanism.bind(channelOf(socket))` first. It is bounded as
`options.timeouts` says, its read timeout set later by `setReadTimeout`
as any connection's; with `options.boundedReads` false, its reads after
the login wait as long as they must, as its maker set the stream. Such
a connection cannot be reached again, so has no canceller.

A connection keeps the session's authorization identifier, the
server's product, the capabilities granted in the protocol's order,
and each setting the server told by Status, its last value. Notices go
to the handler set, or the last 64 are kept for `takeNotices`. A
request of a capability not granted fails before it is sent. A failure
of the connection loses it: it takes no more, and its socket is
closed.

`ping` asks whether the server answers, once it granted `ping`.
`reset` puts the session back as it was at login, once it granted
`reset`: its transaction rolled back, told by notice 01T01, its prepared
statements, cursors, temporary tables and settings gone, its user and
cancel key kept. `changeUser` authenticates the connection again as
another user, once it granted `change-user`, and renews the session as
`reset` does, under a new cancel key, the capabilities those granted,
setting `role` where named, once the server granted `role`; no
transaction is active after it, and a refusal of any SQLSTATE, of
class 28 or 0P000 for the role among them, closes the connection.
The statements a connection runs are on
[Statements and Cursors](22-statements.md).

`terminate` ends the session as SESSION.COMMIT_AT_END says, a
transaction open committed, ON by default, or rolled back, and a
failing commit's failure given. `end`, and `await using` as it disposes
of a connection, ends it as a database API's close is expected to: a
transaction open rolled back first, ROLLBACK then Terminate, whatever
COMMIT_AT_END says; a ROLLBACK refused is given as the failure, and the
connection is kept, not ended, so nothing commits. The standard API's
close, the SQL-agent and a pool's drops end a connection by `end`.
Either reads past a Notice or Status before the session's end, and
waits for the server to close at most the read timeout, else 60
seconds; on a stream opened with `boundedReads` false, as long as it
must. `destroy` closes the connection at once, telling the server
nothing; the server rolls back a transaction open on a connection
dropped so. `Canceller.cancel`
sends the session's cancel key over a connection of its own, giving up
after 10 seconds unless told; the statement fails with SQLCODE -920.
The cancel names the session, not the statement: one that arrives
after the statement ended cancels whatever the session runs then. A
program that cancels this way sends its next statement only once
`cancel` has settled, and gives the connection up if it failed, as the
standard API does.
The cancel key is never shown by a connection's or a canceller's
display form.

## ERRORS

| SQLSTATE | SQLCODE | When |
|---|---|---|
| 28000 | -919 | A password or SCRAM over plain TCP, refused before connecting; credentials the server refused, as the connection is made or its user changed; a statement of a user dropped while its session is open, the connection lost (turborel#121); a SCRAM exchange whose server did not prove itself, or not bound under `require` |
| 08004 | -919 | The server refused the connection, as of a protocol version it does not speak, a database it does not serve, past its most connections before Hello, or a login while the database was opened again: connect again, as connecting by settings tries the next server |
| 08006 | -919 | No connection made, in time; a TLS handshake that failed, as of a server no authority trusted vouches for; a wait that ran out; a reply longer than taken, or a frame malformed; a request of a capability not granted |
| 08T01 | -919 | The database held REFUSED: given whole, never retried |
| 08T02 | -919 | A login while the database is opened again in place, or while a replica's database made anew, or whose log was lost, awaits its group's state; it passes once open or the state is installed |
| 53100 | | A login while the database waits for room under its STORAGE.MAX_BYTES, which lasts until an operator acts |
| 0P000 | -104 | A role named that is none, or granted neither to the user nor to PUBLIC; the connection closes |
| 28T02 | -104 | A statement on a compute node of ranges its certificate does not bind: the connection kept, as of any class 28 but SQLCODE -919 (Turborel's RULES.md D3720) |
| TB920 | -920 | The statement was cancelled |
| TBS01 | -917 | The database's store taken by a newer opener, so it serves nothing until stopped: the connection is dropped, as lost, and never retried |
| TBR04 | -917 | A member removed from its replica group, serving nothing until stopped: as TBS01 |

## EXAMPLES

```js
import { Trust, connectTo, tcp } from 'turborel';

const conn = await connectTo(tcp('127.0.0.1', 7422), 'ann', new Trust());
console.log(conn.authorization, conn.server);
console.log(conn.setting('SESSION.TIME_ZONE'), conn.granted.includes('ping'));
await conn.terminate();
// ANN turborel 0.1.0
// +00:00 true
```

## SEE ALSO

[Connecting](../user/02-connecting.md), [Errors](30-errors.md),
[Settings](26-settings.md)
