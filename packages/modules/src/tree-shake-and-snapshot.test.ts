import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { Engine, type GameManifest } from '@ai-rpg-engine/core';
import {
  statusCore,
  buildCombatStack,
  createPerceptionFilter,
  createTraversalCore,
  buildWorldStack,
  DISTRICT_DYNAMICS_V2,
  runWorldTick,
} from './index.js';

const SRC_DIR = dirname(fileURLToPath(import.meta.url));
const PKG_DIR = resolve(SRC_DIR, '..');
const DIST_DIR = join(PKG_DIR, 'dist');
const requireFromPkg = createRequire(join(PKG_DIR, 'package.json'));

function buildValueImportGraph(srcDir: string): Record<string, string[]> {
  const files = readdirSync(srcDir).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'));
  const fileSet = new Set(files);
  const adj: Record<string, string[]> = {};
  const importRe = /(?:import|export)\s+(?!type\s)[^'"]*from\s+['"]\.\/([^'"]+)\.js['"]/g;

  for (const file of files) {
    const content = readFileSync(join(srcDir, file), 'utf8');
    const deps = new Set<string>();
    let m: RegExpExecArray | null;
    while ((m = importRe.exec(content)) !== null) {
      const stmt = m[0];
      const brace = stmt.match(/\{([^}]*)\}/);
      if (brace && !stmt.includes('*') && !/^import\s+[A-Za-z_$]/.test(stmt)) {
        const specs = brace[1]!.split(',').map((s) => s.trim()).filter(Boolean);
        if (specs.length > 0 && specs.every((s) => s.startsWith('type '))) continue;
      }
      const target = `${m[1]!}.ts`;
      if (fileSet.has(target)) deps.add(target);
    }
    adj[file] = [...deps];
  }
  return adj;
}

function findSCCs(adj: Record<string, string[]>): string[][] {
  const index = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const sccs: string[][] = [];
  let currentIndex = 0;

  function strongConnect(v: string): void {
    index.set(v, currentIndex);
    lowlink.set(v, currentIndex);
    currentIndex++;
    stack.push(v);
    onStack.add(v);

    for (const w of adj[v] ?? []) {
      if (!index.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v)!, index.get(w)!));
      }
    }

    if (lowlink.get(v) === index.get(v)) {
      const component: string[] = [];
      while (true) {
        const w = stack.pop()!;
        onStack.delete(w);
        component.push(w);
        if (w === v) break;
      }
      if (component.length > 1) sccs.push(component.sort());
    }
  }

  for (const v of Object.keys(adj)) {
    if (!index.has(v)) strongConnect(v);
  }
  return sccs;
}

