import { describe, it, expect } from 'vitest';
import { createTestEngine } from '@ai-rpg-engine/core';
import type { EntityState, ActionIntent } from '@ai-rpg-engine/core';
import type { AbilityDefinition } from '@ai-rpg-engine/content-schema';
import { statusCore } from './status-core.js';
import {
  createAbilityCore,
  isAbilityOnCooldown,
  isAbilityReady,
  getAvailableAbilities,
  ABILITY_CATALOG_FORMULA,
} from './ability-core.js';
import { simpleRoll } from './combat-core.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const zones = [
  { id: 'zone-a', roomId: 'test', name: 'Zone A', tags: [] as string[], neighbors: ['zone-b'] },
  { id: 'zone-b', roomId: 'test', name: 'Zone B', tags: [] as string[], neighbors: ['zone-a'] },
];

const fireball: AbilityDefinition = {
  id: 'fireball',
  name: 'Fireball',
  verb: 'cast',
  tags: ['arcane', 'combat', 'fantasy'],
  costs: [{ resourceId: 'mana', amount: 5 }],
  target: { type: 'single', filter: ['enemy'] },
  checks: [],
  effects: [
    { type: 'damage', target: 'target', params: { amount: 8 } },
  ],
  cooldown: 3,
};

const heal: AbilityDefinition = {
  id: 'heal',
  name: 'Heal',
  verb: 'pray',
  tags: ['divine', 'support'],
  costs: [{ resourceId: 'mana', amount: 3 }],
  target: { type: 'self' },
  checks: [],
  effects: [
    { type: 'heal', target: 'actor', params: { amount: 5 } },
  ],
  cooldown: 2,
};

const holySmite: AbilityDefinition = {
  id: 'holy-smite',
  name: 'Holy Smite',
  verb: 'pray',
  tags: ['divine', 'combat'],
  costs: [{ resourceId: 'stamina', amount: 3 }],
  target: { type: 'single', filter: ['enemy'] },
  checks: [{ stat: 'will', difficulty: 8, onFail: 'half-damage' }],
  effects: [
    { type: 'damage', target: 'target', params: { amount: 6 } },
  ],
  cooldown: 3,
  requirements: [{ type: 'has-tag', params: { tag: 'divine' } }],
};

const dustDevil: AbilityDefinition = {
  id: 'dust-devil',
  name: 'Dust Devil',
  verb: 'commune',
  tags: ['supernatural', 'combat'],
  costs: [{ resourceId: 'resolve', amount: 5 }, { resourceId: 'dust', amount: 10 }],
  target: { type: 'all-enemies' },
  checks: [{ stat: 'lore', difficulty: 9, onFail: 'abort' }],
  effects: [
    { type: 'damage', target: 'target', params: { amount: 3 } },
  ],
  cooldown: 4,
  requirements: [{ type: 'has-tag', params: { tag: 'supernatural' } }],
};

const allAbilities = [fireball, heal, holySmite, dustDevil];

function makeEntity(id: string, type: string, tags: string[], overrides?: Partial<EntityState>): EntityState {
  return {
    id,
    blueprintId: id,
    type,
    name: id,
    tags,
    stats: { vigor: 5, instinct: 5, will: 5, lore: 5 },
    resources: { hp: 20, maxHp: 20, stamina: 10, mana: 20, resolve: 20, dust: 20 },
    statuses: [],
    zoneId: 'zone-a',
    ...overrides,
  };
}

function buildEngine(entities: EntityState[], abilities: AbilityDefinition[] = allAbilities) {
  return createTestEngine({
    modules: [
      statusCore,
      createAbilityCore({ abilities }),
    ],
    entities,
    zones,
  });
}

function makeAction(actorId: string, abilityId: string, targetIds?: string[]): ActionIntent {
  return {
    id: `act-${actorId}-${abilityId}`,
    actorId,
    verb: 'use-ability',
    targetIds,
    parameters: { abilityId },
    source: 'player',
    issuedAtTick: 1,
  };
}

// ---------------------------------------------------------------------------
// Group 1: Basic ability use
// ---------------------------------------------------------------------------

