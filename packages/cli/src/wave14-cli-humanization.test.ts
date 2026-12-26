// Targeted regression tests for Wave 14 Stage C CLI humanization & hardening:
// F-d6d19970, F-3a370d92, F-e2d863f2, F-eb8d9c65,
// F-829cff94, F-dae75cbf, F-a98b7881, F-f2f35644.

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createGame as createFantasyGame } from '@ai-rpg-engine/starter-fantasy';
import { SCREEN_WIDTH } from '@ai-rpg-engine/terminal-ui';
import {
  sanitizeSlotName,
  saveGameGuarded,
  listResumeSlots,
  handlePlayerInput,
  parseReplayArgs,
  replayGame,
  hasStandaloneFlag,
  formatFrameBanner,
  writeCheckpoint,
  CHECKPOINT_KEEP,
} from './bin.js';
import { formatRecentRuns, type RunRecord } from './history.js';
import { resolveExternalEntry, PackLoadError } from './external-pack.js';
import { MANIFEST_MAX_BYTES } from './bounded-read.js';
import { runValidate } from './validate.js';
import { renderJournal, renderInspectorReport } from './menu.js';
import { allPacks } from './packs.js';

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

function capture() {
  const lines: string[] = [];
  return { fn: (m: string) => lines.push(m), lines, text: () => lines.join('\n') };
}

function withStdoutTtyWidth<T>(columns: number, fn: () => T): T {
  const origIsTTY = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  const origColumns = Object.getOwnPropertyDescriptor(process.stdout, 'columns');
  Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
  Object.defineProperty(process.stdout, 'columns', { value: columns, configurable: true });
  try {
    return fn();
  } finally {
    if (origIsTTY) Object.defineProperty(process.stdout, 'isTTY', origIsTTY);
    else delete (process.stdout as { isTTY?: boolean }).isTTY;
    if (origColumns) Object.defineProperty(process.stdout, 'columns', origColumns);
    else delete (process.stdout as { columns?: number }).columns;
  }
}

