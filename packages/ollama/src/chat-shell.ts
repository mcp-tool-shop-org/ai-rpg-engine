// Chat shell — interactive REPL for conversational engine use.
// Runs a readline loop: prompt → engine.process → print → repeat.
// Supports /commands for meta-actions.

import { createInterface } from 'node:readline';
import type { OllamaTextClient } from './client.js';
import { formatModelsReport } from './client.js';
import { createChatEngine, type ChatEngine } from './chat-engine.js';
import { createTranscript, addToTranscript, saveTranscript, defaultTranscriptPath } from './chat-transcript.js';
import type { ChatMessage, ChatTranscript } from './chat-types.js';
import { formatContextSnapshot, formatSources, formatLoadoutHistory } from './chat-context-browser.js';
import { formatLoadoutRoute } from './chat-loadout.js';
import {
  generateBuildPlan, createBuildState, formatBuildPlan,
  formatBuildPreview, formatBuildStatus, buildDiagnostics, formatBuildDiagnostics,
} from './chat-build-planner.js';
import {
  analyzeBalance, formatBalanceAnalysis,
  parseDesignIntent, compareIntent, formatIntentComparison,
  analyzeWindow, formatWindowAnalysis,
  suggestFixes, formatSuggestedFixes,
  compareScenarios, formatScenarioComparison,
  generateTuningPlan, createTuningState, formatTuningPlan, formatTuningStatus,
} from './chat-balance-analyzer.js';
import {
  bundleFindings, buildPatchPreview, generatePatchYaml,
  formatPatchPreview, formatTuningBundles, formatReplayImpact,
  predictImpact, generateOperationalPlan,
} from './chat-tuning-engine.js';
import {
  generateExperimentPlan, formatExperimentPlan,
  formatExperimentSummary, formatExperimentComparison,
  formatParameterSweepResult, formatRunResults,
  compareExperiments, parseAndValidateSweepArgs,
  runExperiment, runParameterSweep,
  type ExperimentSpec, type ExperimentSummary,
} from './chat-experiments.js';
import { createDefaultReplayProducer, loadProjectPack } from './replay-producer.js';
import {
  tryLoadSession, listSessions, formatSessionList, switchSession, exportSession,
  loadSession, saveSession,
} from './session.js';
import { importSessionArtifacts } from './session-import.js';
import { assembleContentPack, defaultPackWritePath, formatEmitPackReport, packJson } from './commands/emit-pack.js';
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { withinRootReal, resolveUnderRoot, writeFileNoFollow } from './apply-preview.js';
import {
  resolveAlias, formatGroupedHelp,
  buildStudioSnapshot, formatStudioDashboard,
  filterHistory, formatHistoryBrowser,
  filterIssues, formatIssueBrowser,
  gatherFindings, formatFindingBrowser,
  formatExperimentBrowser,
  formatOnboarding,
  setDisplayMode, getDisplayMode, formatHeading,
  type HistoryFilter, type IssueFilter, type FindingFilter, type DisplayMode,
} from './chat-studio.js';

export type ChatShellOptions = {
  client: OllamaTextClient;
  projectRoot: string;
  /** Active session model name (for `/models`; falls back to client.model / resolveConfig().model). */
  configuredModel?: string;
  maxMemory?: number;
  saveTranscripts?: boolean;
  transcriptDir?: string;
  /** Honor `ai chat --write <path>` — JSONL destination, sandboxed via saveTranscript. */
  transcriptPath?: string;
  /** Enable loadout-guided context routing. */
  loadoutEnabled?: boolean;
  /** Input stream override (default process.stdin). Exposed for tests. */
  input?: NodeJS.ReadableStream;
  /** Output stream override (default process.stdout). Exposed for tests. */
  output?: NodeJS.WritableStream;
  /** Error stream override (defaults to options.output when custom, else process.stderr). */
  errorOutput?: NodeJS.WritableStream;
};

/** Output/error line sink for REPL rendering (F-3708c833). */
export type ChatShellSink = {
  log: (line: string) => void;
  error: (line: string) => void;
};

const DEFAULT_SINK: ChatShellSink = {
  log: (line) => console.log(line),
  error: (line) => console.error(line),
};

function createSink(
  output?: NodeJS.WritableStream,
  errorOutput?: NodeJS.WritableStream,
): ChatShellSink {
  const customOut = output !== undefined && output !== process.stdout;
  const log = customOut
    ? (line: string) => { output.write(`${line}\n`); }
    : (line: string) => { console.log(line); };
  const error = errorOutput
    ? (line: string) => { errorOutput.write(`${line}\n`); }
    : customOut
      ? (line: string) => { output.write(`${line}\n`); }
      : (line: string) => { console.error(line); };
  return { log, error };
}

/** Role-labeled turn prefix shared by non-streamed and streamed turns (F-8819f045, F-01d3898b). */
export function formatChatTurnLabel(role: ChatMessage['role'], timestamp?: string): string {
  const label = role === 'user' ? 'You'
    : role === 'assistant' ? 'Assistant'
    : 'System';
  const ts = getDisplayMode() === 'verbose' && timestamp
    ? ` [${timestamp}]`
    : '';
  return `${label}${ts}: `;
}

/** Role-labeled turn frame so the visual transcript matches JSONL (F-8819f045). */
export function formatChatTurn(message: ChatMessage): string {
  return `${formatChatTurnLabel(message.role, message.timestamp)}${message.content}`;
}

/** Pretty-print the in-memory transcript with the same labels as the REPL. */
export function formatTranscriptPretty(transcript: ChatTranscript): string {
  if (transcript.messages.length === 0) return '(empty transcript)';
  const lines: string[] = [];
  if (getDisplayMode() === 'verbose') {
    lines.push(`Session: ${transcript.sessionName}`);
    lines.push(`Started: ${transcript.startedAt}`);
    lines.push('');
  }
  for (const msg of transcript.messages) {
    lines.push(formatChatTurn(msg));
    lines.push('');
  }
  return lines.join('\n').trimEnd();
}

const THINKING_TEXT = '(thinking...)';
const CLEAR_LINE = '\r\x1b[K';

/**
 * Liveness affordance (F-4be7a3c2 / F-8819f045): a single TTY line overwritten
 * with CR + clear-to-end so '(thinking...)' never stays in scrollback. Skipped
 * when the stream is not a TTY (piped/captured stdout must match JSONL).
 * Returns an erase callback — always safe to call once.
 */
export function beginThinking(stream: NodeJS.WritableStream): () => void {
  const tty = Boolean((stream as NodeJS.WriteStream).isTTY);
  if (!tty) return () => {};
  stream.write(THINKING_TEXT);
  let erased = false;
  return () => {
    if (erased) return;
    erased = true;
    stream.write(CLEAR_LINE);
  };
}

function resolveTranscriptDest(
  projectRoot: string,
  sessionName: string | null,
  transcriptPath?: string,
): string {
  return (transcriptPath && transcriptPath.length > 0)
    ? transcriptPath
    : defaultTranscriptPath(projectRoot, sessionName);
}

