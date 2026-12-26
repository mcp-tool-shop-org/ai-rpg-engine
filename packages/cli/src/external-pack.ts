// F1e — `ai-rpg-engine run <path>`: load a scaffolded game from disk.
//
// `run` was hardcoded to the 10 bundled starters, so `create-starter` output
// could be built and tested but never PLAYED. This loader dynamically imports
// a module at <path> that exports the same contract packs.ts wires for the
// bundled starters, validates it with actionable errors, and hands back a
// pack the shared run loop treats identically.
//
// Contract (what the module must export):
//   createGame(seed?) => Engine      — REQUIRED
//   packMeta { id, name } | manifest { id, title } — REQUIRED (id keys saves,
//                                      name titles the screen)
//   buildCatalog                     — optional: enables character creation
//   <anything>Ruleset | ruleset      — optional: powers help + creation
//   progressionTrees                 — optional: enables the XP spend menu

import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Engine, RulesetDefinition } from '@ai-rpg-engine/core';
import type { PackMetadata } from '@ai-rpg-engine/pack-registry';
import type { BuildCatalog } from '@ai-rpg-engine/character-creation';
import { sanitizeDiagnosticText, type ProgressionTreeDefinition } from '@ai-rpg-engine/content-schema';
import { applyGlyphPunctuation, glyphsFor } from '@ai-rpg-engine/terminal-ui';
import { MANIFEST_MAX_BYTES, readBoundedRegularFileSync } from './bounded-read.js';

/**
 * Pack identity the run loop actually reads. Bundled packs carry a full
 * PackMetadata; an external pack that exports only `manifest` still yields a
 * valid id + name, without pretending marketing fields exist.
 */
export type LoadedPackMeta = Pick<PackMetadata, 'id' | 'name'> & Partial<PackMetadata>;

/** A playable pack — bundled PackInfo satisfies this; external packs may omit the optionals. */
export type LoadedPack = {
  meta: LoadedPackMeta;
  createGame: (seed?: number) => Engine;
  buildCatalog?: BuildCatalog;
  ruleset?: RulesetDefinition;
  progressionTrees?: ProgressionTreeDefinition[];
};

/** Structured load failure — message states what was wrong AND what the contract expects. */
export class PackLoadError extends Error {
  readonly code: string;
  readonly hint: string;
  constructor(opts: { code: string; message: string; hint: string }) {
    super(sanitizeDiagnosticText(applyGlyphPunctuation(opts.message), 1024));
    this.name = 'PackLoadError';
    this.code = sanitizeDiagnosticText(opts.code, 64);
    this.hint = sanitizeDiagnosticText(applyGlyphPunctuation(opts.hint), 1024);
  }
}

const CONTRACT_HINT =
  'A runnable pack module must export createGame(seed?) returning an Engine, and packMeta ' +
  '({ id, name }) or manifest ({ id, title }). Optional: buildCatalog, a *Ruleset export, progressionTrees. ' +
  'Scaffolds from `create-starter` gain this shape once built (npm install && npx tsc) — point run at the package dir or its built entry file.';

const TS_SOURCE_EXT_RE = /\.(ts|tsx|mts|cts)$/i;
const JS_ENTRY_EXT_RE = /\.(js|mjs|cjs)$/i;

function assertAllowedJsEntryFile(candidatePath: string, realPath: string): void {
  if (!fs.statSync(realPath).isFile()) {
    throw new PackLoadError({
      code: 'PACK_ENTRY_INVALID',
      message: `${candidatePath} is not a regular file.`,
      hint: 'Point run at a built .js/.mjs/.cjs entry file or a package directory whose main points to one. ' + CONTRACT_HINT,
    });
  }
  if (TS_SOURCE_EXT_RE.test(realPath)) {
    throw new PackLoadError({
      code: 'PACK_NOT_BUILT',
      message: `${candidatePath} is a TypeScript source file ${glyphsFor().emDash} the runner imports built JavaScript.`,
      hint: 'Build the pack first (npx tsc inside it), then run its built entry (e.g. dist/index.js) or the package directory.',
    });
  }
  if (!JS_ENTRY_EXT_RE.test(realPath)) {
    throw new PackLoadError({
      code: 'PACK_ENTRY_INVALID',
      message: `${candidatePath} does not have a supported JavaScript extension (.js, .mjs, or .cjs).`,
      hint: 'Point run at a built .js, .mjs, or .cjs module. ' + CONTRACT_HINT,
    });
  }
}