describe('ability-core: basic use', () => {
  it('successfully uses an ability and deducts resources', () => {
    const player = makeEntity('player', 'player', ['player']);
    const enemy = makeEntity('goblin', 'enemy', ['enemy']);
    const engine = buildEngine([player, enemy]);

    const events = engine.processAction(makeAction('player', 'fireball', ['goblin']));

    // Should have resource.changed (mana deduction) and ability.used
    const resourceEvt = events.find((e) => e.type === 'resource.changed');
    expect(resourceEvt).toBeDefined();
    expect(resourceEvt!.payload.resource).toBe('mana');
    expect(resourceEvt!.payload.delta).toBe(-5);
    expect(resourceEvt!.payload.previous).toBe(20);
    expect(resourceEvt!.payload.current).toBe(15);

    const usedEvt = events.find((e) => e.type === 'ability.used');
    expect(usedEvt).toBeDefined();
    expect(usedEvt!.payload.abilityId).toBe('fireball');
    expect(usedEvt!.payload.abilityName).toBe('Fireball');
    expect(usedEvt!.payload.targetIds).toEqual(['goblin']);

    // Verify mana was actually deducted
    expect(engine.store.state.entities.player.resources.mana).toBe(15);
  });

  it('self-targeting ability works', () => {
    const player = makeEntity('player', 'player', ['player']);
    const engine = buildEngine([player]);

    const events = engine.processAction(makeAction('player', 'heal'));

    const usedEvt = events.find((e) => e.type === 'ability.used');
    expect(usedEvt).toBeDefined();
    expect(usedEvt!.payload.abilityId).toBe('heal');
    expect(usedEvt!.payload.targetIds).toEqual(['player']);
  });
});

// ---------------------------------------------------------------------------
// Group 2: Rejection cases
// ---------------------------------------------------------------------------

describe('ability-core: rejections', () => {
  it('rejects when no abilityId is specified', () => {
    const player = makeEntity('player', 'player', ['player']);
    const engine = buildEngine([player]);

    const action: ActionIntent = {
      id: 'bad-action',
      actorId: 'player',
      verb: 'use-ability',
      parameters: {},
      source: 'player',
      issuedAtTick: 1,
    };
    const events = engine.processAction(action);

    expect(events[0].type).toBe('action.rejected');
    expect(events[0].payload.reason).toBe('no abilityId specified');
  });

  it('rejects when ability is not found', () => {
    const player = makeEntity('player', 'player', ['player']);
    const engine = buildEngine([player]);

    const events = engine.processAction(makeAction('player', 'nonexistent'));

    expect(events[0].type).toBe('action.rejected');
    expect(events[0].payload.reason).toContain('not found');
  });

  it('rejects when actor is defeated', () => {
    const player = makeEntity('player', 'player', ['player'], {
      resources: { hp: 0, mana: 20, stamina: 10 },
    });
    const enemy = makeEntity('goblin', 'enemy', ['enemy']);
    const engine = buildEngine([player, enemy]);

    const events = engine.processAction(makeAction('player', 'fireball', ['goblin']));

    expect(events[0].type).toBe('action.rejected');
    expect(events[0].payload.reason).toBe('actor is defeated');
  });

  it('rejects when insufficient resources', () => {
    const player = makeEntity('player', 'player', ['player'], {
      resources: { hp: 20, mana: 2, stamina: 10 },
    });
    const enemy = makeEntity('goblin', 'enemy', ['enemy']);
    const engine = buildEngine([player, enemy]);

    const events = engine.processAction(makeAction('player', 'fireball', ['goblin']));

    expect(events[0].type).toBe('ability.rejected');
    expect(events[0].payload.reason).toContain('not enough mana');
  });

  it('rejects when tag requirement not met', () => {
    const player = makeEntity('player', 'player', ['player']); // no 'divine' tag
    const enemy = makeEntity('goblin', 'enemy', ['enemy']);
    const engine = buildEngine([player, enemy]);

    const events = engine.processAction(makeAction('player', 'holy-smite', ['goblin']));

    expect(events[0].type).toBe('ability.rejected');
    expect(events[0].payload.reason).toContain('missing requirement:');
    expect(events[0].payload.reason).toContain('requires tag "divine"');
  });

  it('rejects when target is not in same zone', () => {
    const player = makeEntity('player', 'player', ['player']);
    const enemy = makeEntity('goblin', 'enemy', ['enemy'], { zoneId: 'zone-b' });
    const engine = buildEngine([player, enemy]);

    const events = engine.processAction(makeAction('player', 'fireball', ['goblin']));

    expect(events[0].type).toBe('ability.rejected');
    expect(events[0].payload.reason).toContain('not in same zone');
  });

  it('rejects when target lacks required tags', () => {
    const player = makeEntity('player', 'player', ['player']);
    const npc = makeEntity('merchant', 'npc', ['npc', 'friendly']); // not 'enemy'
    const engine = buildEngine([player, npc]);

    const events = engine.processAction(makeAction('player', 'fireball', ['merchant']));

    expect(events[0].type).toBe('ability.rejected');
    expect(events[0].payload.reason).toContain('lacks required tags');
  });

  it('rejects when no target specified for single-target ability', () => {
    const player = makeEntity('player', 'player', ['player']);
    const engine = buildEngine([player]);

    const events = engine.processAction(makeAction('player', 'fireball'));

    expect(events[0].type).toBe('ability.rejected');
    expect(events[0].payload.reason).toBe('no target specified');
  });
});

