/**
 * Property-based & ReDoS regression fuzz tests for @ai-rpg-engine/modules quest-core.
 * Exercises stripTerminal under adversarial whitespace/punctuation strings,
 * structural once-guards, and deterministic quest event streams.
 */
import { describe, it, expect, afterEach } from 'vitest';
import fc from 'fast-check';
import { Engine } from '@ai-rpg-engine/core';
import type { EntityState, GameManifest } from '@ai-rpg-engine/core';
import type { QuestDefinition } from '@ai-rpg-engine/content-schema';
import { createQuestCore, unregisterQuestContent } from './quest-core.js';
import { createProgressionCore } from './progression-core.js';

const FUZZ_GAME_ID = 'quest-core-fuzz-test';

function makeEntity(id: string, type: string, tags: string[], zoneId: string): EntityState {
  return {
    id,
    blueprintId: id,
    type,
    name: id,
    tags,
    stats: {},
    resources: { hp: 10 },
    statuses: [],
    inventory: [],
    zoneId,
  };
}

function makeEngine(quests: QuestDefinition[], seed: number): Engine {
  const manifest: GameManifest = {
    id: FUZZ_GAME_ID,
    title: 'Quest Fuzz',
    version: '0.0.1',
    engineVersion: '0.1.0',
    ruleset: 'test-minimal',
    modules: [],
    contentPacks: [],
  };
  const engine = new Engine({
    manifest,
    seed,
    modules: [createProgressionCore(), createQuestCore({ gameId: FUZZ_GAME_ID, quests })],
  });
  engine.store.addEntity(makeEntity('hero', 'player', ['player'], 'start'));
  engine.store.state.playerId = 'hero';
  engine.store.state.locationId = 'start';
  return engine;
}

describe('quest-core property-based & ReDoS fuzz suite', () => {
  afterEach(() => {
    unregisterQuestContent(FUZZ_GAME_ID);
  });

  it('stripTerminal strips trailing whitespace and [.!?] in linear time on adversarial inputs', () => {
    const adversarial = [
      `${'\t'.repeat(30_000)}alpha`,
      `beta${'\t'.repeat(30_000)}.!?`,
      `${' '.repeat(30_000)}gamma${'!?. '.repeat(2_000)}`,
      '\t\n .!?\u00a0'.repeat(4_000),
    ];

    const start = performance.now();
    for (const desc of adversarial) {
      unregisterQuestContent(FUZZ_GAME_ID);
      const quest: QuestDefinition = {
        id: 'redos-quest',
        name: 'ReDoS Test',
        triggers: [{ event: 'quest.trigger', effect: { type: 'offer', params: {} } }],
        stages: [{ id: 's1', name: 'Stage One', description: desc }],
      };
      const engine = makeEngine([quest], 1);
      engine.store.emitEvent('quest.trigger', {}, { actorId: 'hero' });
      const offered = engine.store.state.eventLog.find((e) => e.type === 'quest.offered');
      expect(offered).toBeDefined();
      const stageDesc = String(offered!.payload.stageDescription ?? '');
      expect(stageDesc).not.toMatch(/[\s.!?]$/u);
    }
    expect(performance.now() - start).toBeLessThan(500);
  });

  it('never leaves trailing whitespace or [.!?] on stageDescription and enforces offer once-guard', () => {
    fc.assert(
      fc.property(
        fc.string({ maxLength: 120 }),
        fc.stringMatching(/^[a-zA-Z0-9 .!?]{1,40}$/),
        fc.integer({ min: 1, max: 5 }),
        fc.integer({ min: 1, max: 10_000 }),
        (rawDesc, suffix, repeatOffers, seed) => {
          unregisterQuestContent(FUZZ_GAME_ID);
          const description = `${rawDesc}${suffix}`;
          const quest: QuestDefinition = {
            id: 'prop-quest',
            name: 'Prop Quest',
            triggers: [{ event: 'quest.trigger', effect: { type: 'offer', params: {} } }],
            stages: [
              {
                id: 's1',
                name: 'Fallback Name',
                description,
                triggers: [{ event: 'quest.step', effect: { type: 'advance', params: {} } }],
              },
            ],
          };
          const engine = makeEngine([quest], seed);
          for (let i = 0; i < repeatOffers; i++) {
            engine.store.emitEvent('quest.trigger', {}, { actorId: 'hero' });
          }
          const offeredEvents = engine.store.state.eventLog.filter((e) => e.type === 'quest.offered');
          expect(offeredEvents).toHaveLength(1);
          const stageDesc = String(offeredEvents[0].payload.stageDescription ?? '');
          expect(stageDesc).not.toMatch(/[\s.!?]$/u);
        },
      ),
      { numRuns: 50 },
    );
  });

  it('identical seeds and event sequences produce identical quest states', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 100_000 }),
        fc.integer({ min: 1, max: 5 }),
        fc.array(fc.constantFrom('quest.trigger', 'quest.progress', 'quest.noop'), { maxLength: 10 }),
        (seed, targetCount, events) => {
          const quest: QuestDefinition = {
            id: 'det-quest',
            name: 'Deterministic Quest',
            triggers: [{ event: 'quest.trigger', effect: { type: 'offer', params: {} } }],
            stages: [
              {
                id: 's1',
                name: 'Stage',
                triggers: [{ event: 'quest.progress', effect: { type: 'progress', params: { count: targetCount } } }],
              },
            ],
          };

          const runOnce = () => {
            unregisterQuestContent(FUZZ_GAME_ID);
            const engine = makeEngine([quest], seed);
            for (const ev of events) {
              engine.store.emitEvent(ev, {}, { actorId: 'hero' });
            }
            return JSON.stringify(engine.store.state.quests);
          };

          expect(runOnce()).toBe(runOnce());
        },
      ),
      { numRuns: 40 },
    );
  });
});
