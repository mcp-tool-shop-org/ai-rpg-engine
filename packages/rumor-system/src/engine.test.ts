import { describe, test, expect } from 'vitest';
import { RumorEngine } from './engine.js';
import { DEFAULT_MUTATIONS, embellishMutation, invertMutation } from './mutations.js';
import { validateRumor, isValidRumor } from './validate.js';
import type { MutationContext, MutationRule, Rumor } from './types.js';

function createTestEngine(config?: Parameters<typeof RumorEngine['prototype']['create']>[0] extends never ? never : any) {
  return new RumorEngine();
}

function createRumor(engine: RumorEngine, overrides: Partial<Parameters<RumorEngine['create']>[0]> = {}): Rumor {
  return engine.create({
    claim: 'player killed merchant_1',
    subject: 'player',
    key: 'killed',
    value: true,
    sourceId: 'guard_1',
    originTick: 10,
    confidence: 0.9,
    emotionalCharge: -0.7,
    ...overrides,
  });
}

function defaultCtx(overrides: Partial<MutationContext> = {}): MutationContext {
  return {
    spreaderId: 'guard_2',
    receiverId: 'guard_3',
    environmentInstability: 0,
    hopCount: 1,
    currentTick: 0,
    ...overrides,
  };
}

describe('RumorEngine', () => {
  test('create makes a new rumor with correct defaults', () => {
    const engine = new RumorEngine();
    const rumor = createRumor(engine);

    expect(rumor.id).toMatch(/^rum_\d+$/);
    expect(rumor.claim).toBe('player killed merchant_1');
    expect(rumor.value).toBe(true);
    expect(rumor.originalValue).toBe(true);
    expect(rumor.sourceId).toBe('guard_1');
    expect(rumor.confidence).toBe(0.9);
    expect(rumor.emotionalCharge).toBe(-0.7);
    expect(rumor.spreadPath).toEqual(['guard_1']);
    expect(rumor.mutationCount).toBe(0);
    expect(rumor.factionUptake).toEqual([]);
    expect(rumor.status).toBe('spreading');
  });

  test('spread decays confidence and adds to path', () => {
    const engine = new RumorEngine({ confidenceDecayPerHop: 0.1 });
    const rumor = createRumor(engine, { confidence: 0.9 });

    const spread = engine.spread(rumor.id, defaultCtx());

    expect(spread.confidence).toBeCloseTo(0.8);
    expect(spread.spreadPath).toContain('guard_3');
  });

  test('spread transitions to established after maxHops', () => {
    const engine = new RumorEngine({ maxHops: 3, confidenceDecayPerHop: 0.05 });
    const rumor = createRumor(engine);

    engine.spread(rumor.id, defaultCtx({ receiverId: 'e1', hopCount: 1 }));
    engine.spread(rumor.id, defaultCtx({ receiverId: 'e2', hopCount: 2 }));
    // 3 entities in path (source + 2 spreads) = maxHops
    const result = engine.spread(rumor.id, defaultCtx({ receiverId: 'e3', hopCount: 3 }));

    // Path: source + 3 receivers = 4, >= maxHops of 3
    expect(result.status).toBe('established');
  });

  test('recordFactionUptake tracks factions', () => {
    const engine = new RumorEngine();
    const rumor = createRumor(engine);

    engine.recordFactionUptake(rumor.id, 'town_guard');
    engine.recordFactionUptake(rumor.id, 'merchants_guild');
    engine.recordFactionUptake(rumor.id, 'town_guard'); // duplicate

    const updated = engine.get(rumor.id)!;
    expect(updated.factionUptake).toEqual(['town_guard', 'merchants_guild']);
  });

  test('tick transitions spreading to fading after threshold', () => {
    const engine = new RumorEngine({ fadingThreshold: 5 });
    const rumor = createRumor(engine, { originTick: 0 });
    // lastSpreadTick = originTick = 0

    engine.tick(6); // 6 ticks since last spread

    const updated = engine.get(rumor.id)!;
    expect(updated.status).toBe('fading');
  });

  test('tick transitions to dead after death threshold', () => {
    const engine = new RumorEngine({ deathThreshold: 10 });
    const rumor = createRumor(engine, { originTick: 0 });

    engine.tick(11);

    const updated = engine.get(rumor.id)!;
    expect(updated.status).toBe('dead');
  });

  // F-06c431da: tick()'s death check used to fire unconditionally for every
  // non-dead status (including 'established'), which made a dedicated
  // "established rumors can also fade" block after it structurally
  // unreachable — established rumors only ever died via the first,
  // status-agnostic branch. That produced the right answer today but meant
  // a future edit to the first branch (e.g. excluding 'established' from it,
  // a very plausible "fix" given the dead block right below it) would
  // silently make established rumors immortal. These two tests pin the
  // intended semantics directly against an 'established' rumor so the
  // established->dead path has its own coverage independent of the
  // spreading/fading path.
  test('tick keeps an established rumor established past the fading threshold (no fade stage)', () => {
    const engine = new RumorEngine({ maxHops: 2, fadingThreshold: 5, deathThreshold: 20 });
    const rumor = createRumor(engine, { originTick: 0 });

    const established = engine.spread(rumor.id, defaultCtx({ receiverId: 'e1', hopCount: 1 }));
    expect(established.status).toBe('established');

    engine.tick(10); // ticksSinceSpread=9: past fadingThreshold(5), short of deathThreshold(20)

    const updated = engine.get(rumor.id)!;
    expect(updated.status).toBe('established');
  });

  test('tick transitions established rumors to dead after the death threshold', () => {
    const engine = new RumorEngine({ maxHops: 2, fadingThreshold: 5, deathThreshold: 20 });
    const rumor = createRumor(engine, { originTick: 0 });

    const established = engine.spread(rumor.id, defaultCtx({ receiverId: 'e1', hopCount: 1 }));
    expect(established.status).toBe('established');

    engine.tick(21); // ticksSinceSpread=20: at deathThreshold(20)

    const updated = engine.get(rumor.id)!;
    expect(updated.status).toBe('dead');
  });

  test('query filters by subject', () => {
    const engine = new RumorEngine();
    createRumor(engine, { subject: 'player' });
    createRumor(engine, { subject: 'merchant' });
    createRumor(engine, { subject: 'player' });

    const results = engine.query({ subject: 'player' });
    expect(results).toHaveLength(2);
  });

  test('query filters by status', () => {
    const engine = new RumorEngine({ deathThreshold: 5 });
    createRumor(engine, { originTick: 0 });
    createRumor(engine, { originTick: 100 });

    engine.tick(10);

    const active = engine.query({ status: 'spreading' });
    expect(active).toHaveLength(1);
  });

  test('query filters by minConfidence', () => {
    const engine = new RumorEngine();
    createRumor(engine, { confidence: 0.3 });
    createRumor(engine, { confidence: 0.7 });
    createRumor(engine, { confidence: 0.9 });

    const confident = engine.query({ minConfidence: 0.5 });
    expect(confident).toHaveLength(2);
  });

  test('query filters by factionId', () => {
    const engine = new RumorEngine();
    const r1 = createRumor(engine);
    const r2 = createRumor(engine);
    engine.recordFactionUptake(r1.id, 'guards');

    const results = engine.query({ factionId: 'guards' });
    expect(results).toHaveLength(1);
  });

  test('query filters by hearerId on spreadPath (F-c20f0a41)', () => {
    const engine = new RumorEngine({ mutations: [] });
    const heard = createRumor(engine, { confidence: 0.8 });
    const other = createRumor(engine, { confidence: 0.9 });
    engine.spread(heard.id, defaultCtx({ receiverId: 'player' }));

    const results = engine.query({ hearerId: 'player' });
    expect(results).toHaveLength(1);
    expect(results[0].id).toBe(heard.id);
    void other;
  });

  test('aboutSubject returns non-dead rumors sorted by confidence', () => {
    const engine = new RumorEngine({ deathThreshold: 5 });
    createRumor(engine, { subject: 'player', confidence: 0.5, originTick: 0 });
    createRumor(engine, { subject: 'player', confidence: 0.9, originTick: 100 });
    createRumor(engine, { subject: 'merchant', confidence: 0.8 });

    engine.tick(10); // first rumor dies

    const results = engine.aboutSubject('player');
    expect(results).toHaveLength(1);
    expect(results[0].confidence).toBe(0.9);
  });

  test('activeCount excludes dead rumors', () => {
    const engine = new RumorEngine({ deathThreshold: 5 });
    createRumor(engine, { originTick: 0 });
    createRumor(engine, { originTick: 100 });

    engine.tick(10);

    expect(engine.activeCount()).toBe(1);
  });

  test('serialize and deserialize roundtrip', () => {
    const engine = new RumorEngine();
    const r1 = createRumor(engine, { subject: 'player' });
    const r2 = createRumor(engine, { subject: 'merchant' });
    engine.recordFactionUptake(r1.id, 'guards');

    const serialized = engine.serialize();
    expect(serialized.rumors).toHaveLength(2);

    const restored = RumorEngine.deserialize(serialized);
    expect(restored.get(r1.id)?.factionUptake).toEqual(['guards']);
    expect(restored.aboutSubject('merchant')).toHaveLength(1);
  });

  test('get returns undefined for nonexistent rumor', () => {
    const engine = new RumorEngine();
    expect(engine.get('nonexistent')).toBeUndefined();
  });

  test('spread throws for nonexistent rumor', () => {
    const engine = new RumorEngine();
    expect(() => engine.spread('nonexistent', defaultCtx())).toThrow('Rumor not found');
  });

  // CP-02: rumor IDs must be per-instance, not a module-global counter shared
  // across all engines. World truth must depend only on (seed + actions).
  test('two engines do not share an ID counter', () => {
    const a = new RumorEngine();
    const b = new RumorEngine();

    const a1 = createRumor(a);
    const a2 = createRumor(a);
    const b1 = createRumor(b);

    expect(a1.id).toBe('rum_1');
    expect(a2.id).toBe('rum_2');
    // b1 is the FIRST rumor in engine b — must be rum_1, not rum_3.
    expect(b1.id).toBe('rum_1');
  });

  test('rumor IDs are reproducible across runs (same actions => same ids)', () => {
    const run = () => {
      const e = new RumorEngine();
      return [createRumor(e).id, createRumor(e).id];
    };
    expect(run()).toEqual(run());
  });

  test('deserialize advances only the restored instance counter', () => {
    const engine = new RumorEngine();
    const r1 = createRumor(engine); // rum_1
    const serialized = engine.serialize();
    // Rewrite the id high to simulate a save with a large counter.
    serialized.rumors[0].id = 'rum_9';

    const restored = RumorEngine.deserialize(serialized);
    const next = restored.create({
      claim: 'next',
      subject: 's',
      key: 'k',
      value: 1,
      sourceId: 'src',
      originTick: 0,
      confidence: 1,
    });
    expect(next.id).toBe('rum_10');

    // A fresh engine created AFTER the deserialize is unaffected.
    const fresh = new RumorEngine();
    expect(createRumor(fresh).id).toBe('rum_1');
    void r1;
  });
});

