// Content-addressed hashing — browser-pure SHA-256 hex digest (zero node:* imports)

import { sha256HexBytes } from './sha256.js';

/** Compute SHA-256 hex digest of a Uint8Array. */
export function hashBytes(data: Uint8Array): string {
  return sha256HexBytes(data);
}

/** Validate that a string looks like a SHA-256 hex digest. */
export function isValidHash(hash: string): boolean {
  return /^[a-f0-9]{64}$/.test(hash);
}