describe('F-d6d19970: reserve checkpoint-<digits> slot names from manual saves', () => {
  let tmpDir: string;
  let origCwd: string;

  beforeEach(() => {
    origCwd = process.cwd();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rpg-w14-slot-'));
    process.chdir(tmpDir);
  });

  afterEach(() => {
    process.chdir(origCwd);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('sanitizeSlotName rejects checkpoint-<digits> case-insensitively while allowing normal slot names', () => {
    expect(sanitizeSlotName('checkpoint-001')).toBeNull();
    expect(sanitizeSlotName('checkpoint-1')).toBeNull();
    expect(sanitizeSlotName('CHECKPOINT-042')).toBeNull();
    expect(sanitizeSlotName('checkpoint-001.json')).toBeNull();
    expect(sanitizeSlotName('chapel-night')).toBe('chapel-night');
    expect(sanitizeSlotName('checkpoint-alpha')).toBe('checkpoint-alpha');
  });

  it('saveGameGuarded refuses checkpoint-<digits> with an actionable reserved-name hint and writes nothing', () => {
    const engine = createFantasyGame(1);
    const log = capture();

    expect(saveGameGuarded(engine, log.fn, 'checkpoint-001')).toBe(false);
    expect(log.text()).toContain('[SAVE_SLOT_INVALID]');
    expect(log.text()).toContain('"checkpoint-*" names are reserved for automatic checkpoints');
    expect(fs.existsSync(path.join(tmpDir, '.ai-rpg-engine', 'checkpoint-001.json'))).toBe(false);

    // Non-reserved manual slot succeeds and stays visible in listResumeSlots even after CHECKPOINT_KEEP+2 default saves.
    expect(saveGameGuarded(engine, vi.fn(), 'chapel-night')).toBe(true);
    for (let i = 0; i < CHECKPOINT_KEEP + 2; i++) {
      expect(saveGameGuarded(engine, vi.fn())).toBe(true);
    }
    const resumeFiles = listResumeSlots('chapel-threshold', path.join(tmpDir, '.ai-rpg-engine')).map((s) => s.file);
    expect(resumeFiles).toContain('chapel-night.json');
  });
});

describe('F-3a370d92: value-slot-aware --help/-h/--version/-v scanning and packs --help dispatch', () => {
  it('hasStandaloneFlag skips value-flag slots while detecting standalone flags', () => {
    expect(hasStandaloneFlag(['run', '--pack', '--help'], ['--help', '-h'])).toBe(false);
    expect(hasStandaloneFlag(['run', '--pack', '-v'], ['--version', '-v'])).toBe(false);
    expect(hasStandaloneFlag(['validate', 'pack.json', '--manifest', '-h'], ['--help', '-h'])).toBe(false);
    expect(hasStandaloneFlag(['run', '--pack', 'chapel-threshold', '--help'], ['--help', '-h'])).toBe(true);
    expect(hasStandaloneFlag(['packs', '--help'], ['--help', '-h'])).toBe(true);
    expect(hasStandaloneFlag(['-v'], ['--version', '-v'])).toBe(true);
  });

  it('built CLI binary refuses run --pack --help and run --pack -v, and prints packs usage for packs --help', () => {
    const binJs = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dist/bin.js');
    expect(fs.existsSync(binJs)).toBe(true);

    const runBinExpectFail = (argv: string[]) => {
      try {
        execFileSync(process.execPath, [binJs, ...argv], { encoding: 'utf-8', stdio: 'pipe' });
        expect.unreachable(`expected non-zero exit for ${argv.join(' ')}`);
      } catch (err) {
        return err as { status?: number; stdout?: string; stderr?: string };
      }
    };

    const packHelp = runBinExpectFail(['run', '--pack', '--help']);
    expect(packHelp.status).toBe(1);
    expect(packHelp.stderr ?? '').toContain('[INVALID_PACK]');

    const packVer = runBinExpectFail(['run', '--pack', '-v']);
    expect(packVer.status).toBe(1);
    expect(packVer.stderr ?? '').toContain('[INVALID_PACK]');
    expect(packVer.stdout ?? '').not.toContain('ai-rpg-engine v');

    for (const flag of ['--help', '-h']) {
      const packsHelp = execFileSync(process.execPath, [binJs, 'packs', flag], {
        encoding: 'utf-8',
        stdio: 'pipe',
      });
      expect(packsHelp).toContain('Usage: ai-rpg-engine packs [--json]');
      expect(packsHelp).not.toContain('Usage: ai-rpg-engine [command]');
    }
  });
});

describe('F-e2d863f2 & F-eb8d9c65: ANSI/control sanitization in bin.ts diagnostics and formatRecentRuns', () => {
  let tmpDir: string;
  let origCwd: string;

  beforeEach(() => {
    origCwd = process.cwd();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rpg-w14-san-'));
    process.chdir(tmpDir);
  });

  afterEach(() => {
    process.chdir(origCwd);
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('sanitizes untrusted slot names, commands, and checkpoint/save error paths in bin.ts', async () => {
    const engine = createFantasyGame(1);
    const pack = allPacks.find((p) => p.meta.id === 'chapel-threshold')!;
    const evil = 'bad\u001b[31mRED\u0007';

    const saveLog = capture();
    expect(saveGameGuarded(engine, saveLog.fn, evil)).toBe(false);
    expect(saveLog.text()).not.toContain('\u001b');
    expect(saveLog.text()).not.toContain('\u0007');
    expect(saveLog.text()).toContain('bad\\x1b[31mRED\\x07');

    const inputLog = capture();
    handlePlayerInput(engine, `save ${evil} extra`, { log: inputLog.fn, pack });
    handlePlayerInput(engine, `load ${evil} extra`, { log: inputLog.fn, pack });
    handlePlayerInput(engine, `load ${evil}`, { log: inputLog.fn, pack });
    handlePlayerInput(engine, `zz${evil}`, { log: inputLog.fn, pack });
    expect(inputLog.text()).not.toContain('\u001b');
    expect(inputLog.text()).not.toContain('\u0007');
    expect(inputLog.text()).toContain('\\x1b[31mRED\\x07');

    // writeCheckpoint failure sanitizes saveDir and error message
    const blocker = path.join(tmpDir, 'blocker');
    fs.writeFileSync(blocker, 'file', 'utf-8');
    const cpLog = capture();
    expect(writeCheckpoint('{}', path.join(blocker, `dir-${evil}`), cpLog.fn)).toBe(false);
    expect(cpLog.text()).toContain('[CHECKPOINT_WRITE_FAILED]');
    expect(cpLog.text()).not.toContain('\u001b');
    expect(cpLog.text()).not.toContain('\u0007');

    // replayGame sanitizes unmatched --checkpoint and unknown saved gameId
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await replayGame(['--checkpoint', evil])).toBe(1);
    const foreignSave = path.join(tmpDir, 'foreign.json');
    fs.writeFileSync(
      foreignSave,
      JSON.stringify({ world: { state: { meta: { gameId: evil } } } }),
      'utf-8',
    );
    expect(await replayGame([foreignSave])).toBe(1);
    const errText = errSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(errText).not.toContain('\u001b');
    expect(errText).not.toContain('\u0007');
    expect(errText).toContain('bad\\x1b[31mRED\\x07');
  });

  it('formatRecentRuns escapes ANSI and control characters in packId, packNames, and ts', () => {
    const rec: RunRecord = {
      ts: '\u001b[31m2026-12-26\u0007',
      packId: 'evil\u001b[31mPack\u0007',
      outcome: 'defeat',
      rounds: 4,
      kills: 1,
      xp: 5,
    };
    const out = formatRecentRuns([rec]);
    expect(out).not.toContain('\u001b');
    expect(out).not.toContain('\u0007');
    expect(out).toContain('evil\\x1b[31mPack\\x07');
    expect(out).toContain('\\x1b[31m2026');
  });
});

describe('F-829cff94: resolveExternalEntry distinguishes oversized/non-regular package.json from invalid JSON', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rpg-w14-extpkg-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('reports size-limit and non-regular-file reasons instead of (unreadable JSON), while keeping (unreadable JSON) for SyntaxError', () => {
    const bigDir = path.join(tmpDir, 'big-pkg');
    fs.mkdirSync(bigDir, { recursive: true });
    const fd = fs.openSync(path.join(bigDir, 'package.json'), 'w');
    fs.writeSync(fd, Buffer.from('{'), 0, 1, MANIFEST_MAX_BYTES);
    fs.closeSync(fd);
    try {
      resolveExternalEntry(bigDir);
      expect.unreachable('expected PACK_ENTRY_NOT_FOUND');
    } catch (err) {
      expect(err).toBeInstanceOf(PackLoadError);
      const e = err as PackLoadError;
      expect(e.code).toBe('PACK_ENTRY_NOT_FOUND');
      expect(e.message).toContain(`limit ${MANIFEST_MAX_BYTES}`);
      expect(e.message).not.toContain('(unreadable JSON)');
    }

    const dirPkg = path.join(tmpDir, 'dir-pkg');
    fs.mkdirSync(path.join(dirPkg, 'package.json'), { recursive: true });
    try {
      resolveExternalEntry(dirPkg);
      expect.unreachable('expected PACK_ENTRY_NOT_FOUND');
    } catch (err) {
      expect(err).toBeInstanceOf(PackLoadError);
      const e = err as PackLoadError;
      expect(e.code).toBe('PACK_ENTRY_NOT_FOUND');
      expect(e.message).toContain('path is not a regular file');
      expect(e.message).not.toContain('(unreadable JSON)');
    }

    const badJsonDir = path.join(tmpDir, 'bad-json');
    fs.mkdirSync(badJsonDir, { recursive: true });
    fs.writeFileSync(path.join(badJsonDir, 'package.json'), '{not-json', 'utf-8');
    try {
      resolveExternalEntry(badJsonDir);
      expect.unreachable('expected PACK_ENTRY_NOT_FOUND');
    } catch (err) {
      expect(err).toBeInstanceOf(PackLoadError);
      const e = err as PackLoadError;
      expect(e.code).toBe('PACK_ENTRY_NOT_FOUND');
      expect(e.message).toContain('(unreadable JSON)');
    }

    // Direct-file .json passthrough remains intact (c0-intake-table.test.ts:689).
    const directJson = path.join(tmpDir, 'content-pack.json');
    fs.writeFileSync(directJson, '{}', 'utf-8');
    expect(resolveExternalEntry(directJson)).toBe(fs.realpathSync(directJson));
  });
});

describe('F-dae75cbf & F-a98b7881: whitespace-only flag guards and REPLAY_FLAG_HINT', () => {
  it('runValidate rejects whitespace-only --manifest values immediately with [VALIDATE_MANIFEST_MISSING]', () => {
    for (const argv of [
      ['pack.json', '--manifest', '   '],
      ['pack.json', '--manifest=   '],
    ]) {
      const out = capture();
      const err = capture();
      expect(runValidate(argv, { log: out.fn, error: err.fn })).toBe(1);
      expect(err.text()).toContain('[VALIDATE_MANIFEST_MISSING]');
      expect(err.text()).not.toContain('ENOENT');

      const jOut = capture();
      const jErr = capture();
      expect(runValidate([...argv, '--json'], { log: jOut.fn, error: jErr.fn })).toBe(1);
      const parsed = JSON.parse(jOut.text()) as { ok: boolean; errors: Array<{ message: string }> };
      expect(parsed.ok).toBe(false);
      expect(parsed.errors[0].message).toContain('[VALIDATE_MANIFEST_MISSING]');
    }
  });

  it('parseReplayArgs rejects whitespace-only --checkpoint and --pack values and mentions --plain in REPLAY_FLAG_HINT', () => {
    for (const argv of [
      ['--checkpoint', '   '],
      ['--checkpoint=   '],
    ]) {
      const parsed = parseReplayArgs(argv);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) {
        expect(parsed.code).toBe('INVALID_FLAG');
        expect(parsed.message).toContain('(missing)');
      }
    }

    for (const argv of [
      ['--pack', '   '],
      ['--pack=   '],
    ]) {
      const parsed = parseReplayArgs(argv);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) {
        expect(parsed.code).toBe('INVALID_PACK');
        expect(parsed.message).toContain('(missing)');
      }
    }

    const unknown = parseReplayArgs(['--bogus']);
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) {
      expect(unknown.hint).toContain('--plain');
    }
  });
});

