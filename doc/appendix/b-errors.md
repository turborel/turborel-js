# Appendix B: Errors

[Contents](README.md)

Every failure reaches a program as a `TurborelError`, of an SQLCODE and
an SQLSTATE: the server's, as it sends them, or the driver's own, which
are turborel's codes for the same failure, as turborel-client gives
them. An SQLSTATE's first two characters are its class. Turborel's own
Appendix A, SQLSTATE and SQLCODE, lists every one the server sends.

## The classes a program sees

| Class | Means | How it comes |
|---|---|---|
| 00 | Successful completion | A completion's `sqlstate`, no failure |
| 01 | Warning | A completion's `sqlstate` and `warning`, and its `conditions`, or a notice |
| 02 | No data | A completion's `sqlstate`, 02000, of a statement that found no row |
| 07 | Dynamic SQL error | A failure of `execute` or `openCursor`, as 07001 for values not one for each parameter |
| 08 | Connection exception | A failure that loses the connection, but 08003 and a request not granted |
| 0A | Feature not supported | A failure, the server's or the driver's for a value past turborel's limits |
| 0F | Locator exception | A large object's locator no longer valid, as 0F001 |
| 22 | Data exception | A failure of a value, the server's, or the driver's for a value the protocol cannot carry |
| 23 | Integrity constraint violation | A statement's failure, its diagnostics naming the constraint |
| 24 | Invalid cursor state | A cursor opened again, or fetched or closed when not open |
| 25 | Invalid transaction state | A statement refused in the transaction's state, as 25006 of a change in a read-only one, or 25007 of a transaction over ranges whose branch on another range would change both definitions and rows; the connection kept, the transaction active as the failure's `active` says |
| 26 | Invalid SQL statement name | A prepared statement deallocated, or never prepared |
| 28 | Invalid authorization specification | Credentials refused, of SQLCODE -919, which lose the connection: as it is made, as its user changes, or of a user dropped while its session is open (turborel#121). A statement's class 28 has another SQLCODE and keeps the connection, as 28T02 and the 28000 of SET SESSION AUTHORIZATION (Turborel's RULES.md D3720) |
| 40 | Transaction rollback | The transaction rolled back, as 40001 of a serialization failure or 40002 of a commit that failed: it is no longer active, the connection is kept, and the driver never runs it again on its own. A `TurborelError` like any other, its class telling it, the driver having one error type |
| 42 | Syntax error or access rule violation | A statement the server cannot read, names what is not there, or may not run, run directly or prepared alike, as 42000 |
| TB | turborel's own | As TB910, an argument the driver does not take, TB916, a value received it cannot take, and TB920, a statement cancelled. The server's TB910, TB911, TB912, TB914, TB915, TB916 and TB918 are given whole, the connection kept and the statement never run again, TB911's transaction going on; TBS01 and TBR04 lose the connection |

## The failures the driver raises

| SQLSTATE | SQLCODE | When |
|---|---|---|
| 08006 | -919 | No connection made, in time; a wait that ran out; a frame that cannot be read; a reply out of turn; a request of a capability not granted, refused before it is sent |
| 08001 | -919 | Settings that cannot be read, or name no user; a service file that cannot be read, or has no section of the name; no server kept of several, or one not of the role asked |
| 08006 | -919 | Attributes past their bounds, refused before they are sent, the connection kept: the code the server would fail the connection with |
| 28000 | -919 | A password or SCRAM over plain TCP, refused before connecting; a SCRAM exchange whose server did not prove itself; channel binding required that cannot be |
| 2200N | -301 | An XML value's text, read for its nodes, that is not well-formed XML content |
| 22000 | -301 | A large object sent whole freed or held; an import's source that cannot be read, or a record of too many or too few fields |
| 22001 | -301 | A string an import assigns to a character column that is too long for it |
| 22003 | -301 | A number past what the protocol carries |
| 22021 | -301 | A string holding a lone surrogate |
| 0A000 | -900 | A value past turborel's limits, as a JSON value nested past 128 levels, sent or received |
| TB916 | -916 | A value a reply holds that the driver cannot take, its frame read whole: a truth value or a length's units byte not 0 or 1, a damaged JSON value, a malformed condition of Complete's tag 17 |
| TB910 | -910 | An argument of a type or range the driver does not take; another request while a copy is under way |

## The failures that end the connection

A connection takes nothing more after a failure of class 08 other than
08003, which names another connection, that the server sends or that
the driver meets reading or writing the connection, and after
credentials refused (SQLCODE -919, class 28) as the connection is made
or its user changed; `isLost` then says so, and every request fails
with the failure that lost it. A request of a capability not granted is
refused with 08006 before it is sent, and the connection goes on. A
reply that holds a value the driver cannot take, TB916 or 0A000, fails
its request alone: the rest of the request's replies are read past to
its last, and the connection goes on. A statement's failure, of severity ERROR, leaves the session
going on, its `active` saying whether its transaction is still active.

## The server's own SQLSTATEs of the protocol

| SQLSTATE | SQLCODE | Means |
|---|---|---|
| 01T01 | none: a notice | Reset or ChangeUser rolled back the transaction that was active: a notice, of severity NOTICE |
| 08004 | -919 | A login, or a change of user, refused while the database was opened again: connect again; no credential was refused, and connecting by settings tries the next server |
| 08006 | -919 | A session of an earlier service of the server, as one begun before the database was opened again: the connection is lost; connect again |
| 01T03 | none: a notice | The user's default role was passed over as the session began, a notice of severity WARNING before Ready |
| 08007 | -922 | A commit in doubt: its outcome is unknown. The driver never sends the COMMIT or its transaction again, nor tries another server or a pooled connection for it; it gives the failure whole, and the program decides |
| 08T01 | -919 | The connection refused while the database is held REFUSED: not to be retried, here or at another host |
| 08T02 | -919 | A login refused while the database is opened again in place, as a replica's node starting, deposed or taking over, or while a replica's database made anew, or whose log was lost, awaits its group's state: it passes once the database is open or the state is installed, and connecting by settings tries again within the connect timeout |
| 08T03 | -919 | A connection sent on, as the node of a cluster that took it does not write the range it names: the detail is the host and port of the node that does, which connecting by settings tries next, as far as three times in a row (Turborel's RULES.md D3610) *(extension)* |
| 08T05 | -919 | Refused, as the node of a cluster that took the connection serves several ranges and has no default range, CLUSTER.DEFAULT_RANGE, and the connection names no range and no database; the message names the ranges the node serves. Connecting by settings tries the next host, as for any refusal; a connection names a range, or a database such as `RANGE_1` (Turborel's RULES.md D3619) *(extension)* |
| 0P000 | -104 | A role named at login, at ChangeUser or by Reset that is not granted; the connection closes |
| TB920 | -920 | The statement was cancelled |
| TBD01 | -910 | A debugger's request its target's state does not allow, as a resume of a target not paused; the session goes on *(extension)* |
| 28T02 | -104 | A statement on a compute node whose certificate binds it, or the node asked, to other ranges: the session and its connection go on, as of any class 28 but SQLCODE -919 (Turborel's RULES.md D3720); given whole, never retried |
| 53100 | none listed | Insufficient resources. At login, the database waiting for room under its STORAGE.MAX_BYTES: connecting by settings passes to the next server, and makes no further round for it. Of a statement, an ordinary failure, the connection kept |
| TBS01 | -917 | A database whose store's directory a newer opener took, which serves nothing, reads included, until it is stopped: the driver drops the connection, never retries on it, and connecting by settings tries the next server |
| TBR04 | -917 | A member removed from its replica group, which serves nothing, reads included, until its server is stopped: the driver drops the connection, never retries on it, and connecting by settings tries the next server |
| TBR01 | -920 | A replica had not applied the position of REPLICATION.READ_AFTER in time; the statement fails, the connection goes on |

## As turborel-client gives them

Where turborel-client fails the same case, the driver gives its codes:
a request of a capability not granted fails with SQLCODE -919 and
SQLSTATE 08006, the connection kept, as `needs()` gives it; a large
object misused with -301 and 22000, as `lobs.rs` gives it. TB910 is the
driver's alone, for misuse turborel-client has no case for, as a
request sent while a copy is under way, which its type system refuses
before the program runs. An import's failure is an `ImportError`, of
its SQL condition's codes, or of -301 and 22000 for its input's, as a
source's failure is a `SourceError` of -301 and 22000.
