import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as os from 'node:os';
import * as path from 'node:path';
import type * as FsPromises from 'node:fs/promises';

let sidecarReadCount = 0;

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return {
    ...actual,
    readFile: vi.fn(async (...args: Parameters<typeof actual.readFile>) => {
      const target = String(args[0]);
      if (target.endsWith('.json')) {
        sidecarReadCount += 1;
      }
      return actual.readFile(...args);
    }),
  };
});

import * as fs from 'node:fs/promises';
import { FileAssetStore, type FileAssetStoreDiagnostic } from './file-store.js';
import { hashBytes } from './hash.js';
import type { AssetInput } from './types.js';

const baseInput: AssetInput = {
  kind: 'portrait',
  mimeType: 'image/png',
  width: 512,
  height: 512,
  tags: ['npc', 'medieval'],
  source: 'generated',
};

describe('FileAssetStore stat-validated in-memory index (1d4fd4ba)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    sidecarReadCount = 0;
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'asset-index-'));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('does not re-read unchanged .json sidecars on repeated list({ kind, tag }), count(), or totalBytes()', async () => {
    const store = new FileAssetStore(tmpDir);
    const expectedTags: Array<{ kind: 'portrait' | 'icon'; tag: string; hash: string }> = [];

    for (let i = 0; i < 20; i++) {
      const kind = i % 2 === 0 ? 'portrait' : 'icon';
      const tag = `char:hero-${i}`;
      const meta = await store.put(new TextEncoder().encode(`payload-${i}-${'x'.repeat(i)}`), {
        ...baseInput,
        kind,
        tags: [tag, 'roster'],
      });
      expectedTags.push({ kind, tag, hash: meta.hash });
    }

    // Cold hydration reads each sidecar once
    sidecarReadCount = 0;
    const all = await store.list();
    expect(all).toHaveLength(20);
    expect(sidecarReadCount).toBe(20);

    // Subsequent indexed queries in default strict mode validate stats only — zero sidecar reads
    sidecarReadCount = 0;
    for (const item of expectedTags) {
      const found = await store.list({ kind: item.kind, tag: item.tag });
      expect(found).toHaveLength(1);
      expect(found[0].hash).toBe(item.hash);
    }
    expect(await store.list({ kind: 'portrait' })).toHaveLength(10);
    expect(await store.list({ tag: 'roster' })).toHaveLength(20);
    expect(await store.count()).toBe(20);
    expect(await store.totalBytes()).toBeGreaterThan(0);
    expect(sidecarReadCount).toBe(0);
  });

  it('does not re-read existing unchanged .json sidecars during quota-enforced put() calls', async () => {
    const store = new FileAssetStore(tmpDir, {
      maxCount: 100,
      maxBytes: 100_000,
      policy: 'evict-oldest',
    });

    sidecarReadCount = 0;
    let expectedBytes = 0;
    for (let i = 0; i < 30; i++) {
      const bytes = new TextEncoder().encode(`quota-asset-${i}-${'z'.repeat(32)}`);
      expectedBytes += bytes.length;
      await store.put(bytes, { ...baseInput, tags: [`q:${i}`] });
    }

    // Each put is a brand new hash (ENOENT before readFile) and enforces quota from the warm index
    expect(sidecarReadCount).toBe(0);
    expect(await store.count()).toBe(30);
    expect(await store.totalBytes()).toBe(expectedBytes);
    expect(sidecarReadCount).toBe(0);
  });

  it('keeps the index coherent across put, hash-hit tag union, ghost repair, pin, unpin, touch, delete, evictUntil, and rollback', async () => {
    const store = new FileAssetStore(tmpDir);
    // Hydrate empty store first so every mutation updates the hydrated index incrementally
    expect(await store.list()).toEqual([]);

    const b1 = new Uint8Array([1, 2, 3, 4]);
    const b2 = new Uint8Array([5, 6, 7, 8, 9]);
    const b3 = new Uint8Array([10, 11, 12]);

    const m1 = await store.put(b1, { ...baseInput, tags: ['alpha'] });
    const m2 = await store.put(b2, { ...baseInput, kind: 'icon', tags: ['beta'] });
    expect(await store.count()).toBe(2);
    expect(await store.totalBytes()).toBe(9);
    expect((await store.list({ kind: 'portrait', tag: 'alpha' })).map((m) => m.hash)).toEqual([m1.hash]);

    // Hash-hit tag union updates secondary tag index
    await store.put(b1, { ...baseInput, tags: ['gamma'] });
    expect((await store.list({ tag: 'gamma' })).map((m) => m.hash)).toEqual([m1.hash]);

    // pin / unpin updates pinned tag and eviction protection
    expect(await store.pin(m1.hash)).toBe(true);
    expect((await store.list({ tag: 'pinned' })).map((m) => m.hash)).toEqual([m1.hash]);
    expect(await store.unpin(m1.hash)).toBe(true);
    expect(await store.list({ tag: 'pinned' })).toEqual([]);

    // touch updates accessedAt in index so evict-lru keeps the touched asset
    await new Promise((r) => setTimeout(r, 10));
    expect(await store.touch(m1.hash)).toBe(true);
    await new Promise((r) => setTimeout(r, 10));
    const m3 = await store.put(b3, { ...baseInput, kind: 'background', tags: ['bg'] });
    expect(await store.evictUntil({ maxCount: 2, policy: 'evict-lru' })).toBe(1);
    expect(await store.has(m2.hash)).toBe(false);
    expect(await store.has(m1.hash)).toBe(true);
    expect(await store.has(m3.hash)).toBe(true);
    expect(await store.count()).toBe(2);
    expect(await store.totalBytes()).toBe(b1.length + b3.length);
    expect(await store.list({ kind: 'icon', tag: 'beta' })).toEqual([]);

    // Ghost repair: unlink .bin externally -> dropped from index -> put restores entry
    const bin1 = path.join(tmpDir, m1.hash.slice(0, 2), `${m1.hash}.bin`);
    await fs.unlink(bin1);
    expect(await store.count()).toBe(1);
    expect(await store.list({ tag: 'alpha' })).toEqual([]);
    await store.put(b1, { ...baseInput, tags: ['restored'] });
    expect(await store.count()).toBe(2);
    expect((await store.list({ tag: 'restored' })).map((m) => m.hash)).toEqual([m1.hash]);

    // Failed write rollback must leave no ghost entry in index
    const badBytes = new Uint8Array([99, 98, 97, 96]);
    const badHash = hashBytes(badBytes);
    const badShard = path.join(tmpDir, badHash.slice(0, 2));
    await fs.mkdir(path.join(badShard, `${badHash}.json`), { recursive: true });
    await expect(store.put(badBytes, { ...baseInput, tags: ['rolled-back'] })).rejects.toThrow();
    expect(await store.count()).toBe(2);
    expect(await store.list({ tag: 'rolled-back' })).toEqual([]);

    // Delete updates count, totalBytes, and secondary maps
    expect(await store.delete(m3.hash)).toBe(true);
    expect(await store.count()).toBe(1);
    expect(await store.totalBytes()).toBe(b1.length);
    expect(await store.list({ kind: 'background' })).toEqual([]);
  });

  it('strict mode detects external unlink, in-place tampering, symlink shards, and second FileAssetStore writes immediately', async () => {
    const diagnostics: FileAssetStoreDiagnostic[] = [];
    const storeA = new FileAssetStore(tmpDir, undefined, {
      onDiagnostic: (d) => diagnostics.push(d),
    });
    const storeB = new FileAssetStore(tmpDir);

    const a = await storeA.put(new Uint8Array([1, 2, 3, 4]), { ...baseInput, tags: ['one'] });
    const b = await storeA.put(new Uint8Array([5, 6, 7, 8, 9]), { ...baseInput, tags: ['two'] });
    // Hydrate storeA
    expect(await storeA.list()).toHaveLength(2);

    // 1. Concurrent second FileAssetStore writes a new asset and unions a tag onto `a`
    const c = await storeB.put(new Uint8Array([10, 11, 12]), { ...baseInput, kind: 'icon', tags: ['from-b'] });
    await storeB.put(new Uint8Array([1, 2, 3, 4]), { ...baseInput, tags: ['tag-from-b'] });
    expect(await storeA.count()).toBe(3);
    expect((await storeA.list({ kind: 'icon', tag: 'from-b' })).map((m) => m.hash)).toEqual([c.hash]);
    expect((await storeA.list({ kind: 'portrait', tag: 'tag-from-b' })).map((m) => m.hash)).toEqual([a.hash]);

    // 2. External in-place .bin size tampering is observed without re-reading unchanged .json
    const binA = path.join(tmpDir, a.hash.slice(0, 2), `${a.hash}.bin`);
    sidecarReadCount = 0;
    await fs.writeFile(binA, new Uint8Array(11));
    expect(await storeA.totalBytes()).toBe(11 + 5 + 3);
    expect((await storeA.list({ kind: 'portrait', tag: 'one' }))[0].sizeBytes).toBe(11);
    expect(sidecarReadCount).toBe(0);

    // 3. External in-place .json corruption drops the entry and emits diagnostic
    diagnostics.length = 0;
    const jsonB = path.join(tmpDir, b.hash.slice(0, 2), `${b.hash}.json`);
    await fs.writeFile(jsonB, '{corrupt json');
    expect(await storeA.list({ kind: 'portrait', tag: 'two' })).toEqual([]);
    expect(diagnostics.some((d) => d.code === 'corrupt_sidecar' && d.path === jsonB)).toBe(true);

    // 4. External fs.unlink on .bin drops entry and emits missing_blob
    diagnostics.length = 0;
    await fs.unlink(binA);
    expect(await storeA.list({ kind: 'portrait', tag: 'one' })).toEqual([]);
    expect(diagnostics.some((d) => d.code === 'missing_blob' && d.path === binA)).toBe(true);

    // 5. External symlink shard added after hydration is rejected with unsafe_path
    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'asset-ext-sym-'));
    try {
      const fakeHash = 'fe' + 'b'.repeat(62);
      await fs.writeFile(path.join(outsideDir, `${fakeHash}.bin`), Buffer.from('outside'));
      await fs.writeFile(
        path.join(outsideDir, `${fakeHash}.json`),
        JSON.stringify({
          hash: fakeHash,
          kind: 'document',
          mimeType: 'text/plain',
          sizeBytes: 7,
          tags: ['escaped'],
          createdAt: new Date().toISOString(),
        }),
      );
      await fs.symlink(
        outsideDir,
        path.join(tmpDir, 'fe'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      diagnostics.length = 0;
      expect(await storeA.list({ tag: 'escaped' })).toEqual([]);
      expect(diagnostics.some((d) => d.code === 'unsafe_path')).toBe(true);
    } finally {
      await fs.rm(outsideDir, { recursive: true, force: true });
    }

    // 6. Second instance deletes `c` -> first instance observes deletion immediately
    expect(await storeB.delete(c.hash)).toBe(true);
    expect(await storeA.count()).toBe(0);
    expect(await storeA.list()).toEqual([]);
  });

  it('supports opt-in single-writer consistency mode and rejects invalid consistency values', async () => {
    expect(
      () => new FileAssetStore(tmpDir, undefined, { consistency: 'invalid' as unknown as 'strict' }),
    ).toThrow(RangeError);

    const store = new FileAssetStore(tmpDir, { maxCount: 5, policy: 'evict-oldest' }, {
      consistency: 'single-writer',
    });
    const m1 = await store.put(new Uint8Array([1, 2]), { ...baseInput, tags: ['sw-1'] });
    const m2 = await store.put(new Uint8Array([3, 4, 5]), { ...baseInput, kind: 'icon', tags: ['sw-2'] });

    expect(await store.count()).toBe(2);
    expect(await store.totalBytes()).toBe(5);
    expect((await store.list({ kind: 'icon', tag: 'sw-2' })).map((m) => m.hash)).toEqual([m2.hash]);

    expect(await store.pin(m1.hash)).toBe(true);
    expect((await store.list({ tag: 'pinned' })).map((m) => m.hash)).toEqual([m1.hash]);
    expect(await store.delete(m2.hash)).toBe(true);
    expect(await store.count()).toBe(1);
    expect(await store.totalBytes()).toBe(2);
  });

  it('bounded-concurrency cold scan handles 300 assets across many shards without EMFILE', async () => {
    const writer = new FileAssetStore(tmpDir);
    let expectedBytes = 0;
    const expectedHashes = new Set<string>();
    for (let i = 0; i < 300; i++) {
      const payload = new TextEncoder().encode(`shard-stress-${i}-${'a'.repeat(i % 17)}`);
      expectedBytes += payload.length;
      const meta = await writer.put(payload, {
        kind: i % 3 === 0 ? 'portrait' : i % 3 === 1 ? 'icon' : 'background',
        mimeType: 'image/png',
        tags: [`idx:${i}`],
      });
      expectedHashes.add(meta.hash);
    }

    const reader = new FileAssetStore(tmpDir);
    const listed = await reader.list();
    expect(listed).toHaveLength(300);
    expect(new Set(listed.map((m) => m.hash))).toEqual(expectedHashes);
    expect(await reader.count()).toBe(300);
    expect(await reader.totalBytes()).toBe(expectedBytes);
    expect(await reader.list({ kind: 'portrait', tag: 'idx:150' })).toHaveLength(1);
  });

  it('handles non-existent initial root, root removal, shard deletion, shard symlink swap, sidecar unlink, and atomic blob replacement', async () => {
    const diagnostics: FileAssetStoreDiagnostic[] = [];
    const nestedRoot = path.join(tmpDir, 'deferred-root');
    const store = new FileAssetStore(nestedRoot, undefined, {
      onDiagnostic: (d) => diagnostics.push(d),
    });

    // Hydrate while root does not exist yet -> then put() creates root cleanly
    expect(await store.list()).toEqual([]);
    expect(await store.count()).toBe(0);
    expect(await store.totalBytes()).toBe(0);

    const a = await store.put(new Uint8Array([1, 2, 3, 4]), { ...baseInput, tags: ['keep-a'] });
    const b = await store.put(new Uint8Array([5, 6, 7, 8, 9]), { ...baseInput, tags: ['keep-b'] });
    const c = await store.put(new Uint8Array([10, 11, 12, 13, 14, 15]), { ...baseInput, tags: ['keep-c'] });
    expect(await store.count()).toBe(3);

    // 1. Atomic blob replacement (new inode + new size) updates actualBytes cleanly
    const shardA = path.join(nestedRoot, a.hash.slice(0, 2));
    const binA = path.join(shardA, `${a.hash}.bin`);
    const tmpBinA = path.join(shardA, '.replacement.tmp');
    await fs.writeFile(tmpBinA, new Uint8Array(12));
    await fs.rename(tmpBinA, binA);
    expect((await store.list({ kind: 'portrait', tag: 'keep-a' }))[0].sizeBytes).toBe(12);
    expect(await store.totalBytes()).toBe(12 + 5 + 6);

    // 2. External removal of sidecar .json drops the entry cleanly
    const shardB = path.join(nestedRoot, b.hash.slice(0, 2));
    const jsonB = path.join(shardB, `${b.hash}.json`);
    await fs.unlink(jsonB);
    expect(await store.list({ tag: 'keep-b' })).toEqual([]);
    expect(await store.count()).toBe(2);

    // 3. External removal of an entire populated shard directory drops its entries
    const shardC = path.join(nestedRoot, c.hash.slice(0, 2));
    await fs.rm(shardC, { recursive: true, force: true });
    expect(await store.list({ tag: 'keep-c' })).toEqual([]);
    expect(await store.count()).toBe(1);

    // 4. Replacing a cached shard directory with a symlink/junction triggers unsafe_path
    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'asset-swap-sym-'));
    try {
      await fs.rm(shardA, { recursive: true, force: true });
      await fs.symlink(
        outsideDir,
        shardA,
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      diagnostics.length = 0;
      expect(await store.list()).toEqual([]);
      expect(diagnostics.some((d) => d.code === 'unsafe_path')).toBe(true);
    } finally {
      await fs.rm(outsideDir, { recursive: true, force: true });
    }

    // 5. External removal of the entire store root resets the index cleanly
    await fs.rm(nestedRoot, { recursive: true, force: true });
    expect(await store.list()).toEqual([]);
    expect(await store.count()).toBe(0);
    expect(await store.totalBytes()).toBe(0);
  });
});
