// Targeted regression tests for Wave 4 CLI hardening findings:
// F-2b863d90, F-db5ef84d, F-e574739f.
// Also covers F-f7334bec (Wave 6 sidecar duplicate value-flag value-slot guard).

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { withGlyphs } from '@ai-rpg-engine/terminal-ui';
import {
  handlePlayerInput,
  loadSessionFromFile,
  replayGame,
  saveGameGuarded,
  SAVE_META_MAX_BYTES,
} from './bin.js';
import { describeActionError } from './guard.js';
import { allPacks } from './packs.js';
import { runSidecar } from './sidecar-command.js';

describe('F-2b863d90: multi-word in-session load rejects trailing tokens', () => {
  let tmpDir: string;
  let origCwd: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rpg-w4-load-'));
    origCwd = process.cwd();
    process.chdir(tmpDir);
  });

  afterEach(() => {
    process.chdir(origCwd);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('rejects "load my slot" with [LOAD_SLOT_INVALID] even when my.json exists', () => {
    const pack = allPacks[0];
    const engine = pack.createGame(42);
    expect(saveGameGuarded(engine, vi.fn(), 'my')).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, '.ai-rpg-engine', 'my.json'))).toBe(true);

    const logs: string[] = [];
    const res = handlePlayerInput(engine, 'load my slot', {
      pack,
      log: (m) => logs.push(m),
    });
    expect(res).toEqual({ kind: 'unknown' });
    expect(logs.join('\n')).toContain('[LOAD_SLOT_INVALID]');
    expect(logs.join('\n')).toContain('spaces are not allowed');
  });
});

describe('F-db5ef84d: describeActionError respects active ASCII/Unicode ellipsis glyph', () => {
  it('uses "..." under ASCII mode and "\\u2026" under Unicode mode while capping at 240 chars', () => {
    const longErr = new Error('x'.repeat(300));

    const ascii = withGlyphs(true, () => describeActionError(longErr));
    expect(ascii.length).toBe(240);
    expect(ascii.endsWith('...')).toBe(true);
    expect(ascii).not.toContain('\u2026');

    const unicode = withGlyphs(false, () => describeActionError(longErr));
    expect(unicode.length).toBe(240);
    expect(unicode.endsWith('\u2026')).toBe(true);
  });
});

describe('F-e574739f: save loaders check isFile(), enforce SAVE_META_MAX_BYTES, and distinguish unreadable errors', () => {
  let tmpDir: string;
  let origCwd: string;
  let errSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rpg-w4-saveread-'));
    origCwd = process.cwd();
    process.chdir(tmpDir);
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    errSpy.mockRestore();
    process.chdir(origCwd);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('rejects a directory path in both loadSessionFromFile and replayGame without calling it invalid JSON', async () => {
    const pack = allPacks[0];
    const dirPath = path.join(tmpDir, 'save-dir');
    fs.mkdirSync(dirPath);

    const logs: string[] = [];
    expect(loadSessionFromFile(pack, dirPath, (m) => logs.push(m))).toBeNull();
    expect(logs.join('\n')).toContain('[LOAD_FAILED]');
    expect(logs.join('\n')).toContain('not a regular file');

    const code = await replayGame([dirPath]);
    expect(code).toBe(1);
    const errText = errSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('\n');
    expect(errText).toContain('Could not read save file');
    expect(errText).toContain('not a regular file');
    expect(errText).not.toContain('not valid JSON');
  });

  it('rejects a file exceeding SAVE_META_MAX_BYTES in both loadSessionFromFile and replayGame', async () => {
    const pack = allPacks[0];
    const bigFile = path.join(tmpDir, 'big-save.json');
    const fd = fs.openSync(bigFile, 'w');
    fs.writeSync(fd, Buffer.from('{'), 0, 1, SAVE_META_MAX_BYTES);
    fs.closeSync(fd);

    const logs: string[] = [];
    expect(loadSessionFromFile(pack, bigFile, (m) => logs.push(m))).toBeNull();
    expect(logs.join('\n')).toContain('[LOAD_FAILED]');
    expect(logs.join('\n')).toContain(`limit ${SAVE_META_MAX_BYTES}`);

    const code = await replayGame([bigFile]);
    expect(code).toBe(1);
    const errText = errSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('\n');
    expect(errText).toContain('Could not read save file');
    expect(errText).toContain(`limit ${SAVE_META_MAX_BYTES}`);
    expect(errText).not.toContain('not valid JSON');
  });
});

describe('F-f7334bec & F-ad97e4e8: duplicate value flags cannot smuggle boolean flags and are rejected in runSidecar', () => {
  it('treats duplicate --start and --seed value slots as values (not --allow-remote or --help) and rejects with [SIDECAR_DUPLICATE_FLAG]', async () => {
    const remoteErrs: string[] = [];
    const remoteCode = await runSidecar(
      ['chapel-threshold', '--listen', '0', '--host', '0.0.0.0', '--start', 'chapel-entry', '--start', '--allow-remote'],
      { error: (m) => remoteErrs.push(m) },
    );
    const remoteOut = remoteErrs.join('\n');
    expect(remoteCode).toBe(1);
    expect(remoteOut).toContain('[SIDECAR_DUPLICATE_FLAG]');
    expect(remoteOut).toContain('--start');
    expect(remoteOut).not.toContain('WARNING: binding unauthenticated');

    const helpErrs: string[] = [];
    const helpCode = await runSidecar(
      ['chapel-threshold', '--listen', '0', '--host', '0.0.0.0', '--start', 'chapel-entry', '--start', '--help'],
      { error: (m) => helpErrs.push(m) },
    );
    const helpOut = helpErrs.join('\n');
    expect(helpCode).toBe(1);
    expect(helpOut).toContain('[SIDECAR_DUPLICATE_FLAG]');
    expect(helpOut).not.toContain('Usage: ai-rpg-engine sidecar');

    const seedErrs: string[] = [];
    const seedCode = await runSidecar(
      ['chapel-threshold', '--listen', '0', '--host', '0.0.0.0', '--seed', '42', '--seed', '--allow-remote'],
      { error: (m) => seedErrs.push(m) },
    );
    const seedOut = seedErrs.join('\n');
    expect(seedCode).toBe(1);
    expect(seedOut).toContain('[SIDECAR_DUPLICATE_FLAG]');
    expect(seedOut).toContain('--seed');
    expect(seedOut).not.toContain('WARNING: binding unauthenticated');
  });

  it('rejects duplicate value flags even when followed by a standalone --allow-remote (F-ad97e4e8)', async () => {
    const errs: string[] = [];
    const code = await runSidecar(
      [
        'chapel-threshold',
        '--listen', '0',
        '--host', '0.0.0.0',
        '--start', 'chapel-entry',
        '--start', 'chapel-entry',
        '--allow-remote',
        '--unresolved-ai-profile', 'bogus',
      ],
      { error: (m) => errs.push(m) },
    );
    const out = errs.join('\n');
    expect(code).toBe(1);
    expect(out).toContain('[SIDECAR_DUPLICATE_FLAG]');
    expect(out).toContain('--start');
    expect(out).not.toContain('WARNING: binding unauthenticated');
  });
});