async function gzipBytes(bytes: Uint8Array): Promise<Uint8Array> {
  const cs = new CompressionStream('gzip');
  const writer = cs.writable.getWriter();
  await writer.write(bytes as unknown as BufferSource);
  await writer.close();
  const chunks: Uint8Array[] = [];
  const reader = cs.readable.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  const total = chunks.reduce((acc, c) => acc + c.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

async function gunzipBytes(bytes: Uint8Array): Promise<Uint8Array> {
  const ds = new DecompressionStream('gzip');
  const writer = ds.writable.getWriter();
  await writer.write(bytes as unknown as BufferSource);
  await writer.close();
  const chunks: Uint8Array[] = [];
  const reader = ds.readable.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  const total = chunks.reduce((acc, c) => acc + c.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

describe('Pillar 4 — cycle severance, 18 named ESM subpaths, Rollup tree-shake budget, and CW1. gzip snapshot gate', () => {
  it('has ZERO strongly connected components in packages/modules value-import graph', () => {
    const adj = buildValueImportGraph(SRC_DIR);
    const sccs = findSCCs(adj);
    expect(sccs).toEqual([]);
  });

  it('exposes "." plus all 18 named ESM subpaths with types-first ordering and real src/dist targets', () => {
    const pkg = JSON.parse(readFileSync(join(PKG_DIR, 'package.json'), 'utf8')) as {
      exports: Record<string, { types: string; import: string }>;
    };
    const expectedSubpaths = [
      '.',
      './host',
      './simulation',
      './traversal',
      './dialogue',
      './inventory',
      './status',
      './combat',
      './abilities',
      './cognition',
      './districts',
      './economy',
      './agency',
      './quests',
      './progression',
      './world-tick',
      './world-stack',
      './profiles',
      './inspector',
    ];
    expect(Object.keys(pkg.exports).sort()).toEqual([...expectedSubpaths].sort());

    for (const [subpath, entry] of Object.entries(pkg.exports)) {
      const keys = Object.keys(entry);
      expect(keys[0], `${subpath} must list "types" before "import"`).toBe('types');
      expect(keys[1], `${subpath} must list "import" second`).toBe('import');
      const stem = subpath === '.' ? 'index' : subpath.slice(2);
      expect(entry.types).toBe(`./dist/${stem}.d.ts`);
      expect(entry.import).toBe(`./dist/${stem}.js`);
      expect(existsSync(join(SRC_DIR, `${stem}.ts`)), `src/${stem}.ts exists`).toBe(true);
      expect(existsSync(join(DIST_DIR, `${stem}.js`)), `dist/${stem}.js exists`).toBe(true);
    }
  });

  it('passes real Rollup tree-shake budget (< 250 KB for traversal+dialogue+inventory+status, zero world-tick inclusion)', async () => {
    const { rollup } = requireFromPkg('rollup') as {
      rollup: (opts: unknown) => Promise<{
        generate: (out: unknown) => Promise<{ output: Array<{ code: string; modules: Record<string, unknown> }> }>;
        close: () => Promise<void>;
      }>;
    };

    const bundleEntries = async (entryFiles: string[]) => {
      const virtualId = '\0virtual-subpath-bundle';
      const code = entryFiles
        .map((f, i) => `export * as s${i} from ${JSON.stringify(join(DIST_DIR, f))};`)
        .join('\n');
      const bundle = await rollup({
        input: virtualId,
        external: (id: string) => id.startsWith('@ai-rpg-engine/') || id.startsWith('node:'),
        plugins: [
          {
            name: 'virtual-entry',
            resolveId(id: string) {
              return id === virtualId ? id : null;
            },
            load(id: string) {
              return id === virtualId ? code : null;
            },
          },
        ],
      });
      const { output } = await bundle.generate({ format: 'es' });
      const chunk = output[0]!;
      const moduleNames = Object.keys(chunk.modules)
        .filter((m) => !m.startsWith('\0'))
        .map((m) => m.replace(/\\/g, '/').split('/').pop()!);
      await bundle.close();
      return { bytes: chunk.code.length, moduleNames };
    };

    const minimalCombo = await bundleEntries(['traversal.js', 'dialogue.js', 'inventory.js', 'status.js']);
    const statusOnly = await bundleEntries(['status.js']);
    const inventoryOnly = await bundleEntries(['inventory.js']);
    const fullBarrel = await bundleEntries(['index.js']);

    expect(minimalCombo.moduleNames).not.toContain('world-tick.js');
    expect(minimalCombo.bytes).toBeLessThan(250 * 1024);
    expect(statusOnly.bytes).toBeLessThan(80 * 1024);
    expect(inventoryOnly.bytes).toBeLessThan(30 * 1024);
    expect(minimalCombo.bytes).toBeLessThan(fullBarrel.bytes * 0.25);

    // Sanity check dist/state-keys.js exists and is tiny
    expect(statSync(join(DIST_DIR, 'state-keys.js')).size).toBeLessThan(25 * 1024);
  });

  it('passes real CW1. CompressionStream("gzip") snapshot gate (<= 64 KiB target / <= 512 KiB ceiling) with lossless round-trip', async () => {
    const manifest: GameManifest = {
      id: 'cw1-snapshot-gate',
      title: 'CW1 Snapshot Gate',
      version: '1.0.0',
      engineVersion: '4.2.0',
      ruleset: 'fantasy',
      modules: [],
      contentPacks: [],
    };
    const combat = buildCombatStack({
      statMapping: { attack: 'vigor', precision: 'instinct', resolve: 'will' },
      playerId: 'hero',
      c2: true,
    });
    const worldStack = buildWorldStack({
      playerId: 'hero',
      factions: [{ factionId: 'guild', entityIds: ['guard-1'], cohesion: 0.7 }],
      districts: [
        { id: 'market', name: 'Market', zoneIds: ['sq-1', 'sq-2'], tags: ['wealthy'], controllingFaction: 'guild' },
      ],
      economyGenre: 'fantasy',
      districtDynamicsVersion: DISTRICT_DYNAMICS_V2,
    });

    const engine = new Engine({
      manifest,
      seed: 77,
      modules: [statusCore, ...combat.modules, createPerceptionFilter(), createTraversalCore(), ...worldStack.modules],
    });
    engine.store.addZone({ id: 'sq-1', roomId: 'sq-1', name: 'Square 1', tags: ['town'], neighbors: ['sq-2'] });
    engine.store.addZone({ id: 'sq-2', roomId: 'sq-2', name: 'Square 2', tags: ['town'], neighbors: ['sq-1'] });
    engine.store.addEntity({
      id: 'hero',
      blueprintId: 'hero',
      type: 'player',
      name: 'Hero',
      tags: ['player'],
      stats: { vigor: 8, instinct: 8, will: 6 },
      resources: { hp: 30, maxHp: 30, stamina: 15 },
      statuses: [],
      zoneId: 'sq-1',
    });
    engine.store.addEntity({
      id: 'guard-1',
      blueprintId: 'guard',
      type: 'npc',
      name: 'Guard',
      tags: ['npc'],
      faction: 'guild',
      stats: { vigor: 6, instinct: 6, will: 6 },
      resources: { hp: 18, maxHp: 18, stamina: 10 },
      statuses: [],
      zoneId: 'sq-2',
      ai: { profileId: 'cautious', goals: [], fears: [], alertLevel: 10, knowledge: {} },
    });
    engine.store.state.playerId = 'hero';
    engine.store.state.locationId = 'sq-1';

    for (let i = 0; i < 6; i++) {
      engine.submitAction('move', { targetIds: [i % 2 === 0 ? 'sq-2' : 'sq-1'] });
      runWorldTick(engine, { log: () => {} });
    }

    const serialized = engine.serialize();
    const rawBytes = new TextEncoder().encode(serialized);
    const gz = await gzipBytes(rawBytes);
    const cw1Payload = `CW1.${Buffer.from(gz).toString('base64url')}`;
    const cw1Bytes = new TextEncoder().encode(cw1Payload).byteLength;

    // Target <= 64 KiB, hard ceiling <= 512 KiB
    expect(gz.byteLength).toBeLessThanOrEqual(64 * 1024);
    expect(cw1Bytes).toBeLessThanOrEqual(64 * 1024);
    expect(cw1Bytes).toBeLessThanOrEqual(512 * 1024);

    // Lossless CW1. round-trip
    expect(cw1Payload.startsWith('CW1.')).toBe(true);
    const decoded = await gunzipBytes(Buffer.from(cw1Payload.slice(4), 'base64url'));
    expect(new TextDecoder().decode(decoded)).toBe(serialized);
  });
});
