// Filesystem asset store — persistent, content-addressed directory layout
//
// Directory structure:
//   <root>/
//     <hash[0:2]>/
//       <hash>.bin     — raw bytes
//       <hash>.json    — metadata

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { AssetMetadata, AssetInput, AssetFilter, AssetGetOptions, AssetStore, StoreQuota } from './types.js';
import { VALID_ASSET_KINDS } from './types.js';
import { hashBytes, isValidHash } from './hash.js';
import { matchesFilter, unionTags, cloneMetadata, validateAssetInput } from './filter.js';
import {
  OverQuotaError,
  validateStoreQuota,
  wouldExceedQuota,
  assertQuotaFeasible,
  sortOldestFirst,
  reserveQuota,
  applyPinFlags,
  tagsRequestPin,
  isEvictingPolicy,
  stampAccessed,
} from './quota.js';

const SHARD_RE = /^[a-f0-9]{2}$/;
let atomicSeq = 0;

/** Default maximum `.json` sidecar file size in bytes (1 MiB; F-b2578956). */
export const DEFAULT_MAX_SIDECAR_BYTES = 1024 * 1024;

export type FileAssetStoreDiagnosticCode =
  | 'oversized_sidecar'
  | 'corrupt_sidecar'
  | 'invalid_sidecar_shape'
  | 'hash_mismatch'
  | 'blob_hash_mismatch'
  | 'missing_blob'
  | 'io_error'
  | 'unsafe_path'
  | 'touch_failed'
  | 'rollback_failed'
  | 'delete_failed';

export type FileAssetStoreDiagnostic = {
  code: FileAssetStoreDiagnosticCode;
  path: string;
  message: string;
};

export type FileAssetStoreOptions = {
  /** Maximum sidecar `.json` size in bytes before skipping (defaults to 1 MiB). */
  maxSidecarBytes?: number;
  /** Optional diagnostic hook invoked when skipping corrupt/unsafe/oversized sidecars or failing metadata writes. */
  onDiagnostic?: (diagnostic: FileAssetStoreDiagnostic) => void;
};

/**
 * Runtime shape check for a parsed metadata sidecar (F-4d8f612a, F-a920595e, F-fa70326c, F-123d0787).
 * Returns `null` when valid, or a specific field-level failure reason naming the offending field
 * and expectation so callers can diagnose and repair corrupt sidecars.
 */
function validateAssetMetadataShape(v: unknown): string | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) {
    const got = v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v;
    return `sidecar root must be a plain JSON object (got ${got})`;
  }
  const m = v as Record<string, unknown>;
  if (typeof m.hash !== 'string' || !isValidHash(m.hash)) {
    return 'field "hash" must be a 64-character lowercase SHA-256 hex string';
  }
  if (typeof m.kind !== 'string' || !(VALID_ASSET_KINDS as readonly string[]).includes(m.kind)) {
    return `field "kind" must be one of: ${VALID_ASSET_KINDS.join(', ')}`;
  }
  if (typeof m.mimeType !== 'string') {
    return `field "mimeType" must be a string (got ${typeof m.mimeType})`;
  }
  if (typeof m.sizeBytes !== 'number' || !Number.isFinite(m.sizeBytes) || m.sizeBytes < 0) {
    return `field "sizeBytes" must be a finite non-negative number (got ${String(m.sizeBytes)})`;
  }
  if (!Array.isArray(m.tags) || !m.tags.every((t) => typeof t === 'string')) {
    return 'field "tags" must be an array of strings';
  }
  if (typeof m.createdAt !== 'string') {
    return `field "createdAt" must be a string (got ${typeof m.createdAt})`;
  }
  if (m.width !== undefined && (typeof m.width !== 'number' || !Number.isFinite(m.width) || m.width < 0)) {
    return `field "width" must be a finite non-negative number when provided (got ${String(m.width)})`;
  }
  if (m.height !== undefined && (typeof m.height !== 'number' || !Number.isFinite(m.height) || m.height < 0)) {
    return `field "height" must be a finite non-negative number when provided (got ${String(m.height)})`;
  }
  if (m.source !== undefined && typeof m.source !== 'string') {
    return `field "source" must be a string when provided (got ${typeof m.source})`;
  }
  if (m.pinned !== undefined && typeof m.pinned !== 'boolean') {
    return `field "pinned" must be a boolean when provided (got ${typeof m.pinned})`;
  }
  if (m.keep !== undefined && typeof m.keep !== 'boolean') {
    return `field "keep" must be a boolean when provided (got ${typeof m.keep})`;
  }
  if (m.accessedAt !== undefined && typeof m.accessedAt !== 'string') {
    return `field "accessedAt" must be a string when provided (got ${typeof m.accessedAt})`;
  }
  return null;
}

