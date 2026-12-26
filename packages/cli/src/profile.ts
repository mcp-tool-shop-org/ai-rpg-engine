// profile — validate a profile / profile-set JSON, or scaffold a starter profile.
//
// `ai-rpg-engine profile validate <file.json>` loads one or more Profiles from a JSON
// file and runs them through the modules package's REAL validators:
//   - buildProfile       — per-profile packaging warnings (warn-and-degrade; NEVER
//                          affects the exit code, mirroring the library's semantics)
//   - validateProfileSet — cross-profile ERRORS (block, exit 1: duplicate ability ids,
//                          conflicting resource caps) + advisories (never block:
//                          stat-name drift, contradictory pack biases)
//
// Accepted file shapes (all three normalize to a Profile[]):
//   1. a single Profile object      { "id": "...", "statMapping": {...}, ... }
//   2. an array of Profiles         [ {...}, {...} ]
//   3. a profile-set object         { "profiles": [ {...}, ... ] }
//
// `ai-rpg-engine profile scaffold <name>` writes a minimal profile stub. "Valid" is
// the load-bearing contract (same as scaffold.ts): the stub passes
// `ai-rpg-engine profile validate` with zero errors AND zero warnings out of the box.
//
// Structured errors carry a [CODE], a message, and a Hint line — the shape validate.ts
// and scaffold.ts already pin. Determinism: output is a pure function of the inputs
// (no clock/RNG/network; JSON.stringify with fixed 2-space indent for the stub).
// runProfile RETURNS the exit code and accepts an injected logger so it is
// unit-testable without spawning a process; bin.ts converts the code to process.exit.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { sanitizeDiagnosticText } from '@ai-rpg-engine/content-schema';
import { buildProfile, validateProfileSet, type Profile } from '@ai-rpg-engine/modules';
import { applyGlyphPunctuation, glyphsFor } from '@ai-rpg-engine/terminal-ui';
import { CLI_JSON_FILE_MAX_BYTES, readBoundedRegularFileSync } from './bounded-read.js';
import { parseJsonFlag } from './cli-flags.js';

/** Injectable output sink (defaults to console) so tests can capture lines. */
export interface ProfileCliDeps {
  log: (msg: string) => void;
  error: (msg: string) => void;
}

const defaultDeps: ProfileCliDeps = {
  log: (m) => console.log(m),
  error: (m) => console.error(m),
};

function printProfileHelp(log: (msg: string) => void): void {
  log('Usage: ai-rpg-engine profile <subcommand>');
  log('');
  log('Subcommands:');
  log('  profile validate <file.json> [--json]            Validate a profile or profile-set JSON');
  log('  profile scaffold <name> [--force] [--out <file>] Write a starter profile template');
  log('');
  log('validate accepts a single profile object, an array of profiles, or');
  log('{ "profiles": [...] }. Cross-profile ERRORS (duplicate ability ids, conflicting');
  log('resource caps) block with exit code 1. Per-profile build warnings and');
  log('cross-profile advisories are printed separately and never affect the exit code.');
  log('');
  log('Options (validate):');
  log('  --json            print one JSON object {ok, errors, warnings, advisories}');
  log('                    (not used by scaffold)');
  log('');
  log('Options (all):');
  log('  --ascii, --plain  emit 7-bit ASCII glyphs (also ASCII_ONLY=1 or TERM=dumb)');
  log('  --help, -h        show this help');
  log('');
  log('scaffold writes <name>.profile.json (override with --out <file> or --out=<file>); the stub');
  log('passes "ai-rpg-engine profile validate" out of the box.');
  log('');
  log('Examples:');
  log('  ai-rpg-engine profile scaffold storm-mystic');
  log('  ai-rpg-engine profile validate storm-mystic.profile.json');
  log('  ai-rpg-engine profile validate storm-mystic.profile.json --json');
}

const PROFILE_SCAFFOLD_VALUE_FLAGS = new Set(['--out']);

