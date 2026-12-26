// intent-profiles.test.ts — hostile entities resolve to real built-in intent profiles.

import { describe, it, expect } from 'vitest';
import { selectIntent, BUILTIN_INTENT_PROFILES } from '@ai-rpg-engine/modules';
import type { CognitionState } from '@ai-rpg-engine/modules';
import type { EntityState, WorldState } from '@ai-rpg-engine/core';
import { createGame, bountyHunterIntentProfiles } from './setup.js';

const BUILTIN_PROFILE_IDS = BUILTIN_INTENT_PROFILES.map((p) => p.id);

function hostilesOf(world: WorldState): EntityState[] {
  return Object.values(world.entities).filter(
    (e) => e.type === 'enemy' || e.tags.includes('enemy'),
  );
}

function combatCognition(world: WorldState, aboutId: string): CognitionState {
  return {
    beliefs: [{
      subject: aboutId,
      key: 'hostile',
      value: true,
      confidence: 1,
      source: 'observed',
      tick: world.meta.tick,
    }],
    memories: [],
    currentIntent: null,
    morale: 80,
    suspicion: 60,
  };
}

describe('starter-bounty-hunter — intent profile wiring', () => {
  it('provides all built-in intent profiles to cognition', () => {
    expect(bountyHunterIntentProfiles.length).toBeGreaterThanOrEqual(BUILTIN_PROFILE_IDS.length);
    const provided = new Set(bountyHunterIntentProfiles.map((p) => p.id));
    for (const id of BUILTIN_PROFILE_IDS) {
      expect(provided.has(id), `missing built-in profile ${id}`).toBe(true);
    }
  });

  it('every hostile entity declares a profileId that resolves to a provided profile', () => {
    const engine = createGame(7);
    const hostiles = hostilesOf(engine.world);
    expect(hostiles.length).toBeGreaterThan(0);

    const provided = new Set(bountyHunterIntentProfiles.map((p) => p.id));
    for (const hostile of hostiles) {
      expect(hostile.ai?.profileId, `${hostile.id} must declare ai.profileId`).toBeTruthy();
      expect(
        provided.has(hostile.ai!.profileId),
        `${hostile.id} declares "${hostile.ai!.profileId}" — not provided to cognition`,
      ).toBe(true);
    }
  });

  it('resolved profiles produce intents when a hostile encounters an intruder', () => {
    const engine = createGame(7);
    const world = engine.world;
    const playerId = world.playerId;
    const player = world.entities[playerId];
    expect(player).toBeDefined();

    for (const hostile of hostilesOf(world)) {
      const profile = bountyHunterIntentProfiles.find((p) => p.id === hostile.ai?.profileId);
      expect(profile).toBeDefined();
      player!.zoneId = hostile.zoneId;
      const cognition = combatCognition(world, playerId);
      const options = profile!.evaluate(hostile, cognition, world);
      expect(options.length, `${hostile.id} (${profile!.id}) produced no intent options`).toBeGreaterThan(0);
      expect(selectIntent(hostile, cognition, world, profile!)).not.toBeNull();
    }
  });
});
