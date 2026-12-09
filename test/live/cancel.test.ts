/**
 * Live test of cancelling under load: callers whose statements are
 * cancelled at random, a few milliseconds in, beside callers with no
 * signal, on a pool of two connections. A Cancel names the session, not
 * the statement, so one that arrives late must never fail another
 * caller's statement (RULES.md R-TEST-8).
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { connect } from '../../src/api/client.js';
import { createPool } from '../../src/api/pool.js';
import { TurborelError } from '../../src/error.js';
import { PORT } from '../server/server.js';
import { live, liveServer } from '../support/live.js';

liveServer();

/** The server's URI, by trust over TCP. */
const URI = `turborel://ann@127.0.0.1:${String(PORT)}/?tls_mode=disable`;
/** How long the callers run. */
const RUN_MS = 8000;
/** How a caller runs its statement. */
type Run = (options: { signal?: AbortSignal }) => Promise<unknown>;
/** A statement that reads for a while: each row of a table against each. */
const WORK = 'SELECT COUNT(*) FROM LOAD A, LOAD B';

/** Verifies: [PROTOCOL Cancel 'Z'] on a pool of two, callers cancelled within 3 ms at random beside callers with no signal: no statement of a caller with no signal ever fails -920, a late Cancel never meeting it (C-RUN-11). */
test('a late Cancel never fails another caller', async (t) => {
  if (live(t) === undefined) return;
  {
    await using setup = await connect(URI);
    await setup.query('CREATE TABLE LOAD (ID INTEGER)');
    for (let n = 0; n < 150; n += 1) await setup.query('INSERT INTO LOAD VALUES (?)', [BigInt(n)]);
    await setup.commit();
  }
  await using pool = createPool(URI, { max: 2 });
  const counts = { innocent: 0, innocentCancelled: 0, timed: 0, cancelled: 0 };
  const caller = async (timed: boolean, run: Run, until: number): Promise<void> => {
    while (performance.now() < until) {
      try {
        await run(timed ? { signal: AbortSignal.timeout(Math.floor(Math.random() * 4)) } : {});
      } catch (e) {
        if (!(e instanceof TurborelError && e.sqlstate === 'TB920')) throw e;
        if (timed) counts.cancelled += 1;
        else counts.innocentCancelled += 1;
      }
      if (timed) counts.timed += 1;
      else counts.innocent += 1;
    }
  };
  // On a pool, and on one client its callers share, turn by turn.
  await using shared = await connect(URI);
  const pooled: Run = (options) => pool.query(WORK, [], options);
  const one: Run = (options) => shared.query(WORK, [], options);
  let until = performance.now() + RUN_MS / 2;
  await Promise.all([true, true, false, false].map(async (timed) => caller(timed, pooled, until)));
  until = performance.now() + RUN_MS / 2;
  await Promise.all([true, false].map(async (timed) => caller(timed, one, until)));
  assert.ok(counts.innocent > 100 && counts.timed > 100, JSON.stringify(counts));
  assert.equal(counts.innocentCancelled, 0, JSON.stringify(counts));
  t.diagnostic(JSON.stringify(counts));
  {
    await using teardown = await connect(URI);
    await teardown.query('DROP TABLE LOAD RESTRICT');
    await teardown.commit();
  }
});
