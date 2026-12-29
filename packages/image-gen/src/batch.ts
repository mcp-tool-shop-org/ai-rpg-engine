// Batch generation — roster/zone/icon fan-out with partial success.

import type {
  AssetFilter,
  AssetInput,
  AssetKind,
  AssetMetadata,
  AssetStore,
  AssetGetOptions,
} from '@ai-rpg-engine/asset-registry';
import {
  ensurePortrait,
  generatePortrait,
  generateBackground,
  ensureBackground,
  generateIcon,
  ensureIcon,
  ensurePortraitVariant,
  ensureBackgroundVariant,
  ensureIconVariant,
  ImageGenError,
  type PipelineOptions,
} from './pipeline.js';
import type {
  ImageProvider,
  PortraitRequest,
  SceneRequest,
  IconRequest,
  GenerationOptions,
} from './types.js';

export type BatchOptions = PipelineOptions & {
  /**
   * Max in-flight generations. Default 1 — ComfyUI's EmptyLatentImage stays
   * `batch_size: 1`, and a local GPU cannot usefully run concurrent queues.
   * Raise this for PlaceholderProvider / remote farms.
   */
  concurrency?: number;
  /** Fired after each request settles (success or isolated failure). */
  onProgress?: (info: BatchProgress) => void;
  /** Cancel queued (not in-flight) work. Already-started generates finish. */
  signal?: AbortSignal;
};

export type BatchProgress = {
  completed: number;
  total: number;
  index: number;
  ok: boolean;
};

export type BatchFailure<TRequest> = {
  ok: false;
  request: TRequest;
  error: ImageGenError | Error;
};

export type BatchItem<TRequest> = AssetMetadata | BatchFailure<TRequest>;

export type BatchResult<TRequest> = {
  results: BatchItem<TRequest>[];
};

export type PortraitBatchOptions = BatchOptions;
export type PortraitBatchProgress = BatchProgress;
export type PortraitBatchFailure = BatchFailure<PortraitRequest>;
export type PortraitBatchItem = BatchItem<PortraitRequest>;
export type PortraitBatchResult = BatchResult<PortraitRequest>;

export type SceneBatchOptions = BatchOptions;
export type SceneBatchFailure = BatchFailure<SceneRequest>;
export type SceneBatchItem = BatchItem<SceneRequest>;
export type SceneBatchResult = BatchResult<SceneRequest>;

export type IconBatchOptions = BatchOptions;
export type IconBatchFailure = BatchFailure<IconRequest>;
export type IconBatchItem = BatchItem<IconRequest>;
export type IconBatchResult = BatchResult<IconRequest>;

/**
 * One variant job for {@link ensurePortraitVariants} / scene / icon (F-1777850b).
 * `generation` is per-job so injured vs aged can use different denoise/control.
 */
export type VariantJob<TRequest> = {
  baseHash: string;
  request: TRequest;
  variant: string;
  generation?: GenerationOptions;
};

export type PortraitVariantJob = VariantJob<PortraitRequest>;
export type SceneVariantJob = VariantJob<SceneRequest>;
export type IconVariantJob = VariantJob<IconRequest>;

export type PortraitVariantBatchResult = BatchResult<PortraitVariantJob>;
export type SceneVariantBatchResult = BatchResult<SceneVariantJob>;
export type IconVariantBatchResult = BatchResult<IconVariantJob>;

export function isBatchFailure<TRequest>(item: BatchItem<TRequest>): item is BatchFailure<TRequest> {
  return (item as BatchFailure<TRequest>).ok === false;
}

export function isPortraitBatchFailure(item: PortraitBatchItem): item is PortraitBatchFailure {
  return isBatchFailure(item);
}

export function isSceneBatchFailure(item: SceneBatchItem): item is SceneBatchFailure {
  return isBatchFailure(item);
}

export function isIconBatchFailure(item: IconBatchItem): item is IconBatchFailure {
  return isBatchFailure(item);
}

