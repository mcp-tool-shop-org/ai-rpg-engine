// starter-zombie setup smoke tests — identity stamp, ContentPack parity, built-in intent profiles, and isolation.

import { describe, it, expect } from 'vitest';
import { BUILTIN_INTENT_PROFILES, getRegisteredIntentProfiles } from '@ai-rpg-engine/modules';
import { createGame, zombieIntentProfiles } from './setup.js';
import { pack, toContentPack } from './index.js';

describe('starter-zombie setup', () => {
  it('derives playerId and locationId via applyContentPack identity stamp', () => {
    const engine = createGame(42);
    expect(engine.store.state.playerId).toBe('survivor');
    expect(engine.store.state.locationId).toBe('safehouse-lobby');
  });

  it('exports pack and toContentPack uniformly from index.ts', () => {
    expect(pack).toBeDefined();
    expect(toContentPack()).toBe(pack);
    expect(pack.entities?.some((e) => e.id === 'survivor' && e.type === 'player')).toBe(true);
    expect(pack.zones?.some((z) => z.id === 'safehouse-lobby')).toBe(true);
  });

  it('registers all BUILTIN_INTENT_PROFILES including passive and follower', () => {
    const engine = createGame(42);
    const registered = getRegisteredIntentProfiles(engine);
    const ids = new Set(registered.map((p) => p.id));
    for (const builtin of BUILTIN_INTENT_PROFILES) {
      expect(ids.has(builtin.id), `missing built-in intent profile: ${builtin.id}`).toBe(true);
    }
    expect(zombieIntentProfiles.map((p) => p.id).sort()).toEqual(BUILTIN_INTENT_PROFILES.map((p) => p.id).sort());
  });

  it('isolates state across separate createGame instances', () => {
    const a = createGame(7);
    const b = createGame(7);
    expect(b.store.state.entities['survivor'].resources).not.toBe(
      a.store.state.entities['survivor'].resources,
    );
    const startHp = a.store.state.entities['survivor'].resources.hp;
    a.store.state.entities['survivor'].resources.hp = 0;
    expect(b.store.state.entities['survivor'].resources.hp).toBe(startHp);
  });
});