describe('F-f2f35644: framed CLI views thread resolveRenderWidth() into clipping and wrapping', () => {
  it('formatFrameBanner, renderJournal, and renderInspectorReport stay within narrow TTY width and preserve 60 in non-TTY', () => {
    const engine = createFantasyGame(1);
    engine.world.quests['long-quest'] = {
      id: 'long-quest',
      questId: 'a-very-long-quest-title-that-must-wrap-inside-narrow-tty-columns',
      status: 'active',
      currentStage: 'stage-1',
      stageStatuses: {},
    };

    const banner60 = formatFrameBanner('A'.repeat(80), 'B'.repeat(80));
    const banner60Rule = banner60.split('\n').find((l) => l.length > 0 && !l.startsWith('  '))!;
    expect(banner60Rule.length).toBe(SCREEN_WIDTH);

    const width = 38;
    withStdoutTtyWidth(width, () => {
      const narrowBanner = formatFrameBanner('A'.repeat(80), 'B'.repeat(80));
      for (const line of narrowBanner.split('\n')) {
        expect(line.length).toBeLessThanOrEqual(width);
      }

      const journal = renderJournal(engine.world);
      const journalLines = journal.split('\n');
      expect(journalLines[0].length).toBe(width);
      expect(journalLines[1].length).toBeLessThanOrEqual(width);
      expect(journalLines[2].length).toBe(width);
      for (const line of journalLines) {
        expect(line.length).toBeLessThanOrEqual(width);
      }

      const report = renderInspectorReport({
        world: engine.world,
        getInspectors: () => [],
      });
      const reportLines = report.split('\n');
      expect(reportLines[0].length).toBe(width);
      expect(reportLines[1].length).toBeLessThanOrEqual(width);
      expect(reportLines[2].length).toBe(width);
    });
  });
});
