// Targeted regression tests for Wave 17 Stage D CLI visual polish & hardening:
// F-e61f1a0e, F-ddb25c2b, F-2bccf2a5, F-cb639bdb, F-e9ef2059,
// F-11deab75, F-60cdeae6, F-dddda047, F-09af3b38, F-996bcf47.

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createGame as createFantasyGame } from '@ai-rpg-engine/starter-fantasy';
import { SCREEN_WIDTH, withGlyphs } from '@ai-rpg-engine/terminal-ui';
import { evaluateSessionEnd, renderSessionEnd } from './endgame.js';
import { renderDirectorLedger } from './director.js';
import { promptMenu, queueInputLine, drainInputQueue } from './prompts.js';
import { formatRecentRuns } from './history.js';
import { renderJournal, renderInspectorReport } from './menu.js';
import { renderSaveReport } from './inspect.js';
import { buildContentAuditReport, loadAuditContentFile, runAuditContent } from './audit-content.js';
import { resolveExternalEntry, validatePackModule, PackLoadError } from './external-pack.js';
import { parseRunArgs, replayGame } from './bin.js';
import { runPacksCommand } from './packs.js';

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

function assertAsciiOnly(text: string): void {
  for (const ch of text) {
    expect(ch.codePointAt(0)!).toBeLessThanOrEqual(127);
  }
}

describe('F-e61f1a0e: renderSessionEnd ASCII parity, flush-left frameRule, and width wrapping', () => {
  it('wraps narratorLine and normalizes embedded finale dividers at default 60 cols and 36-col TTY, and is pure ASCII under withGlyphs(true)', () => {
    const engine = createFantasyGame(42);
    engine.submitAction('move', { targetIds: ['chapel-nave'] });
    engine.store.state.entities['player'].resources.hp = 0;
    const end = evaluateSessionEnd(engine)!;

    const defaultScreen = renderSessionEnd(end, engine.world);
    for (const line of defaultScreen.split('\n')) {
      expect(line.length).toBeLessThanOrEqual(SCREEN_WIDTH);
    }
    expect(defaultScreen).not.toContain('  ' + '═'.repeat(60));
    expect(defaultScreen).not.toContain('  ' + '─'.repeat(60));

    const asciiScreen = withGlyphs(true, () => renderSessionEnd(end, engine.world));
    assertAsciiOnly(asciiScreen);
    expect(asciiScreen).toContain('-'.repeat(SCREEN_WIDTH));

    const narrowScreen = withStdoutTtyWidth(36, () => withGlyphs(true, () => renderSessionEnd(end, engine.world)));
    assertAsciiOnly(narrowScreen);
    for (const line of narrowScreen.split('\n')) {
      expect(line.length).toBeLessThanOrEqual(36);
    }
    expect(narrowScreen).toContain('-'.repeat(36));
  });
});

describe('F-ddb25c2b: renderDirectorLedger ASCII normalization and width wrapping', () => {
  it('emits pure 7-bit ASCII under withGlyphs(true) and wraps embedded format*ForDirector lines to 60 and 36 cols', () => {
    const engine = createFantasyGame(42);
    engine.store.state.globals['player_heat'] = 35;
    engine.store.state.factions['iron-wardens'] = {
      id: 'iron-wardens',
      name: 'The Iron Wardens',
      reputation: 10,
      disposition: 'neutral',
    };

    const defaultLedger = renderDirectorLedger(engine);
    for (const line of defaultLedger.split('\n')) {
      expect(line.length).toBeLessThanOrEqual(SCREEN_WIDTH);
    }

    const asciiLedger = withGlyphs(true, () => renderDirectorLedger(engine));
    assertAsciiOnly(asciiLedger);
    expect(asciiLedger).not.toContain('\u2500');
    expect(asciiLedger).not.toContain('\u2014');

    const narrowLedger = withStdoutTtyWidth(36, () => withGlyphs(true, () => renderDirectorLedger(engine)));
    assertAsciiOnly(narrowLedger);
    for (const line of narrowLedger.split('\n')) {
      expect(line.length).toBeLessThanOrEqual(36);
    }
  });
});

