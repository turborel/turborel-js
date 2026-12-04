/**
 * Tests of what a connection's TLS offers (`[CLIENT Connecting]`).
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DEFAULT_KEY_EXCHANGE, keyExchange, offered } from '../../src/tls/offer.js';
import { modeConfig } from '../../src/tls/modes.js';
import { isFailure } from '../support/failures.js';

/** Verifies: [CLIENT Connecting] TLS 1.3 alone by default, 1.2 too where told; the groups in their order by OpenSSL's names, those Node.js's TLS has; a certificate and key held in memory presented as they are. */
test('TLS 1.3 alone, and the groups in order', () => {
  assert.deepEqual(DEFAULT_KEY_EXCHANGE, ['X25519MLKEM768', 'X25519', 'SECP256R1', 'SECP384R1']);
  const plain = offered();
  assert.equal(plain.minVersion, 'TLSv1.3');
  assert.equal(plain.ecdhCurve?.endsWith('X25519:P-256:P-384'), true);
  assert.deepEqual(offered('1.2', ['SECP384R1', 'X25519']), { minVersion: 'TLSv1.2', ecdhCurve: 'P-384:X25519' });
  assert.deepEqual(offered('1.3', []), { minVersion: 'TLSv1.3' });
  assert.deepEqual(keyExchange(' x25519 , secp256r1mlkem768'), ['X25519', 'SECP256R1MLKEM768']);
  assert.throws(() => keyExchange('X448'), isFailure(-919, '08001'));
  const held = modeConfig('require', {
    systemRoots: false,
    identity: { chain: 'CHAIN', key: 'KEY' },
    leastVersion: '1.2',
  });
  assert.deepEqual([held?.options.cert, held?.options.key, held?.options.minVersion], ['CHAIN', 'KEY', 'TLSv1.2']);
});
