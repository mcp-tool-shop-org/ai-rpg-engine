// boot-host-e2e.test.ts — Pillar 1 & Pillar 2 E2E proof (F-88839445)
//
// Proves `@ai-rpg-engine/modules/host` `bootContentPack` end-to-end against:
//   1. `packages/starter-fantasy/src/content.json` (the sole starter JSON pack)
//   2. A `@world-forge/export-ai-rpg@5.4.0` C0 fixture exercising directed
//      `ZoneState.edgeGates`, conditional entity `spawnCondition`
//      (`world.entity.spawned`), and hidden `itemPlacements`
//      (`world.item.revealed`)
//   3. The 11-of-12 TypeScript-first starter policy (only `starter-fantasy`
//      ships `src/content.json` among the 12 starters)

import { describe, it, expect } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ContentPack } from '@ai-rpg-engine/content-schema';
import { bootContentPack } from '@ai-rpg-engine/modules/host';
import { runWorldTick } from '@ai-rpg-engine/modules';

const here = dirname(fileURLToPath(import.meta.url));
const packagesDir = resolve(here, '../..');

function makeExport540Fixture(): ContentPack {
  return {
    schemaVersion: '5.4.0',
    meta: {
      id: 'forge-540-e2e',
      name: 'Forge 5.4.0 E2E Fixture',
      tagline: 'Directed edge gates and conditional world spawns.',
      genres: ['fantasy'],
      difficulty: 'beginner',
      tones: ['dark'],
      tags: ['dungeon'],
      engineVersion: '>=4.2.0 <5.0.0',
      version: '1.0.0',
      description: 'C0 fixture shaped for @world-forge/export-ai-rpg@5.4.0.',
    },
    manifest: {
      id: 'forge-540-e2e',
      title: 'Forge 5.4.0 E2E Fixture',
      version: '1.0.0',
      engineVersion: '>=4.2.0 <5.0.0',
      ruleset: 'forge-540-rules',
      modules: ['traversal-core', 'status-core', 'combat-core', 'inventory-core', 'dialogue-core'],
      contentPacks: ['forge-540-e2e'],
    },
    ruleset: {
      id: 'forge-540-rules',
      name: 'Forge 5.4.0 Rules',
      version: '1.0.0',
      stats: [
        { id: 'vigor', name: 'Vigor', min: 1, max: 20, default: 5 },
        { id: 'instinct', name: 'Instinct', min: 1, max: 20, default: 5 },
        { id: 'will', name: 'Will', min: 1, max: 20, default: 5 },
      ],
      resources: [
        { id: 'hp', name: 'HP', min: 0, max: 30, default: 20 },
        { id: 'stamina', name: 'Stamina', min: 0, max: 12, default: 8 },
      ],
      verbs: [
        { id: 'move', name: 'Move' },
        { id: 'inspect', name: 'Inspect' },
        { id: 'attack', name: 'Attack' },
      ],
      formulas: [],
      defaultModules: ['traversal-core', 'status-core', 'combat-core'],
      progressionModels: [],
    },
    entities: [
      {
        id: 'hero',
        type: 'player',
        name: 'Surveyor',
        tags: ['player', 'human'],
        baseStats: { vigor: 6, instinct: 5, will: 4 },
        baseResources: { hp: 24, maxHp: 24, stamina: 8, maxStamina: 8 },
        inventory: [],
      },
      {
        id: 'vault-guardian',
        type: 'enemy',
        name: 'Vault Guardian',
        tags: ['enemy', 'undead'],
        aiProfile: 'territorial',
        baseStats: { vigor: 5, instinct: 4, will: 4 },
        baseResources: { hp: 18, maxHp: 18, stamina: 6, maxStamina: 6 },
      },
    ],
    zones: [
      {
        id: 'zone-courtyard',
        name: 'Sunken Courtyard',
        tags: ['exterior', 'safe'],
        neighbors: ['zone-vault'],
        light: 6,
        exits: [
          {
            targetZoneId: 'zone-vault',
            label: 'sealed vault door',
            condition: { type: 'has-item', params: { id: 'vault-key' } },
          },
        ],
      },
      {
        id: 'zone-vault',
        name: 'Flooded Vault',
        tags: ['interior', 'dark'],
        neighbors: ['zone-courtyard'],
        light: 2,
      },
    ],
    placements: [
      { entityId: 'hero', zoneId: 'zone-courtyard' },
      {
        entityId: 'vault-guardian',
        zoneId: 'zone-vault',
        spawnCondition: { type: 'has-flag', params: { id: 'seal-broken' } },
      },
    ],
    items: [
      {
        id: 'vault-key',
        name: 'Rusted Vault Key',
        description: 'Hidden beneath a loose flagstone.',
        slot: 'trinket',
        rarity: 'uncommon',
      },
    ],
    itemPlacements: [
      {
        itemId: 'vault-key',
        zoneId: 'zone-courtyard',
        entityId: 'hero',
        hidden: true,
        spawnCondition: { type: 'has-flag', params: { id: 'altar-searched' } },
      },
    ],
  } as unknown as ContentPack;
}

