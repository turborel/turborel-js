/**
 * What a connection's TLS offers: TLS 1.3 alone unless TLS 1.2 is allowed,
 * and its key exchange groups in order, the hybrid of X25519 and
 * ML-KEM-768 first, as turborel-client's `tls/offer.rs` offers them. A
 * group Node.js's TLS does not have, as ML-KEM before OpenSSL 3.5, is left
 * out of what is offered.
 *
 * @packageDocumentation
 */

import { createSecureContext } from 'node:tls';

import { invalid } from '../settings/options.js';

/** The least TLS version a connection takes. */
export type LeastVersion = '1.2' | '1.3';

/** The key exchange groups a connection may offer, as the setting names them, each with OpenSSL's name. */
const GROUPS: Readonly<Record<string, string>> = {
  X25519MLKEM768: 'X25519MLKEM768',
  SECP256R1MLKEM768: 'SecP256r1MLKEM768',
  MLKEM768: 'MLKEM768',
  MLKEM1024: 'MLKEM1024',
  X25519: 'X25519',
  SECP256R1: 'P-256',
  SECP384R1: 'P-384',
};

/** The groups offered unless told: `X25519MLKEM768,X25519,SECP256R1,SECP384R1`. */
export const DEFAULT_KEY_EXCHANGE: readonly string[] = ['X25519MLKEM768', 'X25519', 'SECP256R1', 'SECP384R1'];

/** Whether Node.js's TLS has each group, as found. */
const HAS = new Map<string, boolean>();

/**
 * Whether Node.js's TLS has the group of OpenSSL's name `name`.
 *
 * @param name - its name
 * @returns true if a context of it can be made
 */
function has(name: string): boolean {
  let found = HAS.get(name);
  if (found === undefined) {
    try {
      createSecureContext({ ecdhCurve: name });
      found = true;
    } catch {
      found = false;
    }
    HAS.set(name, found);
  }
  return found;
}

/**
 * The groups of a setting's list: names by commas, in any case, in order.
 *
 * @param text - the list
 * @returns the groups, by the setting's names
 * @throws {@link TurborelError} 08001 for a list of no group, an unknown one, or one twice
 */
export function keyExchange(text: string): string[] {
  const named = text.split(',').map((g) => g.trim().toUpperCase());
  for (const [i, g] of named.entries()) {
    if (!(g in GROUPS))
      throw invalid(
        `tls_key_exchange names ${g === '' ? 'no group' : g}, not one of ${Object.keys(GROUPS).join(', ')}`,
      );
    if (named.indexOf(g) !== i) throw invalid(`tls_key_exchange names ${g} twice`);
  }
  return named;
}

/**
 * Node.js's TLS options of an offer: its least version, and its groups Node.js's TLS has, in order.
 *
 * @param least - the least version taken
 * @param groups - the groups, by the setting's names
 * @returns the options
 */
export function offered(
  least: LeastVersion = '1.3',
  groups: readonly string[] = DEFAULT_KEY_EXCHANGE,
): { minVersion: 'TLSv1.2' | 'TLSv1.3'; ecdhCurve?: string } {
  const minVersion = least === '1.2' ? 'TLSv1.2' : 'TLSv1.3';
  const names = groups.map((g) => GROUPS[g] ?? g).filter(has);
  return names.length === 0 ? { minVersion } : { minVersion, ecdhCurve: names.join(':') };
}
