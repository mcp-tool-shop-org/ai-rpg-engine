// Targeted regression tests for Wave 2 CLI hardening findings:
// F-65a48dc9, F-9685a7d0, F-b0e4df47, F-9ec2576b, F-5c77331f, F-b7cc23a8,
// F-9a74c913, F-195fa22f, F-a8272e28, F-57c8521f, F-575b2fa6, F-a03e7911,
// F-58a07eb5.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Engine, SaveLoadError, type ResolvedEvent } from '@ai-rpg-engine/core';
import { TurnPresenter, stripAnsi, withGlyphs } from '@ai-rpg-engine/terminal-ui';
import {
  captureEventCursor,
  eventsSinceCursor,
  narrateRound,
  handlePlayerInput,
  parseRunArgs,
  saveGameGuarded,
  listCheckpoints,
  listLoadableSlots,
} from './bin.js';
import { restoreSessionFromSave } from './restore-session.js';
import { loadAuditContentFile, runAuditContent } from './audit-content.js';
import { runValidate } from './validate.js';
import { runProfile } from './profile.js';
import { renderDirectorLedger } from './director.js';
import { renderSessionEnd, renderSessionStats, type SessionEnd } from './endgame.js';
import { renderJournal, renderInspectorReport } from './menu.js';
import { renderSaveReport } from './inspect.js';
import { allPacks } from './packs.js';

function makeBareEngine(): Engine {
  const engine = new Engine({
    manifest: {
      id: 'w2-test',
      title: 'W2 Test',
      version: '0.1.0',
      engineVersion: '0.1.0',
      ruleset: 'test',
      modules: [],
      contentPacks: [],
    },
    seed: 7,
  });
  engine.store.state.zones = {
    cell: { id: 'cell', roomId: 'r1', name: 'Cell', tags: [], neighbors: ['hall'] },
    hall: { id: 'hall', roomId: 'r1', name: 'Hall', tags: [], neighbors: ['cell'] },
  };
  engine.store.state.locationId = 'cell';
  engine.store.state.playerId = 'hero';
  engine.store.addEntity({
    id: 'hero',
    blueprintId: 'player',
    type: 'player',
    name: 'Hero',
    tags: ['player'],
    stats: {},
    resources: { hp: 10, maxHp: 10 },
    statuses: [],
    zoneId: 'cell',
  });
  engine.dispatcher.registerVerb('move', (action) => [
    {
      id: '',
      tick: action.issuedAtTick,
      type: 'world.zone.entered',
      actorId: action.actorId,
      payload: { zoneId: 'hall', zoneName: 'Hall' },
    },
  ]);
  return engine;
}

describe('F-9685a7d0 & F-b0e4df47: compaction-safe event cursor', () => {
  it('narrateRound still narrates post-compaction events when eventLog shrinks below logLenBefore', () => {
    const engine = makeBareEngine();
    for (let i = 0; i < 20; i++) {
      engine.store.emitEvent('world.flag.changed', { flag: `f${i}`, value: true });
    }
    const cursor = captureEventCursor(engine.world.eventLog);
    const lenBefore = engine.world.eventLog.length;
    expect(lenBefore).toBe(20);

    // Simulate retention compaction shrinking the log to 3 entries ending in a hit.
    (engine.world as { eventLog: ResolvedEvent[] }).eventLog = [
      { id: 'c1', tick: 1, type: 'event.log.compacted', payload: {} },
      { id: 'c2', tick: 1, type: 'combat.contact.hit', payload: {} },
    ];

    const printCursor = vi.fn();
    narrateRound(new TurnPresenter(), engine, cursor, printCursor);
    expect(printCursor).toHaveBeenCalledTimes(1);
    expect(stripAnsi(String(printCursor.mock.calls[0][0]))).toContain('Hit!');

    const printNumeric = vi.fn();
    narrateRound(new TurnPresenter(), engine, lenBefore, printNumeric);
    expect(printNumeric).toHaveBeenCalledTimes(1);
    expect(stripAnsi(String(printNumeric.mock.calls[0][0]))).toContain('Hit!');
  });

  it('eventsSinceCursor returns only events after the cursor id when marker survives compaction', () => {
    const log = [
      { id: 'e10', type: 'a' },
      { id: 'e11', type: 'b' },
      { id: 'e12', type: 'c' },
    ];
    expect(eventsSinceCursor(log, { lastEventId: 'e11', length: 50 })).toEqual([{ id: 'e12', type: 'c' }]);
  });
});

