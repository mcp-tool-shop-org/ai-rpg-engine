// starter-pirate quest wiring & determinism smoke tests.

import { describe, it, expect } from 'vitest';
import { createGame } from './setup.js';
import { pirateQuests, pack } from './content.js';

describe('pirate quests', () => {
  it('authors non-empty quests with stages and exports them in pack.quests', () => {
    expect(pirateQuests.length).toBeGreaterThan(0);
    expect(pack.quests).toEqual(pirateQuests);
    for (const q of pirateQuests) {
      expect(q.id).toBeTruthy();
      expect(q.stages.length).toBeGreaterThan(0);
    }
  });

  it('boots cleanly with quest-core initialized and serializes deterministically', () => {
    const a = createGame(71);
    const b = createGame(71);
    expect(a.world.quests).toBeDefined();
    expect(b.world.quests).toBeDefined();
    expect(a.serialize()).toBe(b.serialize());
  });
});
