import { describe, it, expect } from 'vitest';
import { Engine, type GameManifest, type EntityState } from '@ai-rpg-engine/core';
import {
  createTraversalCore,
  createCombatCore,
  getReachableExits,
  statusCore,
  createCognitionCore,
  followerProfile,
  getCognition,
  resolveNpcAction,
  checkZoneEntry,
  getTraversableExits,
  createWorldSpawns,
  registerConditionalSpawns,
  runWorldSpawnStep,
  getWorldSpawnsState,
  worldSpawnsChannel,
  runWorldTick,
  createWorldTick,
  type ZoneStateWithEdgeGates,
} from './index.js';
import type { ContentPack } from '@ai-rpg-engine/content-schema/browser';

const MANIFEST: GameManifest = {
  id: 'pillar2-test',
  title: 'Pillar 2 Test',
  version: '1.0.0',
  engineVersion: '4.2.0',
  ruleset: 'test',
  modules: [],
  contentPacks: [],
};

function makeActor(id: string, type: 'player' | 'npc', zoneId: string, extra: Partial<EntityState> = {}): EntityState {
  return {
    id,
    blueprintId: id,
    type,
    name: id,
    tags: [type],
    stats: { vigor: 8, instinct: 12, will: 8 },
    resources: { hp: 25, maxHp: 25, stamina: 10 },
    statuses: [],
    zoneId,
    ...extra,
  };
}

describe('Pillar 2A — unified movement-gate across all 4 movement sites', () => {
  function createGatedWorld() {
    const engine = new Engine({
      manifest: MANIFEST,
      seed: 13,
      modules: [
        statusCore,
        createCognitionCore(),
        createCombatCore({ disengageChance: () => 100 }),
        createTraversalCore({ enforceHazardPassability: true }),
        createWorldTick(),
      ],
    });

    const hub: ZoneStateWithEdgeGates = {
      id: 'hub',
      roomId: 'hub',
      name: 'Hub',
      tags: ['town'],
      neighbors: ['vault', 'courtyard'],
      edgeGates: {
        vault: {
          conditions: [{ type: 'has-item', params: { id: 'vault-key' } }],
          mode: 'hard',
          reason: 'The vault door is sealed without the vault-key.',
        },
        courtyard: {
          conditions: [{ type: 'has-flag', params: { id: 'guard_cleared' } }],
          mode: 'soft',
          reason: 'Patrols are watching the courtyard.',
        },
      },
    };
    const vault: ZoneStateWithEdgeGates = {
      id: 'vault',
      roomId: 'vault',
      name: 'Vault',
      tags: ['indoor'],
      neighbors: ['hub'],
    };
    const courtyard: ZoneStateWithEdgeGates = {
      id: 'courtyard',
      roomId: 'courtyard',
      name: 'Courtyard',
      tags: ['outdoor'],
      neighbors: ['hub'],
    };

    engine.store.addZone(hub);
    engine.store.addZone(vault);
    engine.store.addZone(courtyard);
    engine.store.addEntity(makeActor('player', 'player', 'hub'));
    engine.store.addEntity(
      makeActor('companion', 'npc', 'hub', {
        tags: ['npc', 'companion'],
        ai: { profileId: 'follower', goals: [], fears: [], alertLevel: 0, knowledge: {} },
      }),
    );
    engine.store.addEntity(
      makeActor('bandit', 'npc', 'hub', {
        tags: ['npc', 'enemy'],
        ai: { profileId: 'aggressive', goals: [], fears: [], alertLevel: 50, knowledge: {} },
      }),
    );
    engine.store.state.playerId = 'player';
    engine.store.state.locationId = 'hub';
    return engine;
  }

  it('enforces directed edgeGates in traversal-core (hard refusal + soft warning + unlock)', () => {
    const engine = createGatedWorld();

    // 1. Hard directed edgeGate refuses move without key
    const refused = engine.submitAction('move', { targetIds: ['vault'] });
    expect(refused.some((e) => e.type === 'world.zone.gate.refused')).toBe(true);
    expect(engine.store.state.locationId).toBe('hub');

    // 2. Soft directed edgeGate warns AND permits move
    const warned = engine.submitAction('move', { targetIds: ['courtyard'] });
    expect(warned.some((e) => e.type === 'world.zone.gate.warned')).toBe(true);
    expect(warned.some((e) => e.type === 'world.zone.entered' && e.payload.zoneId === 'courtyard')).toBe(true);
    expect(engine.store.state.locationId).toBe('courtyard');

    // 3. Grant key, return to hub, and hard directed edgeGate now allows entry
    engine.submitAction('move', { targetIds: ['hub'] });
    engine.store.state.entities['player']!.inventory = ['vault-key'];
    const unlocked = engine.submitAction('move', { targetIds: ['vault'] });
    expect(unlocked.some((e) => e.type === 'world.zone.entered' && e.payload.zoneId === 'vault')).toBe(true);
    expect(engine.store.state.locationId).toBe('vault');
  });

  it('enforces directed edgeGates identically in combat-core (getReachableExits/disengage), npc-agency (flee), and cognition-core (followerProfile)', () => {
    const engine = createGatedWorld();
    const world = engine.store.state;
    const hub = world.zones['hub']!;
    const player = world.entities['player']!;
    const bandit = world.entities['bandit']!;
    const companion = world.entities['companion']!;

    // checkZoneEntry + getTraversableExits
    expect(checkZoneEntry(world, 'hub', 'vault', player).allowed).toBe(false);
    expect(getTraversableExits(world, hub, player)).toEqual(['courtyard']);

    // combat-core getReachableExits & disengage never flee into hard-gated vault
    expect(getReachableExits(world, hub, bandit)).toEqual(['courtyard']);
    const disengageEvents = engine.submitActionAs('bandit', 'disengage');
    expect(disengageEvents.some((e) => e.type === 'combat.disengage.success')).toBe(true);
    expect(bandit.zoneId).toBe('courtyard');

    // npc-agency flee chooses courtyard, never hard-gated vault
    bandit.zoneId = 'hub';
    const fleeRes = resolveNpcAction(
      { npcId: 'bandit', verb: 'flee', description: 'scared' },
      world,
    );
    const zoneChange = fleeRes.effects.find((ef) => ef.type === 'zone-change');
    expect(zoneChange?.type === 'zone-change' ? zoneChange.toZoneId : undefined).toBe('courtyard');

    // cognition-core followerProfile will NOT follow player into hard-gated vault without vault-key
    player.zoneId = 'vault';
    world.locationId = 'vault';
    const followerOptsLocked = followerProfile.evaluate(companion, getCognition(world, 'companion'), world);
    expect(followerOptsLocked[0]?.verb).toBe('inspect');

    // Grant vault-key to companion -> followerProfile now steps into vault
    companion.inventory = ['vault-key'];
    const followerOptsOpen = followerProfile.evaluate(companion, getCognition(world, 'companion'), world);
    expect(followerOptsOpen[0]?.verb).toBe('move');
    expect(followerOptsOpen[0]?.targetIds).toEqual(['vault']);
  });
});

