// scaffold — write a minimal VALID content stub for an author to fill in.
//
// `ai-rpg-engine scaffold <kind> <name>` produces a JSON content pack containing one
// stub of the requested kind. "Valid" is the load-bearing contract: every stub passes
// `ai-rpg-engine validate` (it round-trips through loadContent + validateGameContent
// with zero errors). It reuses create-starter's safe-write discipline — name
// validation, refuse-overwrite-without-force, structured errors — so the two scaffolders
// behave consistently.
//
// Determinism: the output is a pure function of (kind, name). No clock, no RNG, no
// network — JSON.stringify with a fixed 2-space indent yields byte-identical bytes.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { sanitizeDiagnosticText } from '@ai-rpg-engine/content-schema';
import { applyGlyphPunctuation, glyphsFor } from '@ai-rpg-engine/terminal-ui';

/** The eight content kinds the CLI advertises in its metadata + help. */
export const SCAFFOLD_KINDS = ['ability', 'zone', 'quest', 'status', 'dialogue', 'entity', 'item', 'hazard'] as const;
export type ScaffoldKind = (typeof SCAFFOLD_KINDS)[number];

export interface ScaffoldOptions {
  kind: ScaffoldKind;
  name: string;
  /** Explicit output path. Defaults to `<name>.json` in the current working directory. */
  outFile?: string;
  /** Overwrite an existing file. Without this, an existing target is refused. */
  force?: boolean;
}

/**
 * The same name rule create-starter enforces (CLI-003): a run of lowercase-alphanumeric
 * segments separated by single hyphens. No leading/trailing/consecutive hyphens, no
 * uppercase, no leading digit. Keeping the rule identical means an author who learned it
 * for `create-starter` already knows it here. (Duplicated rather than imported because
 * create-starter.ts is owned by another concern and inlines the regex; the contract is
 * pinned by tests in both files.)
 */
function assertValidName(name: string): void {
  if (!/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(name)) {
    throw new Error(
      `Invalid content name "${name}". Use lowercase letters and numbers in hyphen-separated segments (e.g. "fire-bolt"). No leading, trailing, or consecutive hyphens, and no leading digit.`,
    );
  }
}

/**
 * Turn a hyphenated id into a human Title Case display name, e.g.
 * "fire-bolt" → "Fire Bolt". Used only for the `name` field of stubs.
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
 * Build the content-pack object for one stub. Each stub is the MINIMAL shape that passes
 * the corresponding content-schema validator AND validateGameContent's cross-reference
 * pass — so a freshly scaffolded file validates clean before the author touches it.
 *
 * Returns a ContentPack-shaped plain object (a record keyed by the relevant collection).
 */
export function buildStub(kind: ScaffoldKind, name: string): Record<string, unknown> {
  const display = titleCase(name);

  switch (kind) {
    case 'ability':
      // AbilityDefinition requires id/name/verb/tags/target/effects. effects is a
      // required array; one no-op "log" effect keeps it valid and shows the author the
      // shape. target uses the simplest scope ('self').
      return {
        abilities: [
          {
            id: name,
            name: display,
            verb: 'cast',
            tags: ['ability'],
            target: { type: 'self' },
            effects: [
              { type: 'log', params: { message: `${display} resolves.` } },
            ],
            cooldown: 0,
          },
        ],
      };

    case 'zone':
      // ZoneDefinition requires only id + name. neighbors left empty so the cross-ref
      // pass has nothing dangling to flag.
      return {
        zones: [
          {
            id: name,
            name: display,
            tags: ['zone'],
            neighbors: [],
            description: [{ text: `${display} — describe this zone.` }],
          },
        ],
      };

    case 'quest':
      // QuestDefinition requires id/name/stages[]. A single self-contained stage with no
      // nextStage/failStage keeps cross-references clean.
      return {
        quests: [
          {
            id: name,
            name: display,
            stages: [
              {
                id: 'start',
                name: 'Begin',
                description: `The first stage of ${display}.`,
                objectives: ['Describe the objective here.'],
              },
            ],
          },
        ],
      };

    case 'status':
      // StatusDefinition requires id/name/tags[]/stacking. 'refresh' is the safest
      // default stacking policy for an authored stub.
      return {
        statuses: [
          {
            id: name,
            name: display,
            tags: ['status'],
            stacking: 'refresh',
            duration: { type: 'ticks', value: 3 },
          },
        ],
      };

    case 'dialogue': {
      // DialogueDefinition requires id/speakers[]/entryNodeId/nodes{}. The entry node
      // must exist and every node must be reachable (reachability is advisory, but we
      // make the stub clean anyway). Crucially, validateRefs flags any speaker that is
      // not a known ENTITY — so the stub also ships the speaker entity, making the pack
      // self-consistent and validate-clean out of the box.
      const speakerId = `${name}-speaker`;
      return {
        entities: [
          { id: speakerId, type: 'npc', name: titleCase(speakerId) },
        ],
        dialogues: [
          {
            id: name,
            speakers: [speakerId],
            entryNodeId: 'start',
            nodes: {
              start: {
                id: 'start',
                speaker: speakerId,
                text: 'Replace this with the opening line.',
                choices: [
                  { id: 'continue', text: 'Continue.', nextNodeId: 'end' },
                ],
              },
              end: {
                id: 'end',
                speaker: speakerId,
                text: 'Replace this with the closing line.',
              },
            },
          },
        ],
      };
    }

    case 'entity':
      // EntityBlueprint requires id/type/name. npc is the author-facing default;
      // no inventory/status refs so the cross-ref pass stays clean.
      return {
        entities: [
          { id: name, type: 'npc', name: display, tags: ['entity'] },
        ],
      };

    case 'item':
      // ItemDefinition requires a non-empty string id. name is optional but
      // shown so the author sees the display field.
      return {
        items: [
          { id: name, name: display },
        ],
      };

    case 'hazard':
      // HazardDefinition requires id/trigger and an effects array of objects.
      // One empty-shape damage effect shows the author the record without
      // introducing zone.hazardRefs that would need a matching zone.
      return {
        hazardDefinitions: [
          {
            id: name,
            name: display,
            trigger: 'on-enter',
            effects: [{ kind: 'damage', amount: 0 }],
          },
        ],
      };

    default: {
      // Exhaustiveness guard — unreachable if SCAFFOLD_KINDS and the switch stay in sync.
      const never: never = kind;
      throw new Error(`unknown content kind "${String(never)}"`);
    }
  }
}

