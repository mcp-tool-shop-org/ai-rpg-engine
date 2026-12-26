// @ai-rpg-engine/asset-registry/browser — 100% browser-pure content-addressed asset storage

export type {
  AssetKind,
  AssetMetadata,
  AssetRef,
  AssetFilter,
  AssetInput,
  AssetStore,
  AssetGetOptions,
  QuotaPolicy,
  StoreQuota,
} from './types.js';

export { VALID_ASSET_KINDS } from './types.js';

export { hashBytes, isValidHash } from './hash.js';
export { matchesFilter, validateAssetInput } from './filter.js';
export { MemoryAssetStore } from './memory-store.js';
export {
  OverQuotaError,
  type OverQuotaReason,
  type OverQuotaErrorInfo,
  VALID_QUOTA_POLICIES,
  validateStoreQuota,
  isProtectedAsset,
  sortOldestFirst,
  assertQuotaFeasible,
} from './quota.js';