describe('F-2bccf2a5: printMenuItems dynamic detail alignment and label/detail/footer wrapping', () => {
  beforeEach(() => {
    drainInputQueue();
  });
  afterEach(() => {
    drainInputQueue();
    vi.restoreAllMocks();
  });

  it('aligns detail text flush under labels for both 1-digit and 2-digit menus and wraps taglines and footer', async () => {
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((msg?: unknown) => {
      logs.push(String(msg ?? ''));
    });

    const items12 = Array.from({ length: 12 }, (_, i) => ({
      label: `Starter Pack ${i + 1}`,
      detail: 'A brooding gothic cathedral expedition with cursed bells and forgotten oaths beneath the nave.',
    }));
    const footer = formatRecentRuns([
      {
        ts: '2026-12-26T00:00:00Z',
        packId: 'chapel-threshold',
        outcome: 'victory',
        rounds: 12,
        kills: 4,
        xp: 45,
      },
    ]);

    queueInputLine('1');
    await withStdoutTtyWidth(36, () => promptMenu(items12, { footer }));

    const firstLabel = logs.find((l) => l.includes('[ 1] Starter Pack 1'))!;
    const firstDetailIdx = logs.indexOf(firstLabel) + 1;
    // Label text starts at col 7 ("  [ 1] "), detail must also start at col 7
    expect(firstLabel.indexOf('Starter Pack 1')).toBe(7);
    expect(logs[firstDetailIdx]).toMatch(/^ {7}\S/);
    for (const line of logs) {
      expect(line.length).toBeLessThanOrEqual(36);
    }
  });
});

describe('F-cb639bdb: renderJournal and renderInspectorReport narrow-width wrapping', () => {
  it('wraps active objectives, completed/failed quest rows, and inspector banners/errors to narrow TTY width', () => {
    const engine = createFantasyGame(42);
    engine.world.quests['completed-long'] = {
      id: 'completed-long',
      questId: 'a-very-long-completed-quest-name-that-overflows-narrow-columns',
      status: 'completed',
      currentStage: 'done',
      stageStatuses: {},
    };
    engine.world.quests['failed-long'] = {
      id: 'failed-long',
      questId: 'a-very-long-failed-quest-name-that-overflows-narrow-columns',
      status: 'failed',
      currentStage: 'lost',
      stageStatuses: {},
    };

    const width = 36;
    withStdoutTtyWidth(width, () => {
      const journal = renderJournal(engine.world);
      for (const line of journal.split('\n')) {
        expect(line.length).toBeLessThanOrEqual(width);
      }

      const report = renderInspectorReport({
        world: engine.world,
        getInspectors: () => [
          {
            id: 'very-long-subsystem-inspector-identifier',
            label: 'Very Long Strategic Subsystem State Inspector',
            inspect: () => {
              throw new Error('unexpected cyclic state encountered while reading deep subsystem state');
            },
          },
        ],
      });
      for (const line of report.split('\n')) {
        expect(line.length).toBeLessThanOrEqual(width);
      }
    });
  });
});

describe('F-e9ef2059: renderSaveReport dynamic width clipping and body wrapping', () => {
  it('keeps section headers and body lines within 36-col TTY width', () => {
    const engine = createFantasyGame(42);
    engine.world.globals['long_note'] = 'The lantern flickers along the damp catacomb corridor beyond the nave';

    const width = 36;
    withStdoutTtyWidth(width, () => {
      const report = renderSaveReport(engine.world, {
        packName: 'The Chapel Threshold',
        color: false,
      });
      for (const line of report.split('\n')) {
        expect(line.length).toBeLessThanOrEqual(width);
      }
    });
  });
});

describe('F-11deab75: buildContentAuditReport uses frameRule() and resolveRenderWidth()', () => {
  let tmpDir: string;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rpg-w17-audit-'));
  });
  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('uses unified frameRule dividers adapting to narrow TTY and ASCII mode', () => {
    const file = path.join(tmpDir, 'minimal.json');
    fs.writeFileSync(
      file,
      JSON.stringify({ entities: [{ id: 'hero', tags: ['player'], resources: { hp: 20, maxHp: 20 } }] }),
      'utf-8',
    );
    const loaded = loadAuditContentFile(file);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;

    const defaultReport = buildContentAuditReport(loaded);
    expect(defaultReport).not.toContain('='.repeat(60));
    expect(defaultReport).toContain('─'.repeat(SCREEN_WIDTH));
    expect(defaultReport).toContain('── SUMMARY ──');

    const narrowReport = withStdoutTtyWidth(36, () => buildContentAuditReport(loaded));
    expect(narrowReport).toContain('─'.repeat(36));
    expect(narrowReport).not.toContain('─'.repeat(60));

    const out: string[] = [];
    const code = runAuditContent([file, '--ascii'], { log: (m) => out.push(m), error: (m) => out.push(m) });
    expect(code).toBe(0);
    const asciiText = out.join('\n');
    expect(asciiText).toContain('-'.repeat(SCREEN_WIDTH));
    expect(asciiText).toContain('-- SUMMARY --');
    expect(asciiText).not.toContain('\u2500');
  });
});

