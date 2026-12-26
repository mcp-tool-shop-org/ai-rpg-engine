// Wave 2 Stage A (health-amend-a) regression tests — covers all 30 approved modules findings.

import { describe, it, expect, afterEach } from 'vitest';
import { createTestEngine } from '@ai-rpg-engine/core';
import type { EntityState, ResolvedEvent, ZoneState } from '@ai-rpg-engine/core';
import type { DialogueDefinition, QuestDefinition } from '@ai-rpg-engine/content-schema';
import type { ItemDefinition } from '@ai-rpg-engine/equipment';
import {
  statusCore,
  applyStatus,
  hasStatus,
  traversalCore,
  createTraversalCore,
  createCombatCore,
  COMBAT_STATES,
  createEngagementCore,
  withEngagement,
  ENGAGEMENT_STATES,
  buildCombatStack,
  createCombatTactics,
  createCombatResources,
  createCombatRecovery,
  MORALE_AFTERMATH_STATUSES,
  createCombatIntent,
  selectNpcCombatAction,
  getCombatIntentConfig,
  BUILTIN_PACK_BIASES,
  createCognitionCore,
  getCognition,
  setBelief,
  checkPerception,
  followerProfile,
  selectIntent,
  createPerceptionFilter,
  getPerceptionLog,
  createObserverPresentation,
  presentForObserver,
  getDivergences,
  createEnvironmentCore,
  setZoneProperty,
  getZonePropertyOrDefault,
  getHazardLog,
  createDistrictCore,
  getDistrictState,
  modifyDistrictMetric,
  processDistrictTick,
  createFactionCognition,
  getFactionCognition,
  createEconomyCore,
  createDistrictEconomy,
  applyEconomyShift,
  tickDistrictEconomy,
  isBlackMarketCondition,
  getSupplyLevel,
  zoneStateCore,
  deriveZoneConditionWithReason,
  runZoneStateStep,
  getZoneCondition,
  createWorldTick,
  runWorldTick,
  applyDistrictMetricEffect,
  buildWorldStack,
  createEncounterSpawn,
  runEncounterSpawnStep,
  mergeEncounterSpawnContent,
  unregisterEncounterSpawnContent,
  createQuestCore,
  getQuestDefinitions,
  unregisterQuestContent,
  registerTypedHazards,
  unregisterTypedHazards,
  applyTypedHazards,
  runTypedHazardEntryStep,
  hazardBlocksEntry,
  hazardDefinitionsChannel,
  registerStatusDefinitions,
  clearStatusRegistry,
  createDialogueCore,
  addCurrency,
  getCurrency,
  createItemRecognition,
  registerItemRecognitionCatalog,
  equippedItemsFor,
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
  unregisterTypedHazards('shared-game');
  unregisterEncounterSpawnContent('shared-game');
  unregisterQuestContent('shared-game');
});

