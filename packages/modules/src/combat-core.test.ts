// combat-core tests — effective-stat hook (passive status modifiers reach combat)
//
// Proves capability 1 of the status-system design lock: a +stat buff status
// actually changes a damage result because combat-core reads stats through
// effectiveStat (not raw entity.stats). Back-compat: with no modifiers, damage is
// byte-identical to the pre-change behaviour (raw base stat).

import { describe, it, expect, beforeEach } from 'vitest';
import { createTestEngine } from '@ai-rpg-engine/core';
import type { EntityState, WorldState } from '@ai-rpg-engine/core';
import { createCombatCore, DEFAULT_STAT_MAPPING, simpleRoll } from './combat-core.js';
import { statusCore, applyStatus } from './status-core.js';
import { registerStatusDefinitions, clearStatusRegistry } from './status-semantics.js';

const makeEntity = (id: string, zoneId: string, overrides?: Partial<EntityState>): EntityState => ({
  id,
  blueprintId: id,
  type: 'enemy',
  name: id,
  tags: ['enemy'],
  stats: { vigor: 5, instinct: 5, will: 3 },
  resources: { hp: 50, maxHp: 50, stamina: 5 },
  statuses: [],
  zoneId,
  ...overrides,
});

beforeEach(() => {
  clearStatusRegistry();
});

describe('combat-core effective-stat hook', () => {
  it('a +vigor buff increases attack damage vs the unbuffed baseline', () => {
    registerStatusDefinitions([
      {
        id: 'might', name: 'Might', tags: ['buff'], stacking: 'replace',
        modifiers: [{ stat: 'vigor', operation: 'add', value: 4 }],
      },
    ]);

    // Baseline: attacker with vigor 5, no buff. Force a guaranteed hit by giving
    // the attacker overwhelming precision so the deterministic roll always lands.
    const baseAttacker = makeEntity('atk', 'z', { stats: { vigor: 5, instinct: 50, will: 3 } });
    const baseTarget = makeEntity('tgt', 'z');
    const baseEngine = createTestEngine({
      modules: [statusCore, createCombatCore()],
      entities: [baseAttacker, baseTarget],
      zones: [{ id: 'z', roomId: 'r', name: 'Z', tags: [], neighbors: [] }],
      playerId: 'atk',
    });
    const baseEvents = baseEngine.submitActionAs('atk', 'attack', { targetIds: ['tgt'] });
    const baseDmg = baseEvents.find(e => e.type === 'combat.damage.applied');
    expect(baseDmg, 'baseline attack should hit').toBeTruthy();
    const baseDamage = baseDmg!.payload.damage as number;
    expect(baseDamage).toBe(5); // raw vigor 5

    // Buffed: same setup, but apply +4 might to the attacker first.
    const buffAttacker = makeEntity('atk', 'z', { stats: { vigor: 5, instinct: 50, will: 3 } });
    const buffTarget = makeEntity('tgt', 'z');
    const buffEngine = createTestEngine({
      modules: [statusCore, createCombatCore()],
      entities: [buffAttacker, buffTarget],
      zones: [{ id: 'z', roomId: 'r', name: 'Z', tags: [], neighbors: [] }],
      playerId: 'atk',
    });
    applyStatus(buffEngine.world.entities.atk, 'might', buffEngine.tick, { duration: 10 }, buffEngine.world as never);
    const buffEvents = buffEngine.submitActionAs('atk', 'attack', { targetIds: ['tgt'] });
    const buffDmg = buffEvents.find(e => e.type === 'combat.damage.applied');
    expect(buffDmg, 'buffed attack should hit').toBeTruthy();
    const buffDamage = buffDmg!.payload.damage as number;

    // The buff must change the result: +4 vigor → 9 damage.
    expect(buffDamage).toBe(9);
    expect(buffDamage).toBeGreaterThan(baseDamage);
  });

  it('back-compat: with no status modifiers, damage equals the raw base stat', () => {
    const attacker = makeEntity('atk', 'z', { stats: { vigor: 7, instinct: 50, will: 3 } });
    const target = makeEntity('tgt', 'z');
    const engine = createTestEngine({
      modules: [statusCore, createCombatCore()],
      entities: [attacker, target],
      zones: [{ id: 'z', roomId: 'r', name: 'Z', tags: [], neighbors: [] }],
      playerId: 'atk',
    });
    const events = engine.submitActionAs('atk', 'attack', { targetIds: ['tgt'] });
    const dmg = events.find(e => e.type === 'combat.damage.applied');
    expect(dmg).toBeTruthy();
    expect(dmg!.payload.damage).toBe(7); // unchanged: raw vigor
  });

  it('a -vigor debuff reduces damage (clamped at the 1 floor)', () => {
    registerStatusDefinitions([
      {
        id: 'weakened', name: 'Weakened', tags: ['debuff'], stacking: 'replace',
        modifiers: [{ stat: 'vigor', operation: 'add', value: -3 }],
      },
    ]);
    const attacker = makeEntity('atk', 'z', { stats: { vigor: 5, instinct: 50, will: 3 } });
    const target = makeEntity('tgt', 'z');
    const engine = createTestEngine({
      modules: [statusCore, createCombatCore()],
      entities: [attacker, target],
      zones: [{ id: 'z', roomId: 'r', name: 'Z', tags: [], neighbors: [] }],
      playerId: 'atk',
    });
    applyStatus(engine.world.entities.atk, 'weakened', engine.tick, { duration: 10 }, engine.world as never);
    const events = engine.submitActionAs('atk', 'attack', { targetIds: ['tgt'] });
    const dmg = events.find(e => e.type === 'combat.damage.applied');
    expect(dmg).toBeTruthy();
    expect(dmg!.payload.damage).toBe(2); // 5 - 3 = 2
  });

  it('DEFAULT_STAT_MAPPING is still exported and unchanged', () => {
    expect(DEFAULT_STAT_MAPPING).toEqual({ attack: 'vigor', precision: 'instinct', resolve: 'will' });
  });
});