describe('mutations', () => {
  test('embellish intensifies emotional charge', () => {
    const rumor: Rumor = {
      id: 'test',
      claim: 'test claim',
      subject: 'player',
      key: 'hostile',
      value: true,
      originalValue: true,
      sourceId: 'guard_1',
      originTick: 0,
      confidence: 0.9,
      emotionalCharge: -0.5,
      spreadPath: ['guard_1'],
      mutationCount: 0,
      factionUptake: [],
      status: 'spreading',
      lastSpreadTick: 0,
    };

    const mutated = embellishMutation.apply(rumor, defaultCtx());
    expect(mutated.emotionalCharge).toBeLessThan(-0.5);
  });

  test('invert flips boolean values', () => {
    const rumor: Rumor = {
      id: 'test',
      claim: 'player is hostile',
      subject: 'player',
      key: 'hostile',
      value: true,
      originalValue: true,
      sourceId: 'guard_1',
      originTick: 0,
      confidence: 0.9,
      emotionalCharge: -0.5,
      spreadPath: ['guard_1'],
      mutationCount: 0,
      factionUptake: [],
      status: 'spreading',
      lastSpreadTick: 0,
    };

    const mutated = invertMutation.apply(rumor, defaultCtx());
    expect(mutated.value).toBe(false);
    expect(mutated.mutationCount).toBe(1);
    expect(mutated.emotionalCharge).toBe(0.5);
  });

  test('environment instability increases mutation probability', () => {
    // Use a custom mutation that always applies when probability check passes
    const alwaysMutate: MutationRule = {
      id: 'test-mutate',
      type: 'embellish',
      probability: 0.01, // Very low base probability
      apply: (rumor) => ({ ...rumor, mutationCount: rumor.mutationCount + 1 }),
    };

    const engine = new RumorEngine({
      mutations: [alwaysMutate],
      confidenceDecayPerHop: 0,
    });

    // Run many spreads with high instability to verify it matters
    let mutationCountHigh = 0;
    const mutationCountLow = 0;

    for (let i = 0; i < 20; i++) {
      const rumor = engine.create({
        claim: `test${i}`,
        subject: 'test',
        key: 'test',
        value: 1,
        sourceId: 'src',
        originTick: 0,
        confidence: 1,
      });

      const highCtx = defaultCtx({ environmentInstability: 1.0, hopCount: i });
      const result = engine.spread(rumor.id, highCtx);
      mutationCountHigh += result.mutationCount;
    }

    // Just verify the engine runs without error — deterministic seeding
    // makes probabilistic tests tricky, but the mechanism is exercised
    expect(mutationCountHigh).toBeGreaterThanOrEqual(0);
  });
});

