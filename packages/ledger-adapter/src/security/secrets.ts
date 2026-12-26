// secrets.ts — the secrets sidecar (security-impl domain).
//
// Ports the "seeds out of run.json" lesson from escape-the-valley: seeds
// started out embedded in `RunState`/`run.json` and were moved to a dedicated,
// gitignored sidecar after a CRITICAL finding on that exposure. This module
// is the DECOMPOSE_BY_SECRETS boundary for ledger-adapter — `LedgerAdapterState`
// (contracts.ts) holds addresses + settlement bookkeeping and is expected to
// live in the save/run file; `SecretsSidecar` holds `address -> seed` and is
// expected to live ONLY at `sidecarPath()`, which is a gitignored convention
// path, never the save file.
//
// `assertNoSeedsInState` is the runtime gate that PROVES the boundary holds:
// it serializes a `LedgerAdapterState` and throws if anything shaped like an
// XRPL seed shows up anywhere in it, however deeply nested.

import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import type { IssuerMode, LedgerAdapterState, SecretsSidecar } from '../contracts.js';

// ── Sidecar CRUD (pure — no file IO) ────────────────────────────────────────

const FORBIDDEN_SIDECAR_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

function assertSafeSidecarKey(key: string): void {
  if (FORBIDDEN_SIDECAR_KEYS.has(key)) {
    throw new Error(`refusing forbidden secrets sidecar key: ${JSON.stringify(key)}`);
  }
}

/** A fresh, empty secrets sidecar. */
export function createSidecar(): SecretsSidecar {
  return { seeds: {} };
}

/** Store (or overwrite) the seed for `address`. */
export function putSeed(sidecar: SecretsSidecar, address: string, seed: string): void {
  assertSafeSidecarKey(address);
  sidecar.seeds[address] = seed;
}

/** Look up the seed for `address`; `undefined` if the sidecar has none. */
export function getSeed(sidecar: SecretsSidecar, address: string): string | undefined {
  if (FORBIDDEN_SIDECAR_KEYS.has(address)) return undefined;
  return Object.prototype.hasOwnProperty.call(sidecar.seeds, address)
    ? sidecar.seeds[address]
    : undefined;
}

// ── Serialization (pure) ─────────────────────────────────────────────────────

/** Serialize a sidecar to pretty-printed JSON (the on-disk format). */
export function serializeSidecar(sidecar: SecretsSidecar): string {
  return JSON.stringify(sidecar, null, 2);
}

/** Describe why a parsed value is not a valid SecretsSidecar without echoing raw JSON or secret values. */
function describeSidecarShapeError(value: unknown): string {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return `expected object with string-valued seeds record, got ${Array.isArray(value) ? 'array' : typeof value}`;
  }
  if (!Object.prototype.hasOwnProperty.call(value, 'seeds')) {
    return 'expected object with own "seeds" property';
  }
  const seeds = (value as { seeds: unknown }).seeds;
  if (typeof seeds !== 'object' || seeds === null || Array.isArray(seeds)) {
    return `expected "seeds" to be a plain object, got ${Array.isArray(seeds) ? 'array' : seeds === null ? 'null' : typeof seeds}`;
  }
  for (const key of Object.getOwnPropertyNames(seeds)) {
    if (FORBIDDEN_SIDECAR_KEYS.has(key)) {
      return `forbidden key "${key}" inside "seeds"`;
    }
    const entry = (seeds as Record<string, unknown>)[key];
    if (typeof entry !== 'string') {
      return `expected string value for seeds entry "${redactSeedsInText(key)}", got ${Array.isArray(entry) ? 'array' : entry === null ? 'null' : typeof entry}`;
    }
  }
  return 'expected { seeds: Record<string, string> }';
}

/** Parse a sidecar from JSON text. Throws on malformed shape without leaking raw JSON. */
export function deserializeSidecar(json: string): SecretsSidecar {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new Error('invalid secrets sidecar JSON: failed to parse JSON (content redacted)');
  }
  if (!isSecretsSidecarShape(parsed)) {
    throw new Error(`invalid secrets sidecar JSON: ${describeSidecarShapeError(parsed)}`);
  }
  return parsed;
}