function scanValueFlags(
  args: string[],
  valueFlags: ReadonlySet<string>,
): { valueSlots: Set<number>; duplicateFlag: string | undefined } {
  const valueSlots = new Set<number>();
  const seen = new Set<string>();
  let duplicateFlag: string | undefined;
  for (let i = 0; i < args.length; i++) {
    if (valueSlots.has(i)) continue;
    const arg = args[i];
    const eqIdx = arg.indexOf('=');
    const flagName = eqIdx >= 0 ? arg.slice(0, eqIdx) : arg;
    if (valueFlags.has(flagName)) {
      if (seen.has(flagName) && duplicateFlag === undefined) {
        duplicateFlag = flagName;
      }
      seen.add(flagName);
      if (eqIdx < 0 && i + 1 < args.length) {
        const next = args[i + 1];
        const nextEqIdx = next.indexOf('=');
        const nextFlag = nextEqIdx >= 0 ? next.slice(0, nextEqIdx) : next;
        if (!valueFlags.has(nextFlag)) {
          valueSlots.add(i + 1);
        }
      }
    }
  }
  return { valueSlots, duplicateFlag };
}

/**
 * Run the profile command. Returns the process exit code (0 = success, 1 = errors or
 * a usage problem). Pure with respect to its inputs aside from the injected logger
 * and (for scaffold) the file write.
 */
export function runProfile(args: string[], deps: ProfileCliDeps = defaultDeps): number {
  const sub = args[0];
  const subScan =
    sub === 'scaffold' ? scanValueFlags(args.slice(1), PROFILE_SCAFFOLD_VALUE_FLAGS) : null;
  const isValueSlot = (i: number): boolean => subScan !== null && i >= 1 && subScan.valueSlots.has(i - 1);
  const hasTopBooleanFlag = (flag: string): boolean =>
    args.some((arg, i) => !isValueSlot(i) && arg === flag);
  const forceAscii = hasTopBooleanFlag('--ascii') || hasTopBooleanFlag('--plain');
  const glyphOpts = forceAscii ? { ascii: true } : undefined;
  const g = glyphsFor(glyphOpts);
  const sanitizeHuman = (msg: string) =>
    applyGlyphPunctuation(sanitizeDiagnosticText(msg, 1024), glyphOpts);
  const log = (msg: string) => deps.log(sanitizeHuman(msg));
  const error = (msg: string) => deps.error(sanitizeHuman(msg));

  // A help flag anywhere (outside a flag's value slot) routes to the profile
  // command's own help (CLI-011 semantics: bin.ts defers to us because `profile`
  // owns a distinct help screen).
  if (hasTopBooleanFlag('--help') || hasTopBooleanFlag('-h')) {
    printProfileHelp(log);
    return 0;
  }

  if (!sub) {
    error(`${g.errorMark} [PROFILE_SUBCOMMAND_MISSING] Missing subcommand.`);
    error('  Hint: use "profile validate <file.json>" or "profile scaffold <name>".');
    printProfileHelp(error);
    return 1;
  }

  switch (sub) {
    case 'validate':
      return runProfileValidate(args.slice(1), deps, glyphOpts);
    case 'scaffold':
      return runProfileScaffold(args.slice(1), deps, glyphOpts);
    default:
      error(`${g.errorMark} [PROFILE_SUBCOMMAND_UNKNOWN] Unknown profile subcommand "${sub}".`);
      error('  Hint: use "profile validate <file.json>" or "profile scaffold <name>".');
      printProfileHelp(error);
      return 1;
  }
}

// ---------------------------------------------------------------------------
// profile validate
// ---------------------------------------------------------------------------

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Structural boundary check for one candidate profile. buildProfile assumes the
 * top-level Profile shape (deriveRuleset reads statMapping.attack unconditionally),
 * so a malformed file must fail HERE with a structured report, not deeper down with
 * a raw TypeError. Deep ability-shape problems are NOT checked here — buildProfile /
 * validateAbilityPack own those and degrade them to warnings.
 */
function checkProfileShape(value: unknown, label: string): string[] {
  const problems: string[] = [];

  if (!isObj(value)) {
    problems.push(
      `${label}: must be an object (got ${value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value})`,
    );
    return problems;
  }

  if (typeof value.id !== 'string' || value.id.trim().length === 0) {
    problems.push(`${label}.id: must be a non-empty string`);
  }
  if (typeof value.name !== 'string' || value.name.trim().length === 0) {
    problems.push(`${label}.name: must be a non-empty string`);
  }

  const sm = value.statMapping;
  if (!isObj(sm)) {
    problems.push(`${label}.statMapping: must be an object mapping attack/precision/resolve to stat names`);
  } else {
    for (const role of ['attack', 'precision', 'resolve'] as const) {
      const stat = sm[role];
      if (typeof stat !== 'string' || stat.trim().length === 0) {
        problems.push(`${label}.statMapping.${role}: must be a non-empty stat name`);
      }
    }
  }

  if (!Array.isArray(value.abilities)) {
    problems.push(`${label}.abilities: must be an array of ability definitions (use [] for none yet)`);
  }

  return problems;
}

