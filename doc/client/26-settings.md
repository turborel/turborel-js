# Settings

[Contents](README.md)

## NAME

`Settings`, `Options`, `role`, `modeConfig`: connecting as settings
say, to one of several servers.

## SYNOPSIS

```ts
class Options {
  set(key: string, value: string): this;
  get(key: Key): string | undefined;
  readonly isEmpty: boolean;
  over(lower: Options): Options;
  static environment(variable: (name: string) => string | undefined): Options;
  static fromUri(uri: string): Options;
}

class Settings {
  static resolve(explicit?: Options): Settings;
  static resolveIn(explicit: Options, variable: (name: string) => string | undefined): Settings;
  static fromUri(uri: string): Settings;
  readonly hosts: readonly Host[];
  readonly user: string;
  readonly tlsMode: 'disable' | 'prefer' | 'require' | 'verify-ca' | 'verify-full';
  readonly channelBinding: 'disable' | 'prefer' | 'require' | undefined;
  bindingFor(overTls: boolean): 'disable' | 'prefer' | 'require';
  bindingFor(overTls: boolean): 'disable' | 'prefer' | 'require';
  readonly applicationName: string | undefined;
  readonly connectTimeout: number | undefined;
  readonly passfile: string;
  readonly target: 'any' | 'read-write' | 'read-only';
  readonly loadBalance: 'disable' | 'random';
  readonly tls: TlsFiles;
  readonly database: string | undefined;
  readonly role: string | undefined;
  readonly keyCache: KeyCache;
  present(chain: string, key: string): void;
  passwordFor(host: Host): string | undefined;
  connect(): Promise<Connection>;
}

type Host = { kind: 'tcp'; name: string; port: number } | { kind: 'local'; path: string };
function serviceFile(file: string, name: string): Options;
function role(conn: Connection): Promise<'read-write' | 'read-only' | 'unknown'>;
function modeConfig(mode: TlsMode, files: TlsFiles): TlsConfig | undefined;
```

## DESCRIPTION

`Options` is a layer of settings, each by its name ([Appendix
C](../appendix/c-settings.md)); `over` lays one over another;
`environment` reads the TURBOREL_ variables; `fromUri` reads a
`turborel://` URI; `serviceFile` reads a service file's section. `Settings.resolve` lays the program's options, then
the service file's section they or the environment name, then the
environment, then the defaults, and reads them. `passwordFor` gives the
settings' password, else the password file's for a server.

`connect` tries each host, in order or at random, each address its name
resolves to, over TLS as `tlsMode` says, `verify-full` unless named,
each step within `connectTimeout` milliseconds; it proves the user by
SCRAM with a password, else by the certificate named, else by trust,
binding SCRAM as `bindingFor` says: `channelBinding` where named, else
`require` over TLS that `verify-ca` or `verify-full` verifies, and asks for every capability but
compression, and the attribute `application` if `applicationName` is
set, naming `database` and `role` where set, and `range` as the
attribute of that name. Every Hello asks for the capability `range`,
whether or not the settings name a range (Turborel's RULES.md D3610,
D3619). On a compute node or follower of a cluster a connection naming
no database is of the node's default range, and each range is a
database named `RANGE_` and its number, so `database` may name one, as
`RANGE_1`. A refusal of 08T03, from a node of
a cluster that does not write the range named, is followed at once to
the node its detail names, `host:port` or `[address]:port`, its
certificate verified for that host, as far as three times in a row,
then the next host; one naming no node, or a fourth, is a refusal like
any other. A refusal of 08T05, from a node of several ranges with no
default range where the connection names no range and no database, is
passed for the next host as any refusal is. A server whose role is not
`target` is left. A refusal of SQLSTATE 08T01, the database held
REFUSED, is given at once, and no next host is tried. A server that
refuses with TBS01, its database's store taken by a newer opener, or
TBR04, a member removed from its group, as the login is made, its role
read or any statement later, is passed for the next from then on, by a
later `connect` of the same settings and by their pool's next
connection. A round of the
hosts that kept none, one refusing with 08T02 as its database is opened
again, or as a replica's database made anew or of a log lost awaits its
group's state, is made again after a wait, each twice the one before and at
least as long as the round took and a millisecond, all within `connectTimeout` from the
first round; with no timeout, none again. A login refused with 53100,
the database waiting for room under its STORAGE.MAX_BYTES, passes to
the next host and is no reason for another round, as it lasts until an
operator acts. `present` holds a
client certificate chain and key in memory, in place of `tls_certificate`
and `tls_key`, for the connections made after. `role` gives the role
a connection's session sees: by its SERVER_READ_ONLY status, else by
INFORMATION_SCHEMA.REPLICAS. `modeConfig` gives the TLS of a mode.

## ERRORS

| SQLSTATE | SQLCODE | When |
|---|---|---|
| 08001 | -919 | A setting that cannot be read, as a `tls_least_version` of neither version, a `tls_key_exchange` of no group, an unknown one or one twice, an `application_name` past 1024 bytes, or a `range` that is no whole number from 1, before any connection; a service file that cannot be read, or has no section of the name; no user named; no server kept of several, each named and why; a server not of the role asked |
| 28000 | -919 | A password over plain TCP; channel binding required that cannot be; no server kept, the last refusing the user |
| 08T01 | -919 | The database held REFUSED, never retried, no next host tried |
| 08T03 | -919 | Sent on three times in a row, or to no node it names, as of one server tried |
| 08T05 | -919 | A node of several ranges with no default range, the connection naming no range and no database, as of one server tried; its message names the ranges |
| 08006 | -919 | A server not reached, or not in time; a TLS handshake that failed; no authority trusted for `verify-ca` or `verify-full`; a certificate named without its key, or a file that cannot be read |

Of one server tried, its own failure is given.

## EXAMPLES

```js
import { Settings } from 'turborel';

const settings = Settings.fromUri('turborel://ann@127.0.0.1:7422/?tls_mode=require&application_name=reports');
const conn = await settings.connect();
console.log(conn.server, conn.authorization, conn.target.kind);
await conn.terminate();
// turborel 0.1.0 ANN tls
```

## SEE ALSO

[Settings](../user/09-settings.md), [Appendix C](../appendix/c-settings.md),
[Connections](21-connections.md)
