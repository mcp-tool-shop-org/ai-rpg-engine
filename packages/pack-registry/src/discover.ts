// Discover / load installed packs into the in-memory registry (Node.js runtime).

import { readFileSync, realpathSync } from 'node:fs';
import { basename, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ContentPack, GateContext } from '@ai-rpg-engine/content-schema';
import { runLoadGate } from '@ai-rpg-engine/content-schema';
import {
  VALID_DIFFICULTIES,
  VALID_GENRES,
  VALID_TONES,
  type DiscoverInstalledPacksOptions,
  type PackContent,
  type PackDifficulty,
  type PackEntry,
  type PackGenre,
  type PackMetadata,
  type PackTone,
} from './types.js';
import {
  attachCatalogsFromContent,
  describeValue,
  isManifest,
  isObj,
  isRuleset,
  liftPackModule,
  packEntryFromModule,
  registerEntryIdempotent,
  registerFromModule,
  stubManifest,
  stubRuleset,
} from './lift.js';

export { packEntryFromModule, registerFromModule };

function readPackageVersion(): string {
  const pkgUrl = new URL('../package.json', import.meta.url);
  const parsed = JSON.parse(readFileSync(pkgUrl, 'utf8')) as { version?: unknown };
  if (typeof parsed.version !== 'string' || parsed.version.length === 0) {
    throw new Error('discoverInstalledPacks: could not determine default engine version from package.json');
  }
  return parsed.version;
}

/** Default engine version used by the load gate when `options.gate` is omitted. */
const DEFAULT_ENGINE_VERSION = readPackageVersion();

/** Default package allowlist for `from.nodeResolution` (F-8c87b57f). */
const DEFAULT_ALLOWED_PACKAGES: readonly string[] = ['@ai-rpg-engine/'];

/** Strict npm package specifier grammar (no URL schemes, no path traversal, no query/fragment). */
const SAFE_PACKAGE_SPEC_RE = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(\/[a-z0-9._-]+)*$/;

/** Explicit URL scheme prefix (RFC 3986), excluding single-letter Windows drive prefixes like `C:\`. */
const URL_SCHEME_RE = /^([a-zA-Z][a-zA-Z0-9+.-]{1,}):/;

/** Windows UNC / network-share prefix (`\\host\share` or `//host/share`). */
const UNC_PATH_RE = /^(\\\\|\/\/)/;

type TaggedSpec = {
  kind: 'moduleUrl' | 'nodeResolution';
  spec: string;
};