type ProfileReportEntry = { path: string; message: string };

function emitProfileJson(
  log: (msg: string) => void,
  payload: { ok: boolean; errors: ProfileReportEntry[]; warnings: ProfileReportEntry[]; advisories: ProfileReportEntry[] },
): void {
  log(JSON.stringify(payload));
}

/** Split `Profile[id].field: message` into a Wave-29 {path, message} entry. */
function shapeEntry(problem: string): ProfileReportEntry {
  const idx = problem.indexOf(': ');
  if (idx === -1) return { path: 'profile', message: problem };
  return { path: problem.slice(0, idx), message: problem.slice(idx + 2) };
}

function runProfileValidate(
  args: string[],
  deps: ProfileCliDeps,
  glyphOpts?: { ascii?: boolean },
): number {
  const jsonFlag = parseJsonFlag(args);
  const json = jsonFlag.ok && jsonFlag.json;
  const g = glyphsFor(glyphOpts);
  const sanitizeHuman = (msg: string) =>
    applyGlyphPunctuation(sanitizeDiagnosticText(msg, 1024), glyphOpts);
  const log = json ? deps.log : (msg: string) => deps.log(sanitizeHuman(msg));
  const error = (msg: string) => deps.error(sanitizeHuman(msg));

  if (!jsonFlag.ok) {
    error(`${g.errorMark} [PROFILE_UNKNOWN_FLAG] Unknown flag "${jsonFlag.token}".`);
    error('  Hint: --json is a boolean flag and does not take a value.');
    printProfileHelp(error);
    return 1;
  }

  // Reject unknown flags (F-a03e7911)
  for (const arg of args) {
    if (!arg.startsWith('-')) continue;
    if (arg === '--json' || arg === '--ascii' || arg === '--plain') continue;
    if (json) {
      emitProfileJson(log, {
        ok: false,
        errors: [{ path: 'args', message: `[PROFILE_UNKNOWN_FLAG] Unknown flag "${arg}".` }],
        warnings: [],
        advisories: [],
      });
      return 1;
    }
    error(`${g.errorMark} [PROFILE_UNKNOWN_FLAG] Unknown flag "${arg}".`);
    printProfileHelp(error);
    return 1;
  }

  // First non-flag token is the file path (same convention as runValidate).
  const positionals = args.filter((a) => !a.startsWith('-'));
  const file = positionals[0];
  if (!file) {
    if (json) {
      emitProfileJson(log, {
        ok: false,
        errors: [{ path: 'args', message: '[PROFILE_FILE_MISSING] Missing <file.json>.' }],
        warnings: [],
        advisories: [],
      });
      return 1;
    }
    error(`${g.errorMark} [PROFILE_FILE_MISSING] Missing <file.json>.`);
    error('  Hint: provide a path to a profile or profile-set JSON, e.g. ai-rpg-engine profile validate ./mystic.profile.json');
    printProfileHelp(error);
    return 1;
  }
  if (positionals.length > 1) {
    if (json) {
      emitProfileJson(log, {
        ok: false,
        errors: [{ path: 'args', message: `[PROFILE_UNEXPECTED_ARG] Unexpected extra argument "${positionals[1]}".` }],
        warnings: [],
        advisories: [],
      });
      return 1;
    }
    error(`${g.errorMark} [PROFILE_UNEXPECTED_ARG] Unexpected extra argument "${positionals[1]}".`);
    printProfileHelp(error);
    return 1;
  }

  let raw: string;
  try {
    raw = readBoundedRegularFileSync(file, CLI_JSON_FILE_MAX_BYTES);
  } catch (err) {
    if (json) {
      emitProfileJson(log, {
        ok: false,
        errors: [{ path: file, message: `[PROFILE_READ_FAILED] Cannot read "${file}": ${(err as Error).message}` }],
        warnings: [],
        advisories: [],
      });
      return 1;
    }
    error(`${g.errorMark} [PROFILE_READ_FAILED] Cannot read "${file}": ${(err as Error).message}`);
    error('  Hint: check that the path exists and is readable.');
    return 1;
  }

  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    if (json) {
      emitProfileJson(log, {
        ok: false,
        errors: [{ path: file, message: `[PROFILE_JSON_INVALID] "${file}" is not valid JSON: ${(err as Error).message}` }],
        warnings: [],
        advisories: [],
      });
      return 1;
    }
    error(`${g.errorMark} [PROFILE_JSON_INVALID] "${file}" is not valid JSON: ${(err as Error).message}`);
    error(`  Hint: fix the JSON syntax ${g.emDash} a linter or editor can pinpoint the offending character.`);
    return 1;
  }

  // Normalize the three accepted shapes to a candidate list.
  let candidates: unknown[];
  if (Array.isArray(data)) {
    candidates = data;
  } else if (isObj(data) && Array.isArray(data.profiles)) {
    candidates = data.profiles;
  } else if (isObj(data)) {
    candidates = [data];
  } else {
    if (json) {
      emitProfileJson(log, {
        ok: false,
        errors: [{
          path: file,
          message: `must contain a profile object, an array of profiles, or { "profiles": [...] } (got ${data === null ? 'null' : typeof data})`,
        }],
        warnings: [],
        advisories: [],
      });
      return 1;
    }
    error(`${g.errorMark} [PROFILE_SHAPE_INVALID] "${file}" must contain a profile object, an array of profiles, or { "profiles": [...] } (got ${data === null ? 'null' : typeof data}).`);
    error('  Hint: start from a valid stub with: ai-rpg-engine profile scaffold <name>');
    return 1;
  }

  if (candidates.length === 0) {
    if (json) {
      emitProfileJson(log, {
        ok: false,
        errors: [{ path: file, message: 'contains no profiles' }],
        warnings: [],
        advisories: [],
      });
      return 1;
    }
    error(`${g.errorMark} [PROFILE_SHAPE_INVALID] "${file}" contains no profiles.`);
    error('  Hint: add at least one profile object, or start from: ai-rpg-engine profile scaffold <name>');
    return 1;
  }

  // Structural boundary pass — every candidate is checked so the author sees ALL
  // shape problems at once (mirrors the validators' report-everything discipline).
  const shapeProblems: string[] = [];
  candidates.forEach((candidate, i) => {
    const id = isObj(candidate) && typeof candidate.id === 'string' && candidate.id.trim().length > 0
      ? candidate.id
      : `#${i}`;
    shapeProblems.push(...checkProfileShape(candidate, `Profile[${id}]`));
  });
  if (shapeProblems.length > 0) {
    if (json) {
      emitProfileJson(log, {
        ok: false,
        errors: shapeProblems.map(shapeEntry),
        warnings: [],
        advisories: [],
      });
      return 1;
    }
    error(`${g.errorMark} [PROFILE_SHAPE_INVALID] "${file}" is not a valid profile file ${g.emDash} ${shapeProblems.length} problem${shapeProblems.length === 1 ? '' : 's'}:`);
    for (const p of shapeProblems) {
      error(`  ${g.errorMark} ${p}`);
    }
    error('  Hint: a profile needs id, name, statMapping { attack, precision, resolve }, and an abilities array.');
    error('  Compare against a fresh stub: ai-rpg-engine profile scaffold <name>');
    return 1;
  }

  // Boundary cast after the structural pass above. Deep ability shapes are re-checked
  // by buildProfile/validateAbilityPack below, which degrade problems to warnings.
  const profiles = candidates as Profile[];

  // Per-profile packaging warnings (warn-and-degrade — never affect the exit code).
  const warningEntries: ProfileReportEntry[] = [];
  const warnings: string[] = [];
  for (const profile of profiles) {
    for (const w of buildProfile(profile).warnings) {
      warnings.push(`[${profile.id}] ${w}`);
      warningEntries.push({ path: profile.id, message: w });
    }
  }

  // Cross-profile validation — the pass/fail bit.
  const result = validateProfileSet(profiles);
  const errorEntries: ProfileReportEntry[] = result.errors.map((e) => ({ path: e.path, message: e.message }));
  const advisoryEntries: ProfileReportEntry[] = result.advisories.map((a) => ({ path: a.path, message: a.message }));

  if (json) {
    emitProfileJson(log, {
      ok: result.errors.length === 0,
      errors: errorEntries,
      warnings: warningEntries,
      advisories: advisoryEntries,
    });
    return result.errors.length === 0 ? 0 : 1;
  }

  // --- Errors (block; nonzero exit) ---
  if (result.errors.length > 0) {
    error(`${g.errorMark} Profile set invalid ${g.emDash} ${result.errors.length} error${result.errors.length === 1 ? '' : 's'} in ${file}:`);
    for (const e of result.errors) {
      // The validator embeds the actionable hint inside `message`, so
      // `<path>: <message>` already carries path + message + hint.
      error(`  ${g.errorMark} ${e.path}: ${e.message}`);
    }
  }

  // --- Warnings (do NOT block; printed separately, always) ---
  if (warnings.length > 0) {
    log('');
    log(`${g.warningMark} ${warnings.length} build warning${warnings.length === 1 ? '' : 's'} (not blocking):`);
    for (const w of warnings) {
      log(`  ${g.warningMark} ${w}`);
    }
  }

  // --- Advisories (do NOT block; printed separately, always) ---
  if (result.advisories.length > 0) {
    log('');
    log(`${g.warningMark} ${result.advisories.length} advisor${result.advisories.length === 1 ? 'y' : 'ies'} (not blocking):`);
    for (const a of result.advisories) {
      log(`  ${g.warningMark} ${a.path}: ${a.message}`);
    }
  }

  if (result.errors.length > 0) {
    return 1;
  }

  const ids = profiles.map((p) => p.id).join(', ');
  log(`${g.okMark} Profile set valid: ${file}`);
  log(`  ${profiles.length} profile${profiles.length === 1 ? '' : 's'}: ${ids}`);
  if (warnings.length > 0 || result.advisories.length > 0) {
    log(`  (non-blocking notes above ${g.emDash} review when convenient.)`);
  }
  return 0;
}