// ---------------------------------------------------------------------------
// F-SEED-combat-rolls-seed-blind — world.meta.seed threads into the roll layer
// as a PURE hash input. Properties pinned here:
//   1. seed omitted === seed 0 === the legacy stream (byte-for-byte), so
//      callers that do not thread a seed keep their historical outcomes;
//   2. same (tick, ids, seed) → same roll, always (stateless, replay-safe);
//   3. the range contract is untouched: integer 1-100 inclusive for any seed;
//   4. different seeds actually diverge, within a small bounded tick window;
//   5. the ATTACK PATH consumes world.meta.seed (integration through a live
//      engine): the emitted roll payload matches simpleRoll(..., meta.seed),
//      and two engines identical except for seed flip a hit/miss outcome at a
//      deterministically-located tick.
// ---------------------------------------------------------------------------
describe('simpleRoll — world-seed threading (F-SEED-combat-rolls-seed-blind)', () => {
  const ID_PAIRS: Array<[string, string]> = [
    ['atk', 'tgt'],
    ['player', 'goblin-1'],
    ['npc-77', 'counter'],
    ['companion', 'resist-off-balance'],
  ];

  it('seed omitted === seed 0: the legacy roll stream is preserved byte-for-byte', () => {
    for (let tick = 0; tick <= 500; tick++) {
      for (const [a, b] of ID_PAIRS) {
        expect(simpleRoll(tick, a, b)).toBe(simpleRoll(tick, a, b, 0));
      }
    }
  });

  it('pure and stateless: same (tick, ids, seed) always yields the same roll', () => {
    for (const seed of [0, 1, 2, 42, 999_983, 2_147_483_647]) {
      for (let tick = 0; tick <= 60; tick++) {
        expect(simpleRoll(tick, 'atk', 'tgt', seed)).toBe(simpleRoll(tick, 'atk', 'tgt', seed));
      }
    }
  });

  it('range preserved: integer 1-100 inclusive across a tick x seed x id sweep', () => {
    for (const seed of [0, 1, 7, 42, 481_913, 2_147_483_647]) {
      for (let tick = 0; tick <= 300; tick++) {
        for (const [a, b] of ID_PAIRS) {
          const r = simpleRoll(tick, a, b, seed);
          expect(Number.isInteger(r)).toBe(true);
          expect(r).toBeGreaterThanOrEqual(1);
          expect(r).toBeLessThanOrEqual(100);
        }
      }
    }
  });

  it('seeds 1..20 each diverge from seed 0 within 50 ticks (bounded, deterministic)', () => {
    for (let seed = 1; seed <= 20; seed++) {
      let divergentTick: number | null = null;
      for (let tick = 1; tick <= 50; tick++) {
        if (simpleRoll(tick, 'atk', 'tgt', seed) !== simpleRoll(tick, 'atk', 'tgt', 0)) {
          divergentTick = tick;
          break;
        }
      }
      expect(divergentTick, `seed ${seed} never diverged from seed 0 within 50 ticks`).not.toBeNull();
    }
  });

  it('pinned: seeds 1 vs 2 differ on the very first tick for atk/tgt', () => {
    expect(simpleRoll(1, 'atk', 'tgt', 1)).not.toBe(simpleRoll(1, 'atk', 'tgt', 2));
  });

  // --- Integration: the attack path reads world.meta.seed -------------------

  function attackEngine(seed: number, tick?: number) {
    const engine = createTestEngine({
      modules: [statusCore, createCombatCore()],
      entities: [makeEntity('atk', 'z'), makeEntity('tgt', 'z')],
      zones: [{ id: 'z', roomId: 'r', name: 'Z', tags: [], neighbors: [] }],
      playerId: 'atk',
      seed,
    });
    // The harness has no tick option — jump the world clock directly (the same
    // idiom other module tests use to test tick-scoped behavior).
    if (tick !== undefined) engine.store.state.meta.tick = tick;
    return engine;
  }

  it('the emitted attack roll equals simpleRoll(tick, attacker, target, world.meta.seed)', () => {
    const engine = attackEngine(5);
    expect(engine.world.meta.seed).toBe(5);
    const tickAtRoll = engine.world.meta.tick; // actions resolve BEFORE advanceTick
    const events = engine.submitActionAs('atk', 'attack', { targetIds: ['tgt'] });
    const contact = events.find(
      (e) => e.type === 'combat.contact.hit' || e.type === 'combat.contact.miss',
    );
    expect(contact, 'attack should emit a hit or miss contact event').toBeTruthy();
    expect(contact!.payload.roll).toBe(simpleRoll(tickAtRoll, 'atk', 'tgt', 5));
  });

  it('two engines identical except seed flip a hit/miss outcome at a bounded, deterministically-located tick', () => {
    // Entities from makeEntity: instinct 5 vs 5 → hitChance 50 + 25 - 15 = 60.
    // Locate (pure function, no engine) a tick where seed 1 and seed 2 land on
    // opposite sides of 60, then prove it through two LIVE engines.
    const HIT_CHANCE = 60;
    let probeTick: number | null = null;
    for (let tick = 1; tick <= 100; tick++) {
      const hits1 = simpleRoll(tick, 'atk', 'tgt', 1) <= HIT_CHANCE;
      const hits2 = simpleRoll(tick, 'atk', 'tgt', 2) <= HIT_CHANCE;
      if (hits1 !== hits2) {
        probeTick = tick;
        break;
      }
    }
    expect(probeTick, 'no hit/miss flip between seeds 1 and 2 within 100 ticks').not.toBeNull();

    const outcome = (seed: number) => {
      const engine = attackEngine(seed, probeTick!);
      const events = engine.submitActionAs('atk', 'attack', { targetIds: ['tgt'] });
      return events.some((e) => e.type === 'combat.contact.hit');
    };
    expect(outcome(1)).not.toBe(outcome(2));
  });

  it('same seed, same script → identical contact outcomes (engine-level replay parity)', () => {
    const run = () => {
      const engine = attackEngine(9);
      const log: string[] = [];
      for (let i = 0; i < 5; i++) {
        const events = engine.submitActionAs('atk', 'attack', { targetIds: ['tgt'] });
        for (const e of events) {
          if (e.type === 'combat.contact.hit' || e.type === 'combat.contact.miss') {
            log.push(`${e.type}:${String(e.payload.roll)}`);
          }
        }
      }
      return log.join('|');
    };
    expect(run()).toBe(run());
  });
});

