/**
 * TLS by mode (`[CLIENT TLS by mode]`), as turborel-client's
 * `tls/modes.rs` makes it: `prefer` and `require` encrypt, and the
 * handshake proves the server holds the key of the certificate it
 * presents, but who signed it is not checked, so they keep out an
 * eavesdropper and not a server in the middle; `verify-ca` checks the
 * certificate against the authorities trusted, not its name;
 * `verify-full` checks both. Each presents the client's certificate if
 * one is named.
 *
 * @packageDocumentation
 */

import type { ConnectionOptions } from 'node:tls';

import { type TlsConfig, readText, roots } from './config.js';
import { type LeastVersion, offered } from './offer.js';
import { connectionFailure } from '../error.js';

/** How a connection over TCP uses TLS. */
export type TlsMode = 'disable' | 'prefer' | 'require' | 'verify-ca' | 'verify-full';

/** The files a connection's TLS is made of. */
export interface TlsFiles {
  /** A PEM file of the authorities trusted. */
  readonly roots?: string;
  /** Whether the platform's authorities are trusted too. */
  readonly systemRoots: boolean;
  /** A PEM file of the client's certificate chain, to present. */
  readonly certificate?: string;
  /** A PEM file of its private key. */
  readonly key?: string;
  /** The name the server's certificate is checked against, if not the host's. */
  readonly serverName?: string;
  /** The least TLS version taken, TLS 1.3 unless told. */
  readonly leastVersion?: LeastVersion;
  /** The key exchange groups offered, in order, by the setting's names. */
  readonly keyExchange?: readonly string[];
  /** A client certificate chain and its key held in memory, PEM, presented in place of `certificate` and `key`. */
  readonly identity?: { readonly chain: string; readonly key: string };
}

/**
 * The certificate and key `files` name, read: none if they name no certificate.
 *
 * @param files - the files
 * @returns Node.js's options of them
 * @throws {@link TurborelError} 08006 for a certificate named without its key, or a file that cannot be read
 */
function identity(files: TlsFiles): ConnectionOptions {
  const offer = offered(files.leastVersion, files.keyExchange);
  if (files.identity !== undefined) return { ...offer, cert: files.identity.chain, key: files.identity.key };
  if (files.certificate === undefined) return offer;
  if (files.key === undefined)
    throw connectionFailure('a client certificate is presented with its key, and none is named');
  return { ...offer, cert: readText(files.certificate), key: readText(files.key) };
}

/**
 * The client's TLS of `mode`, trusting and presenting what `files` name.
 *
 * @param mode - the mode
 * @param files - the files
 * @returns the configuration, or undefined of `disable`
 * @throws {@link TurborelError} 08006 if a file cannot be read, or `verify-ca` or `verify-full` trusts no authority
 */
export function modeConfig(mode: TlsMode, files: TlsFiles): TlsConfig | undefined {
  if ((mode === 'verify-ca' || mode === 'verify-full') && files.roots === undefined && !files.systemRoots) {
    throw connectionFailure(
      `no certificate authority is trusted, and tls_mode ${mode} verifies the server's certificate: name the PEM file of the authority that signed it by tls_roots, or trust the platform's by tls_system_roots, or choose a weaker tls_mode knowingly, as require, which encrypts without verifying, or disable, which is plain TCP`,
    );
  }
  const name = files.serverName === undefined ? {} : { serverName: files.serverName };
  switch (mode) {
    case 'disable':
      return undefined;
    case 'prefer':
    case 'require':
      return { options: { rejectUnauthorized: false, ...identity(files) }, ...name };
    case 'verify-ca': {
      const ca = roots(files.roots, files.systemRoots);
      return { options: { ca, checkServerIdentity: () => undefined, ...identity(files) }, ...name };
    }
    case 'verify-full':
      return { options: { ca: roots(files.roots, files.systemRoots), ...identity(files) }, ...name };
  }
}