// ---------------------------------------------------------------------------
// profile scaffold
// ---------------------------------------------------------------------------

/**
 * Turn a hyphenated id into a human Title Case display name, e.g.
 * "storm-mystic" → "Storm Mystic". Used only for display-name fields of the stub.
 */
function titleCase(s: string): string {
  return s
    .split('-')
    .map((w) => (w.length > 0 ? w[0].toUpperCase() + w.slice(1) : w))
    .join(' ');
}

/** One value-flag: space form (`--flag value`) or equals form (`--flag=value`). */
function readFlag(args: string[], flag: string): {
  present: boolean;
  raw: string | undefined;
  valueSlot: number;
} {
  const eq = `${flag}=`;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === flag) return { present: true, raw: args[i + 1], valueSlot: i + 1 };
    if (arg.startsWith(eq)) return { present: true, raw: arg.slice(eq.length), valueSlot: -1 };
  }
  return { present: false, raw: undefined, valueSlot: -1 };
}

/**
 * Build the starter profile stub for one name. The MINIMAL shape that passes
 * `profile validate` with zero errors and zero warnings:
 *  - three distinct stat names (no cross-profile drift when combined later)
 *  - one ability with a nonzero cooldown (dodges the zero-cost-zero-cooldown advisory)
 *    in the same proven-valid shape scaffold.ts uses for ability stubs
 *  - one KNOWN role tag (role:skirmisher — passes the tag-taxonomy lint) showing
 *    the author where archetype tags go
 * Deterministic: a pure function of `name`.
 */