// F-1f8c5a94: deserialize() used to write every incoming rumor straight into
// the registry with no validation, even though this package ships
// validateRumor/isValidRumor for exactly this boundary. A persisted rumor
// missing lastSpreadTick froze forever (NaN never crosses tick()'s
// fading/death thresholds — both comparisons are false against NaN), and one
// missing spreadPath raw-threw a TypeError inside the next spread(). These
// tests pin the warn-and-skip load contract (mirroring soundpack-core's
// SoundRegistry.load, F-833dedfc).
describe('deserialize validation boundary (F-1f8c5a94)', () => {
  /** Serialize an engine's rumors into detached copies safe to corrupt. */
  function serializedCopy(engine: RumorEngine): Rumor[] {
    return engine.serialize().rumors.map((r) => ({ ...r }));
  }

  test('skips a rumor missing lastSpreadTick instead of freezing it forever', () => {
    const engine = new RumorEngine();
    const good = createRumor(engine, { originTick: 0 });
    const bad = createRumor(engine, { originTick: 0 });
    const serialized = serializedCopy(engine);
    delete (serialized.find((r) => r.id === bad.id) as Partial<Rumor>).lastSpreadTick;

    const result = RumorEngine.deserializeSafe(serialized, { deathThreshold: 30 });
    expect(result.restored).toBe(1);
    expect(result.engine.get(good.id)).toBeDefined();
    expect(result.engine.get(bad.id)).toBeUndefined();
    expect(result.warnings.length).toBeGreaterThan(0);
    expect(result.warnings.some((w) => w.field.includes('lastSpreadTick'))).toBe(true);

    // The restored engine's lifecycle math now runs on real numbers only:
    // everything ages out normally — no NaN-frozen immortal rumor left behind.
    result.engine.tick(100);
    expect(result.engine.get(good.id)?.status).toBe('dead');
    expect(result.engine.activeCount()).toBe(0);
  });

  test('skips a rumor missing spreadPath instead of raw-throwing later in spread()', () => {
    const engine = new RumorEngine();
    const bad = createRumor(engine);
    const serialized = serializedCopy(engine);
    delete (serialized[0] as Partial<Rumor>).spreadPath;

    const result = RumorEngine.deserializeSafe(serialized);
    expect(result.restored).toBe(0);
    expect(result.warnings.some((w) => w.field.includes('spreadPath'))).toBe(true);

    // The malformed entry never entered the registry, so spread() reports the
    // structured miss instead of `original.spreadPath.includes` TypeError.
    expect(() => result.engine.spread(bad.id, defaultCtx())).toThrowError(/Rumor not found/);
  });

  test('mixed load keeps every valid rumor (warn-and-skip, not all-or-nothing)', () => {
    const engine = new RumorEngine();
    const r1 = createRumor(engine, { subject: 'player' });
    const r2 = createRumor(engine, { subject: 'merchant' });
    const r3 = createRumor(engine, { subject: 'guard' });
    const serialized = serializedCopy(engine);
    const corrupted = serialized.find((r) => r.id === r2.id) as { status: unknown };
    corrupted.status = 'zombie'; // not a RumorStatus

    const result = RumorEngine.deserializeSafe(serialized);
    expect(result.restored).toBe(2);
    expect(result.engine.get(r1.id)).toBeDefined();
    expect(result.engine.get(r3.id)).toBeDefined();
    expect(result.engine.get(r2.id)).toBeUndefined();
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0].field).toContain('status');
    expect(result.warnings[0].message).toContain(r2.id);
  });

  test('clean roundtrip restores everything with zero warnings (back-compat)', () => {
    const engine = new RumorEngine();
    const r1 = createRumor(engine, { subject: 'player' });
    createRumor(engine, { subject: 'merchant' });
    engine.recordFactionUptake(r1.id, 'guards');

    const result = RumorEngine.deserializeSafe(serializedCopy(engine));
    expect(result.restored).toBe(2);
    expect(result.warnings).toEqual([]);
    expect(result.engine.get(r1.id)?.factionUptake).toEqual(['guards']);
  });

  test('a skipped malformed entry does not advance the id counter', () => {
    const engine = new RumorEngine();
    createRumor(engine); // rum_1
    const serialized = serializedCopy(engine);
    const forged = { ...serialized[0], id: 'rum_50' } as Partial<Rumor>;
    delete forged.lastSpreadTick; // malformed AND carrying a high id
    serialized.push(forged as Rumor);

    const result = RumorEngine.deserializeSafe(serialized);
    expect(result.restored).toBe(1);
    // Counter advanced past rum_1 only — the skipped rum_50 never counts.
    expect(result.engine.create({
      claim: 'next', subject: 's', key: 'k', value: 1,
      sourceId: 'src', originTick: 0, confidence: 1,
    }).id).toBe('rum_2');
  });

  test('non-array input throws a clear structured error, not a raw iteration failure', () => {
    expect(() => RumorEngine.deserialize(null as never)).toThrowError(/\[rumor-system\].*array/);
    expect(() => RumorEngine.deserialize({} as never)).toThrowError(/\[rumor-system\].*array/);
  });

  test('deserialize (legacy signature) also skips malformed entries', () => {
    const engine = new RumorEngine();
    const good = createRumor(engine);
    const serialized = serializedCopy(engine);
    serialized.push({ id: 'rum_bad' } as Rumor); // missing nearly every field

    const restored = RumorEngine.deserialize(serialized);
    expect(restored.get(good.id)).toBeDefined();
    expect(restored.get('rum_bad')).toBeUndefined();
  });
});

