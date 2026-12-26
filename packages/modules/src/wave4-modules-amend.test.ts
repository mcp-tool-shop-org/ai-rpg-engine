// Wave 4 Stage A (health-amend-a) regression tests — covers all 6 approved modules findings.

import { describe, it, expect, afterEach } from 'vitest';
import { createTestEngine, Engine, WorldStore } from '@ai-rpg-engine/core';
import type { EntityState, ZoneState } from '@ai-rpg-engine/core';
import type { QuestDefinition } from '@ai-rpg-engine/content-schema';
import {
  statusCore,
  hasStatus,
  traversalCore,
  createCombatCore,
  COMBAT_STATES,
  getReachableExits,
  ENGAGEMENT_STATES,
  MORALE_AFTERMATH_STATUSES,
  createCombatIntent,
  selectNpcCombatAction,
  getCombatIntentConfig,
  createCognitionCore,
  getCognition,
  setBelief,
  processBeliefDecay,
  createPerceptionFilter,
  createObserverPresentation,
  presentForObserver,
  getDivergences,
  createEnvironmentCore,
  setZoneProperty,
  getZoneProperty,
  runEnvironmentTickStep,
  createDistrictCore,
  getDistrictState,
  modifyDistrictMetric,
  processDistrictTick,
  createFactionCognition,
  zoneStateCore,
  deriveZoneConditionWithReason,
  runZoneStateStep,
  getZoneStateModuleState,
  createWorldTick,
  runWorldTick,
  applyDistrictMetricEffect,
  buildWorldStack,
  createEncounterSpawn,
  runEncounterSpawnStep,
  unregisterEncounterSpawnContent,
  createQuestCore,
  getQuestDefinitions,
  unregisterQuestContent,
  registerTypedHazards,
  unregisterTypedHazards,
  applyTypedHazards,
  runTypedHazardEntryStep,
  hazardDefinitionsChannel,
  createStandardChannels,
  registerStatusDefinitions,
  clearStatusRegistry,
} from './index.js';

const makeZones = (extra: Partial<ZoneState>[] = []): ZoneState[] => [
  { id: 'zone-a', roomId: 'r', name: 'Zone A', tags: [], neighbors: ['zone-b'] },
  { id: 'zone-b', roomId: 'r', name: 'Zone B', tags: [], neighbors: ['zone-a'] },
  ...extra.map((z, i) => ({
    id: z.id ?? `zone-extra-${i}`,
    roomId: 'r',
    name: z.name ?? `Extra ${i}`,
    tags: z.tags ?? [],
    neighbors: z.neighbors ?? [],
    ...z,
  })),
];

const makeEntity = (id: string, overrides?: Partial<EntityState>): EntityState => ({
  id,
  blueprintId: id,
  type: id === 'player' ? 'player' : 'enemy',
  name: id,
  tags: id === 'player' ? ['player'] : ['enemy'],
  stats: { vigor: 5, instinct: 5, will: 3 },
  resources: { hp: 20, maxHp: 20, stamina: 5, maxStamina: 5 },
  statuses: [],
  zoneId: 'zone-a',
  ...overrides,
});

afterEach(() => {
  clearStatusRegistry();
  unregisterTypedHazards('shared-w4');
  unregisterEncounterSpawnContent('shared-w4');
  unregisterQuestContent('shared-w4');
});

