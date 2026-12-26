import { describe, it, expect, afterEach } from 'vitest';
import { createTestEngine } from '@ai-rpg-engine/core';
import type { EntityState, ResolvedEvent, ZoneState } from '@ai-rpg-engine/core';
import type {
  AbilityDefinition,
  DialogueDefinition,
} from '@ai-rpg-engine/content-schema';
import { applyCompactionToCursor, syncCursorWithCompactions } from './event-cursor.js';
import { createCombatRecovery } from './combat-recovery.js';
import { createBossPhaseListener } from './combat-roles.js';
import {
  createAbilityCore,
  isAbilityOnCooldown,
  getAbilityCooldown,
} from './ability-core.js';
import {
  createCombatTactics,
  getRoundFlags,
  setRoundFlag,
  clearRoundFlags,
  clearEntityRoundFlags,
} from './combat-tactics.js';
import {
  createObserverPresentation,
  presentForObserver,
  getDivergences,
  getEventDivergences,
} from './observer-presentation.js';
import { createCombatIntent, type CombatDecision } from './combat-intent.js';
import { createCognitionCore } from './cognition-core.js';
import { createPerceptionFilter } from './perception-filter.js';
import { createEnvironmentCore } from './environment-core.js';
import { createCombatCore } from './combat-core.js';
import { statusCore } from './status-core.js';
import {
  createDistrictEconomy,
  getSupplyLevel,
  getScarcestSupply,
  getMostSurplusSupply,
  deriveEconomyDescriptor,
  formatEconomyForDirector,
  type DistrictEconomy,
} from './economy-core.js';
import {
  applyTypedHazards,
  registerTypedHazards,
  unregisterTypedHazards,
  type HazardSpec,
} from './hazard-interpreter.js';
import { hazardDefinitionsChannel } from './intake-channels.js';
import { createDialogueCore } from './dialogue-core.js';
import { registerStatusDefinitions, clearStatusRegistry } from './status-semantics.js';

function makeEntity(id: string, overrides: Partial<EntityState> = {}): EntityState {
  return {
    id,
    blueprintId: id,
    type: id === 'player' ? 'player' : 'enemy',
    name: overrides.name ?? id,
    tags: overrides.tags ?? [id === 'player' ? 'player' : 'enemy'],
    stats: { vigor: 5, instinct: 5, will: 5, ...(overrides.stats ?? {}) },
    resources: { hp: 20, maxHp: 20, stamina: 5, maxStamina: 5, ...(overrides.resources ?? {}) },
    statuses: [],
    zoneId: 'zone-a',
    ...overrides,
  };
}

function makeZones(): ZoneState[] {
  return [
    { id: 'zone-a', roomId: 'r1', name: 'Market Square', tags: ['safe'], neighbors: ['zone-b'] },
    { id: 'zone-b', roomId: 'r2', name: 'Back Alley', tags: [], neighbors: ['zone-a'] },
  ];
}

afterEach(() => {
  unregisterTypedHazards('test-harness');
  clearStatusRegistry();
});

