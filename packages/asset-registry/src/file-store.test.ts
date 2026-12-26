import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { FileAssetStore, type FileAssetStoreDiagnostic } from './file-store.js';
import { OverQuotaError } from './quota.js';
import type { AssetInput } from './types.js';

const testInput: AssetInput = {
  kind: 'portrait',
  mimeType: 'image/png',
  width: 512,
  height: 512,
  tags: ['npc', 'medieval'],
  source: 'generated',
};

const testData = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 42]);

let tmpDir: string;
let store: FileAssetStore;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'asset-test-'));
  store = new FileAssetStore(tmpDir);
});

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe('FileAssetStore', () => {
  it('stores and retrieves asset bytes', async () => {
    const meta = await store.put(testData, testInput);
    const retrieved = await store.get(meta.hash);
    expect(retrieved).toEqual(testData);
  });

  it('creates shard directories based on hash prefix', async () => {
    const meta = await store.put(testData, testInput);
    const shardDir = path.join(tmpDir, meta.hash.slice(0, 2));
    const stat = await fs.stat(shardDir);
    expect(stat.isDirectory()).toBe(true);
  });

  it('stores metadata as JSON sidecar', async () => {
    const meta = await store.put(testData, testInput);
    const jsonPath = path.join(tmpDir, meta.hash.slice(0, 2), `${meta.hash}.json`);
    const json = await fs.readFile(jsonPath, 'utf-8');
    const parsed = JSON.parse(json);
    expect(parsed.hash).toBe(meta.hash);
    expect(parsed.kind).toBe('portrait');
    expect(parsed.mimeType).toBe('image/png');
  });

  it('deduplicates identical content', async () => {
    const meta1 = await store.put(testData, testInput);
    const meta2 = await store.put(testData, { ...testInput, tags: ['other'] });
    expect(meta1.hash).toBe(meta2.hash);
    expect(await store.count()).toBe(1);
    // F-930e6b5b: hash hit unions incoming tags instead of first-writer-wins
    expect(meta2.tags).toEqual(['npc', 'medieval', 'other']);
  });

  it('hash-hit unions a new char: identity tag and persists the sidecar (F-930e6b5b)', async () => {
    const aliceTag = 'char:["Alice","Mage","fantasy"]';
    const aliceColonTag = 'char:["Alice:","Mage","fantasy"]';
    const first = await store.put(testData, { ...testInput, tags: [aliceTag] });
    const second = await store.put(testData, { ...testInput, tags: [aliceColonTag] });
    expect(second.hash).toBe(first.hash);
    expect(second.tags).toContain(aliceTag);
    expect(second.tags).toContain(aliceColonTag);
    expect(await store.count()).toBe(1);

    const sidecarPath = path.join(tmpDir, first.hash.slice(0, 2), `${first.hash}.json`);
    const parsed = JSON.parse(await fs.readFile(sidecarPath, 'utf-8')) as { tags: string[] };
    expect(parsed.tags).toContain(aliceTag);
    expect(parsed.tags).toContain(aliceColonTag);
  });

  it('retrieves metadata by hash', async () => {
    const meta = await store.put(testData, testInput);
    const retrieved = await store.getMeta(meta.hash);
    expect(retrieved?.hash).toBe(meta.hash);
    expect(retrieved?.kind).toBe('portrait');
  });

  it('returns null for missing hash', async () => {
    expect(await store.get('0'.repeat(64))).toBeNull();
    expect(await store.getMeta('0'.repeat(64))).toBeNull();
  });

  it('checks existence by hash', async () => {
    const meta = await store.put(testData, testInput);
    expect(await store.has(meta.hash)).toBe(true);
    expect(await store.has('0'.repeat(64))).toBe(false);
  });

  it('lists all assets', async () => {
    await store.put(testData, testInput);
    await store.put(new Uint8Array([1, 2]), { kind: 'icon', mimeType: 'image/svg+xml', tags: [] });
    const all = await store.list();
    expect(all).toHaveLength(2);
  });

  it('filters by kind', async () => {
    await store.put(testData, testInput);
    await store.put(new Uint8Array([1, 2]), { kind: 'icon', mimeType: 'image/svg+xml', tags: [] });
    const portraits = await store.list({ kind: 'portrait' });
    expect(portraits).toHaveLength(1);
  });

  it('filters by tag', async () => {
    await store.put(testData, testInput);
    await store.put(new Uint8Array([1]), { kind: 'portrait', mimeType: 'image/png', tags: ['cyberpunk'] });
    const medieval = await store.list({ tag: 'medieval' });
    expect(medieval).toHaveLength(1);
  });

  it('deletes an asset and cleans up files', async () => {
    const meta = await store.put(testData, testInput);
    expect(await store.delete(meta.hash)).toBe(true);
    expect(await store.has(meta.hash)).toBe(false);
    expect(await store.count()).toBe(0);
  });

  it('delete returns false for missing hash', async () => {
    expect(await store.delete('0'.repeat(64))).toBe(false);
  });

  it('handles empty store gracefully', async () => {
    expect(await store.list()).toEqual([]);
    expect(await store.count()).toBe(0);
  });
});

