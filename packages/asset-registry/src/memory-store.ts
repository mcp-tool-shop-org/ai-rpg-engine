// In-memory asset store — useful for testing and ephemeral sessions

import type { AssetMetadata, AssetInput, AssetFilter, AssetGetOptions, AssetStore, StoreQuota } from './types.js';
import { hashBytes } from './hash.js';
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

export class MemoryAssetStore implements AssetStore {
  /** Browser-pure async mutex serializing mutating store operations (F-6b0db040). */
  private writeQueue: Promise<void> = Promise.resolve();
  private data = new Map<string, Uint8Array>();
  private meta = new Map<string, AssetMetadata>();

  constructor(private readonly quota?: StoreQuota) {
    if (quota !== undefined) validateStoreQuota(quota);
  }

  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.writeQueue;
    let release!: () => void;
    this.writeQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    return prev.then(fn).finally(release);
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
    const existing = this.meta.get(hash);
    if (existing) {
      const mergedTags = unionTags(existing.tags, input.tags);
      const needsPin = tagsRequestPin(mergedTags ?? existing.tags) && (existing.pinned !== true || existing.keep !== true);
      if (!mergedTags && !needsPin) return cloneMetadata(existing);
      const base: AssetMetadata = { ...existing, tags: mergedTags ?? [...existing.tags] };
      const merged = needsPin ? applyPinFlags(base, true) : base;
      this.meta.set(hash, merged);
      return cloneMetadata(merged);
    }

    this.enforceQuotaUnlocked(data.length);

    const now = new Date().toISOString();
    const metadata: AssetMetadata = {
      hash,
      kind: input.kind,
      mimeType: input.mimeType,
      width: input.width,
      height: input.height,
      sizeBytes: data.length,
      // Clone tags on put so the Map is not aliased to the caller's array
      // (F-b2b8a190). File stringify/re-parse already isolates; Memory must
      // copy explicitly.
      tags: input.tags ? [...input.tags] : [],
      createdAt: now,
      accessedAt: now,
      source: input.source,
    };
    const stored = tagsRequestPin(metadata.tags) ? applyPinFlags(metadata, true) : metadata;

    this.data.set(hash, new Uint8Array(data));
    this.meta.set(hash, stored);
    return cloneMetadata(stored);
  }

  async get(hash: string, opts?: AssetGetOptions): Promise<Uint8Array | null> {
    const bytes = this.data.get(hash);
    if (!bytes) return null;
    // Honor the AssetStore verify contract for parity with FileAssetStore —
    // in-memory bytes are keyed by their own digest, so this only fires if
    // something reached in and mutated the map.
    if (opts?.verify && hashBytes(bytes) !== hash) return null;
    const copy = new Uint8Array(bytes);
    if (opts?.touch !== false) {
      await this.withLock(async () => {
        this.stampNowUnlocked(hash);
      });
    }
    return copy;
  }

  async getMeta(hash: string): Promise<AssetMetadata | null> {
    const stored = this.meta.get(hash);
    return stored ? cloneMetadata(stored) : null;
  }

  async has(hash: string): Promise<boolean> {
    return this.data.has(hash);
  }

  async list(filter?: AssetFilter): Promise<AssetMetadata[]> {
    const all = [...this.meta.values()];
    const matched = filter ? all.filter((m) => matchesFilter(m, filter)) : all;
    return matched.map(cloneMetadata);
  }

  async delete(hash: string): Promise<boolean> {
    return this.withLock(async () => this.deleteUnlocked(hash));
  }

  private deleteUnlocked(hash: string): boolean {
    const existed = this.data.has(hash);
    this.data.delete(hash);
    this.meta.delete(hash);
    return existed;
  }

  async count(): Promise<number> {
    return this.data.size;
  }

  async totalBytes(): Promise<number> {
    let total = 0;
    for (const m of this.meta.values()) total += m.sizeBytes;
    return total;
  }

  async evictUntil(quota: StoreQuota, keepHashes?: readonly string[]): Promise<number> {
    validateStoreQuota(quota);
    return this.withLock(async () => this.evictUntilUnlocked(quota, keepHashes));
  }

  private evictUntilUnlocked(quota: StoreQuota, keepHashes?: readonly string[]): number {
    const all = [...this.meta.values()];
    const ordered = sortOldestFirst(all, keepHashes, quota.policy);
    let count = all.length;
    let bytes = all.reduce((s, m) => s + m.sizeBytes, 0);
    let n = 0;
    for (const meta of ordered) {
      const overCount = quota.maxCount !== undefined && count > quota.maxCount;
      const overBytes = quota.maxBytes !== undefined && bytes > quota.maxBytes;
      if (!overCount && !overBytes) break;
      const deleted = this.deleteUnlocked(meta.hash);
      if (deleted) {
        count--;
        bytes -= meta.sizeBytes;
        n++;
      }
    }
    return n;
  }

  async pin(hash: string): Promise<boolean> {
    return this.withLock(async () => {
      const stored = this.meta.get(hash);
      if (!stored) return false;
      this.meta.set(hash, applyPinFlags(stored, true));
      return true;
    });
  }

  async unpin(hash: string): Promise<boolean> {
    return this.withLock(async () => {
      const stored = this.meta.get(hash);
      if (!stored) return false;
      this.meta.set(hash, applyPinFlags(stored, false));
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
        if (this.stampNowUnlocked(h)) n++;
      }
      return n;
    });
  }

  private stampNowUnlocked(hash: string): boolean {
    const stored = this.meta.get(hash);
    if (!stored || !this.data.has(hash)) return false;
    this.meta.set(hash, stampAccessed(stored, new Date().toISOString()));
    return true;
  }

  /** New-blob puts only — hash-hits never consume quota (CAS identity). */
  private enforceQuotaUnlocked(incomingBytes: number): void {
    const quota = this.quota;
    if (!quota) return;
    const all = [...this.meta.values()];
    assertQuotaFeasible(all, quota, incomingBytes);
    if (isEvictingPolicy(quota.policy)) {
      this.evictUntilUnlocked(reserveQuota(quota, incomingBytes));
    }
    const count = this.data.size;
    let bytes = 0;
    for (const m of this.meta.values()) bytes += m.sizeBytes;
    if (wouldExceedQuota(count, bytes, quota, 1, incomingBytes)) {
      let protectedCount = 0;
      let protectedBytes = 0;
      for (const m of this.meta.values()) {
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