function isSecretsSidecarShape(value: unknown): value is SecretsSidecar {
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    !Object.prototype.hasOwnProperty.call(value, 'seeds')
  ) {
    return false;
  }
  const seeds = (value as { seeds: unknown }).seeds;
  if (typeof seeds !== 'object' || seeds === null || Array.isArray(seeds)) {
    return false;
  }
  const keys = Object.getOwnPropertyNames(seeds);
  for (const key of keys) {
    if (FORBIDDEN_SIDECAR_KEYS.has(key)) return false;
    if (typeof (seeds as Record<string, unknown>)[key] !== 'string') return false;
  }
  return true;
}

// ── Path convention (pure — returns a string, does not touch disk) ──────────

/**
 * The gitignored sidecar path convention: `<gameDir>/.secrets/ledger-secrets.json`.
 * Callers are responsible for gitignoring `.secrets/` in the consuming game
 * project (mirrors escape-the-valley's gitignored secrets file).
 */
export function sidecarPath(gameDir: string): string {
  return join(gameDir, '.secrets', 'ledger-secrets.json');
}

// ── The DECOMPOSE_BY_SECRETS runtime gate ────────────────────────────────────

/**
 * Matches an XRPL "family seed" (classic, base58, `s` + ~28 more chars) or an
 * Ed25519 seed (`sEd` + ~20 more chars). Both alphabets are the same base58
 * charset (`1-9A-HJ-NP-Za-km-z` — no `0`, `O`, `I`, `l`), so the `sEd...`
 * alternative is listed explicitly (per spec) even though the generic family
 * seed branch alone would also catch most real Ed25519 seeds; keeping both
 * makes the intent self-documenting and adds a safety net against a shorter
 * seed encoding. `\b`...`\b` anchors so the match can't start or end mid-word
 * (e.g. inside "issuerAddress"), which keeps ordinary addresses/JSON keys from
 * producing false positives.
 */
const XRPL_SEED_RE = /\bs(?:Ed[1-9A-HJ-NP-Za-km-z]{20,}|[1-9A-HJ-NP-Za-km-z]{25,})\b/;

const XRPL_SEED_RE_GLOBAL = /\bs(?:Ed[1-9A-HJ-NP-Za-km-z]{20,}|[1-9A-HJ-NP-Za-km-z]{25,})\b/g;

/** Show only the edges of a matched secret in error output — never echo it whole. */
function redact(secret: string): string {
  if (secret.length <= 8) return '*'.repeat(secret.length);
  return `${secret.slice(0, 4)}...${secret.slice(-4)}`;
}

/** Scrub any XRPL seed-shaped substrings from arbitrary error/log text. */
export function redactSeedsInText(text: string): string {
  return text.replace(XRPL_SEED_RE_GLOBAL, (m) => redact(m));
}

/**
 * Throws if `state` contains anything shaped like an XRPL seed, anywhere in
 * its (deeply nested) structure. This is the runtime proof that the
 * DECOMPOSE_BY_SECRETS boundary holds: `LedgerAdapterState` is the
 * serializable, save-file-bound shape (contracts.ts says so in a comment);
 * this function makes that a checked invariant instead of just a comment.
 *
 * Implementation: serialize to JSON and scan the whole text. A field-by-field
 * walk would need to special-case every current (and future) string field;
 * scanning the serialized form catches a seed smuggled into ANY field —
 * including ones added later — for free.
 */
export function assertNoSeedsInState(state: LedgerAdapterState): void {
  const json = JSON.stringify(state);
  const match = XRPL_SEED_RE.exec(json);
  if (match) {
    throw new Error(
      `DECOMPOSE_BY_SECRETS violation: LedgerAdapterState contains what looks like an XRPL seed ` +
        `(${redact(match[0])}). Seeds must live ONLY in the secrets sidecar (see sidecarPath()) — ` +
        `never in LedgerAdapterState, which is serialized to the save/run file.`,
    );
  }
}

// ── Optional file IO (thin wrappers over the pure functions above) ──────────

/** Maximum accepted secrets sidecar file size (1 MiB) before reading into memory. */
export const MAX_SIDECAR_BYTES = 1024 * 1024;

/** Read + parse a sidecar from `path`. Throws if missing, unsafe, oversized, or malformed. */
export function loadSidecar(path: string): SecretsSidecar {
  const st = lstatSync(path);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error('refusing to read secrets sidecar through symbolic link or non-regular file');
  }
  if (st.size > MAX_SIDECAR_BYTES) {
    throw new Error(
      `refusing to read secrets sidecar exceeding size cap (${st.size} bytes > ${MAX_SIDECAR_BYTES})`,
    );
  }
  return deserializeSidecar(readFileSync(path, 'utf-8'));
}

