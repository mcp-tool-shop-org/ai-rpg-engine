// CLI wiring — parses argv for `ai` subcommands and dispatches

import { mkdir, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { resolveConfig } from './config.js';
import type { OllamaConfig } from './config.js';
import { createClient, formatModelsReport } from './client.js';
import { explainValidationError } from './commands/explain-validation-error.js';
import { summarizeBeliefTrace } from './commands/summarize-belief-trace.js';
import { createRoom } from './commands/create-room.js';
import { createFaction } from './commands/create-faction.js';
import { createQuest } from './commands/create-quest.js';
import { explainLint } from './commands/explain-lint.js';
import { createDistrict } from './commands/create-district.js';
import { explainBeliefDivergence } from './commands/explain-belief-divergence.js';
import { createLocationPack } from './commands/create-location-pack.js';
import { createEncounterPack } from './commands/create-encounter-pack.js';
import { createDialogue } from './commands/create-dialogue.js';
import { createEntity } from './commands/create-entity.js';
import { createAbility } from './commands/create-ability.js';
import { createStatus } from './commands/create-status.js';
import { createItem } from './commands/create-item.js';
import { createHazard } from './commands/create-hazard.js';
import { createArchetype } from './commands/create-archetype.js';
import { createBackground } from './commands/create-background.js';
import { createBuildCatalog } from './commands/create-build-catalog.js';
import { createEntityAi } from './commands/create-entity-ai.js';
import { createPlacement, placementYaml, placementRecordId } from './commands/create-placement.js';
import { createEncounterAnchor } from './commands/create-encounter-anchor.js';
import { createProgressionTree } from './commands/create-progression-tree.js';
import { createRuleset } from './commands/create-ruleset.js';
import { createRuleProfile } from './commands/create-rule-profile.js';
import { createItemPlacement, itemPlacementRecordId } from './commands/create-item-placement.js';
import { assembleContentPack, defaultPackWritePath, formatEmitPackReport, packJson } from './commands/emit-pack.js';
import { importSessionArtifacts } from './session-import.js';
import { explainDistrictState } from './commands/explain-district-state.js';
import { explainFactionAlert } from './commands/explain-faction-alert.js';
import { improveContent } from './commands/improve-content.js';
import { expandPack } from './commands/expand-pack.js';
import { critiqueContent } from './commands/critique-content.js';
import { normalizeContent } from './commands/normalize-content.js';
import { diffSummary } from './commands/diff-summary.js';
import { analyzeReplay } from './commands/analyze-replay.js';
import { MAX_REPLAY_JSON_BYTES } from './chat-balance-analyzer.js';
import { explainWhy } from './commands/explain-why.js';
import { suggestNext } from './commands/suggest-next.js';
import { planDistrict } from './commands/plan-district.js';
import { compareReplays } from './commands/compare-replays.js';
import {
  scaffoldAndCritique, compareAndFix, planAndGenerate,
  type MacroProgress, type ScaffoldKind,
} from './macros.js';
import {
  generatePreview, applyConfirmed, undoLastApply, withinRoot, withinRootReal, resolveUnderRoot,
  writeFileNoFollow, formatContentAppliedDetail, formatUndoResultDetail,
} from './apply-preview.js';
import {
  loadSession, saveSession, createSession,
  addThemes, addConstraints, addArtifact, addCritiqueIssues,
  resolveIssue, recordEvent, renderSessionContext, formatSessionStatus,
  formatSessionHistory,
  listSessions, formatSessionList, switchSession, resumeNamedSession,
  endSession, exportSession, artifactBucketForKind, ARTIFACT_KINDS,
} from './session.js';
import { sessionDoctor, formatDoctorReport } from './session-doctor.js';
import type { DesignSession } from './session.js';
import type { GeneratedContentResult } from './validators.js';

type CliFlags = {
  model?: string;
  url?: string;
  format?: string;
  theme?: string;
  ruleset?: string;
  district?: string;
  difficulty?: string;
  goal?: string;
  contentType?: string;
  focus?: string;
  labelBefore?: string;
  labelAfter?: string;
  factions?: string[];
  districts?: string[];
  zones?: string[];
  constraints?: string[];
  themes?: string[];
  question?: string;
  targetType?: string;
  targetId?: string;
  tickRange?: string;
  repair?: boolean;
  confirm?: boolean;
  undo?: boolean;
  validate?: boolean;
  autoExecute?: number;
  kind?: string;
  stdin?: boolean;
  write?: string;
  session?: string;
  placeIn?: string;
  entityId?: string;
  zone?: string;
  enemies?: string[];
  id?: string;
  name?: string;
  item?: string;
};

function requireFlagValue(flag: string, next: string | undefined): string {
  if (next === undefined || next.length === 0) {
    throw new CliError(
      'INVALID_FLAG',
      `Flag "${flag}" requires a value`,
      'Run "ai --help" to see flag usage.',
    );
  }
  if (next.startsWith('--')) {
    throw new CliError(
      'INVALID_FLAG',
      `Flag "${flag}" requires a value (got flag "${next}")`,
      'Run "ai --help" to see flag usage.',
    );
  }
  return next;
}

function parseFlags(args: string[]): { command: string; flags: CliFlags } {
  const command = args[0] ?? '';
  const flags: CliFlags = {};

  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    const next = args[i + 1];

    switch (arg) {
      case '--model': flags.model = requireFlagValue(arg, next); i++; break;
      case '--url': flags.url = requireFlagValue(arg, next); i++; break;
      case '--format': flags.format = requireFlagValue(arg, next); i++; break;
      case '--theme': flags.theme = requireFlagValue(arg, next); i++; break;
      case '--ruleset': flags.ruleset = requireFlagValue(arg, next); i++; break;
      case '--district': flags.district = requireFlagValue(arg, next); i++; break;
      case '--factions': flags.factions = requireFlagValue(arg, next).split(','); i++; break;
      case '--districts': flags.districts = requireFlagValue(arg, next).split(','); i++; break;
      case '--zones': flags.zones = requireFlagValue(arg, next).split(','); i++; break;
      case '--difficulty': flags.difficulty = requireFlagValue(arg, next); i++; break;
      case '--goal': flags.goal = requireFlagValue(arg, next); i++; break;
      case '--content-type': flags.contentType = requireFlagValue(arg, next); i++; break;
      case '--focus': flags.focus = requireFlagValue(arg, next); i++; break;
      case '--label-before': flags.labelBefore = requireFlagValue(arg, next); i++; break;
      case '--label-after': flags.labelAfter = requireFlagValue(arg, next); i++; break;
      case '--constraints': flags.constraints = requireFlagValue(arg, next).split(','); i++; break;
      case '--themes': flags.themes = requireFlagValue(arg, next).split(','); i++; break;
      case '--write': {
        // Bare `--write` (end of argv, or followed by another flag) is the
        // boolean enable used by `ai chat --write`. A path is still consumed
        // for create-*/apply-preview and `ai chat --write <path>` (F-ef949bc5).
        if (next !== undefined && !next.startsWith('-')) {
          flags.write = next;
          i++;
        } else {
          flags.write = '';
        }
        break;
      }
      case '--session': flags.session = requireFlagValue(arg, next); i++; break;
      case '--question': flags.question = requireFlagValue(arg, next); i++; break;
      case '--target-type': flags.targetType = requireFlagValue(arg, next); i++; break;
      case '--target-id': flags.targetId = requireFlagValue(arg, next); i++; break;
      case '--tick-range': flags.tickRange = requireFlagValue(arg, next); i++; break;
      case '--repair': flags.repair = true; break;
      case '--confirm': flags.confirm = true; break;
      case '--undo': flags.undo = true; break;
      case '--validate': flags.validate = true; break;
      case '--auto-execute': {
        // v2.6 audit F-a19d7360 — a non-numeric value (e.g. "abc") used to
        // silently become NaN, which macros.ts's Math.min(Math.max(...))
        // propagates unchanged into a for-loop bound and an Array.slice()
        // end-argument that both treat NaN as 0 — the command quietly ran
        // in plan-only mode with ZERO auto-executed steps and no signal
        // that the flag was rejected rather than intentionally 0. Reject
        // it here instead, matching the CLI's structured error contract.
        const val = requireFlagValue(arg, next);
        const parsed = parseInt(val, 10);
        if (Number.isNaN(parsed)) {
          throw new CliError(
            'INVALID_FLAG',
            `--auto-execute expects a number, got "${val}"`,
            'Use a whole number between 0 and 3, e.g. --auto-execute 2.',
          );
        }
        flags.autoExecute = parsed;
        i++;
        break;
      }
      case '--kind': flags.kind = requireFlagValue(arg, next); i++; break;
      case '--stdin': flags.stdin = true; break;
      case '--place-in': flags.placeIn = requireFlagValue(arg, next); i++; break;
      case '--entity-id': flags.entityId = requireFlagValue(arg, next); i++; break;
      case '--zone': flags.zone = requireFlagValue(arg, next); i++; break;
      case '--enemies': flags.enemies = requireFlagValue(arg, next).split(','); i++; break;
      case '--id': flags.id = requireFlagValue(arg, next); i++; break;
      case '--name': flags.name = requireFlagValue(arg, next); i++; break;
      case '--item': flags.item = requireFlagValue(arg, next); i++; break;
      default: {
        if (arg.startsWith('--') || /^-[a-zA-Z]/.test(arg)) {
          throw new CliError(
            'INVALID_FLAG',
            `Unknown flag "${arg}"`,
            'Run "ai --help" to list valid flags and commands.',
          );
        }
        break;
      }
    }
  }

  return { command, flags };
}

