// Discover / load installed packs into the in-memory registry (Node.js runtime).

import { readFileSync, realpathSync } from 'node:fs';
import { basename, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { ContentPack, GateContext } from '@ai-rpg-engine/content-schema';
import { runLoadGate, sanitizeDiagnosticText } from '@ai-rpg-engine/content-schema';
import { getPack, unregisterPack } from './registry.js';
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

const MAX_SPEC_DIAG_LEN = 256;

function safeSpec(spec: unknown): string {
  return sanitizeDiagnosticText(spec, MAX_SPEC_DIAG_LEN);
}

function safeReason(err: unknown): string {
  return sanitizeDiagnosticText(err instanceof Error ? err.message : String(err), MAX_SPEC_DIAG_LEN);
}

let cachedDefaultEngineVersion: string | undefined;

function readPackageVersion(): string {
  const pkgUrl = new URL('../package.json', import.meta.url);
  let parsed: { version?: unknown };
  try {
    parsed = JSON.parse(readFileSync(pkgUrl, 'utf8')) as { version?: unknown };
  } catch (err) {
    throw new Error(
      `discoverInstalledPacks: could not determine default engine version from package.json (${safeReason(err)}) — ` +
        'pass options.gate.engineVersion explicitly (e.g. { gate: { engineVersion: "4.1.1" } }) in bundled or edge runtimes',
    );
  }
  if (typeof parsed.version !== 'string' || parsed.version.length === 0) {
    throw new Error(
      'discoverInstalledPacks: could not determine default engine version from package.json — ' +
        'pass options.gate.engineVersion explicitly (e.g. { gate: { engineVersion: "4.1.1" } })',
    );
  }
  return parsed.version;
}

/** Lazy-loaded default engine version used by the load gate when `options.gate.engineVersion` is omitted (F-80b2f811). */
function getDefaultEngineVersion(): string {
  if (cachedDefaultEngineVersion !== undefined) return cachedDefaultEngineVersion;
  cachedDefaultEngineVersion = readPackageVersion();
  return cachedDefaultEngineVersion;
}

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
      `discoverInstalledPacks: specifier "${safeSpec(spec)}" refused because allowedRoots is empty`,
    );
  }
  const resolvedCandidate = canonicalizeIfExists(filePath);
  const ok = allowedRoots.some((root) => isInsideRoot(canonicalizeIfExists(root), resolvedCandidate));
  if (!ok) {
    throw new Error(
      `discoverInstalledPacks: specifier "${safeSpec(spec)}" resolves outside allowedRoots`,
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
      `discoverInstalledPacks: nodeResolution specifier "${safeSpec(spec)}" uses disallowed scheme "${sanitizeDiagnosticText(schemeMatch[1])}:" — ` +
        'pass bare package names only (e.g. "@ai-rpg-engine/starter-fantasy")',
    );
  }
  if (spec.startsWith('.') || spec.startsWith('/') || spec.includes('\\') || hasTraversalSegment(spec)) {
    throw new Error(
      `discoverInstalledPacks: nodeResolution specifier "${safeSpec(spec)}" must be a bare package name, not a filesystem or relative path`,
    );
  }
  if (!SAFE_PACKAGE_SPEC_RE.test(spec)) {
    throw new Error(
      `discoverInstalledPacks: nodeResolution specifier "${safeSpec(spec)}" is not a valid package specifier`,
    );
  }
  const allowlist = allowedPackages ?? DEFAULT_ALLOWED_PACKAGES;
  if (!matchesPackageAllowlist(spec, allowlist)) {
    throw new Error(
      `discoverInstalledPacks: nodeResolution specifier "${safeSpec(spec)}" is not permitted by allowedPackages — ` +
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
        `discoverInstalledPacks: moduleUrls specifier "${safeSpec(spec)}" uses disallowed URL scheme "${sanitizeDiagnosticText(scheme)}:" — ` +
          'only file: URLs and absolute local paths are permitted',
      );
    }
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(spec);
    } catch (err) {
      throw new Error(`discoverInstalledPacks: malformed file URL "${safeSpec(spec)}": ${safeReason(err)}`);
    }
    if (parsedUrl.hostname !== '' && parsedUrl.hostname.toLowerCase() !== 'localhost') {
      throw new Error(
        `discoverInstalledPacks: moduleUrls specifier "${safeSpec(spec)}" uses disallowed remote file: host "${sanitizeDiagnosticText(parsedUrl.hostname)}" — ` +
          'only local paths and localhost file: URLs are permitted',
      );
    }
    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(parsedUrl.pathname);
    } catch {
      throw new Error(`discoverInstalledPacks: malformed percent-encoding in file URL "${safeSpec(spec)}"`);
    }
    if (UNC_PATH_RE.test(decodedPath)) {
      throw new Error(
        `discoverInstalledPacks: moduleUrls specifier "${safeSpec(spec)}" uses disallowed UNC / network-share path — ` +
          'only local paths are permitted',
      );
    }
    if (hasTraversalSegment(spec) || hasTraversalSegment(decodedPath)) {
      throw new Error(
        `discoverInstalledPacks: moduleUrls specifier "${safeSpec(spec)}" contains disallowed path traversal ("..")`,
      );
    }
    const filePath = jsonFilePath(spec);
    if (UNC_PATH_RE.test(filePath)) {
      throw new Error(
        `discoverInstalledPacks: moduleUrls specifier "${safeSpec(spec)}" resolves to disallowed UNC / network-share path — ` +
          'only local paths are permitted',
      );
    }
    assertAllowedRoot(spec, filePath, allowedRoots);
    return { filePath };
  }

  if (UNC_PATH_RE.test(spec)) {
    throw new Error(
      `discoverInstalledPacks: moduleUrls specifier "${safeSpec(spec)}" uses disallowed UNC / network-share path — ` +
        'only local paths are permitted',
    );
  }
  if (hasTraversalSegment(spec) || !isAbsolute(spec)) {
    throw new Error(
      `discoverInstalledPacks: moduleUrls specifier "${safeSpec(spec)}" must be an absolute path or file: URL without ".." traversal`,
    );
  }
  assertAllowedRoot(spec, spec, allowedRoots);
  return { filePath: spec };
}