// v2.5 audit A5 (MED, security): get/getMeta/has/delete build filesystem paths
// straight from the caller-supplied `hash`. The invariant: every public method
// rejects a hash that is not a SHA-256 hex digest (/^[a-f0-9]{64}$/) with a
// null/false no-op — a traversal "hash" like '../../x' must never read, probe,
// or unlink anything outside the store root.
describe('FileAssetStore — hash validation blocks path traversal (A5)', () => {
  it('a traversal hash cannot read, probe, or delete files outside the store root', async () => {
    // Layout: base/a/x.bin is the victim OUTSIDE the store; the store root is
    // nested at base/a/b/c/store so '../../x' resolves exactly onto the victim
    // (shard '..' → base/a/b/c, then '../../x.bin' → base/a/x.bin).
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'asset-traversal-'));
    try {
      const victimBin = path.join(base, 'a', 'x.bin');
      const victimMeta = path.join(base, 'a', 'x.json');
      const nestedRoot = path.join(base, 'a', 'b', 'c', 'store');
      await fs.mkdir(nestedRoot, { recursive: true });
      await fs.writeFile(victimBin, Buffer.from('victim-bytes'));
      await fs.writeFile(victimMeta, JSON.stringify({ hash: 'not-yours' }));

      const evilStore = new FileAssetStore(nestedRoot);
      const evil = '../../x'; // the exact shape from the audit finding

      expect(await evilStore.get(evil)).toBeNull();
      expect(await evilStore.getMeta(evil)).toBeNull();
      expect(await evilStore.has(evil)).toBe(false);
      expect(await evilStore.delete(evil)).toBe(false);

      // The victim outside the store root must be untouched.
      await expect(fs.access(victimBin)).resolves.toBeUndefined();
      await expect(fs.access(victimMeta)).resolves.toBeUndefined();
    } finally {
      await fs.rm(base, { recursive: true, force: true });
    }
  });

  it('rejects every malformed hash across the whole public-method family', async () => {
    const malformed = [
      '',                       // empty
      '../victim',              // relative traversal
      '..\\..\\windows',        // windows-style traversal
      'a'.repeat(63),           // one short
      'a'.repeat(65),           // one long
      'A'.repeat(64),           // uppercase hex is not canonical
      'g'.repeat(64),           // non-hex
      `${'a'.repeat(32)}/${'a'.repeat(31)}`, // embedded separator
    ];

    for (const bad of malformed) {
      expect(await store.get(bad), `get(${JSON.stringify(bad)})`).toBeNull();
      expect(await store.getMeta(bad), `getMeta(${JSON.stringify(bad)})`).toBeNull();
      expect(await store.has(bad), `has(${JSON.stringify(bad)})`).toBe(false);
      expect(await store.delete(bad), `delete(${JSON.stringify(bad)})`).toBe(false);
    }
  });
});

// core-spine F-4d8f612a (MED): getMeta() did `JSON.parse(json) as AssetMetadata`
// with no runtime shape check — a sidecar that is syntactically valid JSON but
// wrong-shaped (hand-edited, legacy, partially written) was returned as-is, and
// the first caller to touch a missing field crashed with a raw TypeError far
// from the root cause (e.g. matchesFilter's `meta.tags.includes(...)`).
// Worse, visibility DIFFERED by call pattern: a FILTERED list() silently
// swallowed the TypeError in its catch (dropping the entry), while an
// UNfiltered list() returned the malformed object without complaint. The
// invariant now: a wrong-shaped sidecar is treated as corrupt at the JSON
// boundary — getMeta returns null, and list() excludes it consistently whether
// or not a filter is passed.
describe('FileAssetStore — wrong-shaped metadata sidecar is rejected at the boundary (F-4d8f612a)', () => {
  /** Overwrite the stored sidecar for `hash` with arbitrary JSON. */
  async function corruptSidecar(hash: string, contents: unknown): Promise<void> {
    const metaPath = path.join(tmpDir, hash.slice(0, 2), `${hash}.json`);
    await fs.writeFile(metaPath, JSON.stringify(contents));
  }

  it('getMeta returns null for valid JSON that is missing tags (the matchesFilter crash shape)', async () => {
    const meta = await store.put(testData, testInput);
    const { tags: _tags, ...withoutTags } = meta;
    await corruptSidecar(meta.hash, withoutTags);
    expect(await store.getMeta(meta.hash)).toBeNull();
  });

  it('getMeta returns null for an unknown kind', async () => {
    const meta = await store.put(testData, testInput);
    await corruptSidecar(meta.hash, { ...meta, kind: 'hologram' });
    expect(await store.getMeta(meta.hash)).toBeNull();
  });

  it('getMeta returns null for a non-numeric sizeBytes', async () => {
    const meta = await store.put(testData, testInput);
    await corruptSidecar(meta.hash, { ...meta, sizeBytes: 'big' });
    expect(await store.getMeta(meta.hash)).toBeNull();
  });

  it('getMeta returns null for a JSON scalar / array sidecar', async () => {
    const meta = await store.put(testData, testInput);
    await corruptSidecar(meta.hash, 'just a string');
    expect(await store.getMeta(meta.hash)).toBeNull();
    await corruptSidecar(meta.hash, [1, 2, 3]);
    expect(await store.getMeta(meta.hash)).toBeNull();
  });

  it('list() excludes a wrong-shaped entry CONSISTENTLY — with and without a filter', async () => {
    const good = await store.put(testData, testInput);
    const bad = await store.put(new Uint8Array([9, 9, 9]), testInput);
    await corruptSidecar(bad.hash, { hash: bad.hash, kind: 'portrait' }); // missing the rest

    // Unfiltered previously returned the malformed object; filtered silently
    // dropped it via the broad catch. Both must now agree.
    const unfiltered = await store.list();
    expect(unfiltered).toHaveLength(1);
    expect(unfiltered[0].hash).toBe(good.hash);
    const filtered = await store.list({ kind: 'portrait' });
    expect(filtered).toHaveLength(1);
    expect(filtered[0].hash).toBe(good.hash);
  });

  it('control — a well-formed sidecar still loads (including optional fields absent)', async () => {
    const meta = await store.put(new Uint8Array([5]), { kind: 'document', mimeType: 'text/plain' });
    // Optional width/height/source absent, tags defaulted by put().
    const retrieved = await store.getMeta(meta.hash);
    expect(retrieved).not.toBeNull();
    expect(retrieved!.kind).toBe('document');
    expect(retrieved!.tags).toEqual([]);
  });
});

