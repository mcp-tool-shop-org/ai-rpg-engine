import { describe, it, expect } from 'vitest';
import { computeContentHash, type ContentPack } from '@ai-rpg-engine/content-schema/browser';
import {
  bootContentPack,
  getRegisteredStatusIds,
  getTypedHazardsForZone,
  type IntentProfile,
  type ModuleBootContext,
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
});