/**
 * Persist the transcript when the REPL exits (v2.6 Stage C F-77c30d19).
 *
 * Previously only /quit saved: exiting via Ctrl+D (the standard REPL exit
 * reflex) or Ctrl+C silently discarded the whole transcript even with
 * saveTranscripts: true. This is the single exit-save path — called from the
 * readline 'close' handler, which fires for /quit, Ctrl+D, and Ctrl+C alike.
 *
 * It also surfaces failure honestly: saveTranscript signals a sandbox
 * violation with {ok:false} and can THROW on disk errors (mkdir/writeFile) —
 * both used to be swallowed while "Transcript saved" printed regardless.
 * Returns the saved path, or null when nothing was saved.
 * Never throws (it runs at exit — the one moment a crash also loses the data
 * it exists to protect).
 *
 * `transcriptPath` honors `ai chat --write <path>`; empty/omitted uses
 * defaultTranscriptPath() (F-ef949bc5).
 *
 * Exported for tests.
 */
export async function persistTranscriptAtExit(
  transcript: ChatTranscript,
  projectRoot: string,
  saveTranscripts: boolean,
  transcriptPath?: string,
  sink: ChatShellSink = DEFAULT_SINK,
): Promise<string | null> {
  if (!saveTranscripts || transcript.messages.length === 0) return null;
  const path = resolveTranscriptDest(projectRoot, transcript.sessionName, transcriptPath);
  try {
    const saved = await saveTranscript(path, transcript, projectRoot);
    if (!saved.ok) {
      sink.error(`Transcript NOT saved — ${saved.error}`);
      return null;
    }
    sink.log(`Transcript saved to ${saved.path}`);
    return saved.path;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    sink.error(`Transcript NOT saved — ${msg}`);
    return null;
  }
}

export async function runChatShell(options: ChatShellOptions): Promise<void> {
  const {
    client,
    projectRoot,
    configuredModel,
    maxMemory,
    saveTranscripts = false,
    loadoutEnabled = false,
  } = options;
  const transcriptPath = options.transcriptPath;
  const out = options.output ?? process.stdout;
  const sink = createSink(options.output, options.errorOutput);

  const engine = createChatEngine({ client, projectRoot, maxMemory, loadoutEnabled });
  const existingSession = await tryLoadSession(projectRoot);
  if (existingSession) {
    engine.hydrateInFlight(existingSession);
    engine.memory.sessionName = existingSession.name;
  }
  const transcript = createTranscript(existingSession?.name ?? null);

  const rl = createInterface({
    input: options.input ?? process.stdin,
    output: out,
    prompt: 'chat> ',
  });

  // /onboard is the purpose-built first-run walkthrough — name it here, not
  // only inside /help (F-a4c8e217 discoverability polish).
  sink.log('ai-rpg-engine chat — type your question, /help for commands, /onboard for a guided tour, /quit to exit.');
  if (client.version) {
    try {
      const ping = await client.version();
      if (ping.ok) {
        sink.log(`Ollama ${ping.version} — /models to list installed models.`);
      } else {
        sink.log(`Ollama health: ${ping.error}`);
      }
    } catch {
      // health ping is best-effort
    }
  }
  sink.log('');
  const resumeBanner = formatResumeInFlightBanner(engine);
  if (resumeBanner) {
    sink.log(resumeBanner);
    sink.log('');
  }
  rl.prompt();

  let inFlight: AbortController | null = null;

  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) {
      rl.prompt();
      return;
    }

    // Slash commands — wrapped in the same try/catch that protects the normal
    // message path (v2.6 Stage C F-2ef8b590). Reachable rejections exist
    // (saveTranscript's mkdir/writeFile on /save, saveSession during
    // /step //execute /tune-step, tryLoadSession's rethrow); unguarded, any of
    // them became an unhandled rejection that crashed the whole process — and
    // with it the in-memory conversation, active build/tuning state, and the
    // unsaved transcript.
    if (trimmed.startsWith('/')) {
      try {
        const handled = await handleSlashCommand(
          trimmed,
          engine,
          transcript,
          projectRoot,
          saveTranscripts,
          transcriptPath,
          configuredModel,
          sink,
        );
        if (handled === 'quit') {
          // Transcript persistence happens in the 'close' handler — the single
          // exit-save path shared with Ctrl+D / Ctrl+C (F-77c30d19).
          rl.close();
          return;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        sink.error(`Error: ${msg}`);
      }
      rl.prompt();
      return;
    }

    // Process through chat engine
    const userMsg: ChatMessage = { role: 'user', content: trimmed, timestamp: new Date().toISOString() };
    addToTranscript(transcript, userMsg);
    sink.log(formatChatTurn(userMsg));

    // Liveness affordance (F-4be7a3c2 / F-8819f045): TTY line overwritten so
    // '(thinking...)' is never a permanent row between You: and Assistant:.
    const endThinking = beginThinking(out);
    const controller = new AbortController();
    inFlight = controller;
    let streamed = false;
    let streamTimestamp: string | undefined;
    try {
      const response = await engine.process(trimmed, {
        signal: controller.signal,
        onToken: (token) => {
          if (!streamed) {
            endThinking();
            streamed = true;
            streamTimestamp = new Date().toISOString();
            out.write(formatChatTurnLabel('assistant', streamTimestamp));
          }
          out.write(token);
        },
      });
      endThinking();
      const assistantMsg: ChatMessage = {
        role: 'assistant',
        content: response,
        timestamp: streamTimestamp ?? new Date().toISOString(),
      };
      if (streamed) {
        out.write('\n\n');
      } else {
        sink.log(formatChatTurn(assistantMsg));
        sink.log('');
      }
      addToTranscript(transcript, assistantMsg);
    } catch (err) {
      endThinking();
      if (controller.signal.aborted) {
        sink.log('Cancelled.');
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        sink.error(`Error: ${msg}`);
      }
    } finally {
      inFlight = null;
    }

    rl.prompt();
  });

  rl.on('SIGINT', () => {
    if (inFlight) {
      inFlight.abort();
      return;
    }
    rl.close();
  });

  let exitSaveStarted = false;
  rl.on('close', () => {
    // Fires for /quit, Ctrl+D, and Ctrl+C — the single exit-save path
    // (F-77c30d19). The pending write keeps the event loop alive until the
    // transcript lands (or the failure is reported).
    if (exitSaveStarted) return;
    exitSaveStarted = true;
    // F-a63c0e57: warn-on-exit remains as defense in depth (F-3f17cbc3 now
    // serializes in-flight batches into the session file, but a persist
    // refusal / over-budget attach still needs this warning).
    const warning = formatExitStagedWarning(engine);
    if (warning) sink.error(warning);
    void persistTranscriptAtExit(transcript, projectRoot, saveTranscripts, transcriptPath, sink);
  });
}

/**
 * Build the exit warning for unconfirmed staged content (F-a63c0e57).
 * Defense in depth alongside session persistence (F-3f17cbc3). Checks activeBuild/
 * activeTuning's own stagedWrites pools directly rather than only
 * engine.pendingWriteBatch: stagedWrites accumulates from the very first
 * step a batch stages, while pendingWriteBatch is only populated later (the
 * flush gate firing, or the plan completing) — checking stagedWrites catches
 * mid-batch content pendingWriteBatch alone would miss entirely. Named
 * per-flow (goal + every staged path) so the operator knows exactly what a
 * crash/Ctrl+C/closed terminal would lose. Returns null when nothing is
 * staged. Exported for tests.
 */