// v2.5 audit A4 (MED): get() serves bytes without re-hashing, so bit-rot or a
// swapped .bin is served silently. The invariant: get(hash, {verify:true})
// re-hashes on read and returns null when the bytes no longer match their
// content address. Default stays verification-off for hot paths.
describe('FileAssetStore — integrity verification on read (A4)', () => {
  it('get(hash, {verify:true}) returns null when the stored bytes were tampered', async () => {
    const meta = await store.put(testData, testInput);
    const binPath = path.join(tmpDir, meta.hash.slice(0, 2), `${meta.hash}.bin`);
    await fs.writeFile(binPath, Buffer.from('tampered!'));

    // Default (no verify) documents the hot path: bytes are served as-is.
    expect(await store.get(meta.hash)).toEqual(new TextEncoder().encode('tampered!'));
    // Verified read detects the mismatch and refuses to serve the bytes.
    expect(await store.get(meta.hash, { verify: true })).toBeNull();
  });

  it('get(hash, {verify:true}) still returns intact bytes', async () => {
    const meta = await store.put(testData, testInput);
    expect(await store.get(meta.hash, { verify: true })).toEqual(testData);
  });
});

// F-b2b8a190: File re-parses JSON so getMeta/list already isolate; pin that
// File and Memory agree — put clones tags, mutate returned.tags, getMeta
// unchanged. Keep byte-copy isolation of the written sidecar.
describe('FileAssetStore metadata isolation (F-b2b8a190)', () => {
  it('put clones tags so mutating the caller array does not poison the store', async () => {
    const tags = ['npc', 'medieval'];
    const meta = await store.put(testData, { ...testInput, tags });
    expect(meta.tags).not.toBe(tags);
    tags.push('placeholder');
    expect(meta.tags).toEqual(['npc', 'medieval']);
    expect((await store.getMeta(meta.hash))?.tags).toEqual(['npc', 'medieval']);
  });

  it('mutating put() return tags does not change getMeta', async () => {
    const meta = await store.put(testData, testInput);
    meta.tags.push('placeholder');
    expect((await store.getMeta(meta.hash))?.tags).toEqual(['npc', 'medieval']);
  });

  it('mutating getMeta() tags does not change the next getMeta', async () => {
    const meta = await store.put(testData, testInput);
    const a = await store.getMeta(meta.hash);
    a!.tags.push('placeholder');
    const b = await store.getMeta(meta.hash);
    expect(b?.tags).toEqual(['npc', 'medieval']);
  });

  it('mutating list() tags does not change getMeta or a later list', async () => {
    await store.put(testData, testInput);
    const listed = await store.list();
    listed[0].tags.push('placeholder');
    expect((await store.getMeta(listed[0].hash))?.tags).toEqual(['npc', 'medieval']);
    expect((await store.list())[0].tags).toEqual(['npc', 'medieval']);
  });

  it('hash-hit merge still isolates returned tags from the store', async () => {
    await store.put(testData, testInput);
    const merged = await store.put(testData, { ...testInput, tags: ['other'] });
    merged.tags.push('placeholder');
    expect((await store.getMeta(merged.hash))?.tags).toEqual(['npc', 'medieval', 'other']);
  });
});

// F-628ee72f: blob and sidecar can diverge; hash-hit used to rewrite only JSON
// and never restore the .bin. getMeta/list must not advertise a ghost sidecar.
describe('FileAssetStore repairs a missing blob on hash-hit (F-628ee72f)', () => {
  it('put, unlink bin, put same bytes → has() true and get() returns the bytes', async () => {
    const meta = await store.put(testData, testInput);
    const binPath = path.join(tmpDir, meta.hash.slice(0, 2), `${meta.hash}.bin`);
    await fs.unlink(binPath);

    expect(await store.has(meta.hash)).toBe(false);
    expect(await store.get(meta.hash)).toBeNull();
    expect(await store.getMeta(meta.hash)).toBeNull();
    expect(await store.list()).toHaveLength(0);
    expect(await store.count()).toBe(0);

    const repaired = await store.put(testData, { ...testInput, tags: ['extra'] });
    expect(repaired.hash).toBe(meta.hash);
    expect(await store.has(meta.hash)).toBe(true);
    expect(await store.get(meta.hash)).toEqual(testData);
    expect((await store.getMeta(meta.hash))?.tags).toEqual(['npc', 'medieval', 'extra']);
    expect(await store.list()).toHaveLength(1);
  });

  it('a sidecar without a blob is omitted from list and getMeta', async () => {
    const meta = await store.put(testData, testInput);
    const binPath = path.join(tmpDir, meta.hash.slice(0, 2), `${meta.hash}.bin`);
    await fs.unlink(binPath);
    expect(await store.getMeta(meta.hash)).toBeNull();
    expect(await store.list()).toEqual([]);
  });

  it('hash-hit rewrites a swapped blob whose bytes no longer match the hash', async () => {
    const meta = await store.put(testData, testInput);
    const binPath = path.join(tmpDir, meta.hash.slice(0, 2), `${meta.hash}.bin`);
    await fs.writeFile(binPath, Buffer.from('tampered!'));
    expect(await store.get(meta.hash, { verify: true })).toBeNull();

    await store.put(testData, testInput);
    expect(await store.get(meta.hash, { verify: true })).toEqual(testData);
  });
});

