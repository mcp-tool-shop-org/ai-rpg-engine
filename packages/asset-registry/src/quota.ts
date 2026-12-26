// Store quota helpers — shared by MemoryAssetStore and FileAssetStore (F-158910cc)

import type { AssetMetadata, QuotaPolicy, StoreQuota } from './types.js';

export const VALID_QUOTA_POLICIES: readonly QuotaPolicy[] = [
  'reject',
  'evict-oldest',
  'evict-lru',
];

function describeQuotaValue(v: unknown): string {
  if (v === undefined) return 'undefined';
  if (v === null) return 'null';
  if (typeof v === 'number') {
    if (Number.isNaN(v)) return 'NaN';
    if (v === Infinity) return 'Infinity';
    if (v === -Infinity) return '-Infinity';
    return String(v);
  }
  if (typeof v === 'string') return JSON.stringify(v);
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

/**
 * Validate a {@link StoreQuota} before enforcing or configuring limits (F-4ec34fbc).
 * Rejects NaN/Infinity/negative maxBytes, non-integer/negative/non-finite maxCount,
 * and unknown policy strings instead of silently disabling quota enforcement.
 */
export function validateStoreQuota(quota: StoreQuota): void {
  if (quota === null || typeof quota !== 'object' || Array.isArray(quota)) {
    throw new TypeError(
      `[asset-registry] StoreQuota must be an object (got ${describeQuotaValue(quota)})`,
    );
  }
  if (
    typeof quota.policy !== 'string' ||
    !(VALID_QUOTA_POLICIES as readonly string[]).includes(quota.policy)
  ) {
    throw new RangeError(
      `[asset-registry] StoreQuota.policy must be one of: ${VALID_QUOTA_POLICIES.join(', ')} ` +
        `(got ${describeQuotaValue(quota.policy)})`,
    );
  }
  if (quota.maxBytes !== undefined) {
    if (
      typeof quota.maxBytes !== 'number' ||
      !Number.isFinite(quota.maxBytes) ||
      quota.maxBytes < 0
    ) {
      throw new RangeError(
        `[asset-registry] StoreQuota.maxBytes must be a finite non-negative number ` +
          `(got ${describeQuotaValue(quota.maxBytes)})`,
      );
    }
  }
  if (quota.maxCount !== undefined) {
    if (
      typeof quota.maxCount !== 'number' ||
      !Number.isFinite(quota.maxCount) ||
      !Number.isInteger(quota.maxCount) ||
      quota.maxCount < 0
    ) {
      throw new RangeError(
        `[asset-registry] StoreQuota.maxCount must be a finite non-negative integer ` +
          `(got ${describeQuotaValue(quota.maxCount)})`,
      );
    }
  }
}

export type OverQuotaReason =
  | 'single_item_too_large'
  | 'zero_capacity'
  | 'pinned_saturation'
  | 'reject';

export type OverQuotaErrorInfo = {
  sizeBytes: number;
  count: number;
  quota: StoreQuota;
  incomingBytes?: number;
  protectedCount?: number;
  protectedBytes?: number;
  reason?: OverQuotaReason;
};

function formatOverQuotaDetail(info: OverQuotaErrorInfo): string {
  const effectiveReason: OverQuotaReason | undefined =
    info.reason ??
    (info.quota.maxCount !== undefined && info.quota.maxCount < 1
      ? 'zero_capacity'
      : info.quota.maxBytes !== undefined &&
          info.incomingBytes !== undefined &&
          info.incomingBytes > info.quota.maxBytes
        ? 'single_item_too_large'
        : info.quota.policy === 'reject'
          ? 'reject'
          : undefined);

  if (effectiveReason === 'zero_capacity') {
    return `quota.maxCount (${info.quota.maxCount}) is below 1 so no asset can be stored — raise quota.maxCount to at least 1.`;
  }
  if (effectiveReason === 'single_item_too_large') {
    const incoming = info.incomingBytes ?? info.sizeBytes;
    return (
      `incoming asset (${incoming} bytes) exceeds quota.maxBytes (${info.quota.maxBytes}) ` +
      'even in an empty store — raise quota.maxBytes or store a smaller asset.'
    );
  }
  if (effectiveReason === 'pinned_saturation') {
    const pCount = info.protectedCount ?? 0;
    const pBytes = info.protectedBytes ?? 0;
    return (
      `policy=${info.quota.policy} cannot free enough room because pinned/protected assets ` +
      `occupy count=${pCount}, bytes=${pBytes} — unpin assets, delete assets, or raise the quota.`
    );
  }
  if (effectiveReason === 'reject') {
    return 'policy=reject — delete assets or raise the quota.';
  }
  const protectedNote =
    info.protectedCount !== undefined || info.protectedBytes !== undefined
      ? ` (protected count=${info.protectedCount ?? 0}, bytes=${info.protectedBytes ?? 0})`
      : '';
  return `policy=${info.quota.policy} could not free enough room for this put${protectedNote} — unpin assets, delete assets, or raise the quota.`;
}

/**
 * Typed failure when a put would exceed StoreQuota under policy `'reject'`,
 * or when an evicting policy cannot fit the incoming blob.
 */
export class OverQuotaError extends Error {
  readonly code = 'over_quota' as const;
  readonly sizeBytes: number;
  readonly count: number;
  readonly quota: StoreQuota;
  readonly incomingBytes?: number;
  readonly protectedCount?: number;
  readonly protectedBytes?: number;
  readonly reason?: OverQuotaReason;

  constructor(info: OverQuotaErrorInfo) {
    const limits: string[] = [];
    if (info.quota.maxBytes !== undefined) limits.push(`maxBytes=${info.quota.maxBytes}`);
    if (info.quota.maxCount !== undefined) limits.push(`maxCount=${info.quota.maxCount}`);
    const incomingPart =
      info.incomingBytes !== undefined ? `, incomingBytes=${info.incomingBytes}` : '';
    super(
      `[asset-registry] store over quota (${limits.join(', ') || 'no limits'}): ` +
        `count=${info.count}, sizeBytes=${info.sizeBytes}${incomingPart}. ` +
        formatOverQuotaDetail(info),
    );
    this.name = 'OverQuotaError';
    this.sizeBytes = info.sizeBytes;
    this.count = info.count;
    this.quota = info.quota;
    this.incomingBytes = info.incomingBytes;
    this.protectedCount = info.protectedCount;
    this.protectedBytes = info.protectedBytes;
    this.reason = info.reason;
  }
}

/** True when adding `extraCount` / `extraBytes` would exceed the quota ceilings. */
export function wouldExceedQuota(
  count: number,
  bytes: number,
  quota: StoreQuota | undefined,
  extraCount: number,
  extraBytes: number,
): boolean {
  if (!quota) return false;
  validateStoreQuota(quota);
  if (quota.maxCount !== undefined && count + extraCount > quota.maxCount) return true;
  if (quota.maxBytes !== undefined && bytes + extraBytes > quota.maxBytes) return true;
  return false;
}

/**
 * Feasibility pre-check BEFORE evicting any unpinned entries (F-e2508f74, F-9076c282).
 *
 * Throws {@link OverQuotaError} immediately — leaving the entire cache intact —
 * when:
 * - `quota.maxCount < 1` or `incomingBytes > quota.maxBytes` (impossible even in an empty store)
 * - `policy === 'reject'` and adding the blob exceeds `quota`
 * - an evicting policy cannot fit the incoming blob alongside protected/pinned assets
 *   even if every unpinned asset were evicted.
 */
export function assertQuotaFeasible(
  all: readonly AssetMetadata[],
  quota: StoreQuota,
  incomingBytes: number,
  keepHashes?: readonly string[],
): void {
  validateStoreQuota(quota);
  const totalCount = all.length;
  const totalBytes = all.reduce((s, m) => s + m.sizeBytes, 0);

  if (quota.maxCount !== undefined && quota.maxCount < 1) {
    throw new OverQuotaError({
      sizeBytes: totalBytes + incomingBytes,
      count: totalCount + 1,
      quota,
      incomingBytes,
      reason: 'zero_capacity',
    });
  }

  if (quota.maxBytes !== undefined && incomingBytes > quota.maxBytes) {
    throw new OverQuotaError({
      sizeBytes: totalBytes + incomingBytes,
      count: totalCount + 1,
      quota,
      incomingBytes,
      reason: 'single_item_too_large',
    });
  }

  if (!isEvictingPolicy(quota.policy)) {
    if (wouldExceedQuota(totalCount, totalBytes, quota, 1, incomingBytes)) {
      throw new OverQuotaError({
        sizeBytes: totalBytes + incomingBytes,
        count: totalCount + 1,
        quota,
        incomingBytes,
        reason: 'reject',
      });
    }
    return;
  }

  const keep = keepHashes && keepHashes.length > 0 ? new Set(keepHashes) : undefined;
  let protectedCount = 0;
  let protectedBytes = 0;
  for (const m of all) {
    if (isProtectedAsset(m, keep)) {
      protectedCount++;
      protectedBytes += m.sizeBytes;
    }
  }
  if (wouldExceedQuota(protectedCount, protectedBytes, quota, 1, incomingBytes)) {
    throw new OverQuotaError({
      sizeBytes: totalBytes + incomingBytes,
      count: totalCount + 1,
      quota,
      incomingBytes,
      protectedCount,
      protectedBytes,
      reason: 'pinned_saturation',
    });
  }
}

/** True when quota eviction must skip this asset (F-0b108b56). */
export function isProtectedAsset(
  meta: AssetMetadata,
  keepHashes?: ReadonlySet<string>,
): boolean {
  if (meta.pinned === true || meta.keep === true) return true;
  if (meta.tags.includes('pinned') || meta.tags.includes('keep')) return true;
  if (keepHashes?.has(meta.hash)) return true;
  return false;
}

/** Recency key for LRU: last show, else createdAt (legacy sidecars). */
function recencyKey(meta: AssetMetadata): string {
  return meta.accessedAt ?? meta.createdAt;
}

/** Deterministic UTF-16 code-unit ordering (locale-independent; F-4e83938e). */
function compareCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Chronological ISO 8601 comparison with deterministic code-unit fallback when
 * either timestamp cannot be parsed (F-4e83938e).
 */
function compareTimestamp(a: string, b: string): number {
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (!Number.isNaN(ta) && !Number.isNaN(tb)) {
    if (ta !== tb) return ta < tb ? -1 : 1;
    return 0;
  }
  return compareCodeUnit(a, b);
}

/**
 * Oldest-first so evictUntil is deterministic across backends.
 * Pinned/keep assets and `keepHashes` are omitted so eviction cannot drop them.
 * `'evict-lru'` orders by `accessedAt` then `createdAt` then hash (F-caad5a4d);
 * every other policy keeps createdAt FIFO.
 */
export function sortOldestFirst(
  metas: readonly AssetMetadata[],
  keepHashes?: readonly string[],
  policy?: QuotaPolicy,
): AssetMetadata[] {
  const keep = keepHashes && keepHashes.length > 0 ? new Set(keepHashes) : undefined;
  const lru = policy === 'evict-lru';
  return metas
    .filter((m) => !isProtectedAsset(m, keep))
    .sort((a, b) => {
      if (lru) {
        const recency = compareTimestamp(recencyKey(a), recencyKey(b));
        if (recency !== 0) return recency;
      }
      return compareTimestamp(a.createdAt, b.createdAt) || compareCodeUnit(a.hash, b.hash);
    });
}

/** Apply or clear pin/keep flags and the matching tags (F-0b108b56). */
export function applyPinFlags(meta: AssetMetadata, pinned: boolean): AssetMetadata {
  const tags = pinned
    ? (meta.tags.includes('pinned') ? [...meta.tags] : [...meta.tags, 'pinned'])
    : meta.tags.filter((t) => t !== 'pinned' && t !== 'keep');
  const next: AssetMetadata = { ...meta, tags };
  if (pinned) {
    next.pinned = true;
    next.keep = true;
  } else {
    delete next.pinned;
    delete next.keep;
  }
  return next;
}

/** First-write pin when the caller already tagged the asset `pinned`/`keep`. */
export function tagsRequestPin(tags: readonly string[] | undefined): boolean {
  return Boolean(tags?.includes('pinned') || tags?.includes('keep'));
}

/**
 * Ceilings that leave room for one incoming put of `incomingBytes`.
 * Used by evict-oldest put: shrink the live store first, then write.
 */
export function reserveQuota(quota: StoreQuota, incomingBytes: number): StoreQuota {
  return {
    policy: quota.policy,
    maxBytes: quota.maxBytes !== undefined ? Math.max(0, quota.maxBytes - incomingBytes) : undefined,
    maxCount: quota.maxCount !== undefined ? Math.max(0, quota.maxCount - 1) : undefined,
  };
}

/** True when a put should shrink the store before writing. */
export function isEvictingPolicy(policy: QuotaPolicy): boolean {
  return policy === 'evict-oldest' || policy === 'evict-lru';
}

/** Stamp last-access time (F-caad5a4d). */
export function stampAccessed(meta: AssetMetadata, at: string): AssetMetadata {
  return { ...meta, accessedAt: at };
}
