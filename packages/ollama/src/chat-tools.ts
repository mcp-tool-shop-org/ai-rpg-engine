// Chat tool registry — maps intents to engine commands.
// Each tool wraps an existing command with chat-friendly input/output.
// Tools declare whether they mutate (require confirmation).

import type { ChatTool, ChatToolParams, ChatToolResult, PlannedAction } from './chat-types.js';
import type { GeneratedContentResult } from './validators.js';
import { suggestNext } from './commands/suggest-next.js';
import { critiqueContent } from './commands/critique-content.js';
import { improveContent } from './commands/improve-content.js';
import { compareReplays } from './commands/compare-replays.js';
import { analyzeReplay } from './commands/analyze-replay.js';
import { planDistrict } from './commands/plan-district.js';
import { explainWhy } from './commands/explain-why.js';
import { createRoom } from './commands/create-room.js';
import { createFaction } from './commands/create-faction.js';
import { createDistrict } from './commands/create-district.js';
import { createQuest } from './commands/create-quest.js';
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
import { createPlacement } from './commands/create-placement.js';
import { createEncounterAnchor } from './commands/create-encounter-anchor.js';
import { createProgressionTree } from './commands/create-progression-tree.js';
import { createRuleset } from './commands/create-ruleset.js';
import { createRuleProfile } from './commands/create-rule-profile.js';
import { createItemPlacement } from './commands/create-item-placement.js';
import { assembleContentPack, formatEmitPackReport, packJson } from './commands/emit-pack.js';
import { formatSessionStatus, renderSessionContext, artifactBucketForKind } from './session.js';
import { generatePreview } from './apply-preview.js';
import { planFromSession, formatPlan } from './chat-planner.js';
import { generateRecommendations, formatRecommendations } from './chat-recommendations.js';
import { generateBuildPlan, formatBuildPlan } from './chat-build-planner.js';
import {
  analyzeBalance, formatBalanceAnalysis,
  parseDesignIntent, compareIntent, formatIntentComparison,
  analyzeWindow, formatWindowAnalysis,
  suggestFixes, formatSuggestedFixes,
  compareScenarios, formatScenarioComparison,
  generateTuningPlan, formatTuningPlan,
} from './chat-balance-analyzer.js';
import {
  bundleFindings, buildPatchPreview,
  formatTuningBundles, formatPatchPreview, formatReplayImpact,
  generateOperationalPlan,
} from './chat-tuning-engine.js';
import {
  generateExperimentPlan, formatExperimentPlan,
  formatExperimentSummary, formatExperimentComparison,
  formatParameterSweepResult,
  compareExperiments, parseAndValidateSweepArgs,
  runExperiment, runParameterSweep,
  type ExperimentSummary, type ExperimentSpec,
} from './chat-experiments.js';
import { createDefaultReplayProducer } from './replay-producer.js';
import {
  buildStudioSnapshot, formatStudioDashboard,
  filterHistory, formatHistoryBrowser,
  filterIssues, formatIssueBrowser,
  gatherFindings, formatFindingBrowser,
  formatExperimentBrowser,
  type HistoryFilter, type IssueFilter, type FindingFilter,
} from './chat-studio.js';

// --- Helper ---

function action(command: string, description: string, mutates: boolean): PlannedAction {
  return { command, description, requiresConfirmation: mutates, status: 'pending' };
}

function executed(a: PlannedAction, result?: string): PlannedAction {
  return { ...a, status: 'executed', result };
}

function failed(a: PlannedAction, result: string): PlannedAction {
  return { ...a, status: 'failed', result };
}

// --- Tool: suggest-next ---

const suggestNextTool: ChatTool = {
  name: 'suggest-next',
  description: 'Analyze session state and recommend next design actions',
  intents: ['suggest_next'],
  mutates: false,
  async execute(p: ChatToolParams): Promise<ChatToolResult> {
    if (!p.session) {
      return {
        ok: false,
        summary: 'No active session. Start one with `ai session start <name>` first.',
        actions: [],
      };
    }
    const a = action('suggest-next', 'Analyze session and recommend next actions', false);
    const result = await suggestNext(p.client, {
      sessionState: p.sessionContext ?? renderSessionContext(p.session),
      recentActivity: p.params.recentActivity,
    });
    if (!result.ok) {
      return { ok: false, summary: result.error, actions: [failed(a, result.error)] };
    }
    const lines = [result.text];
    if (result.actions.length > 0) {
      lines.push('', 'Recommended actions:');
      for (const act of result.actions) {
        lines.push(`  [${act.priority}] ${act.code}: ${act.command}`);
        if (act.reason) lines.push(`    ${act.reason}`);
      }
    }
    if (result.summary) lines.push('', result.summary);
    return {
      ok: true,
      summary: lines.join('\n'),
      actions: [executed(a)],
      sessionEvents: [{ kind: 'suggestion_generated', detail: 'Chat: suggest-next' }],
    };
  },
};

// --- Tool: session-info ---

const sessionInfoTool: ChatTool = {
  name: 'session-info',
  description: 'Show current session status, artifacts, issues, and history',
  intents: ['session_info'],
  mutates: false,
  async execute(p: ChatToolParams): Promise<ChatToolResult> {
    if (!p.session) {
      return { ok: true, summary: 'No active session. Start one with `ai session start <name>`.', actions: [] };
    }
    return {
      ok: true,
      summary: formatSessionStatus(p.session),
      actions: [executed(action('session status', 'Show session state', false))],
    };
  },
};

// --- Tool: scaffold ---

const SCAFFOLD_KINDS = [
  'room', 'faction', 'district', 'quest', 'location-pack', 'encounter-pack',
  'dialogue', 'entity', 'ability', 'status', 'item', 'hazard',
  'archetype', 'background', 'build-catalog', 'entity-ai', 'placement',
  'encounter-anchor', 'progression-tree', 'ruleset', 'rule-profile', 'item-placement',
] as const;

