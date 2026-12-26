// Tests — chat shell slash-command handling.
// runChatShell() itself is a readline REPL loop (not directly unit-testable);
// handleSlashCommand() is exported for tests so individual /commands can be
// exercised without wiring up stdin/stdout.

import { describe, it, expect, vi, afterEach } from 'vitest';
import { PassThrough } from 'node:stream';
import { mkdtemp, rm, writeFile, readFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  handleSlashCommand, runChatShell, persistTranscriptAtExit,
  formatChatTurn, formatTranscriptPretty, beginThinking,
  formatExitStagedWarning, formatResumeInFlightBanner,
} from './chat-shell.js';
import { setDisplayMode, formatHeading, COMMAND_ALIASES } from './chat-studio.js';
import { MAX_EXPERIMENT_RUNS } from './chat-experiments.js';
import { createChatEngine } from './chat-engine.js';
import { createTranscript, addToTranscript, defaultTranscriptPath } from './chat-transcript.js';
import { createBuildState, type BuildPlan, type BuildStep } from './chat-build-planner.js';
import { createTuningState, type TuningPlan, type TuningStep } from './chat-balance-analyzer.js';
import type { OllamaTextClient, PromptInput, PromptResult } from './client.js';

function mockClient(response = 'ok'): OllamaTextClient {
  return {
    async generate(_input: PromptInput): Promise<PromptResult> {
      return { ok: true, text: response };
    },
  };
}

function makeEngine(projectRoot = '/fake/project-root') {
  return createChatEngine({ client: mockClient(), projectRoot });
}

afterEach(() => {
  vi.restoreAllMocks();
});

// v2.6 audit F-ed21662f — `parseInt(parts[1] ?? '0', 10)` on a non-numeric
// tick argument (e.g. "abc") produces NaN for startTick. Since ANY
// comparison against NaN is false, `endTick <= startTick` never trips, so
// the usage guard was bypassed and execution proceeded into
// analyzeWindow(replay, NaN, endTick). Because `tick >= NaN` is always
// false, the window filter matched zero ticks, and the command silently
// reported "0 ticks analyzed, 0 findings" — indistinguishable from a
// legitimately empty (but validly specified) window. The user got no signal
// that their input was malformed.
describe('handleSlashCommand — /analyze-window (F-ed21662f)', () => {
  const validReplay = '{"ticks":[{"tick":10,"alertLevel":0.3},{"tick":20,"alertLevel":0.5}]}';

  it('shows the usage message for a non-numeric startTick instead of silently analyzing 0 ticks', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const engine = makeEngine();
    const transcript = createTranscript(null);

    const result = await handleSlashCommand(
      `/analyze-window abc 50 ${validReplay}`,
      engine, transcript, '/fake/project-root', false,
    );

    expect(result).toBe('handled');
    const logged = logSpy.mock.calls.flat().join('\n');
    expect(logged).toContain('Usage: /analyze-window');
    // Must NOT have silently proceeded into analyzeWindow's own summary line.
    expect(logged).not.toMatch(/ticks analyzed/);
  });

  it('shows the usage message for a non-numeric endTick instead of silently analyzing 0 ticks', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const engine = makeEngine();
    const transcript = createTranscript(null);

    const result = await handleSlashCommand(
      `/analyze-window 10 xyz ${validReplay}`,
      engine, transcript, '/fake/project-root', false,
    );

    expect(result).toBe('handled');
    const logged = logSpy.mock.calls.flat().join('\n');
    expect(logged).toContain('Usage: /analyze-window');
    expect(logged).not.toMatch(/ticks analyzed/);
  });

  it('still shows the usage message for a genuinely empty numeric range (regression)', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const engine = makeEngine();
    const transcript = createTranscript(null);

    const result = await handleSlashCommand(
      `/analyze-window 50 10 ${validReplay}`, // endTick <= startTick
      engine, transcript, '/fake/project-root', false,
    );

    expect(result).toBe('handled');
    expect(logSpy.mock.calls.flat().join('\n')).toContain('Usage: /analyze-window');
  });

  it('still analyzes a valid numeric tick range and reports the real summary', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const engine = makeEngine();
    const transcript = createTranscript(null);

    const result = await handleSlashCommand(
      `/analyze-window 0 30 ${validReplay}`,
      engine, transcript, '/fake/project-root', false,
    );

    expect(result).toBe('handled');
    const logged = logSpy.mock.calls.flat().join('\n');
    expect(logged).not.toContain('Usage: /analyze-window');
    expect(logged).toMatch(/ticks analyzed/);
  });
});

// v2.6 Stage C F-3f6b0d95 — the same NaN family as F-ed21662f, applied to the
// two experiment commands: NaN slides through range guards because every
// comparison against NaN is false, so '/experiment-run abc' printed
// 'Experiment plan: NaN runs' and '/experiment-sweep rumorClarity a b c'
// printed 'from NaN to NaN step NaN (0 points)'.
describe('handleSlashCommand — /experiment-run + /experiment-sweep NaN guards (F-3f6b0d95)', () => {
  it('/experiment-run with a non-numeric count shows usage, never "NaN runs"', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const result = await handleSlashCommand(
      '/experiment-run abc',
      makeEngine(), createTranscript(null), '/fake/project-root', false,
    );
    expect(result).toBe('handled');
    const logged = logSpy.mock.calls.flat().join('\n');
    expect(logged).toContain('Usage: /experiment-run');
    expect(logged).not.toContain('NaN');
  });

  it('/experiment-run with a valid count still works', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const engine = makeEngine();
    const result = await handleSlashCommand(
      '/experiment-run 5 my-label',
      engine, createTranscript(null), '/fake/project-root', false,
    );
    expect(result).toBe('handled');
    const logged = logSpy.mock.calls.flat().join('\n');
    expect(logged).toContain('Experiment plan: 5 runs as "my-label"');
    expect(logged).not.toContain('Usage: /experiment-run');
    expect(logged).not.toContain('Use the experiment runner API');
    expect(engine.lastExperiment).not.toBeNull();
    expect(engine.lastExperiment?.completedRuns).toBe(5);
  });

  it('/experiment-sweep with non-numeric range args shows usage, never NaN', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const result = await handleSlashCommand(
      '/experiment-sweep rumorClarity a b c',
      makeEngine(), createTranscript(null), '/fake/project-root', false,
    );
    expect(result).toBe('handled');
    const logged = logSpy.mock.calls.flat().join('\n');
    expect(logged).toContain('Usage: /experiment-sweep');
    expect(logged).not.toContain('NaN');
  });

  it('/experiment-sweep with a valid range executes runParameterSweep and prints formatted results (F-d3a8b565)', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const engine = createChatEngine({
      client: mockClient(),
      projectRoot: '/fake/project-root',
      replayProducer: (seed, overrides) => JSON.stringify({
        ticks: [{ tick: 0, metrics: { alertPressure: Number(overrides?.rumorClarity ?? 0.3) + seed * 0.01 } }],
        metadata: { source: 'simulation', provenance: 'simulation', seed, tickLimit: 1, syntheticFallback: false },
      }),
    });
    const result = await handleSlashCommand(
      '/experiment-sweep rumorClarity 0.4 0.8 0.2 --runs 2',
      engine, createTranscript(null), '/fake/project-root', false,
    );
    expect(result).toBe('handled');
    const logged = logSpy.mock.calls.flat().join('\n');
    expect(logged).toContain('Sweep: rumorClarity from 0.4 to 0.8 step 0.2');
    expect(logged).toContain('Parameter Sweep: rumorClarity');
    expect(logged).toContain('Points: 3');
    expect(logged).not.toContain('Usage: /experiment-sweep');
    expect(logged).not.toContain('Use the sweep runner API');
  });

  it('/experiment-sweep with step <= 0 shows usage and rejects cleanly (F-d3a8b565)', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const result = await handleSlashCommand(
      '/experiment-sweep rumorClarity 0.4 0.8 0',
      makeEngine(), createTranscript(null), '/fake/project-root', false,
    );
    expect(result).toBe('handled');
    const logged = logSpy.mock.calls.flat().join('\n');
    expect(logged).toContain('Usage: /experiment-sweep');
    expect(logged).toContain('positive');
  });

  it('/experiment-sweep with a tiny step is capped in --dry-run, never millions of points', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const result = await handleSlashCommand(
      '/experiment-sweep rumorClarity 0 1 1e-8 --dry-run',
      makeEngine(), createTranscript(null), '/fake/project-root', false,
    );
    expect(result).toBe('handled');
    const logged = logSpy.mock.calls.flat().join('\n');
    expect(logged).toContain(`(${MAX_EXPERIMENT_RUNS} points)`);
    expect(logged).toContain('Dry-run preview:');
    expect(logged).not.toMatch(/\(\d{6,} points\)/);
  });
});