/**
 * Write a stub to disk. Returns the path written. Throws structured Errors on a bad
 * kind, a bad name, or an existing file without `force`.
 */
export function scaffoldContent(opts: ScaffoldOptions): string {
  const { kind, name, force = false } = opts;

  // Validate kind first so a typo'd kind fails before touching the filesystem.
  if (!SCAFFOLD_KINDS.includes(kind)) {
    throw new Error(
      `Invalid scaffold kind "${String(kind)}". Must be one of: ${SCAFFOLD_KINDS.join(', ')}.`,
    );
  }

  assertValidName(name);

  const outFile = opts.outFile ?? path.resolve(`${name}.json`);

  // Safe-write: refuse to clobber an existing file unless --force (mirrors create-starter).
  if (fs.existsSync(outFile) && !force) {
    throw new Error(`File already exists: ${outFile}\nUse --force to overwrite.`);
  }

  const pack = buildStub(kind, name);
  // Fixed 2-space indent + trailing newline → deterministic, diff-friendly bytes.
  const json = JSON.stringify(pack, null, 2) + '\n';

  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, json, 'utf-8');

  return outFile;
}

function printScaffoldHelp(out: (msg: string) => void = console.log): void {
  out('Usage: ai-rpg-engine scaffold <kind> <name> [--force] [--out <file>]');
  out('');
  out('Writes a minimal, valid content stub you can fill in.');
  out(`The stub passes "ai-rpg-engine validate" out of the box.`);
  out('');
  out(`Kinds: ${SCAFFOLD_KINDS.join(', ')}`);
  out('');
  out('Options:');
  out('  --force           overwrite an existing target file');
  out('  --out <file>      output file path (--out=<file> accepted too)');
  out('  --ascii, --plain  emit 7-bit ASCII glyphs (also ASCII_ONLY=1 or TERM=dumb)');
  out('  --help, -h        show this help');
  out('');
  out('Examples:');
  out('  ai-rpg-engine scaffold ability fire-bolt');
  out('  ai-rpg-engine scaffold zone harbor-district --out ./content/harbor.json');
  out('  ai-rpg-engine scaffold zone harbor-district --out=./content/harbor.json');
  out('  ai-rpg-engine scaffold status on-fire --force');
  out('  ai-rpg-engine scaffold entity dock-warden');
  out('  ai-rpg-engine scaffold item worn-blade');
  out('  ai-rpg-engine scaffold hazard loose-cobbles');
}

const SCAFFOLD_VALUE_FLAGS = new Set(['--out']);

/**
 * CLI entry point. Parses argv-style args, validates them, prints structured errors, and
 * returns a numeric exit code (0 = success, 1 = error) so main() owns cleanup and exit.
 */