function toFailure<TRequest>(err: unknown, request: TRequest): BatchFailure<TRequest> {
  if (err instanceof ImageGenError || err instanceof Error) {
    return { ok: false, request, error: err };
  }
  return { ok: false, request, error: new Error(String(err)) };
}

async function runPool<T>(
  count: number,
  concurrency: number,
  worker: (index: number) => Promise<T>,
): Promise<T[]> {
  const results: T[] = new Array(count);
  let next = 0;
  async function run(): Promise<void> {
    for (;;) {
      const i = next++;
      if (i >= count) return;
      results[i] = await worker(i);
    }
  }
  const n = Math.max(1, Math.min(concurrency, count));
  await Promise.all(Array.from({ length: n }, () => run()));
  return results;
}

type OneShot<TRequest> = (
  request: TRequest,
  provider: ImageProvider,
  store: AssetStore,
  opts?: PipelineOptions,
) => Promise<AssetMetadata>;

async function runBatch<TRequest>(
  requests: readonly TRequest[],
  provider: ImageProvider,
  store: AssetStore,
  opts: BatchOptions | undefined,
  one: OneShot<TRequest>,
  label: string,
): Promise<BatchResult<TRequest>> {
  if (!Array.isArray(requests)) {
    throw new Error(`[image-gen] batch ${label} require an array of requests`);
  }
  const rawConcurrency = opts?.concurrency ?? 1;
  if (typeof rawConcurrency !== 'number' || !Number.isFinite(rawConcurrency) || rawConcurrency < 1) {
    throw new Error(
      `[image-gen] concurrency must be a finite number >= 1 (got ${String(rawConcurrency)})`,
    );
  }
  const concurrency = Math.floor(rawConcurrency);
  const total = requests.length;
  if (total === 0) return { results: [] };

  const pipelineOpts: PipelineOptions | undefined = opts
    ? { generation: opts.generation, extraTags: opts.extraTags }
    : undefined;

  let completed = 0;
  const results = await runPool(total, concurrency, async (index) => {
    const request = requests[index];
    if (opts?.signal?.aborted) {
      completed += 1;
      opts.onProgress?.({ completed, total, index, ok: false });
      return { ok: false as const, request, error: new Error('Aborted') };
    }
    try {
      const meta = await one(request, provider, store, pipelineOpts);
      completed += 1;
      opts?.onProgress?.({ completed, total, index, ok: true });
      return meta;
    } catch (err) {
      completed += 1;
      opts?.onProgress?.({ completed, total, index, ok: false });
      return toFailure(err, request);
    }
  });

  return { results };
}

function cloneAssetMeta(meta: AssetMetadata): AssetMetadata {
  return { ...meta, tags: [...meta.tags] };
}

/**
 * Per-batch kind-filtered snapshot wrapper around an {@link AssetStore}.
 *
 * Batch `ensure*` helpers check `store.list({ kind, tag })` once per item.
 * Lazily loading `store.list({ kind })` at most once per batch and indexing by
 * tag removes quadratic store scans while keeping same-batch duplicate hits
 * coherent via `put()` / `get()` updates.
 */
