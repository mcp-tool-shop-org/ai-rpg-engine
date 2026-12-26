// starter-bounty-hunter quest wiring & determinism smoke tests.

import { describe, it, expect } from 'vitest';
import { createGame } from './setup.js';
import { bountyHunterQuests, pack } from './content.js';

describe('bounty-hunter quests', () => {
  it('authors non-empty quests with stages and exports them in pack.quests', () => {
    expect(bountyHunterQuests.length).toBeGreaterThan(0);
    expect(pack.quests).toEqual(bountyHunterQuests);
    for (const q of bountyHunterQuests) {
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