describe('Pillar 2B — dynamic conditional spawns (world-spawns)', () => {
  it('materializes conditional entity and hidden/conditional item spawns on zone entry and world tick without double-spawning, while preserving SEED-0', () => {
    const engine = new Engine({
      manifest: MANIFEST,
      seed: 19,
      modules: [statusCore, createTraversalCore(), createWorldSpawns(), createWorldTick()],
    });
    engine.store.addZone({ id: 'camp', roomId: 'camp', name: 'Camp', tags: ['town'], neighbors: ['ruins'] });
    engine.store.addZone({ id: 'ruins', roomId: 'ruins', name: 'Ruins', tags: ['wild'], neighbors: ['camp'] });
    engine.store.addEntity(makeActor('player', 'player', 'camp'));
    engine.store.addEntity(makeActor('ambusher', 'npc', 'ruins'));
    engine.store.state.playerId = 'player';
    engine.store.state.locationId = 'camp';

    // SEED-0 check: registering pack with zero conditional spawns leaves namespace absent
    const plainPack: ContentPack = { schemaVersion: '1.0.0', zones: [], entities: [] };
    registerConditionalSpawns(engine, plainPack);
    expect(getWorldSpawnsState(engine.store.state)).toBeUndefined();

    // Register conditional entity spawn + hidden/conditional item placements
    const condPack: ContentPack = {
      schemaVersion: '1.0.0',
      placements: [
        {
          entityId: 'ambusher',
          zoneId: 'ruins',
          spawnCondition: { type: 'has-flag', params: { id: 'alarm_rung' } },
        },
      ],
      itemPlacements: [
        {
          itemId: 'hidden-sigil',
          zoneId: 'ruins',
          hidden: true,
        } as unknown as NonNullable<ContentPack['itemPlacements']>[number],
        {
          itemId: 'reward-blade',
          entityId: 'player',
          spawnCondition: { type: 'has-flag', params: { id: 'alarm_rung' } },
        } as unknown as NonNullable<ContentPack['itemPlacements']>[number],
      ],
    };
    const report = registerConditionalSpawns(engine, condPack);
    expect(report.pendingEntities).toBe(1);
    expect(report.pendingItems).toBe(2);
    // Ambusher is unplaced until condition holds
    expect(engine.store.state.entities['ambusher']?.zoneId).toBeUndefined();

    // Moving into ruins reveals hidden-sigil immediately via world.zone.entered listener,
    // but ambusher & reward-blade remain pending because alarm_rung is not set.
    engine.submitAction('move', { targetIds: ['ruins'] });
    expect(engine.store.state.entities['player']?.inventory).toContain('hidden-sigil');
    expect(engine.store.state.entities['ambusher']?.zoneId).toBeUndefined();
    expect(engine.store.state.eventLog.some((e) => e.type === 'world.item.revealed' && e.payload.itemId === 'hidden-sigil')).toBe(true);

    // Flip flag and run world tick -> ambusher spawns + reward-blade reveals once
    engine.store.state.globals['alarm_rung'] = true;
    const tickRes = runWorldTick(engine, { log: () => {} });
    expect(tickRes.ok).toBe(true);
    expect(engine.store.state.entities['ambusher']?.zoneId).toBe('ruins');
    expect(engine.store.state.entities['player']?.inventory).toContain('reward-blade');

    const spawnedEvents = engine.store.state.eventLog.filter((e) => e.type === 'world.entity.spawned');
    const revealedEvents = engine.store.state.eventLog.filter((e) => e.type === 'world.item.revealed');
    expect(spawnedEvents).toHaveLength(1);
    expect(revealedEvents).toHaveLength(2);

    // Re-running step or tick never double-spawns or double-grants
    const second = runWorldSpawnStep(engine);
    expect(second.spawnedEntities).toHaveLength(0);
    expect(second.revealedItems).toHaveLength(0);
  });

  it('worldSpawnsChannel().apply() ingests WorldSpawnsModuleState and ContentPack shapes while preserving SEED-0 (F-39a5f3e6)', () => {
    const engine = new Engine({
      manifest: MANIFEST,
      seed: 23,
      modules: [statusCore, createTraversalCore(), createWorldSpawns()],
    });
    engine.store.addZone({ id: 'camp', roomId: 'camp', name: 'Camp', tags: ['town'], neighbors: [] });
    engine.store.addEntity(makeActor('player', 'player', 'camp'));
    engine.store.addEntity(makeActor('scout', 'npc', 'camp'));
    engine.store.state.playerId = 'player';
    engine.store.state.locationId = 'camp';

    const channel = worldSpawnsChannel();

    // SEED-0: empty WorldSpawnsModuleState leaves namespace absent
    const emptyReport = channel.apply(engine, { pendingEntities: [], pendingItems: [] });
    expect(emptyReport.applied).toBe(0);
    expect(emptyReport.errors).toBeUndefined();
    expect(getWorldSpawnsState(engine.store.state)).toBeUndefined();

    // Non-object input reports updated error text
    const badReport = channel.apply(engine, 'invalid');
    expect(badReport.applied).toBe(0);
    expect(badReport.errors?.[0]?.message).toContain('WorldSpawnsModuleState');

    // Valid WorldSpawnsModuleState merges pendingEntities & pendingItems
    const stateReport = channel.apply(engine, {
      pendingEntities: [
        {
          id: 'ent-1',
          entityId: 'scout',
          zoneId: 'camp',
          spawnCondition: { type: 'has-flag', params: { id: 'signal_lit' } },
          spawned: false,
        },
      ],
      pendingItems: [
        {
          id: 'item-1',
          itemId: 'flare',
          entityId: 'player',
          quantity: 2,
          spawnCondition: { type: 'has-flag', params: { id: 'signal_lit' } },
          revealed: false,
        },
      ],
    });
    expect(stateReport.applied).toBe(2);
    expect(stateReport.errors).toBeUndefined();
    expect(getWorldSpawnsState(engine.store.state)?.pendingEntities).toHaveLength(1);
    expect(getWorldSpawnsState(engine.store.state)?.pendingItems).toHaveLength(1);
    // Unspawned entity is removed from initial zone until condition holds
    expect(engine.store.state.entities['scout']?.zoneId).toBeUndefined();

    // Re-applying identical WorldSpawnsModuleState deduplicates cleanly
    const dupReport = channel.apply(engine, {
      pendingEntities: [
        {
          id: 'ent-1',
          entityId: 'scout',
          zoneId: 'camp',
          spawnCondition: { type: 'has-flag', params: { id: 'signal_lit' } },
          spawned: false,
        },
      ],
    });
    expect(dupReport.applied).toBe(0);

    // ContentPack-like shape still works on the same channel
    const packReport = channel.apply(engine, {
      itemPlacements: [
        {
          itemId: 'pack-map',
          zoneId: 'camp',
          hidden: true,
        },
      ],
    });
    expect(packReport.applied).toBe(1);
    expect(getWorldSpawnsState(engine.store.state)?.pendingItems).toHaveLength(2);

    // Flip flag and runWorldSpawnStep -> scout spawns & flare is granted
    engine.store.state.globals['signal_lit'] = true;
    const step = runWorldSpawnStep(engine);
    expect(step.spawnedEntities.map((r) => r.entityId)).toEqual(['scout']);
    expect(step.revealedItems.map((r) => r.itemId)).toContain('flare');
    expect(engine.store.state.entities['scout']?.zoneId).toBe('camp');
    expect(engine.store.state.entities['player']?.inventory).toEqual(['flare', 'flare', 'pack-map']);
  });

  it('accepts and deterministically evaluates random-probability spawn conditions instead of rejecting them with a gate error', () => {
    const makeWorld = (seed: number) => {
      const engine = new Engine({
        manifest: MANIFEST,
        seed,
        modules: [statusCore, createTraversalCore(), createWorldSpawns()],
      });
      engine.store.addZone({ id: 'camp', roomId: 'camp', name: 'Camp', tags: ['town'], neighbors: ['ruins'] });
      engine.store.addZone({ id: 'ruins', roomId: 'ruins', name: 'Ruins', tags: ['wild'], neighbors: ['camp'] });
      engine.store.addEntity(makeActor('player', 'player', 'camp'));
      engine.store.addEntity(makeActor('always-spawn', 'npc', 'ruins'));
      engine.store.addEntity(makeActor('never-spawn', 'npc', 'ruins'));
      engine.store.addEntity(makeActor('maybe-spawn', 'npc', 'ruins'));
      engine.store.state.playerId = 'player';
      engine.store.state.locationId = 'camp';
      return engine;
    };

    const pack: ContentPack = {
      schemaVersion: '1.0.0',
      placements: [
        {
          entityId: 'always-spawn',
          zoneId: 'ruins',
          spawnCondition: { type: 'random-probability', params: { p: 1 } },
        },
        {
          entityId: 'never-spawn',
          zoneId: 'ruins',
          spawnCondition: { type: 'random-probability', params: { p: 0 } },
        },
        {
          entityId: 'maybe-spawn',
          zoneId: 'ruins',
          spawnCondition: { type: 'random-probability', params: { p: 0.5 } },
        },
      ],
      itemPlacements: [
        {
          itemId: 'lucky-charm',
          entityId: 'player',
          spawnCondition: { type: 'random-probability', params: { p: 1 } },
        } as unknown as NonNullable<ContentPack['itemPlacements']>[number],
      ],
    };

    const engineA = makeWorld(42);
    const engineB = makeWorld(42);
    const reportA = registerConditionalSpawns(engineA, pack);
    const reportB = registerConditionalSpawns(engineB, pack);

    // None of the valid random-probability records are dropped.
    expect(reportA.dropped).toHaveLength(0);
    expect(reportA.pendingEntities).toBe(3);
    expect(reportA.pendingItems).toBe(1);
    expect(reportB.dropped).toHaveLength(0);

    // Stepping both same-seed engines yields identical deterministic outcomes.
    const stepA = runWorldSpawnStep(engineA);
    const stepB = runWorldSpawnStep(engineB);
    expect(stepA.spawnedEntities.map((r) => r.entityId)).toEqual(stepB.spawnedEntities.map((r) => r.entityId));
    expect(engineA.store.state.entities['always-spawn']?.zoneId).toBe('ruins');
    expect(engineA.store.state.entities['never-spawn']?.zoneId).toBeUndefined();
    expect(engineA.store.state.entities['player']?.inventory).toContain('lucky-charm');
    expect(engineA.store.state.entities['maybe-spawn']?.zoneId).toBe(
      engineB.store.state.entities['maybe-spawn']?.zoneId,
    );

    // Invalid probability values drop with a spawn-specific parameter error (not a door-gate message),
    // while player-level / party-level remain honestly reported as unevaluable.
    const invalidPack: ContentPack = {
      schemaVersion: '1.0.0',
      placements: [
        {
          entityId: 'always-spawn',
          zoneId: 'ruins',
          spawnCondition: { type: 'random-probability', params: { p: 1.5 } },
        },
        {
          entityId: 'never-spawn',
          zoneId: 'ruins',
          spawnCondition: { type: 'player-level', params: { op: '>=', value: 5 } },
        },
      ],
    };
    const invalidReport = registerConditionalSpawns(makeWorld(7), invalidPack);
    expect(invalidReport.dropped).toHaveLength(2);
    expect(invalidReport.dropped[0]?.detail).toContain('random-probability');
    expect(invalidReport.dropped[0]?.detail).not.toContain('not a lock');
    expect(invalidReport.dropped[1]?.detail).toContain('player-level');
  });
});
