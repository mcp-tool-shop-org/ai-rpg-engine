import { describe, it, expect, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { FileAssetStore, MemoryAssetStore } from '@ai-rpg-engine/asset-registry';
import {
  generatePortraits,
  ensurePortraits,
  isPortraitBatchFailure,
  generateBackgrounds,
  ensureBackgrounds,
  generateIcons,
  ensureIcons,
  ensurePortraitVariants,
  ensureBackgroundVariants,
  ensureIconVariants,
  isSceneBatchFailure,
  isIconBatchFailure,
  isBatchFailure,
} from './batch.js';
import { PlaceholderProvider } from './placeholder-provider.js';
import type {
  PortraitRequest,
  SceneRequest,
  IconRequest,
  ImageProvider,
  GenerationOutcome,
  GenerationOptions,
} from './types.js';

const base: PortraitRequest = {
  characterName: 'Aldric',
  archetypeName: 'Penitent Knight',
  backgroundName: 'Oath-Breaker',
  traits: ['Iron Frame'],
  tags: ['martial'],
  genre: 'fantasy',
};

function req(name: string): PortraitRequest {
  return { ...base, characterName: name };
}

/** Provider that can fail specific character names and count generate() calls. */
class NamedProvider implements ImageProvider {
  readonly name: string;
  calls: string[] = [];
  inFlight = 0;
  maxInFlight = 0;
  constructor(
    name: string,
    private readonly failFor: ReadonlySet<string> = new Set(),
    private readonly delayMs = 0,
  ) {
    this.name = name;
  }
  async isAvailable(): Promise<boolean> {
    return true;
  }
  async generate(prompt: string, opts?: GenerationOptions): Promise<GenerationOutcome> {
    this.inFlight += 1;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    this.calls.push(prompt);
    try {
      if (this.delayMs > 0) await new Promise((r) => setTimeout(r, this.delayMs));
      const who = /(?:Portrait|Scene|Icon) of ([^,]+)/.exec(prompt)?.[1] ?? prompt;
      if (this.failFor.has(who)) {
        return { ok: false, code: 'timeout', error: `failed ${who}`, hint: 'retry' };
      }
      return {
        ok: true,
        image: new TextEncoder().encode(`png:${who}`),
        mimeType: 'image/png',
        width: opts?.width ?? 512,
        height: opts?.height ?? 512,
        prompt,
        durationMs: this.delayMs,
      };
    } finally {
      this.inFlight -= 1;
    }
  }
}

describe('generatePortraits (F-48a47f12)', () => {
  it('returns empty results for an empty roster', async () => {
    const store = new MemoryAssetStore();
    const out = await generatePortraits([], new PlaceholderProvider(), store);
    expect(out.results).toEqual([]);
  });

  it('throws on concurrency < 1', async () => {
    const store = new MemoryAssetStore();
    await expect(
      generatePortraits([req('A')], new PlaceholderProvider(), store, { concurrency: 0 }),
    ).rejects.toThrow(/concurrency/);
  });

  it('isolates ImageGenError per item so a later request still succeeds', async () => {
    const store = new MemoryAssetStore();
    const provider = new NamedProvider('comfyui', new Set(['Nyx']));
    const out = await generatePortraits(
      [req('Aldric'), req('Nyx'), req('Bram')],
      provider,
      store,
      { concurrency: 1 },
    );

    expect(out.results).toHaveLength(3);
    expect(isPortraitBatchFailure(out.results[0])).toBe(false);
    expect(isPortraitBatchFailure(out.results[1])).toBe(true);
    expect(isPortraitBatchFailure(out.results[2])).toBe(false);
    if (isPortraitBatchFailure(out.results[1])) {
      expect(out.results[1].request.characterName).toBe('Nyx');
      expect(out.results[1].error.message).toMatch(/Nyx/);
    }
    expect(await store.count()).toBe(2);
  });

  it('reports progress after each item', async () => {
    const store = new MemoryAssetStore();
    const progress: Array<{ completed: number; ok: boolean; index: number }> = [];
    await generatePortraits(
      [req('A'), req('B')],
      new PlaceholderProvider(),
      store,
      { onProgress: (p) => progress.push({ completed: p.completed, ok: p.ok, index: p.index }) },
    );
    expect(progress).toEqual([
      { completed: 1, ok: true, index: 0 },
      { completed: 2, ok: true, index: 1 },
    ]);
  });

  it('caps in-flight work at the concurrency setting', async () => {
    const store = new MemoryAssetStore();
    const provider = new NamedProvider('farm', new Set(), 30);
    await generatePortraits(
      [req('A'), req('B'), req('C'), req('D')],
      provider,
      store,
      { concurrency: 2 },
    );
    expect(provider.maxInFlight).toBeLessThanOrEqual(2);
    expect(provider.maxInFlight).toBeGreaterThan(1);
  });

  it('fails remaining items when the signal is already aborted', async () => {
    const store = new MemoryAssetStore();
    const ac = new AbortController();
    ac.abort();
    const provider = new NamedProvider('comfyui');
    const out = await generatePortraits([req('A'), req('B')], provider, store, { signal: ac.signal });
    expect(out.results.every(isPortraitBatchFailure)).toBe(true);
    expect(provider.calls).toHaveLength(0);
  });
});

describe('ensurePortraits (F-48a47f12)', () => {
  it('reuses ensurePortrait identity matching so a second batch does not re-generate', async () => {
    const store = new MemoryAssetStore();
    const provider = new NamedProvider('farm');
    const requests = [req('Aldric'), req('Nyx')];

    const first = await ensurePortraits(requests, provider, store);
    expect(first.results.every((r) => !isPortraitBatchFailure(r))).toBe(true);
    const callsAfterFirst = provider.calls.length;

    const second = await ensurePortraits(requests, provider, store);
    expect(second.results.every((r) => !isPortraitBatchFailure(r))).toBe(true);
    expect(provider.calls.length).toBe(callsAfterFirst);
    expect(await store.count()).toBe(2);

    if (!isPortraitBatchFailure(first.results[0]) && !isPortraitBatchFailure(second.results[0])) {
      expect(second.results[0].hash).toBe(first.results[0].hash);
    }
  });
});

function scene(zoneId: string, locationName = zoneId): SceneRequest {
  return {
    zoneId,
    locationName,
    description: 'candlelit interior',
    genre: 'fantasy',
  };
}

function icon(itemId: string, name = itemId): IconRequest {
  return {
    itemId,
    name,
    description: 'worn metal',
    genre: 'fantasy',
  };
}

describe('generateBackgrounds / generateIcons (F-3a495263)', () => {
  it('isolates ImageGenError so a later background still succeeds', async () => {
    const store = new MemoryAssetStore();
    const provider = new NamedProvider('comfyui', new Set(['Nyx Chapel']));
    const out = await generateBackgrounds(
      [scene('chapel', 'Ashen Chapel'), scene('nyx', 'Nyx Chapel'), scene('tavern', 'Ashen Tavern')],
      provider,
      store,
      { concurrency: 1 },
    );
    expect(out.results).toHaveLength(3);
    expect(isSceneBatchFailure(out.results[0])).toBe(false);
    expect(isSceneBatchFailure(out.results[1])).toBe(true);
    expect(isSceneBatchFailure(out.results[2])).toBe(false);
    if (isSceneBatchFailure(out.results[1])) {
      expect(out.results[1].request.zoneId).toBe('nyx');
    }
    expect(await store.count()).toBe(2);
  });

  it('isolates ImageGenError so a later icon still succeeds', async () => {
    const store = new MemoryAssetStore();
    const provider = new NamedProvider('comfyui', new Set(['Cursed Lantern']));
    const out = await generateIcons(
      [icon('chalice', 'Ashen Chalice'), icon('lantern', 'Cursed Lantern'), icon('key', 'Iron Key')],
      provider,
      store,
    );
    expect(out.results).toHaveLength(3);
    expect(isIconBatchFailure(out.results[0])).toBe(false);
    expect(isIconBatchFailure(out.results[1])).toBe(true);
    expect(isIconBatchFailure(out.results[2])).toBe(false);
    expect(await store.count()).toBe(2);
  });

  it('ensureBackgrounds / ensureIcons reuse identity matching', async () => {
    const store = new MemoryAssetStore();
    const provider = new NamedProvider('farm');
    const scenes = [scene('chapel', 'Ashen Chapel')];
    const icons = [icon('chalice', 'Ashen Chalice')];

    const bg1 = await ensureBackgrounds(scenes, provider, store);
    const ic1 = await ensureIcons(icons, provider, store);
    const calls = provider.calls.length;
    const bg2 = await ensureBackgrounds(scenes, provider, store);
    const ic2 = await ensureIcons(icons, provider, store);
    expect(provider.calls.length).toBe(calls);
    expect(isSceneBatchFailure(bg1.results[0])).toBe(false);
    expect(isIconBatchFailure(ic1.results[0])).toBe(false);
    if (!isSceneBatchFailure(bg1.results[0]) && !isSceneBatchFailure(bg2.results[0])) {
      expect(bg2.results[0].hash).toBe(bg1.results[0].hash);
    }
    if (!isIconBatchFailure(ic1.results[0]) && !isIconBatchFailure(ic2.results[0])) {
      expect(ic2.results[0].hash).toBe(ic1.results[0].hash);
    }
  });
});

describe('ensurePortraitVariants / scene / icon (F-1777850b)', () => {
  it('isolates ImageGenError per variant job so a later slot still succeeds', async () => {
    const store = new MemoryAssetStore();
    const provider = new NamedProvider('comfyui', new Set(['Nyx']));
    const placeholder = new PlaceholderProvider();
    const aldrich = await generatePortraits([req('Aldric')], placeholder, store);
    const nyx = await generatePortraits([req('Nyx')], placeholder, store);
    const bram = await generatePortraits([req('Bram')], placeholder, store);
    const aldrichItem = aldrich.results[0];
    const nyxItem = nyx.results[0];
    const bramItem = bram.results[0];
    if (isPortraitBatchFailure(aldrichItem) || isPortraitBatchFailure(nyxItem) || isPortraitBatchFailure(bramItem)) {
      throw new Error('placeholder generate failed');
    }

    const out = await ensurePortraitVariants(
      [
        { baseHash: aldrichItem.hash, request: req('Aldric'), variant: 'injured' },
        { baseHash: nyxItem.hash, request: req('Nyx'), variant: 'injured' },
        { baseHash: bramItem.hash, request: req('Bram'), variant: 'aged' },
      ],
      provider,
      store,
    );
    expect(out.results).toHaveLength(3);
    expect(isBatchFailure(out.results[0])).toBe(false);
    expect(isBatchFailure(out.results[1])).toBe(true);
    expect(isBatchFailure(out.results[2])).toBe(false);
    if (isBatchFailure(out.results[1])) {
      expect(out.results[1].request.variant).toBe('injured');
      expect(out.results[1].request.request.characterName).toBe('Nyx');
    }
  });

  it('ensureBackgroundVariants / ensureIconVariants isolate failures and reuse identity', async () => {
    const store = new MemoryAssetStore();
    const placeholder = new PlaceholderProvider();
    const bg = await generateBackgrounds([scene('chapel', 'Ashen Chapel')], placeholder, store);
    const ic = await generateIcons([icon('chalice', 'Ashen Chalice')], placeholder, store);
    const bgItem = bg.results[0];
    const icItem = ic.results[0];
    if (isSceneBatchFailure(bgItem) || isIconBatchFailure(icItem)) {
      throw new Error('placeholder generate failed');
    }
    const failBg = new NamedProvider('comfyui', new Set(['Nyx Chapel']));
    const bgOut = await ensureBackgroundVariants(
      [
        { baseHash: bgItem.hash, request: scene('chapel', 'Ashen Chapel'), variant: 'night' },
        { baseHash: bgItem.hash, request: scene('nyx', 'Nyx Chapel'), variant: 'burning' },
      ],
      failBg,
      store,
    );
    expect(isBatchFailure(bgOut.results[0])).toBe(false);
    expect(isBatchFailure(bgOut.results[1])).toBe(true);

    const farm = new NamedProvider('farm');
    const icOut1 = await ensureIconVariants(
      [{ baseHash: icItem.hash, request: icon('chalice', 'Ashen Chalice'), variant: 'cracked' }],
      farm,
      store,
    );
    const calls = farm.calls.length;
    const icOut2 = await ensureIconVariants(
      [{ baseHash: icItem.hash, request: icon('chalice', 'Ashen Chalice'), variant: 'cracked' }],
      farm,
      store,
    );
    expect(isBatchFailure(icOut1.results[0])).toBe(false);
    expect(isBatchFailure(icOut2.results[0])).toBe(false);
    expect(farm.calls.length).toBe(calls);
  });
});

describe('batch kind-filtered snapshot reuse (1d4fd4ba)', () => {
  it('ensurePortraits, ensureBackgrounds, and ensureIcons call store.list() once per batch', async () => {
    const store = new MemoryAssetStore();
    const provider = new NamedProvider('farm');
    const listSpy = vi.spyOn(store, 'list');

    const portraits = Array.from({ length: 10 }, (_, i) => req(`Hero ${i}`));
    const scenes = Array.from({ length: 10 }, (_, i) => scene(`zone-${i}`, `Zone ${i}`));
    const icons = Array.from({ length: 10 }, (_, i) => icon(`item-${i}`, `Item ${i}`));

    // Cold batches (10 misses each -> still 1 store.list({ kind }) call per batch)
    listSpy.mockClear();
    await ensurePortraits(portraits, provider, store);
    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(listSpy).toHaveBeenCalledWith({ kind: 'portrait' });

    listSpy.mockClear();
    await ensureBackgrounds(scenes, provider, store);
    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(listSpy).toHaveBeenCalledWith({ kind: 'background' });

    listSpy.mockClear();
    await ensureIcons(icons, provider, store);
    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(listSpy).toHaveBeenCalledWith({ kind: 'icon' });

    // Warm batches (10 cache hits each -> 0 provider calls and still 1 store.list({ kind }) per batch)
    const callsBeforeWarm = provider.calls.length;

    listSpy.mockClear();
    const p2 = await ensurePortraits(portraits, provider, store);
    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(p2.results.every((r) => !isPortraitBatchFailure(r))).toBe(true);

    listSpy.mockClear();
    const b2 = await ensureBackgrounds(scenes, provider, store);
    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(b2.results.every((r) => !isSceneBatchFailure(r))).toBe(true);

    listSpy.mockClear();
    const i2 = await ensureIcons(icons, provider, store);
    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(i2.results.every((r) => !isIconBatchFailure(r))).toBe(true);

    expect(provider.calls.length).toBe(callsBeforeWarm);
  });

  it('ensurePortraitVariants, ensureBackgroundVariants, and ensureIconVariants call store.list() once per batch', async () => {
    const store = new MemoryAssetStore();
    const placeholder = new PlaceholderProvider();
    const farm = new NamedProvider('farm');

    const pBase = await generatePortraits([req('Aldric')], placeholder, store);
    const bBase = await generateBackgrounds([scene('chapel', 'Ashen Chapel')], placeholder, store);
    const iBase = await generateIcons([icon('chalice', 'Ashen Chalice')], placeholder, store);
    if (
      isPortraitBatchFailure(pBase.results[0]) ||
      isSceneBatchFailure(bBase.results[0]) ||
      isIconBatchFailure(iBase.results[0])
    ) {
      throw new Error('base generation failed');
    }

    const listSpy = vi.spyOn(store, 'list');

    listSpy.mockClear();
    await ensurePortraitVariants(
      [
        { baseHash: pBase.results[0].hash, request: req('Aldric'), variant: 'injured' },
        { baseHash: pBase.results[0].hash, request: req('Aldric'), variant: 'aged' },
        { baseHash: pBase.results[0].hash, request: req('Aldric'), variant: 'scarred' },
      ],
      farm,
      store,
    );
    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(listSpy).toHaveBeenCalledWith({ kind: 'portrait' });

    listSpy.mockClear();
    await ensureBackgroundVariants(
      [
        { baseHash: bBase.results[0].hash, request: scene('chapel', 'Ashen Chapel'), variant: 'night' },
        { baseHash: bBase.results[0].hash, request: scene('chapel', 'Ashen Chapel'), variant: 'ruined' },
      ],
      farm,
      store,
    );
    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(listSpy).toHaveBeenCalledWith({ kind: 'background' });

    listSpy.mockClear();
    await ensureIconVariants(
      [
        { baseHash: iBase.results[0].hash, request: icon('chalice', 'Ashen Chalice'), variant: 'cracked' },
        { baseHash: iBase.results[0].hash, request: icon('chalice', 'Ashen Chalice'), variant: 'gilded' },
      ],
      farm,
      store,
    );
    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(listSpy).toHaveBeenCalledWith({ kind: 'icon' });
  });

  it('reuses a newly generated asset for duplicate requests within the same batch without re-scanning', async () => {
    const store = new MemoryAssetStore();
    const provider = new NamedProvider('farm');
    const listSpy = vi.spyOn(store, 'list');

    const out = await ensurePortraits([req('Aldric'), req('Aldric'), req('Nyx')], provider, store, {
      concurrency: 1,
    });
    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(provider.calls).toHaveLength(2);
    expect(out.results.every((r) => !isPortraitBatchFailure(r))).toBe(true);
    if (!isPortraitBatchFailure(out.results[0]) && !isPortraitBatchFailure(out.results[1])) {
      expect(out.results[1].hash).toBe(out.results[0].hash);
    }
  });

  it('regenerates when a snapshotted FileAssetStore entry has a corrupt blob on disk', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'image-gen-batch-corrupt-'));
    try {
      const store = new FileAssetStore(tmpDir);
      const provider = new NamedProvider('farm');
      const first = await ensurePortraits([req('Aldric')], provider, store);
      if (isPortraitBatchFailure(first.results[0])) throw new Error('first ensure failed');

      // Tamper the stored .bin so verify:true returns null
      const origHash = first.results[0].hash;
      const binPath = path.join(tmpDir, origHash.slice(0, 2), `${origHash}.bin`);
      await fs.writeFile(binPath, Buffer.from('corrupt-bytes'));

      const second = await ensurePortraits([req('Aldric')], provider, store);
      expect(isPortraitBatchFailure(second.results[0])).toBe(false);
      expect(provider.calls).toHaveLength(2);
      expect(await store.get(origHash, { verify: true })).not.toBeNull();
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