describe('FileAssetStore quota (F-158910cc)', () => {
  it('totalBytes sums sidecar sizeBytes', async () => {
    await store.put(testData, testInput);
    await store.put(new Uint8Array([1, 2, 3]), testInput);
    expect(await store.totalBytes()).toBe(testData.length + 3);
  });

  it('evictUntil deletes blob and sidecar of the oldest asset', async () => {
    const first = await store.put(new Uint8Array([1]), testInput);
    const second = await store.put(new Uint8Array([2]), testInput);
    expect(await store.evictUntil({ maxCount: 1, policy: 'evict-oldest' })).toBe(1);
    expect(await store.count()).toBe(1);
    const gone = (await store.has(first.hash)) ? second : first;
    expect(await store.has(gone.hash)).toBe(false);
    const shard = path.join(tmpDir, gone.hash.slice(0, 2));
    await expect(fs.access(path.join(shard, `${gone.hash}.bin`))).rejects.toThrow();
    await expect(fs.access(path.join(shard, `${gone.hash}.json`))).rejects.toThrow();
  });

  it('reject policy throws OverQuotaError and leaves the tree unchanged', async () => {
    const limited = new FileAssetStore(tmpDir, { maxCount: 1, policy: 'reject' });
    await limited.put(testData, testInput);
    await expect(limited.put(new Uint8Array([9]), testInput)).rejects.toBeInstanceOf(OverQuotaError);
    expect(await limited.count()).toBe(1);
  });

  it('evict-oldest constructor quota makes room on put', async () => {
    const limited = new FileAssetStore(tmpDir, { maxCount: 1, policy: 'evict-oldest' });
    const first = await limited.put(new Uint8Array([1]), testInput);
    const second = await limited.put(new Uint8Array([2]), testInput);
    expect(await limited.count()).toBe(1);
    expect(await limited.has(first.hash)).toBe(false);
    expect(await limited.has(second.hash)).toBe(true);
  });

  it('hash-hit put does not consume quota', async () => {
    const limited = new FileAssetStore(tmpDir, { maxCount: 1, policy: 'reject' });
    await limited.put(testData, testInput);
    const again = await limited.put(testData, { ...testInput, tags: ['extra'] });
    expect(again.tags).toContain('extra');
    expect(await limited.count()).toBe(1);
  });

  it('pin persists in the sidecar and keepHashes skips the live background (F-0b108b56)', async () => {
    const first = await store.put(new Uint8Array([1]), testInput);
    expect(await store.pin(first.hash)).toBe(true);
    const sidecar = JSON.parse(
      await fs.readFile(path.join(tmpDir, first.hash.slice(0, 2), `${first.hash}.json`), 'utf-8'),
    ) as { pinned?: boolean; keep?: boolean; tags: string[] };
    expect(sidecar.pinned).toBe(true);
    expect(sidecar.keep).toBe(true);
    expect(sidecar.tags).toContain('pinned');

    const bg = await store.put(new Uint8Array([2]), { ...testInput, kind: 'background' });
    const junk = await store.put(new Uint8Array([3]), { ...testInput, kind: 'icon' });
    expect(await store.evictUntil({ maxCount: 1, policy: 'evict-oldest' }, [bg.hash])).toBe(1);
    expect(await store.has(first.hash)).toBe(true);
    expect(await store.has(bg.hash)).toBe(true);
    expect(await store.has(junk.hash)).toBe(false);
  });
});

describe('FileAssetStore accessedAt / evict-lru (F-caad5a4d)', () => {
  it('get() stamps accessedAt in the sidecar; evict-lru keeps the last-shown blob', async () => {
    const limited = new FileAssetStore(tmpDir, { maxCount: 2, policy: 'evict-lru' });
    const portrait = await limited.put(new Uint8Array([1]), testInput);
    const junk = await limited.put(new Uint8Array([2]), { ...testInput, kind: 'icon' });
    await new Promise((r) => setTimeout(r, 8));
    expect(await limited.get(portrait.hash)).toEqual(new Uint8Array([1]));
    const sidecar = JSON.parse(
      await fs.readFile(path.join(tmpDir, portrait.hash.slice(0, 2), `${portrait.hash}.json`), 'utf-8'),
    ) as { accessedAt?: string };
    expect(typeof sidecar.accessedAt).toBe('string');
    await new Promise((r) => setTimeout(r, 8));
    const later = await limited.put(new Uint8Array([3]), { ...testInput, kind: 'icon' });
    expect(await limited.has(portrait.hash)).toBe(true);
    expect(await limited.has(junk.hash)).toBe(false);
    expect(await limited.has(later.hash)).toBe(true);
    expect(await limited.touch(portrait.hash)).toBe(true);
  });
});

