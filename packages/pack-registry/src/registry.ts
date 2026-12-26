// Pack registry — in-memory catalog of starter packs

import { sanitizeDiagnosticText } from '@ai-rpg-engine/content-schema/browser';
import { PACK_GENRE_LABELS, type PackEntry, type PackFilter, type PackSummary } from './types.js';

const entries: Map<string, PackEntry> = new Map();

function describeValue(v: unknown): string {
  if (v === undefined) return 'undefined';
  if (v === null) return 'null';
  if (typeof v === 'string') return v.length === 0 ? '""' : JSON.stringify(v);
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

export function registerPack(entry: PackEntry): void {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error(
      `registerPack: entry must be a PackEntry object (got ${describeValue(entry)}) — pass { meta, manifest, ruleset, createGame } with meta.id a unique non-empty string`,
    );
  }
  const meta = (entry as PackEntry).meta as PackEntry['meta'] | undefined;
  if (meta === null || typeof meta !== 'object' || Array.isArray(meta)) {
    throw new Error(
      'registerPack: entry.meta is required — set meta.id to a unique non-empty string and meta.genres/tones/tags to arrays',
    );
  }
  const id = (meta as { id?: unknown }).id;
  if (typeof id !== 'string' || id.trim().length === 0) {
    throw new Error(
      `registerPack: entry.meta.id must be a non-empty string (got ${describeValue(id)}) — set meta.id to a unique pack id`,
    );
  }
  const safeId = sanitizeDiagnosticText(id);
  const name = (meta as { name?: unknown }).name;
  if (typeof name !== 'string' || name.trim().length === 0) {
    throw new Error(
      `registerPack: pack "${safeId}" meta.name must be a non-empty string (got ${describeValue(name)}) — set meta.name to a human-readable pack name`,
    );
  }
  const ruleset = (entry as { ruleset?: unknown }).ruleset;
  if (ruleset === null || typeof ruleset !== 'object' || Array.isArray(ruleset)) {
    throw new Error(
      `registerPack: pack "${safeId}" entry.ruleset must be an object (got ${describeValue(ruleset)}) — pass a RulesetDefinition object`,
    );
  }
  for (const field of ['genres', 'tones', 'tags'] as const) {
    const v = (meta as Record<string, unknown>)[field];
    if (!Array.isArray(v)) {
      const example = field === 'genres' ? "['fantasy']" : field === 'tones' ? "['dark']" : "['tag']";
      throw new Error(
        `registerPack: pack "${safeId}" meta.${field} must be an array (got ${describeValue(v)}) — set meta.${field} to an array of strings, e.g. ${example}`,
      );
    }
    for (let i = 0; i < v.length; i++) {
      if (typeof v[i] !== 'string') {
        throw new Error(
          `registerPack: pack "${safeId}" meta.${field}[${i}] must be a string (got ${describeValue(v[i])})`,
        );
      }
    }
  }
  const manifest = (entry as { manifest?: unknown }).manifest;
  if (manifest !== undefined && manifest !== null && typeof manifest === 'object' && !Array.isArray(manifest)) {
    const manifestId = (manifest as { id?: unknown }).id;
    if (typeof manifestId !== 'string' || manifestId !== id) {
      const safeManifestId = typeof manifestId === 'string' ? JSON.stringify(sanitizeDiagnosticText(manifestId)) : describeValue(manifestId);
      throw new Error(
        `registerPack: pack "${safeId}" manifest.id (${safeManifestId}) must match meta.id (${JSON.stringify(safeId)})`,
      );
    }
  }
  if (entries.has(id)) {
    throw new Error(
      `Pack "${safeId}" is already registered — call unregisterPack("${safeId}") or clearRegistry() first, or assign a unique meta.id`,
    );
  }
  entries.set(id, entry);
}

export function getPack(id: string): PackEntry | undefined {
  return entries.get(id);
}

export function getAllPacks(): PackEntry[] {
  return [...entries.values()];
}

export function filterPacks(filter: PackFilter): PackEntry[] {
  if (!filter || typeof filter !== 'object') return getAllPacks();
  return getAllPacks().filter((entry) => {
    const meta = entry?.meta;
    if (!meta || typeof meta !== 'object') return false;
    if (filter.genre) {
      if (!Array.isArray(meta.genres) || !meta.genres.includes(filter.genre)) return false;
    }
    if (filter.difficulty && meta.difficulty !== filter.difficulty) return false;
    if (filter.tone) {
      if (!Array.isArray(meta.tones) || !meta.tones.includes(filter.tone)) return false;
    }
    if (filter.tag) {
      if (!Array.isArray(meta.tags) || !meta.tags.includes(filter.tag)) return false;
    }
    return true;
  });
}

export function getPackIds(): string[] {
  return [...entries.keys()];
}

export function getPackSummaries(): PackSummary[] {
  return getAllPacks().map((e) => ({
    id: e.meta.id,
    name: e.meta.name,
    tagline: e.meta.tagline,
    description: e.meta.description,
    version: e.meta.version,
    genres: [...e.meta.genres],
    genreLabels: e.meta.genres.map((g) => (Object.hasOwn(PACK_GENRE_LABELS, g) ? PACK_GENRE_LABELS[g] : g)),
    difficulty: e.meta.difficulty,
    tones: [...e.meta.tones],
    ...(e.needsRuntimeHost === true || typeof e.createGame !== 'function'
      ? { needsRuntimeHost: true as const }
      : {}),
  }));
}

export function unregisterPack(id: string): boolean {
  return entries.delete(id);
}

export function clearRegistry(): void {
  entries.clear();
}
