import { describe, it, expect } from 'vitest';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryAssetStore } from '@ai-rpg-engine/asset-registry';
import { ingestFilePack } from './ingest.js';
import { SoundRegistry } from './registry.js';
import type { SoundPackManifest } from './types.js';

const wavBytes = new Uint8Array([82, 73, 70, 70, 0, 0, 0, 0, 87, 65, 86, 69]);

function fileEntry(id: string, variants: string[]): SoundPackManifest['entries'][number] {
  return {
    id,
    tags: ['ambient'],
    domain: 'ambient',
    intensity: 'low',
    mood: ['calm'],
    durationClass: 'long-loop',
    cooldownMs: 0,
    variants,
    source: 'file',
  };
}

describe('ingestFilePack (F-2f138ec3)', () => {
  it('puts each file variant as kind audio and records hashes on the entry', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sp-ingest-'));
    await writeFile(join(dir, 'tavern_chatter_01.wav'), wavBytes);
    const manifest: SoundPackManifest = {
      name: 'medieval-tavern',
      version: '1.0.0',
      description: 'Tavern ambience',
      author: 'test',
      entries: [fileEntry('tavern_chatter', ['tavern_chatter_01.wav'])],
    };
    await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest), 'utf8');

    const store = new MemoryAssetStore();
    const result = await ingestFilePack(dir, store);

    expect(result.errors).toEqual([]);
    expect(result.ingested).toBe(1);
    const hash = result.manifest.entries[0].hashes?.['tavern_chatter_01.wav'];
    expect(hash).toMatch(/^[a-f0-9]{64}$/);

    const listed = await store.list({ kind: 'audio' });
    expect(listed).toHaveLength(1);
    expect(listed[0].kind).toBe('audio');
    expect(listed[0].mimeType).toBe('audio/wav');
    expect(listed[0].tags).toContain('sound:tavern_chatter');
    expect(listed[0].hash).toBe(hash);

    const registry = new SoundRegistry();
    registry.load(result.manifest);
    expect(registry.get('tavern_chatter')!.hashes?.['tavern_chatter_01.wav']).toBe(hash);
    expect(registry.pickVariant('tavern_chatter', 0)).toBe('tavern_chatter_01.wav');
    const poisoned = registry.get('tavern_chatter')!;
    poisoned.hashes!['tavern_chatter_01.wav'] = 'poison';
    expect(registry.get('tavern_chatter')!.hashes?.['tavern_chatter_01.wav']).toBe(hash);
  });

  it('reports a missing variant instead of putting a silent play', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sp-ingest-miss-'));
    const manifest: SoundPackManifest = {
      name: 'medieval-tavern',
      version: '1.0.0',
      description: 'Tavern ambience',
      author: 'test',
      entries: [fileEntry('tavern_chatter', ['tavern_chatter_01.wav'])],
    };

    const store = new MemoryAssetStore();
    const result = await ingestFilePack(dir, store, { manifest });

    expect(result.ingested).toBe(0);
    expect(result.errors.some((e) => /file not found/.test(e.message))).toBe(true);
    expect(await store.count()).toBe(0);
  });

  it('skips voice-soundboard entries and only hashes file-source variants', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sp-ingest-mix-'));
    await writeFile(join(dir, 'door.wav'), wavBytes);
    const manifest: SoundPackManifest = {
      name: 'mixed',
      version: '1.0.0',
      description: 'mixed',
      author: 'test',
      entries: [
        {
          id: 'ui_click',
          tags: ['ui'],
          domain: 'sfx',
          intensity: 'low',
          mood: ['neutral'],
          durationClass: 'oneshot',
          cooldownMs: 200,
          variants: [],
          source: 'voice-soundboard',
          voiceSoundboardEffect: 'click',
        },
        fileEntry('door_open', ['door.wav']),
      ],
    };

    const store = new MemoryAssetStore();
    const result = await ingestFilePack(dir, store, { manifest });
    expect(result.ingested).toBe(1);
    expect(result.manifest.entries[0].hashes).toBeUndefined();
    expect(result.manifest.entries[1].hashes?.['door.wav']).toBeTruthy();
  });

  it('surfaces schema errors from validateManifest on the ingest report', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sp-ingest-bad-'));
    const manifest = {
      name: 'bad',
      version: '1.0.0',
      description: 'bad',
      author: 'test',
      entries: [{ ...fileEntry('x', []), domain: 'not-a-domain' }],
    } as unknown as SoundPackManifest;

    const store = new MemoryAssetStore();
    const result = await ingestFilePack(dir, store, { manifest });
    expect(result.errors.some((e) => /domain/.test(e.message))).toBe(true);
  });

  it('rejects absolute paths, .. traversal, NUL bytes, and oversized files, and stores pack-relative source (F-1f780bdb)', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'sp-ingest-sec-'));
    const packDir = join(parent, 'pack');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(packDir);
    await writeFile(join(parent, 'secret.txt'), 'TOP-SECRET', 'utf8');
    await writeFile(join(packDir, 'good.wav'), wavBytes);
    await writeFile(join(packDir, 'big.wav'), new Uint8Array(2048));

    const secretAbs = join(parent, 'secret.txt');
    const manifest: SoundPackManifest = {
      name: 'sec-pack',
      version: '1.0.0',
      description: 'security test',
      author: 'test',
      entries: [
        fileEntry('escape_rel', ['../secret.txt']),
        fileEntry('escape_abs', [secretAbs]),
        fileEntry('nul_path', ['good.wav\0.txt']),
        fileEntry('too_big', ['big.wav']),
        fileEntry('ok_sound', ['good.wav']),
      ],
    };

    const store = new MemoryAssetStore();
    // Run with validate: false to exercise ingest-layer containment directly too
    const result = await ingestFilePack(packDir, store, {
      manifest,
      validate: false,
      maxFileBytes: 1024,
    });

    expect(result.ingested).toBe(1);
    expect(result.errors.some((e) => e.field === 'entries[0].variants[0]')).toBe(true);
    expect(result.errors.some((e) => e.field === 'entries[1].variants[0]')).toBe(true);
    expect(result.errors.some((e) => e.field === 'entries[2].variants[0]')).toBe(true);
    expect(result.errors.some((e) => e.field === 'entries[3].variants[0]' && /maximum size/.test(e.message))).toBe(true);

    const listed = await store.list({ kind: 'audio' });
    expect(listed).toHaveLength(1);
    // Source must be pack-relative, never an absolute host path
    expect(listed[0].source).toBe('good.wav');
    expect(listed[0].source).not.toContain(packDir);
  });

  it('rejects symlink/junction escapes outside pack directory when OS permits symlinks (F-1f780bdb)', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'sp-ingest-sym-'));
    const packDir = join(parent, 'pack');
    const outsideDir = join(parent, 'outside');
    const { mkdir, symlink } = await import('node:fs/promises');
    await mkdir(packDir);
    await mkdir(outsideDir);
    await writeFile(join(outsideDir, 'secret.wav'), wavBytes);

    let linked = false;
    try {
      // Directory junction works without elevated privileges on Windows; symlink on POSIX.
      await symlink(outsideDir, join(packDir, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
      linked = true;
    } catch {
      linked = false;
    }
    if (!linked) return;

    const manifest: SoundPackManifest = {
      name: 'sym-pack',
      version: '1.0.0',
      description: 'symlink test',
      author: 'test',
      entries: [fileEntry('escape_sym', ['linked/secret.wav'])],
    };
    const store = new MemoryAssetStore();
    const result = await ingestFilePack(packDir, store, { manifest });
    expect(result.ingested).toBe(0);
    expect(result.errors.some((e) => /escapes pack directory/.test(e.message))).toBe(true);
    expect(await store.count()).toBe(0);
  });

  it('stops ingestion before reading/writing when validateManifest reports errors (F-9793d585)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sp-ingest-stop-'));
    await writeFile(join(dir, 'ok.wav'), wavBytes);
    const manifest = {
      name: 'bad-schema',
      version: '1.0.0',
      description: 'bad',
      author: 'test',
      entries: [
        fileEntry('ok', ['ok.wav']),
        { ...fileEntry('bad', []), domain: 'not-a-domain' },
      ],
    } as unknown as SoundPackManifest;

    const store = new MemoryAssetStore();
    const result = await ingestFilePack(dir, store, { manifest });
    expect(result.ingested).toBe(0);
    expect(await store.count()).toBe(0);
    expect(result.errors.some((e) => /domain/.test(e.message))).toBe(true);
  });

  it('catches store.put() rejections into IngestResult.errors without aborting remaining variants (F-9793d585)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sp-ingest-puterr-'));
    await writeFile(join(dir, 'a.wav'), wavBytes);
    await writeFile(join(dir, 'b.wav'), wavBytes);
    const manifest: SoundPackManifest = {
      name: 'put-err',
      version: '1.0.0',
      description: 'put error test',
      author: 'test',
      entries: [fileEntry('snd', ['a.wav', 'b.wav'])],
    };

    let calls = 0;
    const flakyStore = {
      async put() {
        calls += 1;
        if (calls === 1) throw new Error('disk full');
        return { hash: 'b'.repeat(64) };
      },
    };
    const result = await ingestFilePack(dir, flakyStore, { manifest });
    expect(result.ingested).toBe(1);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0].field).toBe('entries[0].variants[0]');
    expect(result.errors[0].message).toMatch(/disk full/);
    expect(result.manifest.entries[0].hashes?.['b.wav']).toBe('b'.repeat(64));
  });

  it('returns structured schema errors instead of throwing on non-object root or non-array entry fields (F-e4178b7d)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sp-ingest-malformed-'));
    await writeFile(join(dir, 'manifest.json'), 'null', 'utf8');
    const store = new MemoryAssetStore();

    const nullRes = await ingestFilePack(dir, store);
    expect(nullRes.ingested).toBe(0);
    expect(nullRes.errors.length).toBeGreaterThan(0);
    expect(nullRes.errors[0].message).not.toMatch(/could not read manifest\.json/);

    const badFieldsManifest = {
      name: 'bad-fields',
      version: '1.0.0',
      description: 'bad',
      author: 'test',
      entries: [
        {
          ...fileEntry('broken', []),
          tags: 'not-an-array',
          mood: 42,
          variants: { bad: true },
        },
      ],
    } as unknown as SoundPackManifest;
    const fieldsRes = await ingestFilePack(dir, store, { manifest: badFieldsManifest });
    expect(fieldsRes.ingested).toBe(0);
    expect(fieldsRes.errors.length).toBeGreaterThan(0);
  });

  it('rejects forbidden object key variants even with validate: false and uses a null-prototype hashes map (F-d549d960)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sp-ingest-proto-'));
    await writeFile(join(dir, '__proto__'), wavBytes);
    await writeFile(join(dir, 'constructor'), wavBytes);
    await writeFile(join(dir, 'ok.wav'), wavBytes);

    const manifest: SoundPackManifest = {
      name: 'proto-pack',
      version: '1.0.0',
      description: 'proto test',
      author: 'test',
      entries: [fileEntry('proto_test', ['__proto__', 'constructor', 'ok.wav'])],
    };

    const store = new MemoryAssetStore();
    const result = await ingestFilePack(dir, store, { manifest, validate: false });
    expect(result.ingested).toBe(1);
    expect(result.errors.some((e) => e.field === 'entries[0].variants[0]')).toBe(true);
    expect(result.errors.some((e) => e.field === 'entries[0].variants[1]')).toBe(true);
    const hashes = result.manifest.entries[0].hashes!;
    expect(Object.getPrototypeOf(hashes)).toBeNull();
    expect(hashes['ok.wav']).toMatch(/^[a-f0-9]{64}$/);
  });

  it('ignores non-plain-object entry.hashes (string/array) when validate is false (F-a290a16d)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sp-ingest-badhashes-'));
    await writeFile(join(dir, 'a.wav'), wavBytes);
    await writeFile(join(dir, 'b.wav'), wavBytes);

    const manifest = {
      name: 'bad-hashes',
      version: '1.0.0',
      description: 'non-plain hashes test',
      author: 'test',
      entries: [
        { ...fileEntry('str_hashes', ['a.wav']), hashes: 'abc' },
        { ...fileEntry('arr_hashes', ['b.wav']), hashes: ['x', 'y'] },
      ],
    } as unknown as SoundPackManifest;

    const store = new MemoryAssetStore();
    const result = await ingestFilePack(dir, store, { manifest, validate: false });
    expect(result.errors).toEqual([]);
    expect(result.ingested).toBe(2);

    const strHashes = result.manifest.entries[0].hashes!;
    expect(Object.keys(strHashes)).toEqual(['a.wav']);
    expect(Object.getPrototypeOf(strHashes)).toBeNull();

    const arrHashes = result.manifest.entries[1].hashes!;
    expect(Object.keys(arrHashes)).toEqual(['b.wav']);
    expect(Object.getPrototypeOf(arrHashes)).toBeNull();
  });
});