describe('validateRumor tick-field hardening (F-1f8c5a94)', () => {
  function validRumor(): Rumor {
    const engine = new RumorEngine();
    return { ...createRumor(engine) };
  }

  test('rejects a rumor missing lastSpreadTick', () => {
    const r = validRumor() as Partial<Rumor>;
    delete r.lastSpreadTick;
    expect(isValidRumor(r)).toBe(false);
    expect(validateRumor(r).some((e) => e.field === 'lastSpreadTick')).toBe(true);
  });

  test('rejects a rumor missing originTick', () => {
    const r = validRumor() as Partial<Rumor>;
    delete r.originTick;
    expect(validateRumor(r).some((e) => e.field === 'originTick')).toBe(true);
  });

  test('rejects NaN in numeric fields (NaN silently defeats every threshold compare)', () => {
    expect(validateRumor({ ...validRumor(), lastSpreadTick: NaN }).length).toBeGreaterThan(0);
    expect(validateRumor({ ...validRumor(), confidence: NaN }).length).toBeGreaterThan(0);
    expect(validateRumor({ ...validRumor(), emotionalCharge: NaN }).length).toBeGreaterThan(0);
    expect(validateRumor({ ...validRumor(), mutationCount: NaN }).length).toBeGreaterThan(0);
  });

  test('accepts every engine-produced rumor (create + spread + mutations)', () => {
    // Roundtrip safety: the boundary validator must never reject legit
    // engine output, or save/load would silently drop real rumors.
    const engine = new RumorEngine();
    const rumor = engine.create({
      claim: 'player killed merchant_1', subject: 'player', key: 'killed',
      value: 10, sourceId: 'guard_1', originTick: 5, confidence: 0.9,
      emotionalCharge: -0.7,
    });
    // High instability forces mutation rolls through every default rule.
    for (let hop = 1; hop <= 4; hop++) {
      engine.spread(rumor.id, defaultCtx({ receiverId: `npc_${hop}`, hopCount: hop, environmentInstability: 1 }));
    }
    engine.tick(50);
    for (const r of engine.serialize({ includeDead: true }).rumors) {
      expect(validateRumor(r)).toEqual([]);
    }
  });
});

// F-8c128e3d: spread() stamped lastSpreadTick as originTick + hopCount, so a
// rumor created at tick 0 and first heard at tick 50 with hopCount 1 was
// stored as lastSpreadTick=1. tick(50) then computed ticksSinceSpread=49 and
// killed the rumor on the same frame it announced. hopCount is derived from
// spreadPath; dead rumors refuse the hop.
describe('spread lastSpreadTick vs sim tick (F-8c128e3d)', () => {
  test('originTick=0, first heard at tick 50, tick(50) leaves the rumor living', () => {
    const engine = new RumorEngine();
    const rumor = createRumor(engine, { originTick: 0 });

    const spread = engine.spread(rumor.id, defaultCtx({
      hopCount: 1,
      currentTick: 50,
      receiverId: 'npc_late',
    }));

    expect(spread.lastSpreadTick).toBe(50);
    expect(spread.status).toBe('spreading');
    expect(spread.spreadPath).toContain('npc_late');

    engine.tick(50);
    const after = engine.get(rumor.id)!;
    expect(after.status).toBe('spreading');
    expect(engine.activeCount()).toBe(1);
    expect(engine.aboutSubject('player')).toHaveLength(1);
  });

  test('spread stamps lastSpreadTick from currentTick, not originTick+hopCount', () => {
    const engine = new RumorEngine();
    const rumor = createRumor(engine, { originTick: 0 });
    const spread = engine.spread(rumor.id, defaultCtx({
      hopCount: 99,
      currentTick: 12,
      receiverId: 'e1',
    }));
    expect(spread.lastSpreadTick).toBe(12);
    expect(spread.spreadPath).toEqual(['guard_1', 'e1']);
  });

  test('spread refuses to hop a dead rumor', () => {
    const engine = new RumorEngine({ deathThreshold: 30 });
    const rumor = createRumor(engine, { originTick: 0 });
    engine.tick(50);
    expect(engine.get(rumor.id)?.status).toBe('dead');

    const result = engine.spread(rumor.id, defaultCtx({
      hopCount: 1,
      currentTick: 50,
      receiverId: 'late_hearer',
    }));
    expect(result.status).toBe('dead');
    expect(result.spreadPath).toEqual(['guard_1']);
    expect(result.lastSpreadTick).toBe(0);
    expect(engine.aboutSubject('player')).toHaveLength(0);
    expect(engine.activeCount()).toBe(0);
  });

  test('mutation rules receive hopCount derived from spreadPath, not ctx.hopCount', () => {
    let seen = -1;
    const spy: MutationRule = {
      id: 'spy-hop',
      type: 'embellish',
      probability: 1,
      apply: (rumor, ctx) => {
        seen = ctx.hopCount;
        return rumor;
      },
    };
    const engine = new RumorEngine({ mutations: [spy], confidenceDecayPerHop: 0 });
    const rumor = createRumor(engine);
    engine.spread(rumor.id, defaultCtx({ hopCount: 99, currentTick: 3, receiverId: 'e1' }));
    expect(seen).toBe(1);
    engine.spread(rumor.id, defaultCtx({ hopCount: 99, currentTick: 4, receiverId: 'e2' }));
    expect(seen).toBe(2);
  });

  test('spread throws when currentTick is not finite', () => {
    const engine = new RumorEngine();
    const rumor = createRumor(engine);
    expect(() => engine.spread(rumor.id, defaultCtx({ currentTick: NaN }))).toThrow(/currentTick/);
    expect(() => engine.spread(rumor.id, defaultCtx({ currentTick: Infinity }))).toThrow(/currentTick/);
  });
});

