// validate — load + validate a content pack from a JSON file and print a structured report.
//
// `ai-rpg-engine validate <file.json>` is the command the package metadata advertises
// ("run, validate, replay, inspect, scaffold"). It delegates the actual loading + checking
// to content-schema's loadContentFromFile (which guards file-read and JSON-parse at the
// boundary and runs loadContent + validateGameContent), then renders the result:
//
//   - ERRORS are printed with their structured shape: `✗ <path>: <message>`. The message
//     carries the actionable hint (the validators embed "— do X" guidance inline).
//   - ADVISORIES are printed in a separate, clearly-labelled section. They never affect
//     the exit code (likely-mistake signals, not failures).
//   - Exit code is 0 when there are no errors, 1 otherwise.
//
// Determinism: output is a pure function of the file contents (no clock/RNG/network).
// runValidate RETURNS the exit code and accepts an injected logger so it is unit-testable
// without spawning a process; bin.ts converts the returned code into process.exit.

import {
  checkUnresolvedAiProfiles,
  loadContentFromFile,
  runLoadGate,
  sanitizeDiagnosticText,
  type GateContext,
} from '@ai-rpg-engine/content-schema';
import { BUILTIN_INTENT_PROFILES } from '@ai-rpg-engine/modules';
import type { KeyLedgerEntry } from '@ai-rpg-engine/modules/host';
import { applyGlyphPunctuation, glyphsFor } from '@ai-rpg-engine/terminal-ui';
import { parseJsonFlag } from './cli-flags.js';
import { probeContentPackKeyLedger, readBoundedManifestFile } from './content-boot.js';
import { ENGINE_VERSION } from './engine-version.js';

/** Injectable output sink (defaults to console) so tests can capture lines. */
export interface ValidateDeps {
  log: (msg: string) => void;
  error: (msg: string) => void;
}

const defaultDeps: ValidateDeps = {
  log: (m) => console.log(m),
  error: (m) => console.error(m),
};

/** One value-flag: space form (`--flag value`) or equals form (`--flag=value`).
 *  Same shape as sidecar-command `readFlag` — `indexOf(flag)` alone dropped
 *  `--manifest=…` with no VALIDATE_MANIFEST_* error (F-5c018d2c). */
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

function printValidateHelp(log: (msg: string) => void): void {
  log('Usage: ai-rpg-engine validate <file.json> [--manifest <manifest.json>] [--unresolved-ai-profile fail|warn] [--no-gate]');
  log('');
  log('Loads a content pack from a JSON file, validates it, and runs the load gate.');
  log('Prints structured errors (path + message + hint) and advisories separately.');
  log('Exit code: 0 when valid, 1 when there are errors.');
  log('');
  log('The load gate refuses a pack that carries unknown top-level keys, targets a');
  log('different engine version, names modules this engine did not register, does');
  log('not match the content hash its manifest records, or (under default fail');
  log('policy) names an aiProfile / entityAi profileId outside the built-in intent');
  log('profiles (matching `sidecar --content`). Checks it cannot run — module');
  log('resolution needs a booted engine — are reported as unverified, never as passed.');
  log('');
  log('Options:');
  log('  --manifest <path>              also check engineVersion and contentHash from a manifest.json');
  log('                                 (--manifest=<path> is accepted too)');
  log('  --unresolved-ai-profile fail|warn');
  log('                                 policy for unresolved aiProfile / entityAi profileIds');
  log('                                 (default: fail; warn emits stderr lines and exits 0)');
  log('  --no-gate                      structural validation only (pre-C1 behaviour)');
  log('  --json                         print one JSON object {ok, errors, advisories, checks, ...}');
  log('  --ascii, --plain               emit 7-bit ASCII glyphs (also ASCII_ONLY=1 or TERM=dumb)');
  log('  --help, -h                     show this help');
  log('');
  log('Example:');
  log('  ai-rpg-engine validate ./content/content-pack.json --manifest ./content/manifest.json');
}

const VALIDATE_VALUE_FLAGS = new Set(['--manifest', '--unresolved-ai-profile']);

/**
 * Run the validate command. Returns the process exit code (0 = valid, 1 = errors or a
 * usage problem). Pure with respect to its inputs aside from the injected logger.
 */