export function formatExitStagedWarning(engine: ChatEngine): string | null {
  const sections: string[] = [];

  const buildEntries = engine.activeBuild ? Object.values(engine.activeBuild.stagedWrites) : [];
  if (buildEntries.length > 0) {
    sections.push(
      `Build "${engine.activeBuild!.plan.goal}" — ${buildEntries.length} staged file(s) not yet written:\n`
      + buildEntries.map((e) => `  - ${e.suggestedPath}`).join('\n'),
    );
  }

  const tuningEntries = engine.activeTuning ? Object.values(engine.activeTuning.stagedWrites) : [];
  if (tuningEntries.length > 0) {
    sections.push(
      `Tuning "${engine.activeTuning!.plan.goal}" — ${tuningEntries.length} staged file(s) not yet written:\n`
      + tuningEntries.map((e) => `  - ${e.suggestedPath}`).join('\n'),
    );
  }

  if (engine.pendingWrite) {
    sections.push(
      `Pending write (${engine.pendingWrite.label}) — 1 staged file not yet written:\n`
      + `  - ${engine.pendingWrite.suggestedPath}`,
    );
  }

  if (sections.length === 0) return null;
  return [
    'Warning: exiting now will lose unconfirmed staged content:',
    '',
    ...sections,
    '',
    'Say "yes" to write it, or run /step / /tune-step to keep going, before exiting.',
  ].join('\n');
}

/**
 * Resume banner for in-flight /build and /tune restored from the session
 * file (F-3f17cbc3). Names the goal and every staged path, and points at
 * yes/no|/step — not the exit-loss wording. Exported for tests.
 */
export function formatResumeInFlightBanner(engine: ChatEngine): string | null {
  const sections: string[] = [];

  const buildEntries = engine.activeBuild ? Object.values(engine.activeBuild.stagedWrites) : [];
  if (engine.activeBuild && (buildEntries.length > 0 || engine.activeBuild.status !== 'completed')) {
    const stagedLine = buildEntries.length > 0
      ? `${buildEntries.length} staged file(s) awaiting confirmation:\n`
        + buildEntries.map((e) => `  - ${e.suggestedPath}`).join('\n')
      : 'plan restored (no staged files yet)';
    sections.push(`Resumed in-flight build "${engine.activeBuild.plan.goal}" — ${stagedLine}`);
  }

  const tuningEntries = engine.activeTuning ? Object.values(engine.activeTuning.stagedWrites) : [];
  if (engine.activeTuning && (tuningEntries.length > 0 || engine.activeTuning.status !== 'completed')) {
    const stagedLine = tuningEntries.length > 0
      ? `${tuningEntries.length} staged file(s) awaiting confirmation:\n`
        + tuningEntries.map((e) => `  - ${e.suggestedPath}`).join('\n')
      : 'plan restored (no staged files yet)';
    sections.push(`Resumed in-flight tuning "${engine.activeTuning.plan.goal}" — ${stagedLine}`);
  }

  if (sections.length === 0) return null;
  return [
    ...sections,
    '',
    'Say "yes" to preview and write, "no" to discard, or /step / /tune-step to continue.',
  ].join('\n');
}

type SimFlagParseResult =
  | {
    ok: true;
    positionals: string[];
    contentPath?: string;
    ticks?: number;
    seed?: number;
    runs?: number;
    allowSynthetic: boolean;
    dryRun: boolean;
    trailingJson?: string;
  }
  | { ok: false; error: string };

function parseStrictPositiveInt(raw: string | undefined): number | null {
  if (!raw || !/^\d+$/.test(raw)) return null;
  const parsed = parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return null;
  return parsed;
}

function parseStrictNonNegativeInt(raw: string | undefined): number | null {
  if (!raw || !/^\d+$/.test(raw)) return null;
  const parsed = parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0) return null;
  return parsed;
}

function parseSimFlags(
  tokens: string[],
  opts: { allowRuns?: boolean; allowDryRun?: boolean; allowJsonTail?: boolean } = {},
): SimFlagParseResult {
  const positionals: string[] = [];
  let contentPath: string | undefined;
  let ticks: number | undefined;
  let seed: number | undefined;
  let runs: number | undefined;
  let allowSynthetic = false;
  let dryRun = false;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (opts.allowJsonTail && (tok.startsWith('{') || tok.startsWith('['))) {
      return {
        ok: true,
        positionals,
        contentPath,
        ticks,
        seed,
        runs,
        allowSynthetic,
        dryRun,
        trailingJson: tokens.slice(i).join(' '),
      };
    }
    if (tok === '--content') {
      const val = tokens[i + 1];
      if (!val || val.startsWith('--')) {
        return { ok: false, error: '--content requires a file path.' };
      }
      contentPath = val;
      i++;
    } else if (tok === '--ticks') {
      const val = parseStrictPositiveInt(tokens[i + 1]);
      if (val === null || val > 1000) {
        return { ok: false, error: '--ticks requires a positive integer between 1 and 1000.' };
      }
      ticks = val;
      i++;
    } else if (tok === '--seed') {
      const val = parseStrictNonNegativeInt(tokens[i + 1]);
      if (val === null) {
        return { ok: false, error: '--seed requires a non-negative integer.' };
      }
      seed = val;
      i++;
    } else if (tok === '--allow-synthetic') {
      allowSynthetic = true;
    } else if (opts.allowRuns && tok === '--runs') {
      const val = parseStrictPositiveInt(tokens[i + 1]);
      if (val === null || val > 1000) {
        return { ok: false, error: '--runs requires a positive integer between 1 and 1000.' };
      }
      runs = val;
      i++;
    } else if (opts.allowDryRun && tok === '--dry-run') {
      dryRun = true;
    } else if (tok.startsWith('--')) {
      return { ok: false, error: `Unknown flag: ${tok}` };
    } else {
      positionals.push(tok);
    }
  }

  return {
    ok: true,
    positionals,
    contentPath,
    ticks,
    seed,
    runs,
    allowSynthetic,
    dryRun,
  };
}