const scaffoldTool: ChatTool = {
  name: 'scaffold',
  description: 'Generate new content (room, faction, district, quest, pack, dialogue, entity, ability, status, item, hazard, archetype, background, catalog, entity-ai, placement, encounter-anchor, progression-tree, ruleset, rule-profile, item-placement)',
  intents: ['scaffold'],
  mutates: false,
  async execute(p: ChatToolParams): Promise<ChatToolResult> {
    const kind = p.params.kind ?? 'room';
    const theme = p.params.theme ?? p.userMessage;
    if (!theme) {
      return { ok: false, summary: 'I need a theme or description to generate content. What should it be about?', actions: [] };
    }

    const cmdName = `create-${kind}`;
    const a = action(cmdName, `Generate a ${kind} with theme "${theme}"`, false);

    let yaml: string;
    let validation: GeneratedContentResult | undefined;
    let idMatch: RegExpMatchArray | null = null;

    // Chat always requests a single repair pass so invalid drafts get one
    // correction before the user is invited to save.
    const repair = true;
    const sessionContext = p.sessionContext;

    switch (kind) {
      case 'room': {
        const r = await createRoom(p.client, { theme, sessionContext, repair });
        if (!r.ok) return { ok: false, summary: r.error, actions: [failed(a, r.error)] };
        yaml = r.yaml;
        validation = r.validation;
        break;
      }
      case 'faction': {
        const r = await createFaction(p.client, { theme, sessionContext, repair });
        if (!r.ok) return { ok: false, summary: r.error, actions: [failed(a, r.error)] };
        yaml = r.yaml;
        validation = r.validation;
        break;
      }
      case 'district': {
        const r = await createDistrict(p.client, { theme, sessionContext, repair });
        if (!r.ok) return { ok: false, summary: r.error, actions: [failed(a, r.error)] };
        yaml = r.yaml;
        validation = r.validation;
        break;
      }
      case 'quest': {
        const r = await createQuest(p.client, { theme, sessionContext, repair });
        if (!r.ok) return { ok: false, summary: r.error, actions: [failed(a, r.error)] };
        yaml = r.yaml;
        validation = r.validation;
        break;
      }
      case 'location-pack': {
        const r = await createLocationPack(p.client, { theme, sessionContext, repair });
        if (!r.ok) return { ok: false, summary: r.error, actions: [failed(a, r.error)] };
        yaml = r.yaml;
        validation = r.validation;
        break;
      }
      case 'encounter-pack': {
        const r = await createEncounterPack(p.client, { theme, sessionContext, repair });
        if (!r.ok) return { ok: false, summary: r.error, actions: [failed(a, r.error)] };
        yaml = r.yaml;
        validation = r.validation;
        break;
      }
      case 'dialogue': {
        const r = await createDialogue(p.client, { theme, sessionContext, repair });
        if (!r.ok) return { ok: false, summary: r.error, actions: [failed(a, r.error)] };
        yaml = r.yaml;
        validation = r.validation;
        break;
      }
      case 'entity':
      case 'npc': {
        const r = await createEntity(p.client, { theme, sessionContext, repair });
        if (!r.ok) return { ok: false, summary: r.error, actions: [failed(a, r.error)] };
        yaml = r.yaml;
        validation = r.validation;
        break;
      }
      case 'ability': {
        const r = await createAbility(p.client, { theme, sessionContext, repair });
        if (!r.ok) return { ok: false, summary: r.error, actions: [failed(a, r.error)] };
        yaml = r.yaml;
        validation = r.validation;
        break;
      }
      case 'status': {
        const r = await createStatus(p.client, { theme, sessionContext, repair });
        if (!r.ok) return { ok: false, summary: r.error, actions: [failed(a, r.error)] };
        yaml = r.yaml;
        validation = r.validation;
        break;
      }
      case 'item': {
        const r = await createItem(p.client, { theme, sessionContext, repair });
        if (!r.ok) return { ok: false, summary: r.error, actions: [failed(a, r.error)] };
        yaml = r.yaml;
        validation = r.validation;
        break;
      }
      case 'hazard': {
        const r = await createHazard(p.client, { theme, sessionContext, repair });
        if (!r.ok) return { ok: false, summary: r.error, actions: [failed(a, r.error)] };
        yaml = r.yaml;
        validation = r.validation;
        break;
      }
      case 'archetype':
      case 'class': {
        const r = await createArchetype(p.client, { theme, sessionContext, repair });
        if (!r.ok) return { ok: false, summary: r.error, actions: [failed(a, r.error)] };
        yaml = r.yaml;
        validation = r.validation;
        break;
      }
      case 'background':
      case 'origin': {
        const r = await createBackground(p.client, { theme, sessionContext, repair });
        if (!r.ok) return { ok: false, summary: r.error, actions: [failed(a, r.error)] };
        yaml = r.yaml;
        validation = r.validation;
        break;
      }
      case 'build-catalog':
      case 'catalog': {
        const r = await createBuildCatalog(p.client, { theme, sessionContext, repair });
        if (!r.ok) return { ok: false, summary: r.error, actions: [failed(a, r.error)] };
        yaml = r.yaml;
        validation = r.validation;
        break;
      }
      case 'entity-ai':
      case 'npc-ai': {
        const r = await createEntityAi(p.client, { theme, sessionContext, repair, entityId: p.params.entityId });
        if (!r.ok) return { ok: false, summary: r.error, actions: [failed(a, r.error)] };
        yaml = r.yaml;
        validation = r.validation;
        break;
      }
      case 'placement': {
        const r = await createPlacement(p.client, {
          theme,
          sessionContext,
          repair,
          entityId: p.params.entityId,
          zoneId: p.params.placeIn ?? p.params.zoneId,
        });
        if (!r.ok) return { ok: false, summary: r.error, actions: [failed(a, r.error)] };
        yaml = r.yaml;
        validation = r.validation;
        break;
      }
      case 'encounter-anchor':
      case 'anchor': {
        const enemies = p.params.enemies
          ? p.params.enemies.split(',').map((s) => s.trim()).filter(Boolean)
          : undefined;
        const r = await createEncounterAnchor(p.client, {
          theme,
          sessionContext,
          repair,
          zoneId: p.params.zone ?? p.params.zoneId ?? p.params.placeIn,
          enemies,
        });
        if (!r.ok) return { ok: false, summary: r.error, actions: [failed(a, r.error)] };
        yaml = r.yaml;
        validation = r.validation;
        break;
      }
      case 'progression-tree':
      case 'tree': {
        const r = await createProgressionTree(p.client, { theme, sessionContext, repair });
        if (!r.ok) return { ok: false, summary: r.error, actions: [failed(a, r.error)] };
        yaml = r.yaml;
        validation = r.validation;
        break;
      }
      case 'ruleset': {
        const r = await createRuleset(p.client, { theme, sessionContext, repair });
        if (!r.ok) return { ok: false, summary: r.error, actions: [failed(a, r.error)] };
        yaml = r.yaml;
        validation = r.validation;
        break;
      }
      case 'rule-profile': {
        const r = await createRuleProfile(p.client, { theme, sessionContext, repair, id: p.params.id });
        if (!r.ok) return { ok: false, summary: r.error, actions: [failed(a, r.error)] };
        yaml = r.yaml;
        validation = r.validation;
        break;
      }
      case 'item-placement': {
        const r = await createItemPlacement(p.client, {
          theme,
          sessionContext,
          repair,
          itemId: p.params.item ?? p.params.itemId,
          entityId: p.params.entityId,
        });
        if (!r.ok) return { ok: false, summary: r.error, actions: [failed(a, r.error)] };
        yaml = r.yaml;
        validation = r.validation;
        break;
      }
      default:
        return { ok: false, summary: `Unknown kind "${kind}". Use: ${SCAFFOLD_KINDS.join(', ')}`, actions: [] };
    }

    idMatch = yaml.match(/^id:\s*(\S+)/m);
    const artifactId = idMatch?.[1] ?? kind;
    const artifactKind = artifactBucketForKind(kind);
    // F-164ac208 (wave-4): namespace by artifact kind, mirroring emit-pack's
    // own content/<kind>/ convention (chat-tools.ts's emitPackTool below
    // writes to 'content/pack.json'; walkFiles recurses so this stays
    // discoverable the same as a bare root-level file was). Before this fix
    // every scaffold kind landed as a bare `${artifactId}.yaml` at the
    // project root — a confirmed guided-build run routinely scattered 4-6
    // loose, kind-less files next to package.json/tsconfig.json, and widened
    // the flush gate's same-suggestedPath collision surface to cross-kind
    // collisions (a faction and a room sharing a generated id) that this
    // namespacing makes structurally impossible.
    const suggestedPath = `content/${artifactKind}/${artifactId}.yaml`;

    // Surface validation instead of discarding it (v2.6 Stage C F-b8d1a6e3):
    // the commands validate every draft, and the CLI prints the warnings, but
    // the chat path used to invite the user to save schema-invalid YAML with
    // zero indication — the failure then resurfaced at strict engine load,
    // far from its cause.
    let validationNote = '';
    if (validation && !validation.valid) {
      const errors = validation.validation.errors;
      const shown = errors.slice(0, 5).map(e => `  - ${e.path}: ${e.message}`);
      if (errors.length > 5) shown.push(`  - ...and ${errors.length - 5} more`);
      validationNote = `\n\nWarning: this ${kind} has ${errors.length} validation issue(s) and may fail strict engine load:\n`
        + shown.join('\n')
        + '\nAsk me to improve it, or run "ai explain-validation-error" for a plain-English fix guide.';
    }

    return {
      ok: true,
      summary: `Generated ${kind}: ${artifactId}${validationNote}\n\nYou can save this with: "write this to <filename>.yaml"`,
      output: yaml,
      actions: [executed(a, `Generated ${kind}: ${artifactId}`)],
      sessionEvents: [{ kind: 'artifact_created', detail: `${artifactKind}/${artifactId}` }],
      pendingWrite: {
        content: yaml,
        suggestedPath,
        label: `${kind}: ${artifactId}`,
      },
    };
  },
};

