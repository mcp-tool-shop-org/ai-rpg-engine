// Targeted regression tests for Wave 9 CLI humanization & proactive health findings:
// F-c87e520c, F-a96a4a12, F-bae2c11d, F-8ea9387f, F-1c1e48bb,
// F-a292b07f, F-ad97e4e8, F-129826b9, F-c15a59b8, F-1526b5c2.

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { withGlyphs } from '@ai-rpg-engine/terminal-ui';

// Pin Unicode-capable TERM so tests distinguish explicit --ascii/--plain from default Unicode.
let origTerm: string | undefined;
let origAscii: string | undefined;
beforeAll(() => {
  origTerm = process.env.TERM;
  origAscii = process.env.ASCII_ONLY;
  if (process.env.TERM === 'dumb') process.env.TERM = 'xterm-256color';
  delete process.env.ASCII_ONLY;
});
afterAll(() => {
  if (origTerm === undefined) delete process.env.TERM;
  else process.env.TERM = origTerm;
  if (origAscii === undefined) delete process.env.ASCII_ONLY;
  else process.env.ASCII_ONLY = origAscii;
});
import {
  formatCheckpointList,
  formatSeedLine,
  parseReplayArgs,
  parseRunArgs,
  readSaveSummary,
  SAVE_META_MAX_BYTES,
} from './bin.js';
import { MANIFEST_MAX_BYTES, CLI_JSON_FILE_MAX_BYTES, SAVE_FILE_MAX_BYTES } from './bounded-read.js';
import { runSidecar } from './sidecar-command.js';
import { runValidate } from './validate.js';
import { loadAuditContentFile, runAuditContent } from './audit-content.js';
import { runProfile } from './profile.js';
import { runCreateStarter } from './create-starter.js';
import { runScaffold } from './scaffold.js';
import { renderSaveReport, runInspectSave } from './inspect.js';
import { restoreSessionFromSave } from './restore-session.js';
import { buildDirectorActions, buildJournalActions, buildWaitActions } from './menu.js';
import { renderDirectorLedger } from './director.js';
import { buildCharacter } from './character-builder.js';
import { allPacks } from './packs.js';
import { Engine } from '@ai-rpg-engine/core';

function capture() {
  const lines: string[] = [];
  return { fn: (m: string) => lines.push(m), lines, text: () => lines.join('\n') };
}

function assertStrictlyAscii(text: string): void {
  for (const ch of text) {
    expect(ch.codePointAt(0)!).toBeLessThanOrEqual(127);
  }
}