/** Exported for tests (v2.6 audit F-ed21662f). */
export async function handleSlashCommand(
  input: string,
  engine: ChatEngine,
  transcript: ChatTranscript,
  projectRoot: string,
  saveTranscripts: boolean,
  transcriptPath?: string,
  configuredModel?: string,
  sink: ChatShellSink = DEFAULT_SINK,
): Promise<'quit' | 'handled'> {
  const parts = input.slice(1).split(/\s+/);
  const cmd = resolveAlias(parts[0].toLowerCase());

  switch (cmd) {
    case 'quit':
    case 'exit':
    case 'q':
      return 'quit';

    case 'help':
    case 'h':
      sink.log('');
      sink.log(formatGroupedHelp(parts[1]));
      sink.log('');
      return 'handled';

    case 'transcript': {
      if (transcript.messages.length === 0) {
        sink.log('Nothing in the transcript yet.');
        return 'handled';
      }
      sink.log('');
      sink.log(formatHeading('Transcript'));
      sink.log(formatTranscriptPretty(transcript));
      sink.log('');
      return 'handled';
    }

    case 'save': {
      if (transcript.messages.length === 0) {
        sink.log('Nothing to save yet.');
        return 'handled';
      }
      const path = resolveTranscriptDest(projectRoot, transcript.sessionName, transcriptPath);
      // saveTranscript signals sandbox failure with {ok:false}; printing an
      // unconditional success line was a false receipt (v2.6 Stage C F-77c30d19).
      // Disk errors (mkdir/writeFile) throw and are caught by the shell's
      // slash-command try/catch (F-2ef8b590).
      const saved = await saveTranscript(path, transcript, projectRoot);
      if (!saved.ok) {
        sink.log(`Transcript NOT saved — ${saved.error}`);
      } else {
        sink.log(`Transcript saved to ${saved.path}`);
      }
      return 'handled';
    }

    case 'memory': {
      const mem = engine.memory;
      sink.log(`Messages: ${mem.messages.length} / ${mem.maxMessages}`);
      if (mem.sessionName) sink.log(`Session: ${mem.sessionName}`);
      return 'handled';
    }

    case 'clear':
      engine.memory.messages.length = 0;
      engine.pendingWrite = null;
      sink.log('Memory cleared.');
      return 'handled';

    case 'pending':
      if (engine.pendingWrite) {
        sink.log(`Pending write: ${engine.pendingWrite.suggestedPath}`);
        sink.log(`Label: ${engine.pendingWrite.label}`);
        sink.log(`Content length: ${engine.pendingWrite.content.length} chars`);
      } else {
        sink.log('No pending write.');
      }
      return 'handled';

    case 'undo': {
      const response = await engine.undoLastWrite();
      sink.log(response);
      return 'handled';
    }

    case 'models': {
      const chatClient = engine.client;
      let activeModel = configuredModel ?? chatClient.model;
      if (!activeModel) {
        const { resolveConfig } = await import('./config.js');
        activeModel = resolveConfig().model;
      }
      const [models, version] = await Promise.all([
        chatClient.listModels
          ? chatClient.listModels()
          : Promise.resolve({ ok: false as const, error: 'listModels is not available on this client' }),
        chatClient.version
          ? chatClient.version()
          : Promise.resolve({ ok: false as const, error: 'version is not available on this client' }),
      ]);
      sink.log(formatModelsReport({
        configuredModel: activeModel,
        models: models.ok ? models.models : undefined,
        version: version.ok ? version.version : undefined,
        versionError: !version.ok && models.ok ? version.error : undefined,
        error: models.ok ? undefined : models.error,
      }));
      return 'handled';
    }

    case 'context':
      if (engine.lastContextSnapshot) {
        sink.log(formatContextSnapshot(engine.lastContextSnapshot));
      } else {
        sink.log('No context snapshot yet. Send a message first.');
      }
      return 'handled';

    case 'sources':
      if (engine.lastContextSnapshot) {
        sink.log(formatSources(engine.lastContextSnapshot));
      } else {
        sink.log('No context snapshot yet. Send a message first.');
      }
      return 'handled';

    case 'loadout':
      if (engine.lastLoadoutPlan) {
        sink.log(formatLoadoutRoute(engine.lastLoadoutPlan));
      } else {
        sink.log('No loadout plan yet. Send a message first (loadout must be enabled).');
      }
      return 'handled';

    case 'loadout-history':
      if (engine.loadoutHistory.length > 0) {
        sink.log(formatLoadoutHistory(engine.loadoutHistory));
      } else {
        sink.log('No loadout history yet. Send a message first (loadout must be enabled).');
      }
      return 'handled';

    case 'build': {
      const goal = parts.slice(1).join(' ').trim();
      if (!goal) {
        sink.log('Usage: /build <goal>');
        sink.log('Example: /build rumor-driven market district');
        return 'handled';
      }
      const session = await tryLoadSession(projectRoot);
      const plan = generateBuildPlan(goal, session);
      engine.activeBuild = createBuildState(plan);
      await engine.persistInFlight();
      sink.log('');
      sink.log(formatBuildPlan(plan));
      sink.log('');
      return 'handled';
    }

    case 'preview':
      if (engine.activeBuild) {
        sink.log('');
        sink.log(formatBuildPreview(engine.activeBuild.plan));
        sink.log('');
      } else {
        sink.log('No active build. Use /build <goal> to create one.');
      }
      return 'handled';

    case 'step': {
      if (!engine.activeBuild) {
        sink.log('No active build. Use /build <goal> to create one.');
        return 'handled';
      }
      sink.log('Executing next step...');
      const result = await engine.executeBuildStep();
      sink.log('');
      sink.log(result);
      // F-591fae03: staged writes now accumulate in activeBuild.stagedWrites
      // and surface as one combined batch consent (engine.pendingWriteBatch)
      // — either at the flush gate right before emit-pack, or once the build
      // completes with content still staged — and that consent text is
      // already part of `result` above (executeBuildStep returns it
      // directly), so nothing further prints here when a batch is pending.
      // The legacy single-file nudge stays for the plain (non-guided) chat
      // scaffold flow, which still uses the singular pendingWrite slot.
      if (engine.pendingWrite && !engine.pendingWriteBatch) {
        sink.log(`Content staged for ${engine.pendingWrite.suggestedPath} — say "yes" to review and write it, or "no" to discard.`);
      }
      sink.log('');
      return 'handled';
    }

    case 'execute': {
      if (!engine.activeBuild) {
        sink.log('No active build. Use /build <goal> to create one.');
        return 'handled';
      }
      sink.log('Executing all remaining steps...');
      // Per-step liveness (v2.6 Stage C F-4be7a3c2): each step is a full model
      // generation; without the callback an N-step batch is N generations of
      // stdout silence. Same [n/N] shape macros.ts uses in the CLI.
      const result = await engine.executeAllBuildSteps((p) => {
        sink.log(`[${p.index}/${p.total}] ${p.result.split('\n')[0]}`);
      });
      sink.log('');
      sink.log(result);
      // F-591fae03: see /step's identical note above — the batch consent
      // text (if any) is already part of `result`.
      if (engine.pendingWrite && !engine.pendingWriteBatch) {
        sink.log('');
        sink.log(`Content staged for ${engine.pendingWrite.suggestedPath} — say "yes" to review and write it, or "no" to discard.`);
      }
      sink.log('');
      return 'handled';
    }

    case 'status':
      if (engine.activeBuild) {
        sink.log('');
        sink.log(formatBuildStatus(engine.activeBuild));
        sink.log('');
      } else {
        sink.log('No active build.');
      }
      return 'handled';

    case 'diagnostics': {
      if (!engine.activeBuild) {
        sink.log('No active build to diagnose.');
        return 'handled';
      }
      const session = await tryLoadSession(projectRoot);
      const diag = buildDiagnostics(engine.activeBuild, session);
      sink.log('');
      sink.log(formatBuildDiagnostics(diag));
      sink.log('');
      return 'handled';
    }

    case 'analyze-balance': {
      const rawArgs = input.slice(1 + parts[0].length).trim();
      let replay: string | undefined;
      let contentPath: string | undefined;
      let ticks: number | undefined;
      let seed: number | undefined;
      let allowSynthetic = false;

      if (rawArgs.startsWith('{') || rawArgs.startsWith('[')) {
        replay = rawArgs;
      } else if (rawArgs.length > 0) {
        const parsedFlags = parseSimFlags(parts.slice(1), { allowJsonTail: true });
        if (!parsedFlags.ok) {
          sink.log(`Usage: /analyze-balance <replay-json> | [--content <path>] [--ticks <n>] [--seed <n>] [--allow-synthetic]`);
          sink.log(parsedFlags.error);
          return 'handled';
        }
        contentPath = parsedFlags.contentPath;
        ticks = parsedFlags.ticks;
        seed = parsedFlags.seed;
        allowSynthetic = parsedFlags.allowSynthetic;
        if (parsedFlags.trailingJson) {
          replay = parsedFlags.trailingJson;
        } else if (parsedFlags.positionals.length > 0) {
          replay = parsedFlags.positionals.join(' ');
        }
      }

      if (!replay) {
        let hasPack = false;
        if (contentPath) {
          try {
            hasPack = loadProjectPack(projectRoot, contentPath) !== null;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            sink.log(`Balance simulation failed: ${msg}`);
            return 'handled';
          }
        } else {
          try {
            hasPack = loadProjectPack(projectRoot) !== null;
          } catch {
            hasPack = false;
          }
        }
        if (!hasPack && !allowSynthetic) {
          sink.log('Usage: /analyze-balance <replay-json>');
          sink.log('   or: /analyze-balance [--content <path>] [--ticks <n>] [--seed <n>] [--allow-synthetic]');
          sink.log('No replay JSON provided and no ContentPack found in project.');
          return 'handled';
        }
        try {
          const producer = (contentPath !== undefined || allowSynthetic)
            ? createDefaultReplayProducer({
              projectRoot,
              ...(contentPath ? { contentPath } : {}),
              ...(allowSynthetic ? { allowSyntheticFallback: true } : {}),
            })
            : (engine.replayProducer ?? createDefaultReplayProducer({ projectRoot }));
          replay = producer(seed ?? 1, undefined, ticks);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          sink.log(`Balance simulation failed: ${msg}`);
          return 'handled';
        }
      }

      const session = await tryLoadSession(projectRoot);
      const analysis = analyzeBalance(replay, session);
      // F-f0574910: persist analysis on engine so /tune-*, /findings, and /studio see it.
      engine.lastAnalysis = analysis;
      sink.log('');
      sink.log(formatBalanceAnalysis(analysis));
      sink.log('');
      return 'handled';
    }

    case 'compare-intent': {
      const args = parts.slice(1).join(' ').trim();
      if (!args) {
        sink.log('Usage: /compare-intent <intent-yaml> | <replay-json>');
        sink.log('Separate intent and replay with " | "');
        return 'handled';
      }
      const [intentPart, replayPart] = args.split('|').map(s => s.trim());
      if (!intentPart || !replayPart) {
        sink.log('Provide both intent and replay separated by " | ".');
        return 'handled';
      }
      const intent = parseDesignIntent(intentPart);
      const session = await tryLoadSession(projectRoot);
      const comparison = compareIntent(intent, replayPart, session);
      sink.log('');
      sink.log(formatIntentComparison(comparison));
      sink.log('');
      return 'handled';
    }

    case 'analyze-window': {
      const startTick = parseInt(parts[1] ?? '0', 10);
      const endTick = parseInt(parts[2] ?? '0', 10);
      const replay = parts.slice(3).join(' ').trim();
      // v2.6 audit F-ed21662f — a non-numeric tick argument makes parseInt
      // yield NaN, and ANY comparison against NaN is false, so the old
      // `endTick <= startTick` check alone never tripped for a malformed
      // argument. Execution fell through into analyzeWindow(replay, NaN, ...),
      // whose tick filter (`tick >= NaN`) always matches zero ticks — a
      // silent "0 ticks analyzed, 0 findings" indistinguishable from a
      // legitimately empty (but validly specified) window. Reject NaN
      // explicitly so malformed input gets the same usage message.
      if (Number.isNaN(startTick) || Number.isNaN(endTick) || endTick <= startTick) {
        sink.log('Usage: /analyze-window <startTick> <endTick> <replay-json>');
        return 'handled';
      }
      if (!replay) {
        sink.log('Provide replay JSON data after the tick range.');
        return 'handled';
      }
      const analysis = analyzeWindow(replay, startTick, endTick);
      sink.log('');
      sink.log(formatWindowAnalysis(analysis));
      sink.log('');
      return 'handled';
    }

    case 'suggest-fixes': {
      // Use last balance analysis if available
      const argsText = parts.slice(1).join(' ').trim();
      if (!argsText) {
        if (engine.lastAnalysis) {
          const fixes = suggestFixes(engine.lastAnalysis.findings);
          sink.log('');
          sink.log(formatSuggestedFixes(fixes));
          sink.log('');
          return 'handled';
        }
        sink.log('Usage: /suggest-fixes <findings-json>');
        sink.log('Pass the findings from /analyze-balance.');
        return 'handled';
      }
      try {
        const parsed = JSON.parse(argsText);
        const findings = parsed.findings ?? parsed;
        const fixes = suggestFixes(findings);
        sink.log('');
        sink.log(formatSuggestedFixes(fixes));
        sink.log('');
      } catch {
        sink.log('Could not parse findings JSON.');
      }
      return 'handled';
    }

    case 'compare-scenarios': {
      const args = parts.slice(1).join(' ').trim();
      if (!args) {
        sink.log('Usage: /compare-scenarios <before-json> | <after-json>');
        return 'handled';
      }
      const [beforePart, afterPart] = args.split('|').map(s => s.trim());
      if (!beforePart || !afterPart) {
        sink.log('Provide before and after replay JSON separated by " | ".');
        return 'handled';
      }
      const comparison = compareScenarios(beforePart, afterPart);
      sink.log('');
      sink.log(formatScenarioComparison(comparison));
      sink.log('');
      return 'handled';
    }

    case 'tune': {
      const goal = parts.slice(1).join(' ').trim();
      if (!goal) {
        sink.log('Usage: /tune <goal>');
        sink.log('Example: /tune increase paranoia');
        return 'handled';
      }
      const session = await tryLoadSession(projectRoot);
      // v1.7.0: use operational plan when prior analysis is available
      const plan = engine.lastAnalysis
        ? generateOperationalPlan(goal, session, engine.lastAnalysis)
        : generateTuningPlan(goal, session);
      engine.activeTuning = createTuningState(plan);
      await engine.persistInFlight();
      sink.log('');
      sink.log(formatTuningPlan(plan));
      sink.log('');
      return 'handled';
    }

    case 'tune-preview':
      if (engine.activeTuning && engine.lastAnalysis) {
        // v1.7.0: show patch preview with impact predictions
        const fixes = suggestFixes(engine.lastAnalysis.findings);
        const preview = buildPatchPreview(
          engine.activeTuning.plan.goal,
          engine.lastAnalysis.findings,
          fixes,
          await tryLoadSession(projectRoot),
        );
        sink.log('');
        sink.log(formatPatchPreview(preview));
        sink.log('');
      } else if (engine.activeTuning) {
        sink.log('');
        sink.log(formatTuningPlan(engine.activeTuning.plan));
        sink.log('');
      } else {
        sink.log('No active tuning plan. Use /tune <goal> to create one.');
      }
      return 'handled';

    case 'tune-apply': {
      if (!engine.activeTuning) {
        sink.log('No active tuning plan. Use /tune <goal> to create one.');
        return 'handled';
      }
      if (!engine.lastAnalysis) {
        sink.log('No analysis available. Run /analyze-balance first.');
        return 'handled';
      }
      const fixes = suggestFixes(engine.lastAnalysis.findings);
      const bundles = bundleFindings(engine.lastAnalysis.findings, fixes);
      if (bundles.length === 0) {
        sink.log('No fix bundles available to apply.');
        return 'handled';
      }
      // Apply the first unapplied bundle
      const bundle = bundles[0];
      const yaml = generatePatchYaml(bundle, engine.activeTuning.plan.goal);
      engine.pendingWrite = {
        content: yaml,
        suggestedPath: `tuning-${bundle.code}.yaml`,
        label: bundle.name,
      };
      sink.log('');
      sink.log(`Patch bundle: ${bundle.name}`);
      sink.log(yaml);
      sink.log('');
      sink.log('Say "yes" to apply, or "no" to cancel.');
      return 'handled';
    }

    case 'tune-bundles': {
      if (!engine.lastAnalysis) {
        sink.log('No analysis available. Run /analyze-balance first.');
        return 'handled';
      }
      const fixes = suggestFixes(engine.lastAnalysis.findings);
      const bundles = bundleFindings(engine.lastAnalysis.findings, fixes);
      sink.log('');
      sink.log(formatTuningBundles(bundles));
      sink.log('');
      return 'handled';
    }

    case 'tune-impact': {
      if (!engine.lastAnalysis) {
        sink.log('No analysis available. Run /analyze-balance first.');
        return 'handled';
      }
      const fixes = suggestFixes(engine.lastAnalysis.findings);
      const bundles = bundleFindings(engine.lastAnalysis.findings, fixes);
      const allPatches = bundles.flatMap(b => b.patches);
      const allFixCodes = bundles.flatMap(b => b.fixCodes);
      const impact = predictImpact(allPatches, allFixCodes);
      sink.log('');
      sink.log('Predicted Replay Impact:');
      sink.log(formatReplayImpact(impact));
      sink.log('');
      return 'handled';
    }

    case 'tune-step': {
      if (!engine.activeTuning) {
        sink.log('No active tuning plan. Use /tune <goal> to create one.');
        return 'handled';
      }
      sink.log('Executing next tuning step...');
      const result = await engine.executeTuningStep();
      sink.log('');
      sink.log(result);
      // F-591fae03 tuning parity: staged writes accumulate in
      // activeTuning.stagedWrites; tuning has no emit-pack-equivalent tail
      // to gate on, so the batch consent only surfaces once the plan
      // completes with content still staged (executeTuningStep's completion
      // promotion) — and by then it is already part of `result` above. A
      // single /tune-step on a multi-step plan intentionally stays quiet for
      // intermediate steps, same as /step: no "singular" per-step line was
      // reinvented here, since there is no longer a per-step pendingWrite to
      // read one from.
      if (engine.pendingWrite && !engine.pendingWriteBatch) {
        sink.log(`Content staged for ${engine.pendingWrite.suggestedPath} — say "yes" to review and write it, or "no" to discard.`);
      }
      sink.log('');
      return 'handled';
    }

    case 'tune-execute': {
      if (!engine.activeTuning) {
        sink.log('No active tuning plan. Use /tune <goal> to create one.');
        return 'handled';
      }
      sink.log('Executing all remaining tuning steps...');
      // Per-step liveness — same contract as /execute (F-4be7a3c2).
      const result = await engine.executeAllTuningSteps((p) => {
        sink.log(`[${p.index}/${p.total}] ${p.result.split('\n')[0]}`);
      });
      sink.log('');
      sink.log(result);
      // F-591fae03: see /tune-step's identical note above — the batch
      // consent text (if any) is already part of `result`.
      if (engine.pendingWrite && !engine.pendingWriteBatch) {
        sink.log('');
        sink.log(`Content staged for ${engine.pendingWrite.suggestedPath} — say "yes" to review and write it, or "no" to discard.`);
      }
      sink.log('');
      return 'handled';
    }

    case 'tune-status':
      if (engine.activeTuning) {
        sink.log('');
        sink.log(formatTuningStatus(engine.activeTuning));
        sink.log('');
      } else {
        sink.log('No active tuning plan.');
      }
      return 'handled';

    case 'experiment-plan': {
      const goal = parts.slice(1).join(' ').trim();
      if (!goal) {
        sink.log('Usage: /experiment-plan <goal>');
        sink.log('Example: /experiment-plan compare baseline vs tuned');
        return 'handled';
      }
      const session = await tryLoadSession(projectRoot);
      const plan = generateExperimentPlan(goal, session);
      sink.log('');
      sink.log(formatExperimentPlan(plan));
      sink.log('');
      return 'handled';
    }

    case 'experiment-run': {
      const parsedFlags = parseSimFlags(parts.slice(1));
      if (!parsedFlags.ok) {
        sink.log('Usage: /experiment-run <runs> [label] [--content <path>] [--ticks <n>] [--seed <n>] [--allow-synthetic]');
        sink.log(parsedFlags.error);
        return 'handled';
      }
      const rawRuns = parsedFlags.positionals[0] ?? '20';
      const runs = /^\d+$/.test(rawRuns) ? parseInt(rawRuns, 10) : Number.NaN;
      // v2.6 Stage C F-3f6b0d95 — same NaN family as /analyze-window
      // (F-ed21662f): NaN passes a range guard because every comparison
      // against NaN is false, so '/experiment-run abc' printed
      // 'Experiment plan: NaN runs'. Reject explicitly with the usage line.
      if (Number.isNaN(runs)) {
        sink.log('Usage: /experiment-run <runs> [label] [--content <path>] [--ticks <n>] [--seed <n>] [--allow-synthetic]');
        sink.log('Run count must be a number between 1 and 1000.');
        return 'handled';
      }
      if (runs < 1 || runs > 1000) {
        sink.log('Run count must be between 1 and 1000.');
        return 'handled';
      }
      const label = parsedFlags.positionals[1] ?? 'experiment';
      sink.log(`Experiment plan: ${runs} runs as "${label}"`);
      const producer = (parsedFlags.contentPath !== undefined || parsedFlags.allowSynthetic)
        ? createDefaultReplayProducer({
          projectRoot,
          ...(parsedFlags.contentPath ? { contentPath: parsedFlags.contentPath } : {}),
          ...(parsedFlags.allowSynthetic ? { allowSyntheticFallback: true } : {}),
        })
        : (engine.replayProducer ?? createDefaultReplayProducer({ projectRoot }));
      const spec: ExperimentSpec = {
        id: label,
        label,
        runs,
        seedStart: parsedFlags.seed ?? 1,
        ...(parsedFlags.ticks !== undefined ? { tickLimit: parsedFlags.ticks } : {}),
      };
      if (engine.lastExperiment) {
        engine.baselineExperiment = engine.lastExperiment;
      }
      const summary = runExperiment(spec, producer);
      engine.lastExperiment = summary;
      sink.log('');
      sink.log(formatExperimentSummary(summary));
      sink.log('');
      return 'handled';
    }

    case 'experiment-sweep': {
      const parsedFlags = parseSimFlags(parts.slice(1), { allowRuns: true, allowDryRun: true });
      if (!parsedFlags.ok) {
        sink.log('Usage: /experiment-sweep <param> <from> <to> <step> [--runs <n>] [--ticks <n>] [--seed <n>] [--content <path>] [--allow-synthetic] [--dry-run]');
        sink.log(parsedFlags.error);
        return 'handled';
      }
      const [paramArg, fromArg, toArg, stepArg] = parsedFlags.positionals;
      if (!paramArg) {
        sink.log('Usage: /experiment-sweep <param> <from> <to> <step> [--runs <n>] [--ticks <n>] [--seed <n>] [--content <path>] [--allow-synthetic] [--dry-run]');
        sink.log('Example: /experiment-sweep rumorClarity 0.4 0.8 0.1');
        return 'handled';
      }
      const validated = parseAndValidateSweepArgs({
        param: paramArg,
        from: fromArg ?? '0.3',
        to: toArg ?? '0.8',
        step: stepArg ?? '0.1',
        runs: parsedFlags.runs ?? 5,
      });
      if (!validated.ok) {
        sink.log('Usage: /experiment-sweep <param> <from> <to> <step> [--runs <n>] [--ticks <n>] [--seed <n>] [--content <path>] [--allow-synthetic] [--dry-run]');
        sink.log(validated.error);
        return 'handled';
      }
      const { param, from, to, step, runs, values, effectiveValues, truncated } = validated;
      sink.log(`Sweep: ${param} from ${from} to ${to} step ${step} (${values.length} points)`);
      if (parsedFlags.dryRun) {
        const session = await tryLoadSession(projectRoot);
        const plan = generateExperimentPlan(`sweep ${param}`, session);
        sink.log(`Dry-run preview: ${effectiveValues.length} point(s) × ${runs} runs/point${truncated ? ' (capped to MAX_EXPERIMENT_RUNS)' : ''}.`);
        sink.log('');
        sink.log(formatExperimentPlan(plan));
        sink.log('');
        return 'handled';
      }
      const producer = (parsedFlags.contentPath !== undefined || parsedFlags.allowSynthetic)
        ? createDefaultReplayProducer({
          projectRoot,
          ...(parsedFlags.contentPath ? { contentPath: parsedFlags.contentPath } : {}),
          ...(parsedFlags.allowSynthetic ? { allowSyntheticFallback: true } : {}),
        })
        : (engine.replayProducer ?? createDefaultReplayProducer({ projectRoot }));
      const sweepResult = runParameterSweep(
        {
          param,
          values: effectiveValues,
          baseExperiment: {
            id: `sweep_${param}`,
            label: `sweep ${param}`,
            runs,
            seedStart: parsedFlags.seed ?? 1,
            ...(parsedFlags.ticks !== undefined ? { tickLimit: parsedFlags.ticks } : {}),
          },
        },
        producer,
      );
      sink.log('');
      sink.log(formatParameterSweepResult(sweepResult));
      sink.log('');
      return 'handled';
    }

    case 'experiment-compare': {
      if (!engine.lastExperiment || !engine.baselineExperiment) {
        sink.log('Need two experiment summaries to compare. Run experiments first.');
        return 'handled';
      }
      const comparison = compareExperiments(engine.baselineExperiment, engine.lastExperiment);
      sink.log('');
      sink.log(formatExperimentComparison(comparison));
      sink.log('');
      return 'handled';
    }

    case 'experiment-findings': {
      if (!engine.lastExperiment) {
        sink.log('No experiment results available. Run an experiment first.');
        return 'handled';
      }
      const findings = engine.lastExperiment.varianceFindings;
      if (findings.length === 0) {
        sink.log('No variance findings in last experiment.');
        return 'handled';
      }
      sink.log('');
      sink.log(`Variance Findings (${findings.length}):`);
      for (const f of findings) {
        sink.log(`  [${f.severity}] ${f.code}: ${f.summary}`);
        if (f.suggestion) sink.log(`    → ${f.suggestion}`);
      }
      sink.log('');
      return 'handled';
    }

    // --- Studio UX commands (v1.9.0) ---

    case 'studio':
    case 'dashboard': {
      const session = await tryLoadSession(projectRoot);
      const snapshot = buildStudioSnapshot(session, {
        lastExperiment: engine.lastExperiment,
        baselineExperiment: engine.baselineExperiment,
        lastAnalysis: engine.lastAnalysis,
        activeBuild: engine.activeBuild,
        activeTuning: engine.activeTuning,
      });
      sink.log('');
      sink.log(formatStudioDashboard(snapshot));
      sink.log('');
      return 'handled';
    }

    case 'history': {
      const session = await tryLoadSession(projectRoot);
      if (!session) {
        sink.log('No active session.');
        return 'handled';
      }
      const filter: HistoryFilter = {};
      // Parse flags: --tail N, --type T, --grep G, --group G
      for (let i = 1; i < parts.length; i++) {
        if (parts[i] === '--tail') {
          const rawTail = parts[i + 1];
          const parsedTail = rawTail ? parseInt(rawTail, 10) : Number.NaN;
          if (!rawTail || !/^\d+$/.test(rawTail) || !Number.isSafeInteger(parsedTail) || parsedTail <= 0) {
            sink.log('Usage: /history [--tail <positive-integer>] [--type <kind>] [--grep <text>] [--group <group>]');
            return 'handled';
          }
          filter.tail = parsedTail;
          i++;
        } else if (parts[i] === '--type' && parts[i + 1]) {
          filter.type = parts[++i] as HistoryFilter['type'];
        } else if (parts[i] === '--grep' && parts[i + 1]) {
          filter.grep = parts[++i];
        } else if (parts[i] === '--group' && parts[i + 1]) {
          filter.group = parts[++i] as HistoryFilter['group'];
        }
      }
      const events = filterHistory(session, filter);
      sink.log('');
      sink.log(formatHistoryBrowser(events, session, filter));
      sink.log('');
      return 'handled';
    }

    case 'issues': {
      const session = await tryLoadSession(projectRoot);
      if (!session) {
        sink.log('No active session.');
        return 'handled';
      }
      const filter: IssueFilter = {};
      for (let i = 1; i < parts.length; i++) {
        if (parts[i] === '--status' && parts[i + 1]) {
          filter.status = parts[++i] as 'open' | 'resolved';
        } else if (parts[i] === '--severity' && parts[i + 1]) {
          filter.severity = parts[++i] as IssueFilter['severity'];
        } else if (parts[i] === '--bucket' && parts[i + 1]) {
          filter.bucket = parts[++i];
        } else if (parts[i] === '--grep' && parts[i + 1]) {
          filter.grep = parts[++i];
        }
      }
      const issues = filterIssues(session, filter);
      sink.log('');
      sink.log(formatIssueBrowser(issues, session, filter));
      sink.log('');
      return 'handled';
    }

    case 'findings': {
      const filter: FindingFilter = {};
      for (let i = 1; i < parts.length; i++) {
        if (parts[i] === '--source' && parts[i + 1]) {
          filter.source = parts[++i] as FindingFilter['source'];
        } else if (parts[i] === '--severity' && parts[i + 1]) {
          filter.severity = parts[++i] as FindingFilter['severity'];
        } else if (parts[i] === '--artifact' && parts[i + 1]) {
          filter.artifact = parts[++i];
        } else if (parts[i] === '--recent') {
          filter.recent = true;
        }
      }
      const findings = gatherFindings(
        engine.lastAnalysis ?? null,
        engine.lastExperiment ?? null,
        filter,
      );
      sink.log('');
      sink.log(formatFindingBrowser(findings));
      sink.log('');
      return 'handled';
    }

    case 'experiments': {
      const experiments: ExperimentSummary[] = [];
      if (engine.lastExperiment) experiments.push(engine.lastExperiment);
      if (engine.baselineExperiment) experiments.push(engine.baselineExperiment);
      if (experiments.length === 0) {
        sink.log('No experiment results available. Run an experiment first.');
        return 'handled';
      }
      const comparison = (experiments.length >= 2)
        ? compareExperiments(experiments[0], experiments[1])
        : undefined;
      sink.log('');
      sink.log(formatExperimentBrowser(experiments, comparison ?? undefined));
      sink.log('');
      return 'handled';
    }

    case 'onboard':
      sink.log('');
      sink.log(formatOnboarding());
      sink.log('');
      return 'handled';

    case 'display': {
      const mode = parts[1]?.toLowerCase();
      if (mode === 'compact' || mode === 'verbose') {
        setDisplayMode(mode);
        sink.log(`Display mode: ${mode}`);
      } else {
        sink.log(`Current display mode: ${getDisplayMode()}`);
        sink.log('Usage: /display compact | /display verbose');
      }
      return 'handled';
    }

    case 'session': {
      const sub = (parts[1] ?? 'list').toLowerCase();
      if (sub === 'list') {
        const slots = await listSessions(projectRoot);
        sink.log('');
        sink.log(formatSessionList(slots));
        sink.log('');
        return 'handled';
      }
      if (sub === 'switch') {
        const name = parts.slice(2).join(' ').trim();
        if (!name) {
          sink.log('Usage: /session switch <name>');
          return 'handled';
        }
        try {
          const hadInFlightBatch =
            (engine.activeBuild !== null && Object.keys(engine.activeBuild.stagedWrites).length > 0)
            || (engine.activeTuning !== null && Object.keys(engine.activeTuning.stagedWrites).length > 0);
          const discardedPending = engine.pendingWrite;
          let persistedInFlight = false;
          if (hadInFlightBatch) {
            persistedInFlight = await engine.persistInFlight();
          }
          const switched = await switchSession(projectRoot, name);
          engine.hydrateInFlight(switched);
          engine.pendingWrite = null;
          engine.memory.sessionName = switched.name;
          transcript.sessionName = switched.name;
          sink.log(`Switched to session "${switched.name}".`);
          if (hadInFlightBatch) {
            if (persistedInFlight) {
              sink.log('Note: previous session had unconfirmed staged writes (saved to its session slot before switching).');
            } else {
              sink.log('Warning: previous session had unconfirmed staged writes that could NOT be persisted to its session slot before switching (only already-persisted state was copied).');
            }
          }
          if (discardedPending) {
            sink.log(`Warning: discarded unconfirmed pending write for ${discardedPending.suggestedPath} (${discardedPending.label}) on session switch.`);
          }
          const resumeBanner = formatResumeInFlightBanner(engine);
          if (resumeBanner) {
            sink.log(resumeBanner);
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          sink.log(message);
        }
        return 'handled';
      }
      if (sub === 'export') {
        try {
          const exported = await exportSession(projectRoot);
          sink.log(exported.json);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          sink.log(message);
        }
        return 'handled';
      }
      if (sub === 'import') {
        const pathArg = parts.slice(2).join(' ').trim() || undefined;
        try {
          const current = await loadSession(projectRoot);
          const imported = await importSessionArtifacts(projectRoot, current, pathArg);
          await saveSession(projectRoot, imported.session);
          sink.log(`Imported ${imported.added} artifact id(s) from ${imported.source}.`);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          sink.log(message);
        }
        return 'handled';
      }
      sink.log('Usage: /session [list|switch <name>|export|import [path]]');
      return 'handled';
    }

    case 'emit-pack': {
      try {
        const listingSession = await tryLoadSession(projectRoot);
        const assembled = await assembleContentPack(projectRoot, listingSession
          ? { session: { name: listingSession.name, themes: listingSession.themes } }
          : {});
        const writeArg = parts[1];
        const writePath = writeArg && !writeArg.startsWith('-')
          ? writeArg
          : defaultPackWritePath(projectRoot);
        if (!assembled.load.ok) {
          sink.log(formatEmitPackReport(assembled));
          sink.log('Refused to write: loadContent failed. Inspect the draft below and fix YAML.');
          const fullJson = packJson(assembled.pack);
          const MAX_REPL_PACK_PREVIEW_CHARS = 2000;
          sink.log('');
          sink.log(formatHeading('Draft JSON'));
          if (fullJson.length > MAX_REPL_PACK_PREVIEW_CHARS) {
            sink.log(
              `${fullJson.slice(0, MAX_REPL_PACK_PREVIEW_CHARS).trimEnd()}\n`
              + `… (${fullJson.length} chars total — truncated in REPL; run "ai emit-pack" for full stdout JSON)`,
            );
          } else {
            sink.log(fullJson);
          }
          return 'handled';
        }
        const resolved = resolveUnderRoot(writePath, projectRoot);
        if (!(await withinRootReal(resolved, projectRoot))) {
          sink.log(`Error: --write target escapes the project root (${resolved})`);
          return 'handled';
        }
        await mkdir(dirname(resolved), { recursive: true });
        await writeFileNoFollow(resolved, packJson(assembled.pack), projectRoot, 'emit-pack');
        sink.log(`Wrote ${resolved}`);
        sink.log(formatEmitPackReport(assembled));
        const session = listingSession;
        if (session) {
          const { recordEvent } = await import('./session.js');
          recordEvent(session, 'pack_emitted', `chat /emit-pack → ${writePath}`);
          await saveSession(projectRoot, session);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        sink.log(message);
      }
      return 'handled';
    }

    default: {
      // Name the command the user actually TYPED, not its alias target
      // (v2.6 Stage C F-a4c8e217): '/next' used to print "Unknown command:
      // /suggest-next" — an error naming a command the user never entered,
      // because the alias was resolved before the message was formatted.
      const typed = parts[0].toLowerCase();
      const aliasNote = typed !== cmd ? ` (alias of /${cmd})` : '';
      sink.log(`Unknown command: /${typed}${aliasNote}. Type /help for available commands.`);
      return 'handled';
    }
  }
}