function collectSpecs(options: DiscoverInstalledPacksOptions): TaggedSpec[] {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error(
      'discoverInstalledPacks: pass { from: { moduleUrls?: string[], nodeResolution?: string[] } } ' +
        'with at least one specifier — hosts must name the packages that advertise packMeta+createGame',
    );
  }
  const from = options.from;
  if (!from || typeof from !== 'object' || Array.isArray(from)) {
    throw new Error(
      'discoverInstalledPacks: pass { from: { moduleUrls?: string[], nodeResolution?: string[] } } ' +
        'with at least one specifier — hosts must name the packages that advertise packMeta+createGame',
    );
  }
  const checkSpecArray = (field: 'moduleUrls' | 'nodeResolution', value: unknown): string[] => {
    if (value === undefined) return [];
    if (!Array.isArray(value)) {
      const received = typeof value === 'string' ? 'string' : describeValue(value);
      throw new Error(
        `discoverInstalledPacks: from.${field} must be an array of strings (got ${received})`,
      );
    }
    for (let i = 0; i < value.length; i++) {
      const item = value[i];
      if (typeof item !== 'string' || item.length === 0) {
        throw new Error(
          `discoverInstalledPacks: from.${field}[${i}] must be a non-empty string (got ${describeValue(item)})`,
        );
      }
    }
    return value;
  };
  const moduleUrls = checkSpecArray('moduleUrls', from.moduleUrls);
  const nodeResolution = checkSpecArray('nodeResolution', from.nodeResolution);
  const tagged: TaggedSpec[] = [
    ...moduleUrls.map((spec) => ({ kind: 'moduleUrl' as const, spec })),
    ...nodeResolution.map((spec) => ({ kind: 'nodeResolution' as const, spec })),
  ];
  if (tagged.length === 0) {
    throw new Error(
      'discoverInstalledPacks: from.moduleUrls and from.nodeResolution are both empty — ' +
        "pass package names (e.g. { from: { nodeResolution: ['@ai-rpg-engine/starter-fantasy'] } }) " +
        'or file URLs / .json ContentPack paths in from.moduleUrls',
    );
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
      throw new Error(`discoverInstalledPacks: malformed file URL "${safeSpec(spec)}": ${safeReason(err)}`);
    }
  }
  return spec;
}

function metaFromJsonSpec(pack: PackContent, spec: string): PackMetadata {
  const rawStem = basename(jsonFilePath(spec)).replace(/\.json$/i, '') || 'json-pack';
  const safeStem = sanitizeDiagnosticText(rawStem, MAX_SPEC_DIAG_LEN).trim() || 'json-pack';
  return {
    id: safeStem,
    name: safeStem,
    tagline: 'JSON content pack',
    genres: [],
    difficulty: 'beginner',
    tones: [],
    tags: ['json'],
    engineVersion: '*',
    version: typeof pack.schemaVersion === 'string' ? pack.schemaVersion : '0.0.0',
    description: `Loaded from ${safeStem}.json. Catalog-only until a runtime host supplies createGame.`,
    narratorTone: '',
  };
}