describe('FileAssetStore Wave 2 security, quota feasibility, atomicity & browser split', () => {
  it('F-a920595e: rejects crafted sidecar with traversal hash, wrong shard, or mismatched filename', async () => {
    const valid = await store.put(testData, testInput);
    const badShard = path.join(tmpDir, 'ab');
    await fs.mkdir(badShard, { recursive: true });
    // Crafted traversal hash inside a valid-named sidecar
    const spoofHash = 'ab' + '0'.repeat(62);
    await fs.writeFile(
      path.join(badShard, `${spoofHash}.json`),
      JSON.stringify({
        hash: '../../outside',
        kind: 'portrait',
        mimeType: 'image/png',
        sizeBytes: 10,
        tags: [],
        createdAt: new Date().toISOString(),
      }),
    );
    // Sidecar with valid hash that does NOT match filename / shard
    await fs.writeFile(
      path.join(badShard, 'not-a-hash.json'),
      JSON.stringify({
        ...valid,
      }),
    );
    // Invalid shard directory name
    const weirdShard = path.join(tmpDir, 'zz');
    await fs.mkdir(weirdShard, { recursive: true });
    await fs.writeFile(path.join(weirdShard, `${valid.hash}.json`), JSON.stringify(valid));
    await fs.writeFile(path.join(weirdShard, `${valid.hash}.bin`), testData);

    expect(await store.getMeta(spoofHash)).toBeNull();
    const listed = await store.list();
    expect(listed).toHaveLength(1);
    expect(listed[0].hash).toBe(valid.hash);
  });

  it('F-e2508f74: oversized or infeasible put throws OverQuotaError WITHOUT evicting unpinned cache', async () => {
    const limited = new FileAssetStore(tmpDir, { maxBytes: 10, policy: 'evict-oldest' });
    const kept = await limited.put(new Uint8Array([1, 2, 3, 4]), testInput);
    // Incoming 20 bytes > maxBytes 10 — impossible even after evicting everything
    await expect(limited.put(new Uint8Array(20), testInput)).rejects.toBeInstanceOf(OverQuotaError);
    expect(await limited.has(kept.hash)).toBe(true);
    expect(await limited.count()).toBe(1);

    // Pinned asset (6 bytes) + incoming (6 bytes) > maxBytes (10), while an unpinned 4-byte asset exists:
    // evicting unpinned STILL cannot fit 6+6=12 > 10, so unpinned must survive!
    const pinned = await limited.put(new Uint8Array([10, 11, 12, 13, 14, 15]), { ...testInput, tags: ['pinned'] });
    expect(await limited.count()).toBe(2);
    await expect(limited.put(new Uint8Array([20, 21, 22, 23, 24, 25]), testInput)).rejects.toBeInstanceOf(OverQuotaError);
    expect(await limited.has(kept.hash)).toBe(true);
    expect(await limited.has(pinned.hash)).toBe(true);
  });

  it('F-6876faf5: concurrent puts serialize without overshooting quota or losing tag updates', async () => {
    const limited = new FileAssetStore(tmpDir, { maxCount: 2, policy: 'evict-oldest' });
    await Promise.all([
      limited.put(new Uint8Array([1]), testInput),
      limited.put(new Uint8Array([2]), testInput),
      limited.put(new Uint8Array([3]), testInput),
      limited.put(new Uint8Array([4]), testInput),
    ]);
    expect(await limited.count()).toBe(2);

    // Concurrent hash-hit tag unions do not lose writes
    const sameBytes = new Uint8Array([99, 98, 97]);
    const free = new FileAssetStore(tmpDir);
    await Promise.all([
      free.put(sameBytes, { ...testInput, tags: ['tag-a'] }),
      free.put(sameBytes, { ...testInput, tags: ['tag-b'] }),
      free.put(sameBytes, { ...testInput, tags: ['tag-c'] }),
    ]);
    const listed = await free.list({ tag: 'tag-a' });
    expect(listed).toHaveLength(1);
    expect(listed[0].tags).toEqual(expect.arrayContaining(['tag-a', 'tag-b', 'tag-c']));
  });

  it('F-fa70326c: rejects non-string tags / negative dimensions and uses actual .bin size for quota', async () => {
    const meta = await store.put(new Uint8Array([1, 2, 3, 4, 5]), testInput);
    const metaPath = path.join(tmpDir, meta.hash.slice(0, 2), `${meta.hash}.json`);

    // Tampered sidecar sizeBytes = 1 while actual .bin is 5 bytes
    await fs.writeFile(metaPath, JSON.stringify({ ...meta, sizeBytes: 1 }));
    expect(await store.totalBytes()).toBe(5);

    // Non-string tag rejected
    await fs.writeFile(metaPath, JSON.stringify({ ...meta, tags: ['ok', 42] }));
    expect(await store.getMeta(meta.hash)).toBeNull();
    expect(await store.list()).toHaveLength(0);

    // Negative width rejected
    await fs.writeFile(metaPath, JSON.stringify({ ...meta, width: -10 }));
    expect(await store.getMeta(meta.hash)).toBeNull();
  });

  it('F-f794b4c8: hash-hit put adding pinned/keep tag sets pin flags on disk', async () => {
    const first = await store.put(testData, { ...testInput, tags: ['plain'] });
    expect(first.pinned).toBeUndefined();
    const second = await store.put(testData, { ...testInput, tags: ['pinned'] });
    expect(second.pinned).toBe(true);
    expect(second.keep).toBe(true);
    const persisted = await store.getMeta(first.hash);
    expect(persisted?.pinned).toBe(true);
    expect(persisted?.keep).toBe(true);
  });

  it('F-fae05ab2: refuses directory junction / symlink shard pointing outside root', async () => {
    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'asset-outside-'));
    try {
      const fakeHash = 'ff' + 'a'.repeat(62);
      await fs.writeFile(path.join(outsideDir, `${fakeHash}.bin`), Buffer.from('secret'));
      await fs.writeFile(
        path.join(outsideDir, `${fakeHash}.json`),
        JSON.stringify({
          hash: fakeHash,
          kind: 'document',
          mimeType: 'text/plain',
          sizeBytes: 6,
          tags: [],
          createdAt: new Date().toISOString(),
        }),
      );
      const linkShard = path.join(tmpDir, 'ff');
      await fs.symlink(outsideDir, linkShard, process.platform === 'win32' ? 'junction' : 'dir');

      expect(await store.has(fakeHash)).toBe(false);
      expect(await store.get(fakeHash)).toBeNull();
      expect(await store.getMeta(fakeHash)).toBeNull();
      expect(await store.list()).toEqual([]);
      expect(await store.delete(fakeHash)).toBe(false);
      // Outside file must remain untouched
      await expect(fs.access(path.join(outsideDir, `${fakeHash}.bin`))).resolves.toBeUndefined();
    } finally {
      await fs.rm(outsideDir, { recursive: true, force: true });
    }
  });

  it('F-27aba1cf: browser barrel is free of node:* imports and matches node:crypto SHA-256', async () => {
    const { createHash } = await import('node:crypto');
    const browserBarrel = await import('./browser.js');
    expect(browserBarrel.hashBytes(testData)).toBe(
      createHash('sha256').update(testData).digest('hex'),
    );
    expect(browserBarrel.hashBytes(new Uint8Array(0))).toBe(
      createHash('sha256').update(new Uint8Array(0)).digest('hex'),
    );
    expect(typeof browserBarrel.MemoryAssetStore).toBe('function');
    expect('FileAssetStore' in browserBarrel).toBe(false);

    // Static check: browser entrypoints and their transitive pure modules have zero node:* imports
    const srcDir = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')));
    for (const f of ['browser.ts', 'hash.ts', 'sha256.ts', 'memory-store.ts', 'quota.ts', 'filter.ts', 'types.ts']) {
      const content = await fs.readFile(path.join(srcDir, f), 'utf-8');
      expect(content, `${f} must not import node:*`).not.toMatch(/from\s+['"]node:/);
    }
  });
});

