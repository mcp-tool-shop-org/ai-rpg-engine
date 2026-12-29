// content-boot.ts — Shared Pillar 1 CLI/Sidecar JSON ContentPack boot adapter.
//
// Routes standalone JSON ContentPack loading across `run <pack.json>`,
// `sidecar <pack.json>`, `simulate <pack.json>`, `analyze`, `compare`, and
// `validate` through `@ai-rpg-engine/modules/host` (`bootContentPack`), and
// shares bounded file reading + 1:1 PackIntakeSummary construction with
// `sidecar <host-pack> --content <pack.json>`.

import * as path from 'node:path';
import type { Engine } from '@ai-rpg-engine/core';
import {
  applyContentPack,
  loadContent,
  runLoadGate,
  type ApplyContentPackResult,
  type ContentPack,
  type GateContext,
  type UnresolvedAiProfilePolicy,
  type ValidationError,
} from '@ai-rpg-engine/content-schema';
import {
  applyStatus,
  createStandardChannels,
  getRegisteredIntentProfiles,
  registerStatusDefinitions,
  removeStatus,
} from '@ai-rpg-engine/modules';
import { createEquipmentModuleRegistry } from '@ai-rpg-engine/equipment';
import {
  bootContentPack,
  type BootContentPackOptions,
  type BootContentPackResult,
  type KeyLedgerEntry,
} from '@ai-rpg-engine/modules/host';
import type { PackIntakeSummary } from '@ai-rpg-engine/sidecar';
import {
  CLI_JSON_FILE_MAX_BYTES,
  MANIFEST_MAX_BYTES,
  readBoundedRegularFileSync,
} from './bounded-read.js';
import { ENGINE_VERSION } from './engine-version.js';
import type { LoadedPack, LoadedPackMeta } from './external-pack.js';
import { allPacks } from './packs.js';

/** True when a CLI target token points at a `.json` file. */
export function isJsonPackPath(token: string): boolean {
  return /\.json$/i.test(token.trim());
}

export type BoundedPackReadResult =
  | {
      ok: true;
      pack: ContentPack;
      advisories: ValidationError[];
      summary: string;
    }
  | {
      ok: false;
      errors: ValidationError[];
      advisories: ValidationError[];
      summary: string;
    };

/**
 * Read a JSON `ContentPack` from disk using `readBoundedRegularFileSync`
 * (rejecting directories, FIFOs, devices, and oversized files) and validate it
 * with `loadContent`. Never throws raw fs/JSON errors.
 */
export function readBoundedContentPackFile(packPath: string): BoundedPackReadResult {
  let raw: string;
  try {
    raw = readBoundedRegularFileSync(packPath, CLI_JSON_FILE_MAX_BYTES);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      errors: [{ path: 'file', message: `could not read "${packPath}": ${reason}` }],
      advisories: [],
      summary: `Could not read "${packPath}": ${reason}`,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      errors: [{ path: 'file', message: `invalid JSON in "${packPath}": ${reason}` }],
      advisories: [],
      summary: `Invalid JSON in "${packPath}": ${reason}`,
    };
  }

  const loaded = loadContent(parsed as ContentPack);
  if (!loaded.ok) {
    return {
      ok: false,
      errors: loaded.errors,
      advisories: loaded.advisories,
      summary: loaded.summary,
    };
  }
  return {
    ok: true,
    pack: loaded.pack,
    advisories: loaded.advisories,
    summary: loaded.summary,
  };
}

export type BoundedManifestReadResult =
  | { ok: true; manifest: NonNullable<GateContext['manifest']> }
  | { ok: false; notObject: boolean; reason: string };

/**
 * Read a bounded manifest JSON object via `readBoundedRegularFileSync`
 * (`MANIFEST_MAX_BYTES`). Never throws raw fs/JSON errors.
 */
export function readBoundedManifestFile(manifestPath: string): BoundedManifestReadResult {
  let raw: string;
  try {
    raw = readBoundedRegularFileSync(manifestPath, MANIFEST_MAX_BYTES);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return { ok: false, notObject: false, reason };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return { ok: false, notObject: false, reason };
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, notObject: true, reason: `"${manifestPath}" is not a JSON object.` };
  }
  return { ok: true, manifest: parsed as NonNullable<GateContext['manifest']> };
}

type IntakeSummarySource = {
  dropped?: ApplyContentPackResult['dropped'];
  advisories?: ApplyContentPackResult['advisories'];
  warnings?: ApplyContentPackResult['warnings'];
};