/** True when `candidate` sits strictly inside `realRoot`. */
function isContainedPath(realRoot: string, candidate: string): boolean {
  const rel = path.relative(realRoot, candidate);
  return rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export class FileAssetStore implements AssetStore {
  /** Async mutex serializing mutating store operations (F-6876faf5). */
  private writeQueue: Promise<void> = Promise.resolve();
  private readonly maxSidecarBytes: number;
  private readonly onDiagnostic?: (diagnostic: FileAssetStoreDiagnostic) => void;

  constructor(
    private readonly root: string,
    private readonly quota?: StoreQuota,
    options?: FileAssetStoreOptions,
  ) {
    if (quota !== undefined) validateStoreQuota(quota);
    if (options?.maxSidecarBytes !== undefined) {
      if (
        typeof options.maxSidecarBytes !== 'number' ||
        !Number.isFinite(options.maxSidecarBytes) ||
        options.maxSidecarBytes <= 0
      ) {
        throw new RangeError(
          `[asset-registry] FileAssetStore.maxSidecarBytes must be a positive finite number ` +
            `(got ${String(options.maxSidecarBytes)})`,
        );
      }
    }
    this.maxSidecarBytes = options?.maxSidecarBytes ?? DEFAULT_MAX_SIDECAR_BYTES;
    this.onDiagnostic = options?.onDiagnostic;
  }

  private emitDiagnostic(code: FileAssetStoreDiagnosticCode, filePath: string, message: string): void {
    this.onDiagnostic?.({ code, path: filePath, message });
  }

  private emitIoErrorIfNotEnoent(filePath: string, action: string, err: unknown): void {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT') return;
    const reason = err instanceof Error ? err.message : String(err);
    this.emitDiagnostic(
      'io_error',
      filePath,
      `filesystem I/O error while ${action}${code ? ` (${code})` : ''}: ${reason}`,
    );
  }

  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.writeQueue;
    let release!: () => void;
    this.writeQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    return prev.then(fn).finally(release);
  }

  /** Canonical root path, or null when the root does not exist yet or is not a directory. */
  private async resolveRoot(): Promise<string | null> {
    try {
      const real = await fs.realpath(this.root);
      const stat = await fs.stat(real);
      return stat.isDirectory() ? real : null;
    } catch (err) {
      this.emitIoErrorIfNotEnoent(this.root, 'resolving store root', err);
      return null;
    }
  }

  /**
   * Verify a shard directory is a non-symlink directory contained inside `realRoot`.
   */
  private async verifyShardDir(realRoot: string, shardPath: string): Promise<string | null> {
    try {
      const lstat = await fs.lstat(shardPath);
      if (lstat.isSymbolicLink() || !lstat.isDirectory()) {
        this.emitDiagnostic('unsafe_path', shardPath, 'shard path is a symlink or non-directory');
        return null;
      }
      const real = await fs.realpath(shardPath);
      if (!isContainedPath(realRoot, real)) {
        this.emitDiagnostic('unsafe_path', shardPath, 'shard directory escapes store root');
        return null;
      }
      return real;
    } catch (err) {
      this.emitIoErrorIfNotEnoent(shardPath, 'inspecting shard directory', err);
      return null;
    }
  }

  /**
   * Verify a regular file (never a symlink) contained inside `realRoot`,
   * distinguishing ENOENT (`missing: true`) from unsafe/IO failures.
   */
  private async verifyRegularFileDetailed(
    realRoot: string,
    filePath: string,
  ): Promise<{ ok: true; realPath: string; size: number } | { ok: false; missing: boolean }> {
    try {
      const lstat = await fs.lstat(filePath);
      if (lstat.isSymbolicLink() || !lstat.isFile()) {
        this.emitDiagnostic('unsafe_path', filePath, 'file path is a symlink or non-regular file');
        return { ok: false, missing: false };
      }
      const real = await fs.realpath(filePath);
      if (!isContainedPath(realRoot, real)) {
        this.emitDiagnostic('unsafe_path', filePath, 'file path escapes store root');
        return { ok: false, missing: false };
      }
      return { ok: true, realPath: real, size: lstat.size };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT') return { ok: false, missing: true };
      this.emitIoErrorIfNotEnoent(filePath, 'inspecting regular file', err);
      return { ok: false, missing: false };
    }
  }

  /**
   * Verify a regular file (never a symlink) contained inside `realRoot`,
   * returning its real path and byte size.
   */
  private async verifyRegularFile(
    realRoot: string,
    filePath: string,
  ): Promise<{ realPath: string; size: number } | null> {
    const res = await this.verifyRegularFileDetailed(realRoot, filePath);
    return res.ok ? { realPath: res.realPath, size: res.size } : null;
  }

  /**
   * Ensure `<root>/<shard>` exists as a real, non-symlink directory contained
   * inside the store root before writing.
   */
  private async ensureSafeShardDir(hash: string): Promise<{ realRoot: string; shardPath: string }> {
    await fs.mkdir(this.root, { recursive: true });
    const realRoot = await this.resolveRoot();
    if (!realRoot) {
      throw new Error(`[asset-registry] store root is not a valid directory: ${this.root}`);
    }
    const shardPath = path.join(realRoot, hash.slice(0, 2));
    try {
      const lstat = await fs.lstat(shardPath);
      if (lstat.isSymbolicLink() || !lstat.isDirectory()) {
        throw new Error(`[asset-registry] refusing to follow symlink or non-directory shard: ${shardPath}`);
      }
      const realShard = await fs.realpath(shardPath);
      if (!isContainedPath(realRoot, realShard)) {
        throw new Error(`[asset-registry] shard directory escapes store root: ${shardPath}`);
      }
      return { realRoot, shardPath: realShard };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') throw err;
    }
    await fs.mkdir(shardPath, { recursive: true });
    const verified = await this.verifyShardDir(realRoot, shardPath);
    if (!verified) {
      throw new Error(`[asset-registry] created shard failed containment check: ${shardPath}`);
    }
    return { realRoot, shardPath: verified };
  }

  /**
   * Refuse overwriting an existing symlink at `targetPath`, then atomically
   * write to a unique sibling temp file and rename into place (F-6876faf5, F-fae05ab2).
   */
  private async writeFileAtomic(realRoot: string, targetPath: string, data: Uint8Array | string): Promise<void> {
    try {
      const existing = await fs.lstat(targetPath);
      if (existing.isSymbolicLink() || !existing.isFile()) {
        throw new Error(`[asset-registry] refusing to overwrite symlink or non-file: ${targetPath}`);
      }
      const realTarget = await fs.realpath(targetPath);
      if (!isContainedPath(realRoot, realTarget)) {
        throw new Error(`[asset-registry] target file escapes store root: ${targetPath}`);
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') throw err;
    }

    const dir = path.dirname(targetPath);
    const tmpName = `.${path.basename(targetPath)}.tmp-${process.pid}-${Date.now()}-${++atomicSeq}`;
    const tmpPath = path.join(dir, tmpName);
    try {
      await fs.writeFile(tmpPath, data, { flag: 'wx' });
      await fs.rename(tmpPath, targetPath);
    } catch (err) {
      await fs.unlink(tmpPath).catch(() => {});
      throw err;
    }
  }

  async put(data: Uint8Array, input: AssetInput): Promise<AssetMetadata> {
    return this.withLock(() => this.putUnlocked(data, input));
  }

  private async putUnlocked(data: Uint8Array, input: AssetInput): Promise<AssetMetadata> {
    validateAssetInput(input);
    const hash = hashBytes(data);

    // Dedup — same bytes reuse the stored asset. Union incoming tags so a
    // second writer (e.g. char:Alice: after char:Alice) is still findable
    // (F-930e6b5b). Other metadata stays first-writer-wins.
    // F-628ee72f: read the sidecar even when the blob is missing, so a
    // hash-hit can restore the .bin instead of rewriting only JSON.
    const existing = await this.readSidecarUnlocked(hash);
    if (existing) {
      const intact = await this.readBlobVerifiedUnlocked(hash);
      if (!intact) {
        const realRootForCheck = await this.resolveRoot();
        let corruptBytes: number | null = null;
        if (realRootForCheck) {
          const shardForCheck = await this.verifyShardDir(
            realRootForCheck,
            path.join(realRootForCheck, hash.slice(0, 2)),
          );
          if (shardForCheck) {
            const existingBlob = await this.verifyRegularFile(
              realRootForCheck,
              path.join(shardForCheck, `${hash}.bin`),
            );
            if (existingBlob) corruptBytes = existingBlob.size;
          }
        }
        if (corruptBytes === null) {
          // Missing .bin was skipped by listWithActualSizesUnlocked() — treat
          // ghost restoration as adding a full entry + data.length bytes.
          await this.enforceQuotaUnlocked(data.length);
        } else {
          // Corrupt .bin is already counted at corruptBytes — enforce only any
          // positive byte delta without evicting the entry being repaired.
          await this.enforceQuotaUnlocked(data.length, {
            existingHash: hash,
            existingBytes: corruptBytes,
          });
        }
      }
      const { realRoot, shardPath } = await this.ensureSafeShardDir(hash);
      if (!intact) {
        await this.writeFileAtomic(realRoot, path.join(shardPath, `${hash}.bin`), data);
      }
      const mergedTags = unionTags(existing.tags, input.tags);
      const needsPin =
        tagsRequestPin(mergedTags ?? existing.tags) &&
        (existing.pinned !== true || existing.keep !== true);
      const needsSizeRepair = existing.sizeBytes !== data.length;
      if (!mergedTags && !needsPin && !needsSizeRepair) {
        return cloneMetadata(existing);
      }
      const base: AssetMetadata = {
        ...existing,
        sizeBytes: data.length,
        tags: mergedTags ?? [...existing.tags],
      };
      const merged = needsPin ? applyPinFlags(base, true) : base;
      await this.writeFileAtomic(
        realRoot,
        path.join(shardPath, `${hash}.json`),
        JSON.stringify(merged, null, 2),
      );
      return cloneMetadata(merged);
    }

    await this.enforceQuotaUnlocked(data.length);

    const now = new Date().toISOString();
    const metadata: AssetMetadata = {
      hash,
      kind: input.kind,
      mimeType: input.mimeType,
      width: input.width,
      height: input.height,
      sizeBytes: data.length,
      tags: input.tags ? [...input.tags] : [],
      createdAt: now,
      accessedAt: now,
      source: input.source,
    };
    const stored = tagsRequestPin(metadata.tags) ? applyPinFlags(metadata, true) : metadata;

    const { realRoot, shardPath } = await this.ensureSafeShardDir(hash);
    const binPath = path.join(shardPath, `${hash}.bin`);
    const jsonPath = path.join(shardPath, `${hash}.json`);
    await this.writeFileAtomic(realRoot, binPath, data);
    try {
      await this.writeFileAtomic(realRoot, jsonPath, JSON.stringify(stored, null, 2));
    } catch (err) {
      // Roll back the newly written .bin blob so a failed sidecar write never leaves
      // an orphaned blob invisible to list()/count()/totalBytes()/evictUntil() (F-a949500c).
      try {
        await fs.unlink(binPath);
      } catch (unlinkErr) {
        const reason = unlinkErr instanceof Error ? unlinkErr.message : String(unlinkErr);
        this.emitDiagnostic('rollback_failed', binPath, `failed to unlink orphaned blob after sidecar write error: ${reason}`);
      }
      throw err;
    }

    return cloneMetadata(stored);
  }

  private async readBlobVerifiedUnlocked(hash: string): Promise<Uint8Array | null> {
    const bytes = await this.readBlobUnlocked(hash);
    if (!bytes) return null;
    return hashBytes(bytes) === hash ? bytes : null;
  }

  private async readBlobWithPathUnlocked(hash: string): Promise<{ bytes: Uint8Array; realPath: string } | null> {
    if (!isValidHash(hash)) return null;
    const realRoot = await this.resolveRoot();
    if (!realRoot) return null;
    const shard = await this.verifyShardDir(realRoot, path.join(realRoot, hash.slice(0, 2)));
    if (!shard) return null;
    const file = await this.verifyRegularFile(realRoot, path.join(shard, `${hash}.bin`));
    if (!file) return null;
    try {
      const buf = await fs.readFile(file.realPath);
      return { bytes: new Uint8Array(buf), realPath: file.realPath };
    } catch (err) {
      this.emitIoErrorIfNotEnoent(file.realPath, 'reading blob bytes', err);
      return null;
    }
  }

  private async readBlobUnlocked(hash: string): Promise<Uint8Array | null> {
    const res = await this.readBlobWithPathUnlocked(hash);
    return res ? res.bytes : null;
  }

  async get(hash: string, opts?: AssetGetOptions): Promise<Uint8Array | null> {
    if (!isValidHash(hash)) return null;
    const res = await this.readBlobWithPathUnlocked(hash);
    if (!res) return null;
    if (opts?.verify) {
      const actualHash = hashBytes(res.bytes);
      if (actualHash !== hash) {
        this.emitDiagnostic(
          'blob_hash_mismatch',
          res.realPath,
          `blob SHA-256 integrity mismatch: expected "${hash}" but read bytes hashed to "${actualHash}" (possible bit-rot or tampering) — delete the corrupt asset or re-put the original bytes`,
        );
        return null;
      }
    }
    if (opts?.touch !== false) {
      await this.withLock(() => this.stampNowUnlocked(hash));
    }
    return res.bytes;
  }

  /** Sidecar only — does not require the blob (used by put to repair ghosts). */
  private async readSidecarUnlocked(hash: string): Promise<AssetMetadata | null> {
    if (!isValidHash(hash)) return null;
    const realRoot = await this.resolveRoot();
    if (!realRoot) return null;
    const shard = await this.verifyShardDir(realRoot, path.join(realRoot, hash.slice(0, 2)));
    if (!shard) return null;
    const file = await this.verifyRegularFile(realRoot, path.join(shard, `${hash}.json`));
    if (!file) return null;
    if (file.size > this.maxSidecarBytes) {
      this.emitDiagnostic(
        'oversized_sidecar',
        file.realPath,
        `sidecar size ${file.size} bytes exceeds maxSidecarBytes (${this.maxSidecarBytes})`,
      );
      return null;
    }
    let parsed: unknown;
    try {
      const json = await fs.readFile(file.realPath, 'utf-8');
      parsed = JSON.parse(json);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.emitDiagnostic('corrupt_sidecar', file.realPath, `failed to read/parse sidecar JSON: ${reason}`);
      return null;
    }
    const shapeError = validateAssetMetadataShape(parsed);
    if (shapeError !== null) {
      this.emitDiagnostic(
        'invalid_sidecar_shape',
        file.realPath,
        `sidecar JSON failed AssetMetadata shape validation: ${shapeError} — remove the corrupt sidecar or re-put the asset`,
      );
      return null;
    }
    const validMeta = parsed as AssetMetadata;
    if (validMeta.hash !== hash) {
      this.emitDiagnostic('hash_mismatch', file.realPath, `sidecar hash "${validMeta.hash}" does not match expected "${hash}"`);
      return null;
    }
    return cloneMetadata(validMeta);
  }

  async getMeta(hash: string): Promise<AssetMetadata | null> {
    const meta = await this.readSidecarUnlocked(hash);
    if (!meta) return null;
    const realRoot = await this.resolveRoot();
    if (!realRoot) return null;
    const shard = await this.verifyShardDir(realRoot, path.join(realRoot, hash.slice(0, 2)));
    if (!shard) return null;
    const blob = await this.verifyRegularFile(realRoot, path.join(shard, `${hash}.bin`));
    if (!blob) return null;
    meta.sizeBytes = blob.size;
    return meta;
  }

  async has(hash: string): Promise<boolean> {
    return this.hasUnlocked(hash);
  }

  private async hasUnlocked(hash: string): Promise<boolean> {
    if (!isValidHash(hash)) return false;
    const realRoot = await this.resolveRoot();
    if (!realRoot) return false;
    const shard = await this.verifyShardDir(realRoot, path.join(realRoot, hash.slice(0, 2)));
    if (!shard) return false;
    const file = await this.verifyRegularFile(realRoot, path.join(shard, `${hash}.bin`));
    return file !== null;
  }

  /**
   * Scan all valid entries in the store, verifying shard format, sidecar
   * filename match, symlink safety, realpath containment, and actual .bin size
   * (F-a920595e, F-fae05ab2, F-fa70326c).
   */
  private async listWithActualSizesUnlocked(
    filter?: AssetFilter,
  ): Promise<Array<{ meta: AssetMetadata; actualBytes: number }>> {
    const results: Array<{ meta: AssetMetadata; actualBytes: number }> = [];
    const realRoot = await this.resolveRoot();
    if (!realRoot) return results;

    let shards: string[];
    try {
      shards = await fs.readdir(realRoot);
    } catch (err) {
      this.emitIoErrorIfNotEnoent(realRoot, 'listing store root directory', err);
      return results;
    }

    for (const shard of shards) {
      if (!SHARD_RE.test(shard)) continue;
      const shardPath = await this.verifyShardDir(realRoot, path.join(realRoot, shard));
      if (!shardPath) continue;

      let files: string[];
      try {
        files = await fs.readdir(shardPath);
      } catch (err) {
        this.emitIoErrorIfNotEnoent(shardPath, 'listing shard directory', err);
        continue;
      }

      for (const file of files) {
        if (!file.endsWith('.json')) continue;
        const stem = file.slice(0, -'.json'.length);
        if (!isValidHash(stem) || stem.slice(0, 2) !== shard) continue;

        const sidecar = await this.verifyRegularFile(realRoot, path.join(shardPath, file));
        if (!sidecar) continue;
        if (sidecar.size > this.maxSidecarBytes) {
          this.emitDiagnostic(
            'oversized_sidecar',
            sidecar.realPath,
            `sidecar size ${sidecar.size} bytes exceeds maxSidecarBytes (${this.maxSidecarBytes})`,
          );
          continue;
        }

        let parsed: unknown;
        try {
          const json = await fs.readFile(sidecar.realPath, 'utf-8');
          parsed = JSON.parse(json);
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          this.emitDiagnostic('corrupt_sidecar', sidecar.realPath, `failed to read/parse sidecar JSON: ${reason}`);
          continue;
        }
        const shapeError = validateAssetMetadataShape(parsed);
        if (shapeError !== null) {
          this.emitDiagnostic(
            'invalid_sidecar_shape',
            sidecar.realPath,
            `sidecar JSON failed AssetMetadata shape validation: ${shapeError} — remove the corrupt sidecar or re-put the asset`,
          );
          continue;
        }
        const validMeta = parsed as AssetMetadata;
        if (validMeta.hash !== stem || validMeta.hash.slice(0, 2) !== shard) {
          this.emitDiagnostic('hash_mismatch', sidecar.realPath, `sidecar hash "${validMeta.hash}" does not match filename stem "${stem}"`);
          continue;
        }

        const blobPath = path.join(shardPath, `${validMeta.hash}.bin`);
        const blobRes = await this.verifyRegularFileDetailed(realRoot, blobPath);
        if (!blobRes.ok) {
          if (blobRes.missing) {
            this.emitDiagnostic(
              'missing_blob',
              blobPath,
              `orphaned ghost sidecar "${sidecar.realPath}" references missing blob "${validMeta.hash}.bin" — call delete("${validMeta.hash}") to clean up the ghost sidecar or re-put the asset bytes`,
            );
          }
          continue;
        }

        const overlaid = cloneMetadata(validMeta);
        overlaid.sizeBytes = blobRes.size;
        if (!filter || matchesFilter(overlaid, filter)) {
          results.push({ meta: overlaid, actualBytes: blobRes.size });
        }
      }
    }

    return results;
  }

  async list(filter?: AssetFilter): Promise<AssetMetadata[]> {
    const entries = await this.listWithActualSizesUnlocked(filter);
    return entries.map((e) => e.meta);
  }

  async delete(hash: string): Promise<boolean> {
    return this.withLock(() => this.deleteUnlocked(hash));
  }

  private async deleteUnlocked(hash: string): Promise<boolean> {
    if (!isValidHash(hash)) return false;
    const realRoot = await this.resolveRoot();
    if (!realRoot) return false;
    const shard = await this.verifyShardDir(realRoot, path.join(realRoot, hash.slice(0, 2)));
    if (!shard) return false;

    let existed = false;
    let blobDeleted = false;
    const binPath = path.join(shard, `${hash}.bin`);
    const jsonPath = path.join(shard, `${hash}.json`);

    if (await this.verifyRegularFile(realRoot, binPath)) {
      try {
        await fs.unlink(binPath);
        existed = true;
        blobDeleted = true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT') {
          const reason = err instanceof Error ? err.message : String(err);
          this.emitDiagnostic('delete_failed', binPath, `failed to unlink blob: ${reason}`);
          return false;
        }
      }
    }
    if (await this.verifyRegularFile(realRoot, jsonPath)) {
      try {
        await fs.unlink(jsonPath);
        existed = true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT') {
          // Retry sidecar unlink once in case of a transient lock before reporting partial delete (F-0f47df13).
          try {
            await fs.unlink(jsonPath);
            existed = true;
          } catch (retryErr) {
            const retryCode = (retryErr as NodeJS.ErrnoException).code;
            if (retryCode !== 'ENOENT') {
              const reason = retryErr instanceof Error ? retryErr.message : String(retryErr);
              this.emitDiagnostic(
                'delete_failed',
                jsonPath,
                blobDeleted
                  ? `partial delete: blob "${binPath}" was already permanently removed, leaving an orphaned sidecar at "${jsonPath}" because sidecar unlink failed (${reason}) — retry delete("${hash}") or remove the orphaned sidecar manually`
                  : `failed to unlink sidecar: ${reason}`,
              );
              return blobDeleted;
            }
          }
        }
      }
    }
    if (!existed) return false;

    try {
      const remaining = await fs.readdir(shard);
      if (remaining.length === 0) await fs.rmdir(shard);
    } catch {
      // Shard dir already gone or not empty.
    }

    return true;
  }

  async count(): Promise<number> {
    const entries = await this.listWithActualSizesUnlocked();
    return entries.length;
  }

  async totalBytes(): Promise<number> {
    const entries = await this.listWithActualSizesUnlocked();
    return entries.reduce((s, e) => s + e.actualBytes, 0);
  }

  async evictUntil(quota: StoreQuota, keepHashes?: readonly string[]): Promise<number> {
    validateStoreQuota(quota);
    return this.withLock(() => this.evictUntilUnlocked(quota, keepHashes));
  }

  private async evictUntilUnlocked(
    quota: StoreQuota,
    keepHashes?: readonly string[],
  ): Promise<number> {
    const entries = await this.listWithActualSizesUnlocked();
    const sizeByHash = new Map<string, number>();
    const metas: AssetMetadata[] = [];
    let bytes = 0;
    for (const e of entries) {
      sizeByHash.set(e.meta.hash, e.actualBytes);
      metas.push({ ...e.meta, sizeBytes: e.actualBytes });
      bytes += e.actualBytes;
    }

    const ordered = sortOldestFirst(metas, keepHashes, quota.policy);
    let count = metas.length;
    let n = 0;
    for (const meta of ordered) {
      const overCount = quota.maxCount !== undefined && count > quota.maxCount;
      const overBytes = quota.maxBytes !== undefined && bytes > quota.maxBytes;
      if (!overCount && !overBytes) break;
      const deleted = await this.deleteUnlocked(meta.hash);
      if (deleted) {
        count--;
        bytes -= sizeByHash.get(meta.hash) ?? meta.sizeBytes;
        n++;
      }
    }
    return n;
  }

  async pin(hash: string): Promise<boolean> {
    return this.withLock(async () => {
      const existing = await this.readSidecarUnlocked(hash);
      if (!existing || !(await this.hasUnlocked(hash))) return false;
      const { realRoot, shardPath } = await this.ensureSafeShardDir(hash);
      const merged = applyPinFlags(existing, true);
      await this.writeFileAtomic(
        realRoot,
        path.join(shardPath, `${hash}.json`),
        JSON.stringify(merged, null, 2),
      );
      return true;
    });
  }

  async unpin(hash: string): Promise<boolean> {
    return this.withLock(async () => {
      const existing = await this.readSidecarUnlocked(hash);
      if (!existing || !(await this.hasUnlocked(hash))) return false;
      const { realRoot, shardPath } = await this.ensureSafeShardDir(hash);
      const merged = applyPinFlags(existing, false);
      await this.writeFileAtomic(
        realRoot,
        path.join(shardPath, `${hash}.json`),
        JSON.stringify(merged, null, 2),
      );
      return true;
    });
  }

  async touch(hash: string): Promise<boolean>;
  async touch(hashes: readonly string[]): Promise<number>;
  async touch(hash: string | readonly string[]): Promise<boolean | number> {
    return this.withLock(async () => {
      if (typeof hash === 'string') return this.stampNowUnlocked(hash);
      let n = 0;
      for (const h of hash) {
        if (await this.stampNowUnlocked(h)) n++;
      }
      return n;
    });
  }

  private async stampNowUnlocked(hash: string): Promise<boolean> {
    if (!isValidHash(hash)) return false;
    const existing = await this.readSidecarUnlocked(hash);
    if (!existing || !(await this.hasUnlocked(hash))) return false;
    const merged = stampAccessed(existing, new Date().toISOString());
    try {
      const { realRoot, shardPath } = await this.ensureSafeShardDir(hash);
      await this.writeFileAtomic(
        realRoot,
        path.join(shardPath, `${hash}.json`),
        JSON.stringify(merged, null, 2),
      );
      return true;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.emitDiagnostic('touch_failed', path.join(this.root, hash.slice(0, 2), `${hash}.json`), `failed to stamp accessedAt: ${reason}`);
      return false;
    }
  }

  /**
   * Enforce quota before writing a new blob (or repairing a missing/corrupt blob).
   * Single directory walk (F-bcdf47b4), feasibility pre-check before eviction
   * (F-e2508f74), and actual .bin sizes for quota accounting (F-fa70326c).
   * When `replace` is provided (corrupt blob repair), only the positive byte
   * delta against the already-counted entry is enforced, and `existingHash` is
   * excluded from eviction candidates.
   */
  private async enforceQuotaUnlocked(
    incomingBytes: number,
    replace?: { existingHash: string; existingBytes: number },
  ): Promise<void> {
    const quota = this.quota;
    if (!quota) return;
    const entries = await this.listWithActualSizesUnlocked();
    const metasWithActualSizes = entries.map((e) => ({ ...e.meta, sizeBytes: e.actualBytes }));

    if (replace) {
      const deltaBytes = incomingBytes - replace.existingBytes;
      if (deltaBytes <= 0) return;

      let count = metasWithActualSizes.length;
      let bytes = metasWithActualSizes.reduce((s, m) => s + m.sizeBytes, 0);
      const candidates = metasWithActualSizes.filter((m) => m.hash !== replace.existingHash);
      const targetMaxBytes = quota.maxBytes;

      if (targetMaxBytes !== undefined && incomingBytes > targetMaxBytes) {
        throw new OverQuotaError({
          sizeBytes: bytes + deltaBytes,
          count,
          quota,
          incomingBytes,
          reason: 'single_item_too_large',
        });
      }

      if (!isEvictingPolicy(quota.policy)) {
        if (wouldExceedQuota(count, bytes, quota, 0, deltaBytes)) {
          throw new OverQuotaError({
            sizeBytes: bytes + deltaBytes,
            count,
            quota,
            incomingBytes,
            reason: 'reject',
          });
        }
        return;
      }

      const ordered = sortOldestFirst(candidates, undefined, quota.policy);
      const protectedEntries = metasWithActualSizes.filter(
        (m) => m.hash === replace.existingHash || !ordered.some((o) => o.hash === m.hash),
      );
      const protectedCount = protectedEntries.length;
      const protectedBytes = protectedEntries.reduce(
        (s, m) => s + (m.hash === replace.existingHash ? incomingBytes : m.sizeBytes),
        0,
      );
      if (targetMaxBytes !== undefined && protectedBytes > targetMaxBytes) {
        throw new OverQuotaError({
          sizeBytes: bytes + deltaBytes,
          count,
          quota,
          incomingBytes,
          protectedCount,
          protectedBytes,
          reason: 'pinned_saturation',
        });
      }

      for (const meta of ordered) {
        if (targetMaxBytes === undefined || bytes + deltaBytes <= targetMaxBytes) break;
        const deleted = await this.deleteUnlocked(meta.hash);
        if (deleted) {
          count--;
          bytes -= meta.sizeBytes;
        }
      }

      if (wouldExceedQuota(count, bytes, quota, 0, deltaBytes)) {
        throw new OverQuotaError({
          sizeBytes: bytes + deltaBytes,
          count,
          quota,
          incomingBytes,
          protectedCount,
          protectedBytes,
          reason: 'pinned_saturation',
        });
      }
      return;
    }

    // Pre-check feasibility BEFORE evicting anything.
    assertQuotaFeasible(metasWithActualSizes, quota, incomingBytes);

    let count = metasWithActualSizes.length;
    let bytes = metasWithActualSizes.reduce((s, m) => s + m.sizeBytes, 0);

    if (isEvictingPolicy(quota.policy)) {
      const target = reserveQuota(quota, incomingBytes);
      const ordered = sortOldestFirst(metasWithActualSizes, undefined, target.policy);
      for (const meta of ordered) {
        const overCount = target.maxCount !== undefined && count > target.maxCount;
        const overBytes = target.maxBytes !== undefined && bytes > target.maxBytes;
        if (!overCount && !overBytes) break;
        const deleted = await this.deleteUnlocked(meta.hash);
        if (deleted) {
          count--;
          bytes -= meta.sizeBytes;
        }
      }
    }

    if (wouldExceedQuota(count, bytes, quota, 1, incomingBytes)) {
      let protectedCount = 0;
      let protectedBytes = 0;
      for (const m of metasWithActualSizes) {
        if (m.pinned === true || m.keep === true || m.tags.includes('pinned') || m.tags.includes('keep')) {
          protectedCount++;
          protectedBytes += m.sizeBytes;
        }
      }
      throw new OverQuotaError({
        sizeBytes: bytes + incomingBytes,
        count: count + 1,
        quota,
        incomingBytes,
        ...(isEvictingPolicy(quota.policy)
          ? { protectedCount, protectedBytes, reason: 'pinned_saturation' as const }
          : { reason: 'reject' as const }),
      });
    }
  }
}