// v2.6 Stage C F-4be7a3c2 — /execute used to print 'Executing all remaining
// steps...' and then nothing until the whole batch finished. Each step must
// now emit a [n/N] liveness line as it completes.
describe('handleSlashCommand — /execute per-step progress (F-4be7a3c2)', () => {
  function scaffoldStep(id: number, description: string): BuildStep {
    return {
      id, description,
      command: 'create-room', intent: 'scaffold',
      params: { kind: 'room', theme: `theme-${id}` },
      dependencies: [], artifactOutputs: ['rooms'],
      usePriorContent: false, status: 'pending',
    };
  }

  it('prints a [n/N] line per step as the batch runs', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const yaml = 'id: shell-room\ntype: room\nname: Shell Room';
    const engine = createChatEngine({
      client: mockClient(yaml),
      projectRoot: '/tmp/nonexistent-' + Date.now(),
    });
    const plan: BuildPlan = {
      goal: 'shell test',
      steps: [scaffoldStep(1, 'first'), scaffoldStep(2, 'second')],
      estimatedSteps: 2,
      warnings: [],
    };
    engine.activeBuild = createBuildState(plan);

    const result = await handleSlashCommand(
      '/execute', engine, createTranscript(null), '/fake/project-root', false,
    );

    expect(result).toBe('handled');
    const logged = logSpy.mock.calls.flat().join('\n');
    expect(logged).toContain('[1/2]');
    expect(logged).toContain('[2/2]');
  });
});

// F-591fae03 (tuning parity, inverting the wave-4 F-03875ef5 pin above):
// /tune-step and /tune-execute now surface the BATCH consent surface
// ("N file(s) staged -- write all?") instead of the old singular
// "Content staged for X" line — tuning steps accumulate into
// activeTuning.stagedWrites rather than the old shared pendingWrite slot,
// and executeTuningStep's completion promotion surfaces the batch once the
// plan has nothing left to run (there is no emit-pack-equivalent tail to
// gate on, so "plan complete with content still staged" is the trigger).
// A single-step /tune-step plan is simultaneously its own last step, so it
// exercises the SAME completion-promotion path as a full /tune-execute
// batch — intentional: rather than reinventing a per-step singular message
// for a value that no longer lives in a per-step slot, both commands share
// one consent surface, firing only once there is something to actually
// confirm.
describe('handleSlashCommand — /tune-step and /tune-execute surface staged writes (F-591fae03)', () => {
  function tuningStep(id: number, description: string): TuningStep {
    return {
      id, description,
      command: 'create-room', intent: 'scaffold',
      params: { kind: 'room', theme: `tune-${id}` },
      dependencies: [], expectedEffect: 'none', status: 'pending',
    };
  }

  it('/tune-step tells the user a write is staged and confirmable', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const yaml = 'id: shell-tuned-room\ntype: room\nname: Shell Tuned Room';
    const engine = createChatEngine({
      client: mockClient(yaml),
      projectRoot: '/tmp/nonexistent-' + Date.now(),
    });
    engine.activeTuning = createTuningState({
      goal: 'shell tune test',
      steps: [tuningStep(1, 'first')],
      warnings: [],
    } satisfies TuningPlan);

    const result = await handleSlashCommand(
      '/tune-step', engine, createTranscript(null), '/fake/project-root', false,
    );

    expect(result).toBe('handled');
    const logged = logSpy.mock.calls.flat().join('\n');
    expect(logged).toContain('file(s) staged -- write all?');
    expect(logged).toContain('shell-tuned-room.yaml');
    expect(logged).toContain('Say "yes" to write all');
  });

  it('/tune-execute tells the user a write is staged after the batch completes', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const yaml = 'id: shell-tuned-room\ntype: room\nname: Shell Tuned Room';
    const engine = createChatEngine({
      client: mockClient(yaml),
      projectRoot: '/tmp/nonexistent-' + Date.now(),
    });
    engine.activeTuning = createTuningState({
      goal: 'shell tune batch test',
      steps: [tuningStep(1, 'first'), tuningStep(2, 'second')],
      warnings: [],
    } satisfies TuningPlan);

    const result = await handleSlashCommand(
      '/tune-execute', engine, createTranscript(null), '/fake/project-root', false,
    );

    expect(result).toBe('handled');
    const logged = logSpy.mock.calls.flat().join('\n');
    expect(logged).toContain('file(s) staged -- write all?');
    expect(logged).toContain('shell-tuned-room.yaml');
    expect(logged).toContain('Say "yes" to write all');
  });
});

