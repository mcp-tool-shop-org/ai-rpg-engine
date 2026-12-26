// starter-bounty-hunter setup smoke tests — identity stamp, ContentPack parity, built-in intent profiles, and isolation.

import { describe, it, expect } from 'vitest';
import { BUILTIN_INTENT_PROFILES, getRegisteredIntentProfiles } from '@ai-rpg-engine/modules';
import { createGame, bountyHunterIntentProfiles } from './setup.js';
import { pack, toContentPack } from './index.js';

describe('starter-bounty-hunter setup', () => {
  it('derives playerId and locationId via applyContentPack identity stamp', () => {
    const engine = createGame(42);
    expect(engine.store.state.playerId).toBe('thief-taker');
    expect(engine.store.state.locationId).toBe('bounty-office');
  });

  it('exports pack and toContentPack uniformly from index.ts', () => {
    expect(pack).toBeDefined();
    expect(toContentPack()).toBe(pack);
    expect(pack.entities?.some((e) => e.id === 'thief-taker' && e.type === 'player')).toBe(true);
    expect(pack.zones?.some((z) => z.id === 'bounty-office')).toBe(true);
  });

  it('registers all BUILTIN_INTENT_PROFILES including passive and follower', () => {
    const engine = createGame(42);
    const registered = getRegisteredIntentProfiles(engine);
    const ids = new Set(registered.map((p) => p.id));
    for (const builtin of BUILTIN_INTENT_PROFILES) {
      expect(ids.has(builtin.id), `missing built-in intent profile: ${builtin.id}`).toBe(true);
    }
    expect(bountyHunterIntentProfiles.map((p) => p.id).sort()).toEqual(BUILTIN_INTENT_PROFILES.map((p) => p.id).sort());
  });

  it('isolates state across separate createGame instances', () => {
    const a = createGame(7);
    const b = createGame(7);
    expect(b.store.state.entities['thief-taker'].resources).not.toBe(
      a.store.state.entities['thief-taker'].resources,
    );
    const startHp = a.store.state.entities['thief-taker'].resources.hp;
    a.store.state.entities['thief-taker'].resources.hp = 0;
    expect(b.store.state.entities['thief-taker'].resources.hp).toBe(startHp);
  });
});