describe('FileAssetStore Wave 4 quota & actual size consistency', () => {
  it('F-18051725: ghost repair enforces quota for missing .bin and byte delta for corrupt .bin', async () => {
    // Missing .bin under maxCount: 1, policy: 'reject'
    const limitedReject = new FileAssetStore(tmpDir, { maxCount: 1, policy: 'reject' });
    const a = await limitedReject.put(new Uint8Array([1, 2, 3]), testInput);
    const aBin = path.join(tmpDir, a.hash.slice(0, 2), `${a.hash}.bin`);
    await fs.unlink(aBin);
    const b = await limitedReject.put(new Uint8Array([4, 5, 6]), testInput);
    await expect(limitedReject.put(new Uint8Array([1, 2, 3]), testInput)).rejects.toBeInstanceOf(OverQuotaError);
    expect(await limitedReject.has(b.hash)).toBe(true);
    expect(await limitedReject.has(a.hash)).toBe(false);

    // Missing .bin under maxCount: 1, policy: 'evict-oldest' evicts B to restore A
    const limitedEvict = new FileAssetStore(tmpDir, { maxCount: 1, policy: 'evict-oldest' });
    await limitedEvict.put(new Uint8Array([1, 2, 3]), testInput);
    expect(await limitedEvict.has(a.hash)).toBe(true);
    expect(await limitedEvict.has(b.hash)).toBe(false);

    // Corrupt .bin growing past maxBytes rejects without dropping the entry
    const byteDir = await fs.mkdtemp(path.join(os.tmpdir(), 'asset-corrupt-quota-'));
    try {
      const byteStore = new FileAssetStore(byteDir, { maxBytes: 5, policy: 'reject' });
      const orig = new Uint8Array([10, 11, 12, 13, 14]);
      const meta = await byteStore.put(orig, testInput);
      const binPath = path.join(byteDir, meta.hash.slice(0, 2), `${meta.hash}.bin`);
      // Shrink corrupt blob to 2 bytes and add a 3-byte neighbor (total = 5)
      await fs.writeFile(binPath, new Uint8Array([99, 98]));
      await byteStore.put(new Uint8Array([20, 21, 22]), testInput);
      await expect(byteStore.put(orig, testInput)).rejects.toBeInstanceOf(OverQuotaError);

      // Under evict-oldest, restoring the 5-byte corrupt blob evicts the 3-byte neighbor
      const byteEvict = new FileAssetStore(byteDir, { maxBytes: 5, policy: 'evict-oldest' });
      await byteEvict.put(orig, testInput);
      expect(await byteEvict.totalBytes()).toBe(5);
      expect(await byteEvict.get(meta.hash, { verify: true })).toEqual(orig);
    } finally {
      await fs.rm(byteDir, { recursive: true, force: true });
    }
  });

  it('F-23cea5ca: list() overlays actual .bin sizeBytes and filters on actual size', async () => {
    const meta = await store.put(new Uint8Array([1, 2, 3, 4, 5]), testInput);
    const metaPath = path.join(tmpDir, meta.hash.slice(0, 2), `${meta.hash}.json`);
    await fs.writeFile(metaPath, JSON.stringify({ ...meta, sizeBytes: 1 }));

    const listed = await store.list();
    expect(listed).toHaveLength(1);
    expect(listed[0].sizeBytes).toBe(5);
    expect(await store.list({ minSize: 4 })).toHaveLength(1);
    expect(await store.list({ maxSize: 2 })).toHaveLength(0);
  });

  it('F-fb8ce52f: getMeta() overlays actual .bin sizeBytes matching list() and totalBytes()', async () => {
    const meta = await store.put(new Uint8Array([1, 2, 3, 4, 5]), testInput);
    const metaPath = path.join(tmpDir, meta.hash.slice(0, 2), `${meta.hash}.json`);
    await fs.writeFile(metaPath, JSON.stringify({ ...meta, sizeBytes: 1 }));

    const fetched = await store.getMeta(meta.hash);
    expect(fetched).not.toBeNull();
    expect(fetched!.sizeBytes).toBe(5);
    expect((await store.list())[0].sizeBytes).toBe(5);
    expect(await store.totalBytes()).toBe(5);

    // Still returns null if the .bin is removed
    const binPath = path.join(tmpDir, meta.hash.slice(0, 2), `${meta.hash}.bin`);
    await fs.unlink(binPath);
    expect(await store.getMeta(meta.hash)).toBeNull();
  });

  it('F-4cbe01a7: FileAssetStore rejects invalid AssetInput upfront without writing .bin or .json', async () => {
    await expect(store.put(testData, { ...testInput, kind: 'video' as unknown as AssetInput['kind'] })).rejects.toThrow(RangeError);
    await expect(store.put(testData, { ...testInput, mimeType: null as unknown as string })).rejects.toThrow(TypeError);
    await expect(store.put(testData, { ...testInput, tags: 'not-array' as unknown as string[] })).rejects.toThrow(TypeError);
    await expect(store.put(testData, { ...testInput, width: Number.POSITIVE_INFINITY })).rejects.toThrow(RangeError);
    await expect(store.put(testData, { ...testInput, height: -10 })).rejects.toThrow(RangeError);
    expect(await store.count()).toBe(0);
    expect(await fs.readdir(tmpDir)).toEqual([]);
  });

  it('F-4ec34fbc: FileAssetStore rejects malformed StoreQuota in constructor and evictUntil()', async () => {
    expect(() => new FileAssetStore(tmpDir, { maxBytes: Number.NaN, policy: 'reject' })).toThrow(RangeError);
    expect(() => new FileAssetStore(tmpDir, { maxCount: 2.2, policy: 'evict-oldest' })).toThrow(RangeError);
    expect(() => new FileAssetStore(tmpDir, { maxCount: 1, policy: 'drop-all' as unknown as 'reject' })).toThrow(RangeError);
    await expect(store.evictUntil({ maxBytes: -1, policy: 'evict-lru' })).rejects.toThrow(RangeError);
  });

  it('F-a949500c: rolls back newly written .bin blob if sidecar .json write fails', async () => {
    const payload = new Uint8Array([42, 43, 44, 45]);
    const { hashBytes } = await import('./hash.js');
    const hash = hashBytes(payload);
    const shardDir = path.join(tmpDir, hash.slice(0, 2));
    await fs.mkdir(shardDir, { recursive: true });
    // Pre-create a directory at `<hash>.json` so writeFileAtomic rejects the .json write
    await fs.mkdir(path.join(shardDir, `${hash}.json`));

    await expect(store.put(payload, testInput)).rejects.toThrow(/non-file|symlink/i);
    // The .bin written immediately before .json must be unlinked (no orphaned blob)
    expect(await store.has(hash)).toBe(false);
    expect(await store.getMeta(hash)).toBeNull();
    expect(await store.count()).toBe(0);
  });

  it('F-b2578956: enforces maxSidecarBytes and emits diagnostics on oversized/corrupt/unsafe sidecars', async () => {
    const diagnostics: FileAssetStoreDiagnostic[] = [];
    const bounded = new FileAssetStore(tmpDir, undefined, {
      maxSidecarBytes: 256,
      onDiagnostic: (d) => diagnostics.push(d),
    });

    // Valid small asset works
    const meta = await bounded.put(testData, { kind: 'icon', mimeType: 'image/png', tags: [] });
    expect(await bounded.getMeta(meta.hash)).not.toBeNull();

    // Oversized sidecar (> 256 bytes) is rejected without reading the full file and emits diagnostic
    const sidecarPath = path.join(tmpDir, meta.hash.slice(0, 2), `${meta.hash}.json`);
    await fs.writeFile(sidecarPath, JSON.stringify({ ...meta, source: 'x'.repeat(500) }));
    expect(await bounded.getMeta(meta.hash)).toBeNull();
    expect(await bounded.list()).toEqual([]);
    expect(diagnostics.some((d) => d.code === 'oversized_sidecar')).toBe(true);

    // Corrupt JSON emits corrupt_sidecar diagnostic
    diagnostics.length = 0;
    await fs.writeFile(sidecarPath, '{not valid json');
    expect(await bounded.getMeta(meta.hash)).toBeNull();
    expect(diagnostics.some((d) => d.code === 'corrupt_sidecar')).toBe(true);

    // Rejects invalid maxSidecarBytes option
    expect(() => new FileAssetStore(tmpDir, undefined, { maxSidecarBytes: 0 })).toThrow(RangeError);
    expect(() => new FileAssetStore(tmpDir, undefined, { maxSidecarBytes: Number.NaN })).toThrow(RangeError);
  });

  it('F-0b8918bb: put() overlays actual data.length onto returned metadata and stale sidecar on hash-hit and corrupt-blob repair', async () => {
    const payload = new Uint8Array([1, 2, 3, 4, 5]);
    const orig = await store.put(payload, testInput);
    const shardDir = path.join(tmpDir, orig.hash.slice(0, 2));
    const sidecarPath = path.join(shardDir, `${orig.hash}.json`);
    const binPath = path.join(shardDir, `${orig.hash}.bin`);

    // 1. Intact hash-hit with tampered sidecar sizeBytes = 1 (no new tags)
    await fs.writeFile(sidecarPath, JSON.stringify({ ...orig, sizeBytes: 1 }));
    const hit = await store.put(payload, testInput);
    expect(hit.sizeBytes).toBe(5);
    expect((await store.getMeta(orig.hash))?.sizeBytes).toBe(5);
    expect((await store.list())[0].sizeBytes).toBe(5);
    const repairedSidecar = JSON.parse(await fs.readFile(sidecarPath, 'utf-8')) as { sizeBytes: number };
    expect(repairedSidecar.sizeBytes).toBe(5);

    // 2. Corrupt-blob repair with stale sidecar sizeBytes = 1 and tag union
    await fs.writeFile(binPath, new Uint8Array([99, 98]));
    await fs.writeFile(sidecarPath, JSON.stringify({ ...orig, sizeBytes: 1 }));
    const repaired = await store.put(payload, { ...testInput, tags: ['repaired'] });
    expect(repaired.sizeBytes).toBe(5);
    expect(repaired.tags).toContain('repaired');
    const afterRepairSidecar = JSON.parse(await fs.readFile(sidecarPath, 'utf-8')) as { sizeBytes: number };
    expect(afterRepairSidecar.sizeBytes).toBe(5);
    expect(await store.get(orig.hash, { verify: true })).toEqual(payload);
  });

  it('F-92d035bc: OverQuotaError carries accurate reason, incomingBytes, protected counts, and tailored remediation', async () => {
    // 1. zero_capacity (maxCount < 1)
    const zeroStore = new FileAssetStore(tmpDir, { maxCount: 0, policy: 'evict-oldest' });
    let errZero: OverQuotaError | undefined;
    try {
      await zeroStore.put(new Uint8Array([1, 2]), testInput);
    } catch (err) {
      errZero = err as OverQuotaError;
    }
    expect(errZero).toBeInstanceOf(OverQuotaError);
    expect(errZero!.reason).toBe('zero_capacity');
    expect(errZero!.incomingBytes).toBe(2);
    expect(errZero!.message).toContain('maxCount');
    expect(errZero!.message).toContain('at least 1');

    // 2. single_item_too_large (incomingBytes > maxBytes)
    const smallStore = new FileAssetStore(tmpDir, { maxBytes: 4, policy: 'evict-lru' });
    let errLarge: OverQuotaError | undefined;
    try {
      await smallStore.put(new Uint8Array(10), testInput);
    } catch (err) {
      errLarge = err as OverQuotaError;
    }
    expect(errLarge).toBeInstanceOf(OverQuotaError);
    expect(errLarge!.reason).toBe('single_item_too_large');
    expect(errLarge!.incomingBytes).toBe(10);
    expect(errLarge!.message).toContain('exceeds quota.maxBytes');

    // 3. pinned_saturation
    const pinnedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'asset-pinned-quota-'));
    try {
      const pinnedStore = new FileAssetStore(pinnedDir, { maxBytes: 6, policy: 'evict-oldest' });
      const pinned = await pinnedStore.put(new Uint8Array([1, 2, 3, 4]), testInput);
      await pinnedStore.pin(pinned.hash);
      let errPinned: OverQuotaError | undefined;
      try {
        await pinnedStore.put(new Uint8Array([5, 6, 7]), testInput);
      } catch (err) {
        errPinned = err as OverQuotaError;
      }
      expect(errPinned).toBeInstanceOf(OverQuotaError);
      expect(errPinned!.reason).toBe('pinned_saturation');
      expect(errPinned!.protectedCount).toBe(1);
      expect(errPinned!.protectedBytes).toBe(4);
      expect(errPinned!.message).toContain('unpin');
    } finally {
      await fs.rm(pinnedDir, { recursive: true, force: true });
    }
  });

  it('F-2b377ad9, F-f26e95c8, F-123d0787: emits blob_hash_mismatch, missing_blob for ghost sidecars, and field-specific invalid_sidecar_shape', async () => {
    const diagnostics: FileAssetStoreDiagnostic[] = [];
    const diagStore = new FileAssetStore(tmpDir, undefined, {
      onDiagnostic: (d) => diagnostics.push(d),
    });

    const a = await diagStore.put(new Uint8Array([1, 2, 3, 4]), testInput);
    const b = await diagStore.put(new Uint8Array([5, 6, 7, 8]), testInput);
    const c = await diagStore.put(new Uint8Array([9, 10, 11, 12]), testInput);

    // 1. Tamper blob a -> get(a.hash, { verify: true }) emits blob_hash_mismatch
    const binA = path.join(tmpDir, a.hash.slice(0, 2), `${a.hash}.bin`);
    await fs.writeFile(binA, new Uint8Array([99, 99, 99, 99]));
    expect(await diagStore.get(a.hash, { verify: true })).toBeNull();
    expect(diagnostics.some((d) => d.code === 'blob_hash_mismatch' && d.path === binA)).toBe(true);

    // 2. Delete blob b only -> list() emits missing_blob for ghost sidecar
    diagnostics.length = 0;
    const binB = path.join(tmpDir, b.hash.slice(0, 2), `${b.hash}.bin`);
    await fs.unlink(binB);
    const listed = await diagStore.list();
    expect(listed.map((m) => m.hash)).not.toContain(b.hash);
    const ghostDiag = diagnostics.find((d) => d.code === 'missing_blob' && d.path === binB);
    expect(ghostDiag).toBeDefined();
    expect(ghostDiag!.message).toContain('ghost sidecar');

    // 3. Corrupt sidecar c field (negative sizeBytes) -> invalid_sidecar_shape names exact field + hint
    diagnostics.length = 0;
    const jsonC = path.join(tmpDir, c.hash.slice(0, 2), `${c.hash}.json`);
    await fs.writeFile(jsonC, JSON.stringify({ ...c, sizeBytes: -5 }));
    expect(await diagStore.getMeta(c.hash)).toBeNull();
    const shapeDiag = diagnostics.find((d) => d.code === 'invalid_sidecar_shape');
    expect(shapeDiag).toBeDefined();
    expect(shapeDiag!.message).toContain('sizeBytes');
    expect(shapeDiag!.message).toContain('finite non-negative number');
    expect(shapeDiag!.message).toContain('remove the corrupt sidecar');
  });
});