describe('F-c87e520c & F-a96a4a12: --ascii / --plain / withGlyphs route all subcommand glyphs', () => {
  let tmpDir: string;
  let origCwd: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rpg-w9-ascii-'));
    origCwd = process.cwd();
    process.chdir(tmpDir);
  });

  afterEach(() => {
    process.chdir(origCwd);
    fs.rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('runSidecar honors --ascii / --plain directly for error and warning marks', async () => {
    const errs = capture();
    expect(await runSidecar(['--ascii', '--bogus'], { error: errs.fn })).toBe(1);
    expect(errs.text()).toContain('x [SIDECAR_UNKNOWN_FLAG]');
    assertStrictlyAscii(errs.text());

    const warnErrs = capture();
    expect(
      await runSidecar(
        ['chapel-threshold', '--plain', '--listen', '0', '--host', '0.0.0.0', '--allow-remote', '--seed', 'bad'],
        { error: warnErrs.fn },
      ),
    ).toBe(1);
    expect(warnErrs.text()).toContain('x [SIDECAR_INVALID_SEED]');
    assertStrictlyAscii(warnErrs.text());
  });

  it('runValidate honors --ascii / --plain directly for valid, error, and advisory glyphs', () => {
    const okFile = path.join(tmpDir, 'ok.json');
    fs.writeFileSync(
      okFile,
      JSON.stringify({
        zones: [
          { id: 'a', name: 'A', neighbors: ['b'] },
          { id: 'b', name: 'B', neighbors: [] },
        ],
      }),
      'utf-8',
    );
    const out = capture();
    const err = capture();
    expect(runValidate([okFile, '--ascii'], { log: out.fn, error: err.fn })).toBe(0);
    expect(out.text()).toContain('+ Content valid:');
    expect(out.text()).toContain('! 1 advisory');
    assertStrictlyAscii(out.text());

    const badOut = capture();
    const badErr = capture();
    expect(runValidate(['--plain'], { log: badOut.fn, error: badErr.fn })).toBe(1);
    expect(badErr.text()).toContain('x [VALIDATE_FILE_MISSING]');
    assertStrictlyAscii(badErr.text());
  });

  it('runAuditContent honors --ascii / --plain directly', () => {
    const file = path.join(tmpDir, 'audit.json');
    fs.writeFileSync(
      file,
      JSON.stringify({ entities: [{ id: 'hero', tags: ['player'] }] }),
      'utf-8',
    );
    const out = capture();
    const err = capture();
    expect(runAuditContent([file, '--ascii'], { log: out.fn, error: err.fn })).toBe(0);
    expect(out.text()).toContain('+ Content-audit loaded:');
    assertStrictlyAscii(out.text());

    const failOut = capture();
    const failErr = capture();
    expect(runAuditContent(['--plain'], { log: failOut.fn, error: failErr.fn })).toBe(1);
    expect(failErr.text()).toContain('x [AUDIT_CONTENT_FILE_MISSING]');
    assertStrictlyAscii(failErr.text());
  });

  it('runProfile, runCreateStarter, and runScaffold honor --ascii / --plain for status and arrow glyphs', () => {
    const target = path.join(tmpDir, 'mystic.profile.json');
    const pOut = capture();
    const pErr = capture();
    expect(runProfile(['scaffold', 'storm-mystic', '--out', target, '--ascii'], { log: pOut.fn, error: pErr.fn })).toBe(0);
    expect(pOut.text()).toContain('+ Scaffolded profile "storm-mystic" ->');
    assertStrictlyAscii(pOut.text());

    const vOut = capture();
    const vErr = capture();
    expect(runProfile(['validate', target, '--plain'], { log: vOut.fn, error: vErr.fn })).toBe(0);
    expect(vOut.text()).toContain('+ Profile set valid:');
    assertStrictlyAscii(vOut.text());

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const stubFile = path.join(tmpDir, 'fire-bolt.json');
    expect(runScaffold(['ability', 'fire-bolt', '--out', stubFile, '--ascii'])).toBe(0);
    const scaffText = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(scaffText).toContain('+ Scaffolded ability "fire-bolt" ->');
    assertStrictlyAscii(scaffText);

    logSpy.mockClear();
    const starterDir = path.join(tmpDir, 'starter-demo');
    expect(runCreateStarter(['demo', '--out', starterDir, '--plain'])).toBe(0);
    const starterText = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(starterText).toContain('+ Created starter-demo at');
    assertStrictlyAscii(starterText);
    expect(errSpy).not.toHaveBeenCalled();
  });
});