function buildConfig(flags: CliFlags): OllamaConfig {
  return resolveConfig({
    model: flags.model,
    baseUrl: flags.url,
  });
}

/**
 * Emit command output — stdout by default, or to a file with `--write`.
 *
 * The `--write` branch lands AI-generated output on disk, so it obeys the same
 * project-root sandbox as apply-preview/applyConfirmed (v2.5 audit A2): a
 * target that escapes `projectRoot` is rejected with a structured error and
 * exit code 1, and nothing is written. Exported for tests.
 */
export async function emit(
  text: string,
  writePath: string | undefined,
  projectRoot: string = process.cwd(),
): Promise<void> {
  if (writePath) {
    const resolved = resolveUnderRoot(writePath, projectRoot);
    if (!(await withinRootReal(resolved, projectRoot))) {
      console.error(`Error: --write target escapes the project root (${resolved})`);
      console.error(`Writes are sandboxed to ${resolve(projectRoot)}. Choose a path inside the project.`);
      process.exit(1);
    }
    await mkdir(dirname(resolved), { recursive: true });
    await writeFileNoFollow(resolved, text, projectRoot, '--write target');
    console.error(`Wrote ${resolved}`);
  } else {
    console.log(text);
  }
}

/**
 * Structured CLI failure — the code/message/hint shape (v2.5 audit PA-2/PA-4).
 * Command flows throw this instead of printing + exiting inline so the
 * top-level catch in {@link runCli} renders exactly one structured error.
 */
class CliError extends Error {
  readonly code: string;
  readonly hint?: string;
  constructor(code: string, message: string, hint?: string) {
    super(message);
    this.name = 'CliError';
    this.code = code;
    this.hint = hint;
  }
}