// --- Tool: critique ---

const critiqueTool: ChatTool = {
  name: 'critique',
  description: 'Review content with senior designer critique',
  intents: ['critique'],
  mutates: false,
  async execute(p: ChatToolParams): Promise<ChatToolResult> {
    const content = p.params.content;
    if (!content) {
      return { ok: false, summary: 'I need content to critique. Pipe YAML or reference an artifact.', actions: [] };
    }
    const a = action('critique-content', 'Review content for design issues', false);
    const result = await critiqueContent(p.client, {
      content,
      contentType: p.params.contentType,
      sessionContext: p.sessionContext,
    });
    if (!result.ok) return { ok: false, summary: result.error, actions: [failed(a, result.error)] };

    const lines = [result.text];
    if (result.issues.length > 0) {
      lines.push('', `${result.issues.length} issue(s) found:`);
      for (const issue of result.issues) {
        lines.push(`  [${issue.severity}] ${issue.code}: ${issue.summary}`);
      }
    }
    if (result.summary) lines.push('', result.summary);

    return {
      ok: true,
      summary: lines.join('\n'),
      actions: [executed(a)],
      sessionEvents: result.issues.length > 0
        ? [{ kind: 'issue_opened', detail: `Chat critique: ${result.issues.length} issue(s)` }]
        : undefined,
    };
  },
};

// --- Tool: improve ---

const improveTool: ChatTool = {
  name: 'improve',
  description: 'Revise content toward a specific goal',
  intents: ['improve'],
  mutates: false,
  async execute(p: ChatToolParams): Promise<ChatToolResult> {
    const content = p.params.content;
    const goal = p.params.goal ?? p.userMessage;
    if (!content) {
      return { ok: false, summary: 'I need content to improve. Pipe YAML or reference an artifact.', actions: [] };
    }
    const a = action('improve-content', `Improve content: "${goal}"`, false);
    const result = await improveContent(p.client, {
      content,
      goal,
      sessionContext: p.sessionContext,
    });
    if (!result.ok) return { ok: false, summary: result.error, actions: [failed(a, result.error)] };

    return {
      ok: true,
      summary: `Improved content toward: "${goal}"`,
      output: result.yaml,
      actions: [executed(a)],
      pendingWrite: {
        content: result.yaml,
        suggestedPath: 'improved.yaml',
        label: `Improved: ${goal}`,
      },
    };
  },
};

// --- Tool: compare-replays ---

const compareReplaysTool: ChatTool = {
  name: 'compare-replays',
  description: 'Compare before/after simulation replays',
  intents: ['compare_replays'],
  mutates: false,
  async execute(p: ChatToolParams): Promise<ChatToolResult> {
    const { before, after } = p.params;
    if (!before || !after) {
      return { ok: false, summary: 'I need before and after replay data to compare. Provide them as JSON.', actions: [] };
    }
    const a = action('compare-replays', 'Compare two simulation replays', false);
    const result = await compareReplays(p.client, {
      before, after, sessionContext: p.sessionContext,
    });
    if (!result.ok) return { ok: false, summary: result.error, actions: [failed(a, result.error)] };

    const lines = [result.text, '', `Verdict: ${result.verdict}`];
    if (result.improvements.length) {
      lines.push(`${result.improvements.length} improvement(s):`);
      for (const c of result.improvements) lines.push(`  + ${c.area}: ${c.description}`);
    }
    if (result.regressions.length) {
      lines.push(`${result.regressions.length} regression(s):`);
      for (const c of result.regressions) lines.push(`  - ${c.area}: ${c.description}`);
    }
    if (result.summary) lines.push('', result.summary);

    return {
      ok: true,
      summary: lines.join('\n'),
      actions: [executed(a)],
      sessionEvents: [{ kind: 'replay_compared', detail: `Chat: ${result.verdict}` }],
    };
  },
};

// --- Tool: analyze-replay ---

const analyzeReplayTool: ChatTool = {
  name: 'analyze-replay',
  description: 'Analyze simulation replay for design insights',
  intents: ['analyze_replay'],
  mutates: false,
  async execute(p: ChatToolParams): Promise<ChatToolResult> {
    const replay = p.params.replay;
    if (!replay) {
      return { ok: false, summary: 'I need replay data to analyze. Pipe JSON or reference a file.', actions: [] };
    }
    const a = action('analyze-replay', 'Analyze replay output', false);
    const result = await analyzeReplay(p.client, {
      replay, focus: p.params.focus, sessionContext: p.sessionContext,
    });
    if (!result.ok) return { ok: false, summary: result.error, actions: [failed(a, result.error)] };

    const lines = [result.text];
    if (result.issues.length) {
      lines.push('', `${result.issues.length} issue(s):`);
      for (const i of result.issues) lines.push(`  [${i.severity}] ${i.code}: ${i.summary}`);
    }
    if (result.summary) lines.push('', result.summary);

    return {
      ok: true,
      summary: lines.join('\n'),
      actions: [executed(a)],
    };
  },
};

// --- Tool: plan ---

const planTool: ChatTool = {
  name: 'plan-district',
  description: 'Create a multi-step design plan for a district',
  intents: ['plan'],
  mutates: false,
  async execute(p: ChatToolParams): Promise<ChatToolResult> {
    const theme = p.params.theme ?? p.userMessage;
    if (!theme) {
      return { ok: false, summary: 'I need a theme to plan around. What kind of district?', actions: [] };
    }
    const a = action('plan-district', `Plan district: "${theme}"`, false);
    const result = await planDistrict(p.client, {
      theme, sessionContext: p.sessionContext,
    });
    if (!result.ok) return { ok: false, summary: result.error, actions: [failed(a, result.error)] };

    const lines = [result.text];
    if (result.steps.length) {
      lines.push('', `${result.steps.length}-step plan:`);
      for (const s of result.steps) {
        const deps = s.dependsOn.length ? ` (after ${s.dependsOn.join(', ')})` : '';
        lines.push(`  ${s.order}. ${s.command}${deps}`);
        if (s.description) lines.push(`     ${s.description}`);
      }
    }
    if (result.rationale) lines.push('', `Rationale: ${result.rationale}`);
    lines.push('', 'Say "execute this plan" or run individual steps.');

    return {
      ok: true,
      summary: lines.join('\n'),
      actions: [executed(a)],
      sessionEvents: [{ kind: 'plan_generated', detail: `Chat: plan "${theme}"` }],
    };
  },
};