/**
 * Prefer authored ContentPack.meta / ContentPack.manifest over the filename
 * stub. Validates each field explicitly rather than spreading untrusted JSON
 * (F-61499f53), and records non-fatal warnings whenever authored fields are
 * defaulted or dropped (F-b4ddae9f).
 */
function metaFromJsonPack(
  pack: PackContent,
  spec: string,
): { meta: PackMetadata; warnings: string[] } {
  const stub = metaFromJsonSpec(pack, spec);
  const warnings: string[] = [];
  const authored = pack.meta;
  if (
    isObj(authored) &&
    typeof authored.id === 'string' &&
    authored.id.length > 0 &&
    typeof authored.name === 'string' &&
    authored.name.trim().length > 0
  ) {
    let difficulty: PackDifficulty = stub.difficulty;
    if (authored.difficulty !== undefined) {
      if (
        typeof authored.difficulty === 'string' &&
        (VALID_DIFFICULTIES as readonly string[]).includes(authored.difficulty)
      ) {
        difficulty = authored.difficulty as PackDifficulty;
      } else {
        warnings.push(
          `meta.difficulty (${sanitizeDiagnosticText(authored.difficulty)}) is not valid ` +
            `(allowed: ${VALID_DIFFICULTIES.join(', ')}) — defaulted to "${stub.difficulty}"`,
        );
      }
    }

    let genres: PackGenre[] = stub.genres;
    if (authored.genres !== undefined) {
      if (Array.isArray(authored.genres)) {
        genres = [];
        for (let i = 0; i < authored.genres.length; i++) {
          const g = authored.genres[i];
          if (typeof g === 'string' && (VALID_GENRES as readonly string[]).includes(g)) {
            genres.push(g as PackGenre);
          } else {
            warnings.push(
              `meta.genres[${i}] (${sanitizeDiagnosticText(g)}) is not a valid genre ` +
                `(allowed: ${VALID_GENRES.join(', ')}) — dropped`,
            );
          }
        }
      } else {
        warnings.push(
          `meta.genres must be an array (got ${describeValue(authored.genres)}) — defaulted to []`,
        );
      }
    }

    let tones: PackTone[] = stub.tones;
    if (authored.tones !== undefined) {
      if (Array.isArray(authored.tones)) {
        tones = [];
        for (let i = 0; i < authored.tones.length; i++) {
          const t = authored.tones[i];
          if (typeof t === 'string' && (VALID_TONES as readonly string[]).includes(t)) {
            tones.push(t as PackTone);
          } else {
            warnings.push(
              `meta.tones[${i}] (${sanitizeDiagnosticText(t)}) is not a valid tone ` +
                `(allowed: ${VALID_TONES.join(', ')}) — dropped`,
            );
          }
        }
      } else {
        warnings.push(
          `meta.tones must be an array (got ${describeValue(authored.tones)}) — defaulted to []`,
        );
      }
    }

    let tags: string[] = stub.tags;
    if (authored.tags !== undefined) {
      if (Array.isArray(authored.tags)) {
        tags = [];
        for (let i = 0; i < authored.tags.length; i++) {
          const t = authored.tags[i];
          if (typeof t === 'string') {
            tags.push(t);
          } else {
            warnings.push(
              `meta.tags[${i}] (${describeValue(t)}) must be a string — dropped`,
            );
          }
        }
      } else {
        warnings.push(
          `meta.tags must be an array of strings (got ${describeValue(authored.tags)}) — defaulted to ["json"]`,
        );
      }
    }

    return {
      meta: {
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
      },
      warnings,
    };
  }
  if (isManifest(pack.manifest)) {
    const m = pack.manifest;
    return {
      meta: {
        ...stub,
        id: m.id,
        name: m.title,
        version: m.version,
        engineVersion: m.engineVersion,
      },
      warnings,
    };
  }
  return { meta: stub, warnings };
}