async function readStdin(byteCap = MAX_REPLAY_JSON_BYTES): Promise<string> {
  const chunks: Buffer[] = [];
  let received = 0;
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    received += buf.byteLength;
    if (received > byteCap) {
      throw new CliError(
        'BUDGET_EXCEEDED',
        `stdin exceeds the ${byteCap} byte budget (${received} bytes so far)`,
        'Pipe a smaller payload. The CLI refuses to JSON.parse or prompt-inject past this cap.',
      );
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf-8');
}

/**
 * v2.5 audit PA-4: `--validate` turns generation-time schema validation into a
 * hard gate — invalid content is neither printed nor written (structured
 * INVALID_CONTENT error, exit code 1). Without the flag, the honest default
 * stands: drafts are emitted with warnings and validated strictly at engine
 * load.
 */
function enforceValidationGate(
  kind: string,
  validation: GeneratedContentResult,
  enabled: boolean | undefined,
): void {
  if (!enabled || validation.valid) return;
  const errors = validation.validation.errors;
  const list = errors.map((e) => `  ${e.path}: ${e.message}`).join('\n');
  throw new CliError(
    'INVALID_CONTENT',
    `generated ${kind} failed schema validation (${errors.length} error(s)):\n${list}`,
    'Nothing was emitted or written. Re-run without --validate to inspect the draft, '
    + 'tighten --theme/--constraints, or use --repair for an automatic fix attempt. '
    + 'Pipe the errors to "ai explain-validation-error" for a plain-English fix guide.',
  );
}

/**
 * Read this package's version from package.json (v2.6 Stage C F-8d5c2ea9).
 * The help banner used to hardcode 'v1.0.0' against a 2.x package — a
 * trust-eroding mismatch that only recurs with every release. Resolved
 * relative to this module (src/ and dist/ both sit one level below
 * package.json), with a safe fallback so a packaging anomaly can never
 * crash `--help`.
 */
async function packageVersion(): Promise<string> {
  try {
    const raw = await readFile(new URL('../package.json', import.meta.url), 'utf-8');
    const pkg = JSON.parse(raw) as { version?: string };
    return typeof pkg.version === 'string' ? pkg.version : '(unknown)';
  } catch {
    return '(unknown)';
  }
}

/** Description column starts at index 34 (`  ` + padEnd(32)). Shared by the
 *  main banner and `ai session` so signatures/copy cannot drift (F-ef949bc5, F-64d4f4b0). */
const HELP_SIG_WIDTH = 32;

const SESSION_COMMANDS: ReadonlyArray<{ signature: string; description: string }> = [
  { signature: 'session start <name>', description: 'Start a named design session' },
  { signature: 'session status', description: 'Show current session state' },
  { signature: 'session list', description: 'List named design sessions' },
  { signature: 'session switch <name>', description: 'Switch to a named session' },
  { signature: 'session export [path]', description: 'Export the active session' },
  { signature: 'session import [path]', description: 'Import pack JSON / YAML ids' },
  { signature: 'session end', description: 'Archive and end the session' },
  { signature: 'session add-theme <text>', description: 'Add a theme to the active session' },
  { signature: 'session add-constraint <text>', description: 'Add a constraint to the active session' },
  { signature: 'session doctor', description: 'Health check the session file' },
  { signature: 'session resolve <code>', description: 'Resolve an open issue by code' },
  { signature: 'session history [limit]', description: 'Show session event timeline' },
];

function helpRow(signature: string, description: string, sigWidth = HELP_SIG_WIDTH): string {
  return `  ${signature.padEnd(sigWidth)}${description}`;
}

/** Exported for tests — `ai session` and the main Session: block share this table. */
export function formatSessionCommandList(heading: string): string {
  const lines = [heading];
  for (const cmd of SESSION_COMMANDS) {
    lines.push(helpRow(cmd.signature, cmd.description));
  }
  return lines.join('\n');
}

const FLAG_SIG_WIDTH = 22;
const FLAG_DESC_COL = 4 + FLAG_SIG_WIDTH;
const FLAG_MAX_COL = 80;

function flagRow(flag: string, description: string): string {
  const prefix = `    ${flag.padEnd(FLAG_SIG_WIDTH)}`;
  const maxDescWidth = FLAG_MAX_COL - FLAG_DESC_COL;
  if (description.length <= maxDescWidth) {
    return `${prefix}${description}`;
  }
  const indent = ' '.repeat(FLAG_DESC_COL);
  const words = description.split(/\s+/);
  const wrapped: string[] = [];
  let line = '';
  for (const word of words) {
    if (!line) {
      line = word;
    } else if (line.length + 1 + word.length <= maxDescWidth) {
      line += ` ${word}`;
    } else {
      wrapped.push(line);
      line = word;
    }
  }
  if (line) wrapped.push(line);
  return wrapped.map((chunk, idx) => `${idx === 0 ? prefix : indent}${chunk}`).join('\n');
}

/** Exported for tests (F-ef949bc5). */
export function formatCliHelp(version: string): string {
  const lines: string[] = [
    `@ai-rpg-engine/ollama v${version}`,
    '',
    'Usage: ai <command> [flags]',
    '',
    formatSessionCommandList('Session:'),
    '',
    'Scaffold:',
    helpRow('create-room', 'Generate a room definition'),
    helpRow('create-faction', 'Generate a faction configuration'),
    helpRow('create-quest', 'Generate a quest definition'),
    helpRow('create-district', 'Generate a district configuration'),
    helpRow('create-location-pack', 'Generate district + rooms bundle'),
    helpRow('create-encounter-pack', 'Generate room + entities + quest bundle'),
    helpRow('create-dialogue', 'Generate a dialogue tree'),
    helpRow('create-entity', 'Generate an entity blueprint'),
    helpRow('create-ability', 'Generate an ability definition'),
    helpRow('create-status', 'Generate a status definition'),
    helpRow('create-item', 'Generate an item definition'),
    helpRow('create-hazard', 'Generate a hazard definition'),
    helpRow('create-archetype', 'Generate a chargen class'),
    helpRow('create-background', 'Generate a chargen origin'),
    helpRow('create-build-catalog', 'Generate a chargen catalog'),
    helpRow('create-entity-ai', 'Generate an NPC AI overlay'),
    helpRow('create-placement', 'Generate an entity placement'),
    helpRow('create-encounter-anchor', 'Generate a spawn-SET encounter anchor'),
    helpRow('create-progression-tree', 'Generate a chargen progression tree'),
    helpRow('create-ruleset', 'Generate a ruleset (stats/resources/verbs)'),
    helpRow('create-rule-profile', 'Generate a per-archetype combat stat mapping'),
    helpRow('create-item-placement', 'Generate an item-to-entity placement'),
    helpRow('emit-pack', 'Assemble ContentPack JSON from YAML'),
    '',
    'Iterate:',
    helpRow('improve-content', 'Revise content toward a goal (pipe YAML)'),
    helpRow('expand-pack', 'Add content to an existing pack (pipe YAML)'),
    helpRow('critique-content', 'Senior designer review (pipe YAML)'),
    helpRow('normalize-content', 'Clean up style + schema conformance (pipe YAML)'),
    helpRow('diff-summary', 'Explain changes between two versions (pipe JSON)'),
    '',
    'Diagnose:',
    helpRow('explain-validation-error', 'Explain validation errors (pipe JSON)'),
    helpRow('explain-lint', 'Explain lint findings (pipe JSON)'),
    helpRow('explain-belief-divergence', 'Compare two belief traces (pipe JSON)'),
    helpRow('explain-district-state', 'Explain district metrics (pipe JSON)'),
    helpRow('explain-faction-alert', 'Explain faction alert level (pipe JSON)'),
    helpRow('summarize-belief-trace', 'Summarize a belief trace (pipe JSON)'),
    '',
    'Simulate:',
    helpRow('analyze-replay', 'Analyze replay output for design issues (pipe JSON)'),
    helpRow('explain-why', 'Causal explanation for simulation state (pipe JSON)'),
    '',
    'Guide:',
    helpRow('suggest-next', 'Session-aware next-action recommendations'),
    helpRow('plan-district', 'Multi-step district design plan'),
    helpRow('compare-replays', 'Before/after simulation comparison (pipe JSON)'),
    '',
    'Workflow:',
    helpRow('scaffold-and-critique', 'Generate + critique + suggest-next'),
    helpRow('compare-and-fix', 'Compare replays + suggest fixes'),
    helpRow('plan-and-generate', 'Plan district + auto-execute steps + critique'),
    '',
    'Apply:',
    helpRow('apply-preview', 'Preview a file write (pipe content, --write <path>)'),
    helpRow('', 'Add --confirm to actually write'),
    helpRow('', 'Add --undo --write <path> to restore .bak'),
    '',
    'Chat:',
    helpRow('chat [--write]', 'Interactive conversational design assistant'),
    helpRow('', '--write enables transcript save (JSONL)'),
    helpRow('', 'Default: .ai-transcripts/<session>-<date>.jsonl'),
    helpRow('', '--write <path> saves to that path (sandboxed to the project root)'),
    helpRow('models', 'List installed Ollama models'),
    '',
    'Flags (global):',
    flagRow('--model <name>', 'Ollama model (default: qwen2.5-coder)'),
    flagRow('--url <url>', 'Ollama base URL (default: http://localhost:11434)'),
    flagRow('--format <fmt>', 'Output format: plain, forensic, author'),
    flagRow('--stdin', 'Read input from stdin'),
    flagRow('--session <name>', 'Session name (for session start)'),
    '',
    'Flags (create-* / scaffold):',
    flagRow('--theme <text>', 'Theme for content generation'),
    flagRow('--themes <texts>', 'Comma-separated themes (for session start)'),
    flagRow('--ruleset <id>', 'Ruleset ID for context'),
    flagRow('--district <id>', 'District ID for context'),
    flagRow('--factions <ids>', 'Comma-separated faction IDs'),
    flagRow('--districts <ids>', 'Comma-separated district IDs'),
    flagRow('--zones <ids>', 'Comma-separated existing zone IDs'),
    flagRow('--constraints <c>', 'Comma-separated constraints'),
    flagRow('--difficulty <level>', 'Encounter difficulty hint'),
    flagRow('--kind <type>', 'Scaffold kind: room, faction, district, quest, pack, dialogue, entity, ability, status, item, hazard, archetype, background, build-catalog, entity-ai, placement, encounter-anchor, progression-tree, ruleset, rule-profile, item-placement'),
    flagRow('--repair', 'Attempt to fix invalid generated content'),
    flagRow('--validate', 'Refuse to emit/write create-* content that fails schema validation'),
    flagRow('--write <path>', 'Write generated output to file instead of stdout (sandboxed)'),
    flagRow('--place-in <zone>', 'create-entity: also emit a placement into this zone'),
    flagRow('--entity-id <id>', 'create-entity-ai / create-placement / create-item-placement: bind to this entity'),
    flagRow('--zone <id>', 'create-encounter-anchor: zoneId to roll the spawn SET in'),
    flagRow('--enemies <ids>', 'create-encounter-anchor: comma-separated enemy entity ids'),
    flagRow('--id <id>', 'emit-pack: pack.meta.id overlay; create-rule-profile: ruleProfiles registry key'),
    flagRow('--name <name>', 'emit-pack: pack.meta.name overlay'),
    flagRow('--item <id>', 'create-item-placement: itemId to place onto --entity-id'),
    '',
    'Flags (iterate / diagnose / simulate / guide):',
    flagRow('--goal <text>', 'Improvement/expansion goal'),
    flagRow('--content-type <t>', 'Content type hint (room, district, quest, etc.)'),
    flagRow('--focus <text>', 'Focus area for critique/analysis'),
    flagRow('--question <text>', 'Question for explain-why'),
    flagRow('--target-type <t>', 'Target kind for explain-why (entity, faction, district)'),
    flagRow('--target-id <id>', 'Target ID for explain-why'),
    flagRow('--tick-range <r>', 'Tick range for analyze-replay (e.g. "0-50")'),
    flagRow('--label-before <t>', 'Label for "before" version in diff'),
    flagRow('--label-after <t>', 'Label for "after" version in diff'),
    '',
    'Flags (workflow):',
    flagRow('--auto-execute <n>', 'Plan-and-generate: steps to auto-execute (1-3, default 1)'),
    flagRow('--kind <type>', 'Scaffold kind for scaffold-and-critique / plan-and-generate'),
    flagRow('--write <path>', 'Write generated output to file instead of stdout (sandboxed)'),
    '',
    'Flags (apply-preview):',
    flagRow('--write <path>', 'Target path for the preview/write (sandboxed to the project root)'),
    flagRow('--confirm', 'Confirm apply-preview (actually write the file)'),
    flagRow('--undo', 'Restore target from sibling .bak (or last content_applied backup)'),
    flagRow('--content-type <t>', 'Content type hint (room, district, quest, etc.)'),
    '',
    'Flags (chat):',
    flagRow('--write', 'Enable transcript save to .ai-transcripts/<session>-<date>.jsonl'),
    flagRow('--write <path>', 'Save transcript JSONL to <path> (sandboxed to the project root)'),
  ];
  return lines.join('\n');
}

/** Print validation warnings for an emitted-anyway draft (stderr, advisory). */
function printValidationWarnings(validation: GeneratedContentResult): void {
  if (validation.valid) return;
  console.error('\n--- Validation warnings ---');
  for (const err of validation.validation.errors) {
    console.error(`  ${err.path}: ${err.message}`);
  }
  console.error('(Drafts are validated strictly at engine load; add --validate to refuse invalid output here.'
    + ' For a plain-English fix guide, pipe the errors to "ai explain-validation-error".)');
}

/** Print repair outcome (including a failed repair pass) before the validate gate. */
function printGenerationNotes(result: {
  repairNote?: string;
  validation: GeneratedContentResult;
}): void {
  if (result.repairNote) {
    console.error(result.repairNote);
  } else if (!result.validation.valid) {
    console.error('Generated on first pass (has validation warnings).');
  }
}

/**
 * CLI entry point. Never lets a raw stack escape (v2.5 audit PA-2): structured
 * errors (anything carrying a string `code` — CliError, SessionLoadError)
 * render as `Error [CODE]: message` + `Hint:`, anything else as
 * `Error [UNEXPECTED]`. Failures set `process.exitCode = 1` rather than
 * calling `process.exit()`, so stdio flushes and embedders keep control.
 */
export async function runCli(args: string[]): Promise<void> {
  try {
    await runCliInner(args);
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    const hint = (err as { hint?: unknown } | null)?.hint;
    if (err instanceof Error && typeof code === 'string') {
      console.error(`Error [${code}]: ${err.message}`);
      if (typeof hint === 'string' && hint.length > 0) console.error(`Hint: ${hint}`);
    } else {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`Error [UNEXPECTED]: ${message}`);
      console.error('Hint: this looks like a bug in the ai CLI — please report it: https://github.com/mcp-tool-shop-org/ai-rpg-engine/issues');
    }
    process.exitCode = 1;
  }
}