function hasTraversalSegment(raw: string): boolean {
  const cleaned = raw.replace(/[?#].*$/, '');
  const parts = cleaned.split(/[\\/]+/);
  return parts.includes('..');
}

function matchesPackageAllowlist(
  spec: string,
  allowlist: readonly (string | RegExp)[],
): boolean {
  for (const rule of allowlist) {
    if (typeof rule === 'string') {
      if (rule.endsWith('/')) {
        if (spec.startsWith(rule)) return true;
      } else if (spec === rule || spec.startsWith(`${rule}/`)) {
        return true;
      }
    } else if (rule instanceof RegExp) {
      if (rule.global || rule.sticky) rule.lastIndex = 0;
      if (rule.test(spec)) return true;
    }
  }
  return false;
}

function canonicalizeIfExists(p: string): string {
  const abs = resolve(p);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

function isInsideRoot(rootPath: string, candidatePath: string): boolean {
  const rel = relative(rootPath, candidatePath);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function assertAllowedRoot(spec: string, filePath: string, allowedRoots: readonly string[] | undefined): void {
  if (!allowedRoots) return;
  if (allowedRoots.length === 0) {
    throw new Error(
      `discoverInstalledPacks: specifier "${spec}" refused because allowedRoots is empty`,
    );
  }
  const resolvedCandidate = canonicalizeIfExists(filePath);
  const ok = allowedRoots.some((root) => isInsideRoot(canonicalizeIfExists(root), resolvedCandidate));
  if (!ok) {
    throw new Error(
      `discoverInstalledPacks: specifier "${spec}" resolves outside allowedRoots`,
    );
  }
}

function validateNodeResolutionSpec(
  spec: string,
  allowedPackages: readonly (string | RegExp)[] | undefined,
): void {
  const schemeMatch = URL_SCHEME_RE.exec(spec);
  if (schemeMatch) {
    throw new Error(
      `discoverInstalledPacks: nodeResolution specifier "${spec}" uses disallowed scheme "${schemeMatch[1]}:" — ` +
        'pass bare package names only (e.g. "@ai-rpg-engine/starter-fantasy")',
    );
  }
  if (spec.startsWith('.') || spec.startsWith('/') || spec.includes('\\') || hasTraversalSegment(spec)) {
    throw new Error(
      `discoverInstalledPacks: nodeResolution specifier "${spec}" must be a bare package name, not a filesystem or relative path`,
    );
  }
  if (!SAFE_PACKAGE_SPEC_RE.test(spec)) {
    throw new Error(
      `discoverInstalledPacks: nodeResolution specifier "${spec}" is not a valid package specifier`,
    );
  }
  const allowlist = allowedPackages ?? DEFAULT_ALLOWED_PACKAGES;
  if (!matchesPackageAllowlist(spec, allowlist)) {
    throw new Error(
      `discoverInstalledPacks: nodeResolution specifier "${spec}" is not permitted by allowedPackages — ` +
        'add it explicitly via DiscoverInstalledPacksOptions.allowedPackages if this package is trusted',
    );
  }
}

function validateModuleUrlSpec(
  spec: string,
  allowedRoots: readonly string[] | undefined,
): { filePath: string } {
  const schemeMatch = URL_SCHEME_RE.exec(spec);
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase();
    if (scheme !== 'file') {
      throw new Error(
        `discoverInstalledPacks: moduleUrls specifier "${spec}" uses disallowed URL scheme "${scheme}:" — ` +
          'only file: URLs and absolute local paths are permitted',
      );
    }
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(spec);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(`discoverInstalledPacks: malformed file URL "${spec}": ${reason}`);
    }
    if (parsedUrl.hostname !== '' && parsedUrl.hostname.toLowerCase() !== 'localhost') {
      throw new Error(
        `discoverInstalledPacks: moduleUrls specifier "${spec}" uses disallowed remote file: host "${parsedUrl.hostname}" — ` +
          'only local paths and localhost file: URLs are permitted',
      );
    }
    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(parsedUrl.pathname);
    } catch {
      throw new Error(`discoverInstalledPacks: malformed percent-encoding in file URL "${spec}"`);
    }
    if (UNC_PATH_RE.test(decodedPath)) {
      throw new Error(
        `discoverInstalledPacks: moduleUrls specifier "${spec}" uses disallowed UNC / network-share path — ` +
          'only local paths are permitted',
      );
    }
    if (hasTraversalSegment(spec) || hasTraversalSegment(decodedPath)) {
      throw new Error(
        `discoverInstalledPacks: moduleUrls specifier "${spec}" contains disallowed path traversal ("..")`,
      );
    }
    const filePath = jsonFilePath(spec);
    if (UNC_PATH_RE.test(filePath)) {
      throw new Error(
        `discoverInstalledPacks: moduleUrls specifier "${spec}" resolves to disallowed UNC / network-share path — ` +
          'only local paths are permitted',
      );
    }
    assertAllowedRoot(spec, filePath, allowedRoots);
    return { filePath };
  }

  if (UNC_PATH_RE.test(spec)) {
    throw new Error(
      `discoverInstalledPacks: moduleUrls specifier "${spec}" uses disallowed UNC / network-share path — ` +
        'only local paths are permitted',
    );
  }
  if (hasTraversalSegment(spec) || !isAbsolute(spec)) {
    throw new Error(
      `discoverInstalledPacks: moduleUrls specifier "${spec}" must be an absolute path or file: URL without ".." traversal`,
    );
  }
  assertAllowedRoot(spec, spec, allowedRoots);
  return { filePath: spec };
}

function collectSpecs(options: DiscoverInstalledPacksOptions): TaggedSpec[] {
  const from = options.from;
  if (!from || typeof from !== 'object' || Array.isArray(from)) {
    throw new Error(
      'discoverInstalledPacks: pass { from: { moduleUrls?: string[], nodeResolution?: string[] } } ' +
        'with at least one specifier — hosts must name the packages that advertise packMeta+createGame',
    );
  }
  const tagged: TaggedSpec[] = [
    ...(from.moduleUrls ?? []).map((spec) => ({ kind: 'moduleUrl' as const, spec })),
    ...(from.nodeResolution ?? []).map((spec) => ({ kind: 'nodeResolution' as const, spec })),
  ];
  if (tagged.length === 0) {
    throw new Error(
      'discoverInstalledPacks: from.moduleUrls and from.nodeResolution are both empty — ' +
        "pass package names (e.g. { from: { nodeResolution: ['@ai-rpg-engine/starter-fantasy'] } }) " +
        'or file URLs / .json ContentPack paths in from.moduleUrls',
    );
  }
  for (let i = 0; i < tagged.length; i++) {
    const spec = tagged[i].spec;
    if (typeof spec !== 'string' || spec.length === 0) {
      throw new Error(
        `discoverInstalledPacks: specifier at index ${i} must be a non-empty string (got ${describeValue(spec)})`,
      );
    }
  }
  return tagged;
}

function isJsonSpecifier(spec: string): boolean {
  const withoutScheme = /^file:/i.test(spec) ? spec.slice('file:'.length) : spec;
  const cleaned = withoutScheme.replace(/[?#].*$/, '');
  return cleaned.toLowerCase().endsWith('.json');
}

function jsonFilePath(spec: string): string {
  if (/^file:/i.test(spec)) {
    try {
      return fileURLToPath(spec);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(`discoverInstalledPacks: malformed file URL "${spec}": ${reason}`);
    }
  }
  return spec;
}

function metaFromJsonSpec(pack: PackContent, spec: string): PackMetadata {
  const stem = basename(jsonFilePath(spec)).replace(/\.json$/i, '') || 'json-pack';
  return {
    id: stem,
    name: stem,
    tagline: 'JSON content pack',
    genres: [],
    difficulty: 'beginner',
    tones: [],
    tags: ['json'],
    engineVersion: '*',
    version: typeof pack.schemaVersion === 'string' ? pack.schemaVersion : '0.0.0',
    description: `Loaded from ${spec}. Catalog-only until a runtime host supplies createGame.`,
    narratorTone: '',
  };
}

/**
 * Prefer authored ContentPack.meta / ContentPack.manifest over the filename
 * stub. Validates each field explicitly rather than spreading untrusted JSON
 * (F-61499f53).
 */
function metaFromJsonPack(pack: PackContent, spec: string): PackMetadata {
  const stub = metaFromJsonSpec(pack, spec);
  const authored = pack.meta;
  if (
    isObj(authored) &&
    typeof authored.id === 'string' &&
    authored.id.length > 0 &&
    typeof authored.name === 'string'
  ) {
    const difficulty: PackDifficulty =
      typeof authored.difficulty === 'string' &&
      (VALID_DIFFICULTIES as readonly string[]).includes(authored.difficulty)
        ? (authored.difficulty as PackDifficulty)
        : stub.difficulty;

    const genres: PackGenre[] = Array.isArray(authored.genres)
      ? authored.genres.filter(
          (g): g is PackGenre =>
            typeof g === 'string' && (VALID_GENRES as readonly string[]).includes(g),
        )
      : stub.genres;

    const tones: PackTone[] = Array.isArray(authored.tones)
      ? authored.tones.filter(
          (t): t is PackTone =>
            typeof t === 'string' && (VALID_TONES as readonly string[]).includes(t),
        )
      : stub.tones;

    const tags: string[] = Array.isArray(authored.tags)
      ? authored.tags.filter((t): t is string => typeof t === 'string')
      : stub.tags;

    return {
      id: authored.id,
      name: authored.name,
      tagline: typeof authored.tagline === 'string' ? authored.tagline : stub.tagline,
      genres,
      difficulty,
      tones,
      tags,
      engineVersion:
        typeof authored.engineVersion === 'string' ? authored.engineVersion : stub.engineVersion,
      version: typeof authored.version === 'string' ? authored.version : stub.version,
      description: typeof authored.description === 'string' ? authored.description : stub.description,
      narratorTone:
        typeof authored.narratorTone === 'string' ? authored.narratorTone : stub.narratorTone,
    };
  }
  if (isManifest(pack.manifest)) {
    const m = pack.manifest;
    return {
      ...stub,
      id: m.id,
      name: m.title,
      version: m.version,
      engineVersion: m.engineVersion,
    };
  }
  return stub;
}

function enforceDiscoveryGate(
  spec: string,
  content: PackContent | undefined,
  manifest: GateContext['manifest'] | undefined,
  options: DiscoverInstalledPacksOptions,
): void {
  if (options.skipGate === true) return;
  const gateCtx: GateContext = {
    engineVersion: options.gate?.engineVersion ?? DEFAULT_ENGINE_VERSION,
    ...(options.gate?.registeredModuleIds !== undefined
      ? { registeredModuleIds: options.gate.registeredModuleIds }
      : {}),
    ...(options.gate?.manifest !== undefined
      ? { manifest: options.gate.manifest }
      : manifest !== undefined
        ? { manifest }
        : {}),
  };
  const gateResult = runLoadGate((content ?? {}) as ContentPack, gateCtx);
  if (!gateResult.ok) {
    throw new Error(
      `discoverInstalledPacks: "${spec}" failed load gate:\n${gateResult.report}`,
    );
  }
}

async function packEntryFromJsonFile(
  spec: string,
  filePath: string,
  options: DiscoverInstalledPacksOptions,
): Promise<PackEntry> {
  const { loadContentFromFile } = await import('@ai-rpg-engine/content-schema');
  const loaded = loadContentFromFile(filePath);
  if (!loaded.ok) {
    throw new Error(
      `discoverInstalledPacks: JSON "${spec}" failed loadContentFromFile: ${loaded.summary}`,
    );
  }
  const content = loaded.pack as PackContent;
  const authoredManifest = isManifest(content.manifest) ? content.manifest : undefined;
  enforceDiscoveryGate(spec, content, authoredManifest, options);

  const meta = metaFromJsonPack(content, spec);
  const ruleset = isRuleset(content.ruleset) ? content.ruleset : stubRuleset(meta);
  const entry: PackEntry = {
    meta,
    manifest: authoredManifest ?? stubManifest(meta, ruleset),
    ruleset,
    content,
  };
  if (typeof options.createGame === 'function') {
    const host = options.createGame;
    entry.createGame = (seed?: number) => host(content, seed);
  } else {
    entry.needsRuntimeHost = true;
  }
  attachCatalogsFromContent(entry, content);
  return entry;
}

/**
 * Import packages that advertise packMeta + createGame (and/or pack /
 * toContentPack), gate each against {@link runLoadGate}, register each, and
 * return the resulting {@link PackEntry}[]. JSON specifiers in
 * `from.moduleUrls` go through `loadContentFromFile`.
 *
 * Already-registered ids are returned as-is (idempotent).
 */
export async function discoverInstalledPacks(
  options: DiscoverInstalledPacksOptions,
): Promise<PackEntry[]> {
  const specs = collectSpecs(options);
  const found: PackEntry[] = [];
  for (const { kind, spec } of specs) {
    if (kind === 'nodeResolution') {
      validateNodeResolutionSpec(spec, options.allowedPackages);
    } else {
      const { filePath } = validateModuleUrlSpec(spec, options.allowedRoots);
      if (isJsonSpecifier(spec)) {
        const jsonEntry = await packEntryFromJsonFile(spec, filePath, options);
        found.push(registerEntryIdempotent(jsonEntry));
        continue;
      }
    }

    let mod: unknown;
    try {
      mod = await import(spec);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(
        `discoverInstalledPacks: failed to import "${spec}": ${reason} — ` +
          'check the package is installed and exports packMeta + createGame (or pack / toContentPack)',
      );
    }
    const { entry, toContentPackError } = liftPackModule(mod);
    if (!entry) {
      const extra = toContentPackError ? ` (toContentPack() threw: ${toContentPackError})` : '';
      throw new Error(
        `discoverInstalledPacks: "${spec}" does not advertise packMeta + createGame ` +
          `(or pack / toContentPack)${extra} — export packMeta and either a playable factory or a ContentPack`,
      );
    }
    enforceDiscoveryGate(spec, entry.content, entry.manifest, options);
    found.push(registerEntryIdempotent(entry));
  }
  return found;
}
