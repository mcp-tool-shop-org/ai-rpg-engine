// Filesystem asset store — persistent, content-addressed directory layout
//
// Directory structure:
//   <root>/
//     <hash[0:2]>/
//       <hash>.bin     — raw bytes
//       <hash>.json    — metadata

import * as fs from 'node:fs/promises';
import type { BigIntStats } from 'node:fs';
import * as path from 'node:path';
import type {
  AssetKind,
  AssetMetadata,
  AssetInput,
  AssetFilter,
  AssetGetOptions,
  AssetStore,
  StoreQuota,
} from './types.js';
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
const SCAN_CONCURRENCY = 24;
let atomicSeq = 0;

/** Default maximum `.json` sidecar file size in bytes (1 MiB; F-b2578956). */
export const DEFAULT_MAX_SIDECAR_BYTES = 1024 * 1024;

export type FileAssetStoreConsistency = 'strict' | 'single-writer';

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
  /**
   * Index consistency mode (defaults to `'strict'`).
   * - `'strict'`: validates directory timestamps and bigint file stat stamps on
   *   queries so external disk mutations and multi-instance writers are observed
   *   immediately without re-reading unchanged sidecar JSON files.
   * - `'single-writer'`: trusts mutations performed through this instance once
   *   hydrated, skipping per-call filesystem revalidation stats.
   */
  consistency?: FileAssetStoreConsistency;
};

type FileStatStamp = {
  ino: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  size: bigint;
};

type DirStatStamp = {
  ino: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
};

type IndexedAsset = {
  meta: AssetMetadata;
  actualBytes: number;
  shard: string;
  sidecarPath: string;
  blobPath: string;
  sidecarStat: FileStatStamp;
  blobStat: FileStatStamp;
};

type IndexedShard = {
  shard: string;
  realPath: string;
  stat: DirStatStamp | null;
  hashes: Set<string>;
  hasAnomalies: boolean;
};

type PreWriteStamps = {
  rootMatches: boolean;
  shardMatches: boolean;
};

function toFileStatStamp(st: BigIntStats): FileStatStamp {
  return {
    ino: st.ino,
    mtimeNs: st.mtimeNs,
    ctimeNs: st.ctimeNs,
    size: st.size,
  };
}

function toDirStatStamp(st: BigIntStats): DirStatStamp {
  return {
    ino: st.ino,
    mtimeNs: st.mtimeNs,
    ctimeNs: st.ctimeNs,
  };
}

function sameFileStat(a: FileStatStamp, b: BigIntStats): boolean {
  return a.ino === b.ino && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && a.size === b.size;
}