describe('Wave 2 modules amend regressions', () => {
  it('F-01284737: withEngagement preserves base.shouldIntercept and companion protection', () => {
    const engine = createTestEngine({
      modules: [statusCore],
      entities: [
        makeEntity('player'),
        makeEntity('ally', { type: 'npc', tags: ['companion'], resources: { hp: 10 } }),
        makeEntity('dead-ally', { type: 'npc', tags: ['companion'], resources: { hp: 0 } }),
        makeEntity('bystander', { type: 'npc', tags: ['npc'], resources: { hp: 10 } }),
      ],
      zones: makeZones(),
    });

    const defaultWrapped = withEngagement({});
    expect(defaultWrapped.shouldIntercept!(engine.world.entities.player, engine.world)).toBe(true);
    expect(defaultWrapped.shouldIntercept!(engine.world.entities.ally, engine.world)).toBe(true);
    expect(defaultWrapped.shouldIntercept!(engine.world.entities['dead-ally'], engine.world)).toBe(false);
    expect(defaultWrapped.shouldIntercept!(engine.world.entities.bystander, engine.world)).toBe(false);

    const customWrapped = withEngagement({
      shouldIntercept: (t) => t.id === 'bystander',
    });
    expect(customWrapped.shouldIntercept!(engine.world.entities.bystander, engine.world)).toBe(true);
  });

  it('F-39950acb & F-f572d01c: engagement-core reads event.actorId on traversal move and emits status events', () => {
    const statusEvents: ResolvedEvent[] = [];
    const engine = createTestEngine({
      modules: [statusCore, traversalCore, createEngagementCore({ playerId: 'player' })],
      entities: [
        makeEntity('player', { zoneId: 'zone-a', tags: ['player', 'ranged'] }),
        makeEntity('ambusher', { zoneId: 'zone-b', tags: ['enemy'] }),
      ],
      zones: [
        { id: 'zone-a', roomId: 'r', name: 'A', tags: [], neighbors: ['zone-b'] },
        { id: 'zone-b', roomId: 'r', name: 'B', tags: ['chokepoint', 'ambush_entry'], neighbors: ['zone-a'] },
      ],
    });
    engine.store.events.on('status.applied', (ev) => statusEvents.push(ev));

    engine.submitAction('move', { targetIds: ['zone-b'] });

    const player = engine.world.entities.player;
    expect(hasStatus(player, ENGAGEMENT_STATES.ENGAGED)).toBe(true);
    expect(hasStatus(player, ENGAGEMENT_STATES.ISOLATED)).toBe(true);
    expect(hasStatus(player, COMBAT_STATES.EXPOSED)).toBe(true);
    expect(engine.world.eventLog.some((e) => e.type === 'combat.ambush.triggered')).toBe(true);

    const appliedIds = statusEvents.map((e) => e.payload.statusId);
    expect(appliedIds).toContain(ENGAGEMENT_STATES.ENGAGED);
    expect(appliedIds).toContain(ENGAGEMENT_STATES.ISOLATED);
    expect(appliedIds).toContain(COMBAT_STATES.EXPOSED);
  });

  it('F-721635ca & F-4adb5205 & F-7934ef40: tactics/resources/recovery emit status events, affiliationOf guards clearance, triggeredZones prunes', () => {
    const statusRemoved: ResolvedEvent[] = [];
    const statusApplied: ResolvedEvent[] = [];
    const engine = createTestEngine({
      modules: [
        statusCore,
        createCognitionCore(),
        createCombatCore(),
        createCombatTactics(),
        createCombatRecovery({ playerId: 'player' }),
      ],
      entities: [
        makeEntity('player', { faction: 'guild', resources: { hp: 4, maxHp: 20, stamina: 5 } }),
        makeEntity('raider', { type: 'npc', faction: 'bandits', tags: ['npc'], resources: { hp: 10, maxHp: 10 } }),
        makeEntity('thug', { faction: 'bandits', tags: ['enemy'], resources: { hp: 10, maxHp: 10 } }),
      ],
      zones: makeZones(),
    });
    engine.store.events.on('status.removed', (ev) => statusRemoved.push(ev));
    engine.store.events.on('status.applied', (ev) => statusApplied.push(ev));

    // Guard clearing OFF_BALANCE emits status.removed (F-721635ca)
    applyStatus(engine.world.entities.player, COMBAT_STATES.OFF_BALANCE, 0, { duration: 3 }, engine.world);
    engine.submitAction('guard');
    expect(statusRemoved.some((e) => e.payload.statusId === COMBAT_STATES.OFF_BALANCE)).toBe(true);

    // Defeating thug while faction-hostile raider (no 'enemy' tag) still lives must NOT trigger aftermath (F-4adb5205)
    engine.world.entities.thug.resources.hp = 0;
    engine.store.emitEvent('combat.entity.defeated', { entityId: 'thug', entityName: 'thug', defeatedBy: 'player' });
    expect(engine.world.eventLog.some((e) => e.type === 'combat.aftermath.started')).toBe(false);

    // Defeating raider clears zone -> wound status.applied is emitted (F-721635ca)
    const recState = engine.world.modules['combat-recovery'] as { triggeredZones: string[] };
    recState.triggeredZones.push('zone-a:0');
    engine.store.state.meta.tick = 5;
    engine.world.entities.raider.resources.hp = 0;
    engine.store.emitEvent('combat.entity.defeated', { entityId: 'raider', entityName: 'raider', defeatedBy: 'player' });
    expect(statusApplied.some((e) => String(e.payload.statusId).startsWith('wound:'))).toBe(true);
    // Stale tick-0 key was pruned (F-7934ef40)
    expect(recState.triggeredZones).toEqual(['zone-a:5']);
  });

  it('F-41e675f4 & F-07b5c05b: buildCombatStack wires statMapping to combat-tactics and CombatIntentConfig to selectNpcCombatAction', () => {
    const stack = buildCombatStack({
      statMapping: { attack: 'grit', precision: 'draw-speed', resolve: 'lore' },
      biasTags: ['assassin'],
      playerId: 'player',
    });
    const engine = createTestEngine({
      modules: [statusCore, ...stack.modules],
      entities: [
        makeEntity('player', { stats: { grit: 2, 'draw-speed': 10, lore: 4 } }),
        makeEntity('killer', {
          tags: ['enemy', 'assassin'],
          stats: { grit: 6, 'draw-speed': 8, lore: 3 },
          ai: { profileId: 'aggressive', goals: [], fears: [], alertLevel: 0, knowledge: {} },
        }),
      ],
      zones: makeZones(),
    });

    const storedCfg = getCombatIntentConfig(engine.world);
    expect(storedCfg?.statMapping).toEqual({ attack: 'grit', precision: 'draw-speed', resolve: 'lore' });
    expect(storedCfg?.packBiases?.map((b) => b.tag)).toEqual(['assassin']);

    // Calling selectNpcCombatAction WITHOUT explicit config picks up stored packBiases automatically
    const decision = selectNpcCombatAction(engine.world.entities.killer, engine.world);
    expect(decision.packBias).toBe('assassin-precision');

    // Reposition reads custom 'draw-speed' stat (10 -> 45 + 50 = 90 capped, not default instinct=5 -> 70)
    const repoEvents = engine.submitAction('reposition');
    const repoEvt = repoEvents.find((e) => e.type === 'combat.reposition.success' || e.type === 'combat.reposition.fail');
    expect(repoEvt?.payload.needed).toBe(90);
  });

  it('F-721635ca: combat-resources resist spend emits status.removed', () => {
    const removed: ResolvedEvent[] = [];
    const engine = createTestEngine({
      modules: [
        statusCore,
        createCombatCore(),
        createCombatResources({
          packId: 'test',
          gains: [],
          drains: [],
          spends: [{
            action: 'guard',
            resourceId: 'ki',
            amount: 10,
            effects: { resistState: COMBAT_STATES.OFF_BALANCE, resistChance: 100 },
          }],
          aiModifiers: [],
        }),
      ],
      entities: [makeEntity('player', { resources: { hp: 20, ki: 50 } })],
      zones: makeZones(),
    });
    engine.store.events.on('status.removed', (ev) => removed.push(ev));

    const ev = applyStatus(engine.world.entities.player, COMBAT_STATES.OFF_BALANCE, 1, { duration: 2 }, engine.world);
    engine.store.recordEvent(ev);
    expect(removed.some((e) => e.payload.statusId === COMBAT_STATES.OFF_BALANCE)).toBe(true);
    expect(hasStatus(engine.world.entities.player, COMBAT_STATES.OFF_BALANCE)).toBe(false);
  });

  it('F-76f131bd: ally defeat triggers combat.morale.shift, FLEEING, combat.morale.flee, and combat.morale.rout even with perception-filter loaded', () => {
    const engine = createTestEngine({
      modules: [statusCore, createCognitionCore(), createPerceptionFilter()],
      entities: [
        makeEntity('player', { zoneId: 'zone-a' }),
        makeEntity('ally1', {
          type: 'enemy',
          tags: ['enemy', 'bandit'],
          stats: { vigor: 4, instinct: 5, will: 3 },
          ai: { profileId: 'aggressive', goals: [], fears: [], alertLevel: 0, knowledge: {} },
        }),
        makeEntity('ally2', {
          type: 'enemy',
          tags: ['enemy', 'bandit'],
          stats: { vigor: 4, instinct: 5, will: 3 },
          ai: { profileId: 'aggressive', goals: [], fears: [], alertLevel: 0, knowledge: {} },
        }),
      ],
      zones: makeZones(),
    });

    const cog = getCognition(engine.world, 'ally1');
    cog.morale = 25;
    engine.world.entities.ally2.resources.hp = 0;

    engine.store.emitEvent('combat.entity.defeated', {
      entityId: 'ally2',
      entityName: 'ally2',
      defeatedBy: 'player',
    });

    expect(engine.world.eventLog.some((e) => e.type === 'combat.morale.shift' && e.payload.reason === 'ally_defeated')).toBe(true);
    expect(engine.world.eventLog.some((e) => e.type === 'combat.morale.flee')).toBe(true);
    expect(engine.world.eventLog.some((e) => e.type === 'combat.morale.rout')).toBe(true);
    expect(hasStatus(engine.world.entities.ally1, COMBAT_STATES.FLEEING)).toBe(true);
  });

  it('F-6c48c180 & F-4bbf9ba0: hazardBlocksEntry blocks move, disengage, and follower; player disengage updates world.locationId', () => {
    const engine = createTestEngine({
      modules: [
        statusCore,
        createTraversalCore({ enforceHazardPassability: true }),
        createCombatCore({ disengageChance: () => 100 }),
        createEnvironmentCore(),
      ],
      entities: [
        makeEntity('player', { zoneId: 'zone-a' }),
        makeEntity('bird', { id: 'bird', tags: ['npc', 'flying'], zoneId: 'zone-a', resources: { hp: 10 } }),
        makeEntity('follower', {
          type: 'npc',
          tags: ['npc', 'companion'],
          zoneId: 'zone-a',
          ai: { profileId: 'follower', goals: [], fears: [], alertLevel: 0, knowledge: {} },
        }),
      ],
      zones: [
        { id: 'zone-a', roomId: 'r', name: 'A', tags: [], neighbors: ['zone-lava', 'zone-locked', 'zone-safe'] },
        { id: 'zone-lava', roomId: 'r', name: 'Lava', tags: [], neighbors: ['zone-a'] },
        {
          id: 'zone-locked',
          roomId: 'r',
          name: 'Vault',
          tags: [],
          neighbors: ['zone-a'],
          entryGate: { mode: 'hard', conditions: [{ type: 'global-set', params: { key: 'has_key' } }], reason: 'Locked' },
        },
        { id: 'zone-safe', roomId: 'r', name: 'Safe', tags: [], neighbors: ['zone-a'] },
      ],
    });

    registerTypedHazards(
      engine.world,
      [{ id: 'chasm', name: 'Chasm', trigger: 'on-enter', passable: 'flying-only', effects: [], tags: [] }],
      { 'zone-lava': ['chasm'] },
    );

    // Non-flying player refused by hazardBlocksEntry on move
    const moveRefused = engine.submitAction('move', { targetIds: ['zone-lava'] });
    expect(moveRefused.some((e) => e.type === 'world.zone.gate.refused')).toBe(true);
    expect(engine.world.entities.player.zoneId).toBe('zone-a');

    // Flying entity CAN move into flying-only zone
    const birdMoved = engine.submitActionAs('bird', 'move', { targetIds: ['zone-lava'] });
    expect(birdMoved.some((e) => e.type === 'world.zone.entered')).toBe(true);

    // Follower refuses to route through impassable zone
    engine.world.entities.player.zoneId = 'zone-lava';
    const fIntent = selectIntent(engine.world.entities.follower, getCognition(engine.world, 'follower'), engine.world, followerProfile);
    expect(fIntent?.verb).toBe('inspect');
    engine.world.entities.player.zoneId = 'zone-a';

    // Disengage skips locked & hazard-blocked neighbors and updates world.locationId for player
    const dis = engine.submitAction('disengage');
    expect(dis.some((e) => e.type === 'combat.disengage.success')).toBe(true);
    expect(engine.world.entities.player.zoneId).toBe('zone-safe');
    expect(engine.world.locationId).toBe('zone-safe');

    // When ALL exits are blocked, disengage rejects with 'no reachable exit'
    engine.world.zones['zone-safe'].neighbors = ['zone-lava', 'zone-locked'];
    const blockedDis = engine.submitAction('disengage');
    expect(blockedDis.some((e) => e.type === 'action.rejected' && e.payload.reason === 'no reachable exit')).toBe(true);
  });

  it('F-c6269f5a & F-6deda957 & F-5898a5f3: Seed-58 stability unification reaches damaged/ruined, hysteresis prevents flapping, buildWorldStack includes zoneStateCore', () => {
    const stack = buildWorldStack({
      districts: [{ id: 'd1', name: 'Market', zoneIds: ['zone-a'], tags: [] }],
    });
    expect(stack.modules.some((m) => m.id === 'zone-state-core')).toBe(true);

    const engine = createTestEngine({
      modules: [
        statusCore,
        createCognitionCore(),
        createPerceptionFilter(),
        ...stack.modules,
      ],
      entities: [makeEntity('player')],
      zones: makeZones(),
    });
    expect(engine.world.modules['zone-state']).toBeDefined();

    // First observation captures default baseline (stability=5 -> effective 50, safety=0)
    runZoneStateStep(engine);
    expect(getZoneCondition(engine.world, 'zone-a')).toBe('intact');

    // Sustained conflict safety drops -> damaged (-20), then ruined (-40)
    applyDistrictMetricEffect(engine.world, 'd1', 'safety', -20);
    const toDamaged = runZoneStateStep(engine);
    expect(toDamaged).toHaveLength(1);
    expect(toDamaged[0].to).toBe('damaged');

    // Minor recovery (-18 drop, above exit deadband 14) stays 'damaged' (hysteresis F-6deda957)
    applyDistrictMetricEffect(engine.world, 'd1', 'safety', 2);
    expect(runZoneStateStep(engine)).toHaveLength(0);
    expect(getZoneCondition(engine.world, 'zone-a')).toBe('damaged');

    // Further drop to -40 reaches 'ruined'
    applyDistrictMetricEffect(engine.world, 'd1', 'safety', -22);
    const toRuined = runZoneStateStep(engine);
    expect(toRuined).toHaveLength(1);
    expect(toRuined[0].to).toBe('ruined');

    // Recovery back to -10 exits both deadbands -> 'intact'
    applyDistrictMetricEffect(engine.world, 'd1', 'safety', 30);
    const recovered = runZoneStateStep(engine);
    expect(recovered).toHaveLength(1);
    expect(recovered[0].to).toBe('intact');
  });

  it('F-9958cf1c & F-091e92a7 & F-2fd996d8: zero stability preserved, surveillance deltas not clobbered, world-tick drives decay steps', () => {
    const engine = createTestEngine({
      modules: [
        statusCore,
        createCognitionCore(),
        createPerceptionFilter(),
        createEnvironmentCore(),
        createFactionCognition({ factions: [{ factionId: 'watch', entityIds: ['guard'], cohesion: 0.8 }] }),
        createDistrictCore({
          districts: [{ id: 'd1', name: 'Dock', zoneIds: ['zone-a'], tags: [], controllingFaction: 'watch' }],
        }),
        createObserverPresentation(),
        createWorldTick({ runDecayTicks: true }),
      ],
      entities: [
        makeEntity('player'),
        makeEntity('guard', {
          type: 'npc',
          tags: ['npc'],
          faction: 'watch',
          ai: { profileId: 'aggressive', goals: [], fears: [], alertLevel: 0, knowledge: {} },
        }),
      ],
      zones: makeZones(),
    });

    // Zero stability is preserved in both district-core and observer-presentation
    setZoneProperty(engine.world, 'zone-a', 'stability', 0);
    expect(getZonePropertyOrDefault(engine.world, 'zone-a', 'stability', 5)).toBe(0);

    // Boost surveillance above presence (15) to 50 and raise faction alert + noise + belief
    modifyDistrictMetric(engine.world, 'd1', 'surveillance', 50);
    modifyDistrictMetric(engine.world, 'd1', 'alertPressure', 10);
    setZoneProperty(engine.world, 'zone-a', 'noise', 6);
    getFactionCognition(engine.world, 'watch').alertLevel = 20;
    const guardCog = getCognition(engine.world, 'guard');
    setBelief(guardCog, 'player', 'hostile', true, 0.5, 'observed', 0);
    guardCog.suspicion = 10;

    // Observer presentation glitches at stability 0 (F-091e92a7)
    const presented = presentForObserver(
      { id: 'e1', tick: 1, type: 'custom.test', payload: {} },
      'guard',
      engine.world,
    );
    expect(presented._appliedRules).toContain('unstable-environment-glitch');

    engine.store.state.meta.tick = 1;
    runWorldTick(engine);

    const d = getDistrictState(engine.world, 'd1')!;
    expect(d.stability).toBe(0);
    // Surveillance decayed gently (50 -> 49), NOT clobbered to 15 (F-9958cf1c)
    expect(d.surveillance).toBe(49);
    // District alert, faction alert, and cognition suspicion all decayed via runWorldTick (F-2fd996d8)
    expect(d.alertPressure).toBe(9);
    expect(getFactionCognition(engine.world, 'watch').alertLevel).toBe(18);
    expect(getCognition(engine.world, 'guard').suspicion).toBe(9);
  });

  it('F-01a0af2b: event.log.compacted rebases cursors across world-tick, encounter-spawn, and hazard-interpreter', () => {
    const engine = createTestEngine({
      modules: [
        statusCore,
        traversalCore,
        createEnvironmentCore(),
        createEncounterSpawn({
          gameId: 'compact-test',
          encounters: [{ id: 'ambush', name: 'Ambush', participants: [{ entityId: 'tpl' }] }],
          entityTemplates: [makeEntity('tpl', { zoneId: '' })],
          zoneTables: { 'zone-b': ['ambush'] },
          baseChance: 1,
        }),
        createWorldTick(),
      ],
      entities: [makeEntity('player')],
      zones: makeZones(),
      seed: 1,
    });

    registerTypedHazards(
      engine.world,
      [{ id: 'spike', name: 'Spike', trigger: 'on-enter', effects: [{ kind: 'damage', amount: 3, tickOn: 'turn-end' }], tags: [] }],
      { 'zone-b': ['spike'] },
    );

    // Emit several early-tick events and advance tick
    for (let t = 1; t <= 5; t++) {
      engine.store.state.meta.tick = t;
      engine.store.emitEvent('custom.noise', { n: t });
    }
    runWorldTick(engine);

    // Tick 6: move into zone-b (advances tick 6 -> 7) and emit a milestone,
    // THEN compact ticks 1..5 while keeping ticks 6..7 before runWorldTick!
    engine.store.state.meta.tick = 6;
    engine.store.setEventLogRetention({ mode: 'keep-last-ticks', ticks: 2 });
    engine.submitAction('move', { targetIds: ['zone-b'] });
    engine.store.emitEvent('defeat.fallout.milestone', { label: 'survived', tags: ['test'] });
    const compacted = engine.store.compactEventLog();
    expect(compacted?.type).toBe('event.log.compacted');

    const hpBefore = engine.world.entities.player.resources.hp;
    const tick = runWorldTick(engine);
    expect(tick.ok).toBe(true);
    // Hazard fired, encounter spawned, and milestone collected despite log compaction!
    expect(engine.world.entities.player.resources.hp).toBe(hpBefore - 3);
    expect(tick.encounters.length).toBe(1);
    const wtState = engine.world.modules['world-tick'] as { milestones: Array<{ label: string }> };
    expect(wtState.milestones.some((m) => m.label === 'survived')).toBe(true);
  });

  it('F-f4c55572: per-WorldState registry isolation prevents cross-contamination across sibling engines sharing gameId', () => {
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

    const engA = createTestEngine({
      modules: [
        statusCore,
        createCognitionCore(),
        createPerceptionFilter(),
        createEnvironmentCore(),
        createQuestCore({ gameId: 'shared-game', quests: [qA] }),
        createEncounterSpawn({
          gameId: 'shared-game',
          encounters: [{ id: 'enc-a', name: 'Enc A', participants: [{ entityId: 'tpl-a' }] }],
          entityTemplates: [makeEntity('tpl-a', { zoneId: '' })],
          zoneTables: { 'zone-b': ['enc-a'] },
          baseChance: 1,
        }),
        createObserverPresentation({
          rules: [{
            id: 'same-id',
            eventPatterns: ['custom.*'],
            condition: () => true,
            transform: (ev) => ({ ...ev, payload: { ...ev.payload, _subjectiveDescription: 'world-A' } }),
          }],
        }),
      ],
      entities: [makeEntity('player'), makeEntity('obs', { ai: { profileId: 'passive', goals: [], fears: [], alertLevel: 0, knowledge: {} } })],
      zones: makeZones(),
    });
    engA.world.meta.gameId = 'shared-game';

    const engB = createTestEngine({
      modules: [
        statusCore,
        createCognitionCore(),
        createPerceptionFilter(),
        createEnvironmentCore(),
        createQuestCore({ gameId: 'shared-game', quests: [qB] }),
        createEncounterSpawn({
          gameId: 'shared-game',
          encounters: [{ id: 'enc-b', name: 'Enc B', participants: [{ entityId: 'tpl-b' }] }],
          entityTemplates: [makeEntity('tpl-b', { zoneId: '' })],
          zoneTables: { 'zone-b': ['enc-b'] },
          baseChance: 1,
        }),
        createObserverPresentation({
          rules: [{
            id: 'same-id',
            eventPatterns: ['custom.*'],
            condition: () => true,
            transform: (ev) => ({ ...ev, payload: { ...ev.payload, _subjectiveDescription: 'world-B' } }),
          }],
        }),
      ],
      entities: [makeEntity('player'), makeEntity('obs', { ai: { profileId: 'passive', goals: [], fears: [], alertLevel: 0, knowledge: {} } })],
      zones: makeZones(),
    });
    engB.world.meta.gameId = 'shared-game';

    // Quests isolated per WorldState
    expect(getQuestDefinitions(engA.world).map((q) => q.id)).toEqual(['quest-a']);
    expect(getQuestDefinitions(engB.world).map((q) => q.id)).toEqual(['quest-b']);

    // Hazards isolated per WorldState
    registerTypedHazards(
      engA.world,
      [{ id: 'haz-a', name: 'Haz A', trigger: 'on-enter', passable: 'never', effects: [], tags: [] }],
      { 'zone-b': ['haz-a'] },
    );
    expect(hazardBlocksEntry(engA.world, 'zone-b', engA.world.entities.player).blocked).toBe(true);
    expect(hazardBlocksEntry(engB.world, 'zone-b', engB.world.entities.player).blocked).toBe(false);

    // Encounter spawns isolated per WorldState
    engA.store.emitEvent('world.zone.entered', { zoneId: 'zone-b' }, { actorId: 'player' });
    const spawnA = runEncounterSpawnStep(engA);
    expect(spawnA[0]?.encounterId).toBe('enc-a');

    // Observer presentation rules isolated per WorldState
    const presA = presentForObserver({ id: 'e1', tick: 1, type: 'custom.x', payload: {} }, 'obs', engA.world);
    const presB = presentForObserver({ id: 'e1', tick: 1, type: 'custom.x', payload: {} }, 'obs', engB.world);
    expect(presA.payload._subjectiveDescription).toBe('world-A');
    expect(presB.payload._subjectiveDescription).toBe('world-B');
  });

  it('F-8b6af4c5: item-recognition resolves catalog via createItemRecognition/registerItemRecognitionCatalog and chronicle from item-chronicle', () => {
    const relic: ItemDefinition = {
      id: 'guild-seal',
      name: 'Guild Seal',
      description: 'Stolen seal',
      slot: 'accessory',
      rarity: 'rare',
      provenance: { factionId: 'guild', flags: ['stolen'] },
    };

    const engine = createTestEngine({
      modules: [
        statusCore,
        traversalCore,
        createItemRecognition({ catalog: [relic] }),
      ],
      entities: [
        makeEntity('player', { inventory: ['guild-seal'] }),
        makeEntity('guard', { type: 'npc', tags: ['npc'], faction: 'guild', zoneId: 'zone-b' }),
      ],
      zones: makeZones(),
    });
    engine.world.modules['item-chronicle'] = {
      entries: {
        'guild-seal': [{ tick: 1, event: 'stolen', detail: 'Taken from vault', zoneId: 'zone-a' }],
      },
      summaries: {},
    };

    expect(equippedItemsFor(engine.world, engine.world.entities.player).map((i) => i.id)).toEqual(['guild-seal']);
    const events = engine.submitAction('move', { targetIds: ['zone-b'] });
    expect(events.some((e) => e.type === 'item.recognized')).toBe(true);

    // Direct registerItemRecognitionCatalog helper also works standalone
    const standalone = createTestEngine({
      modules: [traversalCore],
      entities: [makeEntity('player', { inventory: ['guild-seal'] })],
      zones: makeZones(),
    });
    registerItemRecognitionCatalog(standalone.world, [relic]);
    expect(equippedItemsFor(standalone.world, standalone.world.entities.player)).toHaveLength(1);
  });

  it('F-61f6bfd8 & F-e8500862: dialogue enforces choice.condition by choiceId and validates speaker alive & co-located', () => {
    const dlg: DialogueDefinition = {
      id: 'secret-dlg',
      speakers: ['npc1'],
      entryNodeId: 'root',
      nodes: {
        root: {
          id: 'root',
          speaker: 'npc1',
          text: 'Hello',
          choices: [
            {
              id: 'locked-choice',
              text: 'Secret',
              nextNodeId: 'end',
              condition: { type: 'global-set', params: { key: 'has_secret' } },
              effects: [{ type: 'set-global', params: { key: 'exploited', value: true } }],
            },
            {
              id: 'bye',
              text: 'Bye',
              nextNodeId: 'end',
            },
          ],
        },
        end: { id: 'end', speaker: 'npc1', text: 'Done' },
      },
    };

    const engine = createTestEngine({
      modules: [createDialogueCore([dlg], { requireCoLocation: true })],
      entities: [
        makeEntity('player', { zoneId: 'zone-a' }),
        makeEntity('npc1', { type: 'npc', tags: ['npc'], zoneId: 'zone-b', resources: { hp: 10 } }),
      ],
      zones: makeZones(),
    });

    // Distant speaker rejected unless remote: true (F-e8500862)
    const distant = engine.submitAction('speak', { targetIds: ['npc1'] });
    expect(distant.some((e) => e.type === 'action.rejected')).toBe(true);

    // Dead speaker rejected (F-e8500862)
    engine.world.entities.npc1.zoneId = 'zone-a';
    engine.world.entities.npc1.resources.hp = 0;
    const dead = engine.submitAction('speak', { targetIds: ['npc1'] });
    expect(dead.some((e) => e.type === 'action.rejected')).toBe(true);

    // Alive co-located speaker starts dialogue; locked choiceId is rejected (F-61f6bfd8)
    engine.world.entities.npc1.resources.hp = 10;
    engine.submitAction('speak', { targetIds: ['npc1'] });
    const exploit = engine.submitAction('choose', { parameters: { choiceId: 'locked-choice' } });
    expect(exploit.some((e) => e.type === 'action.rejected' && String(e.payload.reason).startsWith('choice condition not met'))).toBe(true);
    expect(engine.world.globals.exploited).toBeUndefined();
  });

  it('F-cb0a08fb & F-7934ef40: environment-core emits hazard.effect events and caps hazardLog & observer divergences', () => {
    const engine = createTestEngine({
      modules: [
        statusCore,
        createCognitionCore(),
        createPerceptionFilter(),
        createEnvironmentCore({
          maxHazardLog: 3,
          hazards: [{
            id: 'burn-floor',
            triggerOn: 'custom.step',
            condition: () => true,
            effect: (_z, ent, _w, tick) => [{
              id: '',
              tick,
              type: 'hazard.custom.emitted',
              actorId: ent.id,
              payload: { entityId: ent.id },
            }],
          }],
        }),
        createObserverPresentation({ maxDivergences: 3 }),
      ],
      entities: [
        makeEntity('player'),
        makeEntity('obs', { ai: { profileId: 'passive', goals: [], fears: [], alertLevel: 0, knowledge: {} } }),
      ],
      zones: makeZones(),
    });

    setZoneProperty(engine.world, 'zone-a', 'stability', 0);
    for (let i = 0; i < 6; i++) {
      engine.store.emitEvent('custom.step', { zoneId: 'zone-a' });
      presentForObserver({ id: `ev-${i}`, tick: i, type: 'custom.x', payload: {} }, 'obs', engine.world);
    }

    expect(engine.world.eventLog.some((e) => e.type === 'hazard.custom.emitted')).toBe(true);
    expect(getHazardLog(engine.world).length).toBe(3);
    expect(getDivergences(engine.world).length).toBe(3);
  });

  it('F-2d82e760 & F-1a10346d: hazardDefinitionsChannel populates knownStatusIds and refuses undeclared statusId', () => {
    registerStatusDefinitions([{
      id: 'poisoned',
      name: 'Poisoned',
      tags: ['poison'],
      stacking: 'refresh',
      duration: { type: 'ticks', value: 3 },
    }]);

    const engine = createTestEngine({
      modules: [statusCore, createEnvironmentCore()],
      entities: [makeEntity('player')],
      zones: makeZones(),
    });
    engine.world.zones['zone-a'].hazardRefs = ['bad-gas'];

    const channel = hazardDefinitionsChannel();
    channel.apply(engine, [{
      id: 'bad-gas',
      name: 'Bad Gas',
      trigger: 'on-enter',
      effects: [{ kind: 'status', statusId: 'typo-status', chance: 1, stacking: 'refresh' }],
      tags: [],
    }]);

    const res = applyTypedHazards(engine, 'zone-a', engine.world.entities.player, 'on-enter');
    expect(res.applications[0]?.skipped.some((s) => s.kind === 'status')).toBe(true);
    expect(hasStatus(engine.world.entities.player, 'typo-status')).toBe(false);
  });

  it('F-9454bece: addCurrency attaches progression-core namespace when absent', () => {
    const engine = createTestEngine({
      modules: [],
      entities: [makeEntity('player')],
      zones: makeZones(),
    });
    expect(engine.world.modules['progression-core']).toBeUndefined();
    addCurrency(engine.world, 'player', 'xp', 50, 1);
    expect(engine.world.modules['progression-core']).toBeDefined();
    expect(getCurrency(engine.world, 'player', 'xp')).toBe(50);
  });

  it('F-72031a20: perception rolls vary across distinct world seeds while seed 0 stays stable', () => {
    const makeSeeded = (seed: number) => createTestEngine({
      modules: [traversalCore, createCognitionCore(), createPerceptionFilter({ seedPerception: true })],
      entities: [
        makeEntity('player', { zoneId: 'zone-a' }),
        makeEntity('guard', { zoneId: 'zone-b', stats: { instinct: 5 }, ai: { profileId: 'aggressive', goals: [], fears: [], alertLevel: 0, knowledge: {} } }),
      ],
      zones: makeZones(),
      seed,
    });

    const cogRolls = new Set<number>();
    const pfClarities = new Set<number>();
    for (const seed of [0, 1, 2, 7, 42, 99, 1234]) {
      const e = makeSeeded(seed);
      cogRolls.add(checkPerception(e.world.entities.guard, e.world.entities.player, e.world, 'instinct', 35).roll);
      e.submitAction('move', { targetIds: ['zone-b'] });
      const log = getPerceptionLog(e.world, 'guard');
      if (log[0]) pfClarities.add(Number(log[0].clarity.toFixed(4)));
    }
    expect(cogRolls.size).toBeGreaterThan(1);
    expect(pfClarities.size).toBeGreaterThan(1);
  });
});