/**
 * Build the 1:1 `PackIntakeSummary` wire payload from an `applyContentPack` /
 * `bootContentPack().intake` result. Returns `undefined` when completely quiet
 * (zero dropped, zero advisories, zero warnings) to match the byte-absent wire
 * convention.
 */
export function buildPackIntakeSummary(intake: IntakeSummarySource | undefined): PackIntakeSummary | undefined {
  if (!intake) return undefined;
  const dropped = Array.isArray(intake.dropped) ? intake.dropped : [];
  const advisories = Array.isArray(intake.advisories) ? intake.advisories : [];
  const warnings = Array.isArray(intake.warnings) ? intake.warnings : [];
  if (dropped.length === 0 && advisories.length === 0 && warnings.length === 0) {
    return undefined;
  }
  return {
    dropped: dropped.map((d) => ({ path: d.path, reason: d.reason, detail: d.detail })),
    advisories: advisories.map((a) => ({ path: a.path, message: a.message })),
    ...(warnings.length > 0
      ? {
          warnings: warnings.map((w) => ({
            code: w.code,
            path: w.path,
            ...(w.entityId !== undefined ? { entityId: w.entityId } : {}),
            ...(w.profileId !== undefined ? { profileId: w.profileId } : {}),
            message: w.message,
          })),
        }
      : {}),
  };
}

/** Derive display metadata for a standalone JSON ContentPack. */
export function deriveJsonPackMeta(pack: ContentPack, packPath: string): LoadedPackMeta {
  const stem = path.basename(packPath, path.extname(packPath)) || 'content-pack';
  const rawMeta = (pack as { meta?: Record<string, unknown> }).meta;
  const rawManifest = (pack as { manifest?: Record<string, unknown> }).manifest;
  const id =
    (typeof rawMeta?.id === 'string' && rawMeta.id.trim().length > 0 ? rawMeta.id.trim() : undefined)
    ?? (typeof rawManifest?.id === 'string' && rawManifest.id.trim().length > 0 ? rawManifest.id.trim() : undefined)
    ?? stem;
  const name =
    (typeof rawMeta?.name === 'string' && rawMeta.name.trim().length > 0 ? rawMeta.name.trim() : undefined)
    ?? (typeof rawManifest?.title === 'string' && rawManifest.title.trim().length > 0 ? rawManifest.title.trim() : undefined)
    ?? id;
  const tagline = typeof rawMeta?.tagline === 'string' ? rawMeta.tagline : '';
  const genres = Array.isArray(rawMeta?.genres)
    ? (rawMeta.genres as unknown[]).filter((g): g is string => typeof g === 'string')
    : undefined;
  return {
    id,
    name,
    tagline,
    ...(genres && genres.length > 0 ? { genres: genres as LoadedPackMeta['genres'] } : {}),
  };
}

export type BootJsonPackOptions = {
  seed?: number;
  manifestPath?: string;
  startZoneId?: string;
  hostPackId?: string;
  unresolvedAiProfile?: UnresolvedAiProfilePolicy;
  requireManifest?: boolean;
  emitInitialZoneEntry?: boolean;
};

export type BootJsonPackFailure = {
  ok: false;
  code:
    | 'CONTENT_INVALID'
    | 'MANIFEST_REQUIRED'
    | 'MANIFEST_INVALID'
    | 'HOST_PACK_UNKNOWN'
    | 'CONTENT_REFUSED'
    | 'START_UNKNOWN_ZONE';
  message: string;
  hint: string;
  errors?: ValidationError[];
  gateReport?: string;
  availableZones?: string[];
};

export type BootJsonPackSuccess = {
  ok: true;
  pack: ContentPack;
  bootOptions: Omit<BootContentPackOptions, 'seed'>;
  booted: BootContentPackResult;
  loadedPack: LoadedPack;
  packIntakeSummary: PackIntakeSummary | undefined;
  keyLedger: KeyLedgerEntry[];
};

export type BootJsonPackResult = BootJsonPackSuccess | BootJsonPackFailure;

/**
 * Load a bounded JSON `ContentPack` (+ optional `--manifest`, `--host`,
 * `--start`, `--unresolved-ai-profile`) and boot it through
 * `@ai-rpg-engine/modules/host` (`bootContentPack`).
 */