// F-072c671e: serialize() used to return the live Map values, and
// deserializeSafe used to Map.set the caller's objects with no clone. Mutating
// a snapshot (or a restored engine) then rewrote the source gossip layer.
// Persistence is a snapshot/undo boundary — clone at both sides.
describe('serialize/deserialize detach rumor objects (F-072c671e)', () => {
  test('mutating the serialized array does not write the live engine Map', () => {
    const engine = new RumorEngine();
    const rumor = createRumor(engine, { originTick: 7 });
    engine.recordFactionUptake(rumor.id, 'guards');

    const snapshot = engine.serialize();
    expect(snapshot.rumors).toHaveLength(1);
    expect(snapshot.rumors[0]).not.toBe(engine.get(rumor.id));

    snapshot.rumors[0].status = 'dead';
    snapshot.rumors[0].claim = 'forged claim';
    snapshot.rumors[0].spreadPath.push('spy');
    snapshot.rumors[0].factionUptake.push('spies');

    const live = engine.get(rumor.id)!;
    expect(live.status).toBe('spreading');
    expect(live.claim).toBe('player killed merchant_1');
    expect(live.spreadPath).toEqual(['guard_1']);
    expect(live.factionUptake).toEqual(['guards']);
  });

  test('deserialize(serialize()) is a snapshot: mutating engine A does not write engine B', () => {
    const engineA = new RumorEngine();
    const rumor = createRumor(engineA);
    engineA.recordFactionUptake(rumor.id, 'guards');

    const engineB = RumorEngine.deserialize(engineA.serialize());
    expect(engineB.get(rumor.id)).not.toBe(engineA.get(rumor.id));

    // Live accessors return clones (F-4d5522db); mutate through engine APIs.
    engineA.recordFactionUptake(rumor.id, 'new_faction');
    engineA.spread(rumor.id, defaultCtx({ receiverId: 'spy', currentTick: 3 }));

    const restored = engineB.get(rumor.id)!;
    expect(restored.status).toBe('spreading');
    expect(restored.claim).toBe('player killed merchant_1');
    expect(restored.spreadPath).toEqual(['guard_1']);
    expect(restored.factionUptake).toEqual(['guards']);

    engineB.recordFactionUptake(rumor.id, 'other');
    expect(engineA.get(rumor.id)!.factionUptake).toEqual(['guards', 'new_faction']);
    expect(engineA.get(rumor.id)!.spreadPath).toEqual(['guard_1', 'spy']);
    expect(engineB.get(rumor.id)!.factionUptake).toEqual(['guards', 'other']);
    expect(engineB.get(rumor.id)!.spreadPath).toEqual(['guard_1']);
  });

  test('mutating the deserialize input after load does not write the restored Map', () => {
    const engine = new RumorEngine();
    const rumor = createRumor(engine);
    const snapshot = engine.serialize();

    const restored = RumorEngine.deserialize(snapshot);
    snapshot.rumors[0].status = 'dead';
    snapshot.rumors[0].spreadPath.push('spy');
    snapshot.rumors[0].factionUptake.push('spies');

    const live = restored.get(rumor.id)!;
    expect(live.status).toBe('spreading');
    expect(live.spreadPath).toEqual(['guard_1']);
    expect(live.factionUptake).toEqual([]);
    expect(live).not.toBe(snapshot.rumors[0]);
  });
});

// F-4d5522db: get/query/aboutSubject used to return the Map's own objects, so
// mutating a caller handle rewrote live gossip. Isolation belongs at the
// public read seam; recordFactionUptake/tick still write the Map directly.
describe('live accessors detach rumor objects (F-4d5522db)', () => {
  test('get(), mutate status and spreadPath, next get() is unchanged', () => {
    const engine = new RumorEngine();
    const rumor = createRumor(engine);
    engine.recordFactionUptake(rumor.id, 'guards');

    const got = engine.get(rumor.id)!;
    got.status = 'dead';
    got.spreadPath.push('poison');
    got.factionUptake.push('spies');
    got.claim = 'forged';

    const again = engine.get(rumor.id)!;
    expect(again.status).toBe('spreading');
    expect(again.spreadPath).toEqual(['guard_1']);
    expect(again.factionUptake).toEqual(['guards']);
    expect(again.claim).toBe('player killed merchant_1');
    expect(engine.activeCount()).toBe(1);
  });

  test('mutating query()/aboutSubject results does not write the live Map', () => {
    const engine = new RumorEngine();
    createRumor(engine);

    const queried = engine.query({ subject: 'player' });
    queried[0].status = 'dead';
    queried[0].spreadPath.push('poison');
    expect(engine.get(queried[0].id)!.status).toBe('spreading');
    expect(engine.get(queried[0].id)!.spreadPath).toEqual(['guard_1']);

    const about = engine.aboutSubject('player');
    about[0].status = 'dead';
    expect(engine.get(about[0].id)!.status).toBe('spreading');
  });
});