describe('Wave 4 modules amend regressions', () => {
  it('F-2606b318: fallback cursor rebasing does not double-subtract prior compactions across world-tick, encounter-spawn, and hazard-interpreter', () => {
    const buildModules = () => [
      statusCore,
      traversalCore,
      createEnvironmentCore(),
      createEncounterSpawn({
        gameId: 'compact-double',
        encounters: [{ id: 'ambush', name: 'Ambush', participants: [{ entityId: 'tpl' }] }],
        entityTemplates: [makeEntity('tpl', { zoneId: '' })],
        zoneTables: { 'zone-b': ['ambush'] },
        baseChance: 1,
      }),
      createWorldTick(),
    ];

    const engine = createTestEngine({
      modules: buildModules(),
      entities: [makeEntity('player', { resources: { hp: 50, maxHp: 50, stamina: 5, maxStamina: 5 } })],
      zones: makeZones(),
      seed: 1,
    });
    registerTypedHazards(
      engine,
      [{ id: 'spike', name: 'Spike', trigger: 'on-enter', effects: [{ kind: 'damage', amount: 3, tickOn: 'turn-end' }], tags: [] }],
      { 'zone-b': ['spike'] },
    );

    // Phase 1: emit early noise, move to zone-b (milestone + hazard + spawn), run tick, then compact #1 LIVE.
    for (let t = 1; t <= 4; t++) {
      engine.store.state.meta.tick = t;
      engine.store.emitEvent('custom.noise', { n: t });
    }
    engine.store.state.meta.tick = 5;
    engine.submitAction('move', { targetIds: ['zone-b'] });
    engine.store.emitEvent('defeat.fallout.milestone', { label: 'first-milestone', tags: ['m1'] });
    const firstTick = runWorldTick(engine);
    expect(firstTick.ok).toBe(true);
    expect(engine.world.entities.player.resources.hp).toBe(47);
    expect(firstTick.encounters).toHaveLength(1);

    // Clear spawned encounter so zone-b can be distinguished if replayed, move back to zone-a.
    for (const id of firstTick.encounters[0].entityIds) {
      engine.world.entities[id].resources.hp = 0;
    }
    engine.store.state.meta.tick = 6;
    engine.submitAction('move', { targetIds: ['zone-a'] });
    runWorldTick(engine);

    // Compaction #1 runs LIVE (listeners rebase cursors and stamp lastCompactedEventId).
    engine.store.setEventLogRetention({ mode: 'keep-last-ticks', ticks: 3 });
    const compact1 = engine.store.compactEventLog();
    expect(compact1?.type).toBe('event.log.compacted');
    runWorldTick(engine);

    // Phase 2: advance ticks so Compaction #1 remains inside eventLog while Compaction #2 runs
    // WITHOUT listeners (the Engine.serialize() snapshot-compaction path!).
    engine.store.state.meta.tick = 8;
    engine.store.emitEvent('custom.noise', { n: 8 });
    runWorldTick(engine);

    // Snapshot-compact during serialize drops tick 5..6 events while keeping compact1 (tick 6? bump tick 8 -> keep 3 keeps 6..8, so compact1 at tick 6 stays!).
    const saved = engine.serialize();
    const parsed = JSON.parse(saved) as { world: { state: { eventLog: Array<{ type: string }> } } };
    const compactEvents = parsed.world.state.eventLog.filter((e) => e.type === 'event.log.compacted');
    expect(compactEvents.length).toBeGreaterThanOrEqual(2);

    const restored = Engine.deserialize(saved, { modules: buildModules() });
    registerTypedHazards(
      restored,
      [{ id: 'spike', name: 'Spike', trigger: 'on-enter', effects: [{ kind: 'damage', amount: 3, tickOn: 'turn-end' }], tags: [] }],
      { 'zone-b': ['spike'] },
    );

    const hpBefore = restored.world.entities.player.resources.hp;
    const wtBefore = restored.world.modules['world-tick'] as { milestones: Array<{ label: string }> };
    const milestonesBefore = wtBefore.milestones.length;

    // Running world tick after deserializing must NOT replay first-milestone, spike damage, or zone-b spawn!
    const afterRestoreTick = runWorldTick(restored);
    expect(afterRestoreTick.ok).toBe(true);
    expect(afterRestoreTick.encounters).toHaveLength(0);
    expect(restored.world.entities.player.resources.hp).toBe(hpBefore);
    const wtAfter = restored.world.modules['world-tick'] as { milestones: Array<{ label: string }> };
    expect(wtAfter.milestones.length).toBe(milestonesBefore);

    // Manual truncation with zero unapplied compactions clamps to log.length (never rewinds to 0).
    const wtState = restored.world.modules['world-tick'] as { lastEventIndex: number };
    wtState.lastEventIndex = restored.world.eventLog.length + 50;
    runWorldTick(restored);
    expect(wtState.lastEventIndex).toBe(restored.world.eventLog.length);
    expect(wtAfter.milestones.length).toBe(milestonesBefore);
  });

  it('F-ae75fd32: combat-intent shares getReachableExits with combat-core and applies no_exit when all neighbors are missing, locked, or hazard-blocked', () => {
    const engine = createTestEngine({
      modules: [
        statusCore,
        createCognitionCore(),
        createEnvironmentCore(),
        createCombatCore(),
        createCombatIntent(),
      ],
      entities: [
        makeEntity('player', { zoneId: 'zone-a' }),
        makeEntity('coward', {
          type: 'enemy',
          tags: ['enemy', 'role:coward'],
          zoneId: 'zone-a',
          resources: { hp: 4, maxHp: 20, stamina: 5, maxStamina: 5 },
          ai: { profileId: 'cautious', goals: [], fears: [], alertLevel: 0, knowledge: {} },
        }),
        makeEntity('flier', {
          type: 'enemy',
          tags: ['enemy', 'role:coward', 'flying'],
          zoneId: 'zone-a',
          resources: { hp: 4, maxHp: 20, stamina: 5, maxStamina: 5 },
          ai: { profileId: 'cautious', goals: [], fears: [], alertLevel: 0, knowledge: {} },
        }),
      ],
      zones: [
        { id: 'zone-a', roomId: 'r', name: 'Arena', tags: [], neighbors: ['zone-missing', 'zone-locked', 'zone-chasm'] },
        {
          id: 'zone-locked',
          roomId: 'r',
          name: 'Vault',
          tags: [],
          neighbors: ['zone-a'],
          entryGate: { mode: 'hard', conditions: [{ type: 'global-set', params: { key: 'vault_open' } }], reason: 'Locked' },
        },
        { id: 'zone-chasm', roomId: 'r', name: 'Chasm', tags: [], neighbors: ['zone-a'] },
      ],
    });

    registerTypedHazards(
      engine,
      [{ id: 'chasm-hazard', name: 'Chasm', trigger: 'on-enter', passable: 'flying-only', effects: [], tags: [] }],
      { 'zone-chasm': ['chasm-hazard'] },
    );

    const zoneA = engine.world.zones['zone-a'];
    const coward = engine.world.entities.coward;
    const flier = engine.world.entities.flier;
    getCognition(engine.world, 'coward').morale = 10;
    getCognition(engine.world, 'flier').morale = 10;

    // Grounded coward has ZERO reachable exits; flying enemy can reach zone-chasm
    expect(getReachableExits(engine.world, zoneA, coward)).toEqual([]);
    expect(getReachableExits(engine.world, zoneA, flier)).toEqual(['zone-chasm']);

    const cowardDecision = selectNpcCombatAction(coward, engine.world);
    const cowardDisengage = [cowardDecision.chosen, ...cowardDecision.alternatives].find((s) => s.intent === 'disengage');
    expect(cowardDisengage?.contributions.some((c) => c.factor === 'no_exit' && c.delta === -100)).toBe(true);
    expect(cowardDisengage?.contributions.some((c) => c.factor === 'exit_quality')).toBe(false);
    expect(cowardDecision.chosen.intent).not.toBe('disengage');

    const flierDecision = selectNpcCombatAction(flier, engine.world);
    const flierDisengage = [flierDecision.chosen, ...flierDecision.alternatives].find((s) => s.intent === 'disengage');
    expect(flierDisengage?.contributions.some((c) => c.factor === 'exit_quality' && c.delta > 0)).toBe(true);
    expect(flierDisengage?.contributions.some((c) => c.factor === 'no_exit')).toBe(false);
  });

  it('F-b4fe9ce3: district baseline records explicit stabilityScale so 0-100 fragile districts (stability <= 10) are not multiplied 10x', () => {
    const engine = createTestEngine({
      modules: [
        createEnvironmentCore(),
        createDistrictCore({
          districts: [
            { id: 'fragile', name: 'Crisis Quarter', zoneIds: ['zone-a'], tags: [], baseMetrics: { stability: 10 } },
            { id: 'default-d', name: 'Old Town', zoneIds: ['zone-b'], tags: [] },
          ],
        }),
        zoneStateCore,
      ],
      entities: [makeEntity('player')],
      zones: makeZones(),
    });

    // First observation records explicit stabilityScale on each baseline
    runZoneStateStep(engine);
    const baselines = getZoneStateModuleState(engine.world).baselines!;
    expect(baselines['fragile'].stabilityScale).toBe(1);
    expect(baselines['default-d'].stabilityScale).toBe(10);

    // A 2-point drop on the 0-100 fragile district (10 -> 8) must NOT trigger 'damaged' (was 20-pt drop under <=10 heuristic!)
    modifyDistrictMetric(engine.world, 'fragile', 'stability', -2);
    expect(deriveZoneConditionWithReason(engine.world, 'zone-a').condition).toBe('intact');

    // Default 0-10 district still scales x10 so -20 safety reaches 'damaged'
    applyDistrictMetricEffect(engine.world, 'default-d', 'safety', -20);
    expect(deriveZoneConditionWithReason(engine.world, 'zone-b').condition).toBe('damaged');
  });

  it('F-c626d1de: hazardDefinitionsChannel on buildWorldStack() does not reject valid statuses due to internal companion-hp-recovery, yet still fails closed when pack statuses are declared', () => {
    const stack = buildWorldStack();
    const engine = createTestEngine({
      modules: [
        statusCore,
        createCognitionCore(),
        createPerceptionFilter(),
        ...stack.modules,
      ],
      entities: [makeEntity('player')],
      zones: [
        { id: 'zone-a', roomId: 'r', name: 'Swamp', tags: [], neighbors: ['zone-b'], hazardRefs: ['mire'] },
        { id: 'zone-b', roomId: 'r', name: 'Road', tags: [], neighbors: ['zone-a'] },
      ],
    });

    // No manual registerStatusDefinitions call: companion-core registered 'companion-hp-recovery' internally.
    const channels = createStandardChannels();
    const hazardChan = channels.find((c) => c.key === 'hazardDefinitions')!;
    const report = hazardChan.apply(engine, [{
      id: 'mire',
      name: 'Poison Mire',
      trigger: 'on-enter',
      effects: [{ kind: 'status', statusId: 'poisoned', chance: 1, stacking: 'refresh' }],
      tags: [],
    }]);
    expect(report.applied).toBe(1);

    const res = applyTypedHazards(engine, 'zone-a', engine.world.entities.player, 'on-enter');
    expect(res.applications[0]?.applied).toContain('status');
    expect(hasStatus(engine.world.entities.player, 'poisoned')).toBe(true);

    // Now when a pack DOES declare status definitions, typos fail closed while pack + built-in engine statuses pass!
    registerStatusDefinitions([{
      id: 'poisoned',
      name: 'Poisoned',
      tags: ['poison'],
      stacking: 'refresh',
      duration: { type: 'ticks', value: 3 },
    }]);
    const engine2 = createTestEngine({
      modules: [statusCore, createCognitionCore(), createPerceptionFilter(), ...buildWorldStack().modules],
      entities: [makeEntity('player')],
      zones: [
        { id: 'zone-a', roomId: 'r', name: 'Bog', tags: [], neighbors: [], hazardRefs: ['typo-bog', 'combat-bog'] },
      ],
    });

    hazardDefinitionsChannel().apply(engine2, [
      {
        id: 'typo-bog',
        name: 'Typo Bog',
        trigger: 'on-enter',
        effects: [{ kind: 'status', statusId: 'poizoned', chance: 1, stacking: 'refresh' }],
        tags: [],
      },
      {
        id: 'combat-bog',
        name: 'Combat Bog',
        trigger: 'on-enter',
        effects: [
          { kind: 'status', statusId: COMBAT_STATES.EXPOSED, chance: 1, stacking: 'refresh' },
          { kind: 'status', statusId: ENGAGEMENT_STATES.ISOLATED, chance: 1, stacking: 'refresh' },
          { kind: 'status', statusId: MORALE_AFTERMATH_STATUSES.SHAKEN, chance: 1, stacking: 'refresh' },
        ],
        tags: [],
      },
    ]);

    const res2 = applyTypedHazards(engine2, 'zone-a', engine2.world.entities.player, 'on-enter');
    const typoApp = res2.applications.find((a) => a.hazardId === 'typo-bog');
    const combatApp = res2.applications.find((a) => a.hazardId === 'combat-bog');
    expect(typoApp?.skipped.some((s) => s.kind === 'status')).toBe(true);
    expect(hasStatus(engine2.world.entities.player, 'poizoned')).toBe(false);
    expect(combatApp?.applied).toEqual(['status', 'status', 'status']);
    expect(hasStatus(engine2.world.entities.player, COMBAT_STATES.EXPOSED)).toBe(true);
  });

  it('F-cd6c7c6c: applyTypedHazards ignite validates burn:<statusId> against knownStatusIds', () => {
    const engine = createTestEngine({
      modules: [statusCore, createEnvironmentCore()],
      entities: [makeEntity('player')],
      zones: [{ id: 'zone-a', roomId: 'r', name: 'Forge', tags: [], neighbors: [], hazardRefs: ['bad-fire', 'good-fire'] }],
    });

    hazardDefinitionsChannel({ knownStatusIds: ['burning'] }).apply(engine, [
      {
        id: 'bad-fire',
        name: 'Bad Fire',
        trigger: 'on-enter',
        effects: [{ kind: 'ignite', igniteChance: 1 }],
        tags: ['burn:burnng-typo'],
      },
      {
        id: 'good-fire',
        name: 'Good Fire',
        trigger: 'on-enter',
        effects: [{ kind: 'ignite', igniteChance: 1 }],
        tags: ['burn:burning'],
      },
    ]);

    const res = applyTypedHazards(engine, 'zone-a', engine.world.entities.player, 'on-enter');
    const bad = res.applications.find((a) => a.hazardId === 'bad-fire');
    const good = res.applications.find((a) => a.hazardId === 'good-fire');
    expect(bad?.skipped.some((s) => s.kind === 'ignite' && s.reason.includes('burnng-typo'))).toBe(true);
    expect(hasStatus(engine.world.entities.player, 'burnng-typo')).toBe(false);
    expect(good?.applied).toContain('ignite');
    expect(hasStatus(engine.world.entities.player, 'burning')).toBe(true);
  });

  it('F-f6f19bc8: per-engine bindings survive Engine.deserialize() and rebindStore() without cross-instance contamination or reverting to defaults', () => {
    const qA: QuestDefinition = {
      id: 'quest-a',
      name: 'Quest A',
      triggers: [{ event: 'custom.a', effect: { type: 'offer', params: {} } }],
      stages: [{ id: 's1', name: 'S1' }],
    };
    const qB: QuestDefinition = {
      id: 'quest-b',
      name: 'Quest B',
      triggers: [{ event: 'custom.b', effect: { type: 'offer', params: {} } }],
      stages: [{ id: 's1', name: 'S1' }],
    };

    const makeModulesA = () => [
      statusCore,
      traversalCore,
      createCognitionCore({ decay: { baseRate: 0.4, pruneThreshold: 0.2 } }),
      createPerceptionFilter(),
      createEnvironmentCore({
        tickEffects: [{
          id: 'frost-drain',
          condition: (z) => z.tags.includes('cold'),
          apply: (z, w, tick) => {
            setZoneProperty(w, z.id, 'temperature', getZoneProperty(w, z.id, 'temperature') - 2);
            return [{ id: `frost-${tick}`, tick, type: 'environment.frost', payload: { zoneId: z.id } }];
          },
        }],
      }),
      createFactionCognition({ factions: [{ factionId: 'watch', entityIds: ['guard'], cohesion: 0.8 }] }),
      createDistrictCore({
        districts: [{ id: 'd1', name: 'Dock', zoneIds: ['zone-a'], tags: [], controllingFaction: 'watch' }],
        decay: { decayRate: 5, floor: 0 },
      }),
      createCombatCore(),
      createCombatIntent({ statMapping: { attack: 'grit', precision: 'draw', resolve: 'lore' } }),
      createObserverPresentation({
        maxDivergences: 2,
        rules: [{
          id: 'rule-x',
          eventPatterns: ['custom.*'],
          condition: () => true,
          transform: (ev) => ({ ...ev, payload: { ...ev.payload, _subjectiveDescription: 'from-A' } }),
        }],
      }),
      createQuestCore({ gameId: 'shared-w4', quests: [qA] }),
      createEncounterSpawn({
        gameId: 'shared-w4',
        encounters: [{ id: 'enc-a', name: 'Enc A', participants: [{ entityId: 'tpl-a' }] }],
        entityTemplates: [makeEntity('tpl-a', { zoneId: '' })],
        zoneTables: { 'zone-b': ['enc-a'] },
        baseChance: 1,
      }),
      createWorldTick({ runDecayTicks: true }),
    ];

    const engA = createTestEngine({
      modules: makeModulesA(),
      entities: [
        makeEntity('player'),
        makeEntity('guard', {
          type: 'npc',
          faction: 'watch',
          tags: ['npc'],
          ai: { profileId: 'passive', goals: [], fears: [], alertLevel: 0, knowledge: {} },
        }),
      ],
      zones: [
        { id: 'zone-a', roomId: 'r', name: 'Cold Dock', tags: ['cold'], neighbors: ['zone-b'] },
        { id: 'zone-b', roomId: 'r', name: 'Alley', tags: [], neighbors: ['zone-a'] },
      ],
    });
    engA.world.meta.gameId = 'shared-w4';

    // Boot sibling Engine B sharing the SAME gameId ('shared-w4') with different quests/encounters.
    const engB = createTestEngine({
      modules: [
        statusCore,
        traversalCore,
        createQuestCore({ gameId: 'shared-w4', quests: [qB] }),
        createEncounterSpawn({
          gameId: 'shared-w4',
          encounters: [{ id: 'enc-b', name: 'Enc B', participants: [{ entityId: 'tpl-b' }] }],
          entityTemplates: [makeEntity('tpl-b', { zoneId: '' })],
          zoneTables: { 'zone-b': ['enc-b'] },
          baseChance: 1,
        }),
      ],
      entities: [makeEntity('player')],
      zones: makeZones(),
    });
    engB.world.meta.gameId = 'shared-w4';

    // 1. Engine.deserialize() preserves ALL bound configs on Engine A without leaking B's globals!
    const deserializedA = Engine.deserialize(engA.serialize(), { modules: makeModulesA() });
    expect(getQuestDefinitions(deserializedA.world).map((q) => q.id)).toEqual(['quest-a']);
    expect(getCombatIntentConfig(deserializedA.world)?.statMapping?.attack).toBe('grit');

    // Environment tickEffects survived deserialize
    setZoneProperty(deserializedA.world, 'zone-a', 'temperature', 10);
    runEnvironmentTickStep(deserializedA.world, 1);
    expect(getZoneProperty(deserializedA.world, 'zone-a', 'temperature')).toBe(8);

    // District custom decayRate (5, not default 1) survived deserialize
    modifyDistrictMetric(deserializedA.world, 'd1', 'alertPressure', 20);
    processDistrictTick(deserializedA.world);
    expect(getDistrictState(deserializedA.world, 'd1')!.alertPressure).toBe(15);

    // Cognition custom decay (baseRate 0.4, gracePeriod 0) survived deserialize
    const cog = getCognition(deserializedA.world, 'guard');
    setBelief(cog, 'player', 'seen', true, 0.5, 'observed', 0);
    deserializedA.store.state.meta.tick = 1;
    processBeliefDecay(deserializedA.world);
    expect(cog.beliefs).toHaveLength(0);

    // Observer presentation custom rules AND maxDivergences=2 survived deserialize
    for (let i = 0; i < 4; i++) {
      const p = presentForObserver({ id: `ev-${i}`, tick: i, type: 'custom.ping', payload: {} }, 'guard', deserializedA.world);
      expect(p.payload._subjectiveDescription).toBe('from-A');
    }
    expect(getDivergences(deserializedA.world)).toHaveLength(2);

    // Encounter spawn on deserialized A spawns enc-a, NOT sibling enc-b
    deserializedA.submitAction('move', { targetIds: ['zone-b'] });
    const spawnsA = runEncounterSpawnStep(deserializedA);
    expect(spawnsA[0]?.encounterId).toBe('enc-a');

    // World-tick runDecayTicks=true survived deserialize
    modifyDistrictMetric(deserializedA.world, 'd1', 'alertPressure', 20);
    const alertBeforeTick = getDistrictState(deserializedA.world, 'd1')!.alertPressure;
    runWorldTick(deserializedA);
    expect(getDistrictState(deserializedA.world, 'd1')!.alertPressure).toBe(alertBeforeTick - 5);

    // 2. CLI restoreSessionFromSave path (store swap + rebindStore without initAll or absent namespaces)
    engA.world.zones['zone-b'].hazardRefs = ['dock-ice'];
    hazardDefinitionsChannel().apply(engA, [{
      id: 'dock-ice',
      name: 'Dock Ice',
      trigger: 'on-enter',
      effects: [{ kind: 'damage', amount: 4, tickOn: 'turn-end' }],
      tags: [],
    }]);

    const swappedStore = WorldStore.deserialize(engA.store.serialize(), engA.store.events);
    (engA as { store: WorldStore }).store = swappedStore;
    engA.moduleManager.rebindStore(swappedStore);

    // Every WeakMap-backed registry re-binds cleanly via ctx.getWorld() / engineRegistry!
    expect(getQuestDefinitions(engA.world).map((q) => q.id)).toEqual(['quest-a']);
    expect(getCombatIntentConfig(engA.world)?.statMapping?.attack).toBe('grit');
    for (let i = 0; i < 4; i++) {
      presentForObserver({ id: `sw-${i}`, tick: i, type: 'custom.ping', payload: {} }, 'guard', engA.world);
    }
    expect(getDivergences(engA.world)).toHaveLength(2);

    // Hazard registered on engA still fires on the swapped WorldState!
    const hpBeforeSwapMove = engA.world.entities.player.resources.hp;
    engA.submitAction('move', { targetIds: ['zone-b'] });
    const swapSpawns = runEncounterSpawnStep(engA);
    expect(swapSpawns[0]?.encounterId).toBe('enc-a');
    runTypedHazardEntryStep(engA);
    expect(engA.world.entities.player.resources.hp).toBe(hpBeforeSwapMove - 4);
  });
});