async function runCliInner(args: string[]): Promise<void> {
  const { command, flags } = parseFlags(args);
  const projectRoot = process.cwd();

  // --- Session subcommands (no client needed) ---
  if (command === 'session') {
    const sub = args[1] ?? '';
    switch (sub) {
      case 'start': {
        const name = args[2] ?? flags.session ?? 'untitled';
        const existing = await loadSession(projectRoot);
        if (existing) {
          console.error(`Session "${existing.name}" already active. End it first with: ai session end`);
          process.exit(1);
        }
        const resumed = await resumeNamedSession(projectRoot, name);
        if (resumed) {
          console.log(`Resumed session "${resumed.name}".`);
          return;
        }
        const session = createSession(name);
        if (flags.themes?.length) addThemes(session, flags.themes);
        if (flags.constraints?.length) addConstraints(session, flags.constraints);
        await saveSession(projectRoot, session);
        console.log(`Session "${name}" started.`);
        return;
      }
      case 'list': {
        const slots = await listSessions(projectRoot);
        console.log(formatSessionList(slots));
        return;
      }
      case 'switch': {
        const name = args[2] ?? flags.session;
        if (!name) {
          console.error('Provide a session name to switch to.');
          process.exit(1);
        }
        const switched = await switchSession(projectRoot, name);
        console.log(`Switched to session "${switched.name}".`);
        return;
      }
      case 'export': {
        const dest = (args[2] && !args[2].startsWith('-')) ? args[2] : flags.write;
        const exported = await exportSession(projectRoot, dest);
        if (exported.path) {
          console.log(`Exported session to ${exported.path}`);
        } else {
          console.log(exported.json);
        }
        return;
      }
      case 'import': {
        const pathArg = (args[2] && !args[2].startsWith('-')) ? args[2] : undefined;
        const current = await loadSession(projectRoot);
        const imported = await importSessionArtifacts(projectRoot, current, pathArg);
        await saveSession(projectRoot, imported.session);
        console.log(`Imported ${imported.added} artifact id(s) from ${imported.source}.`);
        return;
      }
      case 'status': {
        const session = await loadSession(projectRoot);
        if (!session) {
          console.log('No active session.');
          return;
        }
        console.log(formatSessionStatus(session));
        return;
      }
      case 'end': {
        const ended = await endSession(projectRoot);
        if (ended.archived) {
          console.log(`Session archived: ${ended.archivePath}`);
        } else {
          console.log('No active session to end.');
        }
        return;
      }
      case 'add-theme': {
        const session = await loadSession(projectRoot);
        if (!session) { console.error('No active session.'); process.exit(1); }
        const newThemes = args.slice(2);
        if (newThemes.length === 0) { console.error('Provide theme(s) to add.'); process.exit(1); }
        addThemes(session, newThemes);
        await saveSession(projectRoot, session);
        console.log(`Themes added: ${newThemes.join(', ')}`);
        return;
      }
      case 'add-constraint': {
        const session = await loadSession(projectRoot);
        if (!session) { console.error('No active session.'); process.exit(1); }
        const newConstraints = args.slice(2);
        if (newConstraints.length === 0) { console.error('Provide constraint(s) to add.'); process.exit(1); }
        addConstraints(session, newConstraints);
        await saveSession(projectRoot, session);
        console.log(`Constraints added: ${newConstraints.join(', ')}`);
        return;
      }
      case 'doctor': {
        const session = await loadSession(projectRoot);
        if (!session) { console.error('No active session.'); process.exit(1); }
        const result = sessionDoctor(session);
        console.log(formatDoctorReport(result));
        process.exit(result.healthy ? 0 : 1);
        return;
      }
      case 'resolve': {
        const session = await loadSession(projectRoot);
        if (!session) { console.error('No active session.'); process.exit(1); }
        const code = args[2];
        if (!code) { console.error('Provide an issue code to resolve (e.g. STRUCT_001).'); process.exit(1); }
        const resolved = resolveIssue(session, code);
        if (!resolved) {
          console.error(`No open issue with code "${code}" found.`);
          process.exit(1);
        }
        await saveSession(projectRoot, session);
        console.log(`Resolved issue: ${code}`);
        return;
      }
      case 'history': {
        let limit = 20;
        const rawLimit = args[2];
        if (rawLimit !== undefined && !rawLimit.startsWith('--') && !/^-[a-zA-Z]/.test(rawLimit)) {
          const parsed = Number(rawLimit);
          if (!/^\d+$/.test(rawLimit) || !Number.isSafeInteger(parsed) || parsed <= 0) {
            throw new CliError(
              'INVALID_FLAG',
              `session history expects a positive integer limit, got "${rawLimit}"`,
              'Example: ai session history 20',
            );
          }
          limit = parsed;
        }
        const session = await loadSession(projectRoot);
        if (!session) { console.error('No active session.'); process.exit(1); }
        console.log(formatSessionHistory(session, limit));
        return;
      }
      case '':
      case 'help':
        console.log(formatSessionCommandList('Session commands:'));
        return;
      default:
        throw new CliError(
          'UNKNOWN_COMMAND',
          `Unknown session subcommand "${sub}"`,
          'Run "ai session help" to list session subcommands.',
        );
    }
  }

  if (command === 'emit-pack') {
    const listingSession = await loadSession(projectRoot);
    const assembled = await assembleContentPack(projectRoot, {
      session: listingSession ? { name: listingSession.name, themes: listingSession.themes } : undefined,
      packId: flags.id,
      packName: flags.name,
    });
    const json = packJson(assembled.pack);
    const writePath = flags.write === undefined
      ? undefined
      : (flags.write.length > 0 ? flags.write : defaultPackWritePath(projectRoot));
    if (writePath && !assembled.load.ok) {
      throw new CliError(
        'INVALID_CONTENT',
        `emit-pack refused --write: loadContent failed (${assembled.load.errors.length} error(s)):\n`
          + assembled.load.errors.map((e) => `  ${e.path}: ${e.message}`).join('\n'),
        'Nothing was written. Fix the YAML, or run without --write to inspect the draft JSON.',
      );
    }
    await emit(json, writePath, projectRoot);
    console.error(formatEmitPackReport(assembled));
    const session = listingSession;
    if (session) {
      recordEvent(session, 'pack_emitted', `emit-pack: ${assembled.load.ok ? 'valid' : 'invalid'} (${assembled.filesRead.length} files)`);
      await saveSession(projectRoot, session);
    }
    if (flags.validate && !assembled.load.ok) {
      throw new CliError(
        'INVALID_CONTENT',
        assembled.load.summary,
        'Re-run without --validate to inspect the draft.',
      );
    }
    return;
  }

  const config = buildConfig(flags);
  const client = createClient(config);

  // Load session context (advisory — null if no session active)
  const session: DesignSession | null = await loadSession(projectRoot);
  const sessionCtx = session ? renderSessionContext(session) : undefined;

  if (session) {
    const n = session.artifacts;
    const counts = ARTIFACT_KINDS
      .map((kind) => n[kind]?.length && `${n[kind].length} ${kind}`)
      .filter(Boolean);
    const openIssues = session.issues.filter(i => i.status === 'open').length;
    const parts = [session.name, ...counts];
    if (openIssues) parts.push(`${openIssues} open issues`);
    console.error(`Using session context: ${parts.join(', ')}.`);
  }

  switch (command) {
    case 'explain-validation-error': {
      let input: string;
      if (flags.stdin || !process.stdin.isTTY) {
        input = await readStdin();
      } else {
        console.error('Pipe validation errors as JSON, or use --stdin');
        process.exit(1);
      }

      let errors: Array<{ path: string; message: string }>;
      try {
        const parsed = JSON.parse(input);
        errors = Array.isArray(parsed) ? parsed : parsed.errors ?? [];
      } catch {
        console.error('Could not parse input as JSON');
        process.exit(1);
      }

      const result = await explainValidationError(client, { errors });
      if (!result.ok) {
        console.error(result.error);
        process.exit(1);
      }
      await emit(result.text, flags.write, projectRoot);
      break;
    }

    case 'summarize-belief-trace': {
      let input: string;
      if (flags.stdin || !process.stdin.isTTY) {
        input = await readStdin();
      } else {
        console.error('Pipe belief trace as JSON, or use --stdin');
        process.exit(1);
      }

      let trace: Record<string, unknown>;
      try {
        trace = JSON.parse(input);
      } catch {
        console.error('Could not parse input as JSON');
        process.exit(1);
      }

      const format = (flags.format === 'forensic' || flags.format === 'author')
        ? flags.format
        : 'plain' as const;

      const result = await summarizeBeliefTrace(client, {
        trace: trace as never,
        format,
      });
      if (!result.ok) {
        console.error(result.error);
        process.exit(1);
      }
      await emit(result.text, flags.write, projectRoot);
      break;
    }

    case 'create-room': {
      const theme = flags.theme;
      if (!theme) {
        console.error('--theme is required');
        process.exit(1);
      }

      const result = await createRoom(client, {
        theme,
        rulesetId: flags.ruleset,
        districtId: flags.district,
        repair: flags.repair,
        sessionContext: sessionCtx,
      });

      if (!result.ok) {
        console.error(result.error);
        process.exit(1);
      }

      printGenerationNotes(result);
      enforceValidationGate('room', result.validation, flags.validate);
      await emit(result.yaml, flags.write, projectRoot);
      printValidationWarnings(result.validation);
      if (session) {
        const idMatch = result.yaml.match(/^id:\s*(\S+)/m);
        if (idMatch) addArtifact(session, 'rooms', idMatch[1]);
        await saveSession(projectRoot, session);
      }
      break;
    }

    case 'create-faction': {
      const theme = flags.theme;
      if (!theme) {
        console.error('--theme is required');
        process.exit(1);
      }

      const result = await createFaction(client, {
        theme,
        rulesetId: flags.ruleset,
        districtIds: flags.districts,
        constraints: flags.constraints,
        repair: flags.repair,
        sessionContext: sessionCtx,
      });

      if (!result.ok) {
        console.error(result.error);
        process.exit(1);
      }

      printGenerationNotes(result);
      enforceValidationGate('faction', result.validation, flags.validate);
      await emit(result.yaml, flags.write, projectRoot);
      printValidationWarnings(result.validation);
      if (session) {
        const idMatch = result.yaml.match(/^id:\s*(\S+)/m);
        if (idMatch) addArtifact(session, 'factions', idMatch[1]);
        await saveSession(projectRoot, session);
      }
      break;
    }

    case 'create-quest': {
      const theme = flags.theme;
      if (!theme) {
        console.error('--theme is required');
        process.exit(1);
      }

      const result = await createQuest(client, {
        theme,
        rulesetId: flags.ruleset,
        factions: flags.factions,
        districts: flags.districts,
        repair: flags.repair,
        sessionContext: sessionCtx,
      });

      if (!result.ok) {
        console.error(result.error);
        process.exit(1);
      }

      printGenerationNotes(result);
      enforceValidationGate('quest', result.validation, flags.validate);
      await emit(result.yaml, flags.write, projectRoot);
      printValidationWarnings(result.validation);
      if (session) {
        const idMatch = result.yaml.match(/^id:\s*(\S+)/m);
        if (idMatch) addArtifact(session, 'quests', idMatch[1]);
        await saveSession(projectRoot, session);
      }
      break;
    }

    case 'explain-lint': {
      let input: string;
      if (flags.stdin || !process.stdin.isTTY) {
        input = await readStdin();
      } else {
        console.error('Pipe lint findings as JSON, or use --stdin');
        process.exit(1);
      }

      let findings: Array<{ path: string; message: string }>;
      try {
        const parsed = JSON.parse(input);
        findings = Array.isArray(parsed) ? parsed : parsed.errors ?? [];
      } catch {
        console.error('Could not parse input as JSON');
        process.exit(1);
      }

      const result = await explainLint(client, { findings });
      if (!result.ok) {
        console.error(result.error);
        process.exit(1);
      }
      await emit(result.text, flags.write, projectRoot);
      break;
    }

    case 'create-district': {
      const theme = flags.theme;
      if (!theme) {
        console.error('--theme is required');
        process.exit(1);
      }

      const result = await createDistrict(client, {
        theme,
        rulesetId: flags.ruleset,
        factions: flags.factions,
        existingZones: flags.zones,
        constraints: flags.constraints,
        repair: flags.repair,
        sessionContext: sessionCtx,
      });

      if (!result.ok) {
        console.error(result.error);
        process.exit(1);
      }

      printGenerationNotes(result);
      enforceValidationGate('district', result.validation, flags.validate);
      await emit(result.yaml, flags.write, projectRoot);
      printValidationWarnings(result.validation);
      if (session) {
        const idMatch = result.yaml.match(/^id:\s*(\S+)/m);
        if (idMatch) addArtifact(session, 'districts', idMatch[1]);
        await saveSession(projectRoot, session);
      }
      break;
    }

    case 'explain-belief-divergence': {
      let input: string;
      if (flags.stdin || !process.stdin.isTTY) {
        input = await readStdin();
      } else {
        console.error('Pipe two belief traces as JSON ({traceA, traceB}), or use --stdin');
        process.exit(1);
      }

      let traceA: Record<string, unknown>;
      let traceB: Record<string, unknown>;
      try {
        const parsed = JSON.parse(input);
        traceA = parsed.traceA;
        traceB = parsed.traceB;
        if (!traceA || !traceB) throw new Error('missing traceA or traceB');
      } catch {
        console.error('Input must be JSON with traceA and traceB fields');
        process.exit(1);
      }

      const result = await explainBeliefDivergence(client, {
        traceA: traceA as never,
        traceB: traceB as never,
      });
      if (!result.ok) {
        console.error(result.error);
        process.exit(1);
      }
      await emit(result.text, flags.write, projectRoot);
      break;
    }

    case 'create-location-pack': {
      const theme = flags.theme;
      if (!theme) {
        console.error('--theme is required');
        process.exit(1);
      }

      const result = await createLocationPack(client, {
        theme,
        rulesetId: flags.ruleset,
        factions: flags.factions,
        constraints: flags.constraints,
        repair: flags.repair,
        sessionContext: sessionCtx,
      });

      if (!result.ok) {
        console.error(result.error);
        process.exit(1);
      }

      printGenerationNotes(result);
      enforceValidationGate('location pack', result.validation, flags.validate);
      await emit(result.yaml, flags.write, projectRoot);
      printValidationWarnings(result.validation);
      if (session) {
        const idMatch = result.yaml.match(/^id:\s*(\S+)/m);
        if (idMatch) addArtifact(session, 'packs', idMatch[1]);
        await saveSession(projectRoot, session);
      }
      break;
    }

    case 'create-encounter-pack': {
      const theme = flags.theme;
      if (!theme) {
        console.error('--theme is required');
        process.exit(1);
      }

      const result = await createEncounterPack(client, {
        theme,
        rulesetId: flags.ruleset,
        districtId: flags.district,
        factions: flags.factions,
        difficulty: flags.difficulty,
        constraints: flags.constraints,
        repair: flags.repair,
        sessionContext: sessionCtx,
      });

      if (!result.ok) {
        console.error(result.error);
        process.exit(1);
      }

      printGenerationNotes(result);
      enforceValidationGate('encounter pack', result.validation, flags.validate);
      await emit(result.yaml, flags.write, projectRoot);
      printValidationWarnings(result.validation);
      if (session) {
        const idMatch = result.yaml.match(/^id:\s*(\S+)/m);
        if (idMatch) addArtifact(session, 'packs', idMatch[1]);
        await saveSession(projectRoot, session);
      }
      break;
    }

    case 'create-dialogue':
    case 'create-entity':
    case 'create-ability':
    case 'create-status':
    case 'create-item':
    case 'create-hazard':
    case 'create-archetype':
    case 'create-background':
    case 'create-build-catalog':
    case 'create-entity-ai':
    case 'create-placement':
    case 'create-encounter-anchor':
    case 'create-progression-tree':
    case 'create-ruleset':
    case 'create-rule-profile':
    case 'create-item-placement': {
      const theme = flags.theme
        ?? (command === 'create-placement' && flags.entityId && flags.placeIn ? 'placement' : undefined)
        ?? (command === 'create-item-placement' && flags.item && flags.entityId ? 'item placement' : undefined);
      if (!theme) {
        console.error('--theme is required');
        process.exit(1);
      }
      const kind = command.replace('create-', '');
      const run = kind === 'dialogue' ? createDialogue
        : kind === 'entity' ? createEntity
        : kind === 'ability' ? createAbility
        : kind === 'status' ? createStatus
        : kind === 'item' ? createItem
        : kind === 'hazard' ? createHazard
        : kind === 'archetype' ? createArchetype
        : kind === 'background' ? createBackground
        : kind === 'build-catalog' ? createBuildCatalog
        : kind === 'entity-ai' ? createEntityAi
        : kind === 'encounter-anchor' ? createEncounterAnchor
        : kind === 'progression-tree' ? createProgressionTree
        : kind === 'ruleset' ? createRuleset
        : kind === 'rule-profile' ? createRuleProfile
        : kind === 'item-placement' ? createItemPlacement
        : createPlacement;
      const result = await run(client, {
        theme,
        rulesetId: flags.ruleset,
        constraints: flags.constraints,
        repair: flags.repair,
        sessionContext: sessionCtx,
        entityId: flags.entityId,
        zoneId: flags.placeIn ?? flags.zone,
        enemies: flags.enemies,
        id: flags.id,
        itemId: flags.item,
      } as never);
      if (!result.ok) {
        console.error(result.error);
        process.exit(1);
      }
      printGenerationNotes(result);
      enforceValidationGate(kind, result.validation, flags.validate);
      await emit(result.yaml, flags.write, projectRoot);
      printValidationWarnings(result.validation);
      if (session) {
        const entityIdMatch = result.yaml.match(/^entityId:\s*(\S+)/m);
        const zoneIdMatch = result.yaml.match(/^zoneId:\s*(\S+)/m);
        const itemIdMatch = result.yaml.match(/^itemId:\s*(\S+)/m);
        const idMatch = result.yaml.match(/^id:\s*(\S+)/m)
          ?? entityIdMatch
          ?? result.yaml.match(/^packId:\s*(\S+)/m)
          ?? result.yaml.match(/^profileId:\s*(\S+)/m);
        if (kind === 'placement' && entityIdMatch && zoneIdMatch) {
          addArtifact(session, 'placements', placementRecordId(entityIdMatch[1], zoneIdMatch[1]));
        } else if (kind === 'item-placement' && itemIdMatch && entityIdMatch) {
          addArtifact(session, 'itemPlacements', itemPlacementRecordId(itemIdMatch[1], entityIdMatch[1]));
        } else if (idMatch) {
          addArtifact(session, artifactBucketForKind(kind), idMatch[1]);
        }
        if (kind === 'entity' && flags.placeIn && idMatch) {
          const recId = placementRecordId(idMatch[1], flags.placeIn);
          addArtifact(session, 'placements', recId);
          if (flags.write) {
            const placePath = flags.write.replace(/(\.ya?ml)?$/i, '.placement.yaml');
            await emit(placementYaml(idMatch[1], flags.placeIn), placePath, projectRoot);
          } else {
            console.error(`Placement: entityId=${idMatch[1]} zoneId=${flags.placeIn}`);
          }
        }
        await saveSession(projectRoot, session);
      } else if (kind === 'entity' && flags.placeIn) {
        const idMatch = result.yaml.match(/^id:\s*(\S+)/m);
        if (idMatch) {
          console.error(`Placement: entityId=${idMatch[1]} zoneId=${flags.placeIn}`);
        }
      }
      break;
    }

    case 'explain-district-state': {
      let input: string;
      if (flags.stdin || !process.stdin.isTTY) {
        input = await readStdin();
      } else {
        console.error('Pipe district state as JSON, or use --stdin');
        process.exit(1);
      }

      let state: Record<string, unknown>;
      try {
        state = JSON.parse(input);
        if (!state.districtId || !state.metrics) throw new Error('missing districtId or metrics');
      } catch {
        console.error('Input must be JSON with districtId and metrics fields');
        process.exit(1);
      }

      const result = await explainDistrictState(client, state as never);
      if (!result.ok) {
        console.error(result.error);
        process.exit(1);
      }
      await emit(result.text, flags.write, projectRoot);
      break;
    }

    case 'explain-faction-alert': {
      let input: string;
      if (flags.stdin || !process.stdin.isTTY) {
        input = await readStdin();
      } else {
        console.error('Pipe faction state as JSON, or use --stdin');
        process.exit(1);
      }

      let state: Record<string, unknown>;
      try {
        state = JSON.parse(input);
        if (!state.factionId || state.alertLevel === undefined) throw new Error('missing factionId or alertLevel');
      } catch {
        console.error('Input must be JSON with factionId, alertLevel, and cohesion fields');
        process.exit(1);
      }

      const result = await explainFactionAlert(client, state as never);
      if (!result.ok) {
        console.error(result.error);
        process.exit(1);
      }
      await emit(result.text, flags.write, projectRoot);
      break;
    }

    case 'improve-content': {
      let input: string;
      if (flags.stdin || !process.stdin.isTTY) {
        input = await readStdin();
      } else {
        console.error('Pipe content YAML via stdin, or use --stdin');
        process.exit(1);
      }

      const goal = flags.goal;
      if (!goal) {
        console.error('--goal is required');
        process.exit(1);
      }

      const result = await improveContent(client, {
        content: input,
        goal,
        contentType: flags.contentType,
        sessionContext: sessionCtx,
      });
      if (!result.ok) {
        console.error(result.error);
        process.exit(1);
      }
      await emit(result.yaml, flags.write, projectRoot);
      break;
    }

    case 'expand-pack': {
      let input: string;
      if (flags.stdin || !process.stdin.isTTY) {
        input = await readStdin();
      } else {
        console.error('Pipe pack YAML via stdin, or use --stdin');
        process.exit(1);
      }

      const goal = flags.goal;
      if (!goal) {
        console.error('--goal is required');
        process.exit(1);
      }

      const result = await expandPack(client, {
        content: input,
        goal,
        constraints: flags.constraints,
        sessionContext: sessionCtx,
      });
      if (!result.ok) {
        console.error(result.error);
        process.exit(1);
      }
      await emit(result.yaml, flags.write, projectRoot);
      break;
    }

    case 'critique-content': {
      let input: string;
      if (flags.stdin || !process.stdin.isTTY) {
        input = await readStdin();
      } else {
        console.error('Pipe content YAML via stdin, or use --stdin');
        process.exit(1);
      }

      const result = await critiqueContent(client, {
        content: input,
        contentType: flags.contentType,
        focus: flags.focus,
        sessionContext: sessionCtx,
      });
      if (!result.ok) {
        console.error(result.error);
        process.exit(1);
      }

      // Prose critique to stdout/write
      await emit(result.text, flags.write, projectRoot);

      // Structured findings to stderr for visibility
      if (result.issues.length > 0) {
        console.error(`\n--- ${result.issues.length} issue(s) found ---`);
        for (const issue of result.issues) {
          console.error(`  [${issue.severity}] ${issue.code}: ${issue.summary}`);
        }
      }
      if (result.suggestions.length > 0) {
        console.error(`\n--- ${result.suggestions.length} suggestion(s) ---`);
        for (const sug of result.suggestions) {
          console.error(`  [${sug.priority}] ${sug.code}: ${sug.action}`);
        }
      }
      if (result.summary) {
        console.error(`\n--- Summary ---\n  ${result.summary}`);
      }
      if (session && result.issues.length > 0) {
        addCritiqueIssues(session, result.issues);
        await saveSession(projectRoot, session);
      }
      break;
    }

    case 'normalize-content': {
      let input: string;
      if (flags.stdin || !process.stdin.isTTY) {
        input = await readStdin();
      } else {
        console.error('Pipe content YAML via stdin, or use --stdin');
        process.exit(1);
      }

      const result = await normalizeContent(client, {
        content: input,
        contentType: flags.contentType,
      });
      if (!result.ok) {
        console.error(result.error);
        process.exit(1);
      }
      await emit(result.yaml, flags.write, projectRoot);
      break;
    }

    case 'diff-summary': {
      let input: string;
      if (flags.stdin || !process.stdin.isTTY) {
        input = await readStdin();
      } else {
        console.error('Pipe JSON with before and after fields, or use --stdin');
        process.exit(1);
      }

      let before: string;
      let after: string;
      try {
        const parsed = JSON.parse(input);
        before = parsed.before;
        after = parsed.after;
        if (!before || !after) throw new Error('missing before or after');
      } catch {
        console.error('Input must be JSON with before and after string fields');
        process.exit(1);
      }

      const result = await diffSummary(client, {
        before,
        after,
        labelBefore: flags.labelBefore,
        labelAfter: flags.labelAfter,
      });
      if (!result.ok) {
        console.error(result.error);
        process.exit(1);
      }
      await emit(result.text, flags.write, projectRoot);
      break;
    }

    case 'analyze-replay': {
      let input: string;
      if (flags.stdin || !process.stdin.isTTY) {
        input = await readStdin();
      } else {
        console.error('Pipe replay data (event log, snapshot JSON, or summary) via stdin');
        process.exit(1);
      }

      const result = await analyzeReplay(client, {
        replay: input,
        focus: flags.focus,
        tickRange: flags.tickRange,
        sessionContext: sessionCtx,
      });
      if (!result.ok) {
        console.error(result.error);
        process.exit(1);
      }

      // Prose analysis to stdout/write
      await emit(result.text, flags.write, projectRoot);

      // Structured findings to stderr
      if (result.issues.length > 0) {
        console.error(`\n--- ${result.issues.length} issue(s) found ---`);
        for (const issue of result.issues) {
          console.error(`  [${issue.severity}] ${issue.code}: ${issue.summary}`);
        }
      }
      if (result.suggestions.length > 0) {
        console.error(`\n--- ${result.suggestions.length} suggestion(s) ---`);
        for (const sug of result.suggestions) {
          console.error(`  [${sug.priority}] ${sug.code}: ${sug.action}`);
        }
      }
      if (result.summary) {
        console.error(`\n--- Summary ---\n  ${result.summary}`);
      }

      // Ingest findings into session
      if (session && result.issues.length > 0) {
        addCritiqueIssues(session, result.issues);
        await saveSession(projectRoot, session);
      }
      break;
    }

    case 'explain-why': {
      let input: string;
      if (flags.stdin || !process.stdin.isTTY) {
        input = await readStdin();
      } else {
        console.error('Pipe simulation state as JSON, or use --stdin');
        process.exit(1);
      }

      const question = flags.question;
      if (!question) {
        console.error('--question is required (e.g. --question "why did the ghoul attack?")');
        process.exit(1);
      }

      const result = await explainWhy(client, {
        question,
        state: input,
        targetType: flags.targetType,
        targetId: flags.targetId,
        sessionContext: sessionCtx,
      });
      if (!result.ok) {
        console.error(result.error);
        process.exit(1);
      }
      await emit(result.text, flags.write, projectRoot);
      break;
    }

    case 'suggest-next': {
      if (!session) {
        console.error('No active session. Start one with: ai session start <name>');
        process.exit(1);
      }

      const result = await suggestNext(client, {
        sessionState: renderSessionContext(session),
        recentActivity: undefined,
      });
      if (!result.ok) {
        console.error(result.error);
        process.exit(1);
      }

      await emit(result.text, flags.write, projectRoot);

      if (result.actions.length > 0) {
        console.error(`\n--- ${result.actions.length} recommendation(s) ---`);
        for (const action of result.actions) {
          console.error(`  [${action.priority}] ${action.code}: ${action.command}`);
          if (action.reason) console.error(`         ${action.reason}`);
          if (action.expectedImpact) console.error(`         Impact: ${action.expectedImpact}`);
          if (action.dependsOn.length) console.error(`         After: ${action.dependsOn.join(', ')}`);
        }
      }
      if (result.summary) {
        console.error(`\n--- Guidance ---\n  ${result.summary}`);
      }
      break;
    }

    case 'plan-district': {
      const theme = flags.theme;
      if (!theme) {
        console.error('--theme is required');
        process.exit(1);
      }

      const result = await planDistrict(client, {
        theme,
        existingFactions: flags.factions?.join(', '),
        existingDistricts: flags.districts?.join(', '),
        constraints: flags.constraints?.join(', '),
        sessionContext: sessionCtx,
      });
      if (!result.ok) {
        console.error(result.error);
        process.exit(1);
      }

      await emit(result.text, flags.write, projectRoot);

      if (result.steps.length > 0) {
        console.error(`\n--- ${result.steps.length}-step design plan ---`);
        for (const step of result.steps) {
          const deps = step.dependsOn.length ? ` (after step ${step.dependsOn.join(', ')})` : '';
          console.error(`  ${step.order}. ${step.command}${deps}`);
          if (step.description) console.error(`     ${step.description}`);
        }
      }
      if (result.rationale) {
        console.error(`\n--- Rationale ---\n  ${result.rationale}`);
      }
      break;
    }

    case 'compare-replays': {
      let input: string;
      if (flags.stdin || !process.stdin.isTTY) {
        input = await readStdin();
      } else {
        console.error('Pipe JSON with before and after fields, or use --stdin');
        process.exit(1);
      }

      let before: string;
      let after: string;
      try {
        const parsed = JSON.parse(input);
        before = parsed.before;
        after = parsed.after;
        if (!before || !after) throw new Error('missing before or after');
      } catch {
        console.error('Input must be JSON with before and after string fields');
        process.exit(1);
      }

      const result = await compareReplays(client, {
        before,
        after,
        labelBefore: flags.labelBefore,
        labelAfter: flags.labelAfter,
        focus: flags.focus,
        sessionContext: sessionCtx,
      });
      if (!result.ok) {
        console.error(result.error);
        process.exit(1);
      }

      await emit(result.text, flags.write, projectRoot);

      if (result.improvements.length > 0) {
        console.error(`\n--- ${result.improvements.length} improvement(s) ---`);
        for (const c of result.improvements) {
          console.error(`  + [${c.area}] ${c.description}`);
        }
      }
      if (result.regressions.length > 0) {
        console.error(`\n--- ${result.regressions.length} regression(s) ---`);
        for (const c of result.regressions) {
          console.error(`  - [${c.area}] ${c.description}`);
        }
      }
      if (result.verdict) {
        console.error(`\n--- Verdict: ${result.verdict} ---`);
      }
      if (result.summary) {
        console.error(`  ${result.summary}`);
      }
      break;
    }

    case 'scaffold-and-critique': {
      const theme = flags.theme;
      if (!theme) {
        console.error('--theme is required');
        process.exit(1);
      }
      const kind = (flags.kind ?? flags.contentType ?? 'room') as ScaffoldKind;
      const validKinds: ScaffoldKind[] = ['room', 'faction', 'district', 'location-pack', 'encounter-pack'];
      if (!validKinds.includes(kind)) {
        console.error(`--kind must be one of: ${validKinds.join(', ')}`);
        process.exit(1);
      }

      const onProgress = (p: MacroProgress) => {
        const step = p.steps[Math.min(p.currentStep, p.totalSteps - 1)];
        console.error(`[${p.currentStep}/${p.totalSteps}] ${step.label}: ${step.status}`);
      };

      // Wave-2 stitch: resolve + confine the --write target BEFORE the macro
      // runs and hand it in, so the scaffolded YAML lands before the
      // emit-pack step assembles — otherwise every run emitted a pack one
      // artifact behind. Same sandbox check emit() applies, just earlier.
      let scaffoldWritePath: string | undefined;
      if (flags.write) {
        const resolved = resolveUnderRoot(flags.write, projectRoot);
        if (!(await withinRootReal(resolved, projectRoot))) {
          console.error(`Error: --write target escapes the project root (${resolved})`);
          console.error(`Writes are sandboxed to ${resolve(projectRoot)}. Choose a path inside the project.`);
          process.exit(1);
        }
        scaffoldWritePath = resolved;
      }

      const result = await scaffoldAndCritique(client, {
        kind,
        theme,
        sessionContext: sessionCtx,
        rulesetId: flags.ruleset,
        districtId: flags.district,
        factions: flags.factions,
        difficulty: flags.difficulty,
        projectRoot,
        session: session ? { name: session.name, themes: session.themes } : undefined,
        scaffoldWritePath,
      }, onProgress);

      // Output the first step's content (the generated YAML). The macro
      // already persisted it when --write was given (it must land before the
      // emit-pack step assembles), so only echo/report here.
      const scaffoldStep = result.steps[0];
      if (scaffoldStep?.output) {
        if (scaffoldWritePath) {
          console.error(`Wrote ${scaffoldWritePath}`);
        } else {
          console.log(scaffoldStep.output);
        }
      }

      // Critique and suggestions to stderr
      for (const step of result.steps.slice(1)) {
        if (step.output) console.error(`\n--- ${step.label} ---\n${step.output}`);
      }

      console.error(`\n${result.summary}`);
      if (session) {
        recordEvent(session, 'suggestion_generated', `scaffold-and-critique: ${kind} "${theme}"`);
        await saveSession(projectRoot, session);
      }
      if (!result.ok) process.exit(1);
      break;
    }

    case 'compare-and-fix': {
      let input: string;
      if (flags.stdin || !process.stdin.isTTY) {
        input = await readStdin();
      } else {
        console.error('Pipe JSON with before and after fields, or use --stdin');
        process.exit(1);
      }

      let before: string;
      let after: string;
      try {
        const parsed = JSON.parse(input);
        before = parsed.before;
        after = parsed.after;
        if (!before || !after) throw new Error('missing before or after');
      } catch {
        console.error('Input must be JSON with before and after string fields');
        process.exit(1);
      }

      const onProgress = (p: MacroProgress) => {
        const step = p.steps[Math.min(p.currentStep, p.totalSteps - 1)];
        console.error(`[${p.currentStep}/${p.totalSteps}] ${step.label}: ${step.status}`);
      };

      const result = await compareAndFix(client, {
        before,
        after,
        labelBefore: flags.labelBefore,
        labelAfter: flags.labelAfter,
        focus: flags.focus,
        sessionContext: sessionCtx,
      }, onProgress);

      for (const step of result.steps) {
        if (step.output) console.error(`\n--- ${step.label} ---\n${step.output}`);
      }
      console.error(`\n${result.summary}`);
      if (session) {
        recordEvent(session, 'replay_compared', `compare-and-fix: ${flags.labelBefore ?? 'before'} vs ${flags.labelAfter ?? 'after'}`);
        await saveSession(projectRoot, session);
      }
      if (!result.ok) process.exit(1);
      break;
    }

    case 'plan-and-generate': {
      const theme = flags.theme;
      if (!theme) {
        console.error('--theme is required');
        process.exit(1);
      }

      const onProgress = (p: MacroProgress) => {
        const step = p.steps[Math.min(p.currentStep, p.totalSteps - 1)];
        console.error(`[${p.currentStep}/${p.totalSteps}] ${step.label}: ${step.status}`);
      };

      const result = await planAndGenerate(client, {
        theme,
        existingFactions: flags.factions?.join(', '),
        existingDistricts: flags.districts?.join(', '),
        constraints: flags.constraints?.join(', '),
        sessionContext: sessionCtx,
        rulesetId: flags.ruleset,
        autoExecute: flags.autoExecute ?? 1,
      }, onProgress);

      for (const step of result.steps) {
        if (step.output) {
          console.error(`\n--- ${step.label} ---`);
          // Only emit YAML-looking output to stdout (from scaffold steps)
          if (step.output.includes('id:') && step.label.startsWith('Execute')) {
            await emit(step.output, flags.write, projectRoot);
          } else {
            console.error(step.output);
          }
        }
      }
      console.error(`\n${result.summary}`);
      if (session) {
        recordEvent(session, 'plan_generated', `plan-and-generate: "${theme}"`);
        await saveSession(projectRoot, session);
      }
      if (!result.ok) process.exit(1);
      break;
    }

    case 'apply-preview': {
      const targetPath = flags.write;
      if (!targetPath) {
        console.error('--write <path> is required for apply-preview');
        process.exit(1);
      }

      if (flags.undo) {
        const result = await undoLastApply({
          history: session?.history ?? [],
          projectRoot,
          targetPath,
        });
        if (!result.ok) {
          throw new CliError(
            'UNDO_FAILED',
            result.error,
            `Restore from a sibling .bak with --undo --write <path>, or from the last content_applied backup.`,
          );
        }
        console.log(result.deleted
          ? `Removed: ${result.path} (undid a create)`
          : `Restored: ${result.path} (${result.bytes} bytes)`);
        if (session) {
          // F-2d9f6b18: record the undo's own effect with the same
          // parseable shape every other content_applied event uses (never
          // the old bespoke "undo restored X" string, which a SECOND
          // consecutive --undo could not parse) so a further --undo targets
          // a real path instead of a garbled, self-referential one.
          recordEvent(session, 'content_applied', formatUndoResultDetail(result));
          await saveSession(projectRoot, session);
        }
        break;
      }

      let input: string;
      if (flags.stdin || !process.stdin.isTTY) {
        input = await readStdin();
      } else {
        console.error('Pipe content via stdin, or use --stdin');
        process.exit(1);
      }

      if (flags.confirm) {
        const result = await applyConfirmed({ content: input, targetPath, label: flags.contentType, projectRoot });
        if (!result.ok) {
          throw new CliError(
            'WRITE_BLOCKED',
            result.error,
            `Writes are sandboxed to ${resolve(projectRoot)}. Choose a path inside the project.`,
          );
        }
        console.log(`Written: ${result.path} (${result.bytes} bytes)`);
        if (session) {
          // F-2d9f6b18: tag CREATE vs OVERWRITE explicitly (was: bare
          // result.path always, even on OVERWRITE, silently dropping the
          // backupPath undo needs).
          recordEvent(session, 'content_applied', formatContentAppliedDetail(result));
          await saveSession(projectRoot, session);
        }
      } else {
        const preview = await generatePreview({ content: input, targetPath, label: flags.contentType, projectRoot });
        console.log(preview.preview);
      }
      break;
    }

    case 'models': {
      const [models, version] = await Promise.all([
        client.listModels ? client.listModels() : Promise.resolve({ ok: false as const, error: 'listModels is not available' }),
        client.version ? client.version() : Promise.resolve({ ok: false as const, error: 'version is not available' }),
      ]);
      const report = formatModelsReport({
        configuredModel: config.model,
        models: models.ok ? models.models : undefined,
        version: version.ok ? version.version : undefined,
        versionError: !version.ok && models.ok ? version.error : undefined,
        error: models.ok ? undefined : models.error,
      });
      if (!version.ok && models.ok) {
        console.error(`Warning: could not read Ollama version (${version.error})`);
      }
      await emit(report, flags.write, projectRoot);
      if (!models.ok) process.exit(1);
      break;
    }

    case 'chat': {
      const { runChatShell } = await import('./chat-shell.js');
      await runChatShell({
        client,
        projectRoot,
        configuredModel: config.model,
        maxMemory: 50,
        saveTranscripts: flags.write !== undefined,
        transcriptPath: flags.write || undefined,
      });
      break;
    }

    case '':
    case 'help':
    case '--help':
    case '-h':
      console.log(formatCliHelp(await packageVersion()));
      break;

    default:
      throw new CliError(
        'UNKNOWN_COMMAND',
        `Unknown command "${command}"`,
        'Run "ai --help" to list available commands.',
      );
  }
}