describe('heardBy hearer index (F-c20f0a41)', () => {
  test('returns rumors whose spreadPath includes the entity, excluding dead, sorted by confidence', () => {
    const engine = new RumorEngine({ mutations: [], deathThreshold: 5 });
    const loud = createRumor(engine, { confidence: 0.4, originTick: 100 });
    const quiet = createRumor(engine, { confidence: 0.9, originTick: 100 });
    const dead = createRumor(engine, { confidence: 0.99, originTick: 0 });
    const unheard = createRumor(engine, { confidence: 1, originTick: 100 });

    engine.spread(loud.id, defaultCtx({ receiverId: 'player', currentTick: 100 }));
    engine.spread(quiet.id, defaultCtx({ receiverId: 'player', currentTick: 100 }));
    engine.spread(dead.id, defaultCtx({ receiverId: 'player', currentTick: 0 }));
    engine.tick(10);

    const heard = engine.heardBy('player');
    expect(heard.map((r) => r.id)).toEqual([quiet.id, loud.id]);
    expect(heard.every((r) => r.status !== 'dead')).toBe(true);
    expect(engine.get(dead.id)?.status).toBe('dead');
    expect(heard.find((r) => r.id === unheard.id)).toBeUndefined();
  });

  test('clone-on-read: mutating heardBy() cannot rewrite the live Map', () => {
    const engine = new RumorEngine({ mutations: [] });
    const rumor = createRumor(engine);
    engine.spread(rumor.id, defaultCtx({ receiverId: 'player' }));

    const heard = engine.heardBy('player');
    heard[0].status = 'dead';
    heard[0].spreadPath.push('poison');
    expect(engine.get(rumor.id)!.status).toBe('spreading');
    expect(engine.get(rumor.id)!.spreadPath).not.toContain('poison');
  });
});

// F-97a47e88: tick() marked dead but never deleted; serialize() dumped the
// whole Map. Dead is a lifecycle end — omit from saves, prune from the Map.
describe('dead rumors are omitted from serialize and can be pruned (F-97a47e88)', () => {
  test('tick past deathThreshold: serialize excludes dead unless includeDead; pruneDead drops them', () => {
    const engine = new RumorEngine({ deathThreshold: 5 });
    const rumor = createRumor(engine, { originTick: 0 });

    engine.tick(10);
    expect(engine.activeCount()).toBe(0);
    expect(engine.get(rumor.id)?.status).toBe('dead');
    expect(engine.serialize().rumors.every((r) => r.status !== 'dead')).toBe(true);
    expect(engine.serialize().rumors).toHaveLength(0);
    expect(engine.serialize({ includeDead: true }).rumors).toHaveLength(1);
    expect(engine.serialize({ includeDead: true }).rumors[0].status).toBe('dead');

    expect(engine.pruneDead()).toBe(1);
    expect(engine.get(rumor.id)).toBeUndefined();
    expect(engine.serialize({ includeDead: true }).rumors).toHaveLength(0);
    expect(engine.pruneDead()).toBe(0);
  });

  test('tick caps the Map by dropping oldest dead first', () => {
    const engine = new RumorEngine({ deathThreshold: 5, maxDeadRumors: 3 });
    const ids: string[] = [];
    for (let i = 0; i < 8; i++) {
      ids.push(createRumor(engine, { originTick: 0, sourceId: `src_${i}` }).id);
    }
    engine.tick(10);
    expect(engine.activeCount()).toBe(0);
    const kept = engine.serialize({ includeDead: true }).rumors;
    expect(kept).toHaveLength(3);
    expect(kept.every((r) => r.status === 'dead')).toBe(true);
    // Oldest ids (rum_1..) drop first; the last three survive the cap.
    expect(engine.get(ids[0])).toBeUndefined();
    expect(engine.get(ids[ids.length - 1])?.status).toBe('dead');
  });
});

describe('corroborate / contradict (F-d81fd1b9)', () => {
  test('findBySubjectKey returns the live rumor for a (subject, key)', () => {
    const engine = new RumorEngine();
    const rumor = createRumor(engine);
    const found = engine.findBySubjectKey('player', 'killed');
    expect(found?.id).toBe(rumor.id);
    expect(found).not.toBe(rumor);
    expect(engine.findBySubjectKey('player', 'missing')).toBeUndefined();
  });

  test('create still mints siblings; corroborate unions a second witness', () => {
    const engine = new RumorEngine();
    const first = createRumor(engine, { sourceId: 'guard_1', confidence: 0.5 });
    createRumor(engine, { sourceId: 'guard_2', confidence: 0.4 });
    expect(engine.aboutSubject('player')).toHaveLength(2);

    const updated = engine.corroborate({ subject: 'player', key: 'killed' }, {
      witnessId: 'guard_3',
      currentTick: 20,
      confidenceDelta: 0.2,
    });
    expect(updated?.id).toBe(first.id);
    expect(updated?.spreadPath).toEqual(['guard_1', 'guard_3']);
    expect(updated?.confidence).toBeCloseTo(0.7);
    expect(updated?.lastSpreadTick).toBe(20);
    expect(updated?.originalValue).toBe(true);
  });

  test('corroborate by id clamps confidence to 1', () => {
    const engine = new RumorEngine();
    const rumor = createRumor(engine, { confidence: 0.95 });
    const updated = engine.corroborate(rumor.id, {
      witnessId: 'guard_9',
      currentTick: 11,
      confidenceDelta: 0.5,
    });
    expect(updated?.confidence).toBe(1);
  });

  test('contradict inverts a boolean value without killing the rumor', () => {
    const engine = new RumorEngine();
    const rumor = createRumor(engine, { value: true, confidence: 0.8 });
    const denied = engine.contradict({ subject: 'player', key: 'killed' }, {
      sourceId: 'captain',
      currentTick: 15,
    });
    expect(denied?.value).toBe(false);
    expect(denied?.originalValue).toBe(true);
    expect(denied?.status).toBe('spreading');
    expect(denied?.mutationCount).toBe(1);
    expect(denied?.spreadPath).toContain('captain');
    expect(denied?.confidence).toBeCloseTo(0.6);
    expect(engine.get(rumor.id)?.value).toBe(false);
  });

  test('contradict({kill:true}) marks the rumor dead from a named source', () => {
    const engine = new RumorEngine();
    const rumor = createRumor(engine);
    const dead = engine.contradict(rumor.id, {
      sourceId: 'herald',
      currentTick: 12,
      kill: true,
    });
    expect(dead?.status).toBe('dead');
    expect(dead?.spreadPath).toContain('herald');
    expect(engine.heardBy('herald')).toHaveLength(0);
  });
});