describe('F-bae2c11d: residual em dashes route through glyphsFor().emDash in ASCII mode', () => {
  it('emits 7-bit ASCII across bin helpers, menu labels, director empty state, inspect report, and character-builder errors', async () => {
    const pack = allPacks[0];
    const engine = pack.createGame(7);
    const emptyEngine = new Engine({
      manifest: {
        id: 'empty',
        title: 'Empty',
        version: '0.1.0',
        engineVersion: '0.1.0',
        ruleset: 'empty',
        modules: [],
        contentPacks: [],
      },
      seed: 1,
    });

    await withGlyphs(true, async () => {
      assertStrictlyAscii(formatSeedLine(42));
      assertStrictlyAscii(formatCheckpointList([{ file: 'checkpoint-001.json', ordinal: 1, tick: 3, gameId: 'x' }]));
      const conflict = parseRunArgs(['--default-hero', '--random-hero']);
      expect(conflict.ok).toBe(false);
      if (!conflict.ok) assertStrictlyAscii(conflict.hint);

      expect(buildWaitActions()[0].label).toBe('Wait - let the world tick');
      expect(buildJournalActions()[0].label).toBe('Journal - quests and undertakings');
      expect(buildDirectorActions()[0].label).toBe("Director's Ledger - the strategic picture");

      assertStrictlyAscii(renderDirectorLedger(emptyEngine));
      assertStrictlyAscii(renderSaveReport(engine.world, { color: false }));

      await expect(
        buildCharacter(
          {
            packId: 'test-pack',
            archetypes: [],
            backgrounds: [],
            traits: [],
            disciplines: [],
            entanglements: [],
            statBudget: 0,
            maxTraits: 0,
            requiredFlaws: 0,
            crossTitles: [],
          },
          { id: 'r', name: 'R', version: '0.1.0', stats: [], resources: [], verbs: [], formulas: [], defaultModules: [], progressionModels: [] },
        ),
      ).rejects.toThrow(/Character creation cannot start -/);
    });
  });
});

describe('F-8ea9387f & F-1c1e48bb: bounded regular-file checks guard all CLI readFileSync entry points', () => {
  let tmpDir: string;
  let origCwd: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rpg-w9-bounds-'));
    origCwd = process.cwd();
    process.chdir(tmpDir);
  });

  afterEach(() => {
    process.chdir(origCwd);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function writeSparseOverLimit(name: string, limit: number): string {
    const file = path.join(tmpDir, name);
    const fd = fs.openSync(file, 'w');
    fs.writeSync(fd, Buffer.from('{'), 0, 1, limit);
    fs.closeSync(fd);
    return file;
  }

  it('rejects oversized and directory paths in audit-content, inspect-save, and profile validate (F-1c1e48bb)', () => {
    const dirPath = path.join(tmpDir, 'as-dir');
    fs.mkdirSync(dirPath);
    const bigAudit = writeSparseOverLimit('big-audit.json', CLI_JSON_FILE_MAX_BYTES);

    const aDir = loadAuditContentFile(dirPath);
    expect(aDir.ok).toBe(false);
    if (!aDir.ok) expect(aDir.errors[0].message).toContain('not a regular file');

    const aBig = loadAuditContentFile(bigAudit);
    expect(aBig.ok).toBe(false);
    if (!aBig.ok) expect(aBig.errors[0].message).toContain(`limit ${CLI_JSON_FILE_MAX_BYTES}`);

    const bigSave = writeSparseOverLimit('big-save.json', SAVE_FILE_MAX_BYTES);
    const iErr = capture();
    expect(runInspectSave(bigSave, { log: () => {}, error: iErr.fn })).toBe(1);
    expect(iErr.text()).toContain('[SAVE_UNREADABLE]');
    expect(iErr.text()).toContain(`limit ${SAVE_FILE_MAX_BYTES}`);

    const pDirErr = capture();
    expect(runProfile(['validate', dirPath], { log: () => {}, error: pDirErr.fn })).toBe(1);
    expect(pDirErr.text()).toContain('[PROFILE_READ_FAILED]');
    expect(pDirErr.text()).toContain('not a regular file');

    const pBigErr = capture();
    expect(runProfile(['validate', bigAudit], { log: () => {}, error: pBigErr.fn })).toBe(1);
    expect(pBigErr.text()).toContain('[PROFILE_READ_FAILED]');
    expect(pBigErr.text()).toContain(`limit ${CLI_JSON_FILE_MAX_BYTES}`);
  });

  it('rejects oversized and non-regular files in readSaveSummary, restoreSessionFromSave, validate --manifest, and sidecar --manifest (F-8ea9387f)', async () => {
    // 1. readSaveSummary & restoreSessionFromSave default save path
    const saveDir = path.join(tmpDir, '.ai-rpg-engine');
    fs.mkdirSync(saveDir, { recursive: true });
    const defaultSave = path.join(saveDir, 'save.json');
    const fd = fs.openSync(defaultSave, 'w');
    fs.writeSync(fd, Buffer.from('{'), 0, 1, SAVE_META_MAX_BYTES);
    fs.closeSync(fd);

    expect(readSaveSummary()).toBeNull();
    expect(() => restoreSessionFromSave(allPacks[0])).toThrow(/limit/);

    // 2. validate --manifest (human & --json) and sidecar --manifest
    const packFile = path.join(tmpDir, 'pack.json');
    fs.writeFileSync(packFile, JSON.stringify({ zones: [{ id: 'z', name: 'Z', neighbors: [] }] }), 'utf-8');
    const bigManifest = writeSparseOverLimit('big-manifest.json', MANIFEST_MAX_BYTES);
    const dirManifest = path.join(tmpDir, 'manifest-dir');
    fs.mkdirSync(dirManifest);

    const vErr = capture();
    expect(runValidate([packFile, '--manifest', bigManifest], { log: () => {}, error: vErr.fn })).toBe(1);
    expect(vErr.text()).toContain(`limit ${MANIFEST_MAX_BYTES}`);

    const vJson = capture();
    expect(runValidate([packFile, '--json', '--manifest', dirManifest], { log: vJson.fn, error: () => {} })).toBe(1);
    const parsed = JSON.parse(vJson.text()) as { ok: boolean; errors: Array<{ message: string }> };
    expect(parsed.ok).toBe(false);
    expect(parsed.errors[0].message).toContain('not a regular file');

    const sErr = capture();
    expect(
      await runSidecar(['chapel-threshold', '--content', packFile, '--manifest', bigManifest, '--start', 'z'], {
        error: sErr.fn,
      }),
    ).toBe(1);
    expect(sErr.text()).toContain('[SIDECAR_MANIFEST_INVALID]');
    expect(sErr.text()).toContain(`limit ${MANIFEST_MAX_BYTES}`);
  });
});