function sameDirStat(a: DirStatStamp, b: BigIntStats): boolean {
  return a.ino === b.ino && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

async function lstatBigIntSafe(
  targetPath: string,
): Promise<{ ok: true; stat: BigIntStats } | { ok: false; missing: boolean; err: unknown }> {
  try {
    const stat = await fs.lstat(targetPath, { bigint: true });
    return { ok: true, stat };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    return { ok: false, missing: code === 'ENOENT', err };
  }
}

async function mapConcurrent<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let next = 0;
  const limit = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(
    Array.from({ length: limit }, async () => {
      for (;;) {
        const i = next++;
        if (i >= items.length) return;
        results[i] = await worker(items[i], i);
      }
    }),
  );
  return results;
}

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
  /** Async mutex serializing mutating store operations and index updates (F-6876faf5). */
  private writeQueue: Promise<void> = Promise.resolve();
  private readonly maxSidecarBytes: number;
  private readonly onDiagnostic?: (diagnostic: FileAssetStoreDiagnostic) => void;
  private readonly consistency: FileAssetStoreConsistency;

  /** Lazy stat-validated in-memory metadata index. */
  private indexHydrated = false;
  private indexedRealRoot: string | null = null;
  private rootDirStat: DirStatStamp | null = null;
  private rootHasUnsafeShards = false;
  private readonly shards = new Map<string, IndexedShard>();
  private readonly entries = new Map<string, IndexedAsset>();
  private readonly byKind = new Map<AssetKind, Set<string>>();
  private readonly byTag = new Map<string, Set<string>>();
  private indexedTotalBytes = 0;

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
    if (
      options?.consistency !== undefined &&
      options.consistency !== 'strict' &&
      options.consistency !== 'single-writer'
    ) {
      throw new RangeError(
        `[asset-registry] FileAssetStore.consistency must be "strict" or "single-writer" ` +
          `(got ${String(options.consistency)})`,
      );
    }
    this.maxSidecarBytes = options?.maxSidecarBytes ?? DEFAULT_MAX_SIDECAR_BYTES;
    this.onDiagnostic = options?.onDiagnostic;
    this.consistency = options?.consistency ?? 'strict';
  }

  private indexReset(): void {
    this.indexHydrated = false;
    this.indexedRealRoot = null;
    this.rootDirStat = null;
    this.rootHasUnsafeShards = false;
    this.shards.clear();
    this.entries.clear();
    this.byKind.clear();
    this.byTag.clear();
    this.indexedTotalBytes = 0;
  }

  private indexRemoveHash(hash: string): void {
    const existing = this.entries.get(hash);
    if (!existing) return;
    this.entries.delete(hash);
    this.indexedTotalBytes -= existing.actualBytes;

    const kindSet = this.byKind.get(existing.meta.kind);
    if (kindSet) {
      kindSet.delete(hash);
      if (kindSet.size === 0) this.byKind.delete(existing.meta.kind);
    }

    for (const tag of existing.meta.tags) {
      const tagSet = this.byTag.get(tag);
      if (tagSet) {
        tagSet.delete(hash);
        if (tagSet.size === 0) this.byTag.delete(tag);
      }
    }

    const shard = this.shards.get(existing.shard);
    if (shard) shard.hashes.delete(hash);
  }

  private indexUpsertEntry(entry: IndexedAsset): void {
    const hash = entry.meta.hash;
    if (this.entries.has(hash)) this.indexRemoveHash(hash);

    const ownedMeta = cloneMetadata(entry.meta);
    ownedMeta.sizeBytes = entry.actualBytes;
    const storedEntry: IndexedAsset = {
      ...entry,
      meta: ownedMeta,
    };
    this.entries.set(hash, storedEntry);
    this.indexedTotalBytes += storedEntry.actualBytes;

    let kindSet = this.byKind.get(ownedMeta.kind);
    if (!kindSet) {
      kindSet = new Set();
      this.byKind.set(ownedMeta.kind, kindSet);
    }
    kindSet.add(hash);

    for (const tag of ownedMeta.tags) {
      let tagSet = this.byTag.get(tag);
      if (!tagSet) {
        tagSet = new Set();
        this.byTag.set(tag, tagSet);
      }
      tagSet.add(hash);
    }

    const shard = this.shards.get(storedEntry.shard);
    if (shard) shard.hashes.add(hash);
  }

  private indexUpdateBlobSize(
    entry: IndexedAsset,
    newSize: number,
    newBlobStat: FileStatStamp,
  ): void {
    this.indexedTotalBytes += newSize - entry.actualBytes;
    entry.actualBytes = newSize;
    entry.meta.sizeBytes = newSize;
    entry.blobStat = newBlobStat;
  }

  private indexRemoveShard(shardName: string): void {
    const shard = this.shards.get(shardName);
    if (!shard) return;
    for (const hash of [...shard.hashes]) {
      this.indexRemoveHash(hash);
    }
    this.shards.delete(shardName);
  }

  private invalidateAfterAbortedWrite(shardName: string): void {
    if (!this.indexHydrated) return;
    this.rootDirStat = null;
    const shard = this.shards.get(shardName);
    if (shard) shard.stat = null;
  }

  private async capturePreWriteStampsForHashUnlocked(hash: string): Promise<PreWriteStamps> {
    if (!this.indexHydrated) return { rootMatches: false, shardMatches: false };
    if (this.consistency === 'single-writer') return { rootMatches: true, shardMatches: true };

    const shardName = hash.slice(0, 2);
    if (this.indexedRealRoot === null) {
      // Root was previously observed absent — only treat newly created root/shard
      // as clean if root is STILL absent right before our mkdir.
      const existingRoot = await this.resolveRoot();
      if (existingRoot === null) {
        return { rootMatches: true, shardMatches: true };
      }
      return { rootMatches: false, shardMatches: false };
    }

    let rootMatches = false;
    if (this.rootDirStat) {
      const rootRes = await lstatBigIntSafe(this.indexedRealRoot);
      rootMatches =
        rootRes.ok &&
        !rootRes.stat.isSymbolicLink() &&
        rootRes.stat.isDirectory() &&
        sameDirStat(this.rootDirStat, rootRes.stat);
    }

    const existingShard = this.shards.get(shardName);
    let shardMatches = false;
    if (!existingShard) {
      if (rootMatches) {
        const probe = await lstatBigIntSafe(path.join(this.indexedRealRoot, shardName));
        shardMatches = !probe.ok && probe.missing;
      }
    } else if (existingShard.stat) {
      const shardRes = await lstatBigIntSafe(existingShard.realPath);
      shardMatches =
        shardRes.ok &&
        !shardRes.stat.isSymbolicLink() &&
        shardRes.stat.isDirectory() &&
        sameDirStat(existingShard.stat, shardRes.stat);
    }
    return { rootMatches, shardMatches };
  }

  private async syncSingleEntryAfterWriteUnlocked(
    realRoot: string,
    shardPath: string,
    hash: string,
    meta: AssetMetadata,
    preWrite: PreWriteStamps,
  ): Promise<void> {
    if (!this.indexHydrated) return;
    const shardName = hash.slice(0, 2);
    const sidecarPath = path.join(shardPath, `${hash}.json`);
    const blobPath = path.join(shardPath, `${hash}.bin`);
    const [rootRes, shardRes, sidecarRes, blobRes] = await Promise.all([
      lstatBigIntSafe(realRoot),
      lstatBigIntSafe(shardPath),
      lstatBigIntSafe(sidecarPath),
      lstatBigIntSafe(blobPath),
    ]);
    if (
      !rootRes.ok || rootRes.stat.isSymbolicLink() || !rootRes.stat.isDirectory() ||
      !shardRes.ok || shardRes.stat.isSymbolicLink() || !shardRes.stat.isDirectory() ||
      !sidecarRes.ok || sidecarRes.stat.isSymbolicLink() || !sidecarRes.stat.isFile() ||
      !blobRes.ok || blobRes.stat.isSymbolicLink() || !blobRes.stat.isFile()
    ) {
      this.indexReset();
      return;
    }

    if (this.indexedRealRoot !== null && this.indexedRealRoot !== realRoot) {
      this.indexReset();
      return;
    }
    this.indexedRealRoot = realRoot;
    this.rootDirStat = preWrite.rootMatches ? toDirStatStamp(rootRes.stat) : null;

    let shard = this.shards.get(shardName);
    if (!shard) {
      shard = {
        shard: shardName,
        realPath: shardPath,
        stat: preWrite.shardMatches ? toDirStatStamp(shardRes.stat) : null,
        hashes: new Set(),
        hasAnomalies: false,
      };
      this.shards.set(shardName, shard);
    } else {
      shard.realPath = shardPath;
      shard.stat = preWrite.shardMatches ? toDirStatStamp(shardRes.stat) : null;
    }

    const actualBytes = Number(blobRes.stat.size);
    this.indexUpsertEntry({
      meta,
      actualBytes,
      shard: shardName,
      sidecarPath,
      blobPath,
      sidecarStat: toFileStatStamp(sidecarRes.stat),
      blobStat: toFileStatStamp(blobRes.stat),
    });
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
   * Verify a shard directory is a non-symlink directory contained inside `realRoot`,
   * returning its canonical path and bigint directory stat stamp.
   */
  private async verifyShardDirBigInt(
    realRoot: string,
    shardPath: string,
  ): Promise<{ ok: true; realPath: string; stat: DirStatStamp } | { ok: false; unsafe: boolean }> {
    const res = await lstatBigIntSafe(shardPath);
    if (!res.ok) {
      if (!res.missing) {
        this.emitIoErrorIfNotEnoent(shardPath, 'inspecting shard directory', res.err);
      }
      return { ok: false, unsafe: false };
    }
    if (res.stat.isSymbolicLink() || !res.stat.isDirectory()) {
      this.emitDiagnostic('unsafe_path', shardPath, 'shard path is a symlink or non-directory');
      return { ok: false, unsafe: true };
    }
    try {
      const real = await fs.realpath(shardPath);
      if (!isContainedPath(realRoot, real)) {
        this.emitDiagnostic('unsafe_path', shardPath, 'shard directory escapes store root');
        return { ok: false, unsafe: true };
      }
      return { ok: true, realPath: real, stat: toDirStatStamp(res.stat) };
    } catch (err) {
      this.emitIoErrorIfNotEnoent(shardPath, 'inspecting shard directory', err);
      return { ok: false, unsafe: false };
    }
  }

  /**
   * Verify a shard directory is a non-symlink directory contained inside `realRoot`.
   */
  private async verifyShardDir(realRoot: string, shardPath: string): Promise<string | null> {
    const res = await this.verifyShardDirBigInt(realRoot, shardPath);
    return res.ok ? res.realPath : null;
  }

  /**
   * Verify a regular file (never a symlink) contained inside `realRoot`,
   * distinguishing ENOENT (`missing: true`) from unsafe/IO failures and
   * returning bigint stat metadata.
   */
  private async verifyRegularFileDetailedBigInt(
    realRoot: string,
    filePath: string,
  ): Promise<
    | { ok: true; realPath: string; size: number; stat: FileStatStamp }
    | { ok: false; missing: boolean }
  > {
    const res = await lstatBigIntSafe(filePath);
    if (!res.ok) {
      if (res.missing) return { ok: false, missing: true };
      this.emitIoErrorIfNotEnoent(filePath, 'inspecting regular file', res.err);
      return { ok: false, missing: false };
    }
    if (res.stat.isSymbolicLink() || !res.stat.isFile()) {
      this.emitDiagnostic('unsafe_path', filePath, 'file path is a symlink or non-regular file');
      return { ok: false, missing: false };
    }
    try {
      const real = await fs.realpath(filePath);
      if (!isContainedPath(realRoot, real)) {
        this.emitDiagnostic('unsafe_path', filePath, 'file path escapes store root');
        return { ok: false, missing: false };
      }
      return {
        ok: true,
        realPath: real,
        size: Number(res.stat.size),
        stat: toFileStatStamp(res.stat),
      };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT') return { ok: false, missing: true };
      this.emitIoErrorIfNotEnoent(filePath, 'inspecting regular file', err);
      return { ok: false, missing: false };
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
    const res = await this.verifyRegularFileDetailedBigInt(realRoot, filePath);
    return res.ok ? { ok: true, realPath: res.realPath, size: res.size } : res;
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
      const preWrite = await this.capturePreWriteStampsForHashUnlocked(hash);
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
        if (!intact) {
          await this.syncSingleEntryAfterWriteUnlocked(realRoot, shardPath, hash, existing, preWrite);
        }
        return cloneMetadata(existing);
      }
      const base: AssetMetadata = {
        ...existing,
        sizeBytes: data.length,
        tags: mergedTags ?? [...existing.tags],
      };
      const merged = needsPin ? applyPinFlags(base, true) : base;
      try {
        await this.writeFileAtomic(
          realRoot,
          path.join(shardPath, `${hash}.json`),
          JSON.stringify(merged, null, 2),
        );
      } catch (err) {
        this.invalidateAfterAbortedWrite(hash.slice(0, 2));
        throw err;
      }
      await this.syncSingleEntryAfterWriteUnlocked(realRoot, shardPath, hash, merged, preWrite);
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

    const preWrite = await this.capturePreWriteStampsForHashUnlocked(hash);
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
      this.invalidateAfterAbortedWrite(hash.slice(0, 2));
      throw err;
    }

    await this.syncSingleEntryAfterWriteUnlocked(realRoot, shardPath, hash, stored, preWrite);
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
   * Read, validate, and upsert a single sidecar + blob pair from disk into the
   * in-memory index. Returns `true` when an anomaly (unsafe path, oversized/
   * corrupt/wrong-shaped sidecar, hash mismatch, or missing blob) was observed
   * so the enclosing shard stays marked for strict re-checks.
   */
  private async loadAndIndexSingleEntryUnlocked(
    realRoot: string,
    shardName: string,
    shardRealPath: string,
    stem: string,
  ): Promise<boolean> {
    const sidecarPath = path.join(shardRealPath, `${stem}.json`);
    const sidecarRes = await this.verifyRegularFileDetailedBigInt(realRoot, sidecarPath);
    if (!sidecarRes.ok) {
      this.indexRemoveHash(stem);
      return !sidecarRes.missing;
    }
    if (sidecarRes.size > this.maxSidecarBytes) {
      this.emitDiagnostic(
        'oversized_sidecar',
        sidecarRes.realPath,
        `sidecar size ${sidecarRes.size} bytes exceeds maxSidecarBytes (${this.maxSidecarBytes})`,
      );
      this.indexRemoveHash(stem);
      return true;
    }

    let parsed: unknown;
    try {
      const json = await fs.readFile(sidecarRes.realPath, 'utf-8');
      parsed = JSON.parse(json);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.emitDiagnostic('corrupt_sidecar', sidecarRes.realPath, `failed to read/parse sidecar JSON: ${reason}`);
      this.indexRemoveHash(stem);
      return true;
    }
    const shapeError = validateAssetMetadataShape(parsed);
    if (shapeError !== null) {
      this.emitDiagnostic(
        'invalid_sidecar_shape',
        sidecarRes.realPath,
        `sidecar JSON failed AssetMetadata shape validation: ${shapeError} — remove the corrupt sidecar or re-put the asset`,
      );
      this.indexRemoveHash(stem);
      return true;
    }
    const validMeta = parsed as AssetMetadata;
    if (validMeta.hash !== stem || validMeta.hash.slice(0, 2) !== shardName) {
      this.emitDiagnostic(
        'hash_mismatch',
        sidecarRes.realPath,
        `sidecar hash "${validMeta.hash}" does not match filename stem "${stem}"`,
      );
      this.indexRemoveHash(stem);
      return true;
    }

    const blobPath = path.join(shardRealPath, `${validMeta.hash}.bin`);
    const blobRes = await this.verifyRegularFileDetailedBigInt(realRoot, blobPath);
    if (!blobRes.ok) {
      if (blobRes.missing) {
        this.emitDiagnostic(
          'missing_blob',
          blobPath,
          `orphaned ghost sidecar "${sidecarRes.realPath}" references missing blob "${validMeta.hash}.bin" — call delete("${validMeta.hash}") to clean up the ghost sidecar or re-put the asset bytes`,
        );
      }
      this.indexRemoveHash(stem);
      return true;
    }

    const overlaid = cloneMetadata(validMeta);
    overlaid.sizeBytes = blobRes.size;
    this.indexUpsertEntry({
      meta: overlaid,
      actualBytes: blobRes.size,
      shard: shardName,
      sidecarPath: sidecarRes.realPath,
      blobPath: blobRes.realPath,
      sidecarStat: sidecarRes.stat,
      blobStat: blobRes.stat,
    });
    return false;
  }

  /**
   * Stat-validate a cached entry against disk without re-reading unchanged
   * `.json` sidecars. Reloads only when the sidecar stat stamp changes, and
   * updates actual `.bin` size or emits diagnostics when the blob changes or
   * disappears.
   */
  private async revalidateSingleEntryUnlocked(
    realRoot: string,
    entry: IndexedAsset,
  ): Promise<void> {
    const hash = entry.meta.hash;
    const shardObj = this.shards.get(entry.shard);
    const [sRes, bRes] = await Promise.all([
      lstatBigIntSafe(entry.sidecarPath),
      lstatBigIntSafe(entry.blobPath),
    ]);

    if (!sRes.ok) {
      if (!sRes.missing) {
        this.emitIoErrorIfNotEnoent(entry.sidecarPath, 'inspecting regular file', sRes.err);
        if (shardObj) shardObj.hasAnomalies = true;
      }
      this.indexRemoveHash(hash);
      return;
    }
    if (sRes.stat.isSymbolicLink() || !sRes.stat.isFile()) {
      this.emitDiagnostic('unsafe_path', entry.sidecarPath, 'file path is a symlink or non-regular file');
      this.indexRemoveHash(hash);
      if (shardObj) shardObj.hasAnomalies = true;
      return;
    }
    if (!sameFileStat(entry.sidecarStat, sRes.stat)) {
      const shardRealPath = shardObj?.realPath ?? path.dirname(entry.sidecarPath);
      const hadAnomaly = await this.loadAndIndexSingleEntryUnlocked(
        realRoot,
        entry.shard,
        shardRealPath,
        hash,
      );
      if (hadAnomaly && shardObj) shardObj.hasAnomalies = true;
      return;
    }

    // Sidecar is unchanged — validate blob stat stamp and size without reading JSON.
    if (!bRes.ok) {
      if (bRes.missing) {
        this.emitDiagnostic(
          'missing_blob',
          entry.blobPath,
          `orphaned ghost sidecar "${entry.sidecarPath}" references missing blob "${hash}.bin" — call delete("${hash}") to clean up the ghost sidecar or re-put the asset bytes`,
        );
      } else {
        this.emitIoErrorIfNotEnoent(entry.blobPath, 'inspecting regular file', bRes.err);
      }
      this.indexRemoveHash(hash);
      if (shardObj) shardObj.hasAnomalies = true;
      return;
    }
    if (bRes.stat.isSymbolicLink() || !bRes.stat.isFile()) {
      this.emitDiagnostic('unsafe_path', entry.blobPath, 'file path is a symlink or non-regular file');
      this.indexRemoveHash(hash);
      if (shardObj) shardObj.hasAnomalies = true;
      return;
    }
    if (!sameFileStat(entry.blobStat, bRes.stat)) {
      if (bRes.stat.ino !== entry.blobStat.ino) {
        try {
          const realBlob = await fs.realpath(entry.blobPath);
          if (!isContainedPath(realRoot, realBlob)) {
            this.emitDiagnostic('unsafe_path', entry.blobPath, 'file path escapes store root');
            this.indexRemoveHash(hash);
            if (shardObj) shardObj.hasAnomalies = true;
            return;
          }
          entry.blobPath = realBlob;
        } catch (err) {
          this.emitIoErrorIfNotEnoent(entry.blobPath, 'inspecting regular file', err);
          this.indexRemoveHash(hash);
          if (shardObj) shardObj.hasAnomalies = true;
          return;
        }
      }
      this.indexUpdateBlobSize(entry, Number(bRes.stat.size), toFileStatStamp(bRes.stat));
    }
  }

  /**
   * Hydrate or strictly sync the root directory and shard directories with
   * bounded concurrency (at most {@link SCAN_CONCURRENCY} active FS ops across
   * both shard discovery and sidecar loading). Populates `scannedShards` with
   * every shard whose entries were already validated during this pass.
   */
  private async syncRootAndShardsUnlocked(scannedShards: Set<string>): Promise<string | null> {
    if (this.consistency === 'single-writer' && this.indexHydrated) {
      return this.indexedRealRoot;
    }

    const realRoot = await this.resolveRoot();
    if (!realRoot) {
      this.indexReset();
      this.indexHydrated = true;
      this.indexedRealRoot = null;
      return null;
    }

    const rootRes = await lstatBigIntSafe(realRoot);
    if (!rootRes.ok || rootRes.stat.isSymbolicLink() || !rootRes.stat.isDirectory()) {
      if (!rootRes.ok && !rootRes.missing) {
        this.emitIoErrorIfNotEnoent(realRoot, 'inspecting store root', rootRes.err);
      }
      this.indexReset();
      this.indexHydrated = true;
      this.indexedRealRoot = null;
      return null;
    }

    if (this.indexHydrated && this.indexedRealRoot !== realRoot) {
      this.indexReset();
    }

    const isCold = !this.indexHydrated;
    const rootChanged =
      isCold ||
      !this.rootDirStat ||
      !sameDirStat(this.rootDirStat, rootRes.stat) ||
      this.rootHasUnsafeShards;

    const shardNamesToInspect: string[] = [];
    if (rootChanged) {
      let diskEntries: string[];
      try {
        diskEntries = await fs.readdir(realRoot);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code === 'ENOENT') {
          this.indexReset();
          this.indexHydrated = true;
          this.indexedRealRoot = null;
          return null;
        }
        this.emitIoErrorIfNotEnoent(realRoot, 'listing store root directory', err);
        return null;
      }
      this.rootHasUnsafeShards = false;
      this.rootDirStat = toDirStatStamp(rootRes.stat);
      this.indexedRealRoot = realRoot;

      const diskShards = new Set<string>();
      for (const name of diskEntries) {
        if (SHARD_RE.test(name)) {
          diskShards.add(name);
          shardNamesToInspect.push(name);
        }
      }
      for (const knownShard of [...this.shards.keys()]) {
        if (!diskShards.has(knownShard)) {
          this.indexRemoveShard(knownShard);
        }
      }
    } else {
      for (const knownShard of this.shards.keys()) {
        shardNamesToInspect.push(knownShard);
      }
    }

    type ShardWorkItem = {
      shardName: string;
      shardRealPath: string;
      stem: string;
    };
    const workItems: ShardWorkItem[] = [];

    // Stage 1: inspect shard directories concurrently and gather stems from any
    // newly discovered, modified, or previously anomalous shards.
    await mapConcurrent(shardNamesToInspect, SCAN_CONCURRENCY, async (shardName) => {
      const shardPath = path.join(realRoot, shardName);
      const existingShard = this.shards.get(shardName);

      let shardRealPath: string;
      let shardStat: DirStatStamp;
      let needsScan = false;

      if (!existingShard) {
        const verified = await this.verifyShardDirBigInt(realRoot, shardPath);
        if (!verified.ok) {
          if (verified.unsafe) this.rootHasUnsafeShards = true;
          return;
        }
        shardRealPath = verified.realPath;
        shardStat = verified.stat;
        needsScan = true;
      } else {
        const stRes = await lstatBigIntSafe(shardPath);
        if (!stRes.ok) {
          if (!stRes.missing) {
            this.emitIoErrorIfNotEnoent(shardPath, 'inspecting shard directory', stRes.err);
          }
          this.indexRemoveShard(shardName);
          return;
        }
        if (stRes.stat.isSymbolicLink() || !stRes.stat.isDirectory()) {
          this.emitDiagnostic('unsafe_path', shardPath, 'shard path is a symlink or non-directory');
          this.indexRemoveShard(shardName);
          this.rootHasUnsafeShards = true;
          return;
        }

        const dirChanged = !existingShard.stat || !sameDirStat(existingShard.stat, stRes.stat);
        if (!dirChanged && !existingShard.hasAnomalies) {
          return;
        }

        if (!existingShard.stat || existingShard.stat.ino !== stRes.stat.ino) {
          const verified = await this.verifyShardDirBigInt(realRoot, shardPath);
          if (!verified.ok) {
            this.indexRemoveShard(shardName);
            if (verified.unsafe) this.rootHasUnsafeShards = true;
            return;
          }
          shardRealPath = verified.realPath;
          shardStat = verified.stat;
        } else {
          shardRealPath = existingShard.realPath;
          shardStat = toDirStatStamp(stRes.stat);
        }
        needsScan = true;
      }

      if (!needsScan) return;

      let files: string[];
      try {
        files = await fs.readdir(shardRealPath);
      } catch (err) {
        this.emitIoErrorIfNotEnoent(shardRealPath, 'listing shard directory', err);
        return;
      }

      let shardObj = this.shards.get(shardName);
      if (!shardObj) {
        shardObj = {
          shard: shardName,
          realPath: shardRealPath,
          stat: shardStat,
          hashes: new Set(),
          hasAnomalies: false,
        };
        this.shards.set(shardName, shardObj);
      } else {
        shardObj.realPath = shardRealPath;
        shardObj.stat = shardStat;
        shardObj.hasAnomalies = false;
      }

      const stemSet = new Set<string>();
      for (const file of files) {
        if (!file.endsWith('.json')) continue;
        const stem = file.slice(0, -'.json'.length);
        if (!isValidHash(stem) || stem.slice(0, 2) !== shardName) continue;
        stemSet.add(stem);
        workItems.push({ shardName, shardRealPath, stem });
      }
      for (const oldHash of [...shardObj.hashes]) {
        if (!stemSet.has(oldHash)) this.indexRemoveHash(oldHash);
      }
      scannedShards.add(shardName);
    });

    // Stage 2: stat-validate / load entries across all dirty shards using the
    // same flat bounded-concurrency pool so total active FS ops never exceed SCAN_CONCURRENCY.
    if (workItems.length > 0) {
      await mapConcurrent(workItems, SCAN_CONCURRENCY, async ({ shardName, shardRealPath, stem }) => {
        const expectedSidecar = path.join(shardRealPath, `${stem}.json`);
        const cached = this.entries.get(stem);
        if (cached && cached.shard === shardName && cached.sidecarPath === expectedSidecar) {
          await this.revalidateSingleEntryUnlocked(realRoot, cached);
          return;
        }
        const hadAnomaly = await this.loadAndIndexSingleEntryUnlocked(
          realRoot,
          shardName,
          shardRealPath,
          stem,
        );
        if (hadAnomaly) {
          const shardObj = this.shards.get(shardName);
          if (shardObj) shardObj.hasAnomalies = true;
        }
      });
    }

    this.indexedRealRoot = realRoot;
    this.indexHydrated = true;
    return realRoot;
  }

  private async revalidateEntriesUnlocked(
    realRoot: string,
    hashes: readonly string[],
    alreadyScannedShards: ReadonlySet<string>,
  ): Promise<void> {
    if (this.consistency === 'single-writer' || hashes.length === 0) return;
    const toCheck: IndexedAsset[] = [];
    for (const hash of hashes) {
      const entry = this.entries.get(hash);
      if (!entry || alreadyScannedShards.has(entry.shard)) continue;
      toCheck.push(entry);
    }
    if (toCheck.length === 0) return;
    await mapConcurrent(toCheck, SCAN_CONCURRENCY, (entry) =>
      this.revalidateSingleEntryUnlocked(realRoot, entry),
    );
  }

  /**
   * Ensure the full index matches disk truth (root, shards, and all entries).
   * Used by unfiltered `list()`, `count()`, `totalBytes()`, `evictUntil()`, and
   * `enforceQuotaUnlocked()`.
   */
  private async syncIndexForFullReadUnlocked(): Promise<string | null> {
    const scannedShards = new Set<string>();
    const realRoot = await this.syncRootAndShardsUnlocked(scannedShards);
    if (!realRoot) return null;
    if (this.consistency === 'strict') {
      await this.revalidateEntriesUnlocked(realRoot, [...this.entries.keys()], scannedShards);
    }
    return realRoot;
  }

  private selectCandidateHashes(filter?: AssetFilter): string[] {
    if (filter?.kind && filter?.tag) {
      const kindSet = this.byKind.get(filter.kind);
      const tagSet = this.byTag.get(filter.tag);
      if (!kindSet || !tagSet) return [];
      const [smaller, larger] = kindSet.size <= tagSet.size ? [kindSet, tagSet] : [tagSet, kindSet];
      const out: string[] = [];
      for (const hash of smaller) {
        if (larger.has(hash)) out.push(hash);
      }
      return out;
    }
    if (filter?.tag) {
      const tagSet = this.byTag.get(filter.tag);
      return tagSet ? [...tagSet] : [];
    }
    if (filter?.kind) {
      const kindSet = this.byKind.get(filter.kind);
      return kindSet ? [...kindSet] : [];
    }
    return [...this.entries.keys()];
  }

  /**
   * List valid entries in the store using the stat-validated metadata index.
   * Filtered `{ kind, tag }` queries narrow candidates through the inverted
   * index before stat-validating matching entries, skipping full JSON re-reads
   * for unchanged sidecars (F-a920595e, F-fae05ab2, F-fa70326c).
   */
  private async listWithActualSizesUnlocked(
    filter?: AssetFilter,
  ): Promise<Array<{ meta: AssetMetadata; actualBytes: number }>> {
    const scannedShards = new Set<string>();
    const realRoot = await this.syncRootAndShardsUnlocked(scannedShards);
    if (!realRoot) return [];

    const candidates = this.selectCandidateHashes(filter);
    if (this.consistency === 'strict') {
      await this.revalidateEntriesUnlocked(realRoot, candidates, scannedShards);
    }

    const results: Array<{ meta: AssetMetadata; actualBytes: number }> = [];
    for (const hash of candidates) {
      const entry = this.entries.get(hash);
      if (!entry) continue;
      if (!filter || matchesFilter(entry.meta, filter)) {
        results.push({ meta: cloneMetadata(entry.meta), actualBytes: entry.actualBytes });
      }
    }
    return results;
  }

  async list(filter?: AssetFilter): Promise<AssetMetadata[]> {
    return this.withLock(async () => {
      const entries = await this.listWithActualSizesUnlocked(filter);
      return entries.map((e) => e.meta);
    });
  }

  async delete(hash: string): Promise<boolean> {
    return this.withLock(() => this.deleteUnlocked(hash));
  }

  private async deleteUnlocked(hash: string): Promise<boolean> {
    if (!isValidHash(hash)) return false;
    const realRoot = await this.resolveRoot();
    if (!realRoot) return false;
    const shardName = hash.slice(0, 2);
    const shard = await this.verifyShardDir(realRoot, path.join(realRoot, shardName));
    if (!shard) return false;

    const preWrite = await this.capturePreWriteStampsForHashUnlocked(hash);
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
              if (blobDeleted && this.indexHydrated) {
                this.indexRemoveHash(hash);
                const shardObj = this.shards.get(shardName);
                if (shardObj) {
                  shardObj.hasAnomalies = true;
                  shardObj.stat = null;
                }
              }
              return blobDeleted;
            }
          }
        }
      }
    }
    if (!existed) return false;

    let shardRemoved = false;
    try {
      const remaining = await fs.readdir(shard);
      if (remaining.length === 0) {
        await fs.rmdir(shard);
        shardRemoved = true;
      }
    } catch {
      // Shard dir already gone or not empty.
    }

    if (this.indexHydrated) {
      this.indexRemoveHash(hash);
      if (shardRemoved) {
        this.indexRemoveShard(shardName);
      } else {
        const shardObj = this.shards.get(shardName);
        if (shardObj) {
          if (preWrite.shardMatches) {
            const postShard = await lstatBigIntSafe(shard);
            shardObj.stat =
              postShard.ok && !postShard.stat.isSymbolicLink() && postShard.stat.isDirectory()
                ? toDirStatStamp(postShard.stat)
                : null;
          } else {
            shardObj.stat = null;
          }
        }
      }
      if (preWrite.rootMatches) {
        const postRoot = await lstatBigIntSafe(realRoot);
        this.rootDirStat =
          postRoot.ok && !postRoot.stat.isSymbolicLink() && postRoot.stat.isDirectory()
            ? toDirStatStamp(postRoot.stat)
            : null;
      } else {
        this.rootDirStat = null;
      }
    }

    return true;
  }

  async count(): Promise<number> {
    return this.withLock(async () => {
      const realRoot = await this.syncIndexForFullReadUnlocked();
      return realRoot ? this.entries.size : 0;
    });
  }

  async totalBytes(): Promise<number> {
    return this.withLock(async () => {
      const realRoot = await this.syncIndexForFullReadUnlocked();
      return realRoot ? this.indexedTotalBytes : 0;
    });
  }

  async evictUntil(quota: StoreQuota, keepHashes?: readonly string[]): Promise<number> {
    validateStoreQuota(quota);
    return this.withLock(() => this.evictUntilUnlocked(quota, keepHashes));
  }

  private async evictUntilUnlocked(
    quota: StoreQuota,
    keepHashes?: readonly string[],
  ): Promise<number> {
    const realRoot = await this.syncIndexForFullReadUnlocked();
    if (!realRoot || this.entries.size === 0) return 0;

    const sizeByHash = new Map<string, number>();
    const metas: AssetMetadata[] = [];
    let bytes = this.indexedTotalBytes;
    for (const e of this.entries.values()) {
      sizeByHash.set(e.meta.hash, e.actualBytes);
      metas.push(cloneMetadata(e.meta));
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
      const preWrite = await this.capturePreWriteStampsForHashUnlocked(hash);
      const { realRoot, shardPath } = await this.ensureSafeShardDir(hash);
      const merged = applyPinFlags(existing, true);
      try {
        await this.writeFileAtomic(
          realRoot,
          path.join(shardPath, `${hash}.json`),
          JSON.stringify(merged, null, 2),
        );
      } catch (err) {
        this.invalidateAfterAbortedWrite(hash.slice(0, 2));
        throw err;
      }
      await this.syncSingleEntryAfterWriteUnlocked(realRoot, shardPath, hash, merged, preWrite);
      return true;
    });
  }

  async unpin(hash: string): Promise<boolean> {
    return this.withLock(async () => {
      const existing = await this.readSidecarUnlocked(hash);
      if (!existing || !(await this.hasUnlocked(hash))) return false;
      const preWrite = await this.capturePreWriteStampsForHashUnlocked(hash);
      const { realRoot, shardPath } = await this.ensureSafeShardDir(hash);
      const merged = applyPinFlags(existing, false);
      try {
        await this.writeFileAtomic(
          realRoot,
          path.join(shardPath, `${hash}.json`),
          JSON.stringify(merged, null, 2),
        );
      } catch (err) {
        this.invalidateAfterAbortedWrite(hash.slice(0, 2));
        throw err;
      }
      await this.syncSingleEntryAfterWriteUnlocked(realRoot, shardPath, hash, merged, preWrite);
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
    const preWrite = await this.capturePreWriteStampsForHashUnlocked(hash);
    try {
      const { realRoot, shardPath } = await this.ensureSafeShardDir(hash);
      await this.writeFileAtomic(
        realRoot,
        path.join(shardPath, `${hash}.json`),
        JSON.stringify(merged, null, 2),
      );
      await this.syncSingleEntryAfterWriteUnlocked(realRoot, shardPath, hash, merged, preWrite);
      return true;
    } catch (err) {
      this.invalidateAfterAbortedWrite(hash.slice(0, 2));
      const reason = err instanceof Error ? err.message : String(err);
      this.emitDiagnostic('touch_failed', path.join(this.root, hash.slice(0, 2), `${hash}.json`), `failed to stamp accessedAt: ${reason}`);
      return false;
    }
  }

  /**
   * Enforce quota before writing a new blob (or repairing a missing/corrupt blob).
   * Uses the stat-validated in-memory index (F-bcdf47b4), feasibility pre-check
   * before eviction (F-e2508f74), and actual .bin sizes for quota accounting
   * (F-fa70326c).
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
    await this.syncIndexForFullReadUnlocked();
    const metasWithActualSizes: AssetMetadata[] = [];
    for (const e of this.entries.values()) {
      metasWithActualSizes.push(cloneMetadata(e.meta));
    }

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