// ---------------------------------------------------------------------------
// F-e2d3aa7c: companion-on-companion interception. v2.8's passive
// interception protected only the player — `shouldCheck`'s DEFAULT (used
// whenever a starter doesn't override formulas.shouldIntercept —
// buildCombatFormulas never sets it, only withEngagement does) was
// `target.id === world.playerId`, full stop, so a companion being attacked
// had zero interception protection. Both gates are widened here:
//   1. shouldCheck's default now also accepts a live, actively-tagged
//      companion target.
//   2. the ally-filter's second gate — the candidate interceptor must
//      already carry 'engagement:engaged' unless the target is the player —
//      no longer applies when the TARGET is a companion either. A companion,
//      like the player, doesn't need a protector who is already locked in
//      melee before they can be shielded from a surprise hit.
// ---------------------------------------------------------------------------

describe('companion-on-companion interception (F-e2d3aa7c)', () => {
  const makeCompanion = (id: string, zoneId: string, overrides?: Partial<EntityState>): EntityState => ({
    id,
    blueprintId: id,
    type: 'npc',
    name: id,
    tags: ['companion'],
    stats: { vigor: 5, instinct: 5, will: 3 },
    resources: { hp: 20, maxHp: 20, stamina: 5 },
    statuses: [],
    zoneId,
    ...overrides,
  });

  const isAlly = (id: string, world: WorldState) => world.entities[id]?.tags.includes('companion') ?? false;

  it('an enemy attacking a companion (not the player) can be intercepted by another companion — no shouldIntercept override, no prior engagement required on the interceptor', () => {
    const engine = createTestEngine({
      modules: [statusCore, createCombatCore({ isAlly, interceptChance: () => 100 })],
      entities: [
        makeEntity('player', 'z', { type: 'player', tags: ['player'] }),
        makeCompanion('friend', 'z'),   // the target: a live companion, NOT the player
        makeCompanion('guardian', 'z'), // the would-be interceptor: fresh, never engaged this fight
        makeEntity('foe', 'z', { type: 'enemy', tags: ['enemy'], stats: { vigor: 20, instinct: 50, will: 3 } }),
      ],
      zones: [{ id: 'z', roomId: 'r', name: 'Z', tags: [], neighbors: [] }],
      playerId: 'player',
      seed: 0,
    });

    for (let tick = 1; tick <= 30; tick++) {
      engine.world.entities.friend.resources.hp = 20;
      engine.world.entities.guardian.resources.hp = 20;
      engine.world.entities.foe.resources.stamina = 5;
      const events = engine.submitActionAs('foe', 'attack', { targetIds: ['friend'] });
      const intercepted = events.find((e) => e.type === 'combat.companion.intercepted');
      if (intercepted) {
        expect(intercepted.payload.interceptorId).toBe('guardian');
        expect(intercepted.payload.targetId).toBe('friend');
        expect(engine.world.entities.friend.resources.hp).toBe(20); // untouched — guardian took it instead
        return;
      }
    }
    expect.unreachable('expected at least one companion-on-companion interception');
  });

  it('does not extend interception to a non-companion, non-player bystander — the widening is scoped to companions, not a blanket bypass', () => {
    const engine = createTestEngine({
      modules: [statusCore, createCombatCore({ isAlly, interceptChance: () => 100 })],
      entities: [
        makeEntity('player', 'z', { type: 'player', tags: ['player'] }),
        makeEntity('bystander', 'z', { type: 'npc', tags: ['npc'] }), // no 'companion' tag
        makeCompanion('guardian', 'z'),
        makeEntity('foe', 'z', { type: 'enemy', tags: ['enemy'], stats: { vigor: 20, instinct: 50, will: 3 } }),
      ],
      zones: [{ id: 'z', roomId: 'r', name: 'Z', tags: [], neighbors: [] }],
      playerId: 'player',
      seed: 0,
    });

    let hitCount = 0;
    for (let tick = 1; tick <= 30; tick++) {
      engine.world.entities.bystander.resources.hp = 50;
      engine.world.entities.guardian.resources.hp = 20;
      engine.world.entities.foe.resources.stamina = 5;
      const events = engine.submitActionAs('foe', 'attack', { targetIds: ['bystander'] });
      expect(events.some((e) => e.type === 'combat.companion.intercepted')).toBe(false);
      if (events.some((e) => e.type === 'combat.damage.applied')) hitCount++;
    }
    expect(hitCount).toBeGreaterThan(0);
  });

  it('F-165d681b: intercept emits combat.damage.applied with targetId of the interceptor, and a thorns status on the interceptor fires', () => {
    registerStatusDefinitions([
      {
        id: 'thorns',
        name: 'Thorns',
        tags: ['buff'],
        stacking: 'replace',
        triggers: [
          {
            event: 'combat.damage.applied',
            effect: { type: 'damage', target: 'target', params: { amount: 3, triggerTarget: 'attacker' } },
          },
        ],
      },
    ]);

    const engine = createTestEngine({
      modules: [statusCore, createCombatCore({ isAlly, interceptChance: () => 100 })],
      entities: [
        makeEntity('player', 'z', { type: 'player', tags: ['player'] }),
        makeCompanion('guardian', 'z', { resources: { hp: 20, maxHp: 20, stamina: 5 } }),
        makeEntity('foe', 'z', {
          type: 'enemy',
          tags: ['enemy'],
          stats: { vigor: 8, instinct: 50, will: 3 },
          resources: { hp: 50, maxHp: 50, stamina: 5 },
        }),
      ],
      zones: [{ id: 'z', roomId: 'r', name: 'Z', tags: [], neighbors: [] }],
      playerId: 'player',
      seed: 0,
    });
    applyStatus(engine.world.entities.guardian, 'thorns', engine.tick, { duration: 10 }, engine.world as never);

    const foeHpBefore = engine.world.entities.foe.resources.hp ?? 0;
    const events = engine.submitActionAs('foe', 'attack', { targetIds: ['player'] });
    const intercepted = events.find((e) => e.type === 'combat.companion.intercepted');
    expect(intercepted, 'expected a companion intercept').toBeDefined();

    const applied = events.find((e) => e.type === 'combat.damage.applied' && e.payload.targetId === 'guardian');
    expect(applied, 'intercept must emit combat.damage.applied').toBeDefined();
    expect(applied!.payload.attackerId).toBe('foe');
    expect(engine.world.entities.guardian.resources.hp).toBeLessThan(20);
    expect(engine.world.entities.player.resources.hp).toBe(50);

    const thorns = engine.world.eventLog.find(
      (e) => e.type === 'status.trigger.fired' && e.payload.statusId === 'thorns',
    );
    expect(thorns, 'thorns on the interceptor must pulse from combat.damage.applied').toBeDefined();
    expect(engine.world.entities.foe.resources.hp).toBe(foeHpBefore - 3);
  });
});