// v2.6 Stage C F-77c30d19 + F-2ef8b590 — the REPL end-to-end: transcript must
// survive Ctrl+D (stream EOF), save failures must be reported as failures
// (never a false 'Transcript saved'), and a throwing slash command must not
// crash the shell.
describe('runChatShell — exit save + crash safety (F-77c30d19, F-2ef8b590)', () => {
  let projectRoot: string;

  afterEach(async () => {
    if (projectRoot) {
      try { await rm(projectRoot, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  function startShell(root: string, opts: { saveTranscripts: boolean }) {
    const input = new PassThrough();
    const output = new PassThrough();
    const errorOutput = new PassThrough();
    const outChunks: string[] = [];
    const errChunks: string[] = [];
    output.on('data', (c: Buffer | string) => outChunks.push(String(c)));
    errorOutput.on('data', (c: Buffer | string) => errChunks.push(String(c)));
    void runChatShell({
      client: mockClient('MOCK_REPLY'),
      projectRoot: root,
      saveTranscripts: opts.saveTranscripts,
      input,
      output,
      errorOutput,
    });
    return {
      input,
      output,
      errorOutput,
      outText: () => outChunks.join(''),
      errText: () => errChunks.join(''),
    };
  }

  it('saves the transcript when input ends (Ctrl+D) with saveTranscripts: true', async () => {
    projectRoot = await mkdtemp(join(tmpdir(), 'chat-shell-exit-'));

    const { input, outText } = startShell(projectRoot, { saveTranscripts: true });

    input.write('hello there\n');
    // Wait for the turn to complete (unknown-intent reply printed).
    await vi.waitFor(() => expect(outText()).toContain('not sure'));

    input.end(); // Ctrl+D

    const path = defaultTranscriptPath(projectRoot, 'unnamed');
    await vi.waitFor(async () => { await access(path); });
    const onDisk = await readFile(path, 'utf-8');
    expect(onDisk).toContain('hello there');
    expect(outText()).toContain('Transcript saved to');
  });

  it('reports a failed exit-save as NOT saved (no false success) and does not crash', async () => {
    projectRoot = await mkdtemp(join(tmpdir(), 'chat-shell-exit-fail-'));
    // A FILE where the transcript DIRECTORY must go → mkdir throws.
    await writeFile(join(projectRoot, '.ai-transcripts'), 'not a directory', 'utf-8');

    const { input, outText, errText } = startShell(projectRoot, { saveTranscripts: true });
    input.write('hello there\n');
    await vi.waitFor(() => expect(outText()).toContain('not sure'));

    input.end();

    await vi.waitFor(() => expect(errText()).toContain('Transcript NOT saved'));
    expect(outText()).not.toContain('Transcript saved to');
  });

  it('a throwing slash command prints Error and the REPL keeps running (F-2ef8b590)', async () => {
    projectRoot = await mkdtemp(join(tmpdir(), 'chat-shell-crash-'));
    await writeFile(join(projectRoot, '.ai-transcripts'), 'not a directory', 'utf-8');

    const { input, outText, errText } = startShell(projectRoot, { saveTranscripts: true });

    // Get one message into the transcript so /save actually attempts a write.
    input.write('hello there\n');
    await vi.waitFor(() => expect(outText()).toContain('not sure'));

    // /save → saveTranscript's mkdir throws → outer catch must absorb it.
    input.write('/save\n');
    await vi.waitFor(() => expect(errText()).toContain('Error:'));
    expect(outText()).not.toContain('Transcript saved to');

    // The REPL survived: another command still works.
    input.write('/memory\n');
    await vi.waitFor(() => expect(outText()).toContain('Messages:'));

    input.end();
  });
});

// v2.6 Stage C F-a4c8e217 — the unknown-command message used to name the
// alias TARGET, not what the user typed: '/next' printed "Unknown command:
// /suggest-next".
describe('handleSlashCommand — /session list and switch', () => {
  it('lists named slots and switches the active copy', async () => {
    const projectRoot = await mkdtemp(join(tmpdir(), 'chat-session-'));
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const { createSession, saveSession } = await import('./session.js');
      const harbor = createSession('harbor');
      await saveSession(projectRoot, harbor);
      const underdark = createSession('underdark');
      await saveSession(projectRoot, underdark);

      await handleSlashCommand(
        '/session list', makeEngine(projectRoot), createTranscript(null), projectRoot, false,
      );
      const listed = logSpy.mock.calls.flat().join('\n');
      expect(listed).toContain('harbor');
      expect(listed).toContain('underdark');

      logSpy.mockClear();
      await handleSlashCommand(
        '/session switch harbor', makeEngine(projectRoot), createTranscript(null), projectRoot, false,
      );
      expect(logSpy.mock.calls.flat().join('\n')).toContain('Switched to session "harbor"');
    } finally {
      await rm(projectRoot, { recursive: true, force: true });
    }
  });
});

describe('handleSlashCommand — unknown command names the typed command (F-a4c8e217)', () => {
  it('reports the original typed alias, not its resolved target', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const result = await handleSlashCommand(
      '/next', makeEngine(), createTranscript(null), '/fake/project-root', false,
    );
    expect(result).toBe('handled');
    const logged = logSpy.mock.calls.flat().join('\n');
    expect(logged).toContain('Unknown command: /next');
    expect(logged).not.toContain('Unknown command: /suggest-next');
  });

  it('reports a plain unknown command unchanged', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await handleSlashCommand(
      '/tunestatus', makeEngine(), createTranscript(null), '/fake/project-root', false,
    );
    expect(logSpy.mock.calls.flat().join('\n')).toContain('Unknown command: /tunestatus');
  });
});

// persistTranscriptAtExit — the single exit-save path (F-77c30d19).
describe('persistTranscriptAtExit', () => {
  let projectRoot: string;

  afterEach(async () => {
    if (projectRoot) {
      try { await rm(projectRoot, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  it('writes the transcript and returns the path', async () => {
    projectRoot = await mkdtemp(join(tmpdir(), 'persist-exit-'));
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const transcript = createTranscript('exit-test');
    addToTranscript(transcript, { role: 'user', content: 'keep me', timestamp: 't' });

    const saved = await persistTranscriptAtExit(transcript, projectRoot, true);

    expect(saved).not.toBeNull();
    const onDisk = await readFile(saved!, 'utf-8');
    expect(onDisk).toContain('keep me');
    expect(logSpy.mock.calls.flat().join('\n')).toContain('Transcript saved to');
  });

  it('is a no-op when saveTranscripts is false or the transcript is empty', async () => {
    projectRoot = await mkdtemp(join(tmpdir(), 'persist-exit-noop-'));
    const transcript = createTranscript('noop');
    expect(await persistTranscriptAtExit(transcript, projectRoot, true)).toBeNull();
    addToTranscript(transcript, { role: 'user', content: 'x', timestamp: 't' });
    expect(await persistTranscriptAtExit(transcript, projectRoot, false)).toBeNull();
  });

  it('never throws on a disk failure — reports NOT saved instead', async () => {
    projectRoot = await mkdtemp(join(tmpdir(), 'persist-exit-fail-'));
    await writeFile(join(projectRoot, '.ai-transcripts'), 'blocking file', 'utf-8');
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const transcript = createTranscript('doomed');
    addToTranscript(transcript, { role: 'user', content: 'x', timestamp: 't' });

    const saved = await persistTranscriptAtExit(transcript, projectRoot, true);

    expect(saved).toBeNull();
    expect(errSpy.mock.calls.flat().join('\n')).toContain('Transcript NOT saved');
  });

  it('honors transcriptPath instead of the default .ai-transcripts dest (F-ef949bc5)', async () => {
    projectRoot = await mkdtemp(join(tmpdir(), 'persist-exit-path-'));
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const custom = join(projectRoot, 'notes.txt');
    const transcript = createTranscript('path-test');
    addToTranscript(transcript, { role: 'user', content: 'keep me', timestamp: 't' });

    const saved = await persistTranscriptAtExit(transcript, projectRoot, true, custom);

    expect(saved).toBeTruthy();
    const onDisk = await readFile(saved!, 'utf-8');
    expect(onDisk).toContain('keep me');
    expect(await readFile(custom, 'utf-8')).toContain('keep me');
    expect(logSpy.mock.calls.flat().join('\n')).toContain('Transcript saved to');
    await expect(access(defaultTranscriptPath(projectRoot, 'path-test'))).rejects.toThrow();
  });
});

describe('formatChatTurn + formatTranscriptPretty (F-8819f045)', () => {
  afterEach(() => setDisplayMode('compact'));

  it('labels user/assistant turns You/Assistant in compact mode', () => {
    setDisplayMode('compact');
    expect(formatChatTurn({ role: 'user', content: 'hello', timestamp: '2026-01-01T00:00:00.000Z' }))
      .toBe('You: hello');
    expect(formatChatTurn({ role: 'assistant', content: 'hi', timestamp: '2026-01-01T00:00:01.000Z' }))
      .toBe('Assistant: hi');
    expect(formatChatTurn({ role: 'user', content: 'hello', timestamp: '2026-01-01T00:00:00.000Z' }))
      .not.toContain('2026-01-01');
  });

  it('includes the stored timestamp in verbose mode', () => {
    setDisplayMode('verbose');
    expect(formatChatTurn({ role: 'user', content: 'hello', timestamp: '2026-01-01T00:00:00.000Z' }))
      .toBe('You [2026-01-01T00:00:00.000Z]: hello');
    expect(formatChatTurn({ role: 'assistant', content: 'hi', timestamp: '2026-01-01T00:00:01.000Z' }))
      .toBe('Assistant [2026-01-01T00:00:01.000Z]: hi');
  });

  it('pretty-prints the in-memory transcript with the same labels as the REPL', () => {
    setDisplayMode('compact');
    const t = createTranscript('pretty');
    addToTranscript(t, { role: 'user', content: 'hello', timestamp: '2026-01-01T00:00:00.000Z' });
    addToTranscript(t, { role: 'assistant', content: 'hi there', timestamp: '2026-01-01T00:00:01.000Z' });
    const pretty = formatTranscriptPretty(t);
    expect(pretty).toContain('You: hello');
    expect(pretty).toContain('Assistant: hi there');
    expect(pretty).not.toContain('(thinking...)');
  });
});

describe('beginThinking (F-8819f045)', () => {
  it('writes then erases (thinking...) on a TTY', () => {
    const chunks: string[] = [];
    const stream = new PassThrough();
    (stream as unknown as { isTTY: boolean }).isTTY = true;
    stream.on('data', (c: Buffer | string) => chunks.push(String(c)));
    const end = beginThinking(stream);
    end();
    const written = chunks.join('');
    expect(written).toContain('(thinking...)');
    expect(written).toContain('\r\x1b[K');
  });

  it('is a no-op when the stream is not a TTY', () => {
    const chunks: string[] = [];
    const stream = new PassThrough();
    stream.on('data', (c: Buffer | string) => chunks.push(String(c)));
    const end = beginThinking(stream);
    end();
    expect(chunks.join('')).toBe('');
  });
});

describe('runChatShell — labeled turns, no leftover thinking (F-8819f045)', () => {
  let projectRoot: string;

  afterEach(async () => {
    setDisplayMode('compact');
    if (projectRoot) {
      try { await rm(projectRoot, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  it('prints You:/Assistant: labels and never leaves (thinking...) on stdout', async () => {
    projectRoot = await mkdtemp(join(tmpdir(), 'chat-shell-labels-'));
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: string[] = [];
    output.on('data', (c: Buffer | string) => chunks.push(String(c)));
    void runChatShell({
      client: mockClient('MOCK_REPLY'),
      projectRoot,
      saveTranscripts: false,
      input,
      output,
    });

    input.write('hello there\n');
    await vi.waitFor(() => expect(chunks.join('')).toMatch(/Assistant:/));

    const out = chunks.join('');
    expect(out).toContain('You: hello there');
    expect(out).toMatch(/Assistant:/);
    expect(out).not.toContain('(thinking...)');
    input.end();
  });

  it('includes timestamps in verbose display mode', async () => {
    setDisplayMode('verbose');
    projectRoot = await mkdtemp(join(tmpdir(), 'chat-shell-verbose-'));
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: string[] = [];
    output.on('data', (c: Buffer | string) => chunks.push(String(c)));
    void runChatShell({
      client: mockClient('MOCK_REPLY'),
      projectRoot,
      saveTranscripts: false,
      input,
      output,
    });

    input.write('hello there\n');
    await vi.waitFor(() => expect(chunks.join('')).toMatch(/Assistant \[/));

    const out = chunks.join('');
    expect(out).toMatch(/You \[[0-9T:.Z-]+\]: hello there/);
    expect(out).toMatch(/Assistant \[[0-9T:.Z-]+\]:/);
    expect(out).not.toContain('(thinking...)');
    input.end();
  });

  it('erases (thinking...) on a TTY before the assistant reply', async () => {
    projectRoot = await mkdtemp(join(tmpdir(), 'chat-shell-tty-'));
    const input = new PassThrough();
    const output = new PassThrough();
    (output as unknown as { isTTY: boolean }).isTTY = true;
    const chunks: string[] = [];
    output.on('data', (c: Buffer | string) => chunks.push(String(c)));
    void runChatShell({
      client: mockClient('MOCK_REPLY'),
      projectRoot,
      saveTranscripts: false,
      input,
      output,
    });

    input.write('hello there\n');
    await vi.waitFor(() => expect(chunks.join('')).toMatch(/Assistant:/));

    const written = chunks.join('');
    expect(written).toContain('(thinking...)');
    expect(written).toContain('\r\x1b[K');
    expect(written.indexOf('\r\x1b[K')).toBeLessThan(written.indexOf('Assistant:'));
    input.end();
  });

  it('saves to --write <path> on exit, not the default .ai-transcripts file (F-ef949bc5)', async () => {
    projectRoot = await mkdtemp(join(tmpdir(), 'chat-shell-write-'));
    const custom = join(projectRoot, 'notes.txt');
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: string[] = [];
    output.on('data', (c: Buffer | string) => chunks.push(String(c)));
    void runChatShell({
      client: mockClient('MOCK_REPLY'),
      projectRoot,
      saveTranscripts: true,
      transcriptPath: custom,
      input,
      output,
    });

    input.write('hello there\n');
    await vi.waitFor(() => expect(chunks.join('')).toMatch(/Assistant:/));
    input.end();

    await vi.waitFor(async () => { await access(custom); });
    const onDisk = await readFile(custom, 'utf-8');
    expect(onDisk).toContain('hello there');
    await expect(access(defaultTranscriptPath(projectRoot, 'unnamed'))).rejects.toThrow();
  });
});

describe('handleSlashCommand — /transcript pretty-print (F-8819f045)', () => {
  afterEach(() => setDisplayMode('compact'));

  it('prints the labeled transcript via formatHeading', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const transcript = createTranscript(null);
    addToTranscript(transcript, { role: 'user', content: 'hello', timestamp: 't0' });
    addToTranscript(transcript, { role: 'assistant', content: 'hi', timestamp: 't1' });

    const result = await handleSlashCommand(
      '/transcript', makeEngine(), transcript, '/fake/project-root', false,
    );

    expect(result).toBe('handled');
    const logged = logSpy.mock.calls.flat().join('\n');
    expect(logged).toContain(formatHeading('Transcript'));
    expect(logged).toContain('You: hello');
    expect(logged).toContain('Assistant: hi');
    expect(logged).not.toContain('(thinking...)');
  });

  it('/save writes to a custom transcriptPath (F-ef949bc5)', async () => {
    const projectRoot = await mkdtemp(join(tmpdir(), 'chat-save-path-'));
    try {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const custom = join(projectRoot, 'notes.txt');
      const transcript = createTranscript('save-path');
      addToTranscript(transcript, { role: 'user', content: 'keep me', timestamp: 't' });

      const result = await handleSlashCommand(
        '/save', makeEngine(projectRoot), transcript, projectRoot, true, custom,
      );

      expect(result).toBe('handled');
      expect(logSpy.mock.calls.flat().join('\n')).toContain('Transcript saved to');
      const onDisk = await readFile(custom, 'utf-8');
      expect(onDisk).toContain('keep me');
    } finally {
      await rm(projectRoot, { recursive: true, force: true });
    }
  });
});

describe('handleSlashCommand — /undo and /models', () => {
  it('/undo reports nothing to restore when no content_applied event exists', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const engine = makeEngine();
    engine.pendingWrite = { content: 'x', suggestedPath: 'x.yaml', label: 'x' };
    const result = await handleSlashCommand(
      '/undo', engine, createTranscript(null), '/fake/project-root', false,
    );
    expect(result).toBe('handled');
    expect(logSpy.mock.calls.flat().join('\n')).toMatch(/nothing to undo|backup not found|Error:/i);
    expect(engine.pendingWrite).not.toBeNull();
  });

  it('/models prints the configured model even when listModels is missing', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const result = await handleSlashCommand(
      '/models', makeEngine(), createTranscript(null), '/fake/project-root', false,
    );
    expect(result).toBe('handled');
    const logged = logSpy.mock.calls.flat().join('\n');
    expect(logged).toContain('Configured model:');
  });
});

// F-a63c0e57: warn-on-exit for unconfirmed staged content. F-3f17cbc3 now
// serializes BuildState/TuningState into the session file; this warning
// stays as defense in depth (persist refusal / over-budget attach).
describe('formatExitStagedWarning (F-a63c0e57)', () => {
  function scaffoldStep(id: number): BuildStep {
    return {
      id, description: `step ${id}`, command: 'create-room', intent: 'scaffold',
      params: { kind: 'room', theme: `theme-${id}` }, dependencies: [],
      artifactOutputs: ['rooms'], usePriorContent: false, status: 'pending',
    };
  }
  function tuningStep(id: number): TuningStep {
    return {
      id, description: `tune ${id}`, command: 'create-room', intent: 'scaffold',
      params: { kind: 'room', theme: `tune-${id}` }, dependencies: [],
      expectedEffect: 'none', status: 'pending',
    };
  }

  it('returns null when nothing is staged', () => {
    const engine = makeEngine();
    expect(formatExitStagedWarning(engine)).toBeNull();
  });

  it('returns null when a build exists but has not staged anything yet', () => {
    const engine = makeEngine();
    engine.activeBuild = createBuildState({
      goal: 'haunted market', steps: [scaffoldStep(1)], estimatedSteps: 1, warnings: [],
    } satisfies BuildPlan);
    expect(formatExitStagedWarning(engine)).toBeNull();
  });

  it('names the build goal and every staged path when activeBuild.stagedWrites is non-empty', () => {
    const engine = makeEngine();
    engine.activeBuild = createBuildState({
      goal: 'haunted market', steps: [scaffoldStep(1)], estimatedSteps: 1, warnings: [],
    } satisfies BuildPlan);
    engine.activeBuild.stagedWrites['content/rooms/market-hall.yaml'] = {
      content: 'id: market-hall', suggestedPath: 'content/rooms/market-hall.yaml',
      label: 'room: market-hall', sourceStepId: 1,
    };
    const warning = formatExitStagedWarning(engine);
    expect(warning).not.toBeNull();
    expect(warning).toContain('haunted market');
    expect(warning).toContain('content/rooms/market-hall.yaml');
    expect(warning).toMatch(/lose|lost/i);
  });

  it('names the tuning goal and every staged path when activeTuning.stagedWrites is non-empty', () => {
    const engine = makeEngine();
    engine.activeTuning = createTuningState({
      goal: 'paranoia pass', steps: [tuningStep(1)], warnings: [],
    } satisfies TuningPlan);
    engine.activeTuning.stagedWrites['content/rooms/tuned-room.yaml'] = {
      content: 'id: tuned-room', suggestedPath: 'content/rooms/tuned-room.yaml',
      label: 'room: tuned-room', sourceStepId: 1,
    };
    const warning = formatExitStagedWarning(engine);
    expect(warning).not.toBeNull();
    expect(warning).toContain('paranoia pass');
    expect(warning).toContain('content/rooms/tuned-room.yaml');
  });

  it('names both when build and tuning are simultaneously staged', () => {
    const engine = makeEngine();
    engine.activeBuild = createBuildState({
      goal: 'build goal', steps: [scaffoldStep(1)], estimatedSteps: 1, warnings: [],
    } satisfies BuildPlan);
    engine.activeBuild.stagedWrites['content/rooms/b.yaml'] = {
      content: 'id: b', suggestedPath: 'content/rooms/b.yaml', label: 'room: b', sourceStepId: 1,
    };
    engine.activeTuning = createTuningState({
      goal: 'tune goal', steps: [tuningStep(1)], warnings: [],
    } satisfies TuningPlan);
    engine.activeTuning.stagedWrites['content/rooms/t.yaml'] = {
      content: 'id: t', suggestedPath: 'content/rooms/t.yaml', label: 'room: t', sourceStepId: 1,
    };
    const warning = formatExitStagedWarning(engine);
    expect(warning).toContain('build goal');
    expect(warning).toContain('content/rooms/b.yaml');
    expect(warning).toContain('tune goal');
    expect(warning).toContain('content/rooms/t.yaml');
  });
});

// Wiring proof: the REPL 'close' handler (Ctrl+D, /quit, Ctrl+C) actually
// prints formatExitStagedWarning's text, not just that the formatter itself
// is correct in isolation.
describe('runChatShell — warns on exit with unconfirmed staged content (F-a63c0e57)', () => {
  let projectRoot: string;

  afterEach(async () => {
    if (projectRoot) {
      try { await rm(projectRoot, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  it('prints a staged-content warning to stderr on Ctrl+D when a build step has staged unconfirmed content', async () => {
    projectRoot = await mkdtemp(join(tmpdir(), 'chat-shell-exit-warn-'));

    const input = new PassThrough();
    const output = new PassThrough();
    const errorOutput = new PassThrough();
    const outChunks: string[] = [];
    const errChunks: string[] = [];
    output.on('data', (c: Buffer | string) => outChunks.push(String(c)));
    errorOutput.on('data', (c: Buffer | string) => errChunks.push(String(c)));
    const rulesetYaml = [
      'id: warn-ruleset', 'name: Warn Ruleset', 'version: 0.1.0',
      'stats:', '  - id: vigor', '    name: Vigor', '    default: 5',
      'resources:', '  - id: hp', '    name: HP', '    default: 20',
      'verbs:', '  - id: move', '    name: Move',
      'formulas: []', 'defaultModules: []', 'progressionModels: []',
    ].join('\n');
    void runChatShell({
      client: mockClient(rulesetYaml),
      projectRoot,
      saveTranscripts: false,
      input,
      output,
      errorOutput,
    });

    input.write('/build a haunted market district\n');
    await vi.waitFor(() => expect(outChunks.join('')).toContain('Build Plan'));

    input.write('/step\n');
    await vi.waitFor(() => expect(outChunks.join('')).toContain('Step 1'));

    input.end(); // Ctrl+D

    await vi.waitFor(() => {
      const err = errChunks.join('');
      expect(err).toMatch(/unconfirmed staged content/i);
      expect(err).toContain('haunted market district');
    });
  });
});

// F-3f17cbc3: resume banner (not the exit-loss wording) after hydrating
// in-flight BuildState/TuningState from the session file.
describe('formatResumeInFlightBanner (F-3f17cbc3)', () => {
  function scaffoldStep(id: number): BuildStep {
    return {
      id, description: `step ${id}`, command: 'create-room', intent: 'scaffold',
      params: { kind: 'room', theme: `theme-${id}` }, dependencies: [],
      artifactOutputs: ['rooms'], usePriorContent: false, status: 'pending',
    };
  }
  function tuningStep(id: number): TuningStep {
    return {
      id, description: `tune ${id}`, command: 'create-room', intent: 'scaffold',
      params: { kind: 'room', theme: `tune-${id}` }, dependencies: [],
      expectedEffect: 'none', status: 'pending',
    };
  }

  it('returns null when nothing is staged', () => {
    const engine = makeEngine();
    expect(formatResumeInFlightBanner(engine)).toBeNull();
  });

  it('names the build goal, every staged path, and yes/no|/step — not the exit-loss wording', () => {
    const engine = makeEngine();
    engine.activeBuild = createBuildState({
      goal: 'haunted market', steps: [scaffoldStep(1)], estimatedSteps: 1, warnings: [],
    } satisfies BuildPlan);
    engine.activeBuild.stagedWrites['content/rooms/market-hall.yaml'] = {
      content: 'id: market-hall', suggestedPath: 'content/rooms/market-hall.yaml',
      label: 'room: market-hall', sourceStepId: 1,
    };
    const banner = formatResumeInFlightBanner(engine);
    expect(banner).not.toBeNull();
    expect(banner).toContain('haunted market');
    expect(banner).toContain('content/rooms/market-hall.yaml');
    expect(banner).toMatch(/yes/i);
    expect(banner).toMatch(/no/i);
    expect(banner).toMatch(/\/step/);
    expect(banner).not.toMatch(/lose|lost/i);
    expect(banner).not.toMatch(/exiting now/i);
  });

  it('names the tuning goal and every staged path', () => {
    const engine = makeEngine();
    engine.activeTuning = createTuningState({
      goal: 'paranoia pass', steps: [tuningStep(1)], warnings: [],
    } satisfies TuningPlan);
    engine.activeTuning.stagedWrites['content/rooms/tuned-room.yaml'] = {
      content: 'id: tuned-room', suggestedPath: 'content/rooms/tuned-room.yaml',
      label: 'room: tuned-room', sourceStepId: 1,
    };
    const banner = formatResumeInFlightBanner(engine);
    expect(banner).toContain('paranoia pass');
    expect(banner).toContain('content/rooms/tuned-room.yaml');
  });
});

describe('runChatShell — resumes in-flight batches from the session file (F-3f17cbc3)', () => {
  let projectRoot: string;

  afterEach(async () => {
    if (projectRoot) {
      try { await rm(projectRoot, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  it('prints a resume banner (not the exit-loss wording) when .ai-session.json holds stagedWrites', async () => {
    projectRoot = await mkdtemp(join(tmpdir(), 'chat-shell-resume-'));
    const { createSession, saveSession } = await import('./session.js');
    const session = createSession('resume-test');
    session.activeBuild = createBuildState({
      goal: 'haunted market',
      steps: [{
        id: 1, description: 'room', command: 'create-room', intent: 'scaffold',
        params: { kind: 'room', theme: 'market' }, dependencies: [],
        artifactOutputs: ['rooms'], usePriorContent: false, status: 'executed',
      }],
      estimatedSteps: 1,
      warnings: [],
    } satisfies BuildPlan);
    session.activeBuild.stagedWrites['content/rooms/market-hall.yaml'] = {
      content: 'id: market-hall', suggestedPath: 'content/rooms/market-hall.yaml',
      label: 'room: market-hall', sourceStepId: 1,
    };
    await saveSession(projectRoot, session);

    const input = new PassThrough();
    const output = new PassThrough();
    const errorOutput = new PassThrough();
    const outChunks: string[] = [];
    const errChunks: string[] = [];
    output.on('data', (c: Buffer | string) => outChunks.push(String(c)));
    errorOutput.on('data', (c: Buffer | string) => errChunks.push(String(c)));
    void runChatShell({
      client: mockClient('ok'),
      projectRoot,
      saveTranscripts: false,
      input,
      output,
      errorOutput,
    });

    await vi.waitFor(() => {
      const logged = outChunks.join('');
      expect(logged).toContain('haunted market');
      expect(logged).toContain('content/rooms/market-hall.yaml');
    });
    const logged = outChunks.join('');
    expect(logged).not.toMatch(/exiting now will lose/i);
    expect(errChunks.join('')).not.toMatch(/exiting now will lose/i);

    input.end();
  });
});

// Wave 17 Stage D regressions: F-bc075868, F-0e5aa13d, F-01d3898b, F-3708c833, F-a9c63dd0, F-b2686652
describe('chat-shell Wave 17 Stage D regressions', () => {
  afterEach(() => {
    setDisplayMode('compact');
  });

  it('F-bc075868: formatExitStagedWarning includes singular engine.pendingWrite and /session switch persists in-flight and warns on discard', async () => {
    const engine = makeEngine();
    engine.pendingWrite = {
      content: 'id: patch_1\n',
      suggestedPath: 'tuning-paranoia.yaml',
      label: 'Paranoia bundle',
    };
    const warn = formatExitStagedWarning(engine);
    expect(warn).not.toBeNull();
    expect(warn).toContain('tuning-paranoia.yaml');
    expect(warn).toContain('Paranoia bundle');

    const root = await mkdtemp(join(tmpdir(), 'chat-switch-w17-'));
    try {
      const { createSession, saveSession } = await import('./session.js');
      await saveSession(root, createSession('alpha'));
      await saveSession(root, createSession('beta'));

      // 1) Switching with pendingWrite warns that the single-file draft was discarded
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const eng1 = makeEngine(root);
      eng1.pendingWrite = {
        content: 'id: draft_1\n',
        suggestedPath: 'rooms/draft.yaml',
        label: 'room draft',
      };
      await handleSlashCommand('/session switch alpha', eng1, createTranscript('beta'), root, false);
      const out1 = logSpy.mock.calls.flat().join('\n');
      expect(out1).toContain('Switched to session "alpha"');
      expect(out1).toContain('discarded unconfirmed pending write');
      expect(out1).toContain('rooms/draft.yaml');
      expect(eng1.pendingWrite).toBeNull();

      // 2) Switching with activeBuild stagedWrites calls persistInFlight(); if persist fails, does NOT falsely claim saved
      logSpy.mockClear();
      const eng2 = makeEngine(root);
      eng2.activeBuild = createBuildState({
        goal: 'oversized build',
        steps: [{
          id: 1, description: 'room', command: 'create-room', intent: 'scaffold',
          params: { kind: 'room', theme: 'big' }, dependencies: [],
          artifactOutputs: ['rooms'], usePriorContent: false, status: 'executed',
        }],
        estimatedSteps: 1,
        warnings: [],
      } satisfies BuildPlan);
      eng2.activeBuild.stagedWrites['rooms/big.yaml'] = {
        content: 'id: big\n',
        suggestedPath: 'rooms/big.yaml',
        label: 'big',
        sourceStepId: 1,
      };
      const persistSpy = vi.spyOn(eng2, 'persistInFlight').mockResolvedValue(false);
      await handleSlashCommand('/session switch beta', eng2, createTranscript('alpha'), root, false);
      expect(persistSpy).toHaveBeenCalledTimes(1);
      const out2 = logSpy.mock.calls.flat().join('\n');
      expect(out2).toContain('could NOT be persisted');
      expect(out2).not.toContain('saved to its session slot before switching');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('F-0e5aa13d: /emit-pack refusal references draft below with Draft JSON heading and bounds oversized JSON', async () => {
    const root = await mkdtemp(join(tmpdir(), 'chat-emit-pack-w17-'));
    try {
      // Missing required entity name triggers loadContent failure; long text exceeds the REPL preview cap
      await writeFile(
        join(root, 'content.json'),
        JSON.stringify({
          schemaVersion: '1',
          entities: [{ id: 'broken_npc', type: 'npc', notes: 'x'.repeat(3000) }],
        }),
        'utf-8',
      );
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      await handleSlashCommand('/emit-pack', makeEngine(root), createTranscript(null), root, false);
      const out = logSpy.mock.calls.flat().join('\n');
      expect(out).toContain('Inspect the draft below');
      expect(out).not.toContain('Inspect the draft above');
      expect(out).toContain(formatHeading('Draft JSON'));
      expect(out).toContain('truncated in REPL');
      expect(out).toContain('ai emit-pack');
      // Bounded output — should not dump all 3000 raw 'x' chars
      expect(out.length).toBeLessThan(3200);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('F-01d3898b & F-3708c833: streamed verbose assistant turns include [ISO] timestamp and all REPL output stays on custom output stream', async () => {
    setDisplayMode('verbose');
    const root = await mkdtemp(join(tmpdir(), 'chat-stream-w17-'));
    try {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const input = new PassThrough();
      const output = new PassThrough();
      const chunks: string[] = [];
      output.on('data', (c: Buffer | string) => chunks.push(String(c)));

      const streamingClient: OllamaTextClient = {
        async generate(_input, opts) {
          opts?.onToken?.('Hello ');
          opts?.onToken?.('world!');
          return { ok: true, text: 'Hello world!' };
        },
        async version() {
          return { ok: true, version: '0.9.9' };
        },
      };

      void runChatShell({
        client: streamingClient,
        projectRoot: root,
        saveTranscripts: false,
        input,
        output,
      });

      await vi.waitFor(() => expect(chunks.join('')).toContain('Ollama 0.9.9'));
      input.write('/memory\n');
      await vi.waitFor(() => expect(chunks.join('')).toContain('Messages:'));

      // Trigger a presentation-layer streaming reply via a room scaffold request
      input.write('create a room about a haunted tavern\n');
      await vi.waitFor(() => expect(chunks.join('')).toContain('Hello world!'));

      const combined = chunks.join('');
      expect(combined).toContain('ai-rpg-engine chat');
      expect(combined).toContain('Ollama 0.9.9');
      expect(combined).toMatch(/You \[[0-9T:.Z-]+\]: create a room about a haunted tavern/);
      expect(combined).toMatch(/Assistant \[[0-9T:.Z-]+\]: Hello world!/);
      // Zero fragmentation onto console.log / console.error when custom output stream is supplied
      expect(logSpy).not.toHaveBeenCalled();
      expect(errSpy).not.toHaveBeenCalled();

      input.end();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('F-a9c63dd0: /history --tail rejects NaN, negative, zero, or missing values with usage message', async () => {
    const root = await mkdtemp(join(tmpdir(), 'chat-hist-w17-'));
    try {
      const { createSession, saveSession, recordEvent } = await import('./session.js');
      const s = createSession('hist-test');
      recordEvent(s, 'session_start', 'started');
      await saveSession(root, s);

      for (const cmd of ['/history --tail abc', '/history --tail -5', '/history --tail 0', '/history --tail']) {
        const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
        await handleSlashCommand(cmd, makeEngine(root), createTranscript('hist-test'), root, false);
        const out = logSpy.mock.calls.flat().join('\n');
        expect(out, `expected usage for "${cmd}"`).toContain('Usage: /history');
        expect(out).not.toContain('Filters: tail=');
        logSpy.mockRestore();
      }

      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      await handleSlashCommand('/history --tail 1', makeEngine(root), createTranscript('hist-test'), root, false);
      const validOut = logSpy.mock.calls.flat().join('\n');
      expect(validOut).toContain('tail=1');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('F-b2686652: every entry in COMMAND_ALIASES resolves to a real command handled by handleSlashCommand', async () => {
    for (const alias of Object.keys(COMMAND_ALIASES)) {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      await handleSlashCommand(`/${alias}`, makeEngine(), createTranscript(null), '/fake/project-root', false);
      const out = logSpy.mock.calls.flat().join('\n');
      expect(out, `alias "/${alias}" must not hit Unknown command`).not.toContain('Unknown command:');
      logSpy.mockRestore();
    }
  });

  it('F-f0574910: /analyze-balance persists engine.lastAnalysis so /tune-bundles, /findings, and /studio see it', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const engine = makeEngine();
    const transcript = createTranscript(null);
    const replay = JSON.stringify(
      Array.from({ length: 20 }, (_, i) => ({
        tick: i,
        metrics: { alertPressure: 0.1 },
      })),
    );

    expect(engine.lastAnalysis).toBeNull();
    await handleSlashCommand(`/analyze-balance ${replay}`, engine, transcript, '/fake/project-root', false);
    expect(engine.lastAnalysis).not.toBeNull();
    expect(engine.lastAnalysis!.findings.some((f) => f.code === 'DIFFICULTY_FLAT')).toBe(true);

    // /tune-bundles should now use engine.lastAnalysis instead of saying "No analysis available"
    logSpy.mockClear();
    await handleSlashCommand('/tune-bundles', engine, transcript, '/fake/project-root', false);
    const bundlesOut = logSpy.mock.calls.flat().join('\n');
    expect(bundlesOut).not.toContain('No analysis available');

    // /findings should now surface the balance finding
    logSpy.mockClear();
    await handleSlashCommand('/findings', engine, transcript, '/fake/project-root', false);
    const findingsOut = logSpy.mock.calls.flat().join('\n');
    expect(findingsOut).toContain('DIFFICULTY_FLAT');
  });

  it('F-f0574910: /analyze-balance and /experiment-run support --content, --ticks, --seed, --allow-synthetic with strict validation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'chat-w20-flags-'));
    try {
      const { mkdir } = await import('node:fs/promises');
      await mkdir(join(root, 'content'), { recursive: true });
      await writeFile(join(root, 'content', 'pack.json'), JSON.stringify({
        meta: { id: 'flag-pack', name: 'Flag Pack' },
        zones: [{ id: 'square', name: 'Square', tags: [], neighbors: [], light: 0.8 }],
        entities: [{ id: 'player', type: 'player', name: 'Hero', tags: ['player'], baseStats: { vigor: 5 }, baseResources: { hp: 20, maxHp: 20 } }],
        placements: [{ entityId: 'player', zoneId: 'square' }],
      }), 'utf-8');

      // Invalid flags rejected strictly
      for (const bad of ['/analyze-balance --ticks abc', '/analyze-balance --ticks 0', '/analyze-balance --seed -1', '/experiment-run 3 --ticks nope']) {
        const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
        await handleSlashCommand(bad, makeEngine(root), createTranscript(null), root, false);
        const out = logSpy.mock.calls.flat().join('\n');
        expect(out, `expected usage for "${bad}"`).toContain('Usage:');
        logSpy.mockRestore();
      }

      // Valid live /analyze-balance targeting project pack without pasting replay JSON
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const engine = makeEngine(root);
      await handleSlashCommand('/analyze-balance --content content/pack.json --ticks 6 --seed 4', engine, createTranscript(null), root, false);
      expect(engine.lastAnalysis).not.toBeNull();
      expect(engine.lastAnalysis!.metrics.totalTicks).toBe(6);
      logSpy.mockRestore();

      // Valid /experiment-run with --content, --ticks, --seed
      const expSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      await handleSlashCommand('/experiment-run 2 flagged --content content/pack.json --ticks 5 --seed 7', engine, createTranscript(null), root, false);
      expect(engine.lastExperiment).not.toBeNull();
      expect(engine.lastExperiment!.spec.tickLimit).toBe(5);
      expect(engine.lastExperiment!.spec.seedStart).toBe(7);
      expect(engine.lastExperiment!.completedRuns).toBe(2);
      expect(engine.lastExperiment!.provenance?.packId).toBe('flag-pack');
      expSpy.mockRestore();

      // F-b1a7ef0b: missing explicit --content fails closed even when content/pack.json exists and --allow-synthetic is set
      const missingEngine = makeEngine(root);
      const missingSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      await handleSlashCommand('/analyze-balance --content missing-typo.json', missingEngine, createTranscript(null), root, false);
      const missingOut = missingSpy.mock.calls.flat().join('\n');
      expect(missingOut).toContain('Balance simulation failed:');
      expect(missingOut).toContain('not found');
      expect(missingEngine.lastAnalysis).toBeNull();
      missingSpy.mockRestore();

      const missingSynthEngine = makeEngine(root);
      const missingSynthSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      await handleSlashCommand('/analyze-balance --content missing-typo.json --allow-synthetic', missingSynthEngine, createTranscript(null), root, false);
      const missingSynthOut = missingSynthSpy.mock.calls.flat().join('\n');
      expect(missingSynthOut).toContain('Balance simulation failed:');
      expect(missingSynthEngine.lastAnalysis).toBeNull();
      missingSynthSpy.mockRestore();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