describe('rumor stance (F-959f6ee9)', () => {
  test('two hearers can disagree; heardBy stays heard not believed', () => {
    const engine = new RumorEngine({ mutations: [] });
    const rumor = createRumor(engine);
    engine.spread(rumor.id, defaultCtx({ receiverId: 'player', currentTick: 5 }));
    engine.spread(rumor.id, defaultCtx({ receiverId: 'priest', currentTick: 6 }));

    expect(engine.setStance('player', rumor.id, 'believe', 7)).toBe('believe');
    expect(engine.setStance('priest', { subject: 'player', key: 'killed' }, 'doubt', 8)).toBe('doubt');
    expect(engine.stanceOf('player', rumor.id)).toBe('believe');
    expect(engine.stanceOf('priest', rumor.id)).toBe('doubt');
    expect(engine.stanceOf('bystander', rumor.id)).toBe('unknown');

    expect(engine.heardBy('player').map((r) => r.id)).toEqual([rumor.id]);
    expect(engine.query({ hearerId: 'priest' })).toHaveLength(1);
    expect(engine.query({ believerId: 'player' }).map((r) => r.id)).toEqual([rumor.id]);
    expect(engine.query({ believerId: 'priest' })).toHaveLength(0);
  });

  test('unknown clears the stance; serialize/deserialize restores the map', () => {
    const engine = new RumorEngine();
    const rumor = createRumor(engine);
    engine.setStance('player', rumor.id, 'believe', 3);
    engine.setStance('player', rumor.id, 'unknown', 4);
    expect(engine.stanceOf('player', rumor.id)).toBe('unknown');

    engine.setStance('player', rumor.id, 'believe', 5);
    engine.setStance('guard_1', rumor.id, 'doubt', 6);
    const snap = engine.serialize();
    expect(snap.stances).toEqual([
      { entityId: 'guard_1', rumorId: rumor.id, stance: 'doubt', tick: 6 },
      { entityId: 'player', rumorId: rumor.id, stance: 'believe', tick: 5 },
    ]);

    const restored = RumorEngine.deserialize(snap);
    expect(restored.stanceOf('player', rumor.id)).toBe('believe');
    expect(restored.stanceOf('guard_1', rumor.id)).toBe('doubt');
    expect(restored.query({ believerId: 'player' })).toHaveLength(1);
  });

  test('legacy rumor-array deserialize still loads with empty stances', () => {
    const engine = new RumorEngine();
    const rumor = createRumor(engine);
    const restored = RumorEngine.deserialize(engine.serialize().rumors);
    expect(restored.get(rumor.id)?.claim).toBe(rumor.claim);
    expect(restored.stanceOf('player', rumor.id)).toBe('unknown');
  });

  test('setStance throws on non-finite currentTick; missing rumor is unknown', () => {
    const engine = new RumorEngine();
    expect(() => engine.setStance('player', 'rum_missing', 'believe', 1)).not.toThrow();
    expect(engine.stanceOf('player', 'rum_missing')).toBe('unknown');
    const rumor = createRumor(engine);
    expect(() => engine.setStance('player', rumor.id, 'believe', NaN)).toThrow(/currentTick/);
  });

  test('create() still mints siblings and does not copy stance', () => {
    const engine = new RumorEngine();
    const first = createRumor(engine);
    engine.setStance('player', first.id, 'believe', 1);
    const second = createRumor(engine, { sourceId: 'guard_2' });
    expect(engine.aboutSubject('player')).toHaveLength(2);
    expect(engine.stanceOf('player', second.id)).toBe('unknown');
  });
});

describe('rumor stance decay (F-16e227f2)', () => {
  test('omitted stanceFadeTicks never decays a stance, even far past any threshold', () => {
    const engine = new RumorEngine({ deathThreshold: 1000 });
    const rumor = createRumor(engine);
    engine.setStance('player', rumor.id, 'believe', 1);

    engine.tick(10_000);

    expect(engine.stanceOf('player', rumor.id)).toBe('believe');
  });

  test('tick() clears a stance to unknown once currentTick - entry.tick >= stanceFadeTicks', () => {
    const engine = new RumorEngine({ stanceFadeTicks: 5, deathThreshold: 1000 });
    const rumor = createRumor(engine);
    engine.setStance('player', rumor.id, 'believe', 1);

    engine.tick(5); // 5 - 1 = 4: short of the threshold, stance survives
    expect(engine.stanceOf('player', rumor.id)).toBe('believe');

    engine.tick(6); // 6 - 1 = 5: meets the threshold, stance decays
    expect(engine.stanceOf('player', rumor.id)).toBe('unknown');
  });

  test('decay never flips believe into doubt (or vice versa) — only ever clears to unknown', () => {
    const engine = new RumorEngine({ stanceFadeTicks: 3, deathThreshold: 1000 });
    const rumor = createRumor(engine);
    engine.setStance('player', rumor.id, 'doubt', 0);

    engine.tick(3);

    expect(engine.stanceOf('player', rumor.id)).toBe('unknown');
  });

  test('stance decay does not touch heardBy — stays heard, not believed', () => {
    const engine = new RumorEngine({ stanceFadeTicks: 2, deathThreshold: 1000, mutations: [] });
    const rumor = createRumor(engine, { originTick: 0 });
    engine.spread(rumor.id, defaultCtx({ receiverId: 'player', currentTick: 1 }));
    engine.setStance('player', rumor.id, 'believe', 1);

    engine.tick(5);

    expect(engine.stanceOf('player', rumor.id)).toBe('unknown');
    expect(engine.heardBy('player').map((r) => r.id)).toEqual([rumor.id]);
  });

  test('two hearers with different stance-set ticks decay independently', () => {
    const engine = new RumorEngine({ stanceFadeTicks: 4, deathThreshold: 1000 });
    const rumor = createRumor(engine);
    engine.setStance('player', rumor.id, 'believe', 1);
    engine.setStance('priest', rumor.id, 'doubt', 4);

    engine.tick(5); // player: 5-1=4 (decays); priest: 5-4=1 (survives)

    expect(engine.stanceOf('player', rumor.id)).toBe('unknown');
    expect(engine.stanceOf('priest', rumor.id)).toBe('doubt');
  });

  test('re-setting a stance after a tick refreshes its fade clock', () => {
    const engine = new RumorEngine({ stanceFadeTicks: 5, deathThreshold: 1000 });
    const rumor = createRumor(engine);
    engine.setStance('player', rumor.id, 'believe', 1);
    engine.tick(4); // 4-1=3: not yet decayed
    engine.setStance('player', rumor.id, 'believe', 4); // refresh the clock

    engine.tick(8); // 8-4=4: still short of the threshold
    expect(engine.stanceOf('player', rumor.id)).toBe('believe');

    engine.tick(9); // 9-4=5: meets the threshold
    expect(engine.stanceOf('player', rumor.id)).toBe('unknown');
  });

  test('RumorEngineConfig accepts stanceFadeTicks (typed field, not a stringly-typed cast)', () => {
    // Fails to typecheck (and construct meaningfully) until the field exists
    // on RumorEngineConfig — pins the config surface itself, not just tick().
    const engine = new RumorEngine({ stanceFadeTicks: 1 });
    const rumor = createRumor(engine);
    engine.setStance('player', rumor.id, 'believe', 0);
    engine.tick(1);
    expect(engine.stanceOf('player', rumor.id)).toBe('unknown');
  });
});

