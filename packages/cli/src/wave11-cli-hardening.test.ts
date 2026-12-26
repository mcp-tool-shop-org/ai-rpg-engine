// Targeted regression tests for Wave 11 CLI findings:
// F-0aa43e96, F-1541c158, F-258ad507, F-2d200a4b, F-46056027,
// F-8f204a3f, F-918f325d, F-d1b87d9f, F-fe4104a6.

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { withGlyphs } from '@ai-rpg-engine/terminal-ui';
import { createGame as createFantasyGame } from '@ai-rpg-engine/starter-fantasy';
import { parseJsonFlag } from './cli-flags.js';
import { runValidate } from './validate.js';
import { loadAuditContentFile, runAuditContent } from './audit-content.js';
import { runProfile } from './profile.js';
import { runPacksCommand } from './packs.js';
import { runSidecar } from './sidecar-command.js';
import { describeActionError } from './guard.js';
import { runNpcTurns, runCompanionTurns } from './turns.js';
import { journalFromEventLog } from './endgame.js';
import { resolveExternalEntry, PackLoadError } from './external-pack.js';
import { appendRunRecord, readRunHistory, RUNS_FILE_NAME, HISTORY_MAX_BYTES, type RunRecord } from './history.js';
import { MANIFEST_MAX_BYTES } from './bounded-read.js';
import { applyAsciiFlag, hasStandaloneAsciiFlag, replayGame } from './bin.js';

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

function assertStrictlyAscii(text: string): void {
  for (const ch of text) {
    expect(ch.codePointAt(0)!).toBeLessThanOrEqual(127);
  }
}

describe('F-0aa43e96: strict --json parser rejects --json=<value> across CLI subcommands', () => {
  it('parseJsonFlag accepts bare --json and rejects --json=false / --json=0 / --json= / --json=typo', () => {
    expect(parseJsonFlag(['--json'])).toEqual({ ok: true, json: true });
    expect(parseJsonFlag(['file.json'])).toEqual({ ok: true, json: false });
    expect(parseJsonFlag(['--manifest', '--json=false'], new Set([1]))).toEqual({ ok: true, json: false });
    for (const bad of ['--json=false', '--json=0', '--json=', '--json=typo', '--json=true']) {
      expect(parseJsonFlag([bad])).toEqual({ ok: false, token: bad });
    }
  });

  it('runValidate, runAuditContent, runProfile, and runPacksCommand reject --json=false without emitting JSON stdout', () => {
    for (const token of ['--json=false', '--json=0', '--json=typo', '--json=']) {
      const vOut = capture();
      const vErr = capture();
      expect(runValidate([token], { log: vOut.fn, error: vErr.fn })).toBe(1);
      expect(vOut.text()).toBe('');
      expect(vErr.text()).toContain(token);

      const aOut = capture();
      const aErr = capture();
      expect(runAuditContent([token], { log: aOut.fn, error: aErr.fn })).toBe(1);
      expect(aOut.text()).toBe('');
      expect(aErr.text()).toContain(token);

      const pOut = capture();
      const pErr = capture();
      expect(runProfile(['validate', token], { log: pOut.fn, error: pErr.fn })).toBe(1);
      expect(pOut.text()).toBe('');
      expect(pErr.text()).toContain(token);

      const pkOut = capture();
      const pkErr = capture();
      expect(runPacksCommand([token], { log: pkOut.fn, error: pkErr.fn })).toBe(1);
      expect(pkOut.text()).toBe('');
      expect(pkErr.text()).toContain(token);
    }
  });
});

describe('F-258ad507: resolveExternalEntry reads package.json via bounded regular-file reader', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rpg-w11-extpkg-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('falls through cleanly when package.json is a directory or exceeds MANIFEST_MAX_BYTES', () => {
    const dirPkg = path.join(tmpDir, 'dir-pkg');
    fs.mkdirSync(path.join(dirPkg, 'package.json'), { recursive: true });
    fs.writeFileSync(path.join(dirPkg, 'index.js'), 'export const ok = 1;', 'utf-8');
    expect(resolveExternalEntry(dirPkg)).toBe(fs.realpathSync(path.join(dirPkg, 'index.js')));

    const bigPkg = path.join(tmpDir, 'big-pkg');
    fs.mkdirSync(bigPkg, { recursive: true });
    const fd = fs.openSync(path.join(bigPkg, 'package.json'), 'w');
    fs.writeSync(fd, Buffer.from('{'), 0, 1, MANIFEST_MAX_BYTES);
    fs.closeSync(fd);
    fs.writeFileSync(path.join(bigPkg, 'index.js'), 'export const ok = 1;', 'utf-8');
    expect(resolveExternalEntry(bigPkg)).toBe(fs.realpathSync(path.join(bigPkg, 'index.js')));
  });
});