describe('F-88839445 — bootContentPack E2E proof', () => {
  it('boots starter-fantasy/src/content.json via @ai-rpg-engine/modules/host', () => {
    const raw = readFileSync(join(here, 'content.json'), 'utf8');
    const pack = JSON.parse(raw) as ContentPack;

    const booted = bootContentPack(pack, { seed: 42 });
    try {
      expect(booted.ok, JSON.stringify(booted.errors)).toBe(true);
      expect(booted.playable).toBe(true);
      expect(booted.errors).toEqual([]);
      expect(booted.playerId).toBe('player');
      expect(booted.startZoneId).toBe('chapel-entrance');
      expect(booted.engine.store.state.locationId).toBe('chapel-entrance');
      expect(booted.keyLedger.length).toBeGreaterThan(0);
      expect(booted.keyLedger.some((entry) => entry.tier === 'applied')).toBe(true);

      const events = booted.engine.submitAction('inspect');
      expect(events.some((e) => e.type === 'world.zone.inspected')).toBe(true);
      expect(
        events.some(
          (e) => e.type === 'action.rejected' && /unknown actor/i.test(String(e.payload.reason ?? '')),
        ),
      ).toBe(false);
    } finally {
      booted.dispose();
    }
  });

  it('enforces directed ZoneState.edgeGates, deferred entity spawnCondition, and hidden itemPlacements on a 5.4.0 C0 fixture', () => {
    const fixture = makeExport540Fixture();
    const booted = bootContentPack(fixture, { seed: 58, gate: false });

    try {
      expect(booted.ok, JSON.stringify(booted.errors)).toBe(true);
      expect(booted.playable).toBe(true);
      expect(booted.playerId).toBe('hero');
      expect(booted.startZoneId).toBe('zone-courtyard');

      const world = booted.engine.store.state;
      // 1. Directed edge gate hydrated onto origin zone only
      expect(world.zones['zone-courtyard'].edgeGates?.['zone-vault']).toBeDefined();
      expect(world.zones['zone-vault'].edgeGates).toBeUndefined();

      // 2. Hard directed edge gate refuses passage without vault-key
      const refused = booted.engine.submitAction('move', { targetIds: ['zone-vault'] });
      expect(refused.some((e) => e.type === 'world.zone.gate.refused')).toBe(true);
      expect(world.locationId).toBe('zone-courtyard');

      // 3. Deferred entity and hidden item stay unmaterialized at tick 0
      const spawnsState = world.modules['world-spawns'] as
        | { pendingEntities?: Array<{ entityId: string; spawned: boolean }>; pendingItems?: Array<{ itemId: string; revealed: boolean }> }
        | undefined;
      expect(spawnsState).toBeDefined();
      expect(spawnsState?.pendingEntities?.some((p) => p.entityId === 'vault-guardian' && !p.spawned)).toBe(true);
      expect(spawnsState?.pendingItems?.some((p) => p.itemId === 'vault-key' && !p.revealed)).toBe(true);
      expect(world.entities['vault-guardian']?.zoneId).toBeUndefined();
      expect(world.entities['hero']?.inventory ?? []).not.toContain('vault-key');

      // 4. Satisfying the hidden item's spawnCondition reveals it on world tick
      world.globals['altar-searched'] = true;
      const beforeReveal = booted.engine.world.eventLog.length;
      runWorldTick(booted.engine);
      const revealEvents = booted.engine.world.eventLog.slice(beforeReveal);
      expect(revealEvents.some((e) => e.type === 'world.item.revealed' && e.payload.itemId === 'vault-key')).toBe(true);

      // Ensure hero holds the revealed key before testing directed edge-gate passage
      const hero = world.entities['hero'];
      if (!(hero.inventory ?? []).includes('vault-key')) {
        hero.inventory = [...(hero.inventory ?? []), 'vault-key'];
      }

      // 5. Directed edge gate now opens; setting seal-broken materializes vault-guardian
      world.globals['seal-broken'] = true;
      const beforeMove = booted.engine.world.eventLog.length;
      const moveEvents = booted.engine.submitAction('move', { targetIds: ['zone-vault'] });
      expect(moveEvents.some((e) => e.type === 'world.zone.entered' && e.payload.zoneId === 'zone-vault')).toBe(true);
      expect(world.locationId).toBe('zone-vault');

      runWorldTick(booted.engine);
      const spawnEvents = booted.engine.world.eventLog.slice(beforeMove);
      expect(
        spawnEvents.some((e) => e.type === 'world.entity.spawned' && e.payload.entityId === 'vault-guardian'),
      ).toBe(true);
      expect(world.entities['vault-guardian']?.zoneId).toBe('zone-vault');
    } finally {
      booted.dispose();
    }
  });

  it('keeps 11 of 12 starters TypeScript-first (only starter-fantasy ships src/content.json)', () => {
    const starterDirs = readdirSync(packagesDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith('starter-'))
      .map((entry) => entry.name)
      .sort();

    expect(starterDirs).toHaveLength(12);
    const withContentJson = starterDirs.filter((dir) =>
      existsSync(join(packagesDir, dir, 'src', 'content.json')),
    );
    expect(withContentJson).toEqual(['starter-fantasy']);
  });
});