// --- Tool: explain-why ---

const explainWhyTool: ChatTool = {
  name: 'explain-why',
  description: 'Explain causal reasons for simulation behavior',
  intents: ['explain_why'],
  mutates: false,
  async execute(p: ChatToolParams): Promise<ChatToolResult> {
    const question = p.params.question ?? p.userMessage;
    const state = p.params.state;
    if (!state) {
      return {
        ok: false,
        summary: 'I need simulation state data to explain causality. Pipe the relevant JSON.',
        actions: [],
      };
    }
    const a = action('explain-why', `Explain: "${question}"`, false);
    const result = await explainWhy(p.client, {
      question, state, sessionContext: p.sessionContext,
    });
    if (!result.ok) return { ok: false, summary: result.error, actions: [failed(a, result.error)] };
    return { ok: true, summary: result.text, actions: [executed(a)] };
  },
};

// --- Tool: explain-state ---

const explainStateTool: ChatTool = {
  name: 'explain-state',
  description: 'Explain the current state of artifacts or simulation',
  intents: ['explain_state'],
  mutates: false,
  async execute(p: ChatToolParams): Promise<ChatToolResult> {
    // If we have session context, use suggest-next as the best "state explainer"
    if (!p.session) {
      return { ok: false, summary: 'No active session to explain.', actions: [] };
    }
    const a = action('suggest-next', 'Analyze session state', false);
    const result = await suggestNext(p.client, {
      sessionState: p.sessionContext ?? renderSessionContext(p.session),
      recentActivity: `User asked: ${p.userMessage}`,
    });
    if (!result.ok) return { ok: false, summary: result.error, actions: [failed(a, result.error)] };
    return { ok: true, summary: result.text, actions: [executed(a)] };
  },
};

// --- Tool: apply-content ---

const applyContentTool: ChatTool = {
  name: 'apply-content',
  description: 'Preview and write content to disk (requires confirmation)',
  intents: ['apply_content'],
  mutates: true,
  async execute(p: ChatToolParams): Promise<ChatToolResult> {
    const content = p.params.content;
    const targetPath = p.params.targetPath;
    if (!content) {
      return { ok: false, summary: 'No content to write. Generate something first.', actions: [] };
    }
    if (!targetPath) {
      return { ok: false, summary: 'Where should I write it? Specify a file path.', actions: [] };
    }

    const a = action('apply-preview', `Preview write to ${targetPath}`, true);
    // Thread projectRoot through so preview and confirmed write share one sandbox.
    const preview = await generatePreview({ content, targetPath, projectRoot: p.projectRoot });
    return {
      ok: true,
      summary: preview.preview,
      actions: [executed(a, 'Preview generated')],
      pendingWrite: {
        content,
        suggestedPath: targetPath,
        label: p.params.label ?? targetPath,
        previewShown: true,
      },
    };
  },
};

// --- Tool: emit-pack ---
//
// F-35cc73ce: the guided /build path never assembled/wrote content/pack.json
// — the default ReplayProducer loads only from that conventional path, so a
// host who only ran /build ticked an empty world. Like every other
// content-writing tool in this registry (scaffoldTool, applyContentTool,
// tuneApplyTool — the only two other `mutates: true` tools, both
// pendingWrite-based, zero exceptions), this stages the assembled pack as a
// pendingWrite rather than writing synchronously: "never writes without
// consent" (this file's own header contract) applies to emit-pack the same
// as everything else, even though the standalone `ai emit-pack --write` CLI
// command itself writes unconditionally with no confirmation step.

const emitPackTool: ChatTool = {
  name: 'emit-pack',
  description: 'Assemble content/pack.json from the project\'s authored YAML/JSON (requires confirmation)',
  intents: ['emit_pack'],
  mutates: true,
  async execute(p: ChatToolParams): Promise<ChatToolResult> {
    const a = action('emit-pack', 'Assemble ContentPack JSON from project files', true);
    const assembled = await assembleContentPack(p.projectRoot, {
      session: p.session ? { name: p.session.name, themes: p.session.themes } : undefined,
    });
    if (!assembled.load.ok) {
      const errors = assembled.load.errors.slice(0, 5).map((e) => `  - ${e.path}: ${e.message}`);
      const more = assembled.load.errors.length > 5 ? `\n  - ...and ${assembled.load.errors.length - 5} more` : '';
      const summary = `emit-pack: refusing to stage a write — ${assembled.load.errors.length} validation error(s):\n${errors.join('\n')}${more}`;
      return { ok: false, summary, actions: [failed(a, assembled.load.summary)] };
    }
    const content = packJson(assembled.pack);
    const suggestedPath = 'content/pack.json';
    return {
      ok: true,
      summary: `${formatEmitPackReport(assembled)}\n\nYou can save this with: "write this to ${suggestedPath}"`,
      output: content,
      actions: [executed(a, `Assembled ${assembled.filesRead.length} file(s)`)],
      sessionEvents: [{ kind: 'pack_emitted', detail: `emit-pack: valid (${assembled.filesRead.length} files)` }],
      pendingWrite: { content, suggestedPath, label: 'content/pack.json' },
    };
  },
};

// --- Tool: help ---

const helpTool: ChatTool = {
  name: 'help',
  description: 'Show what chat can do',
  intents: ['help'],
  mutates: false,
  async execute(): Promise<ChatToolResult> {
    const help = [
      'I can help you design game worlds. Here\'s what I can do:',
      '',
      'Design:',
      '  "Generate a room about a haunted library"',
      '  "Create a faction of paranoid librarians"',
      '  "Create a dialogue for the chapel pilgrim"',
      '  "Create an entity / ability / status from a theme"',
      '  "Plan a new district around smuggling"',
      '',
      'Iterate:',
      '  "Critique this content" (with YAML)',
      '  "Improve this quest — make it harder"',
      '',
      'Analyze:',
      '  "What should I do next?"',
      '  "Why did the guards never escalate?"',
      '  "Compare these two replays"',
      '  "Analyze this replay"',
      '',
      'Session:',
      '  "What\'s in my session?"',
      '  "Show me open issues"',
      '',
      'Apply:',
      '  "Write this to chapel.yaml"',
      '  (Always previews first, writes only with confirmation)',
      '',
      'Everything I do maps to an explicit engine command.',
      'I\'ll always tell you what I\'m running before doing it.',
    ];
    return { ok: true, summary: help.join('\n'), actions: [] };
  },
};

// --- Tool: context-info ---

const contextInfoTool: ChatTool = {
  name: 'context-info',
  description: 'Show what context and sources chat is currently using',
  intents: ['context_info'],
  mutates: false,
  async execute(p: ChatToolParams): Promise<ChatToolResult> {
    // This tool returns a message directing users to /context and /sources
    // The actual snapshot display is handled by the engine/shell
    const a = action('context-info', 'Show context transparency', false);
    return {
      ok: true,
      summary: [
        'Context transparency:',
        '',
        'Use /context in chat to see a full breakdown of:',
        '  - What was retrieved and from where',
        '  - Which memory classes are active',
        '  - Budget allocation across sources',
        '  - Which personality profile is active',
        '',
        'Use /sources for a condensed list of retrieved sources.',
        '',
        'The last context snapshot is updated with every message you send.',
      ].join('\n'),
      actions: [executed(a)],
    };
  },
};