describe('F-2d200a4b: history.ts checks stat.isFile(), writes atomically, checks Number.isFinite, and sanitizes logs', () => {
  let tmpDir: string;
  let saveDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rpg-w11-hist-'));
    saveDir = path.join(tmpDir, 'save');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function rec(overrides: Partial<RunRecord> = {}): RunRecord {
    return {
      ts: '2026-12-26T00:00:00.000Z',
      packId: 'chapel-threshold',
      outcome: 'victory',
      rounds: 5,
      kills: 2,
      xp: 15,
      ...overrides,
    };
  }

  it('rejects non-regular runs.jsonl (directory) in appendRunRecord and readRunHistory', () => {
    fs.mkdirSync(path.join(saveDir, RUNS_FILE_NAME), { recursive: true });
    const log = capture();
    expect(appendRunRecord(rec(), saveDir, log.fn)).toBe(false);
    expect(log.text()).toContain('[HISTORY_WRITE_FAILED]');
    expect(log.text()).toContain('not a regular file');
    expect(readRunHistory(saveDir)).toEqual([]);
  });

  it('filters out non-finite numeric fields in readRunHistory', () => {
    fs.mkdirSync(saveDir, { recursive: true });
    const filePath = path.join(saveDir, RUNS_FILE_NAME);
    const valid = JSON.stringify(rec({ rounds: 7 }));
    // JSON.parse cannot produce NaN/Infinity directly, so verify via JSON.parse spy as well
    // as normal records alongside malformed numeric-like entries.
    fs.writeFileSync(filePath, `${valid}\n`, 'utf-8');
    const origParse = JSON.parse;
    let first = true;
    vi.spyOn(JSON, 'parse').mockImplementation((text: string) => {
      if (first) {
        first = false;
        return { ts: '2026-12-26T00:00:00.000Z', packId: 'p', outcome: 'victory', rounds: Number.NaN, kills: 1, xp: 1 };
      }
      return origParse(text);
    });
    fs.appendFileSync(filePath, `${valid}\n`, 'utf-8');
    const loaded = readRunHistory(saveDir);
    expect(loaded).toHaveLength(1);
    expect(loaded[0].rounds).toBe(7);
  });

  it('rotates over-budget runs.jsonl atomically without leaving temp files and sanitizes logged paths', () => {
    fs.mkdirSync(saveDir, { recursive: true });
    const runsPath = path.join(saveDir, RUNS_FILE_NAME);
    fs.writeFileSync(runsPath, 'x'.repeat(HISTORY_MAX_BYTES + 10), 'utf-8');

    const log = capture();
    expect(readRunHistory(saveDir, 3, log.fn)).toEqual([]);
    expect(log.text()).toContain('[HISTORY_TOO_LARGE]');
    expect(log.text()).not.toContain('\x1b');

    expect(appendRunRecord(rec({ rounds: 99 }), saveDir)).toBe(true);
    const entries = fs.readdirSync(saveDir);
    expect(entries).toEqual([RUNS_FILE_NAME]);
    expect(readRunHistory(saveDir).map((r) => r.rounds)).toEqual([99]);

    const blocker = path.join(tmpDir, 'blocker');
    fs.writeFileSync(blocker, 'not a dir', 'utf-8');
    const evilDir = path.join(blocker, 'dir-\x1b[31mevil\x07');
    const errLog = capture();
    expect(appendRunRecord(rec(), evilDir, errLog.fn)).toBe(false);
    expect(errLog.text()).toContain('[HISTORY_WRITE_FAILED]');
    expect(errLog.text()).toContain('\\x1b[31mevil\\x07');
    expect(errLog.text()).not.toContain('\x1b');
    expect(errLog.text()).not.toContain('\x07');
  });
});