function resolveContainedDirEntry(realRoot: string, candidatePath: string): string | null {
  if (!fs.existsSync(candidatePath)) return null;
  const realEntry = fs.realpathSync(candidatePath);
  const rel = path.relative(realRoot, realEntry);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new PackLoadError({
      code: 'PACK_ENTRY_ESCAPES_ROOT',
      message: `Pack entry "${candidatePath}" resolves outside pack directory "${realRoot}".`,
      hint: 'package.json "main" and entry files must stay inside the pack directory.',
    });
  }
  assertAllowedJsEntryFile(candidatePath, realEntry);
  return realEntry;
}

/**
 * Resolve <path> to the JS module file to import. Pure fs — exported for
 * tests. Accepts:
 *  - a .js/.mjs/.cjs file directly
 *  - a directory: package.json "main" → dist/index.js → index.js → index.mjs
 * Rejects .ts sources (needs a build), non-JS files, directory escapes, and missing paths, with hints.
 */
export function resolveExternalEntry(rawPath: string): string {
  const abs = path.resolve(rawPath);

  if (!fs.existsSync(abs)) {
    throw new PackLoadError({
      code: 'PACK_PATH_NOT_FOUND',
      message: `No file or directory at ${abs}.`,
      hint: 'Check the path. ' + CONTRACT_HINT,
    });
  }

  const realAbs = fs.realpathSync(abs);
  const stat = fs.statSync(realAbs);
  if (stat.isFile()) {
    if (TS_SOURCE_EXT_RE.test(realAbs)) {
      throw new PackLoadError({
        code: 'PACK_NOT_BUILT',
        message: `${abs} is a TypeScript source file ${glyphsFor().emDash} the runner imports built JavaScript.`,
        hint: 'Build the pack first (npx tsc inside it), then run its built entry (e.g. dist/index.js) or the package directory.',
      });
    }
    return realAbs;
  }

  // Directory: package.json main → dist/index.js → index.js → index.mjs
  const tried: string[] = [];
  const pkgJsonPath = path.join(realAbs, 'package.json');
  if (fs.existsSync(pkgJsonPath)) {
    let pkgMain: string | undefined;
    try {
      const pkg = JSON.parse(readBoundedRegularFileSync(pkgJsonPath, MANIFEST_MAX_BYTES)) as { main?: unknown };
      if (typeof pkg.main === 'string' && pkg.main.trim().length > 0) {
        pkgMain = pkg.main;
      }
    } catch (err) {
      if (err instanceof SyntaxError) {
        tried.push(`${pkgJsonPath} (unreadable JSON)`);
      } else {
        const reason = sanitizeDiagnosticText(err instanceof Error ? err.message : String(err), 200);
        tried.push(`${pkgJsonPath} (${reason})`);
      }
    }
    if (pkgMain !== undefined) {
      const mainPath = path.resolve(realAbs, pkgMain);
      const resolved = resolveContainedDirEntry(realAbs, mainPath);
      if (resolved !== null) return resolved;
      const g = glyphsFor();
      tried.push(`package.json main ${g.arrow} ${mainPath} (missing ${g.emDash} is the pack built?)`);
    }
  }
  for (const candidate of ['dist/index.js', 'index.js', 'index.mjs']) {
    const candidatePath = path.join(realAbs, candidate);
    const resolved = resolveContainedDirEntry(realAbs, candidatePath);
    if (resolved !== null) return resolved;
    tried.push(candidatePath);
  }

  throw new PackLoadError({
    code: 'PACK_ENTRY_NOT_FOUND',
    message: `Cannot find a JS entry for ${abs}. Tried: ${tried.join(', ')}.`,
    hint: 'Build the pack (npm install && npx tsc) so dist/index.js exists, or pass the built file directly. ' + CONTRACT_HINT,
  });
}

