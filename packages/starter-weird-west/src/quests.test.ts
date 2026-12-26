// starter-weird-west quest wiring & determinism smoke tests.

import { describe, it, expect } from 'vitest';
import { createGame } from './setup.js';
import { weirdWestQuests, pack } from './content.js';

describe('weird-west quests', () => {
  it('authors non-empty quests with stages and exports them in pack.quests', () => {
    expect(weirdWestQuests.length).toBeGreaterThan(0);
    expect(pack.quests).toEqual(weirdWestQuests);
    for (const q of weirdWestQuests) {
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