describe('F-46056027: ANSI/control sanitization in guard.ts, turns.ts, packs.ts, and bin.ts', () => {
  it('describeActionError escapes ANSI escapes and C0/C1 control characters', () => {
    const err = new Error('boom \u001b[31mRED\u001b[0m \u0007bell\u0085c1');
    (err as Error & { code?: string }).code = 'BAD\u001b[31mCODE';
    const out = describeActionError(err);
    expect(out).not.toContain('\u001b');
    expect(out).not.toContain('\u0007');
    expect(out).not.toContain('\u0085');
    expect(out).toContain('\\x1b[31mRED\\x1b[0m');
    expect(out).toContain('\\x07bell');
    expect(out).toContain('\\x85c1');
    expect(out).toContain('[BAD\\x1b[31mCODE]');
  });

  it('runPacksCommand escapes ANSI/control sequences in unknown commands and flags', () => {
    const malicious = '\u001b[31mevil\u0007';
    const e1 = capture();
    expect(runPacksCommand([malicious], { log: () => {}, error: e1.fn })).toBe(1);
    expect(e1.text()).not.toContain('\u001b');
    expect(e1.text()).not.toContain('\u0007');
    expect(e1.text()).toContain('\\x1b[31mevil\\x07');

    const e2 = capture();
    expect(runPacksCommand([`--${malicious}`], { log: () => {}, error: e2.fn })).toBe(1);
    expect(e2.text()).not.toContain('\u001b');
    expect(e2.text()).toContain('\\x1b[31mevil\\x07');
  });

  it('runNpcTurns and runCompanionTurns sanitize throwing entity names and error messages', () => {
    const engine = createFantasyGame(1);
    const zoneId = engine.world.locationId;
    const hostileId = 'evil-npc';
    engine.world.entities[hostileId] = {
      id: hostileId,
      blueprintId: hostileId,
      type: 'npc',
      name: 'Warden\u001b[31mRED\u0007',
      zoneId,
      tags: ['enemy'],
      stats: { vigor: 3 },
      resources: { hp: 10, maxHp: 10 },
      statuses: [],
      ai: { profileId: 'throwing-profile', goals: [], fears: [], alertLevel: 0, knowledge: {} },
    };
    // Make world.entities a proxy or throw via profile lookup? Easier: attach throwing getter on ai.profileId.
    Object.defineProperty(engine.world.entities[hostileId].ai, 'profileId', {
      get() {
        throw new Error('instinct\u001b[31mFAIL\u0007');
      },
      configurable: true,
    });
    const npcLog = capture();
    // listTurnActors reads e.ai?.profileId too, so trigger throw only on the second read (inside selectActionForEntity).
    let reads = 0;
    Object.defineProperty(engine.world.entities[hostileId].ai, 'profileId', {
      get() {
        reads++;
        if (reads > 1) throw new Error('instinct\u001b[31mFAIL\u0007');
        return 'aggressive';
      },
      configurable: true,
    });
    runNpcTurns(engine, { log: npcLog.fn });
    expect(npcLog.text()).toContain('Warden\\x1b[31mRED\\x07');
    expect(npcLog.text()).toContain('instinct\\x1b[31mFAIL\\x07');
    expect(npcLog.text()).not.toContain('\u001b');
    expect(npcLog.text()).not.toContain('\u0007');

    // Companion path
    const compId = 'ally-npc';
    engine.world.entities[compId] = {
      id: compId,
      blueprintId: compId,
      type: 'npc',
      name: 'Mira\u001b[32mGRN\u0007',
      zoneId,
      tags: ['ally', 'companion'],
      stats: { vigor: 3 },
      resources: { hp: 10, maxHp: 10 },
      statuses: [],
    };
    Object.defineProperty(engine.world.entities[compId], 'stats', {
      get() {
        throw new Error('comp\u001b[31mERR\u0007');
      },
      configurable: true,
    });
    engine.world.modules['companion-core'] = {
      companions: [{ npcId: compId, role: 'fighter', morale: 80, active: true, personalGoal: '', recruitedAtTick: 0 }],
      maxSize: 3,
      cohesion: 80,
    };
    const compLog = capture();
    runCompanionTurns(engine, { log: compLog.fn });
    expect(compLog.text()).toContain('Mira\\x1b[32mGRN\\x07');
    expect(compLog.text()).toContain('comp\\x1b[31mERR\\x07');
    expect(compLog.text()).not.toContain('\u001b');
    expect(compLog.text()).not.toContain('\u0007');
  });
});

