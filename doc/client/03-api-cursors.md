# Cursors

[Contents](README.md)

## NAME

`Client.cursor`, `PreparedStatement.cursor`, `Cursor`: a query's rows
as an async iterator, read by `for await`, or moved through by a
scrollable cursor.

## SYNOPSIS

```ts
const DEFAULT_CURSOR_BATCH = 100;

interface CursorReadOptions { batch?: number; signal?: AbortSignal; scroll?: boolean }

class Cursor implements AsyncIterable<readonly Value[]> {
  readonly columns: readonly ResultColumn[];
  readonly scrollable: boolean;
  next(): Promise<readonly Value[] | undefined>;
  prior(): Promise<readonly Value[] | undefined>;
  first(): Promise<readonly Value[] | undefined>;
  last(): Promise<readonly Value[] | undefined>;
  absolute(n: bigint): Promise<readonly Value[] | undefined>;
  relative(n: bigint): Promise<readonly Value[] | undefined>;
  [Symbol.asyncIterator](): AsyncGenerator<readonly Value[]>;
  close(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}
```

## DESCRIPTION

A cursor opens with its first batch of rows, `batch` of them, 100
unless told, and fetches the next batch as the rows before it are taken,
so a result of any size is held a batch at a time. `for await` reads its
rows; leaving the loop early, or `close`, or `await using`, closes it.
`next` gives one row at a time, undefined once all are read, the cursor
then closed. A cursor of `Client.cursor` has a statement of its own,
destroyed as it closes; one of a prepared statement leaves the
statement prepared.

A cursor is read within its transaction. Under autocommit, the server
granting `fetch-ends`, the transaction ends as the cursor does: the
fetch of its last row commits it, closing it commits it, a fetch that
fails rolls it back.

A cursor is forward-only unless opened with `scroll`, an extension,
which makes it scrollable where the server granted `scroll` and leaves
it forward-only where it did not; `scrollable` tells which. A scrollable
cursor is read-only and reads one row at a time. `next`, `prior`,
`first` and `last` move it to the next row, the row before, the first
and the last; `absolute(n)` to the `n`th row, from the last if `n` is
negative; `relative(n)` `n` rows on, or back if negative. Each gives the
row moved to, or undefined if there is none there, the cursor left
there and still open, until `close` or the transaction's end. A cursor
of a pool's client scrolls as any client's does, and `Readable.from`
makes any cursor a Node.js stream of its rows.

A cursor ends with its transaction: `commit`, `rollback` or a statement
that ends it closes every cursor opened in it, and its statement opens
a cursor again with no close before (Turborel's RULES.md D3680).
Reading a cursor so closed fails 24000, even where a later cursor of
its statement is open, whose rows it never reads; closing it is done
already, and fails nothing.

## ERRORS

| SQLSTATE | SQLCODE | When |
|---|---|---|
| 24000 | -501 | A prepared statement's cursor opened while another of it is open; a cursor read after its transaction ended |
| TB910 | -910 | `prior`, `first`, `last`, `absolute` or `relative` of a forward-only cursor, nothing sent |
| TB920 | -920 | A fetch cancelled by the cursor's signal |

## EXAMPLES

```js
import { connect } from 'turborel';

await using conn = await connect('turborel://ann@127.0.0.1:7422/?tls_mode=disable');
await conn.query('CREATE TABLE NUMBERS (N INTEGER)');
await conn.query('INSERT INTO NUMBERS VALUES (1), (2), (3), (4), (5)');
let sum = 0n;
for await (const [n] of await conn.cursor('SELECT N FROM NUMBERS WHERE N > ? ORDER BY N', [1n], { batch: 2 })) {
  sum += n;
  if (n === 4n) break;
}
console.log(sum);
await conn.commit();
// 9n
```

```js
import { connect } from 'turborel';

await using conn = await connect('turborel://ann@127.0.0.1:7422/?tls_mode=disable');
await conn.query('CREATE TABLE LETTERS (L CHARACTER(1))');
await conn.query("INSERT INTO LETTERS VALUES ('a'), ('b'), ('c'), ('d'), ('e')");
const letters = await conn.prepare('SELECT L FROM LETTERS ORDER BY L');
await using cursor = await letters.cursor([], { scroll: true });
console.log(cursor.scrollable, await cursor.last(), await cursor.absolute(2n), await cursor.relative(-1n));
console.log(await cursor.next(), await cursor.prior(), await cursor.prior(), await cursor.absolute(-1n));
// true [ 'e' ] [ 'b' ] [ 'a' ]
// [ 'b' ] [ 'a' ] undefined [ 'e' ]
```

## SEE ALSO

[Connections](01-api-connection.md), [Prepared Statements](02-api-statements.md)