function assertRegularOrMissing(targetPath: string, label: string): void {
  try {
    const st = lstatSync(targetPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`refusing to write ${label} through symbolic link or non-regular file`);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT') return;
    throw err;
  }
}

/** Serialize + write a sidecar atomically with owner-only permissions (0o700 dir / 0o600 file). */
export function saveSidecar(path: string, sidecar: SecretsSidecar): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Best-effort on platforms that ignore POSIX mode bits (e.g., win32).
  }
  assertRegularOrMissing(path, 'secrets sidecar');
  const tmpPath = `${path}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  let tmpCreated = false;
  try {
    writeFileSync(tmpPath, serializeSidecar(sidecar), { encoding: 'utf-8', mode: 0o600, flag: 'wx' });
    tmpCreated = true;
    try {
      chmodSync(tmpPath, 0o600);
    } catch {
      // Best-effort on win32.
    }
    assertRegularOrMissing(path, 'secrets sidecar');
    renameSync(tmpPath, path);
    tmpCreated = false;
    try {
      chmodSync(path, 0o600);
    } catch {
      // Best-effort on win32.
    }
  } catch (err) {
    if (tmpCreated) {
      try {
        if (existsSync(tmpPath)) unlinkSync(tmpPath);
      } catch {
        // Best-effort temp cleanup.
      }
    }
    throw err;
  }
}

/** Well-known sidecar key for a persistent issuer seed (not an XRPL address). */
export const PERSISTENT_ISSUER_ALIAS = 'issuer';

/** Optional bind flags. `issuerMode: 'persistent'` aliases the first issuer put. */
export type BindSidecarOpts = {
  issuerMode?: IssuerMode;
};

/** `putSeed` / `getSeed` callbacks for createLedgerAdapter wired to a sidecar file. */
export type SidecarBindings = {
  putSeed: (address: string, seed: string) => void;
  getSeed: (address: string) => string | undefined;
  /**
   * Durable issuer seed for `issuerMode: 'persistent'`. Set after the first
   * issuer `putSeed` on a persistent bind (stored under {@link PERSISTENT_ISSUER_ALIAS})
   * and reloaded on the next `bindSidecar`. Spread into `createLedgerAdapter`.
   * Ignored by a per-run adapter — default custody does not change.
   */
  persistentIssuerSeed?: string;
};

/**
 * Load (or create) `<gameDir>/.secrets/ledger-secrets.json` and return the
 * `{ putSeed, getSeed, persistentIssuerSeed }` pair `createLedgerAdapter`
 * accepts. Every `putSeed` persists immediately so a restarted process that
 * calls `bindSidecar` again can hydrate `seedCache` without the host
 * re-plumbing secrets.
 *
 * When `opts.issuerMode === 'persistent'`, the first put of a real wallet is
 * also stored under the `issuer` alias so a FRESH `createInitialState` run
 * (empty `issuerAddress`) can reconstruct the durable issuer via
 * `persistentIssuerSeed`. Per-run binds do not write that alias.
 */
export function bindSidecar(gameDir: string, opts?: BindSidecarOpts): SidecarBindings {
  const path = sidecarPath(gameDir);
  let sidecar: SecretsSidecar;
  try {
    lstatSync(path);
    sidecar = loadSidecar(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
      sidecar = createSidecar();
    } else {
      throw err;
    }
  }
  const persistIssuer = opts?.issuerMode === 'persistent';

  function readIssuerSeed(): string | undefined {
    return getSeed(sidecar, PERSISTENT_ISSUER_ALIAS);
  }

  return {
    // Arrow functions so the names resolve to the module-level CRUD helpers,
    // not to these properties (a method shorthand is a named function expression
    // and would recurse into itself).
    putSeed: (address: string, seed: string): void => {
      putSeed(sidecar, address, seed);
      if (persistIssuer && address !== PERSISTENT_ISSUER_ALIAS && readIssuerSeed() === undefined) {
        putSeed(sidecar, PERSISTENT_ISSUER_ALIAS, seed);
      }
      saveSidecar(path, sidecar);
    },
    getSeed: (address: string): string | undefined => getSeed(sidecar, address),
    get persistentIssuerSeed(): string | undefined {
      return readIssuerSeed();
    },
  };
}