describe('F-1541c158: ASCII glyph routing in endgame.ts and external-pack.ts', () => {
  it('journalFromEventLog routes boss-fall em dash through glyphsFor() under ASCII mode', () => {
    const engine = createFantasyGame(1);
    const bossId = 'boss-1';
    engine.world.entities[bossId] = {
      id: bossId,
      blueprintId: bossId,
      type: 'npc',
      name: 'Ash Warden',
      tags: ['enemy', 'role:boss'],
      stats: {},
      resources: { hp: 0, maxHp: 10 },
      statuses: [],
    };
    engine.world.eventLog.push({
      id: 'ev-boss',
      tick: 3,
      type: 'combat.entity.defeated',
      actorId: engine.world.playerId,
      payload: { entityId: bossId },
    });

    const asciiJournal = withGlyphs(true, () => journalFromEventLog(engine.world));
    const desc = asciiJournal.query({ category: 'kill' })[0]?.description ?? '';
    expect(desc).toContain('- the boss falls');
    assertStrictlyAscii(desc);

    const unicodeJournal = withGlyphs(false, () => journalFromEventLog(engine.world));
    const uDesc = unicodeJournal.query({ category: 'kill' })[0]?.description ?? '';
    expect(uDesc).toContain('\u2014 the boss falls');
  });

  it('external-pack.ts PackLoadError messages and hints are strictly 7-bit ASCII under withGlyphs(true)', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rpg-w11-extascii-'));
    try {
      const tsFile = path.join(tmpDir, 'entry.ts');
      fs.writeFileSync(tsFile, 'export const x = 1;', 'utf-8');
      withGlyphs(true, () => {
        try {
          resolveExternalEntry(tsFile);
          expect.unreachable('expected throw');
        } catch (err) {
          expect(err).toBeInstanceOf(PackLoadError);
          const e = err as PackLoadError;
          assertStrictlyAscii(e.message);
          assertStrictlyAscii(e.hint);
          expect(e.message).toContain('- the runner imports built JavaScript');
        }

        const dir = path.join(tmpDir, 'unbuilt');
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ main: './dist/index.js' }), 'utf-8');
        try {
          resolveExternalEntry(dir);
          expect.unreachable('expected throw');
        } catch (err) {
          expect(err).toBeInstanceOf(PackLoadError);
          const e = err as PackLoadError;
          assertStrictlyAscii(e.message);
          assertStrictlyAscii(e.hint);
          expect(e.message).toContain('package.json main ->');
          expect(e.message).toContain('(missing - is the pack built?)');
        }
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('F-918f325d: checkProfileShape rejects whitespace-only id, name, and statMapping fields', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rpg-w11-prof-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('rejects whitespace-only id, name, and statMapping.{attack,precision,resolve}', () => {
    const file = path.join(tmpDir, 'ws.profile.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        id: '   ',
        name: '   ',
        statMapping: { attack: ' ', precision: '\t', resolve: '  ' },
        abilities: [],
      }),
      'utf-8',
    );
    const out = capture();
    const err = capture();
    const code = runProfile(['validate', file, '--json'], { log: out.fn, error: err.fn });
    expect(code).toBe(1);
    const parsed = JSON.parse(out.text()) as { ok: boolean; errors: Array<{ path: string; message: string }> };
    expect(parsed.ok).toBe(false);
    const paths = parsed.errors.map((e) => e.path);
    expect(paths).toContain('Profile[#0].id');
    expect(paths).toContain('Profile[#0].name');
    expect(paths).toContain('Profile[#0].statMapping.attack');
    expect(paths).toContain('Profile[#0].statMapping.precision');
    expect(paths).toContain('Profile[#0].statMapping.resolve');
  });
});

describe('F-fe4104a6: sidecar rejects orphan --manifest and whitespace-only flag values', () => {
  it('rejects bare --manifest and --manifest <path> without --content', async () => {
    const e1 = capture();
    expect(await runSidecar(['chapel-threshold', '--manifest'], { error: e1.fn })).toBe(1);
    expect(e1.text()).toContain('[SIDECAR_MANIFEST_MISSING_PATH]');

    const e2 = capture();
    expect(await runSidecar(['chapel-threshold', '--manifest', './manifest.json'], { error: e2.fn })).toBe(1);
    expect(e2.text()).toContain('[SIDECAR_MANIFEST_WITHOUT_CONTENT]');
  });

  it('rejects whitespace-only --content, --start, and --manifest values before pack load', async () => {
    const e1 = capture();
    expect(await runSidecar(['./nonexistent-pack', '--content', '   '], { error: e1.fn })).toBe(1);
    expect(e1.text()).toContain('[SIDECAR_CONTENT_MISSING_PATH]');

    const e2 = capture();
    expect(await runSidecar(['./nonexistent-pack', '--start', '   '], { error: e2.fn })).toBe(1);
    expect(e2.text()).toContain('[SIDECAR_START_MISSING_ZONE]');

    const e3 = capture();
    expect(
      await runSidecar(['./nonexistent-pack', '--content', 'pack.json', '--manifest', '   '], { error: e3.fn }),
    ).toBe(1);
    expect(e3.text()).toContain('[SIDECAR_MANIFEST_MISSING_PATH]');
  });
});

