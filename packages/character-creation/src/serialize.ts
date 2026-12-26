// Character build serialization — import/export as JSON

import type { CharacterBuild } from './types.js';
import { BUILD_VERSION } from './types.js';

const REQUIRED_FIELDS = ['name', 'archetypeId', 'backgroundId', 'traitIds'] as const;

// --- Structured load error (mirrors core's SaveLoadError shape) ---

/** Structured error thrown when a build cannot be deserialized. */
export type BuildLoadErrorShape = {
  code: 'BUILD_MALFORMED' | 'BUILD_VERSION_UNSUPPORTED';
  message: string;
  hint: string;
};

export class BuildLoadError extends Error {
  readonly code: BuildLoadErrorShape['code'];
  readonly hint: string;
  constructor(shape: BuildLoadErrorShape) {
    super(shape.message);
    this.name = 'BuildLoadError';
    this.code = shape.code;
    this.hint = shape.hint;
  }
}

/** Serialize a character build to a JSON string. Stamps the current schema version. */
export function serializeBuild(build: CharacterBuild): string {
  return JSON.stringify({ ...build, version: build.version ?? BUILD_VERSION }, null, 2);
}

/**
 * Deserialize a character build from a JSON string.
 * Throws a structured BuildLoadError (never a raw SyntaxError) on invalid
 * input. Legacy builds without a version field are stamped with the current
 * schema version; builds from a newer schema are rejected.
 */
export function deserializeBuild(json: string): CharacterBuild {
  const result = inspectSerializedBuild(json);
  if (!result.ok) {
    throw new BuildLoadError({
      code: result.code,
      message: `Invalid build JSON: ${result.errors.join('; ')}`,
      hint: result.code === 'BUILD_VERSION_UNSUPPORTED'
        ? 'This build was exported by a newer engine version — upgrade to load it.'
        : 'The build JSON is corrupt or was not produced by serializeBuild.',
    });
  }
  const base = result.parsed as unknown as CharacterBuild;
  // Migrate legacy (pre-versioning) builds: stamp the current schema version.
  return { ...base, version: base.version ?? BUILD_VERSION };
}

/** Validate a JSON string as a valid CharacterBuild shape. */
export function validateSerializedBuild(json: string): { ok: boolean; errors: string[] } {
  const result = inspectSerializedBuild(json);
  return result.ok ? { ok: true, errors: [] } : { ok: false, errors: result.errors };
}

// --- Internal: single-parse validation shared by deserialize + validate ---

type InspectResult =
  | { ok: true; parsed: Record<string, unknown> }
  | { ok: false; errors: string[]; code: BuildLoadErrorShape['code'] };

function describeValue(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (Array.isArray(value)) return 'an array';
  if (typeof value === 'number' && !Number.isFinite(value)) {
    return `non-finite number (${String(value)})`;
  }
  return typeof value;
}

function inspectSerializedBuild(json: string): InspectResult {
  const errors: string[] = [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return {
      ok: false,
      errors: ['Invalid JSON: check for truncation or re-export with serializeBuild()'],
      code: 'BUILD_MALFORMED',
    };
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return {
      ok: false,
      errors: [`Root must be an object (got ${describeValue(parsed)})`],
      code: 'BUILD_MALFORMED',
    };
  }

  const obj = parsed as Record<string, unknown>;

  const missing = new Set<string>();
  for (const field of REQUIRED_FIELDS) {
    if (!Object.hasOwn(obj, field)) {
      missing.add(field);
      errors.push(`Missing required field: ${field}`);
    }
  }

  if (!missing.has('name') && typeof obj.name !== 'string') {
    errors.push(`name must be a string (got ${describeValue(obj.name)})`);
  }
  if (!missing.has('archetypeId') && typeof obj.archetypeId !== 'string') {
    errors.push(`archetypeId must be a string (got ${describeValue(obj.archetypeId)})`);
  }
  if (!missing.has('backgroundId') && typeof obj.backgroundId !== 'string') {
    errors.push(`backgroundId must be a string (got ${describeValue(obj.backgroundId)})`);
  }

  if (!missing.has('traitIds')) {
    if (!Array.isArray(obj.traitIds)) {
      errors.push(`traitIds must be an array (got ${describeValue(obj.traitIds)})`);
    } else {
      for (let i = 0; i < obj.traitIds.length; i++) {
        const tid = obj.traitIds[i];
        if (typeof tid !== 'string') {
          errors.push(`traitIds[${i}] must be a string (got ${describeValue(tid)})`);
        }
      }
    }
  }

  if (obj.disciplineId !== undefined && typeof obj.disciplineId !== 'string') {
    errors.push(`disciplineId must be a string if provided (got ${describeValue(obj.disciplineId)})`);
  }

  if (obj.portraitRef !== undefined && typeof obj.portraitRef !== 'string') {
    errors.push(`portraitRef must be a string if provided (got ${describeValue(obj.portraitRef)})`);
  }

  if (obj.statAllocations !== undefined) {
    if (typeof obj.statAllocations !== 'object' || obj.statAllocations === null || Array.isArray(obj.statAllocations)) {
      errors.push(`statAllocations must be an object (got ${describeValue(obj.statAllocations)})`);
    } else {
      for (const [key, val] of Object.entries(obj.statAllocations as Record<string, unknown>)) {
        if (typeof val !== 'number' || !Number.isFinite(val)) {
          errors.push(`statAllocations.${key} must be a finite number (got ${describeValue(val)})`);
        }
      }
    }
  }

  // Schema version: optional (legacy builds predate it), but if present it
  // must be a finite number and must not come from a newer schema than this engine.
  let versionUnsupported = false;
  if (obj.version !== undefined) {
    if (typeof obj.version !== 'number' || !Number.isFinite(obj.version)) {
      errors.push(`version must be a number (finite) if provided (got ${describeValue(obj.version)})`);
    } else if (obj.version > BUILD_VERSION) {
      errors.push(`build version ${obj.version} is newer than supported version ${BUILD_VERSION}`);
      versionUnsupported = true;
    }
  }

  if (errors.length > 0) {
    return {
      ok: false,
      errors,
      code: versionUnsupported ? 'BUILD_VERSION_UNSUPPORTED' : 'BUILD_MALFORMED',
    };
  }

  return { ok: true, parsed: obj };
}