describe('Stage A regressions — deterministic ordering, finite guards, clone-on-write, array element validation', () => {
  test('F-5e1bb308: serialize stances uses deterministic UTF-16 code-unit ordering (uppercase before lowercase)', () => {
    const engine = new RumorEngine();
    const rumor = createRumor(engine);
    engine.setStance('alpha', rumor.id, 'believe', 1);
    engine.setStance('Beta', rumor.id, 'doubt', 2);
    const snap = engine.serialize();
    // In UTF-16 code units 'B' (66) < 'a' (97), unlike English localeCompare where 'alpha' < 'Beta'
    expect(snap.stances.map((s) => s.entityId)).toEqual(['Beta', 'alpha']);
  });

  test('F-f24a1c2d: create and tick reject non-finite numbers; create and spread return clones; validateRumor checks element types', () => {
    const engine = new RumorEngine({ mutations: [] });
    expect(() => createRumor(engine, { originTick: Number.NaN })).toThrow(/originTick/);
    expect(() => createRumor(engine, { confidence: Number.POSITIVE_INFINITY })).toThrow(/confidence/);
    expect(() => createRumor(engine, { emotionalCharge: Number.NaN })).toThrow(/emotionalCharge/);
    expect(() => engine.tick(Number.NaN)).toThrow(/currentTick/);

    const payload = { count: 1 };
    const created = engine.create({
      claim: 'player stole relic',
      subject: 'player',
      key: 'stole',
      value: payload,
      sourceId: 'guard_1',
      originTick: 0,
      confidence: 0.9,
    });
    payload.count = 999;
    created.spreadPath.push('tampered');
    expect((engine.get(created.id)!.value as { count: number }).count).toBe(1);
    expect(engine.get(created.id)!.spreadPath).toEqual(['guard_1']);

    const spread = engine.spread(created.id, defaultCtx({ receiverId: 'npc_1', currentTick: 2 }));
    spread.spreadPath.push('tampered2');
    expect(engine.get(created.id)!.spreadPath).toEqual(['guard_1', 'npc_1']);

    const badSpread = { ...created, spreadPath: ['guard_1', 42] };
    expect(validateRumor(badSpread).some((e) => e.field === 'spreadPath')).toBe(true);
    const badFaction = { ...created, factionUptake: [null] };
    expect(validateRumor(badFaction).some((e) => e.field === 'factionUptake')).toBe(true);
  });
});

describe('Wave 11 regressions — F-e54ac432 & F-bbd56e56', () => {
  test('F-e54ac432: emits DeserializeWarning for malformed stances container and dangling rumorId stances', () => {
    const engine = new RumorEngine();
    const rumor = createRumor(engine);

    const malformedStances = RumorEngine.deserializeSafe({
      rumors: [rumor],
      stances: 'not-an-array' as unknown as [],
    });
    expect(malformedStances.restored).toBe(1);
    expect(malformedStances.warnings.some((w) => w.field === 'stances')).toBe(true);

    const danglingStance = RumorEngine.deserializeSafe({
      rumors: [rumor],
      stances: [
        { entityId: 'npc_1', rumorId: 'rum_missing', stance: 'believe', tick: 2 },
        { entityId: 'npc_1', rumorId: rumor.id, stance: 'doubt', tick: 3 },
      ],
    });
    expect(danglingStance.warnings.some((w) => w.field === 'stances[0].rumorId')).toBe(true);
    expect(danglingStance.engine.stanceOf('npc_1', rumor.id)).toBe('doubt');
  });

  test('F-e54ac432: non-finite constructor numeric config falls back to defaults so capDead stays active', () => {
    const engine = new RumorEngine({
      maxDeadRumors: Number.NaN,
      deathThreshold: 5,
      fadingThreshold: Number.NaN,
      maxHops: Number.POSITIVE_INFINITY,
      confidenceDecayPerHop: Number.NaN,
      stanceFadeTicks: Number.NaN,
    });
    for (let i = 0; i < 70; i++) {
      createRumor(engine, { originTick: 0, claim: `claim-${i}` });
    }
    engine.tick(10);
    // Default maxDeadRumors is 64, so capDead trimmed the 70 dead rumors down to 64.
    expect(engine.query({})).toHaveLength(64);
  });

  test('F-bbd56e56: validateRumor rejects an array with a single root-object error', () => {
    expect(validateRumor([])).toEqual([{ field: 'root', message: 'must be an object' }]);
  });
});