export function runValidate(args: string[], deps: ValidateDeps = defaultDeps): number {
  // Scan left-to-right FIRST so every value slot of --manifest / --unresolved-ai-profile
  // is skipped by boolean/unknown/positional scans and duplicates are rejected (F-129826b9).
  const valueSlots = new Set<number>();
  const seenValueFlags = new Set<string>();
  let duplicateFlag: string | undefined;
  for (let i = 0; i < args.length; i++) {
    if (valueSlots.has(i)) continue;
    const arg = args[i];
    const eqIdx = arg.indexOf('=');
    const flagName = eqIdx >= 0 ? arg.slice(0, eqIdx) : arg;
    if (VALIDATE_VALUE_FLAGS.has(flagName)) {
      if (seenValueFlags.has(flagName) && duplicateFlag === undefined) {
        duplicateFlag = flagName;
      }
      seenValueFlags.add(flagName);
      if (eqIdx < 0 && i + 1 < args.length) {
        const next = args[i + 1];
        const nextEqIdx = next.indexOf('=');
        const nextFlag = nextEqIdx >= 0 ? next.slice(0, nextEqIdx) : next;
        if (!VALIDATE_VALUE_FLAGS.has(nextFlag)) {
          valueSlots.add(i + 1);
        }
      }
    }
  }

  const hasBooleanFlag = (flag: string): boolean =>
    args.some((arg, i) => !valueSlots.has(i) && arg === flag);
  const jsonFlag = parseJsonFlag(args, valueSlots);
  const json = jsonFlag.ok && jsonFlag.json;
  const forceAscii = hasBooleanFlag('--ascii') || hasBooleanFlag('--plain');
  const glyphOpts = forceAscii ? { ascii: true } : undefined;
  const g = glyphsFor(glyphOpts);
  const sanitizeHuman = (msg: string) =>
    applyGlyphPunctuation(sanitizeDiagnosticText(msg, 1024), glyphOpts);
  const log = json ? deps.log : (msg: string) => deps.log(sanitizeHuman(msg));
  const error = (msg: string) => deps.error(sanitizeHuman(msg));

  if (hasBooleanFlag('--help') || hasBooleanFlag('-h')) {
    printValidateHelp(log);
    return 0;
  }

  if (!jsonFlag.ok) {
    error(`${g.errorMark} [VALIDATE_UNKNOWN_FLAG] Unknown flag "${jsonFlag.token}".`);
    error('  Hint: --json is a boolean flag and does not take a value.');
    printValidateHelp(error);
    return 1;
  }

  if (duplicateFlag !== undefined) {
    if (json) {
      log(JSON.stringify({
        ok: false,
        errors: [{ path: 'args', message: `[VALIDATE_DUPLICATE_FLAG] Duplicate flag "${duplicateFlag}".` }],
        advisories: [],
      }));
      return 1;
    }
    error(`${g.errorMark} [VALIDATE_DUPLICATE_FLAG] Duplicate flag "${duplicateFlag}".`);
    error(`  Hint: pass ${duplicateFlag} at most once.`);
    return 1;
  }

  // --manifest takes a value (space form AND equals form), so it must not be
  // mistaken for the pack path. Present-but-empty `--manifest=` is a missing
  // path, not an absent flag — otherwise engine-version/content-hash skip as
  // 'not verified' and a structurally valid pack still prints ✓ Content valid.
  const manifest = readFlag(args, '--manifest');
  const manifestPath = manifest.raw;
  if (manifest.present && (manifestPath === undefined || manifestPath.trim() === '' || manifestPath.startsWith('-'))) {
    if (json) {
      log(JSON.stringify({
        ok: false,
        errors: [{ path: 'args', message: '[VALIDATE_MANIFEST_MISSING] --manifest needs a path.' }],
        advisories: [],
      }));
      return 1;
    }
    error(`${g.errorMark} [VALIDATE_MANIFEST_MISSING] --manifest needs a path.`);
    error('  Hint: ai-rpg-engine validate ./content-pack.json --manifest ./manifest.json');
    return 1;
  }

  const unresolvedAiProfileFlag = readFlag(args, '--unresolved-ai-profile');
  let unresolvedAiProfilePolicy: 'fail' | 'warn' = 'fail';
  if (unresolvedAiProfileFlag.present) {
    const rawPolicy = unresolvedAiProfileFlag.raw;
    if (rawPolicy !== 'fail' && rawPolicy !== 'warn') {
      if (json) {
        log(JSON.stringify({
          ok: false,
          errors: [{
            path: 'args',
            message: `[VALIDATE_INVALID_UNRESOLVED_AI_PROFILE] --unresolved-ai-profile must be "fail" or "warn", got "${rawPolicy ?? '(missing)'}".`,
          }],
          advisories: [],
        }));
        return 1;
      }
      error(
        `${g.errorMark} [VALIDATE_INVALID_UNRESOLVED_AI_PROFILE] --unresolved-ai-profile must be "fail" or "warn", got "${rawPolicy ?? '(missing)'}".`,
      );
      error('  Hint: pass --unresolved-ai-profile fail (default) or --unresolved-ai-profile warn.');
      error('');
      printValidateHelp(error);
      return 1;
    }
    unresolvedAiProfilePolicy = rawPolicy;
  }

  // Reject unknown flags before inspecting positionals (F-a03e7911)
  for (let i = 0; i < args.length; i++) {
    if (valueSlots.has(i)) continue;
    const arg = args[i];
    if (!arg.startsWith('-')) continue;
    if (
      arg === '--manifest' ||
      arg.startsWith('--manifest=') ||
      arg === '--unresolved-ai-profile' ||
      arg.startsWith('--unresolved-ai-profile=') ||
      arg === '--no-gate' ||
      arg === '--json' ||
      arg === '--ascii' ||
      arg === '--plain' ||
      arg === '--help' ||
      arg === '-h'
    ) {
      continue;
    }
    if (json) {
      log(JSON.stringify({
        ok: false,
        errors: [{ path: 'args', message: `[VALIDATE_UNKNOWN_FLAG] Unknown flag "${arg}".` }],
        advisories: [],
      }));
      return 1;
    }
    error(`${g.errorMark} [VALIDATE_UNKNOWN_FLAG] Unknown flag "${arg}".`);
    printValidateHelp(error);
    return 1;
  }

  // Skip space-form value slots so flag values are not mistaken for the pack path.
  const positional = args.filter((a, i) => !a.startsWith('-') && !valueSlots.has(i));
  const file = positional[0];
  if (!file) {
    if (json) {
      log(JSON.stringify({
        ok: false,
        errors: [{ path: 'args', message: '[VALIDATE_FILE_MISSING] Missing <file.json>.' }],
        advisories: [],
      }));
      return 1;
    }
    error(`${g.errorMark} [VALIDATE_FILE_MISSING] Missing <file.json>.`);
    error('  Hint: provide a path to a JSON content pack, e.g. ai-rpg-engine validate ./content/zones.json');
    printValidateHelp(error);
    return 1;
  }
  if (positional.length > 1) {
    if (json) {
      log(JSON.stringify({
        ok: false,
        errors: [{ path: 'args', message: `[VALIDATE_UNEXPECTED_ARG] Unexpected extra argument "${positional[1]}".` }],
        advisories: [],
      }));
      return 1;
    }
    error(`${g.errorMark} [VALIDATE_UNEXPECTED_ARG] Unexpected extra argument "${positional[1]}".`);
    printValidateHelp(error);
    return 1;
  }

  const result = loadContentFromFile(file);
  const skipGate = hasBooleanFlag('--no-gate');
  const fileFailed = result.errors.some((e) => e.path === 'file');
  const profileIssues =
    skipGate || fileFailed
      ? []
      : checkUnresolvedAiProfiles(result.pack, { profiles: BUILTIN_INTENT_PROFILES });
  const profileErrors = unresolvedAiProfilePolicy === 'fail' ? profileIssues : [];
  const profileWarnings = unresolvedAiProfilePolicy === 'warn' ? profileIssues : [];

  for (const w of profileWarnings) {
    error(`${g.warningMark} [${w.code}] ${w.path}: ${w.message}`);
  }

  if (json) {
    const errors = [...result.errors, ...profileErrors];
    const advisories = [...result.advisories];
    let checks: ReturnType<typeof runLoadGate>['checks'] | undefined;
    let keyLedger: KeyLedgerEntry[] | undefined;
    if (!fileFailed && !skipGate) {
      const ctx: GateContext = { engineVersion: ENGINE_VERSION };
      if (manifestPath !== undefined) {
        const man = readBoundedManifestFile(manifestPath);
        if (!man.ok) {
          log(JSON.stringify({
            ok: false,
            errors: [
              ...errors,
              {
                path: 'gate.manifest',
                message: man.notObject
                  ? `"${manifestPath}" is not a JSON object.`
                  : `could not read "${manifestPath}": ${man.reason}`,
              },
            ],
            advisories,
            file,
          }));
          return 1;
        }
        ctx.manifest = man.manifest;
      }
      const gate = runLoadGate(result.pack, ctx);
      checks = gate.checks;
      errors.push(...gate.errors);
      advisories.push(...gate.advisories);
      if (errors.length === 0) {
        keyLedger = probeContentPackKeyLedger(result.pack);
      }
    }
    log(JSON.stringify({
      ok: errors.length === 0,
      errors,
      advisories,
      ...(profileWarnings.length > 0 ? { warnings: profileWarnings } : {}),
      ...(checks ? { checks } : {}),
      ...(keyLedger ? { keyLedger } : {}),
      summary: result.summary,
      file,
    }));
    return errors.length === 0 ? 0 : 1;
  }

  const combinedErrors = [...result.errors, ...profileErrors];

  // --- Errors (block; nonzero exit) ---
  if (combinedErrors.length > 0) {
    error(`${g.errorMark} Content invalid ${g.emDash} ${combinedErrors.length} error${combinedErrors.length === 1 ? '' : 's'} in ${file}:`);
    for (const e of combinedErrors) {
      // The validators embed the actionable hint inside `message` (e.g. "… — fix the id"),
      // so `<path>: <message>` already carries path + message + hint.
      error(`  ${g.errorMark} ${e.path}: ${e.message}`);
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

  // --- The load gate (C1/P2) ---
  // Structural validity is not loadability. C0's whole headline is that a pack
  // stamped for a two-major-old engine, carrying five keys nothing declares,
  // passed this command clean and exited 0.
  let humanKeyLedger: KeyLedgerEntry[] | undefined;
  if (result.errors.length === 0 && !skipGate) {
    const ctx: GateContext = { engineVersion: ENGINE_VERSION };
    if (manifestPath !== undefined) {
      const man = readBoundedManifestFile(manifestPath);
      if (!man.ok) {
        error(
          man.notObject
            ? `${g.errorMark} gate.manifest: "${manifestPath}" is not a JSON object.`
            : `${g.errorMark} gate.manifest: could not read "${manifestPath}": ${man.reason}`,
        );
        if (!man.notObject) {
          error('  Hint: point --manifest at the manifest.json the exporter wrote next to the content pack.');
        }
        return 1;
      }
      ctx.manifest = man.manifest;
    }

    const gate = runLoadGate(result.pack, ctx);
    if (!gate.ok) {
      error('');
      for (const line of gate.report.split('\n')) error(line);
      return 1;
    }
    if (combinedErrors.length > 0) {
      return 1;
    }
    // Unverified checks are stated, never implied to have passed.
    for (const c of gate.checks) {
      if (c.skipped) log(`  ${g.warningMark} gate.${c.check}: not verified ${g.emDash} ${c.skipped}.`);
    }
    for (const a of gate.advisories) {
      if (!a.path.startsWith('gate.')) continue;
      log(`  ${g.warningMark} ${a.path}: ${a.message}`);
    }
    humanKeyLedger = probeContentPackKeyLedger(result.pack);
  }

  if (combinedErrors.length > 0) {
    return 1;
  }

  // Clean (errors === 0). Report the positive summary from the loader.
  log(`${g.okMark} Content valid: ${file}`);
  log(`  ${result.summary}`);
  if (humanKeyLedger && humanKeyLedger.length > 0) {
    const countsByTier = new Map<string, number>();
    for (const entry of humanKeyLedger) {
      countsByTier.set(entry.tier, (countsByTier.get(entry.tier) ?? 0) + 1);
    }
    const tierSummary = [...countsByTier.entries()]
      .map(([tier, count]) => `${count} ${tier}`)
      .join(', ');
    log(`  Key ledger: ${tierSummary}`);
  }
  if (result.advisories.length > 0) {
    log(`  (${result.advisories.length} advisory note${result.advisories.length === 1 ? '' : 's'} above ${g.emDash} review when convenient.)`);
  }
  return 0;
}