export function bootJsonContentPackFile(
  packPath: string,
  opts: BootJsonPackOptions = {},
): BootJsonPackResult {
  const loaded = readBoundedContentPackFile(packPath);
  if (!loaded.ok) {
    return {
      ok: false,
      code: 'CONTENT_INVALID',
      message: loaded.summary,
      hint: 'Verify the path points to a valid JSON ContentPack file.',
      errors: loaded.errors,
    };
  }

  let gateManifest: NonNullable<GateContext['manifest']> | undefined;
  if (opts.requireManifest && !opts.manifestPath) {
    return {
      ok: false,
      code: 'MANIFEST_REQUIRED',
      message: '--manifest <manifest.json> is required.',
      hint: 'Pass the exporter\'s sibling manifest.json so engine-version, module-ids, and content-hash checks can run.',
    };
  }
  if (opts.manifestPath !== undefined) {
    const man = readBoundedManifestFile(opts.manifestPath);
    if (!man.ok) {
      return {
        ok: false,
        code: 'MANIFEST_INVALID',
        message: man.notObject
          ? `"${opts.manifestPath}" is not a JSON object.`
          : `could not read "${opts.manifestPath}": ${man.reason}`,
        hint: 'Point --manifest at the manifest.json the exporter wrote next to the content pack.',
      };
    }
    gateManifest = man.manifest;
  }

  let hostPack = undefined;
  if (opts.hostPackId !== undefined) {
    hostPack = allPacks.find((p) => p.meta.id === opts.hostPackId);
    if (!hostPack) {
      return {
        ok: false,
        code: 'HOST_PACK_UNKNOWN',
        message: `--host "${opts.hostPackId}" is not an installed starter.`,
        hint: `Installed packs: ${allPacks.map((p) => p.meta.id).join(', ')}.`,
      };
    }
  }

  const rawEmbeddedManifest = (loaded.pack as { manifest?: unknown }).manifest;
  const effectiveManifest =
    gateManifest !== undefined
      ? gateManifest
      : rawEmbeddedManifest !== undefined
        ? (rawEmbeddedManifest as NonNullable<GateContext['manifest']>)
        : undefined;

  if (effectiveManifest === undefined) {
    // Match `validate`'s "no manifest supplied" semantics: run key-allowlist
    // while skipping engine-version/module-ids/content-hash, and bypass host.ts's
    // synthesized HOST_ENGINE_VERSION fallback manifest.
    const preGate = runLoadGate(loaded.pack, { engineVersion: ENGINE_VERSION });
    if (!preGate.ok) {
      return {
        ok: false,
        code: 'CONTENT_REFUSED',
        message: 'the content pack was refused.',
        hint: 'Review the gate report and validation errors above.',
        errors: preGate.errors,
        gateReport: preGate.report,
      };
    }
  }

  const baseBootOptions: Omit<BootContentPackOptions, 'seed'> = {
    ...(opts.startZoneId !== undefined ? { startZoneId: opts.startZoneId } : {}),
    ...(hostPack?.ruleset ? { ruleset: hostPack.ruleset } : {}),
    moduleRegistry: createEquipmentModuleRegistry({
      statuses: {
        registerDefinitions: registerStatusDefinitions,
        apply: applyStatus,
        remove: removeStatus,
      },
    }),
    unresolvedAiProfile: opts.unresolvedAiProfile ?? 'fail',
    gate:
      effectiveManifest !== undefined
        ? {
            engineVersion: ENGINE_VERSION,
            manifest: effectiveManifest,
          }
        : false,
    ...(opts.emitInitialZoneEntry !== undefined ? { emitInitialZoneEntry: opts.emitInitialZoneEntry } : {}),
  };

  const booted = bootContentPack(loaded.pack, {
    ...baseBootOptions,
    ...(opts.seed !== undefined ? { seed: opts.seed } : {}),
  });

  if (!booted.ok) {
    booted.dispose();
    return {
      ok: false,
      code: 'CONTENT_REFUSED',
      message: 'the content pack was refused.',
      hint: 'Review the gate report and validation errors above.',
      errors: booted.errors,
      gateReport: booted.gateResult?.report,
    };
  }

  if (opts.startZoneId !== undefined && booted.engine.world.zones[opts.startZoneId] === undefined) {
    const availableZones = Object.keys(booted.engine.world.zones).sort();
    booted.dispose();
    return {
      ok: false,
      code: 'START_UNKNOWN_ZONE',
      message: `no zone "${opts.startZoneId}" in the booted world.`,
      hint: `Available zones: ${availableZones.join(', ')}.`,
      availableZones,
    };
  }

  const meta = deriveJsonPackMeta(loaded.pack, packPath);
  const ruleset = loaded.pack.ruleset ?? hostPack?.ruleset;
  const buildCatalog =
    typeof loaded.pack.buildCatalog === 'object'
    && loaded.pack.buildCatalog !== null
    && !Array.isArray(loaded.pack.buildCatalog)
      ? (loaded.pack.buildCatalog as LoadedPack['buildCatalog'])
      : undefined;
  const progressionTrees = Array.isArray(loaded.pack.progressionTrees)
    ? (loaded.pack.progressionTrees as LoadedPack['progressionTrees'])
    : undefined;
  const loadedPack: LoadedPack = {
    meta,
    createGame: (seed?: number): Engine => {
      const next = bootContentPack(loaded.pack, {
        ...baseBootOptions,
        ...(seed !== undefined ? { seed } : {}),
      });
      return next.engine;
    },
    ...(buildCatalog ? { buildCatalog } : {}),
    ...(ruleset ? { ruleset } : {}),
    ...(progressionTrees ? { progressionTrees } : {}),
  };

  const intakeSource = booted.intake as unknown as IntakeSummarySource;
  return {
    ok: true,
    pack: loaded.pack,
    bootOptions: baseBootOptions,
    booted,
    loadedPack,
    packIntakeSummary: buildPackIntakeSummary(intakeSource),
    keyLedger: booted.keyLedger,
  };
}

