/**
 * Live tests of server statements released as the program lets go of
 * them: thousands prepared on one connection, per request, past the
 * server's SERVER.MAX_STATEMENTS of 1024, never refused (RULES.md R-TEST-8).
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

import { connect } from '../../src/api/client.js';
import { createPool } from '../../src/api/pool.js';
import { PORT } from '../server/server.js';
import { live, liveServer } from '../support/live.js';

liveServer();

/** The server's URI, by trust over TCP. */
const URI = `turborel://ann@127.0.0.1:${String(PORT)}/?tls_mode=disable`;
/** Statements prepared on one connection, past the server's most. */
const MANY = 3000;

/** Verifies: [CLIENT Prepared statements] statements prepared per request on one connection, each closed by `await using`, a query with parameters, or a cursor of its own statement left early, are each released, so 3000 of each never meet TB918 (C-PREP-10). */
test('statements released per request', async (t) => {
  if (live(t) === undefined) return;
  await using client = await connect(URI);
  for (let n = 0; n < MANY; n += 1) {
    await using s = await client.prepare('VALUES CAST(? AS INTEGER)');
    assert.deepEqual((await s.execute([BigInt(n)])).rows, [[BigInt(n)]]);
  }
  for (let n = 0; n < MANY; n += 1) {
    assert.equal((await client.query('VALUES CAST(? AS INTEGER)', [BigInt(n)])).rows.length, 1);
  }
  for (let n = 0; n < MANY; n += 1) {
    for await (const row of await client.cursor('VALUES (1), (2)', [], { batch: 1 })) if (row.length === 1) break;
  }
  await client.commit();
});

/** Verifies: [CLIENT Prepared statements] statements and cursors of their own the program drops unclosed are released once collected, before the next statement request, on a client and a pooled client, so 3000 never meet TB918 (C-PREP-10). */
test('statements released once collected', async (t) => {
  if (live(t) === undefined) return;
  setFlagsFromString('--expose-gc');
  const gc = runInNewContext('gc') as () => void;
  const collect = async (): Promise<void> => {
    gc();
    await new Promise((resolve) => setImmediate(resolve));
  };
  await using client = await connect(URI);
  await using pool = createPool(URI, { max: 1 });
  await using pooled = await pool.connect();
  for (const c of [client, pooled]) {
    for (let n = 0; n < MANY; n += 1) {
      const s = await c.prepare('VALUES CAST(? AS INTEGER)');
      await s.execute([BigInt(n)]);
      const cursor = await c.cursor('VALUES (1), (2)', [], { batch: 1 });
      await cursor.next();
      if (n % 200 === 199) await collect();
    }
    await c.rollback();
  }
});
