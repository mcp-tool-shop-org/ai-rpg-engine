import { describe, it, expect, beforeEach, vi } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  clearRegistry,
  getAllPacks,
  getPack,
  getPackSummaries,
  registerFromModule,
  packEntryFromModule,
  discoverInstalledPacks,
} from './index.js';
import * as fantasy from '@ai-rpg-engine/starter-fantasy';
import * as starterTemplate from '../../../templates/starter/src/index.js';

describe('registerFromModule / packEntryFromModule', () => {
  beforeEach(() => {
    clearRegistry();
  });

  it('lifts a shipped starter barrel into a PackEntry with session catalogs', () => {
    const entry = packEntryFromModule(fantasy);
    expect(entry).not.toBeNull();
    expect(entry!.meta.id).toBe('chapel-threshold');
    expect(entry!.manifest.id).toBe('chapel-threshold');
    expect(entry!.ruleset.id).toBe('fantasy-minimal');
    expect(typeof entry!.createGame).toBe('function');
    expect(Array.isArray(entry!.districts) && entry!.districts!.length >= 1).toBe(true);
    expect(entry!.buildCatalog).toBeDefined();
    expect(entry!.itemCatalog).toBeDefined();
    expect(Array.isArray(entry!.itemCatalog?.items) && entry!.itemCatalog!.items!.length >= 1).toBe(true);
    expect(Array.isArray(entry!.progressionTrees) && entry!.progressionTrees!.length >= 1).toBe(true);
    expect(Array.isArray(entry!.statusDefinitions) && entry!.statusDefinitions!.length >= 1).toBe(true);
    expect(entry!.content).toBeDefined();
    expect(Array.isArray(entry!.content?.entities) && entry!.content!.entities!.length >= 1).toBe(true);
  });

  it('registers the lifted entry; a second call is idempotent', () => {
    const first = registerFromModule(fantasy, '@ai-rpg-engine/starter-fantasy');
    const second = registerFromModule(fantasy, '@ai-rpg-engine/starter-fantasy');
    expect(second).toBe(first);
    expect(getPack('chapel-threshold')).toBe(first);
  });

  it('refuses a module that does not advertise packMeta + createGame', () => {
    expect(() => registerFromModule({ packMeta: { id: 'x' } }, 'partial')).toThrow(
      /does not advertise packMeta \+ \(createGame or pack\/toContentPack\)/,
    );
  });
});

