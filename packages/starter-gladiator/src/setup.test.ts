// starter-gladiator setup smoke tests — identity stamp, ContentPack parity, built-in intent profiles, and isolation.

import { describe, it, expect } from 'vitest';
import {
  BUILTIN_INTENT_PROFILES,
  getRegisteredIntentProfiles,
  getAllDistrictIds,
  getDistrictEconomy,
  getBuyableStock,
  getAvailableRecipes,
  BUY_SUPPLY_FLOOR,
} from '@ai-rpg-engine/modules';
import { createGame, gladiatorIntentProfiles } from './setup.js';
import { pack, toContentPack } from './index.js';

describe('starter-gladiator setup', () => {
  it('derives playerId and locationId via applyContentPack identity stamp', () => {
    const engine = createGame(42);
    expect(engine.store.state.playerId).toBe('player');
    expect(engine.store.state.locationId).toBe('holding-cells');
  });

  it('exports pack and toContentPack uniformly from index.ts', () => {
    expect(pack).toBeDefined();
    expect(toContentPack()).toBe(pack);
    expect(pack.entities?.some((e) => e.id === 'player' && e.type === 'player')).toBe(true);
    expect(pack.zones?.some((z) => z.id === 'holding-cells')).toBe(true);
  });

  it('registers all BUILTIN_INTENT_PROFILES including passive and follower', () => {
    const engine = createGame(42);
    const registered = getRegisteredIntentProfiles(engine);
    const ids = new Set(registered.map((p) => p.id));
    for (const builtin of BUILTIN_INTENT_PROFILES) {
      expect(ids.has(builtin.id), `missing built-in intent profile: ${builtin.id}`).toBe(true);
    }
    expect(gladiatorIntentProfiles.map((p) => p.id).sort()).toEqual(BUILTIN_INTENT_PROFILES.map((p) => p.id).sort());
  });

  it('isolates state across separate createGame instances', () => {
    const a = createGame(7);
    const b = createGame(7);
    expect(b.store.state.entities['player'].resources).not.toBe(
      a.store.state.entities['player'].resources,
    );
    const startHp = a.store.state.entities['player'].resources.hp;
    a.store.state.entities['player'].resources.hp = 0;
    expect(b.store.state.entities['player'].resources.hp).toBe(startHp);
  });

  it('wires bare genre "gladiator" across seeded district economies, buyable stock, and recipes (F-a8d8da9d)', () => {
    const engine = createGame(42);
    const districtIds = getAllDistrictIds(engine.world);
    expect(districtIds.length).toBeGreaterThan(0);

    for (const districtId of districtIds) {
      const economy = getDistrictEconomy(engine.world, districtId);
      expect(economy, `missing economy for district ${districtId}`).toBeDefined();
      const stocked = Object.values(economy!.supplies).find((s) => s.level >= BUY_SUPPLY_FLOOR);
      expect(stocked, `no category >= ${BUY_SUPPLY_FLOOR} in ${districtId}`).toBeDefined();
      expect(getBuyableStock(economy!, stocked!.category, 'gladiator').length).toBeGreaterThan(0);
    }

    const recipes = getAvailableRecipes('gladiator');
    expect(recipes.length).toBeGreaterThan(0);
  });
});