describe('F-60cdeae6 & F-dddda047: PackLoadError and replayGame SaveLoadError/location/resource sanitization', () => {
  let tmpDir: string;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rpg-w17-san-'));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('F-60cdeae6: PackLoadError strips raw ESC bytes from resolveExternalEntry and validatePackModule', () => {
    const evil = 'nonexistent-\u001b[31mRED\u001b[0m';
    try {
      resolveExternalEntry(evil);
      expect.unreachable('expected PackLoadError');
    } catch (err) {
      expect(err).toBeInstanceOf(PackLoadError);
      const e = err as PackLoadError;
      expect(e.message).not.toContain('\u001b');
      expect(e.hint).not.toContain('\u001b');
      expect(e.message).toContain('\\x1b[31mRED');
    }

    try {
      validatePackModule({}, `bad-\u001b[31mRED\u001b[0m.js`);
      expect.unreachable('expected PackLoadError');
    } catch (err) {
      expect(err).toBeInstanceOf(PackLoadError);
      const e = err as PackLoadError;
      expect(e.message).not.toContain('\u001b');
      expect(e.message).toContain('\\x1b[31mRED');
    }
  });

  it('F-dddda047: replayGame sanitizes SaveLoadError fields and restored locationId/resource keys', async () => {
    const errLines: string[] = [];
    const logLines: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((m?: unknown) => errLines.push(String(m ?? '')));
    vi.spyOn(console, 'log').mockImplementation((m?: unknown) => logLines.push(String(m ?? '')));

    const badSave = path.join(tmpDir, 'bad-save.json');
    fs.writeFileSync(
      badSave,
      JSON.stringify({
        world: {
          state: {
            meta: { gameId: 'chapel-threshold', saveVersion: '999.\u001b[31m0\u0007' },
          },
        },
      }),
      'utf-8',
    );
    expect(await replayGame([badSave])).toBe(1);
    const errText = errLines.join('\n');
    expect(errText).toContain('Cannot load save');
    expect(errText).not.toContain('\u001b');
    expect(errText).not.toContain('\u0007');

    // Valid save whose locationId and custom resource key carry ESC sequences
    const engine = createFantasyGame(42);
    (engine.store.state as { locationId: string }).locationId = 'crypt-\u001b[31mRED\u0007';
    engine.store.state.entities[engine.store.state.playerId].resources['hp\u001b[31mX'] = 5;
    const goodSave = path.join(tmpDir, 'esc-save.json');
    fs.writeFileSync(goodSave, engine.serialize(), 'utf-8');
    const result = await replayGame([goodSave]);
    expect(result).not.toBe(1);
    const logText = logLines.join('\n');
    expect(logText).not.toContain('\u001b');
    expect(logText).not.toContain('\u0007');
    expect(logText).toContain('crypt-\\x1b[31mRED\\x07');
    expect(logText).toContain('hp\\x1b[31mX: 5');
  });
});

describe('F-09af3b38 & F-996bcf47: packs/inspect-save flag hints and parseRunArgs whitespace guards', () => {
  it('F-09af3b38: packs --help lists --ascii, --plain, --help, -h and inspect-save hints list --ascii/--plain', () => {
    const out: string[] = [];
    expect(runPacksCommand(['--help'], { log: (m) => out.push(m), error: (m) => out.push(m) })).toBe(0);
    const help = out.join('\n');
    expect(help).toContain('--json');
    expect(help).toContain('--ascii');
    expect(help).toContain('--plain');
    expect(help).toContain('--help');
    expect(help).toContain('-h');

    const binJs = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dist/bin.js');
    expect(fs.existsSync(binJs)).toBe(true);
    let stderr = '';
    try {
      execFileSync(process.execPath, [binJs, 'inspect-save', '--bogus'], { encoding: 'utf-8', stdio: 'pipe' });
      expect.unreachable('expected exit 1');
    } catch (err) {
      stderr = (err as { stderr?: string }).stderr ?? '';
    }
    expect(stderr).toContain('--ascii');
    expect(stderr).toContain('--plain');
  });

  it('F-996bcf47: parseRunArgs treats whitespace-only --pack and --seed as (missing)', () => {
    for (const argv of [
      ['--pack', '   '],
      ['--pack=   '],
    ]) {
      const res = parseRunArgs(argv);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe('INVALID_PACK');
        expect(res.message).toContain('(missing)');
      }
    }

    for (const argv of [
      ['--seed', '   '],
      ['--seed=   '],
    ]) {
      const res = parseRunArgs(argv);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe('INVALID_SEED');
        expect(res.message).toContain('(missing)');
      }
    }
  });
});
