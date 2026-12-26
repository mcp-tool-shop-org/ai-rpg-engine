// Workflow macros — composable multi-step authoring pipelines
// Each macro chains existing commands with progress reporting.
// No new AI prompts. Pure composition of existing capabilities.

import type { OllamaTextClient } from './client.js';

// --- Framework types ---

export type MacroStep = {
  label: string;
  status: 'pending' | 'running' | 'done' | 'failed' | 'skipped';
  output?: string;
  error?: string;
};

export type MacroProgress = {
  name: string;
  steps: MacroStep[];
  currentStep: number;
  totalSteps: number;
};

export type MacroResult = {
  ok: boolean;
  name: string;
  steps: MacroStep[];
  summary: string;
};

export type ProgressCallback = (progress: MacroProgress) => void;

// --- Macro runner ---

export function createMacroProgress(name: string, labels: string[]): MacroProgress {
  return {
    name,
    steps: labels.map(label => ({ label, status: 'pending' })),
    currentStep: 0,
    totalSteps: labels.length,
  };
}

export function advanceStep(
  progress: MacroProgress,
  output?: string,
  onProgress?: ProgressCallback,
): void {
  const step = progress.steps[progress.currentStep];
  if (step) {
    step.status = 'done';
    if (output) step.output = output;
  }
  progress.currentStep++;
  if (progress.currentStep < progress.totalSteps) {
    progress.steps[progress.currentStep].status = 'running';
  }
  onProgress?.(progress);
}

export function failStep(
  progress: MacroProgress,
  error: string,
  onProgress?: ProgressCallback,
): void {
  const step = progress.steps[progress.currentStep];
  if (step) {
    step.status = 'failed';
    step.error = error;
  }
  onProgress?.(progress);
}

/**
 * Mark the current step 'skipped' and advance — the same bounds-checked
 * pattern advanceStep()/failStep() use (v2.6 audit F-307f8f22). Several
 * macro call sites used to hand-roll this transition by mutating
 * `progress.steps[progress.currentStep]` directly with no `if (step)` guard,
 * safe today only because each macro's step-label array happens to be
 * hand-sized to match every code path exactly. A future edit that changed a
 * macro's step count without updating every branch in lockstep would throw
 * "Cannot set properties of undefined" instead of degrading gracefully like
 * every other transition in this module.
 */
export function skipStep(
  progress: MacroProgress,
  output: string,
  onProgress?: ProgressCallback,
): void {
  const step = progress.steps[progress.currentStep];
  if (step) {
    step.status = 'skipped';
    step.output = output;
  }
  progress.currentStep++;
  onProgress?.(progress);
}

export function startMacro(
  progress: MacroProgress,
  onProgress?: ProgressCallback,
): void {
  if (progress.steps.length > 0) {
    progress.steps[0].status = 'running';
  }
  onProgress?.(progress);
}

export function buildMacroResult(progress: MacroProgress): MacroResult {
  const failed = progress.steps.filter(s => s.status === 'failed');
  const done = progress.steps.filter(s => s.status === 'done');
  const ok = failed.length === 0 && done.length > 0;

  let summary: string;
  if (ok) {
    summary = `${progress.name}: ${done.length}/${progress.totalSteps} steps completed successfully.`;
  } else {
    summary = `${progress.name}: ${failed.length} step(s) failed. ${done.length}/${progress.totalSteps} completed.`;
  }

  return { ok, name: progress.name, steps: progress.steps, summary };
}

// --- Macro: scaffold-and-critique ---

import { mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { createRoom } from './commands/create-room.js';
import { createFaction } from './commands/create-faction.js';
import { createDistrict } from './commands/create-district.js';
import { createLocationPack } from './commands/create-location-pack.js';
import { createEncounterPack } from './commands/create-encounter-pack.js';
import { critiqueContent } from './commands/critique-content.js';
import { suggestNext } from './commands/suggest-next.js';
import { withinRootReal, writeFileNoFollow } from './apply-preview.js';
import { assembleContentPack, defaultPackWritePath, formatEmitPackReport, packJson } from './commands/emit-pack.js';

export type ScaffoldKind = 'room' | 'faction' | 'district' | 'location-pack' | 'encounter-pack';

export type ScaffoldAndCritiqueInput = {
  kind: ScaffoldKind;
  theme: string;
  sessionContext?: string;
  rulesetId?: string;
  districtId?: string;
  factions?: string[];
  difficulty?: string;
  /**
   * Project root for the emit-pack step (F-35cc73ce). Optional: when
   * omitted, the emit-pack step is skipped rather than defaulting to
   * process.cwd() — this macro never touches the filesystem without an
   * explicit, caller-supplied root. The CLI's `scaffold-and-critique`
   * command always has one and passes it.
   */
  projectRoot?: string;
  /** Active session identity used to fill pack.meta (mirrors emit-pack CLI). */
  session?: { name: string; themes?: string[] };
  packId?: string;
  packName?: string;
  /**
   * Absolute, caller-confined path to persist the scaffolded YAML to,
   * BEFORE the emit-pack step assembles (wave-2 stitch). Without it the
   * emitted pack was always one artifact behind: the CLI wrote the YAML
   * only after this macro returned, so the assembly walked a disk that did
   * not yet contain the artifact this very run produced. Doubles as the
   * persistence-intent flag: when absent, the emit-pack step assembles and
   * REPORTS but writes nothing (`ai scaffold-and-critique` without --write
   * must not touch the filesystem).
   */
  scaffoldWritePath?: string;
};

export async function scaffoldAndCritique(
  client: OllamaTextClient,
  input: ScaffoldAndCritiqueInput,
  onProgress?: ProgressCallback,
): Promise<MacroResult> {
  const progress = createMacroProgress('scaffold-and-critique', [
    `Generate ${input.kind}`,
    'Critique generated content',
    'Suggest next actions',
    'Emit content pack',
  ]);
  startMacro(progress, onProgress);

  // Step 1: Scaffold
  let yaml: string;
  try {
    const scaffoldResult = await runScaffold(client, input);
    if (!scaffoldResult.ok) {
      failStep(progress, scaffoldResult.error, onProgress);
      return buildMacroResult(progress);
    }
    yaml = scaffoldResult.yaml;
    advanceStep(progress, yaml, onProgress);
  } catch (e) {
    failStep(progress, String(e), onProgress);
    return buildMacroResult(progress);
  }

  // Land the scaffolded YAML before anything assembles (wave-2 stitch): the
  // emit-pack step below walks the disk, so the write has to precede it or
  // the pack omits the artifact this run just made. The caller resolves and
  // sandbox-confines the path; this macro still never writes without an
  // explicit caller-supplied target.
  if (input.scaffoldWritePath) {
    const sandboxRoot = input.projectRoot ?? process.cwd();
    const resolvedWritePath = resolve(sandboxRoot, input.scaffoldWritePath);
    if (!(await withinRootReal(resolvedWritePath, sandboxRoot))) {
      failStep(progress, `Error: scaffoldWritePath escapes project root (${input.scaffoldWritePath})`, onProgress);
      return buildMacroResult(progress);
    }
    await mkdir(dirname(resolvedWritePath), { recursive: true });
    try {
      await writeFileNoFollow(resolvedWritePath, yaml, sandboxRoot, 'scaffoldWritePath');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      failStep(progress, msg, onProgress);
      return buildMacroResult(progress);
    }
  }

  // Step 2: Critique
  const critiqueResult = await critiqueContent(client, {
    content: yaml,
    contentType: input.kind,
    sessionContext: input.sessionContext,
  });
  if (!critiqueResult.ok) {
    failStep(progress, critiqueResult.error, onProgress);
    return buildMacroResult(progress);
  }
  const critiqueOutput = critiqueResult.text +
    (critiqueResult.issues.length > 0
      ? `\n\n${critiqueResult.issues.length} issue(s) found.`
      : '\nNo issues found.');
  advanceStep(progress, critiqueOutput, onProgress);

  // Step 3: Suggest next
  if (input.sessionContext) {
    const suggestResult = await suggestNext(client, {
      sessionState: input.sessionContext,
    });
    if (suggestResult.ok) {
      const suggestOutput = suggestResult.actions
        .map(a => `[${a.priority}] ${a.code}: ${a.command}`)
        .join('\n');
      advanceStep(progress, suggestOutput || 'No further recommendations.', onProgress);
    } else {
      // Suggest-next failure is not fatal
      advanceStep(progress, 'Suggestions unavailable.', onProgress);
    }
  } else {
    skipStep(progress, 'No session context — skipped.', onProgress);
  }

  // Step 4: Emit content pack (F-35cc73ce) — without this, `ai
  // scaffold-and-critique` generated content but never assembled
  // content/pack.json, so the default ReplayProducer (which loads only
  // from that conventional path) found nothing.
  if (input.projectRoot) {
    const assembled = await assembleContentPack(input.projectRoot, {
      session: input.session,
      packId: input.packId,
      packName: input.packName,
    });
    if (assembled.load.ok && !input.scaffoldWritePath) {
      // No persistence intent (no --write): assemble for the report's
      // validation value, but write nothing — pre-stitch this branch wrote
      // content/pack.json on every run, a filesystem write the caller never
      // asked for and the CLI's own emit() convention gates on --write.
      skipStep(
        progress,
        `${formatEmitPackReport(assembled)}\n\npack not written — pass --write <path> to persist the scaffold and content/pack.json.`,
        onProgress,
      );
    } else if (assembled.load.ok) {
      const writePath = defaultPackWritePath(input.projectRoot);
      if (!(await withinRootReal(writePath, input.projectRoot))) {
        skipStep(
          progress,
          `emit-pack: refused write path escaping project root (${writePath})`,
          onProgress,
        );
      } else {
        await mkdir(dirname(writePath), { recursive: true });
        try {
          await writeFileNoFollow(writePath, packJson(assembled.pack), input.projectRoot, 'emit-pack');
          advanceStep(progress, formatEmitPackReport(assembled), onProgress);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          skipStep(progress, `emit-pack: ${msg}`, onProgress);
        }
      }
    } else {
      // Mirror the CLI's own fail-closed guard (cli.ts emit-pack handler):
      // skip the write and surface the errors instead of persisting an
      // invalid pack to the conventional path. This is a skip, not a macro
      // failure — the scaffold/critique/suggest-next steps already succeeded.
      const errorSummary = assembled.load.errors.map((e) => `  ${e.path}: ${e.message}`).join('\n');
      skipStep(
        progress,
        `emit-pack: skipped write (${assembled.load.errors.length} validation error(s)):\n${errorSummary}`,
        onProgress,
      );
    }
  } else {
    skipStep(progress, 'No projectRoot — skipped.', onProgress);
  }

  return buildMacroResult(progress);
}

type ScaffoldOk = { ok: true; yaml: string };
type ScaffoldFail = { ok: false; error: string };

async function runScaffold(
  client: OllamaTextClient,
  input: ScaffoldAndCritiqueInput,
): Promise<ScaffoldOk | ScaffoldFail> {
  switch (input.kind) {
    case 'room': {
      const r = await createRoom(client, {
        theme: input.theme,
        rulesetId: input.rulesetId,
        districtId: input.districtId,
        sessionContext: input.sessionContext,
        repair: true,
      });
      return r.ok ? { ok: true, yaml: r.yaml } : r;
    }
    case 'faction': {
      const r = await createFaction(client, {
        theme: input.theme,
        rulesetId: input.rulesetId,
        sessionContext: input.sessionContext,
        repair: true,
      });
      return r.ok ? { ok: true, yaml: r.yaml } : r;
    }
    case 'district': {
      const r = await createDistrict(client, {
        theme: input.theme,
        rulesetId: input.rulesetId,
        factions: input.factions,
        sessionContext: input.sessionContext,
        repair: true,
      });
      return r.ok ? { ok: true, yaml: r.yaml } : r;
    }
    case 'location-pack': {
      const r = await createLocationPack(client, {
        theme: input.theme,
        rulesetId: input.rulesetId,
        factions: input.factions,
        sessionContext: input.sessionContext,
        repair: true,
      });
      return r.ok ? { ok: true, yaml: r.yaml } : r;
    }
    case 'encounter-pack': {
      const r = await createEncounterPack(client, {
        theme: input.theme,
        rulesetId: input.rulesetId,
        districtId: input.districtId,
        factions: input.factions,
        difficulty: input.difficulty,
        sessionContext: input.sessionContext,
        repair: true,
      });
      return r.ok ? { ok: true, yaml: r.yaml } : r;
    }
  }
}

// --- Macro: compare-and-fix ---

import { compareReplays } from './commands/compare-replays.js';

export type CompareAndFixInput = {
  before: string;
  after: string;
  labelBefore?: string;
  labelAfter?: string;
  focus?: string;
  sessionContext?: string;
};

export async function compareAndFix(
  client: OllamaTextClient,
  input: CompareAndFixInput,
  onProgress?: ProgressCallback,
): Promise<MacroResult> {
  const progress = createMacroProgress('compare-and-fix', [
    'Compare replays',
    'Suggest fixes from findings',
  ]);
  startMacro(progress, onProgress);

  // Step 1: Compare
  const compareResult = await compareReplays(client, {
    before: input.before,
    after: input.after,
    labelBefore: input.labelBefore,
    labelAfter: input.labelAfter,
    focus: input.focus,
    sessionContext: input.sessionContext,
  });
  if (!compareResult.ok) {
    failStep(progress, compareResult.error, onProgress);
    return buildMacroResult(progress);
  }

  const compareOutput = [
    `Verdict: ${compareResult.verdict}`,
    `Improvements: ${compareResult.improvements.length}`,
    `Regressions: ${compareResult.regressions.length}`,
    `Unchanged: ${compareResult.unchanged.length}`,
    compareResult.summary,
  ].join('\n');
  advanceStep(progress, compareOutput, onProgress);

  // Step 2: Suggest fixes based on comparison context
  const comparisonContext = [
    input.sessionContext ?? '',
    '',
    'Recent comparison results:',
    `Verdict: ${compareResult.verdict}`,
    ...compareResult.regressions.map(r => `  Regression in ${r.area}: ${r.description}`),
    ...compareResult.improvements.map(r => `  Improvement in ${r.area}: ${r.description}`),
  ].join('\n');

  const suggestResult = await suggestNext(client, {
    sessionState: comparisonContext,
    recentActivity: `Compared replays (${input.labelBefore ?? 'before'} vs ${input.labelAfter ?? 'after'}): ${compareResult.verdict}`,
  });
  if (!suggestResult.ok) {
    failStep(progress, suggestResult.error, onProgress);
    return buildMacroResult(progress);
  }

  const suggestOutput = suggestResult.actions
    .map(a => `[${a.priority}] ${a.code}: ${a.command}`)
    .join('\n') || 'No specific fixes recommended.';
  advanceStep(progress, suggestOutput, onProgress);

  return buildMacroResult(progress);
}

// --- Macro: plan-and-generate ---

import { planDistrict } from './commands/plan-district.js';

export type PlanAndGenerateInput = {
  theme: string;
  existingFactions?: string;
  existingDistricts?: string;
  constraints?: string;
  sessionContext?: string;
  rulesetId?: string;
  /** How many plan steps to auto-execute (default: 1, max: 3) */
  autoExecute?: number;
};

export async function planAndGenerate(
  client: OllamaTextClient,
  input: PlanAndGenerateInput,
  onProgress?: ProgressCallback,
): Promise<MacroResult> {
  const maxAutoExec = Math.min(Math.max(input.autoExecute ?? 1, 0), 3);

  // Step 1 is always plan. Dynamic steps based on auto-execute count.
  const stepLabels = ['Generate design plan'];
  for (let i = 0; i < maxAutoExec; i++) {
    stepLabels.push(`Execute plan step ${i + 1}`);
  }
  stepLabels.push('Critique first artifact');

  const progress = createMacroProgress('plan-and-generate', stepLabels);
  startMacro(progress, onProgress);

  // Step 1: Plan
  const planResult = await planDistrict(client, {
    theme: input.theme,
    existingFactions: input.existingFactions,
    existingDistricts: input.existingDistricts,
    constraints: input.constraints,
    sessionContext: input.sessionContext,
  });
  if (!planResult.ok) {
    failStep(progress, planResult.error, onProgress);
    return buildMacroResult(progress);
  }

  const planOutput = planResult.steps
    .map(s => `${s.order}. ${s.command} → ${s.produces}`)
    .join('\n');
  advanceStep(progress, planOutput || 'Empty plan returned.', onProgress);

  // Steps 2..N: Auto-execute plan steps (scaffold only, no pipe commands)
  let lastYaml = '';
  const executableSteps = planResult.steps.slice(0, maxAutoExec);

  for (const step of executableSteps) {
    const scaffoldKind = parseScaffoldKind(step.command);
    if (!scaffoldKind) {
      // Can't auto-execute pipe commands or non-scaffold commands
      skipStep(progress, `Cannot auto-execute: ${step.command}`, onProgress);
      continue;
    }

    const scaffoldInput = parseScaffoldFlags(step.command, scaffoldKind, input);
    const scaffoldResult = await runScaffold(client, scaffoldInput);
    if (!scaffoldResult.ok) {
      failStep(progress, scaffoldResult.error, onProgress);
      return buildMacroResult(progress);
    }
    lastYaml = scaffoldResult.yaml;
    advanceStep(progress, scaffoldResult.yaml, onProgress);
  }

  // Final step: Critique the last generated artifact
  if (lastYaml) {
    const critiqueResult = await critiqueContent(client, {
      content: lastYaml,
      sessionContext: input.sessionContext,
    });
    if (critiqueResult.ok) {
      advanceStep(progress, critiqueResult.text, onProgress);
    } else {
      failStep(progress, critiqueResult.error, onProgress);
      return buildMacroResult(progress);
    }
  } else {
    skipStep(progress, 'No artifact to critique (nothing was generated).', onProgress);
  }

  return buildMacroResult(progress);
}

function parseScaffoldKind(command: string): ScaffoldKind | null {
  if (command.includes('create-room')) return 'room';
  if (command.includes('create-faction')) return 'faction';
  if (command.includes('create-district')) return 'district';
  if (command.includes('create-location-pack')) return 'location-pack';
  if (command.includes('create-encounter-pack')) return 'encounter-pack';
  return null;
}

function parseScaffoldFlags(
  command: string,
  kind: ScaffoldKind,
  defaults: PlanAndGenerateInput,
): ScaffoldAndCritiqueInput {
  // Extract --theme value from the command string if present
  const themeMatch = /--theme\s+"([^"]+)"/.exec(command) ?? /--theme\s+(\S+)/.exec(command);
  const theme = themeMatch?.[1] ?? defaults.theme;

  return {
    kind,
    theme,
    sessionContext: defaults.sessionContext,
    rulesetId: defaults.rulesetId,
  };
}
