# Settings

[Contents](README.md)

A program may connect as settings say rather than naming a target and
a mechanism itself: where the servers are, as whom to connect, how, and
what a server must be. This chapter tells where settings come from, how
several servers are tried, and how TLS protects a connection.

## Connecting by settings

`Settings.fromUri(uri)` reads a connection URI, and `connect()`
connects as it says, giving a connection like `connectTo`'s. A password
the settings give is proved by SCRAM-SHA-256; with none, the user is
proved by the client's certificate if one is named, else trusted as a
local client. A password is refused over plain TCP before anything is
sent (SQLSTATE 28000).

```js
import { Settings } from 'turborel';

const settings = Settings.fromUri('turborel://ann@127.0.0.1:7422/?tls_mode=require&application_name=reports');
const conn = await settings.connect();
console.log(conn.server, conn.authorization, conn.target.kind);
await conn.terminate();
// turborel 0.1.0 ANN tls
```

## Where settings come from

Each setting has a name, the same in the program's options, a URI's
query and a service file; [Appendix C](../appendix/c-settings.md) lists
them, with their defaults. Settings come in layers, each setting taken
from the first that has it:

1. the program's own: `Options` it fills by `set(name, value)`, or a
   connection URI;
2. the section of the service file the program or the environment
   names;
3. the environment's variables, TURBOREL_HOST and the like, a variable
   set but empty giving nothing;
4. the defaults.

`Settings.resolve(options)` lays them, reading `process.env`;
`Settings.resolveIn(options, variable)` reads the environment through a
function the program gives. A setting that cannot be read, a service
file that cannot be read or has no section of the name, and settings
that name no user are refused with SQLSTATE 08001.

### The connection URI

```text
turborel://[user[:password]@][host[:port][,host[:port]]...][/[database]][?setting=value[&setting=value]...]
```

Its parts are percent-encoded, so `p%40ss` is the password `p@ss` and
`%2Frun%2Fturborel.sock` a Unix socket; an IPv6 address is written in
brackets. The path names the database, as `database` does; an empty
one, or `/` alone, names none, the server's default. A URI of another
scheme, of a path of more than one segment, of a setting not named or
of a pair without `=` is refused (SQLSTATE 08001).

### The service file

A service file names sets of settings: sections, each `[name]` on a line
of its own, then lines `setting = value`. A line beginning with `#` is a
comment, and blank lines are skipped. A section cannot set `service` or
`service_file`. A malformed line is refused, its file and line named.

### The password file

A password the settings do not give is looked up in the password file,
by the server and the user each connection is made to. Each line is
`host:port:user:password`; a field `*` matches anything; `\` takes the
character after it as it is, so `\:` is a colon in a field and `\*` a
star; a line beginning with `#` is a comment. The first line that
matches is taken. A Unix socket is matched by its path, and the default
port. The file is read only if it is a regular file, or a link to one;
its owner answers for keeping it private.

```js
import { writeFileSync } from 'node:fs';
import { Options, Settings, role } from 'turborel';

writeFileSync('pass', '127.0.0.1:7422:bob:bob-secret\n');
writeFileSync('services.conf', '[reports]\nhost = 127.0.0.1:1,127.0.0.1:7422\nuser = bob\ntls_mode = require\npassfile = pass\ntarget = read-write\n');
const options = new Options().set('service', 'reports').set('service_file', 'services.conf');
const settings = Settings.resolve(options);
const conn = await settings.connect();
console.log(conn.authorization, await role(conn), conn.target.kind);
await conn.terminate();
try {
  await Settings.fromUri('turborel://ann@127.0.0.1:1,127.0.0.1:2/?tls_mode=disable').connect();
} catch (e) {
  console.log(e.sqlstate, e.message);
}
// BOB read-write tls
// 08001 no server was kept: 127.0.0.1 (127.0.0.1:1): cannot connect: connect ECONNREFUSED 127.0.0.1:1; 127.0.0.1 (127.0.0.1:2): cannot connect: connect ECONNREFUSED 127.0.0.1:2
```