// --- Tool: smart-plan ---

const smartPlanTool: ChatTool = {
  name: 'smart-plan',
  description: 'Generate a session-aware action plan based on current state',
  intents: ['show_plan'],
  mutates: false,
  async execute(p: ChatToolParams): Promise<ChatToolResult> {
    const a = action('smart-plan', 'Generate session-aware action plan', false);
    const plan = planFromSession(p.session, p.params.goal ?? undefined);
    const formatted = formatPlan(plan);

    return {
      ok: true,
      summary: formatted,
      actions: [executed(a, `${plan.steps.length}-step plan generated`)],
      sessionEvents: plan.steps.length > 0
        ? [{ kind: 'plan_generated', detail: `Smart plan: ${plan.goal} (${plan.steps.length} steps)` }]
        : undefined,
    };
  },
};

// --- Tool: recommend ---

const recommendTool: ChatTool = {
  name: 'recommend',
  description: 'Generate prioritized recommendations based on session state',
  intents: ['recommend'],
  mutates: false,
  async execute(p: ChatToolParams): Promise<ChatToolResult> {
    const a = action('recommend', 'Generate session-aware recommendations', false);
    const recSet = generateRecommendations(p.session);
    const formatted = formatRecommendations(recSet);

    return {
      ok: true,
      summary: formatted,
      actions: [executed(a, `${recSet.recommendations.length} recommendation(s)`)],
    };
  },
};

// --- Tool: build-plan ---

const buildPlanTool: ChatTool = {
  name: 'build-plan',
  description: 'Generate a session-aware build plan from a high-level goal',
  intents: ['build_goal'],
  mutates: false,
  async execute(p: ChatToolParams): Promise<ChatToolResult> {
    const goal = p.params.goal ?? p.userMessage;
    if (!goal) {
      return { ok: false, summary: 'I need a build goal. Example: "build a rumor-driven market district"', actions: [] };
    }

    const a = action('build-plan', `Generate build plan: "${goal}"`, false);
    const plan = generateBuildPlan(goal, p.session);
    const formatted = formatBuildPlan(plan);

    return {
      ok: true,
      summary: formatted,
      output: JSON.stringify(plan),
      actions: [executed(a, `${plan.steps.length}-step plan generated`)],
      sessionEvents: [{ kind: 'build_plan_created', detail: `Build: ${goal} (${plan.steps.length} steps)` }],
    };
  },
};

// --- Tool: analyze-balance ---

const analyzeBalanceTool: ChatTool = {
  name: 'analyze-balance',
  description: 'Analyze replay data for balance issues (difficulty, pacing, escalation)',
  intents: ['analyze_balance'],
  mutates: false,
  async execute(p: ChatToolParams): Promise<ChatToolResult> {
    const replay = p.params.replay ?? p.params.content;
    if (!replay) {
      return { ok: false, summary: 'I need replay data to analyze balance. Pipe JSON replay output.', actions: [] };
    }
    const a = action('analyze-balance', 'Analyze replay for balance issues', false);
    const analysis = analyzeBalance(replay, p.session);
    return {
      ok: true,
      summary: formatBalanceAnalysis(analysis),
      output: JSON.stringify(analysis),
      actions: [executed(a, `${analysis.findings.length} finding(s)`)],
      sessionEvents: [{ kind: 'balance_analyzed', detail: `Balance: ${analysis.findings.length} finding(s)` }],
    };
  },
};

// --- Tool: compare-intent ---

const compareIntentTool: ChatTool = {
  name: 'compare-intent',
  description: 'Compare design intent against actual simulation outcomes',
  intents: ['compare_intent'],
  mutates: false,
  async execute(p: ChatToolParams): Promise<ChatToolResult> {
    const replay = p.params.replay ?? p.params.content;
    const intentText = p.params.intent ?? p.params.designIntent;
    if (!replay) {
      return { ok: false, summary: 'I need replay data to compare against intent. Pipe JSON replay output.', actions: [] };
    }
    if (!intentText) {
      return { ok: false, summary: 'I need a design intent specification. Provide targetMood and desiredOutcomes.', actions: [] };
    }
    const a = action('compare-intent', 'Compare design intent vs replay outcomes', false);
    const intent = parseDesignIntent(intentText);
    const comparison = compareIntent(intent, replay, p.session);
    return {
      ok: true,
      summary: formatIntentComparison(comparison),
      output: JSON.stringify(comparison),
      actions: [executed(a, comparison.overallStatus.replace(/_/g, ' '))],
      sessionEvents: [{ kind: 'intent_compared', detail: `Intent: ${comparison.overallStatus}` }],
    };
  },
};

// --- Tool: analyze-window ---

const analyzeWindowTool: ChatTool = {
  name: 'analyze-window',
  description: 'Analyze a specific tick range in replay data',
  intents: ['analyze_window'],
  mutates: false,
  async execute(p: ChatToolParams): Promise<ChatToolResult> {
    const replay = p.params.replay ?? p.params.content;
    const startTick = parseInt(p.params.startTick ?? '0', 10);
    const endTick = parseInt(p.params.endTick ?? '0', 10);
    if (!replay) {
      return { ok: false, summary: 'I need replay data and a tick range. Example: "analyze ticks 1-20"', actions: [] };
    }
    if (endTick <= startTick) {
      return { ok: false, summary: 'Invalid tick range. Provide startTick and endTick (e.g. ticks 1-20).', actions: [] };
    }
    const a = action('analyze-window', `Analyze ticks ${startTick}–${endTick}`, false);
    const analysis = analyzeWindow(replay, startTick, endTick, p.params.focus);
    return {
      ok: true,
      summary: formatWindowAnalysis(analysis),
      output: JSON.stringify(analysis),
      actions: [executed(a, `${analysis.findings.length} finding(s)`)],
      sessionEvents: [{ kind: 'window_analyzed', detail: `Window ${startTick}–${endTick}: ${analysis.findings.length} finding(s)` }],
    };
  },
};

// --- Tool: suggest-fixes ---

const suggestFixesTool: ChatTool = {
  name: 'suggest-fixes',
  description: 'Suggest actionable fixes based on balance findings',
  intents: ['suggest_fixes'],
  mutates: false,
  async execute(p: ChatToolParams): Promise<ChatToolResult> {
    // Try to get findings from params or from a prior analysis
    let findings;
    const raw = p.params.findings ?? p.params.content;
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        findings = parsed.findings ?? parsed;
      } catch {
        return { ok: false, summary: 'Could not parse balance findings. Run analyze-balance first.', actions: [] };
      }
    }
    if (!findings || !Array.isArray(findings)) {
      return { ok: false, summary: 'I need balance findings to suggest fixes. Run analyze-balance first.', actions: [] };
    }
    const a = action('suggest-fixes', 'Generate suggested fixes from findings', false);
    const fixes = suggestFixes(findings);
    return {
      ok: true,
      summary: formatSuggestedFixes(fixes),
      output: JSON.stringify(fixes),
      actions: [executed(a, `${fixes.length} fix(es) suggested`)],
      sessionEvents: [{ kind: 'fixes_suggested', detail: `Fixes: ${fixes.length} suggestion(s)` }],
    };
  },
};

// --- Tool: compare-scenarios ---

