// Browser purity & conditional export-map verification (F-b996e260).
// Verifies zero node:* imports across the entire transitive module graph of
// content-schema/browser, pack-registry/browser, and asset-registry/browser,
// plus Vite/esbuild/Rollup-safe conditional exports ordering across all three packages.

import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCHEMA_PKG_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PACKAGES_DIR = resolve(SCHEMA_PKG_DIR, '..');

const RELATIVE_IMPORT_RE = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"](\.[^'"]+)['"]/g;
const NODE_IMPORT_RE = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]node:[^'"]+['"]|import\(\s*['"]node:[^'"]+['"]\s*\)/;
const BARE_CONTENT_SCHEMA_ROOT_RE = /(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"]@ai-rpg-engine\/content-schema['"]/;

function walkTransitiveLocalFiles(entryTsFile: string): string[] {
  const visited = new Set<string>();
  const queue = [resolve(entryTsFile)];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (visited.has(current)) continue;
    visited.add(current);
    const src = readFileSync(current, 'utf8');
    const dir = dirname(current);
    for (const match of src.matchAll(RELATIVE_IMPORT_RE)) {
      const spec = match[1];
      const tsPath = resolve(dir, spec.replace(/\.js$/, '.ts'));
      if (existsSync(tsPath) && !visited.has(tsPath)) {
        queue.push(tsPath);
      }
    }
  }
  return [...visited].sort();
}

describe('F-b996e260 — browser purity & conditional export-map verification', () => {
  it('packages/content-schema/src/browser.ts has zero node:* imports across its entire transitive module graph', async () => {
    const entry = join(SCHEMA_PKG_DIR, 'src', 'browser.ts');
    const files = walkTransitiveLocalFiles(entry);
    expect(files.length).toBeGreaterThanOrEqual(8);

    for (const file of files) {
      const src = readFileSync(file, 'utf8');
      expect(src, `${file} must not import node:*`).not.toMatch(NODE_IMPORT_RE);
    }

    const browserMod = await import('./browser.js');
    expect(typeof browserMod.loadContent).toBe('function');
    expect(typeof browserMod.runLoadGate).toBe('function');
    expect(typeof browserMod.applyContentPack).toBe('function');
    expect(typeof browserMod.extractSessionContent).toBe('function');
    expect(typeof browserMod.checkEdgeGateSelfLocks).toBe('function');
    expect(typeof browserMod.checkZoneReachability).toBe('function');
    expect(browserMod.ENGINE_CAPABILITIES).toBeDefined();
    expect(typeof browserMod.pendingItemSpawnKey).toBe('function');
    expect(typeof browserMod.pendingEntitySpawnKey).toBe('function');
    // Node-only APIs must stay off the browser barrel
    expect('loadContentFromFile' in browserMod).toBe(false);
    expect('toJsonSchema' in browserMod).toBe(false);
    expect('contentPackSchemaPath' in browserMod).toBe(false);
  });

  it('pack-registry/src/browser.ts and asset-registry/src/browser.ts have zero node:* imports across their transitive module graphs', () => {
    const packRegistryEntry = join(PACKAGES_DIR, 'pack-registry', 'src', 'browser.ts');
    const packFiles = walkTransitiveLocalFiles(packRegistryEntry);
    expect(packFiles.some((f) => f.endsWith('lift.ts'))).toBe(true);
    for (const file of packFiles) {
      const src = readFileSync(file, 'utf8');
      expect(src, `${file} must not import node:*`).not.toMatch(NODE_IMPORT_RE);
      expect(
        src,
        `${file} must import @ai-rpg-engine/content-schema/browser rather than root content-schema`,
      ).not.toMatch(BARE_CONTENT_SCHEMA_ROOT_RE);
    }

    const assetRegistryEntry = join(PACKAGES_DIR, 'asset-registry', 'src', 'browser.ts');
    const assetFiles = walkTransitiveLocalFiles(assetRegistryEntry);
    expect(assetFiles.length).toBeGreaterThanOrEqual(5);
    for (const file of assetFiles) {
      const src = readFileSync(file, 'utf8');
      expect(src, `${file} must not import node:*`).not.toMatch(NODE_IMPORT_RE);
    }
  });

  it('conditional export maps in content-schema, pack-registry, and asset-registry keep browser before import and types before import', () => {
    for (const pkgName of ['content-schema', 'pack-registry', 'asset-registry']) {
      const pkgPath = join(PACKAGES_DIR, pkgName, 'package.json');
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
        type?: string;
        sideEffects?: boolean;
        exports?: Record<string, unknown>;
      };

      expect(pkg.type, `${pkgName} must be type:module`).toBe('module');
      expect(pkg.sideEffects, `${pkgName} must declare sideEffects:false`).toBe(false);
      expect(pkg.exports, `${pkgName} must declare exports`).toBeDefined();

      const rootExport = pkg.exports?.['.'] as Record<string, unknown> | undefined;
      expect(rootExport, `${pkgName} missing exports["."]`).toBeDefined();
      const rootKeys = Object.keys(rootExport!);
      expect(rootKeys.indexOf('browser'), `${pkgName} exports["."] must list browser condition`).toBeGreaterThanOrEqual(0);
      expect(rootKeys.indexOf('import'), `${pkgName} exports["."] must list import condition`).toBeGreaterThan(rootKeys.indexOf('browser'));
      expect(rootKeys.indexOf('types'), `${pkgName} exports["."] must list types before import`).toBeLessThan(rootKeys.indexOf('import'));

      const browserCond = rootExport!.browser as Record<string, string>;
      expect(Object.keys(browserCond)).toEqual(['types', 'import']);
      expect(browserCond.types).toBe('./dist/browser.d.ts');
      expect(browserCond.import).toBe('./dist/browser.js');

      const browserSub = pkg.exports?.['./browser'] as Record<string, string> | undefined;
      expect(browserSub, `${pkgName} missing exports["./browser"]`).toBeDefined();
      expect(Object.keys(browserSub!)).toEqual(['types', 'import']);
      expect(browserSub!.types).toBe('./dist/browser.d.ts');
      expect(browserSub!.import).toBe('./dist/browser.js');

      const nodeSub = pkg.exports?.['./node'] as Record<string, string> | undefined;
      expect(nodeSub, `${pkgName} missing exports["./node"]`).toBeDefined();
      expect(Object.keys(nodeSub!)).toEqual(['types', 'import']);
      expect(nodeSub!.types).toBe('./dist/node.d.ts');
      expect(nodeSub!.import).toBe('./dist/node.js');
    }
  });
});