describe('discoverInstalledPacks', () => {
  beforeEach(() => {
    clearRegistry();
  });

  it('imports a node-resolved starter, registers it, and preserves getPackSummaries display fields', async () => {
    const packs = await discoverInstalledPacks({
      from: { nodeResolution: ['@ai-rpg-engine/starter-fantasy'] },
    });
    expect(packs).toHaveLength(1);
    expect(packs[0].meta.id).toBe('chapel-threshold');
    expect(packs[0].buildCatalog).toBeDefined();
    expect(packs[0].itemCatalog).toBeDefined();
    expect(getPack('chapel-threshold')).toBe(packs[0]);

    const [summary] = getPackSummaries();
    expect(summary).toMatchObject({
      id: 'chapel-threshold',
      name: packs[0].meta.name,
      tagline: packs[0].meta.tagline,
      description: packs[0].meta.description,
      version: packs[0].meta.version,
      genres: packs[0].meta.genres,
      tones: packs[0].meta.tones,
    });
    expect(summary).toHaveProperty('genreLabels');
    expect(summary).not.toHaveProperty('buildCatalog');
  });

  it('accepts moduleUrls alongside nodeResolution', async () => {
    const packs = await discoverInstalledPacks({
      from: { moduleUrls: [], nodeResolution: ['@ai-rpg-engine/starter-fantasy'] },
    });
    expect(packs[0].meta.id).toBe('chapel-threshold');
  });

  it('throws when from has no specifiers', async () => {
    await expect(discoverInstalledPacks({ from: {} })).rejects.toThrow(/both empty/);
  });

  it('throws when a specifier cannot be imported', async () => {
    await expect(
      discoverInstalledPacks({ from: { nodeResolution: ['@ai-rpg-engine/definitely-not-a-pack'] } }),
    ).rejects.toThrow(/failed to import/);
  });

  it('lifts the published starter template as a catalog member (F-2abeea73 / F-77de12b0)', () => {
    const entry = registerFromModule(starterTemplate, 'starter-template');
    expect(entry.meta.id).toBe('my-game');
    expect(entry.buildCatalog).toBeDefined();
    expect(entry.itemCatalog).toBeDefined();
    expect(Array.isArray(entry.progressionTrees) && entry.progressionTrees!.length >= 1).toBe(true);
    expect(Array.isArray(entry.statusDefinitions)).toBe(true);
    expect(Array.isArray(entry.districts) && entry.districts!.length >= 1).toBe(true);
  });

  it('F-4374f28f: named TS catalog exports override content-derived catalogs', () => {
    const entry = packEntryFromModule({
      packMeta: {
        id: 'override-pack',
        name: 'Override',
        tagline: '',
        genres: [],
        difficulty: 'beginner',
        tones: [],
        tags: [],
        engineVersion: '*',
        version: '1',
        description: '',
        narratorTone: '',
      },
      manifest: {
        id: 'override-pack',
        title: 'Override',
        version: '1',
        engineVersion: '*',
        ruleset: 'r',
        modules: [],
        contentPacks: [],
      },
      ruleset: {
        id: 'r',
        name: 'R',
        version: '1',
        stats: [],
        resources: [],
        verbs: [],
        formulas: [],
        defaultModules: [],
        progressionModels: [],
      },
      createGame: () => ({}),
      buildCatalog: { packId: 'from-export' },
      pack: {
        buildCatalog: { packId: 'from-content' },
        items: [{ id: 'from-content-item' }],
        districts: [{ id: 'd', controllingFaction: 'f' }],
      },
    });
    expect(entry).not.toBeNull();
    expect(entry!.buildCatalog).toEqual({ packId: 'from-export' });
    expect(entry!.itemCatalog).toEqual({ items: [{ id: 'from-content-item' }] });
    expect(entry!.districts).toEqual([{ id: 'd', controllingFaction: 'f' }]);
  });

  it('F-91a5ec29: lifts mod.pack / toContentPack() onto PackEntry.content', () => {
    const entry = packEntryFromModule(starterTemplate);
    expect(entry).not.toBeNull();
    expect(entry!.content).toBeDefined();
    expect(Array.isArray(entry!.content!.entities) && entry!.content!.entities!.length >= 1).toBe(true);
    expect(Array.isArray(entry!.content!.zones) && entry!.content!.zones!.length >= 1).toBe(true);
  });

  it('F-91a5ec29: JSON specifiers load via loadContentFromFile as catalog-only entries', async () => {
    const jsonUrl = new URL('../../../templates/starter/src/content.json', import.meta.url);
    const packs = await discoverInstalledPacks({
      from: { moduleUrls: [jsonUrl.href] },
    });
    expect(packs).toHaveLength(1);
    expect(packs[0].content).toBeDefined();
    expect(Array.isArray(packs[0].content!.entities)).toBe(true);
    expect(packs[0].needsRuntimeHost).toBe(true);
    expect(typeof packs[0].createGame).not.toBe('function');
    const [summary] = getPackSummaries();
    expect(summary.needsRuntimeHost).toBe(true);
  });

  it('F-4374f28f: JSON specifier with buildCatalog lifts entry.buildCatalog from content', async () => {
    const jsonUrl = new URL('../../../templates/starter/src/content.json', import.meta.url);
    const packs = await discoverInstalledPacks({
      from: { moduleUrls: [jsonUrl.href] },
    });
    expect(packs[0].buildCatalog).toBeDefined();
    expect(packs[0].itemCatalog).toBeDefined();
    expect(Array.isArray(packs[0].itemCatalog?.items) && packs[0].itemCatalog!.items!.length >= 1).toBe(true);
    expect(Array.isArray(packs[0].progressionTrees) && packs[0].progressionTrees!.length >= 1).toBe(true);
    expect(Array.isArray(packs[0].districts) && packs[0].districts!.length >= 1).toBe(true);
    expect(Array.isArray(packs[0].statusDefinitions)).toBe(true);
  });

  it('F-b2d31aad: JSON specifier prefers authored meta/manifest over the filename stub', async () => {
    const jsonUrl = new URL('../../../templates/starter/src/content.json', import.meta.url);
    const packs = await discoverInstalledPacks({
      from: { moduleUrls: [jsonUrl.href] },
    });
    expect(packs[0].meta.id).toBe('my-game');
    expect(packs[0].meta.name).toBe('My Game');
    expect(packs[0].manifest.id).toBe('my-game');
    expect(packs[0].manifest.title).toBe('My Game');
  });

  it('F-b2d31aad / F-4374f28f: starter-fantasy content.json lists as Chapel Threshold with catalogs', async () => {
    const jsonUrl = new URL('../../starter-fantasy/src/content.json', import.meta.url);
    const packs = await discoverInstalledPacks({
      from: { moduleUrls: [jsonUrl.href] },
    });
    expect(packs[0].meta.id).toBe('chapel-threshold');
    expect(packs[0].meta.name).toBe('The Chapel Threshold');
    expect(packs[0].buildCatalog).toBeDefined();
    expect(Array.isArray(packs[0].itemCatalog?.items) && packs[0].itemCatalog!.items!.length >= 1).toBe(true);
    expect(Array.isArray(packs[0].statusDefinitions) && packs[0].statusDefinitions!.length >= 1).toBe(true);
    expect(packs[0].needsRuntimeHost).toBe(true);
  });

  it('F-b2d31aad: overlay JSON without meta/manifest keeps the filename stub', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'w31-json-pack-'));
    const file = join(dir, 'overlay-only.json');
    writeFileSync(file, JSON.stringify({
      entities: [{ id: 'e', type: 'npc', name: 'E' }],
      zones: [{ id: 'z', name: 'Z' }],
    }));
    try {
      const packs = await discoverInstalledPacks({ from: { moduleUrls: [file] } });
      expect(packs[0].meta.id).toBe('overlay-only');
      expect(packs[0].meta.name).toBe('overlay-only');
      expect(packs[0].meta.tagline).toBe('JSON content pack');
      expect(packs[0].needsRuntimeHost).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('F-8c87b57f: rejects disallowed URL schemes, relative traversals, unallowlisted packages, and allowedRoots escapes', async () => {
    await expect(
      discoverInstalledPacks({ from: { moduleUrls: ['data:text/javascript,export const x=1'] } }),
    ).rejects.toThrow(/disallowed URL scheme/);
    await expect(
      discoverInstalledPacks({ from: { moduleUrls: ['https://evil.example/pack.js'] } }),
    ).rejects.toThrow(/disallowed URL scheme/);
    await expect(
      discoverInstalledPacks({ from: { moduleUrls: ['../escape.js'] } }),
    ).rejects.toThrow(/absolute path or file: URL/);
    await expect(
      discoverInstalledPacks({ from: { nodeResolution: ['node:fs'] } }),
    ).rejects.toThrow(/disallowed scheme/);
    await expect(
      discoverInstalledPacks({ from: { nodeResolution: ['evil-untrusted-pkg'] } }),
    ).rejects.toThrow(/not permitted by allowedPackages/);

    const dir = mkdtempSync(join(tmpdir(), 'w2-root-gate-'));
    const allowedDir = mkdtempSync(join(tmpdir(), 'w2-allowed-root-'));
    const outsideFile = join(dir, 'outside.json');
    writeFileSync(outsideFile, JSON.stringify({ zones: [{ id: 'z', name: 'Z' }] }));
    try {
      await expect(
        discoverInstalledPacks({
          from: { moduleUrls: [outsideFile] },
          allowedRoots: [allowedDir],
        }),
      ).rejects.toThrow(/outside allowedRoots/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(allowedDir, { recursive: true, force: true });
    }
  });

  it('F-eb5e2ffc: enforces runLoadGate by default (refuses unknown top-level keys / bad engineVersion; skipGate bypasses)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'w2-gate-'));
    const badKeyFile = join(dir, 'bad-key.json');
    writeFileSync(badKeyFile, JSON.stringify({
      zones: [{ id: 'z', name: 'Z' }],
      rogueTopLevelKey: true,
    }));
    const badVerFile = join(dir, 'bad-ver.json');
    writeFileSync(badVerFile, JSON.stringify({
      manifest: {
        id: 'old-pack',
        title: 'Old',
        version: '1.0.0',
        engineVersion: '>=1.0.0 <2.0.0',
        ruleset: 'r',
        modules: [],
      },
      zones: [{ id: 'z', name: 'Z' }],
    }));
    try {
      await expect(
        discoverInstalledPacks({ from: { moduleUrls: [badKeyFile] } }),
      ).rejects.toThrow(/failed load gate/);
      await expect(
        discoverInstalledPacks({ from: { moduleUrls: [badVerFile] } }),
      ).rejects.toThrow(/failed load gate/);

      // Explicit skipGate: true opts out
      const skipped = await discoverInstalledPacks({
        from: { moduleUrls: [badKeyFile] },
        skipGate: true,
      });
      expect(skipped).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('F-61499f53: metaFromJsonPack validates each field explicitly instead of blindly spreading untrusted JSON', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'w2-meta-val-'));
    const file = join(dir, 'weird-meta.json');
    writeFileSync(file, JSON.stringify({
      meta: {
        id: 'weird-pack',
        name: 'Weird Pack',
        tagline: 12345,
        difficulty: 'nightmare',
        genres: ['fantasy', 99, 'not-a-genre'],
        tones: ['dark', null, 'bogus'],
        tags: ['valid-tag', 42],
        description: { bad: true },
        narratorTone: [],
        version: 7,
        engineVersion: false,
      },
      zones: [{ id: 'z', name: 'Z' }],
    }));
    try {
      const [entry] = await discoverInstalledPacks({ from: { moduleUrls: [file] } });
      expect(entry.meta.id).toBe('weird-pack');
      expect(entry.meta.tagline).toBe('JSON content pack');
      expect(entry.meta.difficulty).toBe('beginner');
      expect(entry.meta.genres).toEqual(['fantasy']);
      expect(entry.meta.tones).toEqual(['dark']);
      expect(entry.meta.tags).toEqual(['valid-tag']);
      expect(typeof entry.meta.description).toBe('string');
      expect(entry.meta.narratorTone).toBe('');
      expect(entry.meta.version).toBe('0.0.0');
      expect(entry.meta.engineVersion).toBe('*');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('F-40ae713a: surfaces toContentPack() exceptions rather than silently discarding them', () => {
    const brokenMod = {
      packMeta: {
        id: 'broken-exporter',
        name: 'Broken',
        tagline: '',
        genres: [],
        difficulty: 'beginner',
        tones: [],
        tags: [],
        engineVersion: '>=4.0.0 <5.0.0',
        version: '1.0.0',
        description: '',
        narratorTone: '',
      },
      toContentPack: () => {
        throw new Error('exporter exploded');
      },
    };
    expect(() => registerFromModule(brokenMod, 'broken')).toThrow(/exporter exploded/);

    const withFallback = packEntryFromModule({
      ...brokenMod,
      pack: { zones: [{ id: 'z', name: 'Z' }] },
    });
    expect(withFallback?.contentLoadError).toContain('exporter exploded');
  });

  it('F-80671645: handles uppercase FILE: URL with #fragment and rejects malformed file: URLs with context', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'w2-url-'));
    const file = join(dir, 'frag-pack.json');
    writeFileSync(file, JSON.stringify({ zones: [{ id: 'z', name: 'Z' }] }));
    const { pathToFileURL } = await import('node:url');
    const urlStr = pathToFileURL(file).href.replace(/^file:/, 'FILE:') + '?v=1#section';
    try {
      const [entry] = await discoverInstalledPacks({ from: { moduleUrls: [urlStr] } });
      expect(entry.meta.id).toBe('frag-pack');
      await expect(
        discoverInstalledPacks({ from: { moduleUrls: ['file://not valid%%%'] } }),
      ).rejects.toThrow(/malformed file URL/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('F-8906f8ac: discoverInstalledPacks invokes toContentPack() only once per module', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'w2-once-'));
    const modPath = join(dir, 'once-pack.mjs');
    writeFileSync(
      modPath,
      `
      export let calls = 0;
      export const packMeta = {
        id: 'once-pack',
        name: 'Once Pack',
        tagline: '',
        genres: ['fantasy'],
        difficulty: 'beginner',
        tones: ['dark'],
        tags: [],
        engineVersion: '>=4.0.0 <5.0.0',
        version: '1.0.0',
        description: '',
        narratorTone: '',
      };
      export const manifest = {
        id: 'once-pack',
        title: 'Once Pack',
        version: '1.0.0',
        engineVersion: '>=4.0.0 <5.0.0',
        ruleset: 'once-rules',
        modules: [],
        contentPacks: ['once-pack'],
      };
      export const ruleset = {
        id: 'once-rules',
        name: 'Once',
        version: '1.0.0',
        stats: [],
        resources: [],
        verbs: [],
        formulas: [],
        defaultModules: [],
        progressionModels: [],
      };
      export function toContentPack() {
        calls++;
        return { zones: [{ id: 'z', name: 'Z' }] };
      }
      `,
    );
    const { pathToFileURL } = await import('node:url');
    const modUrl = pathToFileURL(modPath).href;
    try {
      const [entry] = await discoverInstalledPacks({
        from: { moduleUrls: [modUrl] },
        allowedRoots: [dir],
      });
      expect(entry.meta.id).toBe('once-pack');
      const loadedMod = await import(modUrl);
      expect(loadedMod.calls).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('F-b834b93d: browser barrel has zero node:* imports', async () => {
    const { readFileSync } = await import('node:fs');
    const { dirname } = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const srcDir = dirname(fileURLToPath(import.meta.url));
    for (const f of ['browser.ts', 'lift.ts', 'registry.ts', 'rubric.ts', 'types.ts']) {
      const src = readFileSync(join(srcDir, f), 'utf-8');
      expect(src, `${f} must not import node:*`).not.toMatch(/from\s+['"]node:/);
    }
    const browserMod = await import('./browser.js');
    expect('discoverInstalledPacks' in browserMod).toBe(false);
    expect(typeof browserMod.registerPack).toBe('function');
    expect(typeof browserMod.validatePackRubric).toBe('function');
  });

  it('F-5a226292: resets lastIndex for global/sticky allowedPackages RegExp rules and derives default engineVersion', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'w4-discover-'));
    const { readFileSync } = await import('node:fs');
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
    const matchingVer = join(dir, 'matching-ver.json');
    writeFileSync(matchingVer, JSON.stringify({
      manifest: {
        id: 'cur-pack',
        title: 'Cur',
        version: '1.0.0',
        engineVersion: pkg.version,
        ruleset: 'r',
        modules: [],
      },
      zones: [{ id: 'z', name: 'Z' }],
    }));
    try {
      const packs = await discoverInstalledPacks({ from: { moduleUrls: [matchingVer] } });
      expect(packs[0].meta.id).toBe('cur-pack');

      // Global regex allowlist must not alternate allow/deny across repeated specs
      const globalRe = /^@ai-rpg-engine\//g;
      await expect(
        discoverInstalledPacks({
          from: {
            nodeResolution: ['@ai-rpg-engine/starter-fantasy', '@ai-rpg-engine/starter-fantasy'],
          },
          allowedPackages: [globalRe],
        }),
      ).resolves.toHaveLength(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('F-8213b0dd: rejects remote file: hosts and Windows UNC / network-share paths', async () => {
    await expect(
      discoverInstalledPacks({ from: { moduleUrls: ['file://evil.example/share/pack.mjs'] } }),
    ).rejects.toThrow(/remote file: host/);
    await expect(
      discoverInstalledPacks({ from: { moduleUrls: ['FILE://EVIL.EXAMPLE/share/pack.json'] } }),
    ).rejects.toThrow(/remote file: host/);
    await expect(
      discoverInstalledPacks({ from: { moduleUrls: ['file:////evil.example/share/pack.mjs'] } }),
    ).rejects.toThrow(/UNC \/ network-share/);
    await expect(
      discoverInstalledPacks({ from: { moduleUrls: ['\\\\evil.example\\share\\pack.mjs'] } }),
    ).rejects.toThrow(/UNC \/ network-share/);
    await expect(
      discoverInstalledPacks({ from: { moduleUrls: ['//evil.example/share/pack.mjs'] } }),
    ).rejects.toThrow(/UNC \/ network-share/);

    // Control: local file://localhost/... URL still loads a real JSON pack
    const dir = mkdtempSync(join(tmpdir(), 'w6-localhost-url-'));
    const file = join(dir, 'local-pack.json');
    writeFileSync(file, JSON.stringify({ zones: [{ id: 'z', name: 'Z' }] }));
    const { pathToFileURL } = await import('node:url');
    const localhostUrl = pathToFileURL(file).href.replace(/^file:\/\/\//, 'file://localhost/');
    try {
      const [entry] = await discoverInstalledPacks({ from: { moduleUrls: [localhostUrl] } });
      expect(entry.meta.id).toBe('local-pack');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('F-b4ddae9f: attaches metadataWarnings and invokes onWarning when JSON pack supplies invalid difficulty/genres/tones/tags', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'w9-meta-warn-'));
    const file = join(dir, 'warn-pack.json');
    writeFileSync(file, JSON.stringify({
      meta: {
        id: 'warn-pack',
        name: 'Warn Pack',
        difficulty: 'extreme',
        genres: ['fantasy', 'scifi'],
        tones: ['dark', 'spooky'],
        tags: ['ok', 123],
      },
      zones: [{ id: 'z', name: 'Z' }],
    }));
    const warnings: string[] = [];
    try {
      const [entry] = await discoverInstalledPacks({
        from: { moduleUrls: [file] },
        onWarning: (w) => warnings.push(w),
      });
      expect(entry.metadataWarnings).toBeDefined();
      expect(entry.metadataWarnings!.some((w) => w.includes('meta.difficulty') && w.includes('extreme'))).toBe(true);
      expect(entry.metadataWarnings!.some((w) => w.includes('meta.genres[1]') && w.includes('scifi'))).toBe(true);
      expect(entry.metadataWarnings!.some((w) => w.includes('meta.tones[1]') && w.includes('spooky'))).toBe(true);
      expect(entry.metadataWarnings!.some((w) => w.includes('meta.tags[1]'))).toBe(true);
      expect(warnings).toEqual(entry.metadataWarnings!.map((w) => `[warn-pack] ${w}`));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('F-fe7b4b86: discoverInstalledPacks commits atomically (failed later specifier leaves registry untouched)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'w9-atomic-discover-'));
    const goodFile = join(dir, 'good-pack.json');
    const badFile = join(dir, 'bad-pack.json');
    writeFileSync(goodFile, JSON.stringify({
      meta: { id: 'atomic-good', name: 'Atomic Good' },
      zones: [{ id: 'z', name: 'Z' }],
    }));
    writeFileSync(badFile, '{ invalid json');
    try {
      await expect(
        discoverInstalledPacks({ from: { moduleUrls: [goodFile, badFile] } }),
      ).rejects.toThrow(/failed loadContentFromFile/);
      // Specifier 0 must NOT remain registered after specifier 1 failed
      expect(getPack('atomic-good')).toBeUndefined();
      expect(getAllPacks()).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('F-fd807240: sanitizes control/ANSI characters in rejected discoverInstalledPacks specifiers', async () => {
    const malicious = '@ai-rpg-engine/bad\x1b[31m\nfake-log';
    let caught: Error | undefined;
    try {
      await discoverInstalledPacks({ from: { nodeResolution: [malicious] } });
    } catch (err) {
      caught = err as Error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught!.message).not.toContain('\x1b');
    expect(caught!.message).not.toContain('\n');
    expect(caught!.message).toContain('\\x1b[31m\\nfake-log');
  });

  it('F-80b2f811: discoverInstalledPacks accepts explicit options.gate.engineVersion without reading package.json at import time', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'w9-lazy-ver-'));
    const file = join(dir, 'gated-pack.json');
    writeFileSync(file, JSON.stringify({
      meta: { id: 'lazy-ver-pack', name: 'Lazy Ver Pack' },
      zones: [{ id: 'z', name: 'Z' }],
    }));
    try {
      const [entry] = await discoverInstalledPacks({
        from: { moduleUrls: [file] },
        gate: { engineVersion: '4.1.1' },
      });
      expect(entry.meta.id).toBe('lazy-ver-pack');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('F-3603ce56: rejects empty/whitespace name & title during lifting/metadata parsing and guards null options', async () => {
    // packEntryFromModule rejects empty and whitespace-only meta.name
    const baseMeta = {
      id: 'empty-name-pack',
      name: '',
      tagline: '',
      genres: [],
      difficulty: 'beginner' as const,
      tones: [],
      tags: [],
      engineVersion: '*',
      version: '1.0.0',
      description: '',
      narratorTone: '',
    };
    expect(packEntryFromModule({ packMeta: baseMeta, pack: { zones: [] } })).toBeNull();
    expect(packEntryFromModule({ packMeta: { ...baseMeta, name: '   ' }, pack: { zones: [] } })).toBeNull();

    // Playable module with empty manifest.title is rejected by isManifest()
    expect(
      packEntryFromModule({
        packMeta: { ...baseMeta, name: 'Valid Name' },
        manifest: { id: 'empty-name-pack', title: '', version: '1.0.0', engineVersion: '*', ruleset: 'r', modules: [] },
        ruleset: { id: 'r', name: 'R', version: '1.0.0', stats: [], resources: [], verbs: [], formulas: [], defaultModules: [], progressionModels: [] },
        createGame: () => ({}),
      }),
    ).toBeNull();

    // JSON pack with empty meta.name falls back to filename stub instead of failing later in registerPack()
    const dir = mkdtempSync(join(tmpdir(), 'w11-empty-name-'));
    const file = join(dir, 'fallback-stem.json');
    writeFileSync(file, JSON.stringify({
      meta: { id: 'bad-empty-name', name: '   ' },
      zones: [{ id: 'z', name: 'Z' }],
    }));
    try {
      const [entry] = await discoverInstalledPacks({ from: { moduleUrls: [file] } });
      expect(entry.meta.id).toBe('fallback-stem');
      expect(entry.meta.name).toBe('fallback-stem');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // discoverInstalledPacks(null) throws a clean Error (never raw TypeError reading .from)
    await expect(
      discoverInstalledPacks(null as unknown as Parameters<typeof discoverInstalledPacks>[0]),
    ).rejects.toThrow(/discoverInstalledPacks: pass \{ from:/);
  });

  it('F-4e31563a: discoverInstalledPacks forwards entry.contentLoadError to options.onWarning when toContentPack() throws and falls back to mod.pack', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'w11-content-load-err-'));
    const modPath = join(dir, 'fallback-pack.mjs');
    writeFileSync(
      modPath,
      `
      export const packMeta = {
        id: 'fallback-warn-pack',
        name: 'Fallback Warn Pack',
        tagline: '',
        genres: ['fantasy'],
        difficulty: 'beginner',
        tones: ['dark'],
        tags: [],
        engineVersion: '>=4.0.0 <5.0.0',
        version: '1.0.0',
        description: '',
        narratorTone: '',
      };
      export function toContentPack() {
        throw new Error('broken-builder-fn');
      }
      export const pack = { zones: [{ id: 'z', name: 'Z' }] };
      `,
    );
    const { pathToFileURL } = await import('node:url');
    const modUrl = pathToFileURL(modPath).href;
    const warnings: string[] = [];
    try {
      const [entry] = await discoverInstalledPacks({
        from: { moduleUrls: [modUrl] },
        allowedRoots: [dir],
        onWarning: (w) => warnings.push(w),
      });
      expect(entry.contentLoadError).toContain('broken-builder-fn');
      expect(warnings).toContain(`[fallback-warn-pack] ${entry.contentLoadError}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('F-562686ce: imports validated absolute filesystem .mjs paths via pathToFileURL across platforms (incl. Windows drive paths)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'w14-abs-mjs-'));
    const modPath = join(dir, 'abs-pack.mjs');
    writeFileSync(
      modPath,
      `
      export const packMeta = {
        id: 'abs-path-pack',
        name: 'Abs Path Pack',
        tagline: '',
        genres: ['fantasy'],
        difficulty: 'beginner',
        tones: ['dark'],
        tags: [],
        engineVersion: '>=4.0.0 <5.0.0',
        version: '1.0.0',
        description: '',
        narratorTone: '',
      };
      export const pack = { zones: [{ id: 'z', name: 'Z' }] };
      `,
    );
    try {
      const [entry] = await discoverInstalledPacks({
        from: { moduleUrls: [modPath] },
        allowedRoots: [dir],
      });
      expect(entry.meta.id).toBe('abs-path-pack');
      expect(getPack('abs-path-pack')).toBe(entry);

      // Failed import includes pathToFileURL recovery hint
      const missingPath = join(dir, 'does-not-exist.mjs');
      await expect(
        discoverInstalledPacks({
          from: { moduleUrls: [missingPath] },
          allowedRoots: [dir],
        }),
      ).rejects.toThrow(/pathToFileURL/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('F-a771394d: surfaces distinct liftPackModule failure reasons (non-object, bad packMeta, missing createGame/pack, missing ruleset/manifest)', async () => {
    const baseMeta = {
      id: 'playable-missing',
      name: 'Playable Missing',
      tagline: '',
      genres: ['fantasy'],
      difficulty: 'beginner' as const,
      tones: ['dark'],
      tags: [],
      engineVersion: '>=4.0.0 <5.0.0',
      version: '1.0.0',
      description: '',
      narratorTone: '',
    };
    expect(() => registerFromModule(null, 'null-mod')).toThrow(/not an object/);
    expect(() => registerFromModule({ packMeta: { id: 'x' } }, 'bad-meta')).toThrow(/invalid packMeta/);
    expect(() => registerFromModule({ packMeta: baseMeta }, 'no-content')).toThrow(/missing createGame\(\) factory/);
    expect(() =>
      registerFromModule({ packMeta: baseMeta, createGame: () => ({}) }, 'missing-both'),
    ).toThrow(/ruleset.*manifest/);

    const dir = mkdtempSync(join(tmpdir(), 'w14-lift-reason-'));
    const modPath = join(dir, 'missing-manifest.mjs');
    writeFileSync(
      modPath,
      `
      export const packMeta = ${JSON.stringify(baseMeta)};
      export const ruleset = { id: 'r', name: 'R', version: '1.0.0', stats: [], resources: [], verbs: [], formulas: [], defaultModules: [], progressionModels: [] };
      export function createGame() { return {}; }
      `,
    );
    try {
      await expect(
        discoverInstalledPacks({ from: { moduleUrls: [modPath] }, allowedRoots: [dir] }),
      ).rejects.toThrow(/GameManifest \(manifest\)/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('F-5edc2339 & F-df33c2b2: sanitizes toContentPack() errors in entry.contentLoadError, registerFromModule, and prefixed onWarning', async () => {
    const baseMeta = {
      id: 'ansi-boom-pack',
      name: 'Ansi Boom Pack',
      tagline: '',
      genres: ['fantasy'],
      difficulty: 'beginner' as const,
      tones: ['dark'],
      tags: [],
      engineVersion: '>=4.0.0 <5.0.0',
      version: '1.0.0',
      description: '',
      narratorTone: '',
    };
    const throwingMod = {
      packMeta: baseMeta,
      toContentPack: () => {
        throw new Error('boom\x1b[31m\ninjected');
      },
    };
    const fallbackEntry = packEntryFromModule({ ...throwingMod, pack: { zones: [{ id: 'z', name: 'Z' }] } });
    expect(fallbackEntry?.contentLoadError).toContain('boom\\x1b[31m\\ninjected');
    expect(fallbackEntry?.contentLoadError).not.toContain('\x1b');
    expect(fallbackEntry?.contentLoadError).not.toContain('\n');

    let caught: Error | undefined;
    try {
      registerFromModule(throwingMod, 'bad\x1b[32m-src');
    } catch (err) {
      caught = err as Error;
    }
    expect(caught?.message).not.toContain('\x1b');
    expect(caught?.message).toContain('boom\\x1b[31m\\ninjected');
  });

  it('F-49418680: rejects non-array from.moduleUrls and from.nodeResolution with descriptive errors', async () => {
    await expect(
      discoverInstalledPacks({
        from: { moduleUrls: './pack.json' } as unknown as Parameters<typeof discoverInstalledPacks>[0]['from'],
      }),
    ).rejects.toThrow(/from\.moduleUrls must be an array of strings \(got string\)/);

    await expect(
      discoverInstalledPacks({
        from: { nodeResolution: { pkg: 'x' } } as unknown as Parameters<typeof discoverInstalledPacks>[0]['from'],
      }),
    ).rejects.toThrow(/from\.nodeResolution must be an array of strings \(got object\)/);

    await expect(
      discoverInstalledPacks({
        from: { moduleUrls: [123 as unknown as string] },
      }),
    ).rejects.toThrow(/from\.moduleUrls\[0\] must be a non-empty string \(got number\)/);
  });

  it('F-4dbde171: metaFromJsonSpec uses sanitized basename without leaking host path in meta.description', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'w17-json-meta-'));
    const jsonPath = join(dir, 'secret-dungeon.json');
    writeFileSync(jsonPath, JSON.stringify({ zones: [{ id: 'hall', name: 'Hall' }] }));
    try {
      const [entry] = await discoverInstalledPacks({
        from: { moduleUrls: [jsonPath] },
        allowedRoots: [dir],
        skipGate: true,
      });
      expect(entry.meta.id).toBe('secret-dungeon');
      expect(entry.meta.name).toBe('secret-dungeon');
      expect(entry.meta.description).toBe(
        'Loaded from secret-dungeon.json. Catalog-only until a runtime host supplies createGame.',
      );
      expect(entry.meta.description).not.toContain(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('F-b996e260: browser-pure packEntryFromJsonPack and registerFromJsonPack validate, gate, lift catalogs, and register idempotently', async () => {
    const browserMod = await import('./browser.js');
    expect(typeof browserMod.metaFromJsonPack).toBe('function');
    expect(typeof browserMod.packEntryFromJsonPack).toBe('function');
    expect(typeof browserMod.registerFromJsonPack).toBe('function');

    const pack = {
      schemaVersion: '5.4.0',
      meta: {
        id: 'browser-json-pack',
        name: 'Browser JSON Pack',
        genres: ['fantasy', 'not-a-genre'],
        difficulty: 'beginner',
        tones: ['dark'],
        tags: ['browser'],
      },
      manifest: {
        id: 'browser-json-pack',
        title: 'Browser JSON Pack',
        version: '1.0.0',
        engineVersion: '>=4.0.0 <5.0.0',
        ruleset: 'std',
        modules: [],
      },
      zones: [{ id: 'z1', name: 'Entry' }],
      entities: [{ id: 'hero', type: 'player', name: 'Hero' }],
      items: [{ id: 'lantern', name: 'Lantern' }],
      statuses: [{ id: 'lit', name: 'Lit', tags: ['light'], stacking: 'refresh' }],
      districts: [{ id: 'd1', name: 'D1', zoneIds: ['z1'], tags: [] }],
    };

    const lifted = browserMod.packEntryFromJsonPack(pack, {
      source: 'https://cdn.example/packs/browser-json-pack.json?v=1',
      gate: { engineVersion: '4.2.0' },
    });
    expect(lifted.meta.id).toBe('browser-json-pack');
    expect(lifted.meta.genres).toEqual(['fantasy']);
    expect(lifted.metadataWarnings?.length).toBe(1);
    expect(lifted.needsRuntimeHost).toBe(true);
    expect(lifted.itemCatalog?.items?.map((i) => i.id)).toEqual(['lantern']);
    expect(lifted.districts).toHaveLength(1);
    expect(lifted.statusDefinitions).toHaveLength(1);

    // Refuses unknown top-level keys by default (fail-closed load gate)
    expect(() =>
      browserMod.packEntryFromJsonPack({ zones: [{ id: 'z1', name: 'Z1' }], rogueKey: 1 }),
    ).toThrow(/failed load gate/);

    // Refuses invalid pack shapes via loadContent
    expect(() =>
      browserMod.packEntryFromJsonPack({ zones: 'not-an-array' }),
    ).toThrow(/failed loadContent/);

    // Registers idempotently, binds createGame host, and forwards metadataWarnings
    const warnings: string[] = [];
    const hostFactory = vi.fn(() => ({} as unknown as import('@ai-rpg-engine/core').Engine));
    const registered = browserMod.registerFromJsonPack(pack, {
      createGame: hostFactory,
      gate: { engineVersion: '4.2.0' },
      onWarning: (w) => warnings.push(w),
    });
    expect(registered.needsRuntimeHost).toBeUndefined();
    expect(typeof registered.createGame).toBe('function');
    registered.createGame!(42);
    expect(hostFactory).toHaveBeenCalledWith(expect.objectContaining({ schemaVersion: '5.4.0' }), 42);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('[browser-json-pack]');
    expect(getPack('browser-json-pack')).toBe(registered);

    // Idempotent second call returns existing entry
    const again = browserMod.registerFromJsonPack(pack, { gate: { engineVersion: '4.2.0' } });
    expect(again).toBe(registered);
  });
});
