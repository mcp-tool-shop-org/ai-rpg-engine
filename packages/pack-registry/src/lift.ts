// Browser-pure pack module lifting and registration helpers (zero node:* imports).

import type { Engine, GameManifest, RulesetDefinition } from '@ai-rpg-engine/core';
import { sanitizeDiagnosticText } from '@ai-rpg-engine/content-schema/browser';
import { getPack, registerPack } from './registry.js';
import type {
  PackBuildCatalog,
  PackContent,
  PackEntry,
  PackItemCatalog,
  PackMetadata,
  PackProgressionTree,
  PackStatusDefinition,
} from './types.js';

const MAX_DIAG_LEN = 256;

function safeErrorReason(err: unknown): string {
  return sanitizeDiagnosticText(err instanceof Error ? err.message : String(err), MAX_DIAG_LEN);
}

export function isObj(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

export function describeValue(v: unknown): string {
  if (v === undefined) return 'undefined';
  if (v === null) return 'null';
  if (typeof v === 'string') return v.length === 0 ? '""' : JSON.stringify(v);
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

export function isRuleset(v: unknown): v is RulesetDefinition {
  return (
    isObj(v) &&
    typeof v.id === 'string' &&
    v.id.length > 0 &&
    typeof v.name === 'string' &&
    Array.isArray(v.stats) &&
    Array.isArray(v.resources) &&
    Array.isArray(v.verbs)
  );
}

export function isManifest(v: unknown): v is GameManifest {
  return (
    isObj(v) &&
    typeof v.id === 'string' &&
    v.id.length > 0 &&
    typeof v.title === 'string' &&
    v.title.trim().length > 0 &&
    typeof v.version === 'string' &&
    typeof v.engineVersion === 'string' &&
    typeof v.ruleset === 'string' &&
    Array.isArray(v.modules)
  );
}

export function isPackMeta(v: unknown): v is PackMetadata {
  return (
    isObj(v) &&
    typeof v.id === 'string' &&
    v.id.trim().length > 0 &&
    typeof v.name === 'string' &&
    v.name.trim().length > 0 &&
    Array.isArray(v.genres) &&
    Array.isArray(v.tones) &&
    Array.isArray(v.tags)
  );
}

function describeInvalidPackMeta(v: unknown): string {
  if (v === undefined) return 'missing packMeta export';
  if (!isObj(v)) return `packMeta must be an object (got ${describeValue(v)})`;
  const missing: string[] = [];
  if (typeof v.id !== 'string' || v.id.trim().length === 0) missing.push('non-empty string id');
  if (typeof v.name !== 'string' || v.name.trim().length === 0) missing.push('non-empty string name');
  if (!Array.isArray(v.genres)) missing.push('genres array');
  if (!Array.isArray(v.tones)) missing.push('tones array');
  if (!Array.isArray(v.tags)) missing.push('tags array');
  return `invalid packMeta (requires ${missing.join(', ')})`;
}

export function isProgressionTree(v: unknown): v is PackProgressionTree {
  return isObj(v) && Array.isArray(v.nodes) && typeof v.currency === 'string';
}

function findRuleset(mod: Record<string, unknown>): RulesetDefinition | undefined {
  const named = mod.ruleset ?? mod.myRuleset;
  if (isRuleset(named)) return named;
  for (const [k, v] of Object.entries(mod)) {
    if (/ruleset/i.test(k) && isRuleset(v)) return v;
  }
  for (const v of Object.values(mod)) {
    if (isRuleset(v)) return v;
  }
  return undefined;
}

function findProgressionTrees(mod: Record<string, unknown>): PackProgressionTree[] | undefined {
  if (Array.isArray(mod.progressionTrees)) {
    return mod.progressionTrees.filter(isProgressionTree);
  }
  const trees: PackProgressionTree[] = [];
  for (const [k, v] of Object.entries(mod)) {
    if ((k === 'progressionTree' || /Tree$/.test(k)) && isProgressionTree(v)) {
      trees.push(v);
    }
  }
  return trees.length > 0 ? trees : undefined;
}

function findStatusDefinitions(mod: Record<string, unknown>): PackStatusDefinition[] | undefined {
  if (Array.isArray(mod.statusDefinitions)) {
    return mod.statusDefinitions as PackStatusDefinition[];
  }
  for (const [k, v] of Object.entries(mod)) {
    if (/StatusDefinitions$/.test(k) && Array.isArray(v)) {
      return v as PackStatusDefinition[];
    }
  }
  return undefined;
}

function liftContent(mod: Record<string, unknown>): { content?: PackContent; error?: string } {
  let toContentPackError: string | undefined;
  if (typeof mod.toContentPack === 'function') {
    try {
      const packed = (mod.toContentPack as () => unknown)();
      if (isObj(packed)) return { content: packed as PackContent };
    } catch (err) {
      toContentPackError = safeErrorReason(err);
    }
  }
  if (isObj(mod.pack)) {
    return {
      content: mod.pack as PackContent,
      ...(toContentPackError !== undefined ? { error: toContentPackError } : {}),
    };
  }
  return toContentPackError !== undefined ? { error: toContentPackError } : {};
}

export function stubRuleset(meta: PackMetadata): RulesetDefinition {
  return {
    id: meta.id,
    name: meta.name,
    version: meta.version,
    stats: [],
    resources: [],
    verbs: [],
    formulas: [],
    defaultModules: [],
    progressionModels: [],
  };
}

export function stubManifest(meta: PackMetadata, ruleset: RulesetDefinition): GameManifest {
  return {
    id: meta.id,
    title: meta.name,
    version: meta.version,
    engineVersion: meta.engineVersion,
    ruleset: ruleset.id,
    modules: [],
    contentPacks: [meta.id],
  };
}

function attachCatalogs(entry: PackEntry, mod: Record<string, unknown>): void {
  if (Array.isArray(mod.districts)) {
    entry.districts = mod.districts as PackEntry['districts'];
  }
  if (isObj(mod.buildCatalog)) {
    entry.buildCatalog = mod.buildCatalog as PackBuildCatalog;
  }
  if (isObj(mod.itemCatalog)) {
    entry.itemCatalog = mod.itemCatalog as PackItemCatalog;
  }
  const trees = findProgressionTrees(mod);
  if (trees) entry.progressionTrees = trees;
  const statuses = findStatusDefinitions(mod);
  if (statuses) entry.statusDefinitions = statuses;
}

/**
 * Fill PackEntry catalog fields from a ContentPack when the module export
 * (or JSON path) did not already set them. Named TS exports remain the
 * override — call this AFTER attachCatalogs.
 */
export function attachCatalogsFromContent(entry: PackEntry, content: PackContent): void {
  if (entry.districts === undefined && Array.isArray(content.districts)) {
    entry.districts = content.districts as PackEntry['districts'];
  }
  if (entry.buildCatalog === undefined && isObj(content.buildCatalog)) {
    entry.buildCatalog = content.buildCatalog as PackBuildCatalog;
  }
  if (entry.itemCatalog === undefined && Array.isArray(content.items)) {
    entry.itemCatalog = { items: content.items as NonNullable<PackItemCatalog['items']> };
  }
  if (entry.progressionTrees === undefined && Array.isArray(content.progressionTrees)) {
    const trees = content.progressionTrees.filter(isProgressionTree);
    if (trees.length > 0) entry.progressionTrees = trees;
  }
  if (entry.statusDefinitions === undefined && Array.isArray(content.statuses)) {
    entry.statusDefinitions = content.statuses as PackStatusDefinition[];
  }
}

export type LiftModuleResult = {
  entry: PackEntry | null;
  toContentPackError?: string;
  /** Specific reason why `entry` is null, distinguishing all failure modes (F-a771394d). */
  reason?: string;
};

/** Internal lifter that preserves any error thrown by `toContentPack()` (F-40ae713a). */
export function liftPackModule(mod: unknown): LiftModuleResult {
  if (!isObj(mod)) {
    return { entry: null, reason: `module export is not an object (got ${describeValue(mod)})` };
  }
  if (!isPackMeta(mod.packMeta)) {
    return { entry: null, reason: describeInvalidPackMeta(mod.packMeta) };
  }

  const { content, error: toContentPackError } = liftContent(mod);
  const hasCreateGame = typeof mod.createGame === 'function';
  if (!hasCreateGame && !content) {
    return {
      entry: null,
      reason: 'missing createGame() factory and missing pack / toContentPack() content export',
      ...(toContentPackError !== undefined ? { toContentPackError } : {}),
    };
  }

  const fromContent = content && isRuleset(content.ruleset) ? content.ruleset : undefined;
  const ruleset = findRuleset(mod) ?? fromContent;
  const manifest = isManifest(mod.manifest) ? mod.manifest : undefined;

  if (hasCreateGame && (!ruleset || !manifest)) {
    const missingExports: string[] = [];
    if (!ruleset) missingExports.push('valid RulesetDefinition (ruleset)');
    if (!manifest) missingExports.push('valid GameManifest (manifest)');
    return {
      entry: null,
      reason: `playable module exports packMeta + createGame, but is missing ${missingExports.join(' and ')}`,
      ...(toContentPackError !== undefined ? { toContentPackError } : {}),
    };
  }

  const resolvedRuleset = ruleset ?? stubRuleset(mod.packMeta);
  const entry: PackEntry = {
    meta: mod.packMeta,
    manifest: manifest ?? stubManifest(mod.packMeta, resolvedRuleset),
    ruleset: resolvedRuleset,
  };
  if (hasCreateGame) {
    entry.createGame = mod.createGame as (seed?: number) => Engine;
  } else {
    entry.needsRuntimeHost = true;
  }
  if (content) entry.content = content;
  if (toContentPackError !== undefined) {
    entry.contentLoadError = `toContentPack() threw: ${toContentPackError}`;
  }
  attachCatalogs(entry, mod);
  if (content) attachCatalogsFromContent(entry, content);
  return { entry, ...(toContentPackError !== undefined ? { toContentPackError } : {}) };
}

/**
 * Lift a pack module (the public barrel: packMeta + createGame + catalogs,
 * and/or pack / toContentPack()) into a {@link PackEntry}. Does not register.
 * Returns null when the module advertises neither a playable factory nor a
 * data pack.
 */
export function packEntryFromModule(mod: unknown): PackEntry | null {
  return liftPackModule(mod).entry;
}

/** Idempotently register an already-constructed {@link PackEntry} (F-8906f8ac). */
export function registerEntryIdempotent(entry: PackEntry): PackEntry {
  const existing = getPack(entry.meta.id);
  if (existing) return existing;
  registerPack(entry);
  return entry;
}

/**
 * Register a module that already advertises packMeta + createGame.
 * Idempotent: a second call for the same meta.id returns the existing entry.
 */
export function registerFromModule(mod: unknown, source = 'module'): PackEntry {
  const { entry, toContentPackError, reason } = liftPackModule(mod);
  if (!entry) {
    const detailParts: string[] = [];
    if (reason) detailParts.push(reason);
    if (toContentPackError) detailParts.push(`toContentPack() threw: ${toContentPackError}`);
    const extra = detailParts.length > 0 ? ` (${detailParts.join('; ')})` : '';
    const safeSource = sanitizeDiagnosticText(source, MAX_DIAG_LEN);
    throw new Error(
      `registerFromModule: ${safeSource} does not advertise packMeta + (createGame or pack/toContentPack)${extra} ` +
        `(got ${describeValue(mod)}) — export packMeta and either createGame or a ContentPack ` +
        '(mod.pack / toContentPack()), plus manifest and a RulesetDefinition for a playable entry',
    );
  }
  return registerEntryIdempotent(entry);
}