describe('F-9ec2576b: rejected or throwing menu/extra/text actions never forfeit the turn', () => {
  it('unknown freeform text ("xyzzy") returns rejected instead of action', () => {
    const engine = makeBareEngine();
    const res = handlePlayerInput(engine, 'xyzzy', { log: vi.fn() });
    expect(res).toEqual({ kind: 'rejected' });
  });

  it('rejected extra ability returns rejected instead of action', () => {
    const engine = makeBareEngine();
    engine.dispatcher.registerVerb('cast', (action) => [
      {
        id: '',
        tick: action.issuedAtTick,
        type: 'ability.rejected',
        actorId: action.actorId,
        payload: { abilityId: 'spark', reason: 'not enough mana' },
      },
    ]);
    // Base actions: [1] Move to Hall, [2] Look around -> extra is [3]
    const res = handlePlayerInput(engine, '3', {
      log: vi.fn(),
      extras: [{ verb: 'cast', parameters: { abilityId: 'spark' }, label: 'Spark', group: 'ability' }],
    });
    expect(res).toEqual({ kind: 'rejected' });
  });

  it('throwing verb handlers and throwing submitAction never return action', () => {
    const engine = makeBareEngine();
    engine.dispatcher.registerVerb('boom', () => {
      throw new Error('handler exploded');
    });
    engine.dispatcher.registerVerb(
      'move',
      () => {
        throw new Error('move exploded');
      },
      { override: true },
    );

    // Core dispatcher turns verb throws into action.rejected -> kind 'rejected'
    expect(handlePlayerInput(engine, '1', { log: vi.fn() })).toEqual({ kind: 'rejected' });
    expect(
      handlePlayerInput(engine, '3', {
        log: vi.fn(),
        extras: [{ verb: 'boom', label: 'Boom', group: 'ability' }],
      }),
    ).toEqual({ kind: 'rejected' });
    expect(handlePlayerInput(engine, 'boom', { log: vi.fn() })).toEqual({ kind: 'rejected' });

    // Direct submitAction throw caught by runGuardedAction -> kind 'unknown'
    vi.spyOn(engine, 'submitAction').mockImplementation(() => {
      throw new Error('submit exploded');
    });
    expect(handlePlayerInput(engine, '1', { log: vi.fn() })).toEqual({ kind: 'unknown' });
    expect(
      handlePlayerInput(engine, '3', {
        log: vi.fn(),
        extras: [{ verb: 'boom', label: 'Boom', group: 'ability' }],
      }),
    ).toEqual({ kind: 'unknown' });
    expect(handlePlayerInput(engine, 'boom', { log: vi.fn() })).toEqual({ kind: 'unknown' });
  });
});

describe('F-b7cc23a8, F-5c77331f, F-58a07eb5: save slots, atomic writes, and checkpoint metadata', () => {
  let tmpDir: string;
  let origCwd: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rpg-w2-save-'));
    origCwd = process.cwd();
    process.chdir(tmpDir);
  });

  afterEach(() => {
    process.chdir(origCwd);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('F-b7cc23a8: multi-word save arguments are rejected with [SAVE_SLOT_INVALID] without touching save.json', () => {
    const engine = makeBareEngine();
    const logs: string[] = [];
    const res = handlePlayerInput(engine, 'save my slot', { log: (m) => logs.push(m) });
    expect(res).toEqual({ kind: 'save', ok: false });
    expect(logs.join('\n')).toContain('[SAVE_SLOT_INVALID]');
    expect(fs.existsSync(path.join(tmpDir, '.ai-rpg-engine', 'save.json'))).toBe(false);
  });

  it('F-5c77331f & F-58a07eb5: atomic save leaves no temp files and listCheckpoints carries gameId', () => {
    const engine = makeBareEngine();
    expect(saveGameGuarded(engine, vi.fn())).toBe(true);
    const saveDir = path.join(tmpDir, '.ai-rpg-engine');
    const files = fs.readdirSync(saveDir);
    expect(files.some((f) => f.includes('.tmp-'))).toBe(false);

    const checkpoints = listCheckpoints(saveDir);
    expect(checkpoints).toHaveLength(1);
    expect(checkpoints[0].gameId).toBe('w2-test');

    const slots = listLoadableSlots(saveDir);
    expect(slots.find((s) => s.kind === 'checkpoint')?.gameId).toBe('w2-test');
  });
});

describe('F-9a74c913: restoreSessionFromSave rejects non-object envelopes with SaveLoadError', () => {
  it('throws SaveLoadError for null, number, and array save envelopes', () => {
    const pack = allPacks[0];
    for (const bad of [null, 42, 'str', []]) {
      expect(() => restoreSessionFromSave(pack, bad)).toThrow(SaveLoadError);
    }
  });

  it('restores an already-parsed save object without redundant JSON stringify/parse round-trips', () => {
    const pack = allPacks[0];
    const original = pack.createGame(17);
    const parsedSave = JSON.parse(original.serialize()) as unknown;

    const stringifySpy = vi.spyOn(JSON, 'stringify');
    const parseSpy = vi.spyOn(JSON, 'parse');
    try {
      const { engine } = restoreSessionFromSave(pack, parsedSave);
      expect(stringifySpy).toHaveBeenCalledTimes(0);
      expect(parseSpy).toHaveBeenCalledTimes(0);
      expect(engine.world.meta.seed).toBe(17);
    } finally {
      stringifySpy.mockRestore();
      parseSpy.mockRestore();
    }
  });
});