/**
 * Validate an imported module against the PackInfo contract and assemble a
 * LoadedPack. Pure over the module namespace — exported for tests.
 */
export function validatePackModule(mod: Record<string, unknown>, source: string): LoadedPack {
  const problems: string[] = [];

  const createGame = mod.createGame;
  if (typeof createGame !== 'function') {
    problems.push('missing export createGame (a function returning an Engine)');
  }

  // Identity: packMeta { id, name } preferred; manifest { id, title } accepted.
  const isNonEmptyString = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
  let meta: LoadedPackMeta | undefined;
  const packMeta = mod.packMeta as { id?: unknown; name?: unknown } | undefined;
  const manifest = mod.manifest as { id?: unknown; title?: unknown } | undefined;
  if (packMeta && isNonEmptyString(packMeta.id) && isNonEmptyString(packMeta.name)) {
    meta = mod.packMeta as LoadedPackMeta;
  } else if (manifest && isNonEmptyString(manifest.id) && isNonEmptyString(manifest.title)) {
    meta = { id: manifest.id, name: manifest.title, tagline: '' };
  } else {
    problems.push('missing export packMeta ({ id, name }) or manifest ({ id, title }) with non-empty strings');
  }

  if (problems.length > 0) {
    throw new PackLoadError({
      code: 'PACK_CONTRACT_INVALID',
      message: `${source} does not export the pack contract: ${problems.join('; ')}.`,
      hint: CONTRACT_HINT,
    });
  }

  // Ruleset: exact `ruleset` export wins; else the single export named *Ruleset
  // (deterministic pick: sorted key order) that looks like a RulesetDefinition.
  let ruleset: RulesetDefinition | undefined;
  const exact = mod.ruleset as RulesetDefinition | undefined;
  const looksLikeRuleset = (v: unknown): v is RulesetDefinition =>
    typeof v === 'object' && v !== null && Array.isArray((v as { verbs?: unknown }).verbs);
  if (looksLikeRuleset(exact)) {
    ruleset = exact;
  } else {
    const rulesetKey = Object.keys(mod)
      .filter((k) => /Ruleset$/.test(k) && looksLikeRuleset(mod[k]))
      .sort()[0];
    if (rulesetKey) ruleset = mod[rulesetKey] as RulesetDefinition;
  }

  const buildCatalog =
    typeof mod.buildCatalog === 'object' && mod.buildCatalog !== null && !Array.isArray(mod.buildCatalog)
      ? (mod.buildCatalog as BuildCatalog)
      : undefined;

  const progressionTrees = Array.isArray(mod.progressionTrees)
    ? (mod.progressionTrees as ProgressionTreeDefinition[])
    : undefined;

  return {
    meta: meta as LoadedPackMeta,
    createGame: createGame as (seed?: number) => Engine,
    buildCatalog,
    ruleset,
    progressionTrees,
  };
}

/** Resolve, import, and validate a pack module at <rawPath>. */
export async function loadExternalPack(rawPath: string): Promise<LoadedPack> {
  const entry = resolveExternalEntry(rawPath);

  let mod: Record<string, unknown>;
  try {
    mod = (await import(pathToFileURL(entry).href)) as Record<string, unknown>;
  } catch (err) {
    throw new PackLoadError({
      code: 'PACK_IMPORT_FAILED',
      message: `Failed to import ${entry}: ${err instanceof Error ? err.message : String(err)}`,
      hint: 'The module must be valid ESM JavaScript whose own imports resolve (run npm install in the pack). ' + CONTRACT_HINT,
    });
  }

  return validatePackModule(mod, entry);
}
