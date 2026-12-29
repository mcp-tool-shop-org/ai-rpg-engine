import { describe, it, expect } from 'vitest';
import { computeContentHash, type ContentPack } from '@ai-rpg-engine/content-schema/browser';
import {
  bootContentPack,
  getRegisteredStatusIds,
  getTypedHazardsForZone,
  getWorldSpawnsState,
  runWorldSpawnStep,
  type IntentProfile,
  type ModuleBootContext,
  type ZoneStateWithEdgeGates,
} from './index.js';

function makePlayablePack(overrides: Partial<ContentPack> = {}): ContentPack {
  return {
    schemaVersion: '1.0.0',
    zones: [
      { id: 'square', name: 'Market Square', tags: ['town'], neighbors: ['alley'] },
      { id: 'alley', name: 'Back Alley', tags: ['urban'], neighbors: ['square'] },
    ],
    entities: [
      {
        id: 'hero',
        name: 'Avery',
        type: 'player',
        tags: ['human', 'player'],
        baseStats: { vigor: 8, instinct: 7, will: 6 },
        baseResources: { hp: 24, stamina: 12 },
      },
      {
        id: 'guard',
        name: 'Watchman',
        type: 'npc',
        tags: ['npc', 'guard'],
        baseStats: { vigor: 6, instinct: 5, will: 5 },
        baseResources: { hp: 16 },
        aiProfile: 'cautious',
      },
    ],
    placements: [
      { entityId: 'hero', zoneId: 'square' },
      { entityId: 'guard', zoneId: 'alley' },
    ],
    statuses: [
      { id: 'pack-custom-chill', name: 'Chilled', tags: ['cold', 'debuff'], stacking: 'replace' },
    ],
    ...overrides,
  };
}