describe('Wave 11 Modules Amend Regressions', () => {
  it('F-77dd56be: un-logged id-less event.log.compacted with identical (tick, droppedCount) never collides with older entry and never double-subtracts on sync', () => {
    const olderCompact: ResolvedEvent = {
      id: '',
      tick: 5,
      type: 'event.log.compacted',
      payload: { droppedCount: 2, keptCount: 3 },
    };
    const log: ResolvedEvent[] = [
      { id: 'e-0', tick: 1, type: 'custom.a', payload: {} },
      { id: 'e-1', tick: 2, type: 'custom.a', payload: {} },
      { id: 'e-2', tick: 3, type: 'custom.a', payload: {} },
      { id: 'e-3', tick: 4, type: 'custom.a', payload: {} },
      { id: 'e-4', tick: 4, type: 'custom.a', payload: {} },
      { id: 'e-5', tick: 4, type: 'custom.a', payload: {} },
      olderCompact,
    ];

    // First compaction already in log
    const r1 = applyCompactionToCursor(8, undefined, 2, '', { event: olderCompact, log });
    expect(r1.applied).toBe(true);
    expect(r1.cursor).toBe(6);

    // Second id-less compaction on SAME tick with SAME droppedCount emitted BEFORE append to log
    const newCompact: ResolvedEvent = {
      id: '',
      tick: 5,
      type: 'event.log.compacted',
      payload: { droppedCount: 2, keptCount: 3 },
    };
    const r2 = applyCompactionToCursor(r1.cursor, r1.lastCompactedEventId, 2, '', {
      event: newCompact,
      log,
    });
    expect(r2.applied).toBe(true);
    expect(r2.cursor).toBe(4);
    expect(r2.lastCompactedEventId).not.toBe(r1.lastCompactedEventId);

    // Duplicate delivery of the exact same un-logged event reference stays idempotent
    const r2Dup = applyCompactionToCursor(r2.cursor, r2.lastCompactedEventId, 2, '', {
      event: newCompact,
      log,
    });
    expect(r2Dup.applied).toBe(false);
    expect(r2Dup.cursor).toBe(4);

    // Append the live event to log — subsequent syncCursorWithCompactions must NOT double-subtract
    log.push(newCompact);
    const synced = syncCursorWithCompactions(log, r2.cursor, r2.lastCompactedEventId);
    expect(synced.changed).toBe(false);
    expect(synced.cursor).toBe(4);

    // Two distinct un-logged id-less compactions emitted back-to-back without intervening push both apply
    const unloggedA: ResolvedEvent = {
      id: '',
      tick: 6,
      type: 'event.log.compacted',
      payload: { droppedCount: 1 },
    };
    const unloggedB: ResolvedEvent = {
      id: '',
      tick: 6,
      type: 'event.log.compacted',
      payload: { droppedCount: 1 },
    };
    const aRes = applyCompactionToCursor(6, r2.lastCompactedEventId, 1, '', { event: unloggedA, log });
    const bRes = applyCompactionToCursor(aRes.cursor, aRes.lastCompactedEventId, 1, '', {
      event: unloggedB,
      log,
    });
    expect(aRes.applied).toBe(true);
    expect(bRes.applied).toBe(true);
    expect(bRes.cursor).toBe(4);
    expect(bRes.lastCompactedEventId).not.toBe(aRes.lastCompactedEventId);

    // Separate fresh logs produce identical deterministic live watermarks
    const logA: ResolvedEvent[] = [{ id: 'e-0', tick: 1, type: 'custom.x', payload: {} }];
    const logB: ResolvedEvent[] = [{ id: 'e-0', tick: 1, type: 'custom.x', payload: {} }];
    const evA: ResolvedEvent = { id: '', tick: 2, type: 'event.log.compacted', payload: { droppedCount: 3 } };
    const evB: ResolvedEvent = { id: '', tick: 2, type: 'event.log.compacted', payload: { droppedCount: 3 } };
    expect(applyCompactionToCursor(5, undefined, 3, '', { event: evA, log: logA }).lastCompactedEventId)
      .toBe(applyCompactionToCursor(5, undefined, 3, '', { event: evB, log: logB }).lastCompactedEventId);
  });

  it('F-743528d7: combat-recovery attaches namespace on mutation so aftermath does not re-trigger and recovery persists', () => {
    const engine = createTestEngine({
      modules: [statusCore, createCognitionCore(), createCombatRecovery({ hpRegenPerTick: 2 })],
      entities: [
        makeEntity('player', { resources: { hp: 10, maxHp: 20, stamina: 5, maxStamina: 5 } }),
        makeEntity('bandit', { resources: { hp: 0, maxHp: 10, stamina: 5, maxStamina: 5 } }),
      ],
      zones: makeZones(),
    });

    // Simulate deserialized/hand-built world missing the combat-recovery namespace
    delete engine.world.modules['combat-recovery'];

    let aftermathStarts = 0;
    engine.store.events.on('combat.aftermath.started', () => {
      aftermathStarts++;
    });

    const defeatEvt: ResolvedEvent = {
      id: 'evt-defeat-1',
      tick: 3,
      type: 'combat.entity.defeated',
      payload: { entityId: 'bandit' },
    };
    engine.store.events.emit(defeatEvt, engine.world);
    // Second defeat on same tick/zone must NOT re-trigger aftermath
    engine.store.events.emit({ ...defeatEvt, id: 'evt-defeat-2' }, engine.world);

    expect(aftermathStarts).toBe(1);
    const ns = engine.world.modules['combat-recovery'] as {
      triggeredZones: string[];
      recoveryEntries: Array<{ entityId: string }>;
    };
    expect(ns).toBeDefined();
    expect(ns.triggeredZones).toContain('zone-a:3');
    expect(ns.recoveryEntries.some((e) => e.entityId === 'player')).toBe(true);

    // Recovery tracking persists and heals on action.resolved
    engine.store.events.emit(
      { id: 'evt-act-1', tick: 4, type: 'action.resolved', payload: {} },
      engine.world,
    );
    expect(engine.world.entities.player.resources.hp).toBe(12);
  });

  it('F-743528d7: combat-roles boss phase listener attaches namespace on activation so phases do not re-fire', () => {
    const engine = createTestEngine({
      modules: [
        statusCore,
        createBossPhaseListener({
          entityId: 'boss-1',
          phases: [
            {
              hpThreshold: 0.5,
              narrativeKey: 'enraged',
              addTags: ['enraged'],
            },
          ],
        }),
      ],
      entities: [
        makeEntity('player'),
        makeEntity('boss-1', {
          tags: ['enemy', 'role:boss'],
          resources: { hp: 40, maxHp: 100, stamina: 5, maxStamina: 5 },
        }),
      ],
      zones: makeZones(),
    });

    delete engine.world.modules['boss-phase:boss-1'];

    let phaseEvents = 0;
    engine.store.events.on('boss.phase.transition', () => {
      phaseEvents++;
    });

    const dmgEvt: ResolvedEvent = {
      id: 'evt-dmg-1',
      tick: 2,
      type: 'combat.damage.applied',
      payload: { targetId: 'boss-1', damage: 10 },
    };
    engine.store.events.emit(dmgEvt, engine.world);
    engine.store.events.emit({ ...dmgEvt, id: 'evt-dmg-2', tick: 3 }, engine.world);

    expect(phaseEvents).toBe(1);
    const ns = engine.world.modules['boss-phase:boss-1'] as { activatedPhases: number[] };
    expect(ns?.activatedPhases).toEqual([0]);
  });

  it('F-743528d7: ability-core attaches namespace on cooldown/useCount writes while pure reads stay non-attaching', () => {
    const strike: AbilityDefinition = {
      id: 'power-strike',
      name: 'Power Strike',
      verb: 'use-ability',
      tags: ['combat'],
      costs: [],
      cooldown: 3,
      target: { type: 'single' },
      effects: [{ type: 'damage', target: 'target', params: { amount: 4 } }],
    };

    const engine = createTestEngine({
      modules: [statusCore, createAbilityCore({ abilities: [strike] })],
      entities: [makeEntity('player'), makeEntity('goblin')],
      zones: makeZones(),
    });

    delete engine.world.modules['ability-core'];

    // Pure readers must NOT attach namespace
    expect(isAbilityOnCooldown(engine.world, 'player', 'power-strike')).toBe(false);
    expect(getAbilityCooldown(engine.world, 'player', 'power-strike')).toBe(0);
    expect(engine.world.modules['ability-core']).toBeUndefined();

    // Mutating use-ability attaches namespace and persists cooldown + use count
    const first = engine.submitAction('use-ability', {
      targetIds: ['goblin'],
      parameters: { abilityId: 'power-strike' },
    });
    expect(first.some((e) => e.type === 'ability.used')).toBe(true);
    expect(engine.world.modules['ability-core']).toBeDefined();
    expect(isAbilityOnCooldown(engine.world, 'player', 'power-strike')).toBe(true);
    const ns = engine.world.modules['ability-core'] as {
      useCounts: Record<string, Record<string, number>>;
    };
    expect(ns.useCounts.player?.['power-strike']).toBe(1);

    // Immediate reuse is rejected due to persisted cooldown
    const second = engine.submitAction('use-ability', {
      targetIds: ['goblin'],
      parameters: { abilityId: 'power-strike' },
    });
    expect(second.some((e) => e.type === 'ability.rejected')).toBe(true);
  });

  it('F-743528d7: combat-tactics attaches namespace on round flag mutations while pure reads stay non-attaching', () => {
    const engine = createTestEngine({
      modules: [statusCore, createCombatCore(), createCombatTactics()],
      entities: [makeEntity('player')],
      zones: makeZones(),
    });

    delete engine.world.modules['combat-tactics'];

    expect(getRoundFlags(engine.world, 'player')).toEqual({});
    expect(engine.world.modules['combat-tactics']).toBeUndefined();

    setRoundFlag(engine.world, 'player', 'braced', true, 5);
    expect(engine.world.modules['combat-tactics']).toBeDefined();
    expect(getRoundFlags(engine.world, 'player')).toEqual({ braced: true });

    clearEntityRoundFlags(engine.world, 'player');
    expect(getRoundFlags(engine.world, 'player')).toEqual({});

    setRoundFlag(engine.world, 'player', 'guarding', true, 6);
    clearRoundFlags(engine.world);
    expect(getRoundFlags(engine.world, 'player')).toEqual({});
  });

  it('F-df078b8c: observer-presentation and combat-intent attach namespaces on writes while pure reads stay non-attaching', () => {
    const engine = createTestEngine({
      modules: [
        statusCore,
        createCognitionCore(),
        createPerceptionFilter(),
        createEnvironmentCore(),
        createObserverPresentation(),
        createCombatIntent(),
      ],
      entities: [
        makeEntity('player'),
        makeEntity('watcher', {
          type: 'npc',
          tags: ['npc'],
          ai: { profileId: 'default', goals: [], fears: [], alertLevel: 0, knowledge: {} },
        }),
        makeEntity('raider'),
      ],
      zones: makeZones(),
    });

    // Observer presentation: pure reads stay non-attaching; presentForObserver attaches
    delete engine.world.modules['observer-presentation'];
    expect(getDivergences(engine.world)).toEqual([]);
    expect(getEventDivergences(engine.world, 'evt-1')).toEqual([]);
    expect(engine.world.modules['observer-presentation']).toBeUndefined();

    const customRule = {
      id: 'always-diverge',
      eventPatterns: ['world.zone.entered'],
      priority: 10,
      condition: () => true,
      transform: (ev: ResolvedEvent) => ({
        ...ev,
        payload: { ...ev.payload, _subjectiveDescription: 'a blurred silhouette enters' },
      }),
    };
    presentForObserver(
      { id: 'evt-1', tick: 2, type: 'world.zone.entered', actorId: 'player', payload: {} },
      'watcher',
      engine.world,
      [customRule],
    );
    expect(engine.world.modules['observer-presentation']).toBeDefined();
    expect(getDivergences(engine.world)).toHaveLength(1);
    expect(getEventDivergences(engine.world, 'evt-1')[0].observerId).toBe('watcher');

    // Combat intent: listeners attach defeatLog and recentDecisions
    delete engine.world.modules['combat-intent'];
    engine.store.events.emit(
      { id: 'evt-def', tick: 4, type: 'combat.entity.defeated', payload: { entityId: 'raider' } },
      engine.world,
    );
    const intentNs = engine.world.modules['combat-intent'] as {
      defeatLog: Record<string, { tick: number }>;
      recentDecisions: CombatDecision[];
    };
    expect(intentNs).toBeDefined();
    expect(intentNs.defeatLog.raider?.tick).toBe(4);

    delete engine.world.modules['combat-intent'];
    const mockDecision = {
      tick: 5,
      entityId: 'watcher',
      entityName: 'watcher',
      chosen: { intent: 'attack', resolvedVerb: 'attack', score: 10, contributions: [] },
      alternatives: [],
    } as unknown as CombatDecision;
    engine.store.events.emit(
      { id: 'evt-dec', tick: 5, type: 'combat.ai.decision', payload: { decision: mockDecision } },
      engine.world,
    );
    const intentNs2 = engine.world.modules['combat-intent'] as {
      recentDecisions: CombatDecision[];
    };
    expect(intentNs2).toBeDefined();
    expect(intentNs2.recentDecisions).toHaveLength(1);
  });

  it('F-2e8c17a4: economy-core query and formatter functions handle missing/malformed supply records safely', () => {
    const base = createDistrictEconomy('fantasy');
    const partial: DistrictEconomy = {
      ...base,
      supplies: {
        medicine: { category: 'medicine', level: 12, trend: 'falling', cause: 'plague' },
        weapons: { category: 'weapons', level: 82, trend: 'rising' },
      } as DistrictEconomy['supplies'],
    };

    expect(getSupplyLevel(partial, 'medicine')).toBe(12);
    expect(getSupplyLevel(partial, 'food')).toBe(base.baseline?.food ?? 50);
    expect(getScarcestSupply(partial)).toBe('medicine');
    expect(getMostSurplusSupply(partial)).toBe('weapons');

    const desc = deriveEconomyDescriptor(partial);
    expect(desc.scarcities.some((s) => s.category === 'medicine' && s.severity === 'desperate')).toBe(true);
    expect(desc.surpluses.some((s) => s.category === 'weapons' && s.degree === 'plentiful')).toBe(true);

    const formatted = formatEconomyForDirector('d1', 'Old Town', partial, desc);
    expect(formatted).toContain('medicine');
    expect(formatted).toContain('food');
    expect(formatted).toContain('contraband');

    // Completely missing supplies and baseline falls back to BASELINE (50) without throwing
    const broken = {
      supplies: undefined,
      tradeVolume: 50,
      blackMarketActive: false,
      lastUpdateTick: 0,
    } as unknown as DistrictEconomy;
    expect(getSupplyLevel(broken, 'fuel')).toBe(50);
    expect(getScarcestSupply(broken)).toBeUndefined();
    expect(getMostSurplusSupply(broken)).toBeUndefined();
    expect(deriveEconomyDescriptor(broken).compactPhrase).toBe('supplies normal');
    expect(formatEconomyForDirector('d2', 'Void', broken, deriveEconomyDescriptor(broken))).toContain('ECONOMY: Void (d2)');
  });

  it('F-b5b05958: hazard-interpreter honors stacking: ignore without overwriting existing statuses or emitting status.applied', () => {
    registerStatusDefinitions([
      { id: 'poisoned', name: 'Poisoned', tags: ['poison'], stacking: 'refresh' },
    ]);

    const engine = createTestEngine({
      modules: [statusCore, createEnvironmentCore()],
      entities: [makeEntity('player')],
      zones: [{ id: 'zone-a', roomId: 'r1', name: 'Bog', tags: [], neighbors: [], hazardRefs: ['bog-gas'] }],
    });

    const hazard: HazardSpec = {
      id: 'bog-gas',
      name: 'Bog Gas',
      trigger: 'on-enter',
      effects: [{ kind: 'status', statusId: 'poisoned', chance: 1, stacking: 'ignore' }],
      tags: [],
    };
    registerTypedHazards(engine, [hazard], { 'zone-a': ['bog-gas'] }, ['poisoned']);

    // First application when status is absent: applies normally
    const first = applyTypedHazards(engine, 'zone-a', engine.world.entities.player, 'on-enter');
    expect(first.applications[0].applied).toContain('status');
    expect(first.events.some((e) => e.type === 'status.applied')).toBe(true);

    // Mutate existing status to detect any overwrite/reset
    const existing = engine.world.entities.player.statuses.find((s) => s.statusId === 'poisoned')!;
    existing.stacks = 3;
    existing.expiresAtTick = 25;
    const originalId = existing.id;

    // Second application while status is active: must be ignored (no overwrite, no status.applied)
    const second = applyTypedHazards(engine, 'zone-a', engine.world.entities.player, 'on-enter');
    expect(second.applications[0].applied).toEqual([]);
    expect(second.applications[0].skipped.some((s) => s.kind === 'status')).toBe(true);
    expect(second.events.some((e) => e.type === 'status.applied')).toBe(false);

    const after = engine.world.entities.player.statuses.find((s) => s.statusId === 'poisoned')!;
    expect(after.id).toBe(originalId);
    expect(after.stacks).toBe(3);
    expect(after.expiresAtTick).toBe(25);
  });

  it('F-7681d176: intake rejects whitespace-only burn: tags and non-string tags; runtime guards non-strings and trims burn status ids', () => {
    registerStatusDefinitions([
      { id: 'burning', name: 'Burning', tags: ['fire'], stacking: 'refresh' },
    ]);

    const engine = createTestEngine({
      modules: [statusCore, createEnvironmentCore()],
      entities: [makeEntity('player')],
      zones: [{ id: 'zone-a', roomId: 'r1', name: 'Furnace', tags: [], neighbors: [], hazardRefs: ['good-fire'] }],
    });

    const report = hazardDefinitionsChannel().apply(engine, [
      { id: 'ws-burn', trigger: 'on-enter', tags: ['burn:   '], effects: [{ kind: 'ignite', igniteChance: 1 }] },
      { id: 'non-str-tags', trigger: 'on-enter', tags: [123, 'burn:burning'], effects: [{ kind: 'ignite', igniteChance: 1 }] },
      { id: 'not-array-tags', trigger: 'on-enter', tags: 'burn:burning', effects: [{ kind: 'ignite', igniteChance: 1 }] },
      { id: 'good-fire', trigger: 'on-enter', tags: ['burn:burning'], effects: [{ kind: 'ignite', igniteChance: 1 }] },
    ]);
    expect(report.applied).toBe(1);
    expect(report.errors?.some((e) => e.path.includes('ws-burn'))).toBe(true);
    expect(report.errors?.some((e) => e.path.includes('non-str-tags'))).toBe(true);
    expect(report.errors?.some((e) => e.path.includes('not-array-tags'))).toBe(true);

    // Direct runtime registration with malformed non-string tag + whitespace-only burn tag must not throw
    const malformedBurn: HazardSpec = {
      id: 'raw-ws-burn',
      name: 'Raw WS Burn',
      trigger: 'on-enter',
      effects: [{ kind: 'ignite', igniteChance: 1 }],
      tags: [42 as unknown as string, 'burn:   '],
    };
    const paddedBurn: HazardSpec = {
      id: 'raw-padded-burn',
      name: 'Raw Padded Burn',
      trigger: 'on-enter',
      effects: [{ kind: 'ignite', igniteChance: 1 }],
      tags: [null as unknown as string, 'burn: burning '],
    };
    registerTypedHazards(
      engine,
      [malformedBurn, paddedBurn],
      { 'zone-a': ['raw-ws-burn', 'raw-padded-burn'] },
      ['burning'],
    );

    const res = applyTypedHazards(engine, 'zone-a', engine.world.entities.player, 'on-enter');
    const wsApp = res.applications.find((a) => a.hazardId === 'raw-ws-burn')!;
    const padApp = res.applications.find((a) => a.hazardId === 'raw-padded-burn')!;
    expect(wsApp.applied).toEqual([]);
    expect(wsApp.skipped[0]?.reason).toContain('empty burn status id');
    expect(padApp.applied).toContain('ignite');
    expect(engine.world.entities.player.statuses.some((s) => s.statusId === 'burning')).toBe(true);
  });

  it('F-37b1eb52: dialogue-core evaluateConditionVerdict guards missing condition.params and invalid keys', () => {
    const malformedDialogue: DialogueDefinition = {
      id: 'guard-talk',
      speakers: ['guard'],
      entryNodeId: 'root',
      nodes: {
        root: {
          id: 'root',
          speaker: 'guard',
          text: 'Halt.',
          choices: [
            {
              id: 'bad-eq-no-params',
              text: 'Missing params eq',
              nextNodeId: 'end',
              condition: { type: 'global-equals' } as unknown as NonNullable<
                DialogueDefinition['nodes'][string]['choices']
              >[number]['condition'],
            },
            {
              id: 'bad-set-no-params',
              text: 'Missing params set',
              nextNodeId: 'end',
              condition: { type: 'global-set' } as unknown as NonNullable<
                DialogueDefinition['nodes'][string]['choices']
              >[number]['condition'],
            },
            {
              id: 'bad-eq-empty-key',
              text: 'Empty key eq',
              nextNodeId: 'end',
              condition: { type: 'global-equals', params: { key: '', value: true } },
            },
            {
              id: 'good-choice',
              text: 'Move along',
              nextNodeId: 'end',
              condition: { type: 'global-equals', params: { key: 'pass', value: true } },
            },
          ],
        },
        end: {
          id: 'end',
          speaker: 'guard',
          text: 'Carry on.',
        },
      },
    };

    const engine = createTestEngine({
      modules: [createDialogueCore([malformedDialogue])],
      entities: [makeEntity('player'), makeEntity('guard', { type: 'npc', tags: ['npc'] })],
      zones: makeZones(),
    });
    engine.world.globals.pass = true;

    const events = engine.submitAction('speak', { targetIds: ['guard'] });
    const entered = events.find((e) => e.type === 'dialogue.node.entered');
    expect(entered).toBeDefined();
    const choices = entered!.payload.choices as Array<{ id: string }>;
    expect(choices.map((c) => c.id)).toEqual(['good-choice']);
  });
});