function createKindSnapshotStore(store: AssetStore, kind: AssetKind): AssetStore {
  type KindSnapshot = {
    byHash: Map<string, AssetMetadata>;
    byTag: Map<string, Set<string>>;
  };

  let snapshotPromise: Promise<KindSnapshot> | null = null;
  let loadedSnapshot: KindSnapshot | null = null;

  function removeEntry(snapshot: KindSnapshot, hash: string): void {
    const prev = snapshot.byHash.get(hash);
    if (!prev) return;
    snapshot.byHash.delete(hash);
    for (const tag of prev.tags) {
      const set = snapshot.byTag.get(tag);
      if (set) {
        set.delete(hash);
        if (set.size === 0) snapshot.byTag.delete(tag);
      }
    }
  }

  function indexEntry(snapshot: KindSnapshot, meta: AssetMetadata): void {
    removeEntry(snapshot, meta.hash);
    const copy = cloneAssetMeta(meta);
    snapshot.byHash.set(copy.hash, copy);
    for (const tag of copy.tags) {
      let set = snapshot.byTag.get(tag);
      if (!set) {
        set = new Set();
        snapshot.byTag.set(tag, set);
      }
      set.add(copy.hash);
    }
  }

  function getSnapshot(): Promise<KindSnapshot> {
    if (loadedSnapshot) return Promise.resolve(loadedSnapshot);
    if (!snapshotPromise) {
      snapshotPromise = store.list({ kind }).then(
        (items) => {
          const snap: KindSnapshot = { byHash: new Map(), byTag: new Map() };
          for (const item of items) {
            if (item.kind === kind) indexEntry(snap, item);
          }
          loadedSnapshot = snap;
          return snap;
        },
        (err) => {
          snapshotPromise = null;
          throw err;
        },
      );
    }
    return snapshotPromise;
  }

  const overrides: Partial<AssetStore> = {
    async put(data: Uint8Array, input: AssetInput): Promise<AssetMetadata> {
      const meta = await store.put(data, input);
      if (meta.kind === kind && loadedSnapshot) {
        indexEntry(loadedSnapshot, meta);
      }
      return meta;
    },
    async get(hash: string, opts?: AssetGetOptions): Promise<Uint8Array | null> {
      const bytes = await store.get(hash, opts);
      if (bytes === null && loadedSnapshot) {
        removeEntry(loadedSnapshot, hash);
      }
      return bytes;
    },
    async list(filter?: AssetFilter): Promise<AssetMetadata[]> {
      if (
        !filter ||
        filter.kind !== kind ||
        filter.mimeType !== undefined ||
        filter.minSize !== undefined ||
        filter.maxSize !== undefined
      ) {
        return store.list(filter);
      }
      const snap = await getSnapshot();
      if (filter.tag) {
        const hashes = snap.byTag.get(filter.tag);
        if (!hashes || hashes.size === 0) return [];
        const out: AssetMetadata[] = [];
        for (const h of hashes) {
          const meta = snap.byHash.get(h);
          if (meta) out.push(cloneAssetMeta(meta));
        }
        return out;
      }
      return Array.from(snap.byHash.values(), cloneAssetMeta);
    },
  };

  return new Proxy(store, {
    get(target, prop, receiver) {
      if (Object.prototype.hasOwnProperty.call(overrides, prop)) {
        return overrides[prop as keyof AssetStore];
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/** Generate every request; isolate ImageGenError per item so one timeout does not abort the roster. */
export async function generatePortraits(
  requests: readonly PortraitRequest[],
  provider: ImageProvider,
  store: AssetStore,
  opts?: PortraitBatchOptions,
): Promise<PortraitBatchResult> {
  return runBatch(requests, provider, store, opts, generatePortrait, 'portraits');
}

/** Like {@link generatePortraits} but reuses {@link ensurePortrait} identity matching. */
export async function ensurePortraits(
  requests: readonly PortraitRequest[],
  provider: ImageProvider,
  store: AssetStore,
  opts?: PortraitBatchOptions,
): Promise<PortraitBatchResult> {
  const snapshotStore = createKindSnapshotStore(store, 'portrait');
  return runBatch(requests, provider, snapshotStore, opts, ensurePortrait, 'portraits');
}

/** Zone atlas fan-out — one ImageGenError must not abort the rest (F-3a495263). */
export async function generateBackgrounds(
  requests: readonly SceneRequest[],
  provider: ImageProvider,
  store: AssetStore,
  opts?: SceneBatchOptions,
): Promise<SceneBatchResult> {
  return runBatch(requests, provider, store, opts, generateBackground, 'backgrounds');
}

/** Like {@link generateBackgrounds} but reuses {@link ensureBackground} identity matching. */
export async function ensureBackgrounds(
  requests: readonly SceneRequest[],
  provider: ImageProvider,
  store: AssetStore,
  opts?: SceneBatchOptions,
): Promise<SceneBatchResult> {
  const snapshotStore = createKindSnapshotStore(store, 'background');
  return runBatch(requests, provider, snapshotStore, opts, ensureBackground, 'backgrounds');
}

/** Inventory-sheet fan-out — one ImageGenError must not abort the rest (F-3a495263). */
export async function generateIcons(
  requests: readonly IconRequest[],
  provider: ImageProvider,
  store: AssetStore,
  opts?: IconBatchOptions,
): Promise<IconBatchResult> {
  return runBatch(requests, provider, store, opts, generateIcon, 'icons');
}

/** Like {@link generateIcons} but reuses {@link ensureIcon} identity matching. */
export async function ensureIcons(
  requests: readonly IconRequest[],
  provider: ImageProvider,
  store: AssetStore,
  opts?: IconBatchOptions,
): Promise<IconBatchResult> {
  const snapshotStore = createKindSnapshotStore(store, 'icon');
  return runBatch(requests, provider, snapshotStore, opts, ensureIcon, 'icons');
}

function portraitVariantOneShot(
  job: PortraitVariantJob,
  provider: ImageProvider,
  store: AssetStore,
  opts?: PipelineOptions,
): Promise<AssetMetadata> {
  return ensurePortraitVariant(job.baseHash, job.request, provider, store, {
    variant: job.variant,
    generation: job.generation ?? opts?.generation,
    extraTags: opts?.extraTags,
  });
}

function backgroundVariantOneShot(
  job: SceneVariantJob,
  provider: ImageProvider,
  store: AssetStore,
  opts?: PipelineOptions,
): Promise<AssetMetadata> {
  return ensureBackgroundVariant(job.baseHash, job.request, provider, store, {
    variant: job.variant,
    generation: job.generation ?? opts?.generation,
    extraTags: opts?.extraTags,
  });
}

function iconVariantOneShot(
  job: IconVariantJob,
  provider: ImageProvider,
  store: AssetStore,
  opts?: PipelineOptions,
): Promise<AssetMetadata> {
  return ensureIconVariant(job.baseHash, job.request, provider, store, {
    variant: job.variant,
    generation: job.generation ?? opts?.generation,
    extraTags: opts?.extraTags,
  });
}

/**
 * Roster variant fan-out — one ImageGenError must not abort the rest (F-1777850b).
 * Reuses the same batch pool as ensurePortraits; EmptyLatentImage `batch_size` stays 1.
 */
export async function ensurePortraitVariants(
  jobs: readonly PortraitVariantJob[],
  provider: ImageProvider,
  store: AssetStore,
  opts?: PortraitBatchOptions,
): Promise<PortraitVariantBatchResult> {
  const snapshotStore = createKindSnapshotStore(store, 'portrait');
  return runBatch(jobs, provider, snapshotStore, opts, portraitVariantOneShot, 'portrait variants');
}

/** Zone atlas variant fan-out (F-1777850b). */
export async function ensureBackgroundVariants(
  jobs: readonly SceneVariantJob[],
  provider: ImageProvider,
  store: AssetStore,
  opts?: SceneBatchOptions,
): Promise<SceneVariantBatchResult> {
  const snapshotStore = createKindSnapshotStore(store, 'background');
  return runBatch(jobs, provider, snapshotStore, opts, backgroundVariantOneShot, 'background variants');
}

/** Inventory-sheet variant fan-out (F-1777850b). */
export async function ensureIconVariants(
  jobs: readonly IconVariantJob[],
  provider: ImageProvider,
  store: AssetStore,
  opts?: IconBatchOptions,
): Promise<IconVariantBatchResult> {
  const snapshotStore = createKindSnapshotStore(store, 'icon');
  return runBatch(jobs, provider, snapshotStore, opts, iconVariantOneShot, 'icon variants');
}