// ---------------------------------------------------------------------------
// WORK ORDER: buildCombatStack's CombatStackConfig.resourceProfile doc says
// "Omit for worlds without combat resources (e.g. Fantasy)". But omitting it
// never touched this file's own hardcoded stamina-cost gates — buildCombatStack
// only controls whether withCombatResources/createCombatResources wire in an
// ADDITIONAL configurable resource system; attack/guard/disengage's stamina
// cost here is unconditional and independent of that config entirely. Before
// this fix, `attacker.resources.stamina ?? 0` defaulted a genuinely-UNAUTHORED
// stamina resource to 0, so a pack that took the doc at its word (omitted
// resourceProfile AND never authored `stamina` on its entities) got every
// attack/guard/disengage rejected 'not enough stamina' forever. All 12
// shipped starters author `stamina` on every entity regardless of whether
// they pass resourceProfile (verified by source grep), so this was latent,
// not yet load-bearing for any shipped pack — but it contradicts the doc's
// own promise for the exact case (Fantasy-style, no combat resources) it
// names as its example.
// ---------------------------------------------------------------------------

describe('combat-core: stamina cost only enforced when the entity actually authors a stamina resource (WO-resourceProfile-doc-vs-behavior)', () => {
  const makeNoStaminaEntity = (id: string, zoneId: string, overrides?: Partial<EntityState>): EntityState => ({
    id,
    blueprintId: id,
    type: 'enemy',
    name: id,
    tags: ['enemy'],
    stats: { vigor: 5, instinct: 5, will: 3 },
    resources: { hp: 20 }, // no `stamina` key at all -- the doc's own "worlds without combat resources" case
    statuses: [],
    zoneId,
    ...overrides,
  });

  it('attack succeeds against a pack with no authored stamina resource (previously rejected "not enough stamina" unconditionally)', () => {
    const engine = createTestEngine({
      modules: [createCombatCore()],
      entities: [
        makeNoStaminaEntity('player', 'zone-a', { type: 'player', tags: ['player'] }),
        makeNoStaminaEntity('foe', 'zone-a'),
      ],
      playerId: 'player',
      zones: [{ id: 'zone-a', roomId: 'test', name: 'Zone A', tags: [], neighbors: [] }],
    });

    const events = engine.submitAction('attack', { targetIds: ['foe'] });

    expect(events.some(e => e.type === 'action.rejected' && String(e.payload.reason).includes('not enough stamina'))).toBe(false);
    // No resource.changed for a resource this pack never authored.
    expect(events.some(e => e.type === 'resource.changed' && e.payload.resource === 'stamina')).toBe(false);
  });

  it('guard succeeds against a pack with no authored stamina resource', () => {
    const engine = createTestEngine({
      modules: [createCombatCore()],
      entities: [makeNoStaminaEntity('player', 'zone-a', { type: 'player', tags: ['player'] })],
      playerId: 'player',
      zones: [{ id: 'zone-a', roomId: 'test', name: 'Zone A', tags: [], neighbors: [] }],
    });

    const events = engine.submitAction('guard', {});

    expect(events.some(e => e.type === 'action.rejected' && String(e.payload.reason).includes('not enough stamina'))).toBe(false);
    expect(events.some(e => e.type === 'combat.guard.start')).toBe(true);
  });

  it('disengage succeeds against a pack with no authored stamina resource (given an exit zone)', () => {
    const engine = createTestEngine({
      modules: [createCombatCore()],
      entities: [makeNoStaminaEntity('player', 'zone-a', { type: 'player', tags: ['player'] })],
      playerId: 'player',
      zones: [
        { id: 'zone-a', roomId: 'test', name: 'Zone A', tags: [], neighbors: ['zone-b'] },
        { id: 'zone-b', roomId: 'test', name: 'Zone B', tags: [], neighbors: ['zone-a'] },
      ],
    });

    const events = engine.submitAction('disengage', {});

    expect(events.some(e => e.type === 'action.rejected' && String(e.payload.reason).includes('not enough stamina'))).toBe(false);
  });

  it('an authored stamina: 0 is UNCHANGED -- still rejected (only the ABSENCE of the key changes behavior)', () => {
    const engine = createTestEngine({
      modules: [createCombatCore()],
      entities: [
        makeNoStaminaEntity('player', 'zone-a', { type: 'player', tags: ['player'], resources: { hp: 20, stamina: 0 } }),
        makeNoStaminaEntity('foe', 'zone-a'),
      ],
      playerId: 'player',
      zones: [{ id: 'zone-a', roomId: 'test', name: 'Zone A', tags: [], neighbors: [] }],
    });

    const events = engine.submitAction('attack', { targetIds: ['foe'] });

    expect(events.some(e => e.type === 'action.rejected' && String(e.payload.reason).includes('not enough stamina'))).toBe(true);
  });

  it('an authored stamina resource still deducts exactly as before (byte-identical for the 12 shipped starters)', () => {
    const engine = createTestEngine({
      modules: [createCombatCore()],
      entities: [
        makeNoStaminaEntity('player', 'zone-a', { type: 'player', tags: ['player'], resources: { hp: 20, stamina: 5 } }),
        makeNoStaminaEntity('foe', 'zone-a'),
      ],
      playerId: 'player',
      zones: [{ id: 'zone-a', roomId: 'test', name: 'Zone A', tags: [], neighbors: [] }],
    });

    const events = engine.submitAction('attack', { targetIds: ['foe'] });
    const changed = events.find(e => e.type === 'resource.changed' && e.payload.resource === 'stamina');

    expect(changed).toBeDefined();
    expect(changed!.payload.current).toBe(4);
  });
});