export function buildProfileStub(name: string): Record<string, unknown> {
  const display = titleCase(name);
  return {
    id: name,
    name: display,
    statMapping: { attack: 'might', precision: 'agility', resolve: 'will' },
    abilities: [
      {
        id: `${name}-signature`,
        name: `${display} Signature`,
        verb: 'cast',
        tags: ['ability'],
        target: { type: 'self' },
        effects: [
          { type: 'log', params: { message: `${display} Signature resolves.` } },
        ],
        cooldown: 1,
      },
    ],
    tags: ['role:skirmisher'],
  };
}

function runProfileScaffold(
  args: string[],
  deps: ProfileCliDeps,
  glyphOpts?: { ascii?: boolean },
): number {
  const { valueSlots, duplicateFlag } = scanValueFlags(args, PROFILE_SCAFFOLD_VALUE_FLAGS);
  const hasBooleanFlag = (flag: string): boolean =>
    args.some((arg, i) => !valueSlots.has(i) && arg === flag);
  const g = glyphsFor(glyphOpts);
  const sanitizeHuman = (msg: string) =>
    applyGlyphPunctuation(sanitizeDiagnosticText(msg, 1024), glyphOpts);
  const log = (msg: string) => deps.log(sanitizeHuman(msg));
  const error = (msg: string) => deps.error(sanitizeHuman(msg));

  if (args.some((a, i) => !valueSlots.has(i) && (a === '--json' || a.startsWith('--json=')))) {
    error(`${g.errorMark} [PROFILE_JSON_UNSUPPORTED] --json is not supported by "profile scaffold".`);
    error('  Hint: --json is only accepted on "profile validate <file.json> --json".');
    return 1;
  }

  if (duplicateFlag !== undefined) {
    error(`${g.errorMark} [PROFILE_DUPLICATE_FLAG] Duplicate flag "${duplicateFlag}".`);
    error(`  Hint: pass ${duplicateFlag} at most once.`);
    return 1;
  }

  const force = hasBooleanFlag('--force');

  // Space form (`--out file`) AND equals form (`--out=file`) — same empty-value
  // guard as create-starter/scaffold, CLI-012.
  const out = readFlag(args, '--out');
  let outFile: string | undefined;
  if (out.present) {
    const rawValue = out.raw;
    if (rawValue === undefined || rawValue.trim().length === 0 || rawValue.startsWith('-')) {
      error(`${g.errorMark} [CLI_OUT_EMPTY] --out was given but its value is empty.`);
      error(`  Hint: pass a target file, e.g. --out ./profiles/mystic.profile.json or --out=./profiles/mystic.profile.json ${g.emDash} or omit --out to write <name>.profile.json.`);
      return 1;
    }
    outFile = path.resolve(rawValue);
  }

  // Reject unknown flags (F-a03e7911)
  for (let i = 0; i < args.length; i++) {
    if (valueSlots.has(i)) continue;
    const arg = args[i];
    if (!arg.startsWith('-')) continue;
    if (arg === '--force' || arg === '--out' || arg.startsWith('--out=') || arg === '--ascii' || arg === '--plain') {
      continue;
    }
    error(`${g.errorMark} [PROFILE_UNKNOWN_FLAG] Unknown flag "${arg}".`);
    printProfileHelp(error);
    return 1;
  }

  // First positional (non-flag token) is the profile name. Skip --out value slots.
  const positionals = args.filter((a, i) => !a.startsWith('-') && !valueSlots.has(i));
  const name = positionals[0];

  if (!name) {
    error(`${g.errorMark} [PROFILE_NAME_MISSING] Missing <name>.`);
    error('  Hint: provide a lowercase, hyphen-separated id, e.g. "storm-mystic".');
    printProfileHelp(error);
    return 1;
  }
  if (positionals.length > 1) {
    error(`${g.errorMark} [PROFILE_UNEXPECTED_ARG] Unexpected extra argument "${positionals[1]}".`);
    printProfileHelp(error);
    return 1;
  }

  // The same name rule create-starter and scaffold enforce (CLI-003): lowercase
  // alphanumeric segments separated by single hyphens, no leading digit.
  if (!/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(name)) {
    error(`${g.errorMark} [PROFILE_NAME_INVALID] Invalid profile name "${name}".`);
    error('  Hint: use lowercase letters and numbers in hyphen-separated segments (e.g. "storm-mystic"). No leading, trailing, or consecutive hyphens, and no leading digit.');
    return 1;
  }

  // Default target is <name>.profile.json — self-describing, and it cannot collide
  // with `scaffold <kind> <name>`'s default <name>.json content stub.
  const target = outFile ?? path.resolve(`${name}.profile.json`);

  // Safe-write: refuse to clobber an existing file unless --force (mirrors scaffold).
  if (fs.existsSync(target) && !force) {
    error(`${g.errorMark} [PROFILE_FILE_EXISTS] File already exists: ${target}`);
    error('  Hint: use --force to overwrite.');
    return 1;
  }

  const stub = buildProfileStub(name);
  // Fixed 2-space indent + trailing newline → deterministic, diff-friendly bytes.
  const json = JSON.stringify(stub, null, 2) + '\n';

  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, json, 'utf-8');
  } catch (err) {
    error(`${g.errorMark} [PROFILE_WRITE_FAILED] Cannot write "${target}": ${(err as Error).message}`);
    error('  Hint: check that the target directory is writable.');
    return 1;
  }

  const rel = path.relative(process.cwd(), target);
  log(`${g.okMark} Scaffolded profile "${name}" ${g.arrow} ${rel}`);
  log('');
  log('Next steps:');
  log(`  1. Edit ${rel} ${g.emDash} set the stat mapping and add this archetype's abilities.`);
  log(`  2. ai-rpg-engine profile validate ${rel}`);
  return 0;
}