function enforceDiscoveryGate(
  spec: string,
  content: PackContent | undefined,
  manifest: GateContext['manifest'] | undefined,
  options: DiscoverInstalledPacksOptions,
): void {
  if (options.skipGate === true) return;
  const gateCtx: GateContext = {
    engineVersion: options.gate?.engineVersion ?? getDefaultEngineVersion(),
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
      `discoverInstalledPacks: "${safeSpec(spec)}" failed load gate:\n${gateResult.report}`,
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
      `discoverInstalledPacks: JSON "${safeSpec(spec)}" failed loadContentFromFile: ${loaded.summary}`,
    );
  }
  const content = loaded.pack as PackContent;
  const authoredManifest = isManifest(content.manifest) ? content.manifest : undefined;
  enforceDiscoveryGate(spec, content, authoredManifest, options);

  const { meta, warnings } = metaFromJsonPack(content, spec);
  const ruleset = isRuleset(content.ruleset) ? content.ruleset : stubRuleset(meta);
  const entry: PackEntry = {
    meta,
    manifest: authoredManifest ?? stubManifest(meta, ruleset),
    ruleset,
    content,
  };
  if (warnings.length > 0) {
    entry.metadataWarnings = warnings;
  }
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
 * toContentPack), gate each against {@link runLoadGate}, register each
 * atomically once all specifiers validate (F-fe7b4b86), and return the
 * resulting {@link PackEntry}[]. JSON specifiers in `from.moduleUrls` go
 * through `loadContentFromFile`.
 *
 * Already-registered ids are returned as-is (idempotent).
 */
export async function discoverInstalledPacks(
  options: DiscoverInstalledPacksOptions,
): Promise<PackEntry[]> {
  const specs = collectSpecs(options);
  const staged: PackEntry[] = [];
  for (const { kind, spec } of specs) {
    let importSpec = spec;
    if (kind === 'nodeResolution') {
      validateNodeResolutionSpec(spec, options.allowedPackages);
    } else {
      const { filePath } = validateModuleUrlSpec(spec, options.allowedRoots);
      if (isJsonSpecifier(spec)) {
        const jsonEntry = await packEntryFromJsonFile(spec, filePath, options);
        staged.push(jsonEntry);
        continue;
      }
      // Convert validated local filesystem paths (including Windows drive-letter paths)
      // to file:// URLs so Node ESM dynamic import() succeeds cross-platform (F-562686ce),
      // while preserving validated file: URLs verbatim.
      if (!/^file:/i.test(spec)) {
        importSpec = pathToFileURL(filePath).href;
      }
    }

    let mod: unknown;
    try {
      mod = await import(importSpec);
    } catch (err) {
      throw new Error(
        `discoverInstalledPacks: failed to import "${safeSpec(spec)}": ${safeReason(err)} — ` +
          'check the package is installed (for local files, pass a pathToFileURL(filePath).href file: URL or an absolute path) ' +
          'and exports packMeta + createGame (or pack / toContentPack)',
      );
    }
    const { entry, toContentPackError, reason } = liftPackModule(mod);
    if (!entry) {
      const detailParts: string[] = [];
      if (reason) detailParts.push(reason);
      if (toContentPackError) {
        detailParts.push(`toContentPack() threw: ${sanitizeDiagnosticText(toContentPackError, MAX_SPEC_DIAG_LEN)}`);
      }
      const extra = detailParts.length > 0 ? ` (${detailParts.join('; ')})` : '';
      throw new Error(
        `discoverInstalledPacks: "${safeSpec(spec)}" does not advertise packMeta + createGame ` +
          `(or pack / toContentPack)${extra} — export packMeta and either a playable factory (with manifest + ruleset) or a ContentPack`,
      );
    }
    enforceDiscoveryGate(spec, entry.content, entry.manifest, options);
    staged.push(entry);
  }

  // Atomic commit: only mutate global registry after every specifier succeeds.
  // If registerPack rejects a staged entry, roll back any IDs registered by this call.
  const found: PackEntry[] = [];
  const newlyRegisteredIds: string[] = [];
  try {
    for (const entry of staged) {
      const existed = getPack(entry.meta.id) !== undefined;
      const registered = registerEntryIdempotent(entry);
      if (!existed) newlyRegisteredIds.push(registered.meta.id);
      found.push(registered);
    }
  } catch (err) {
    for (const id of newlyRegisteredIds) {
      unregisterPack(id);
    }
    throw err;
  }

  if (typeof options.onWarning === 'function') {
    for (const entry of found) {
      const prefix = `[${safeSpec(entry.meta.id)}] `;
      if (entry.metadataWarnings) {
        for (const w of entry.metadataWarnings) {
          options.onWarning(`${prefix}${w}`);
        }
      }
      if (entry.contentLoadError) {
        options.onWarning(`${prefix}${sanitizeDiagnosticText(entry.contentLoadError, MAX_SPEC_DIAG_LEN)}`);
      }
    }
  }

  return found;
}