const compareScenariosTool: ChatTool = {
  name: 'compare-scenarios',
  description: 'Compare before/after scenario revisions for balance changes',
  intents: ['compare_scenarios'],
  mutates: false,
  async execute(p: ChatToolParams): Promise<ChatToolResult> {
    const { before, after } = p.params;
    if (!before || !after) {
      return { ok: false, summary: 'I need before and after replay data to compare scenarios.', actions: [] };
    }
    const a = action('compare-scenarios', 'Compare scenario revisions', false);
    const intentText = p.params.intent ?? p.params.designIntent;
    const intent = intentText ? parseDesignIntent(intentText) : undefined;
    const comparison = compareScenarios(before, after, intent);
    return {
      ok: true,
      summary: formatScenarioComparison(comparison),
      output: JSON.stringify(comparison),
      actions: [executed(a, comparison.verdict)],
      sessionEvents: [{ kind: 'scenarios_compared', detail: `Comparison: ${comparison.verdict}` }],
    };
  },
};

// --- Tool: tune-plan ---

const tunePlanTool: ChatTool = {
  name: 'tune-plan',
  description: 'Generate a guided tuning plan from a tuning goal',
  intents: ['tune_goal'],
  mutates: false,
  async execute(p: ChatToolParams): Promise<ChatToolResult> {
    const goal = p.params.goal ?? p.userMessage;
    if (!goal) {
      return { ok: false, summary: 'I need a tuning goal. Example: "tune increase paranoia"', actions: [] };
    }
    const a = action('tune-plan', `Generate tuning plan: "${goal}"`, false);
    const plan = generateTuningPlan(goal, p.session);
    return {
      ok: true,
      summary: formatTuningPlan(plan),
      output: JSON.stringify(plan),
      actions: [executed(a, `${plan.steps.length}-step plan`)],
      sessionEvents: [{ kind: 'tune_plan_created', detail: `Tune: ${goal} (${plan.steps.length} steps)` }],
    };
  },
};

// --- Tool: tune-bundles ---

const tuneBundlesTool: ChatTool = {
  name: 'tune-bundles',
  description: 'Group balance findings into systemic fix bundles with config patches',
  intents: ['tune_bundles'],
  mutates: false,
  async execute(p: ChatToolParams): Promise<ChatToolResult> {
    const findingsRaw = p.params.findings ?? p.params.content;
    if (!findingsRaw) {
      return { ok: false, summary: 'I need balance findings to create bundles. Run analyze-balance first.', actions: [] };
    }
    let findings;
    try { findings = JSON.parse(findingsRaw); } catch { findings = null; }
    if (!findings || !Array.isArray(findings)) {
      return { ok: false, summary: 'I need balance findings to create bundles. Run analyze-balance first.', actions: [] };
    }
    const a = action('tune-bundles', 'Create fix bundles from findings', false);
    const fixes = suggestFixes(findings);
    const bundles = bundleFindings(findings, fixes);
    return {
      ok: true,
      summary: formatTuningBundles(bundles),
      output: JSON.stringify(bundles),
      actions: [executed(a, `${bundles.length} bundle(s) created`)],
      sessionEvents: [{ kind: 'tuning_bundle_created', detail: `Bundles: ${bundles.length}` }],
    };
  },
};

// --- Tool: tune-preview ---

const tunePreviewTool: ChatTool = {
  name: 'tune-preview',
  description: 'Preview proposed config patches from a tuning plan',
  intents: ['tune_preview'],
  mutates: false,
  async execute(p: ChatToolParams): Promise<ChatToolResult> {
    const goal = p.params.goal ?? 'tuning';
    const findingsRaw = p.params.findings ?? p.params.content;
    if (!findingsRaw) {
      return { ok: false, summary: 'No findings available. Run analyze-balance first, then preview patches.', actions: [] };
    }
    let findings;
    try { findings = JSON.parse(findingsRaw); } catch { findings = null; }
    if (!findings || !Array.isArray(findings)) {
      return { ok: false, summary: 'No findings available. Run analyze-balance first, then preview patches.', actions: [] };
    }
    const a = action('tune-preview', 'Preview config patches', false);
    const fixes = suggestFixes(findings);
    const preview = buildPatchPreview(goal, findings, fixes, p.session);
    return {
      ok: true,
      summary: formatPatchPreview(preview),
      output: JSON.stringify(preview),
      actions: [executed(a, `${preview.patches.length} patch(es) previewed`)],
      sessionEvents: [{ kind: 'tuning_step_previewed', detail: `Preview: ${preview.patches.length} patch(es)` }],
    };
  },
};

// --- Tool: tune-apply ---

const tuneApplyTool: ChatTool = {
  name: 'tune-apply',
  description: 'Apply a tuning patch bundle as pending write (requires confirmation)',
  intents: ['tune_apply'],
  mutates: true,
  async execute(p: ChatToolParams): Promise<ChatToolResult> {
    const patchesRaw = p.params.patches;
    const bundleName = p.params.bundleName ?? 'tuning patch';
    if (!patchesRaw) {
      return { ok: false, summary: 'No patches to apply. Run tune-preview first.', actions: [] };
    }
    let patches;
    try { patches = JSON.parse(patchesRaw); } catch { patches = null; }
    if (!patches || !Array.isArray(patches) || patches.length === 0) {
      return { ok: false, summary: 'No valid patches to apply.', actions: [] };
    }
    const a = action('tune-apply', `Apply ${bundleName}`, true);
    const yamlLines: string[] = [`# Config patch: ${bundleName}`];
    for (const patch of patches) {
      const unit = patch.unit ? ` ${patch.unit}` : '';
      yamlLines.push(`${patch.path}:`);
      yamlLines.push(`  ${patch.field}: ${patch.newValue}  # was: ${patch.oldValue}${unit}`);
    }
    const content = yamlLines.join('\n');
    return {
      ok: true,
      summary: `Patch ready: ${patches.length} config change(s) for ${bundleName}.\nSay "yes" to apply.`,
      output: content,
      actions: [executed(a, `${patches.length} patch(es) staged`)],
      pendingWrite: {
        content,
        suggestedPath: `tuning-${bundleName.toLowerCase().replace(/\s+/g, '-')}.yaml`,
        label: bundleName,
      },
      sessionEvents: [{ kind: 'tuning_step_applied', detail: `Applied: ${bundleName} (${patches.length} patches)` }],
    };
  },
};

// --- Tool: experiment-run ---