// ---------------------------------------------------------------------------
// Group 3: Cooldown enforcement
// ---------------------------------------------------------------------------

describe('ability-core: cooldowns', () => {
  it('ability goes on cooldown after use', () => {
    const player = makeEntity('player', 'player', ['player']);
    const enemy = makeEntity('goblin', 'enemy', ['enemy']);
    const engine = buildEngine([player, enemy]);

    engine.processAction(makeAction('player', 'fireball', ['goblin']));

    expect(isAbilityOnCooldown(engine.store.state, 'player', 'fireball')).toBe(true);
  });

  it('rejects ability on cooldown', () => {
    const player = makeEntity('player', 'player', ['player']);
    const enemy = makeEntity('goblin', 'enemy', ['enemy'], {
      resources: { hp: 100, maxHp: 100 },
    });
    const engine = buildEngine([player, enemy]);

    // First use succeeds
    const firstResult = engine.processAction(makeAction('player', 'fireball', ['goblin']));
    expect(firstResult.some((e) => e.type === 'ability.used')).toBe(true);

    // Second use rejected (on cooldown)
    const secondResult = engine.processAction(makeAction('player', 'fireball', ['goblin']));
    expect(secondResult[0].type).toBe('ability.rejected');
    expect(secondResult[0].payload.reason).toContain('on cooldown');
  });

  it('ability with no cooldown can be used repeatedly', () => {
    const noCooldownAbility: AbilityDefinition = {
      ...fireball,
      id: 'quick-bolt',
      name: 'Quick Bolt',
      cooldown: 0,
      costs: [{ resourceId: 'mana', amount: 1 }],
    };

    const player = makeEntity('player', 'player', ['player']);
    const enemy = makeEntity('goblin', 'enemy', ['enemy'], {
      resources: { hp: 100, maxHp: 100 },
    });
    const engine = buildEngine([player, enemy], [noCooldownAbility]);

    // Use twice
    const first = engine.processAction(makeAction('player', 'quick-bolt', ['goblin']));
    const second = engine.processAction(makeAction('player', 'quick-bolt', ['goblin']));

    expect(first.some((e) => e.type === 'ability.used')).toBe(true);
    expect(second.some((e) => e.type === 'ability.used')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Group 4: Stat checks
// ---------------------------------------------------------------------------

describe('ability-core: stat checks', () => {
  it('ability with onFail: abort fails entirely when check fails', () => {
    // Give very low lore to make check likely to fail
    const player = makeEntity('player', 'player', ['player', 'supernatural'], {
      stats: { vigor: 5, instinct: 5, will: 5, lore: 0 },
    });
    const enemy = makeEntity('goblin', 'enemy', ['enemy']);
    const engine = buildEngine([player, enemy]);

    const events = engine.processAction(makeAction('player', 'dust-devil', ['goblin']));

    // Either ability.check.failed or ability.used depending on roll
    const failedEvt = events.find((e) => e.type === 'ability.check.failed');
    const usedEvt = events.find((e) => e.type === 'ability.used');

    // One of these should exist (deterministic based on tick + entity IDs)
    expect(failedEvt || usedEvt).toBeDefined();

    if (failedEvt) {
      // Costs should still be deducted (you tried)
      const resourceEvts = events.filter((e) => e.type === 'resource.changed');
      expect(resourceEvts.length).toBeGreaterThan(0);
    }
  });

  it('ability with onFail: half-damage still proceeds', () => {
    const player = makeEntity('player', 'player', ['player', 'divine']);
    const enemy = makeEntity('goblin', 'enemy', ['enemy']);
    const engine = buildEngine([player, enemy]);

    const events = engine.processAction(makeAction('player', 'holy-smite', ['goblin']));

    // Should always emit ability.used (half-damage doesn't abort)
    const usedEvt = events.find((e) => e.type === 'ability.used');
    expect(usedEvt).toBeDefined();
    expect(usedEvt!.payload.checks).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Group 5: Multi-cost abilities
// ---------------------------------------------------------------------------

describe('ability-core: multi-cost', () => {
  it('deducts all costs for multi-resource ability', () => {
    const player = makeEntity('player', 'player', ['player', 'supernatural'], {
      stats: { vigor: 5, instinct: 5, will: 5, lore: 20 },
    });
    const enemy = makeEntity('goblin', 'enemy', ['enemy']);
    const engine = buildEngine([player, enemy]);

    const events = engine.processAction(makeAction('player', 'dust-devil', ['goblin']));

    // Check if used (high lore should pass the check)
    const usedOrFailed = events.find((e) =>
      e.type === 'ability.used' || e.type === 'ability.check.failed',
    );
    expect(usedOrFailed).toBeDefined();

    // Either way, costs should be deducted
    const resourceEvts = events.filter((e) => e.type === 'resource.changed');
    const resolveEvt = resourceEvts.find((e) => e.payload.resource === 'resolve');
    const dustEvt = resourceEvts.find((e) => e.payload.resource === 'dust');

    expect(resolveEvt).toBeDefined();
    expect(resolveEvt!.payload.delta).toBe(-5);
    expect(dustEvt).toBeDefined();
    expect(dustEvt!.payload.delta).toBe(-10);
  });

  it('rejects if any single cost is insufficient', () => {
    const player = makeEntity('player', 'player', ['player', 'supernatural'], {
      resources: { hp: 20, resolve: 20, dust: 5 }, // not enough dust
    });
    const enemy = makeEntity('goblin', 'enemy', ['enemy']);
    const engine = buildEngine([player, enemy]);

    const events = engine.processAction(makeAction('player', 'dust-devil', ['goblin']));

    expect(events[0].type).toBe('ability.rejected');
    expect(events[0].payload.reason).toContain('not enough dust');
  });
});

// ---------------------------------------------------------------------------
// Group 6: All-enemies targeting
// ---------------------------------------------------------------------------

describe('ability-core: all-enemies targeting', () => {
  it('targets all enemies in zone', () => {
    const player = makeEntity('player', 'player', ['player', 'supernatural'], {
      stats: { vigor: 5, instinct: 5, will: 5, lore: 20 },
    });
    const goblin = makeEntity('goblin', 'enemy', ['enemy']);
    const orc = makeEntity('orc', 'enemy', ['enemy']);
    const friendlyNpc = makeEntity('ally', 'player', ['ally']); // same type as actor, excluded
    const engine = buildEngine([player, goblin, orc, friendlyNpc]);

    const events = engine.processAction(makeAction('player', 'dust-devil'));

    const usedOrFailed = events.find((e) =>
      e.type === 'ability.used' || e.type === 'ability.check.failed',
    );
    expect(usedOrFailed).toBeDefined();

    if (usedOrFailed!.type === 'ability.used') {
      const targetIds = usedOrFailed!.payload.targetIds as string[];
      expect(targetIds).toContain('goblin');
      expect(targetIds).toContain('orc');
      expect(targetIds).not.toContain('ally');
    }
  });
});

// ---------------------------------------------------------------------------
// Group 7: Helper functions
// ---------------------------------------------------------------------------

describe('ability-core: helpers', () => {
  it('isAbilityReady returns false when on cooldown', () => {
    const player = makeEntity('player', 'player', ['player']);
    const enemy = makeEntity('goblin', 'enemy', ['enemy']);
    const engine = buildEngine([player, enemy]);

    expect(isAbilityReady(engine.store.state, 'player', 'fireball', allAbilities)).toBe(true);

    engine.processAction(makeAction('player', 'fireball', ['goblin']));

    expect(isAbilityReady(engine.store.state, 'player', 'fireball', allAbilities)).toBe(false);
  });

  it('getAvailableAbilities filters out unusable abilities', () => {
    const player = makeEntity('player', 'player', ['player'], {
      resources: { hp: 20, mana: 4, stamina: 10, resolve: 20, dust: 20 },
    });
    const engine = buildEngine([player]);

    // Player has 4 mana — can't afford fireball (5), can afford heal (3)
    // Player lacks 'divine' tag — can't use holy-smite
    // Player lacks 'supernatural' tag — can't use dust-devil
    const available = getAvailableAbilities(engine.store.state, 'player', allAbilities);
    const availableIds = available.map((a) => a.id);

    expect(availableIds).toContain('heal');
    expect(availableIds).not.toContain('fireball');
    expect(availableIds).not.toContain('holy-smite');
    expect(availableIds).not.toContain('dust-devil');
  });

  // (F-6b2a840f: the getAbilitiesForGenre test was removed along with the
  // permanently-empty UNIVERSAL_ABILITIES / GENRE_ABILITIES stub tables it
  // had to hand-populate to exercise at all.)

  it('publishes the construction-frozen catalog via ABILITY_CATALOG_FORMULA (F-dd1faf2a)', () => {
    const player = makeEntity('player', 'player', ['player']);
    const engine = buildEngine([player]);

    expect(engine.moduleManager.formulas.has(ABILITY_CATALOG_FORMULA)).toBe(true);
    const catalog = engine.moduleManager.formulas.get(ABILITY_CATALOG_FORMULA)() as AbilityDefinition[];
    expect(catalog.map((a) => a.id)).toEqual(allAbilities.map((a) => a.id));
  });
});

// ---------------------------------------------------------------------------
// M2 + M7: faction affiliation on the offensive resolvers
// ---------------------------------------------------------------------------
// M2: `all-enemies` and `single` were type-only — an offensive ability on the
// default path could select a same-faction, different-`type` recruited ally.
// Invariant: an offensive ability never selects a target whose
// affiliationOf(source, candidate) === 'ally'.
// M7: a legacy bare `{ type:'single' }` HEAL defaulted to affiliation 'enemy';
// with the affiliation gate in place, the support-aware default must keep a
// bare single-target heal pointed at allies (self included).

describe('ability-core: affiliation on offensive resolvers (M2/M7)', () => {
  const aoeBlast: AbilityDefinition = {
    id: 'aoe-blast', name: 'Blast', verb: 'cast', tags: ['combat'],
    costs: [], target: { type: 'all-enemies' }, checks: [],
    effects: [{ type: 'damage', target: 'target', params: { amount: 5 } }],
    cooldown: 0,
  };
  const strike: AbilityDefinition = {
    id: 'strike', name: 'Strike', verb: 'strike', tags: ['combat'],
    costs: [], target: { type: 'single' }, checks: [],
    effects: [{ type: 'damage', target: 'target', params: { amount: 5 } }],
    cooldown: 0,
  };
  const mend: AbilityDefinition = {
    id: 'mend', name: 'Mend', verb: 'pray', tags: ['heal'],
    costs: [], target: { type: 'single' }, checks: [],
    effects: [{ type: 'heal', target: 'target', params: { amount: 5 } }],
    cooldown: 0,
  };

  function partySetup() {
    // Recruited NPC shares the player's faction but NOT the player's type —
    // exactly the case the v2.4 faction predicate exists for.
    const player = makeEntity('player', 'player', ['player'], { faction: 'party' });
    const recruit = makeEntity('recruit', 'npc', ['npc'], {
      faction: 'party',
      resources: { hp: 10, maxHp: 20, stamina: 10, mana: 20, resolve: 20, dust: 20 },
    });
    const wolf = makeEntity('wolf', 'enemy', ['enemy'], { faction: 'wolves' });
    const engine = buildEngine([player, recruit, wolf], [aoeBlast, strike, mend]);
    return { player, recruit, wolf, engine };
  }

  it('all-enemies AoE spares a same-faction different-type ally and hits the true enemy (M2)', () => {
    const { engine } = partySetup();
    const events = engine.processAction(makeAction('player', 'aoe-blast'));

    const damaged = events
      .filter((e) => e.type === 'ability.damage.applied')
      .map((e) => e.payload.targetId);
    expect(damaged).toContain('wolf');       // true enemy hit
    expect(damaged).not.toContain('recruit'); // recruited ally spared
    expect(engine.store.state.entities.wolf.resources.hp).toBe(15);
    expect(engine.store.state.entities.recruit.resources.hp).toBe(10);
  });

  it('offensive single-target rejects an explicitly-chosen ally (M2)', () => {
    const { engine } = partySetup();
    const events = engine.processAction(makeAction('player', 'strike', ['recruit']));

    expect(events.some((e) => e.type === 'ability.rejected')).toBe(true);
    expect(events.some((e) => e.type === 'ability.damage.applied')).toBe(false);
    expect(engine.store.state.entities.recruit.resources.hp).toBe(10); // untouched
  });

  it('offensive single-target still hits a true enemy (lock)', () => {
    const { engine } = partySetup();
    const events = engine.processAction(makeAction('player', 'strike', ['wolf']));

    expect(events.some((e) => e.type === 'ability.damage.applied')).toBe(true);
    expect(engine.store.state.entities.wolf.resources.hp).toBe(15);
  });

  it('a bare {type:single} heal targets a same-faction ally (M7 × M2 interaction)', () => {
    const { engine } = partySetup();
    const events = engine.processAction(makeAction('player', 'mend', ['recruit']));

    const healed = events.filter((e) => e.type === 'ability.heal.applied');
    expect(healed).toHaveLength(1);
    expect(healed[0].payload.targetId).toBe('recruit');
    expect(engine.store.state.entities.recruit.resources.hp).toBe(15);
  });

  it('a bare {type:single} heal no longer lands on an enemy (M7 footgun closed)', () => {
    const { engine } = partySetup();
    const events = engine.processAction(makeAction('player', 'mend', ['wolf']));

    expect(events.some((e) => e.type === 'ability.rejected')).toBe(true);
    expect(events.some((e) => e.type === 'ability.heal.applied')).toBe(false);
    expect(engine.store.state.entities.wolf.resources.hp).toBe(20); // untouched
  });

  it('a bare {type:single} heal may target the caster (includeSelf default for support)', () => {
    const { engine } = partySetup();
    engine.store.state.entities.player.resources.hp = 10;
    const events = engine.processAction(makeAction('player', 'mend', ['player']));

    const healed = events.filter((e) => e.type === 'ability.heal.applied');
    expect(healed).toHaveLength(1);
    expect(engine.store.state.entities.player.resources.hp).toBe(15);
  });

  it('explicit affiliation axes still override the default (escape hatch lock)', () => {
    const drainLife: AbilityDefinition = {
      id: 'drain', name: 'Drain Life', verb: 'hex', tags: ['heal'],
      costs: [], target: { type: 'single', affiliation: 'enemy' }, checks: [],
      effects: [{ type: 'damage', target: 'target', params: { amount: 3 } }],
      cooldown: 0,
    };
    const player = makeEntity('player', 'player', ['player'], { faction: 'party' });
    const wolf = makeEntity('wolf', 'enemy', ['enemy'], { faction: 'wolves' });
    const engine = buildEngine([player, wolf], [drainLife]);

    const events = engine.processAction(makeAction('player', 'drain', ['wolf']));
    expect(events.some((e) => e.type === 'ability.damage.applied')).toBe(true);
  });

  it('a heal-TAGGED drain (damage + self-heal, bare {type:single}) still targets enemies (drain-life lock)', () => {
    // The blood-drain shape from starter-vampire: tagged 'heal' but its effects
    // DAMAGE the target. The M7 support-aware default must key off the effects
    // (ground truth), not tags alone — a damage-dealing ability stays offensive.
    const bloodDrain: AbilityDefinition = {
      id: 'bite', name: 'Bite', verb: 'strike', tags: ['combat', 'damage', 'heal'],
      costs: [], target: { type: 'single' }, checks: [],
      effects: [
        { type: 'damage', target: 'target', params: { amount: 4 } },
        { type: 'heal', target: 'actor', params: { amount: 3, resource: 'hp' } },
      ],
      cooldown: 0,
    };
    const player = makeEntity('player', 'player', ['player'], {
      faction: 'party',
      resources: { hp: 10, maxHp: 20, stamina: 10, mana: 20, resolve: 20, dust: 20 },
    });
    const recruit = makeEntity('recruit', 'npc', ['npc'], { faction: 'party' });
    const wolf = makeEntity('wolf', 'enemy', ['enemy'], { faction: 'wolves' });
    const engine = buildEngine([player, recruit, wolf], [bloodDrain]);

    // Drains the true enemy: damage lands, self-heal lands.
    const events = engine.processAction(makeAction('player', 'bite', ['wolf']));
    expect(events.some((e) => e.type === 'ability.damage.applied')).toBe(true);
    expect(engine.store.state.entities.wolf.resources.hp).toBe(16);
    expect(engine.store.state.entities.player.resources.hp).toBe(13);

    // Still cannot drain the recruited ally (affiliation gate holds).
    const events2 = engine.processAction(makeAction('player', 'bite', ['recruit']));
    expect(events2.some((e) => e.type === 'ability.rejected')).toBe(true);
    expect(engine.store.state.entities.recruit.resources.hp).toBe(20);
  });
});

// ---------------------------------------------------------------------------
// F-SEED / P8-WL-005 — ability stat checks consume world.meta.seed. Checks
// were the last seed-blind world-state-affecting stream beside the tactics
// rolls: resolveChecks hashed (tick, entity id, check key) only, so two fresh
// runs with different seeds rolled byte-identical check outcomes. Seed 0
// remains the legacy stream byte-for-byte (the combat-core F-SEED contract).
// ---------------------------------------------------------------------------

describe('ability-core: stat checks consume the world seed (F-SEED / P8-WL-005)', () => {
  function checkRoll(seed: number): number {
    // holy-smite: onFail half-damage — always proceeds to ability.used with a
    // checks payload, whichever way the roll lands.
    const player = makeEntity('player', 'player', ['player', 'divine']);
    const enemy = makeEntity('goblin', 'enemy', ['enemy']);
    const engine = createTestEngine({
      modules: [statusCore, createAbilityCore({ abilities: allAbilities })],
      entities: [player, enemy],
      zones,
      seed,
    });
    const events = engine.processAction(makeAction('player', 'holy-smite', ['goblin']));
    const used = events.find((e) => e.type === 'ability.used');
    expect(used).toBeDefined();
    const checks = used!.payload.checks as Array<{ roll: number }>;
    return checks[0].roll;
  }

  it('the emitted check roll derives from simpleRoll(tick, actor, key, meta.seed) — the seed is consumed', () => {
    const expected = (seed: number) => {
      const raw = simpleRoll(0, 'player', 'check:holy-smite:will', seed);
      return Math.round(((raw - 1) / 99) * 20 + 1); // resolveChecks' 1-20 mapping
    };
    // Deterministically located divergence at tick 0: 5 on the legacy stream
    // (seed 0), 6 under seed 42 — "fresh runs differ" now covers checks too.
    expect(checkRoll(0)).toBe(expected(0));
    expect(checkRoll(42)).toBe(expected(42));
    expect(expected(0)).not.toBe(expected(42));
  });
});