describe('F-a292b07f: error-path help routes to stderr while --help stays on stdout', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('writes help to stderr on exit-1 and stdout on --help for validate, audit-content, profile, create-starter, and scaffold', () => {
    // validate
    const vOut = capture();
    const vErr = capture();
    expect(runValidate([], { log: vOut.fn, error: vErr.fn })).toBe(1);
    expect(vOut.text()).toBe('');
    expect(vErr.text()).toContain('Usage: ai-rpg-engine validate');

    const vHelpOut = capture();
    const vHelpErr = capture();
    expect(runValidate(['--help'], { log: vHelpOut.fn, error: vHelpErr.fn })).toBe(0);
    expect(vHelpOut.text()).toContain('Usage: ai-rpg-engine validate');
    expect(vHelpErr.text()).toBe('');

    // audit-content
    const aOut = capture();
    const aErr = capture();
    expect(runAuditContent([], { log: aOut.fn, error: aErr.fn })).toBe(1);
    expect(aOut.text()).toBe('');
    expect(aErr.text()).toContain('Usage: ai-rpg-engine audit-content');

    // profile (missing subcommand, unknown subcommand, validate missing file, scaffold missing name)
    for (const argv of [[], ['bogus'], ['validate'], ['scaffold']]) {
      const pOut = capture();
      const pErr = capture();
      expect(runProfile(argv, { log: pOut.fn, error: pErr.fn })).toBe(1);
      expect(pOut.text()).toBe('');
      expect(pErr.text()).toContain('Usage: ai-rpg-engine profile');
    }

    // create-starter & scaffold
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(runCreateStarter([])).toBe(1);
    expect(logSpy).not.toHaveBeenCalled();
    expect(errSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain('Usage: ai-rpg-engine create-starter');

    logSpy.mockClear();
    errSpy.mockClear();
    expect(runCreateStarter(['--help'])).toBe(0);
    expect(errSpy).not.toHaveBeenCalled();
    expect(logSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain('Usage: ai-rpg-engine create-starter');

    logSpy.mockClear();
    errSpy.mockClear();
    expect(runScaffold([])).toBe(1);
    expect(logSpy).not.toHaveBeenCalled();
    expect(errSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain('Usage: ai-rpg-engine scaffold');

    logSpy.mockClear();
    errSpy.mockClear();
    expect(runScaffold(['--help'])).toBe(0);
    expect(errSpy).not.toHaveBeenCalled();
    expect(logSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain('Usage: ai-rpg-engine scaffold');
  });
});

describe('F-ad97e4e8 & F-129826b9: duplicate value flags are rejected explicitly across CLI parsers', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects duplicate value flags in sidecar, validate, profile scaffold, create-starter, scaffold, parseRunArgs, and parseReplayArgs', async () => {
    // sidecar
    const sErr = capture();
    expect(await runSidecar(['chapel-threshold', '--seed', '1', '--seed', '2'], { error: sErr.fn })).toBe(1);
    expect(sErr.text()).toContain('[SIDECAR_DUPLICATE_FLAG]');
    expect(sErr.text()).toContain('--seed');

    const sHostErr = capture();
    expect(
      await runSidecar(['chapel-threshold', '--listen', '0', '--host=127.0.0.1', '--host=0.0.0.0'], {
        error: sHostErr.fn,
      }),
    ).toBe(1);
    expect(sHostErr.text()).toContain('[SIDECAR_DUPLICATE_FLAG]');
    expect(sHostErr.text()).toContain('--host');

    // validate: duplicate --manifest & value-slot protection for --help/--json/--no-gate
    const vErr = capture();
    expect(runValidate(['pack.json', '--manifest', 'a.json', '--manifest', 'b.json'], { log: () => {}, error: vErr.fn })).toBe(1);
    expect(vErr.text()).toContain('[VALIDATE_DUPLICATE_FLAG]');
    expect(vErr.text()).toContain('--manifest');

    const vHelpSmuggle = capture();
    expect(runValidate(['pack.json', '--manifest', '--help'], { log: vHelpSmuggle.fn, error: () => {} })).toBe(1);
    expect(vHelpSmuggle.text()).toBe('');

    // profile scaffold
    const pErr = capture();
    expect(runProfile(['scaffold', 'mystic', '--out', 'a.json', '--out', 'b.json'], { log: () => {}, error: pErr.fn })).toBe(1);
    expect(pErr.text()).toContain('[PROFILE_DUPLICATE_FLAG]');
    expect(pErr.text()).toContain('--out');

    // create-starter & scaffold
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(runCreateStarter(['western', '--out', 'a', '--out', 'b'])).toBe(1);
    expect(errSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain('[CREATE_STARTER_DUPLICATE_FLAG]');

    errSpy.mockClear();
    expect(runScaffold(['zone', 'harbor', '--out', 'a.json', '--out', 'b.json'])).toBe(1);
    expect(errSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain('[SCAFFOLD_DUPLICATE_FLAG]');

    // parseRunArgs & parseReplayArgs
    const runDupSeed = parseRunArgs(['--seed', '1', '--seed', '2']);
    expect(runDupSeed.ok).toBe(false);
    if (!runDupSeed.ok) expect(runDupSeed.message).toContain('--seed');

    const runDupPack = parseRunArgs(['--pack', 'chapel-threshold', '--pack=chapel-threshold']);
    expect(runDupPack.ok).toBe(false);
    if (!runDupPack.ok) expect(runDupPack.message).toContain('--pack');

    const replayDupCp = parseReplayArgs(['--checkpoint', '1', '--checkpoint', '2']);
    expect(replayDupCp.ok).toBe(false);
    if (!replayDupCp.ok) expect(replayDupCp.message).toContain('--checkpoint');

    const replayDupPack = parseReplayArgs(['--pack', 'a', '--pack=b']);
    expect(replayDupPack.ok).toBe(false);
    if (!replayDupPack.ok) expect(replayDupPack.message).toContain('--pack');
  });
});

describe('F-c15a59b8: sanitizeDiagnosticText wraps human error/log sinks without touching --json', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('escapes ANSI/control sequences in audit-content, profile, inspect, create-starter, and scaffold', () => {
    const malicious = '--\x1b[31mevil\x07';

    const aErr = capture();
    expect(runAuditContent([malicious], { log: () => {}, error: aErr.fn })).toBe(1);
    expect(aErr.text()).toContain('\\x1b[31mevil\\x07');
    expect(aErr.text()).not.toContain('\x1b');

    const pErr = capture();
    expect(runProfile(['validate', malicious], { log: () => {}, error: pErr.fn })).toBe(1);
    expect(pErr.text()).toContain('\\x1b[31mevil\\x07');
    expect(pErr.text()).not.toContain('\x1b');

    const iErr = capture();
    expect(runInspectSave(`missing-\x1b[31mpath.json`, { log: () => {}, error: iErr.fn })).toBe(1);
    expect(iErr.text()).toContain('\\x1b[31m');
    expect(iErr.text()).not.toContain('\x1b');

    // --json stays raw valid JSON
    const aJson = capture();
    expect(runAuditContent([malicious, '--json'], { log: aJson.fn, error: () => {} })).toBe(1);
    const aParsed = JSON.parse(aJson.text()) as { ok: boolean; errors: Array<{ message: string }> };
    expect(aParsed.ok).toBe(false);
    expect(aParsed.errors[0].message).toContain(malicious);

    vi.spyOn(console, 'log').mockImplementation(() => {});
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(runCreateStarter(['western', malicious])).toBe(1);
    const csErr = errSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(csErr).toContain('\\x1b[31mevil\\x07');
    expect(csErr).not.toContain('\x1b');

    errSpy.mockClear();
    expect(runScaffold(['zone', 'harbor', malicious])).toBe(1);
    const scErr = errSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(scErr).toContain('\\x1b[31mevil\\x07');
    expect(scErr).not.toContain('\x1b');
  });
});

describe('F-1526b5c2: subcommand help screens document --shock, --ascii/--plain, and --help/-h', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('documents active flags in sidecar, validate, audit-content, profile, create-starter, and scaffold help', async () => {
    const sHelp = capture();
    expect(await runSidecar(['--help'], { error: sHelp.fn })).toBe(0);
    expect(sHelp.text()).toContain('--shock');
    expect(sHelp.text()).toContain('--ascii, --plain');
    expect(sHelp.text()).toContain('--help, -h');

    const vHelp = capture();
    expect(runValidate(['--help'], { log: vHelp.fn, error: () => {} })).toBe(0);
    expect(vHelp.text()).toContain('--ascii, --plain');
    expect(vHelp.text()).toContain('--help, -h');

    const aHelp = capture();
    expect(runAuditContent(['--help'], { log: aHelp.fn, error: () => {} })).toBe(0);
    expect(aHelp.text()).toContain('--ascii, --plain');
    expect(aHelp.text()).toContain('--help, -h');

    const pHelp = capture();
    expect(runProfile(['--help'], { log: pHelp.fn, error: () => {} })).toBe(0);
    expect(pHelp.text()).toContain('--ascii, --plain');
    expect(pHelp.text()).toContain('--help, -h');

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(runCreateStarter(['--help'])).toBe(0);
    const csHelp = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(csHelp).toContain('--ascii, --plain');
    expect(csHelp).toContain('--help, -h');

    logSpy.mockClear();
    expect(runScaffold(['--help'])).toBe(0);
    const scHelp = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(scHelp).toContain('--ascii, --plain');
    expect(scHelp).toContain('--help, -h');
  });
});