const experimentRunTool: ChatTool = {
  name: 'experiment-run',
  description: 'Run a deterministic experiment batch across multiple seeds',
  intents: ['experiment_run'],
  mutates: false,
  async execute(p: ChatToolParams): Promise<ChatToolResult> {
    const rawRuns = (p.params.runs ?? '20').trim();
    const runs = /^\d+$/.test(rawRuns) ? parseInt(rawRuns, 10) : Number.NaN;
    const label = p.params.label ?? 'experiment';

    if (!Number.isSafeInteger(runs) || runs < 1 || runs > 1000) {
      return { ok: false, summary: 'Run count must be an integer between 1 and 1000.', actions: [] };
    }

    let seedStart = 1;
    if (p.params.seedStart !== undefined || p.params.seed !== undefined) {
      const rawSeed = (p.params.seedStart ?? p.params.seed ?? '').trim();
      const parsedSeed = /^\d+$/.test(rawSeed) ? parseInt(rawSeed, 10) : Number.NaN;
      if (!Number.isSafeInteger(parsedSeed) || parsedSeed < 0) {
        return { ok: false, summary: 'Seed must be a non-negative integer.', actions: [] };
      }
      seedStart = parsedSeed;
    }

    let tickLimit: number | undefined;
    if (p.params.tickLimit !== undefined || p.params.ticks !== undefined) {
      const rawTicks = (p.params.tickLimit ?? p.params.ticks ?? '').trim();
      const parsedTicks = /^\d+$/.test(rawTicks) ? parseInt(rawTicks, 10) : Number.NaN;
      if (!Number.isSafeInteger(parsedTicks) || parsedTicks < 1 || parsedTicks > 1000) {
        return { ok: false, summary: 'Tick limit must be a positive integer between 1 and 1000.', actions: [] };
      }
      tickLimit = parsedTicks;
    }

    const a = action('experiment-run', `Run ${runs} experiment(s) as "${label}"`, false);

    const contentPath = p.params.contentPath ?? p.params.content;
    const allowSynthetic = p.params.allowSynthetic === 'true';
    const producer = (contentPath || allowSynthetic)
      ? createDefaultReplayProducer({
        projectRoot: p.projectRoot,
        ...(contentPath ? { contentPath } : {}),
        ...(allowSynthetic ? { allowSyntheticFallback: true } : {}),
      })
      : (p.replayProducer ?? createDefaultReplayProducer({ projectRoot: p.projectRoot }));
    const spec: ExperimentSpec = {
      id: label,
      label,
      runs,
      seedStart,
      ...(tickLimit !== undefined ? { tickLimit } : {}),
    };
    const summary = runExperiment(spec, producer);
    return {
      ok: true,
      summary: [
        `Experiment: "${label}" — ${summary.completedRuns} completed, ${summary.failedRuns} failed`,
        '',
        formatExperimentSummary(summary),
      ].join('\n'),
      output: JSON.stringify(summary),
      actions: [executed(a, `${summary.completedRuns}-run experiment completed`)],
      sessionEvents: [
        { kind: 'experiment_plan_created', detail: `Experiment: ${label} (${summary.completedRuns} runs)` },
      ],
    };
  },
};

// --- Tool: experiment-sweep ---

const experimentSweepTool: ChatTool = {
  name: 'experiment-sweep',
  description: 'Sweep a tunable parameter across a range with experiment batches',
  intents: ['experiment_sweep'],
  mutates: false,
  async execute(p: ChatToolParams): Promise<ChatToolResult> {
    if (!p.params.param) {
      return { ok: false, summary: 'I need a parameter name to sweep. Example: "sweep rumorClarity from 0.4 to 0.8"', actions: [] };
    }

    const validated = parseAndValidateSweepArgs({
      param: p.params.param,
      from: p.params.from ?? '0.3',
      to: p.params.to ?? '0.8',
      step: p.params.step ?? '0.1',
      runs: p.params.runs ?? '10',
    });
    if (!validated.ok) {
      return { ok: false, summary: validated.error, actions: [] };
    }

    const { param, from, to, step, runs, values, effectiveValues, totalRuns } = validated;

    // Optional seed & tick limit validation
    let seedStart = 1;
    if (p.params.seedStart !== undefined || p.params.seed !== undefined) {
      const rawSeed = (p.params.seedStart ?? p.params.seed ?? '').trim();
      const parsedSeed = /^\d+$/.test(rawSeed) ? parseInt(rawSeed, 10) : Number.NaN;
      if (!Number.isSafeInteger(parsedSeed) || parsedSeed < 0) {
        return { ok: false, summary: 'Seed must be a non-negative integer.', actions: [] };
      }
      seedStart = parsedSeed;
    }

    let tickLimit: number | undefined;
    if (p.params.tickLimit !== undefined || p.params.ticks !== undefined) {
      const rawTicks = (p.params.tickLimit ?? p.params.ticks ?? '').trim();
      const parsedTicks = /^\d+$/.test(rawTicks) ? parseInt(rawTicks, 10) : Number.NaN;
      if (!Number.isSafeInteger(parsedTicks) || parsedTicks < 1 || parsedTicks > 1000) {
        return { ok: false, summary: 'Tick limit must be a positive integer between 1 and 1000.', actions: [] };
      }
      tickLimit = parsedTicks;
    }

    const planOnly = p.params.planOnly === 'true' || p.params.dryRun === 'true';
    const a = action('experiment-sweep', `Sweep ${param} from ${from} to ${to} step ${step}`, false);

    if (planOnly) {
      const plan = generateExperimentPlan(`sweep ${param}`, p.session);
      return {
        ok: true,
        summary: [
          `Parameter sweep plan (dry-run): ${param}`,
          `Range: ${from} → ${to} (step ${step}, ${values.length} points)`,
          `Runs per point: ${runs}`,
          `Total estimated runs: ${totalRuns}`,
          '',
          formatExperimentPlan(plan),
        ].join('\n'),
        output: JSON.stringify({ param, from, to, step, runs, values, effectiveValues, pointCount: effectiveValues.length, planOnly: true }),
        actions: [executed(a, `${effectiveValues.length}-point sweep planned`)],
        sessionEvents: [
          { kind: 'experiment_started', detail: `Sweep plan: ${param} (${from}→${to}, ${effectiveValues.length} points)` },
        ],
      };
    }

    const contentPath = p.params.contentPath ?? p.params.content;
    const allowSynthetic = p.params.allowSynthetic === 'true';
    const producer = (contentPath || allowSynthetic)
      ? createDefaultReplayProducer({
        projectRoot: p.projectRoot,
        ...(contentPath ? { contentPath } : {}),
        ...(allowSynthetic ? { allowSyntheticFallback: true } : {}),
      })
      : (p.replayProducer ?? createDefaultReplayProducer({ projectRoot: p.projectRoot }));

    const sweepResult = runParameterSweep(
      {
        param,
        values: effectiveValues,
        baseExperiment: {
          id: `sweep_${param}`,
          label: `sweep ${param}`,
          runs,
          seedStart,
          ...(tickLimit !== undefined ? { tickLimit } : {}),
        },
      },
      producer,
    );

    return {
      ok: true,
      summary: formatParameterSweepResult(sweepResult),
      output: JSON.stringify(sweepResult),
      actions: [executed(a, `${sweepResult.points.length}-point sweep completed`)],
      sessionEvents: [
        { kind: 'experiment_sweep_completed', detail: `Sweep: ${param} (${from}→${to}, ${sweepResult.points.length} points)` },
      ],
    };
  },
};

// --- Tool: experiment-compare ---

const experimentCompareTool: ChatTool = {
  name: 'experiment-compare',
  description: 'Compare two experiment summaries (baseline vs tuned)',
  intents: ['experiment_compare'],
  mutates: false,
  async execute(p: ChatToolParams): Promise<ChatToolResult> {
    const beforeRaw = p.params.before ?? p.params.content;
    const afterRaw = p.params.after;
    if (!beforeRaw || !afterRaw) {
      return { ok: false, summary: 'I need both before and after experiment summaries to compare.', actions: [] };
    }

    let before: ExperimentSummary;
    let after: ExperimentSummary;
    try {
      before = JSON.parse(beforeRaw) as ExperimentSummary;
      after = JSON.parse(afterRaw) as ExperimentSummary;
    } catch {
      return { ok: false, summary: 'Could not parse experiment summaries. Provide valid JSON.', actions: [] };
    }

    const a = action('experiment-compare', 'Compare experiment summaries', false);
    const comparison = compareExperiments(before, after);

    return {
      ok: true,
      summary: formatExperimentComparison(comparison),
      output: JSON.stringify(comparison),
      actions: [executed(a, comparison.verdict)],
      sessionEvents: [
        { kind: 'experiment_compared', detail: `Comparison: ${comparison.verdict}` },
      ],
    };
  },
};