describe('F-d1b87d9f: loadAuditContentFile rejects non-string or empty parsed.playerId', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rpg-w11-audit-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns a structured error on path playerId instead of silently falling back', () => {
    for (const badPlayerId of [123, null, '', '   ', ['player'], {}]) {
      const file = path.join(tmpDir, 'bad-player-id.json');
      fs.writeFileSync(
        file,
        JSON.stringify({
          entities: [{ id: 'hero', tags: ['player'] }],
          playerId: badPlayerId,
        }),
        'utf-8',
      );
      const result = loadAuditContentFile(file);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors[0].path).toBe('playerId');
      }
    }
  });
});

describe('F-8f204a3f: applyAsciiFlag skips value-flag slots & replayGame validates data.world before loadExternalPack', () => {
  it('hasStandaloneAsciiFlag / applyAsciiFlag ignore --ascii and --plain inside value-flag slots', () => {
    expect(hasStandaloneAsciiFlag(['run', '--pack', '--ascii'])).toBe(false);
    expect(hasStandaloneAsciiFlag(['sidecar', 'chapel-threshold', '--start', '--ascii'])).toBe(false);
    expect(hasStandaloneAsciiFlag(['validate', 'pack.json', '--manifest', '--plain'])).toBe(false);
    expect(hasStandaloneAsciiFlag(['run', '--pack', 'chapel-threshold', '--ascii'])).toBe(true);
    expect(hasStandaloneAsciiFlag(['packs', '--plain'])).toBe(true);

    const prev = process.env.ASCII_ONLY;
    delete process.env.ASCII_ONLY;
    try {
      applyAsciiFlag(['run', '--pack', '--ascii']);
      expect(process.env.ASCII_ONLY).toBeUndefined();
      applyAsciiFlag(['sidecar', 'chapel-threshold', '--start', '--plain']);
      expect(process.env.ASCII_ONLY).toBeUndefined();
      applyAsciiFlag(['run', '--pack', 'chapel-threshold', '--ascii']);
      expect(process.env.ASCII_ONLY).toBe('1');
    } finally {
      if (prev === undefined) delete process.env.ASCII_ONLY;
      else process.env.ASCII_ONLY = prev;
    }
  });

  it('replayGame rejects saves missing data.world before importing an external --pack module', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rpg-w11-replay-'));
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const marker = path.join(tmpDir, 'imported.txt');
      const poisonPack = path.join(tmpDir, 'poison.mjs');
      fs.writeFileSync(
        poisonPack,
        `import * as fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'imported'); export const createGame = () => {}; export const packMeta = { id: 'p', name: 'P' };`,
        'utf-8',
      );
      const badSave = path.join(tmpDir, 'no-world.json');
      fs.writeFileSync(badSave, JSON.stringify({ notWorld: true }), 'utf-8');

      const code = await replayGame([badSave, '--pack', poisonPack]);
      expect(code).toBe(1);
      expect(fs.existsSync(marker)).toBe(false);
      const errText = errSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(errText).toContain('missing "world" object');
    } finally {
      errSpy.mockRestore();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('built CLI binary rejects inspect-save --json=false and sanitizes unknown commands/flags', () => {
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

    const jsonFalse = runBinExpectFail(['inspect-save', '--json=false']);
    expect(jsonFalse.status).toBe(1);
    expect(jsonFalse.stdout ?? '').toBe('');
    expect(jsonFalse.stderr ?? '').toContain('--json=false');

    const badFlag = runBinExpectFail(['inspect-save', '--\x1b[31mflag\x07']);
    expect(badFlag.status).toBe(1);
    expect(badFlag.stderr ?? '').toContain('\\x1b[31mflag\\x07');
    expect(badFlag.stderr ?? '').not.toContain('\x1b');

    const badExtra = runBinExpectFail(['inspect-save', 'a.json', 'b\x1b[31m.json']);
    expect(badExtra.status).toBe(1);
    expect(badExtra.stderr ?? '').toContain('b\\x1b[31m.json');
    expect(badExtra.stderr ?? '').not.toContain('\x1b');

    const badCmd = runBinExpectFail(['bogus\x1b[31mcmd\x07']);
    expect(badCmd.status).toBe(1);
    expect(badCmd.stderr ?? '').toContain('bogus\\x1b[31mcmd\\x07');
    expect(badCmd.stderr ?? '').not.toContain('\x1b');
  });
});