describe('F-195fa22f, F-a8272e28, F-57c8521f: runtime ASCII rules/glyphs and hostile finale parity', () => {
  it('F-195fa22f & F-a8272e28: runtime ASCII_ONLY flips rules and glyphs in director, endgame, inspect, menu', () => {
    const engine = makeBareEngine();
    const end: SessionEnd = {
      kind: 'victory',
      resolutionClass: 'victory',
      narratorLine: 'Done.',
      trigger: null,
    };

    withGlyphs(true, () => {
      const ledger = renderDirectorLedger(engine);
      expect(ledger).not.toContain('\u2500');
      expect(ledger).toContain('-'.repeat(60));

      const stats = renderSessionStats({
        rounds: 1,
        enemiesDefeated: 1,
        damageDealt: 5,
        damageTaken: 0,
        abilitiesUsed: 0,
        xpEarned: 10,
        unlocks: 0,
      });
      expect(stats).not.toContain('\u2500');
      expect(stats).toContain('-'.repeat(60));

      const journal = renderJournal(engine.world);
      expect(journal).not.toContain('\u2500');
      expect(journal).not.toContain('\u2014');
      expect(journal).not.toContain('\u00B7');

      const inspector = renderInspectorReport(engine);
      expect(inspector).not.toContain('\u2500');
      expect(inspector).not.toContain('\u2014');

      const saveReport = renderSaveReport(engine.world, { color: false });
      expect(saveReport).not.toContain('\u2500');
      expect(saveReport).toContain('-'.repeat(60));

      const finale = renderSessionEnd(end, engine.world);
      expect(finale).not.toContain('\u2500');
    });
  });

  it('F-57c8521f: renderSessionEnd includes hostile-only entities as hostile in NPC fates', () => {
    const engine = makeBareEngine();
    engine.store.addEntity({
      id: 'raider',
      blueprintId: 'raider',
      type: 'npc',
      name: 'Dock Raider',
      tags: ['hostile'],
      stats: {},
      resources: { hp: 0 },
      statuses: [],
      zoneId: 'cell',
    });
    const end: SessionEnd = {
      kind: 'victory',
      resolutionClass: 'victory',
      narratorLine: 'Over.',
      trigger: null,
    };
    const rendered = renderSessionEnd(end, engine.world);
    expect(rendered).toContain('Dock Raider');
    expect(rendered).toContain('hostile');
  });
});

describe('F-575b2fa6 & F-a03e7911: audit-content shape validation and strict CLI flag parsing', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rpg-w2-audit-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('F-575b2fa6: loadAuditContentFile rejects bad statMapping, duplicate entity ids, and bad encounter.participants', () => {
    const file = path.join(tmpDir, 'bad.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        entities: [
          { id: 'hero', tags: ['player'] },
          { id: 'hero', tags: ['enemy'] },
        ],
        encounters: [{ id: 'enc1', name: 'Ambush', participants: 'not-an-array' }],
        statMapping: { attack: 'vigor', precision: '', resolve: 123 },
      }),
      'utf-8',
    );
    const loaded = loadAuditContentFile(file);
    expect(loaded.ok).toBe(false);
    if (!loaded.ok) {
      const paths = loaded.errors.map((e) => e.path);
      expect(paths).toContain('encounters[0].participants');
      expect(paths).toContain('statMapping.precision');
      expect(paths).toContain('statMapping.resolve');
    }

    const dupFile = path.join(tmpDir, 'dup.json');
    fs.writeFileSync(
      dupFile,
      JSON.stringify({
        entities: [
          { id: 'hero', tags: ['player'] },
          { id: 'hero', tags: ['enemy'] },
        ],
      }),
      'utf-8',
    );
    const dupLoaded = loadAuditContentFile(dupFile);
    expect(dupLoaded.ok).toBe(false);
    if (!dupLoaded.ok) {
      expect(dupLoaded.errors.some((e) => e.message.includes('duplicate'))).toBe(true);
    }
  });

  it('F-a03e7911: parseRunArgs, runValidate, runAuditContent, and runProfile reject unknown flags and extra args', () => {
    expect(parseRunArgs(['./a', './b']).ok).toBe(false);
    expect(runValidate(['./a.json', '--manfest', './m.json'], { log: () => {}, error: () => {} })).toBe(1);
    expect(runValidate(['./a.json', './b.json'], { log: () => {}, error: () => {} })).toBe(1);
    expect(runAuditContent(['./a.json', '--bogus'], { log: () => {}, error: () => {} })).toBe(1);
    expect(runAuditContent(['./a.json', './b.json'], { log: () => {}, error: () => {} })).toBe(1);
    expect(runProfile(['validate', './a.json', '--bogus'], { log: () => {}, error: () => {} })).toBe(1);
    expect(runProfile(['validate', './a.json', './b.json'], { log: () => {}, error: () => {} })).toBe(1);
    const errs: string[] = [];
    expect(runProfile(['scaffold', 'mystic', '--json'], { log: () => {}, error: (m) => errs.push(m) })).toBe(1);
    expect(errs.join('\n')).toContain('PROFILE_JSON_UNSUPPORTED');
  });
});