export function runScaffold(args: string[]): number {
  // Scan left-to-right FIRST so every --out value slot is skipped by
  // boolean/unknown/positional scans and duplicates are rejected (F-129826b9).
  const valueSlots = new Set<number>();
  const seenValueFlags = new Set<string>();
  let duplicateFlag: string | undefined;
  for (let i = 0; i < args.length; i++) {
    if (valueSlots.has(i)) continue;
    const arg = args[i];
    const eqIdx = arg.indexOf('=');
    const flagName = eqIdx >= 0 ? arg.slice(0, eqIdx) : arg;
    if (SCAFFOLD_VALUE_FLAGS.has(flagName)) {
      if (seenValueFlags.has(flagName) && duplicateFlag === undefined) {
        duplicateFlag = flagName;
      }
      seenValueFlags.add(flagName);
      if (eqIdx < 0 && i + 1 < args.length) {
        const next = args[i + 1];
        const nextEqIdx = next.indexOf('=');
        const nextFlag = nextEqIdx >= 0 ? next.slice(0, nextEqIdx) : next;
        if (!SCAFFOLD_VALUE_FLAGS.has(nextFlag)) {
          valueSlots.add(i + 1);
        }
      }
    }
  }

  const hasBooleanFlag = (flag: string): boolean =>
    args.some((arg, i) => !valueSlots.has(i) && arg === flag);
  const forceAscii = hasBooleanFlag('--ascii') || hasBooleanFlag('--plain');
  const glyphOpts = forceAscii ? { ascii: true } : undefined;
  const g = glyphsFor(glyphOpts);
  const sanitizeHuman = (msg: string) =>
    applyGlyphPunctuation(sanitizeDiagnosticText(msg, 1024), glyphOpts);
  const log = (msg: string) => console.log(sanitizeHuman(msg));
  const error = (msg: string) => console.error(sanitizeHuman(msg));

  if (hasBooleanFlag('--help') || hasBooleanFlag('-h')) {
    printScaffoldHelp(log);
    return 0;
  }

  if (duplicateFlag !== undefined) {
    error(`${g.errorMark} [SCAFFOLD_DUPLICATE_FLAG] Duplicate flag "${duplicateFlag}".`);
    error(`  Hint: pass ${duplicateFlag} at most once.`);
    return 1;
  }

  const force = hasBooleanFlag('--force');

  // Space form (`--out file`) AND equals form (`--out=file`) — same empty-value
  // guard as create-starter's CLI-012.
  const out = readFlag(args, '--out');
  let outFile: string | undefined;
  if (out.present) {
    const rawValue = out.raw;
    if (rawValue === undefined || rawValue.trim().length === 0 || rawValue.startsWith('-')) {
      error(`${g.errorMark} [CLI_OUT_EMPTY] --out was given but its value is empty.`);
      error(`  Hint: pass a target file, e.g. --out ./content/fire.json or --out=./content/fire.json ${g.emDash} or omit --out to write <name>.json.`);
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
    error(`${g.errorMark} [SCAFFOLD_UNKNOWN_FLAG] Unknown flag "${arg}".`);
    printScaffoldHelp(error);
    return 1;
  }

  // Collect positionals (non-flag tokens): <kind> <name>. Skip --out value slots.
  const positionals = args.filter((a, i) => !a.startsWith('-') && !valueSlots.has(i));
  const kind = positionals[0];
  const name = positionals[1];

  if (!kind) {
    error(`${g.errorMark} [SCAFFOLD_KIND_MISSING] Missing <kind>.`);
    error(`  Hint: choose one of: ${SCAFFOLD_KINDS.join(', ')}.`);
    printScaffoldHelp(error);
    return 1;
  }

  if (!SCAFFOLD_KINDS.includes(kind as ScaffoldKind)) {
    error(`${g.errorMark} [SCAFFOLD_KIND_UNKNOWN] Unknown kind "${kind}".`);
    error(`  Hint: choose one of: ${SCAFFOLD_KINDS.join(', ')}.`);
    printScaffoldHelp(error);
    return 1;
  }

  if (!name) {
    error(`${g.errorMark} [SCAFFOLD_NAME_MISSING] Missing <name>.`);
    error('  Hint: provide a lowercase, hyphen-separated id, e.g. "fire-bolt".');
    printScaffoldHelp(error);
    return 1;
  }

  if (positionals.length > 2) {
    error(`${g.errorMark} [SCAFFOLD_UNEXPECTED_ARG] Unexpected extra argument "${positionals[2]}".`);
    printScaffoldHelp(error);
    return 1;
  }

  try {
    const written = scaffoldContent({ kind: kind as ScaffoldKind, name, outFile, force });
    log(`${g.okMark} Scaffolded ${kind} "${name}" ${g.arrow} ${path.relative(process.cwd(), written)}`);
    log('');
    log('Next steps:');
    log(`  1. Edit ${path.relative(process.cwd(), written)} ${g.emDash} fill in the stub.`);
    log(`  2. ai-rpg-engine validate ${path.relative(process.cwd(), written)}`);
    return 0;
  } catch (err) {
    error(`${g.errorMark} ${(err as Error).message}`);
    return 1;
  }
}
