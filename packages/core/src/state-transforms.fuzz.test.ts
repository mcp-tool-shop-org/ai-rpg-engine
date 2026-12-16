/**
 * Property-based fuzz tests for @ai-rpg-engine/core state transforms:
 * canonicalizeForHash, stateHash, SeededRNG, and Engine save/load round-trips.
 */
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import {
  Engine,
  SeededRNG,
  RngError,
  canonicalizeForHash,
  stateHash,
  type GameManifest,
} from './index.js';

const BASE_MANIFEST: GameManifest = {
  id: 'core-fuzz',
  title: 'Core Fuzz',
  version: '0.0.1',
  engineVersion: '0.1.0',
  ruleset: 'test-minimal',
  modules: [],
  contentPacks: [],
};

describe('core state transforms property-based fuzz suite', () => {
  it('stateHash is invariant to object key insertion order on arbitrary world globals', () => {
    fc.assert(
      fc.property(
        fc.dictionary(
          fc.stringMatching(/^[a-zA-Z][a-zA-Z0-9_]{0,12}$/).filter((k) => k !== '__proto__' && k !== 'constructor'),
          fc.oneof(fc.integer({ min: -10_000, max: 10_000 }), fc.boolean(), fc.string({ maxLength: 30 })),
          { minKeys: 1, maxKeys: 15 },
        ),
        fc.integer({ min: 1, max: 10_000 }),
        (entries, seed) => {
          const keys = Object.keys(entries);
          const forward: Record<string, string | number | boolean> = {};
          const reverse: Record<string, string | number | boolean> = {};
          for (const k of keys) forward[k] = entries[k];
          for (const k of [...keys].reverse()) reverse[k] = entries[k];

          const e1 = new Engine({ manifest: BASE_MANIFEST, seed });
          const e2 = new Engine({ manifest: BASE_MANIFEST, seed });
          e1.store.state.globals = forward;
          e2.store.state.globals = reverse;

          expect(stateHash(e1.store.state)).toBe(stateHash(e2.store.state));
        },
      ),
      { numRuns: 100 },
    );
  });

  it('canonicalizeForHash normalizes non-finite numbers to null and quantizes floats idempotently', () => {
    for (const negZeroEdge of [-0, -5e-324, -1e-9, -4e-7]) {
      const once = canonicalizeForHash(negZeroEdge);
      expect(Object.is(once, 0)).toBe(true);
      expect(Object.is(once, -0)).toBe(false);
      expect(canonicalizeForHash(once)).toEqual(once);
    }
    fc.assert(
      fc.property(
        fc.oneof(
          fc.double({ noDefaultInfinity: false, noNaN: false }),
          fc.integer(),
          fc.string({ maxLength: 20 }),
          fc.boolean(),
        ),
        (val) => {
          const once = canonicalizeForHash(val);
          const twice = canonicalizeForHash(once);
          expect(twice).toEqual(once);
          if (typeof val === 'number' && !Number.isFinite(val)) {
            expect(once).toBeNull();
          }
        },
      ),
      { numRuns: 200 },
    );
  });

  it('SeededRNG.int stays within [min, max], restores identically via getState/setState, and rejects inverted bounds', () => {
    fc.assert(
      fc.property(
        fc.integer(),
        fc.integer({ min: -1000, max: 1000 }),
        fc.integer({ min: 0, max: 1000 }),
        (seed, min, span) => {
          const max = min + span;
          const rng = new SeededRNG(seed);
          const snap = rng.getState();
          const v1 = rng.int(min, max);
          expect(v1).toBeGreaterThanOrEqual(min);
          expect(v1).toBeLessThanOrEqual(max);
          rng.setState(snap);
          expect(rng.int(min, max)).toBe(v1);

          if (span > 0) {
            expect(() => rng.int(max, min)).toThrow(RngError);
          }
        },
      ),
      { numRuns: 150 },
    );
  });

  it('Engine serialize -> deserialize round-trip preserves stateHash across arbitrary mutations', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 1_000_000 }),
        fc.array(
          fc.record({
            id: fc.stringMatching(/^ent_[a-z0-9]{1,8}$/),
            hp: fc.integer({ min: 0, max: 500 }),
            might: fc.integer({ min: 1, max: 30 }),
          }),
          { minLength: 1, maxLength: 6 },
        ),
        fc.integer({ min: 0, max: 5 }),
        (seed, entities, ticks) => {
          const engine = new Engine({ manifest: BASE_MANIFEST, seed });
          for (const ent of entities) {
            if (!engine.store.state.entities[ent.id]) {
              engine.store.addEntity({
                id: ent.id,
                blueprintId: ent.id,
                type: 'npc',
                name: ent.id,
                tags: ['npc'],
                stats: { might: ent.might },
                resources: { hp: ent.hp },
                statuses: [],
                inventory: [],
                zoneId: 'zone-0',
              });
            }
          }
          for (let i = 0; i < ticks; i++) {
            engine.store.advanceTick();
          }

          const beforeHash = stateHash(engine.store.state);
          const serialized = engine.serialize();
          const restored = Engine.deserialize(serialized);
          const afterHash = stateHash(restored.store.state);

          expect(afterHash).toBe(beforeHash);
          expect(restored.store.rng.getState()).toBe(engine.store.rng.getState());
        },
      ),
      { numRuns: 50 },
    );
  });
});
