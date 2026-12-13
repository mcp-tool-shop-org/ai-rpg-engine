import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const PACKAGES_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

const BROWSER_PURE_PACKAGES: Record<string, string> = {
  '@ai-rpg-engine/core': join(PACKAGES_DIR, 'core', 'src', 'index.ts'),
  '@ai-rpg-engine/content-schema': join(PACKAGES_DIR, 'content-schema', 'src', 'browser.ts'),
  '@ai-rpg-engine/content-schema/browser': join(PACKAGES_DIR, 'content-schema', 'src', 'browser.ts'),
  '@ai-rpg-engine/equipment': join(PACKAGES_DIR, 'equipment', 'src', 'index.ts'),
  '@ai-rpg-engine/character-creation': join(PACKAGES_DIR, 'character-creation', 'src', 'index.ts'),
  '@ai-rpg-engine/character-profile': join(PACKAGES_DIR, 'character-profile', 'src', 'index.ts'),
  '@ai-rpg-engine/campaign-memory': join(PACKAGES_DIR, 'campaign-memory', 'src', 'index.ts'),
  '@ai-rpg-engine/rumor-system': join(PACKAGES_DIR, 'rumor-system', 'src', 'index.ts'),
  '@ai-rpg-engine/presentation': join(PACKAGES_DIR, 'presentation', 'src', 'index.ts'),
  '@ai-rpg-engine/audio-director': join(PACKAGES_DIR, 'audio-director', 'src', 'index.ts'),
  '@ai-rpg-engine/modules': join(PACKAGES_DIR, 'modules', 'src', 'index.ts'),
};

function walkBrowserGraph(entryPath: string, visited = new Set<string>()): Set<string> {
  const full = resolve(entryPath);
  if (visited.has(full)) return visited;
  visited.add(full);

  const src = readFileSync(full, 'utf8');
  const importRe = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g;
  let m: RegExpExecArray | null;
  while ((m = importRe.exec(src)) !== null) {
    const spec = m[1]!;
    if (spec.startsWith('.')) {
      const nextTs = resolve(dirname(full), spec.replace(/\.js$/, '.ts'));
      walkBrowserGraph(nextTs, visited);
    } else if (spec in BROWSER_PURE_PACKAGES) {
      walkBrowserGraph(BROWSER_PURE_PACKAGES[spec]!, visited);
    }
  }
  return visited;
}

describe('browser bundle purity across @ai-rpg-engine runtime packages', () => {
  it('resolves zero node:* built-in imports across core, content-schema (browser), modules, equipment, profile, and memory', () => {
    for (const [pkgName, entry] of Object.entries(BROWSER_PURE_PACKAGES)) {
      const visited = walkBrowserGraph(entry);
      expect(visited.size).toBeGreaterThan(0);
      for (const file of visited) {
        const content = readFileSync(file, 'utf8');
        expect(content, `${file} reachable from ${pkgName}`).not.toMatch(/from\s+['"]node:/);
        expect(content, `${file} reachable from ${pkgName}`).not.toMatch(/require\(['"]node:/);
      }
    }
  });
});