describe('Pillar 1 — bootContentPack (@ai-rpg-engine/modules/host)', () => {
  it('boots a ContentPack into a playable engine, wires BUILTIN_INTENT_PROFILES, emits initial zone entry, and returns a 4-tier keyLedger', () => {
    const pack = makePlayablePack();
    const res = bootContentPack(pack, { seed: 42 });
    try {
      expect(res.ok).toBe(true);
      expect(res.playable).toBe(true);
      expect(res.playerId).toBe('hero');
      expect(res.startZoneId).toBe('square');
      expect(res.engine.store.state.entities['guard']?.ai?.profileId).toBe('cautious');

      // Initial world.zone.entered emitted
      const entered = res.engine.store.state.eventLog.find((e) => e.type === 'world.zone.entered');
      expect(entered).toBeDefined();
      expect(entered?.payload.zoneId).toBe('square');

      // 4-tier keyLedger covers top-level pack keys
      const byKey = new Map(res.keyLedger.map((k) => [k.key, k]));
      expect(byKey.get('zones')?.tier).toBe('applied');
      expect(byKey.get('entities')?.tier).toBe('applied');
      expect(byKey.get('statuses')?.tier).toBe('session-lifted');
      expect(byKey.get('schemaVersion')?.tier).toBe('evaluated-not-mapped');

      // Player can immediately submit real actions
      const moveEvents = res.engine.submitAction('move', { targetIds: ['alley'] });
      expect(moveEvents.some((e) => e.type === 'world.zone.entered' && e.payload.zoneId === 'alley')).toBe(true);
    } finally {
      res.dispose();
    }
  });

  it('synthesizes player and startZone from playerTemplate and spawnPoints when omitted from entities[]', () => {
    const pack = makePlayablePack({
      entities: [],
      placements: [],
    });
    (pack as unknown as Record<string, unknown>).playerTemplate = {
      id: 'courier',
      name: 'Salt Courier',
      stats: { vigor: 9, instinct: 8, will: 7 },
      resources: { hp: 30, maxHp: 30 },
    };
    (pack as unknown as Record<string, unknown>).spawnPoints = [
      { id: 'sp-1', zoneId: 'alley', isDefault: true },
    ];

    const res = bootContentPack(pack, { seed: 7 });
    try {
      expect(res.ok).toBe(true);
      expect(res.playable).toBe(true);
      expect(res.playerId).toBe('courier');
      expect(res.startZoneId).toBe('alley');
      expect(res.engine.store.state.entities['courier']?.name).toBe('Salt Courier');
      expect(res.engine.store.state.locationId).toBe('alley');
    } finally {
      res.dispose();
    }
  });

  it('verifies manifest.contentHash against pristine pack BEFORE hydration and fails closed on tampering', () => {
    const cleanPack = makePlayablePack();
    const validHash = computeContentHash(cleanPack);
    const tamperedPack = makePlayablePack({
      zones: [
        { id: 'square', name: 'Tampered Square', tags: ['town'], neighbors: ['alley'] },
        { id: 'alley', name: 'Back Alley', tags: ['urban'], neighbors: ['square'] },
      ],
    });
    const manifest = {
      id: 'hash-test',
      title: 'Hash Test',
      version: '1.0.0',
      engineVersion: '4.2.0',
      ruleset: 'default',
      modules: [] as string[],
      contentPacks: ['hash-test'],
      contentHash: validHash,
    };

    const res = bootContentPack(tamperedPack, { manifest, seed: 11 });
    try {
      expect(res.ok).toBe(false);
      expect(res.playable).toBe(false);
      expect(res.gateResult?.ok).toBe(false);
      expect(res.errors.length).toBeGreaterThan(0);
      // Pre-hydration refusal means zero zones were hydrated into engine.store.state
      expect(Object.keys(res.engine.store.state.zones)).toHaveLength(0);
    } finally {
      res.dispose();
    }
  });

  it('passes ModuleBootContext to moduleFactory and supports custom IntentProfiles + dispose() cleanup', () => {
    let seenCtx: ModuleBootContext | undefined;
    const customProfile: IntentProfile = {
      id: 'sentinel-custom',
      evaluate: () => [{ verb: 'inspect', priority: 50, reason: 'custom sentinel' }],
    };
    const pack = makePlayablePack({
      entities: [
        {
          id: 'hero',
          name: 'Avery',
          type: 'player',
          tags: ['player'],
          baseStats: { vigor: 8, instinct: 7, will: 6 },
          baseResources: { hp: 20 },
        },
        {
          id: 'sentry',
          name: 'Sentry',
          type: 'npc',
          tags: ['npc'],
          baseStats: { vigor: 6, instinct: 6, will: 6 },
          baseResources: { hp: 15 },
          aiProfile: 'sentinel-custom',
        },
      ],
      placements: [
        { entityId: 'hero', zoneId: 'square' },
        { entityId: 'sentry', zoneId: 'square' },
      ],
      hazardDefinitions: [
        {
          id: 'bog-gas',
          name: 'Bog Gas',
          trigger: 'on-enter',
          passable: 'yes',
          effects: [{ kind: 'damage', amount: 2, tickOn: 'turn-start' }],
        },
      ],
      zones: [
        { id: 'square', name: 'Square', tags: ['town'], neighbors: ['alley'], hazardRefs: ['bog-gas'] },
        { id: 'alley', name: 'Alley', tags: ['town'], neighbors: ['square'] },
      ],
    });

    const res = bootContentPack(pack, {
      profiles: [customProfile],
      moduleFactory: (ctx) => {
        seenCtx = ctx;
        return [
          {
            id: 'custom-hook-module',
            version: '1.0.0',
            register() {},
          },
        ];
      },
    });

    expect(res.playable).toBe(true);
    expect(seenCtx?.playerId).toBe('hero');
    expect(seenCtx?.combatStack).toBeDefined();
    expect(res.engine.store.state.entities['sentry']?.ai?.profileId).toBe('sentinel-custom');
    expect(getRegisteredStatusIds()).toContain('pack-custom-chill');
    expect(getTypedHazardsForZone(res.engine.store.state, 'square').length).toBe(1);

    res.dispose();

    // Scoped status & hazard registries cleaned up on dispose()
    expect(getRegisteredStatusIds()).not.toContain('pack-custom-chill');
    expect(getTypedHazardsForZone(res.engine.store.state, 'square')).toHaveLength(0);
  });

  it('skips manifest-only gate checks when no manifest is authored (F-978ed738)', () => {
    const packWithoutManifest = makePlayablePack();
    const res = bootContentPack(packWithoutManifest, {
      seed: 13,
      gate: { engineVersion: '4.1.1' },
    });
    try {
      expect(res.ok).toBe(true);
      expect(res.playable).toBe(true);
      expect(res.gateResult?.ok).toBe(true);
      expect(
        res.gateResult?.checks.find((c) => c.check === 'engine-version')?.skipped,
      ).toBe('no manifest supplied to check against');
      expect(
        res.gateResult?.checks.find((c) => c.check === 'key-allowlist')?.ok,
      ).toBe(true);
    } finally {
      res.dispose();
    }
  });

  it('6015fe44: bootContentPack stages hidden entity-container items with zoneId ONCE and grants them to inventory exactly ONCE on reveal', () => {
    const pack = makePlayablePack({
      entities: [
        {
          id: 'hero',
          name: 'Avery',
          type: 'player',
          tags: ['human', 'player'],
          baseStats: { vigor: 8, instinct: 7, will: 6 },
          baseResources: { hp: 24, stamina: 12 },
        },
        {
          id: 'altar-chest',
          name: 'Altar Chest',
          type: 'npc',
          tags: ['container'],
          baseStats: { vigor: 1, instinct: 1, will: 1 },
          baseResources: { hp: 10 },
        },
      ],
      placements: [
        { entityId: 'hero', zoneId: 'square' },
        { entityId: 'altar-chest', zoneId: 'alley' },
      ],
      items: [{ id: 'item-secret-relic', name: 'Secret Relic' }],
      itemPlacements: [
        {
          itemId: 'item-secret-relic',
          entityId: 'altar-chest',
          zoneId: 'alley',
          hidden: true,
        },
      ],
    });

    const res = bootContentPack(pack, { seed: 31 });
    try {
      expect(res.ok, JSON.stringify(res.errors)).toBe(true);
      expect(res.playable).toBe(true);

      // Exactly ONE staged pending item (not duplicated across intake.ts + registerConditionalSpawns)
      const spawns = getWorldSpawnsState(res.engine.store.state);
      expect(spawns?.pendingItems).toHaveLength(1);
      expect(spawns?.pendingItems[0]).toMatchObject({
        itemId: 'item-secret-relic',
        entityId: 'altar-chest',
        zoneId: 'alley',
        hidden: true,
        revealed: false,
      });
      // Not revealed while player starts in 'square'
      expect(res.engine.store.state.entities['altar-chest']?.inventory ?? []).toEqual([]);

      // Moving into 'alley' reveals the hidden item ONCE
      const moveEvents = res.engine.submitAction('move', { targetIds: ['alley'] });
      expect(moveEvents.some((e) => e.type === 'world.zone.entered' && e.payload.zoneId === 'alley')).toBe(true);
      expect(res.engine.store.state.entities['altar-chest']?.inventory).toEqual(['item-secret-relic']);
      expect(spawns?.pendingItems[0]?.revealed).toBe(true);

      // Subsequent runWorldSpawnStep calls never grant a second copy
      const step = runWorldSpawnStep(res.engine, { enteredZoneId: 'alley', actorId: 'hero' });
      expect(step.revealedItems).toHaveLength(0);
      expect(res.engine.store.state.entities['altar-chest']?.inventory).toEqual(['item-secret-relic']);
      expect(
        res.engine.store.state.eventLog.filter((e) => e.type === 'world.item.revealed'),
      ).toHaveLength(1);
    } finally {
      res.dispose();
    }
  });

  it('15766e51: bootContentPack accepts optionalModules as advisory when absent, activates via moduleRegistry when supplied, and rejects required phantoms', () => {
    const basePack = makePlayablePack({
      items: [{ id: 'iron-sword', name: 'Iron Sword', slot: 'weapon', rarity: 'common' }],
    });
    const hash = computeContentHash(basePack);
    const manifestWithOptional = {
      id: 'opt-test',
      title: 'Optional Module Test',
      version: '1.0.0',
      engineVersion: '>=4.0.0 <5.0.0',
      ruleset: 'default',
      modules: ['combat-core', 'traversal-core'],
      optionalModules: ['equipment-core'],
      contentPacks: ['opt-test'],
      contentHash: hash,
    };

    // 1. Bare bootContentPack accepts optional equipment-core with an advisory
    const bare = bootContentPack(basePack, { manifest: manifestWithOptional, seed: 17 });
    try {
      expect(bare.ok, JSON.stringify(bare.errors)).toBe(true);
      expect(bare.playable).toBe(true);
      expect(bare.gateResult?.ok).toBe(true);
      expect(
        bare.gateResult?.advisories.some(
          (a) => a.code === 'OPTIONAL_MODULE_UNREGISTERED' && a.message.includes('equipment-core'),
        ),
      ).toBe(true);
      expect(bare.warnings.some((w) => w.includes('equipment-core'))).toBe(true);
    } finally {
      bare.dispose();
    }

    // 2. Supplying moduleRegistry activates optional module and clears the advisory
    const wired = bootContentPack(basePack, {
      manifest: manifestWithOptional,
      seed: 17,
      moduleRegistry: {
        'equipment-core': () => ({
          id: 'equipment-core',
          version: '0.1.0',
          register() {},
        }),
      },
    });
    try {
      expect(wired.ok, JSON.stringify(wired.errors)).toBe(true);
      expect(wired.engine.moduleManager.getModules().map((m) => m.id)).toContain('equipment-core');
      expect(wired.gateResult?.advisories).toEqual([]);
      expect(wired.warnings.some((w) => w.includes('equipment-core'))).toBe(false);
    } finally {
      wired.dispose();
    }

    // 3. Required phantom module in manifest.modules still fails closed
    const phantom = bootContentPack(basePack, {
      manifest: {
        ...manifestWithOptional,
        modules: ['combat-core', 'movement-core'],
      },
      seed: 17,
    });
    try {
      expect(phantom.ok).toBe(false);
      expect(phantom.playable).toBe(false);
      expect(phantom.gateResult?.ok).toBe(false);
      expect(phantom.gateResult?.report).toContain('movement-core');
    } finally {
      phantom.dispose();
    }
  });

  it('ad7d3059: bootContentPack deduplicates dual forward gates and keeps explicit open reverse exits traversable without leaked conditions', () => {
    const pack = makePlayablePack({
      zones: [
        {
          id: 'surface-yard',
          name: 'Surface Yard',
          tags: ['outdoor'],
          neighbors: ['under-vault'],
          exits: [
            {
              targetZoneId: 'under-vault',
              condition: { type: 'has-item', params: { id: 'rope' } },
              mode: 'hard',
              reason: 'You need a rope to climb down.',
            },
          ],
        },
        {
          id: 'under-vault',
          name: 'Under Vault',
          tags: ['indoor'],
          neighbors: ['surface-yard'],
          exits: [{ targetZoneId: 'surface-yard' }],
        },
      ],
      connections: [
        {
          fromZoneId: 'surface-yard',
          toZoneId: 'under-vault',
          bidirectional: true,
          condition: { type: 'has-item', params: { id: 'rope' } },
          mode: 'hard',
          reason: 'You need a rope to climb down.',
        },
      ],
      items: [{ id: 'rope', name: 'Hempen Rope' }],
      placements: [
        { entityId: 'hero', zoneId: 'surface-yard' },
        { entityId: 'guard', zoneId: 'under-vault' },
      ],
    });

    const res = bootContentPack(pack, { seed: 29 });
    try {
      expect(res.ok, JSON.stringify(res.errors)).toBe(true);
      const yard = res.engine.store.state.zones['surface-yard'] as ZoneStateWithEdgeGates;
      const vault = res.engine.store.state.zones['under-vault'] as ZoneStateWithEdgeGates;

      // Forward condition hydrated ONCE (not duplicated)
      expect(yard.edgeGates?.['under-vault']?.conditions).toEqual([
        { type: 'has-item', params: { id: 'rope' } },
      ]);
      // Explicit open reverse exit has NO leaked edgeGate
      expect(vault.edgeGates).toBeUndefined();

      // Forward move blocked without rope
      const blocked = res.engine.submitAction('move', { targetIds: ['under-vault'] });
      expect(blocked.some((e) => e.type === 'world.zone.gate.refused')).toBe(true);
      expect(res.engine.store.state.locationId).toBe('surface-yard');

      // Grant rope -> enter under-vault
      res.engine.store.state.entities['hero']!.inventory = ['rope'];
      const entered = res.engine.submitAction('move', { targetIds: ['under-vault'] });
      expect(entered.some((e) => e.type === 'world.zone.entered' && e.payload.zoneId === 'under-vault')).toBe(true);

      // Drop rope inside under-vault -> open return exit back to surface-yard still works!
      res.engine.store.state.entities['hero']!.inventory = [];
      const returned = res.engine.submitAction('move', { targetIds: ['surface-yard'] });
      expect(returned.some((e) => e.type === 'world.zone.entered' && e.payload.zoneId === 'surface-yard')).toBe(true);
      expect(res.engine.store.state.locationId).toBe('surface-yard');
    } finally {
      res.dispose();
    }
  });
});