// --- Tool: experiment-plan ---

const experimentPlanTool: ChatTool = {
  name: 'experiment-plan',
  description: 'Generate an experiment plan from a goal',
  intents: ['experiment_plan'],
  mutates: false,
  async execute(p: ChatToolParams): Promise<ChatToolResult> {
    const goal = p.params.goal ?? p.userMessage;
    if (!goal) {
      return { ok: false, summary: 'I need an experiment goal. Example: "experiment plan compare baseline vs tuned"', actions: [] };
    }
    const a = action('experiment-plan', `Plan experiment: "${goal}"`, false);
    const plan = generateExperimentPlan(goal, p.session);

    return {
      ok: true,
      summary: formatExperimentPlan(plan),
      output: JSON.stringify(plan),
      actions: [executed(a, `${plan.steps.length}-step experiment plan`)],
      sessionEvents: [
        { kind: 'experiment_plan_created', detail: `Experiment plan: ${goal} (${plan.steps.length} steps)` },
      ],
    };
  },
};

// --- Tool: studio-status (P1 Dashboard) ---

const studioStatusTool: ChatTool = {
  name: 'studio-status',
  description: 'Show the Studio UX dashboard: session overview, issues, experiments, suggested actions',
  intents: ['studio_status'],
  mutates: false,
  async execute(p: ChatToolParams): Promise<ChatToolResult> {
    const snapshot = buildStudioSnapshot(p.session ?? null, {
      lastExperiment: p.engineState?.lastExperiment ?? null,
      baselineExperiment: p.engineState?.baselineExperiment ?? null,
      lastAnalysis: p.engineState?.lastAnalysis ?? null,
      activeBuild: p.engineState?.activeBuild ?? null,
      activeTuning: p.engineState?.activeTuning ?? null,
    });
    return {
      ok: true,
      summary: formatStudioDashboard(snapshot),
      actions: [executed(action('studio-status', 'Show studio dashboard', false))],
      sessionEvents: [{ kind: 'studio_dashboard_viewed', detail: 'Studio dashboard' }],
    };
  },
};

// --- Tool: studio-history (P2 History Browser) ---

const studioHistoryTool: ChatTool = {
  name: 'studio-history',
  description: 'Browse session event history with filters',
  intents: ['studio_history'],
  mutates: false,
  async execute(p: ChatToolParams): Promise<ChatToolResult> {
    if (!p.session) {
      return { ok: true, summary: 'No active session.', actions: [] };
    }
    const filter: HistoryFilter = {
      tail: p.params.tail ? parseInt(p.params.tail, 10) : undefined,
      type: p.params.type as HistoryFilter['type'],
      grep: p.params.grep,
      group: p.params.group as HistoryFilter['group'],
    };
    const events = filterHistory(p.session, filter);
    return {
      ok: true,
      summary: formatHistoryBrowser(events, p.session, filter),
      actions: [executed(action('studio-history', 'Browse session history', false))],
    };
  },
};

// --- Tool: studio-issues (P3 Issue Browser) ---

const studioIssuesTool: ChatTool = {
  name: 'studio-issues',
  description: 'Browse session issues with severity/status filters',
  intents: ['studio_issues'],
  mutates: false,
  async execute(p: ChatToolParams): Promise<ChatToolResult> {
    if (!p.session) {
      return { ok: true, summary: 'No active session.', actions: [] };
    }
    const filter: IssueFilter = {
      status: (p.params.status as 'open' | 'resolved') ?? 'open',
      severity: p.params.severity as IssueFilter['severity'],
      bucket: p.params.bucket,
      grep: p.params.grep,
    };
    const issues = filterIssues(p.session, filter);
    return {
      ok: true,
      summary: formatIssueBrowser(issues, p.session, filter),
      actions: [executed(action('studio-issues', 'Browse session issues', false))],
    };
  },
};

// --- Tool: studio-findings (P3 Finding Browser) ---

const studioFindingsTool: ChatTool = {
  name: 'studio-findings',
  description: 'Browse combined balance and experiment findings',
  intents: ['studio_findings'],
  mutates: false,
  async execute(p: ChatToolParams): Promise<ChatToolResult> {
    const filter: FindingFilter = {
      source: p.params.source as FindingFilter['source'],
      severity: p.params.severity as FindingFilter['severity'],
      artifact: p.params.artifact,
      recent: p.params.recent === 'true' || p.params.recent === '1' || undefined,
    };
    const findings = gatherFindings(
      p.engineState?.lastAnalysis ?? null,
      p.engineState?.lastExperiment ?? null,
      filter,
    );
    return {
      ok: true,
      summary: formatFindingBrowser(findings),
      actions: [executed(action('studio-findings', 'Browse findings', false))],
    };
  },
};

// --- Tool: studio-experiments (P4 Experiment Browser) ---

const studioExperimentsTool: ChatTool = {
  name: 'studio-experiments',
  description: 'Browse experiment results and comparisons',
  intents: ['studio_experiments'],
  mutates: false,
  async execute(p: ChatToolParams): Promise<ChatToolResult> {
    const experiments: ExperimentSummary[] = [];
    if (p.engineState?.lastExperiment) experiments.push(p.engineState.lastExperiment);
    if (p.engineState?.baselineExperiment) experiments.push(p.engineState.baselineExperiment);

    const comparison = (experiments.length >= 2)
      ? compareExperiments(experiments[0], experiments[1])
      : undefined;

    return {
      ok: true,
      summary: formatExperimentBrowser(experiments, comparison ?? undefined),
      actions: [executed(action('studio-experiments', 'Browse experiments', false))],
    };
  },
};

// --- Registry ---

const ALL_TOOLS: ChatTool[] = [
  suggestNextTool,
  sessionInfoTool,
  scaffoldTool,
  critiqueTool,
  improveTool,
  compareReplaysTool,
  analyzeReplayTool,
  planTool,
  explainWhyTool,
  explainStateTool,
  applyContentTool,
  emitPackTool,
  helpTool,
  contextInfoTool,
  smartPlanTool,
  recommendTool,
  buildPlanTool,
  analyzeBalanceTool,
  compareIntentTool,
  analyzeWindowTool,
  suggestFixesTool,
  compareScenariosTool,
  tunePlanTool,
  tuneBundlesTool,
  tunePreviewTool,
  tuneApplyTool,
  experimentRunTool,
  experimentSweepTool,
  experimentCompareTool,
  experimentPlanTool,
  studioStatusTool,
  studioHistoryTool,
  studioIssuesTool,
  studioFindingsTool,
  studioExperimentsTool,
];

/**
 * Find the best tool for a given intent.
 */
export function findToolForIntent(intent: string): ChatTool | undefined {
  return ALL_TOOLS.find(t => t.intents.includes(intent as never));
}

/**
 * Get all registered tools.
 */
export function getAllTools(): ChatTool[] {
  return [...ALL_TOOLS];
}