## Several servers

`host` may name several servers. They are tried in the order given, or,
with `load_balance=random`, in an order drawn at random for each
connection. A name is tried at each address it resolves to, each step
within the connect timeout. A server that cannot be reached, refuses the
user, or is not of the role asked is passed for the next. With none
kept, the failure names each address and why (SQLSTATE 08001; 28000 if
the last refused the user). A refusal of 08T01, the database held REFUSED, is given at
once, no server after it tried. A server refusing with TBS01, its
database's store taken by a newer opener, or TBR04, a member removed
from its group, is passed for the next, then and by every later
connection of those settings. A round that kept none, one server
refusing with 08T02 as its database is opened again, as a replica's
node taking over, or as a replica's database made anew, or whose log
was lost, awaits its group's state, is made again after a wait, twice the one before and
at least as long as the round took, while the connect timeout from the
first round allows; with `connect_timeout=0`, it is not. A login
refused with 53100, the database waiting for room under its
STORAGE.MAX_BYTES, passes to the next server and makes no round again,
as only an operator ends that wait.

`range=n` names the range of a cluster a connection is for. A node that
does not write it refuses with 08T03 and the address of the node that
does, which is tried at once, as far as three times in a row, before
the next host (Turborel's RULES.md D3610). A server that is no node of
a cluster refuses it with 08004. TURBOREL_RANGE sets it too. On a
compute node or follower a connection naming no database is of the
node's default range, and each range is a database named `RANGE_` and
its number, so `turborel://app@follower1:7422/RANGE_1` names range 1.
A node of several ranges with no default range refuses a connection
naming neither with 08T05, its message naming the ranges it serves,
and the next host is tried (Turborel's RULES.md D3619).

`target=read-write` keeps a server that takes changes: a server alone,
or its group's primary. `target=read-only` keeps a replica that follows
its group. A server tells each session whether it takes changes, as its
SERVER_READ_ONLY status; of one that does not, the role is read from
INFORMATION_SCHEMA.REPLICAS. `role(conn)` gives the role a connection's
session sees.

## TLS by mode

`tls_mode` says how a connection over TCP uses TLS, `verify-full` unless
named; a Unix socket or a named pipe uses none. A connection the default
refuses says why and what to do: name the authority that signed the
server's certificate by `tls_roots`, or TURBOREL_TLS_ROOTS, or choose a
weaker mode knowingly, as `require`, which encrypts without verifying,
or `disable`, which is plain TCP.

| Mode | TLS | The server's certificate |
|---|---|---|
| `disable` | Never | |
| `prefer` | If the server takes it, else plain TCP | Not checked |
| `require` | Always | Not checked |
| `verify-ca` | Always | Signed by an authority trusted |
| `verify-full` | Always | Signed by an authority trusted, and of the server's name |

`verify-ca` and `verify-full` need the authorities trusted:
`tls_roots`, or `tls_system_roots`. The name checked is `server_name`,
else the host's. Under `prefer`, a server reached whose TLS handshake
fails is connected to again over plain TCP; one that cannot be reached
is not tried twice. `tls_certificate` and `tls_key` present the client's
certificate; `settings.present(chain, key)` presents one held in memory
instead, for the connections made after. A connection takes TLS 1.3
alone unless `tls_least_version` is 1.2, and offers the groups of
`tls_key_exchange` in order, ML-KEM among them where Node.js's TLS has
it, as on OpenSSL 3.5 and later; elsewhere those are left out.

`channel_binding` says whether SCRAM binds its exchange to the TLS
connection carrying it: `prefer` where the connection has a binding,
`disable` never, and `require` refuses, before any connection, settings
whose mechanism binds nothing, or a connection not over TLS (SQLSTATE
28000). None named, it is `require` for SCRAM over TLS that `verify-ca`
or `verify-full` verifies, and `prefer` otherwise.

One SCRAM key cache, `keyCache`, serves every connection the same
settings make, so a reconnection skips the slow derivation of its keys.