export type ApplyHostContentResult =
  | {
      ok: true;
      pack: ContentPack;
      applied: ApplyContentPackResult;
      packIntakeSummary: PackIntakeSummary | undefined;
    }
  | {
      ok: false;
      code: 'CONTENT_INVALID' | 'MANIFEST_REQUIRED' | 'MANIFEST_INVALID' | 'CONTENT_REFUSED';
      message: string;
      hint: string;
      errors?: ValidationError[];
      gateReport?: string;
    };

/**
 * Apply a bounded JSON `ContentPack` + required `--manifest` into an already
 * booted host `Engine` (used by `sidecar <host-pack> --content <pack.json>`),
 * sharing the exact bounded-read, gate, and `PackIntakeSummary` logic with
 * `bootJsonContentPackFile`.
 */
export function applyJsonContentPackToHostEngine(
  engine: Engine,
  packPath: string,
  opts: {
    manifestPath?: string;
    unresolvedAiProfile: UnresolvedAiProfilePolicy;
  },
): ApplyHostContentResult {
  const loaded = readBoundedContentPackFile(packPath);
  if (!loaded.ok) {
    return {
      ok: false,
      code: 'CONTENT_INVALID',
      message: loaded.summary,
      hint: 'Verify --content points to a valid JSON ContentPack file.',
      errors: loaded.errors,
    };
  }

  if (opts.manifestPath === undefined) {
    return {
      ok: false,
      code: 'MANIFEST_REQUIRED',
      message: '--content requires --manifest <manifest.json>.',
      hint: 'the four-check load gate cannot verify engine-version, module-ids, or content-hash without the exporter\'s sibling manifest.',
    };
  }

  const man = readBoundedManifestFile(opts.manifestPath);
  if (!man.ok) {
    return {
      ok: false,
      code: 'MANIFEST_INVALID',
      message: man.notObject
        ? `"${opts.manifestPath}" is not a JSON object.`
        : `could not read "${opts.manifestPath}": ${man.reason}`,
      hint: 'point --manifest at the manifest.json the exporter wrote next to the content pack.',
    };
  }

  const applied = applyContentPack(engine, loaded.pack, {
    channels: createStandardChannels(),
    profiles: getRegisteredIntentProfiles(engine),
    unresolvedAiProfile: opts.unresolvedAiProfile,
    gate: {
      engineVersion: ENGINE_VERSION,
      registeredModuleIds: engine.moduleManager.getModules().map((m) => m.id),
      manifest: man.manifest,
    },
  });

  if (!applied.ok) {
    return {
      ok: false,
      code: 'CONTENT_REFUSED',
      message: 'the content pack was refused.',
      hint: 'Review the gate report and validation errors above.',
      errors: applied.errors,
      gateReport: applied.gate?.report,
    };
  }

  return {
    ok: true,
    pack: loaded.pack,
    applied,
    packIntakeSummary: buildPackIntakeSummary(applied),
  };
}

/**
 * Probe the Pillar 1 key ledger for a validated `ContentPack` via
 * `bootContentPack(..., { gate: false, emitInitialZoneEntry: false })`,
 * disposing the temporary engine immediately. Never throws.
 */
export function probeContentPackKeyLedger(pack: ContentPack): KeyLedgerEntry[] | undefined {
  try {
    const probed = bootContentPack(pack, {
      gate: false,
      unresolvedAiProfile: 'warn',
      emitInitialZoneEntry: false,
    });
    const ledger = probed.keyLedger;
    probed.dispose();
    return Array.isArray(ledger) ? ledger : undefined;
  } catch {
    return undefined;
  }
}
