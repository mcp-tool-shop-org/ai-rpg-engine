// world-stack (F-ENG005-build-world-stack) — the strategic-tier one-call
// assembly. Two test families:
//
//   1. BUILDER UNIT TESTS — composition and order, presence-optional
//      encounter-spawn, warn-and-degrade on unspawnable content, and a
//      pass-through PROBE per config concern: each probe drives an engine
//      built from the stack and observes the concern's own state surface
//      (hazard drains a resource, faction roster lands in the cognition
//      namespace, custom defeat-fallout tuning moves the reputation ledger by
//      the custom amount, propagationDelay stamps the pending effect, spawn
//      content actually spawns through the world tick).
//
//   2. PER-STARTER STRUCTURAL PINS — the behavior-preservation contract for
//      the refactor that moved all ten shipped starters onto buildWorldStack.
//      Each pin hardcodes the starter's registered module id list LIFTED FROM
//      THE PRE-REFACTOR setup.ts (captured by enumerating the module manager
//      of a freshly built pre-refactor engine) and asserts the post-refactor
//      engine registers exactly that list. Nine starters are pinned
//      order-identical. Gladiator is pinned to the same SET with one adjacent
//      swap (encounter-spawn now registers before its boss-phase listener,
//      not after): the swap is inert because createEncounterSpawn.register()
//      subscribes to no events, registers no verbs, and emits nothing — it
//      only claims a persistence namespace and stores content in a
//      module-side registry keyed by gameId. Measured proof: a fresh
//      createGame(42) world serialized after three played rounds is
//      byte-identical pre/post refactor for the nine, and deep-equal
//      (key-order-insensitive) for gladiator — the lone diff is the JSON key
//      order of two adjacent world.modules namespaces with identical values.

import { describe, it, expect } from 'vitest';
import { Engine, createTestEngine } from '@ai-rpg-engine/core';
import type { EngineModule, EntityState, ZoneState, WorldState } from '@ai-rpg-engine/core';
import type { QuestDefinition } from '@ai-rpg-engine/content-schema';
import { traversalCore } from './traversal-core.js';
import { createCognitionCore, getCognition, setBelief } from './cognition-core.js';
import { createPerceptionFilter } from './perception-filter.js';
import { runWorldTick } from './world-tick.js';
import type { EncounterDefinition } from './combat-roles.js';
import type { PresentationRule } from './observer-presentation.js';
import { buildWorldStack } from './world-stack.js';
import { getDistrictEconomy, setDistrictEconomy } from './economy-core.js';
import type { SupplyCategory, SupplyLevel } from './economy-core.js';

// The ten shipped starters — resolved to their BUILT packages (the same
// artifacts the CLI loads), so the pins verify what actually ships.
import { createGame as createColonyGame } from '@ai-rpg-engine/starter-colony';
import { createGame as createCyberpunkGame } from '@ai-rpg-engine/starter-cyberpunk';
import { createGame as createDetectiveGame } from '@ai-rpg-engine/starter-detective';
import { createGame as createFantasyGame } from '@ai-rpg-engine/starter-fantasy';
import { createGame as createGladiatorGame } from '@ai-rpg-engine/starter-gladiator';
import { createGame as createPirateGame } from '@ai-rpg-engine/starter-pirate';
import { createGame as createRoninGame } from '@ai-rpg-engine/starter-ronin';
import { createGame as createVampireGame } from '@ai-rpg-engine/starter-vampire';
import { createGame as createWeirdWestGame } from '@ai-rpg-engine/starter-weird-west';
import { createGame as createZombieGame } from '@ai-rpg-engine/starter-zombie';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Registered module ids in registration order (ModuleManager.getModules —
 *  the public accessor the CLI restore path uses for the migration seam). */
function registeredIds(engine: { moduleManager: unknown }): string[] {
  const mm = engine.moduleManager as { getModules(): readonly EngineModule[] };
  return mm.getModules().map((m) => m.id);
}

const stackIds = (config: Parameters<typeof buildWorldStack>[0] = {}) =>
  buildWorldStack(config).modules.map((m) => m.id);

/** The always-included strategic tier before world-tick joined (P8-SP-003) —
 *  kept verbatim as the pre-refactor historical baseline. */
const WORLD_STACK_PRE_WORLD_TICK = [
  'environment-core',
  'faction-cognition',
  'rumor-propagation',
  'district-core',
  'belief-provenance',
  'observer-presentation',
  'defeat-fallout',
];

/** The always-included strategic tier, in wiring order. world-tick joined
 *  this wave (P8-SP-003): the driver's slice enters the version-stamped set
 *  and the ENG-009 seam; registration is namespace-only except the
 *  `resolve-pressure` verb (F-04dece4f) and no event subscriptions.
 *  economy-core + trade-core join THIS wave (F-d0b5edb5/F-6c3e4fde), inserted
 *  right after district-core — the same district roster it reads. economy-
 *  core is namespace-only like world-tick; trade-core registers exactly one
 *  new verb ('sell') and subscribes to no events, so neither addition
 *  touches any EXISTING module's own wiring or verb set. companion-core
 *  joins the SAME wave (F-7d5c3e28), inserted right after trade-core: it
 *  registers exactly one new verb ('recruit') and its own namespace, no
 *  config, no event subscriptions — same additive, behavior-inert-to-
 *  everything-else contract as its two siblings above. crafting-core joins a
 *  later wave (F-6631dd57), inserted right after companion-core: it
 *  registers four new verbs ('salvage'/'craft'/'repair'/'modify'), NO
 *  persistence namespace (material state already lives on actor.custom), and
 *  subscribes to no events — same additive, behavior-inert-to-everything-else
 *  contract as its three siblings above. */
const WORLD_STACK_DEFAULT = [
  ...WORLD_STACK_PRE_WORLD_TICK.slice(0, 4), // environment-core, faction-cognition, rumor-propagation, district-core
  'economy-core',
  'zone-state-core',
  'trade-core',
  'companion-core',
  // F-v3-npc-agency (v3.0): named-NPC individual agency — the write-wire for
  // runNpcAgencyTick (npc-agency.ts), previously fully authored and
  // unit-tested with ZERO production callers. Always-on, no config; inserted
  // right after companion-core (a companion IS a named NPC). Namespace-only
  // (no verb, no eager namespace default of its own — see createNpcAgency's
  // own header), so this addition is behavior-inert to every OTHER module's
  // wiring, same "additive, behavior-inert-to-everything-else" contract its
  // siblings below already have. Recomputed from the REAL built module list
  // (registeredIds against a freshly built starter), not guessed.
  'npc-agency',
  'faction-agency',
  'player-leverage',
  'crafting-core',
  'opportunity-core',
  ...WORLD_STACK_PRE_WORLD_TICK.slice(4), // belief-provenance, observer-presentation, defeat-fallout
  'world-tick',
];

// --- Probe fixtures --------------------------------------------------------

const probeZones: ZoneState[] = [
  { id: 'zone-a', roomId: 'r', name: 'Zone A', tags: ['safe'], neighbors: ['zone-b'] },
  {
    id: 'zone-b',
    roomId: 'r',
    name: 'Zone B',
    tags: ['hostile'],
    neighbors: ['zone-a'],
    hazards: ['probe-haz'],
  },
];

const probeDistricts = [
  { id: 'probe-district', name: 'Probe District', zoneIds: ['zone-b'], tags: [] },
];

const makeHero = (): EntityState => ({
  id: 'hero',
  blueprintId: 'hero',
  type: 'player',
  name: 'Hero',
  tags: ['player'],
  stats: { vigor: 5 },
  resources: { hp: 20, stamina: 10 },
  statuses: [],
  zoneId: 'zone-a',
});

const makeThug = (): EntityState => ({
  id: 'thug',
  blueprintId: 'thug',
  type: 'enemy',
  name: 'Thug',
  tags: ['enemy'],
  stats: { vigor: 3 },
  resources: { hp: 5 },
  statuses: [],
  zoneId: 'zone-b',
});

/** Minimal valid quest for the presence-flag + pass-through probes: offered
 *  on entering zone-b, completed by returning to zone-a. No rewards — the
 *  probe watches the loop itself, not the grant path (quest-core.test.ts
 *  owns rewards). */
const probeQuest: QuestDefinition = {
  id: 'probe-quest',
  name: 'Probe Quest',
  triggers: [
    {
      event: 'world.zone.entered',
      condition: { type: 'payload-equals', params: { key: 'zoneId', value: 'zone-b' } },
      effect: { type: 'offer', params: {} },
    },
  ],
  stages: [
    {
      id: 'go-home',
      name: 'Go Home',
      triggers: [
        {
          event: 'world.zone.entered',
          condition: { type: 'payload-equals', params: { key: 'zoneId', value: 'zone-a' } },
          effect: { type: 'advance', params: {} },
        },
      ],
    },
  ],
};

type StackConfig = Parameters<typeof buildWorldStack>[0];

/** Engine with the stack's documented prerequisites: cognition-core + perception-filter. */
function makeStackEngine(config: StackConfig = {}, extraEntities: EntityState[] = []) {
  return createTestEngine({
    modules: [
      traversalCore,
      createCognitionCore(),
      createPerceptionFilter(),
      ...buildWorldStack({
        factions: [{ factionId: 'probe-faction', entityIds: ['thug'], cohesion: 0.42 }],
        districts: probeDistricts,
        ...config,
      }).modules,
    ],
    entities: [makeHero(), makeThug(), ...extraEntities],
    zones: probeZones,
    startZone: 'zone-a',
    seed: 7,
  });
}

// ---------------------------------------------------------------------------
// 1. Builder unit tests — composition, flags, warnings
// ---------------------------------------------------------------------------

describe('buildWorldStack — composition', () => {
  it('default composition is the sixteen always-on strategic modules, in wiring order', () => {
    const stack = buildWorldStack();
    expect(stack.modules.map((m) => m.id)).toEqual(WORLD_STACK_DEFAULT);
    expect(stack.warnings).toEqual([]);
  });

  it('encounterSpawn presence appends the encounter-spawn module last; omission excludes it', () => {
    expect(stackIds()).not.toContain('encounter-spawn');
    const withSpawn = stackIds({
      encounterSpawn: { gameId: 'g', encounters: [], entityTemplates: [], zoneTables: {} },
    });
    expect(withSpawn).toEqual([...WORLD_STACK_DEFAULT, 'encounter-spawn']);
  });

  it('quests presence appends the quest-core module; omission excludes it (flag both ways)', () => {
    expect(stackIds()).not.toContain('quest-core');
    const withQuests = stackIds({ quests: { gameId: 'g', quests: [probeQuest] } });
    expect(withQuests).toEqual([...WORLD_STACK_DEFAULT, 'quest-core']);
  });

  it('quests + encounterSpawn compose: both presence-optional modules append after the default eight', () => {
    const both = stackIds({
      encounterSpawn: { gameId: 'g', encounters: [], entityTemplates: [], zoneTables: {} },
      quests: { gameId: 'g', quests: [probeQuest] },
    });
    expect(both).toEqual([...WORLD_STACK_DEFAULT, 'encounter-spawn', 'quest-core']);
  });

  it('fail-loud: invalid quest content THROWS at assembly (quest-core contract, not a warning)', () => {
    const dead: QuestDefinition = { id: 'dead', name: 'Dead Quest', stages: [], triggers: [] };
    expect(() => buildWorldStack({ quests: { gameId: 'g', quests: [dead] } })).toThrow(
      /quest-core: invalid quest content/,
    );
  });

  it('registration fails loudly when the documented prerequisite (cognition-core) is missing', () => {
    expect(
      () =>
        new Engine({
          manifest: {
            id: 'no-prereq',
            title: 'No Prereq',
            version: '0.0.0',
            engineVersion: '0.1.0',
            ruleset: 'test',
            modules: [],
            contentPacks: [],
          },
          modules: buildWorldStack().modules,
        }),
    ).toThrow(/faction-cognition.*depends on.*cognition-core/);
  });

  it('warn-and-degrade: unspawnable encounter table entries surface as warnings', () => {
    const stack = buildWorldStack({
      encounterSpawn: {
        gameId: 'g',
        encounters: [],
        entityTemplates: [],
        zoneTables: { 'zone-b': ['not-authored'] },
      },
    });
    expect(stack.warnings).toHaveLength(1);
    expect(stack.warnings[0]).toContain('not-authored');
    expect(stack.warnings[0]).toContain('encounterSpawn:');
    // Warn, not fail: the module is still included (runtime filter fails closed).
    expect(stack.modules.map((m) => m.id)).toContain('encounter-spawn');
  });

  it('valid spawn content produces zero warnings', () => {
    const raider: EntityState = { ...makeThug(), id: 'raider', name: 'Raider' };
    const ambush: EncounterDefinition = {
      id: 'ambush-1',
      name: 'Ambush',
      participants: [{ entityId: 'raider' }],
      composition: 'ambush',
    };
    const stack = buildWorldStack({
      encounterSpawn: {
        gameId: 'g',
        encounters: [ambush],
        entityTemplates: [raider],
        zoneTables: { 'zone-b': ['ambush-1'] },
      },
    });
    expect(stack.warnings).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 1b. Config pass-through probes — each concern reaches its module factory
// ---------------------------------------------------------------------------

describe('buildWorldStack — config pass-through probes', () => {
  it('environment: an authored hazard fires on zone entry (hazards reached environment-core)', () => {
    const engine = makeStackEngine({
      environment: {
        hazards: [
          {
            id: 'probe-haz',
            triggerOn: 'world.zone.entered',
            condition: (zone) => zone.hazards?.includes('probe-haz') ?? false,
            effect: (_zone, entity) => {
              entity.resources.stamina = Math.max(0, (entity.resources.stamina ?? 0) - 4);
              return [];
            },
          },
        ],
      },
    });
    engine.submitAction('move', { targetIds: ['zone-b'] });
    expect(engine.world.entities['hero'].resources.stamina).toBe(6);
  });

  it('quests: an authored quest offers and completes through the stack engine’s live event stream', () => {
    const engine = makeStackEngine({ quests: { gameId: 'probe', quests: [probeQuest] } });

    engine.submitAction('move', { targetIds: ['zone-b'] });
    expect(engine.world.quests['probe-quest']?.status).toBe('active');
    expect(engine.world.eventLog.some((e) => e.type === 'quest.offered')).toBe(true);

    engine.submitAction('move', { targetIds: ['zone-a'] });
    expect(engine.world.quests['probe-quest']?.status).toBe('completed');
    expect(engine.world.eventLog.some((e) => e.type === 'quest.completed')).toBe(true);
  });

  it('factions: the roster (members + cohesion) lands in the faction-cognition namespace', () => {
    const engine = makeStackEngine();
    const state = engine.world.modules['faction-cognition'] as {
      factionMembers: Record<string, string[]>;
      membership: Record<string, string>;
      factionCognition: Record<string, { cohesion: number }>;
    };
    expect(state.factionMembers['probe-faction']).toEqual(['thug']);
    expect(state.membership['thug']).toBe('probe-faction');
    expect(state.factionCognition['probe-faction'].cohesion).toBe(0.42);
  });

  it('districts: zone-to-district mapping lands in the district-core namespace', () => {
    const engine = makeStackEngine();
    const state = engine.world.modules['district-core'] as {
      zoneToDistrict: Record<string, string>;
      districts: Record<string, unknown>;
    };
    expect(state.zoneToDistrict['zone-b']).toBe('probe-district');
    expect(state.districts['probe-district']).toBeDefined();
  });

  it('craftingGenre (F-6631dd57): reaches createCraftingCore — a genre-flavored recipe resolves only when configured', () => {
    const withoutGenre = makeStackEngine();
    withoutGenre.submitAction('move', { targetIds: ['zone-b'] }); // into probe-district
    withoutGenre.world.entities['hero'].custom = { 'materials.medicine': 3 };
    const rejected = withoutGenre.submitAction('craft', { parameters: { recipeId: 'craft-potion' } });
    expect(rejected.some((e) => e.type === 'item.crafted')).toBe(false);

    const withGenre = makeStackEngine({ craftingGenre: 'fantasy' });
    withGenre.submitAction('move', { targetIds: ['zone-b'] });
    withGenre.world.entities['hero'].custom = { 'materials.medicine': 3 };
    const crafted = withGenre.submitAction('craft', { parameters: { recipeId: 'craft-potion' } });
    expect(crafted.some((e) => e.type === 'item.crafted')).toBe(true);
    expect(withGenre.world.entities['hero'].inventory).toContain('craft-potion');
  });

  it('economyGenre (F-V31-ECON-GENRE): reaches createEconomyCore — a genre-flavored seed resolves only when configured', () => {
    const withoutGenre = makeStackEngine();
    const baseline = getDistrictEconomy(withoutGenre.world, 'probe-district');
    // probe-district has tags: [] (no TAG_SUPPLY_MODIFIERS entries apply), so
    // an unconfigured economyGenre seeds pure BASELINE (economy-core.ts, 50)
    // for every category.
    expect(baseline?.supplies.medicine.level).toBe(50);

    const withGenre = makeStackEngine({ economyGenre: 'fantasy' });
    const flavored = getDistrictEconomy(withGenre.world, 'probe-district');
    // GENRE_SUPPLY_DEFAULTS.fantasy.medicine is 40 (economy-core.ts) — this
    // only resolves when economyGenre actually reaches createEconomyCore,
    // not the BASELINE fallback above.
    expect(flavored?.supplies.medicine.level).toBe(40);
  });

  it('crafting: salvage writes materials through a real stack-built engine (crafting-core reaches actor.custom with zero starter config)', () => {
    const engine = makeStackEngine();
    engine.world.entities['hero'].inventory = ['iron-sword'];

    const events = engine.submitAction('salvage', { targetIds: ['iron-sword'] });

    expect(events.some((e) => e.type === 'item.salvaged')).toBe(true);
    expect(engine.world.entities['hero'].inventory).not.toContain('iron-sword');
    expect(engine.world.entities['hero'].custom?.['materials.components']).toBe(1);
  });

  it('presentationRules: a custom rule changes the observer-presentation registry id', () => {
    const rule: PresentationRule = {
      id: 'probe-rule',
      eventPatterns: ['world.zone.entered'],
      condition: () => false,
      transform: (event) => event,
    };
    const withRule = makeStackEngine({ presentationRules: [rule] });
    const without = makeStackEngine();
    const registryId = (engine: typeof withRule) =>
      (engine.world.modules['observer-presentation'] as { _registryId: string })._registryId;
    expect(registryId(withRule)).toContain('probe-rule');
    expect(registryId(without)).toBe('op:builtin');
  });

  it('defeatFallout + playerId + factions: a player kill moves the ledgers by the CUSTOM amounts', () => {
    const engine = makeStackEngine({
      playerId: 'hero',
      defeatFallout: { reputationPerKill: -7, heatPerKill: 3 },
    });
    engine.store.emitEvent('combat.entity.defeated', {
      entityId: 'thug',
      entityName: 'Thug',
      defeatedBy: 'hero',
    });
    // Custom tuning reached defeat-fallout (defaults are -10 / +5).
    expect(engine.world.globals['reputation_probe-faction']).toBe(-7);
    expect(engine.world.globals['player_heat']).toBe(3);
    // And defeat-fallout resolved the district through district-core's mapping.
    expect(engine.world.globals['district_probe-district_safety']).toBe(-3);
  });

  it('rumors: propagationDelay stamps the pending propagation (delay reached rumor-propagation)', () => {
    const witness: EntityState = {
      id: 'witness',
      blueprintId: 'witness',
      type: 'npc',
      name: 'Witness',
      tags: ['npc'],
      stats: {},
      resources: { hp: 5 },
      statuses: [],
      zoneId: 'zone-b',
      ai: { profileId: 'cautious', goals: [], fears: [], alertLevel: 0, knowledge: {} },
    };
    const engine = makeStackEngine(
      {
        factions: [{ factionId: 'probe-faction', entityIds: ['witness'], cohesion: 0.42 }],
        rumors: { propagationDelay: 7 },
      },
      [witness],
    );
    // The witness holds a confident belief that the hero is present…
    setBelief(getCognition(engine.world, 'witness'), 'hero', 'present', true, 0.9, 'seen', 0);
    // …and the hero walking into the witness's zone triggers propagation.
    engine.store.emitEvent('world.zone.entered', { zoneId: 'zone-b' }, { actorId: 'hero' });
    const pending = engine.world.pending.find((p) => p.type === 'rumor.belief.propagated');
    expect(pending).toBeDefined();
    // Last matching event; .findLast needs the es2023 lib and this repo targets ES2022.
    const trigger = [...engine.world.eventLog].reverse().find((e) => e.type === 'world.zone.entered');
    expect(pending!.executeAtTick).toBe(trigger!.tick + 7);
  });

  it('encounterSpawn: registered content spawns through the world tick (the tick chain is intact)', () => {
    const raider: EntityState = {
      ...makeThug(),
      id: 'raider',
      name: 'Raider',
      tags: ['enemy', 'role:skirmisher'],
      zoneId: 'nowhere',
    };
    const ambush: EncounterDefinition = {
      id: 'probe-ambush',
      name: 'Probe Ambush',
      participants: [{ entityId: 'raider' }],
      composition: 'ambush',
      narrativeHooks: { tone: 'sudden', trigger: 'Boots scrape the gravel.' },
    };
    const engine = makeStackEngine({
      encounterSpawn: {
        gameId: 'test-harness', // createTestEngine's manifest id — the registry key
        encounters: [ambush],
        entityTemplates: [raider],
        zoneTables: { 'zone-b': ['probe-ambush'] },
      },
    });
    // Chance caps below 1, so walk entries until the deterministic roll lands
    // (bounded loop — the encounter-spawn suite's own forcing idiom).
    let spawned = false;
    for (let i = 0; i < 30 && !spawned; i++) {
      engine.submitAction('move', { targetIds: ['zone-b'] });
      spawned = runWorldTick(engine).encounters.length > 0;
      engine.submitAction('move', { targetIds: ['zone-a'] });
    }
    expect(spawned).toBe(true);
    const event = engine.world.eventLog.find((e) => e.type === 'encounter.spawned');
    expect(event).toBeDefined();
    expect(event!.payload.encounterId).toBe('probe-ambush');
    const spawnedIds = event!.payload.spawnedEntityIds as string[];
    expect(engine.world.entities[spawnedIds[0]]).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// 2. Per-starter structural pins — behavior preservation for the refactor
// ---------------------------------------------------------------------------

// Shared prefix/suffix shapes keep the per-starter constants honest AND
// readable: every starter registers the same tactical prefix (modulo its
// pack-specific combat-resources id) and the same interaction/ability suffix.
const COMBAT_PREFIX = (resourcesId: string | null) => [
  'traversal-core',
  'status-core',
  'cognition-core',
  'engagement-core',
  'combat-review',
  'combat-core',
  'combat-tactics',
  ...(resourcesId ? [resourcesId] : []),
  'combat-intent',
  'combat-recovery',
  'combat-state-narration',
];

const CONTENT_MID = ['inventory-core', 'dialogue-core', 'perception-filter', 'progression-core'];

const WORLD_RUN = [...WORLD_STACK_DEFAULT, 'encounter-spawn'];

const ABILITY_SUFFIX = ['ability-core', 'ability-effects', 'ability-review', 'simulation-inspector'];

/**
 * Expected registered module ids per starter, in registration order — lifted
 * from the PRE-refactor setup.ts files (captured from each freshly built
 * engine's module manager before the migration to buildWorldStack). If a
 * starter's list drifts from its pre-refactor expectation, the refactor
 * stopped being behavior-preserving — that is a STOP, not a test to adapt.
 *
 * Deliberate amendments since the capture (all INTENDED composition changes
 * shipped with a feature, not refactor drift):
 *  - `player-leverage`, `crafting-core`, `opportunity-core` are always-on in
 *    `WORLD_STACK_DEFAULT` (v2.9 write-wires: F-677e94ad / F-6631dd57 /
 *    F-ceed887f) — so every starter's tail reflects them.
 *  - `quest-core` (after `encounter-spawn`) and `equipment-core` (after the
 *    boss-phase listener) now pin on ALL TEN starters. v2.8 shipped these on
 *    only fantasy/zombie (quest-core) and gladiator (equipment-core); the v2.9
 *    content-parity pass (F-c07d6024 / F-86b9145d) rolled equipment to the nine
 *    non-gladiator packs and quests to the eight that lacked them, so the tails
 *    are now uniform except for each pack's own `boss-phase:<name>`.
 * A starter's list drifting from its EXPECTED here means the wiring stopped
 * being intentional — that is a STOP, not a test to adapt.
 */
const EXPECTED: Record<string, string[]> = {
  colony: [
    ...COMBAT_PREFIX('combat-resources-colony'),
    ...CONTENT_MID,
    ...WORLD_RUN,
    'quest-core',
    'boss-phase:resonance_entity',
    'equipment-core',
    ...ABILITY_SUFFIX,
  ],
  cyberpunk: [
    ...COMBAT_PREFIX('combat-resources-cyberpunk'),
    ...CONTENT_MID,
    ...WORLD_RUN,
    'quest-core',
    'boss-phase:vault-overseer',
    'equipment-core',
    ...ABILITY_SUFFIX,
  ],
  detective: [
    ...COMBAT_PREFIX('combat-resources-detective'),
    ...CONTENT_MID,
    ...WORLD_RUN,
    'quest-core',
    'boss-phase:crime-boss',
    'equipment-core',
    ...ABILITY_SUFFIX,
  ],
  // Fantasy is the one starter with no combat resource profile. Authors
  // quests (F-ENG005-quest-loop-min) → quest-core joins its world stack.
  fantasy: [
    ...COMBAT_PREFIX(null),
    ...CONTENT_MID,
    ...WORLD_RUN,
    'quest-core',
    'boss-phase:crypt-warden',
    'equipment-core',
    ...ABILITY_SUFFIX,
  ],
  // Gladiator: pre-refactor order had boss-phase:arena-overlord BEFORE
  // encounter-spawn (the only starter that did). The stack registers
  // encounter-spawn directly after defeat-fallout, so the two swap — the SET
  // is unchanged (asserted separately below) and the swap is inert:
  // createEncounterSpawn.register() subscribes to no events, registers no
  // verbs, and emits nothing. Measured: pre/post fresh worlds are deep-equal;
  // the lone serialization diff is the JSON key order of these two adjacent
  // world.modules namespaces (identical values).
  gladiator: [
    ...COMBAT_PREFIX('combat-resources-gladiator'),
    ...CONTENT_MID,
    ...WORLD_RUN,
    'quest-core',
    'boss-phase:arena-overlord',
    'equipment-core',
    // item-chronicle-core: gladiator is the FIRST (and so far only) pack to
    // wire the relic-growth producer — the arena is where a weapon earns its
    // reputation. Every other pack's list is unchanged, which is the point of
    // an opt-in module: the nine that do not wire it register exactly what they
    // registered before it existed.
    'item-chronicle-core',
    ...ABILITY_SUFFIX,
  ],
  pirate: [
    ...COMBAT_PREFIX('combat-resources-pirate'),
    ...CONTENT_MID,
    ...WORLD_RUN,
    'quest-core',
    'boss-phase:drowned_guardian',
    'equipment-core',
    ...ABILITY_SUFFIX,
  ],
  ronin: [
    ...COMBAT_PREFIX('combat-resources-ronin'),
    ...CONTENT_MID,
    ...WORLD_RUN,
    'quest-core',
    'boss-phase:corrupt-samurai',
    'equipment-core',
    ...ABILITY_SUFFIX,
  ],
  vampire: [
    ...COMBAT_PREFIX('combat-resources-vampire'),
    ...CONTENT_MID,
    ...WORLD_RUN,
    'quest-core',
    'boss-phase:elder-vampire',
    'equipment-core',
    ...ABILITY_SUFFIX,
  ],
  'weird-west': [
    ...COMBAT_PREFIX('combat-resources-weird-west'),
    ...CONTENT_MID,
    ...WORLD_RUN,
    'quest-core',
    'boss-phase:mesa_crawler',
    'equipment-core',
    ...ABILITY_SUFFIX,
  ],
  // Zombie authors quests too (F-ENG005-quest-loop-min) → quest-core joins.
  zombie: [
    ...COMBAT_PREFIX('combat-resources-zombie'),
    ...CONTENT_MID,
    ...WORLD_RUN,
    'quest-core',
    'boss-phase:bloater-alpha',
    'equipment-core',
    ...ABILITY_SUFFIX,
  ],
};

const STARTERS: Array<[keyof typeof EXPECTED, (seed?: number) => { moduleManager: unknown }]> = [
  ['colony', createColonyGame],
  ['cyberpunk', createCyberpunkGame],
  ['detective', createDetectiveGame],
  ['fantasy', createFantasyGame],
  ['gladiator', createGladiatorGame],
  ['pirate', createPirateGame],
  ['ronin', createRoninGame],
  ['vampire', createVampireGame],
  ['weird-west', createWeirdWestGame],
  ['zombie', createZombieGame],
];

describe('world-stack refactor — per-starter module registration pins', () => {
  it.each(STARTERS.map(([name]) => [name] as const))(
    '%s registers exactly its pre-refactor module list',
    (name) => {
      const create = STARTERS.find(([n]) => n === name)![1];
      const ids = registeredIds(create(42));
      expect(ids).toEqual(EXPECTED[name]);
    },
  );

  it('gladiator: the module SET is the pre-refactor set plus world-tick/economy-core/trade-core/companion-core/npc-agency/player-leverage/crafting-core/opportunity-core/item-chronicle-core (order swap + P8-SP-003 + F-d0b5edb5/F-6c3e4fde + F-7d5c3e28 + F-v3-npc-agency + F-6631dd57 + F-677e94ad/F-ceed887f + relic-chronicle-P3 are the only deltas)', () => {
    // The literal pre-refactor gladiator order, boss-phase before
    // encounter-spawn — carried verbatim so the set-equality claim is
    // auditable against the captured baseline, not derived from EXPECTED.
    // world-tick, economy-core, trade-core, companion-core, npc-agency,
    // player-leverage, crafting-core, and opportunity-core are the
    // post-baseline additions (P8-SP-003's driver identity;
    // F-d0b5edb5/F-6c3e4fde's write-wire; F-7d5c3e28's recruit-verb
    // write-wire; F-v3-npc-agency's named-NPC agency write-wire;
    // F-6631dd57's salvage/craft/repair/modify write-wire; F-677e94ad's
    // leverage-verb write-wire; F-ceed887f/F-f3f2a84c's opportunity
    // spawn+resolution write-wire; the relic-chronicle cycle's P3 wiring of
    // item-chronicle-core, gladiator-only), asserted explicitly on top.
    const preRefactorOrder = [
      ...COMBAT_PREFIX('combat-resources-gladiator'),
      ...CONTENT_MID,
      ...WORLD_STACK_PRE_WORLD_TICK,
      'boss-phase:arena-overlord',
      'encounter-spawn',
      'equipment-core',
      ...ABILITY_SUFFIX,
    ];
    const ids = registeredIds(createGladiatorGame(42));
    expect([...ids].sort()).toEqual(
      [...preRefactorOrder, 'world-tick', 'economy-core', 'zone-state-core', 'trade-core', 'companion-core', 'npc-agency', 'faction-agency', 'player-leverage', 'crafting-core', 'opportunity-core', 'quest-core', 'item-chronicle-core'].sort(),
    );
  });

  it('every starter world stack is duplicate-free (the engine would throw otherwise — belt and braces)', () => {
    for (const [name, create] of STARTERS) {
      const ids = registeredIds(create(42));
      expect(new Set(ids).size, `${name} has duplicate module ids`).toBe(ids.length);
    }
  });
});

// ---------------------------------------------------------------------------
// 3. V3-GEN genre-mechanical fix — starter-level buy/craft genre resolution
// ---------------------------------------------------------------------------
//
// Real starter engines (createXGame — the same built artifacts the per-starter
// pins above verify), not the synthetic makeStackEngine probe: these tests
// prove V3-GEN-2's wiring — each starter's setup.ts now passing tradeGenre/
// craftingGenre into buildWorldStack — actually reaches the shipped starters,
// not just the builder function (the craftingGenre pass-through probe above,
// 'reaches createCraftingCore', already covers the builder-level mechanism in
// isolation). cyberpunk + pirate have GENRE_BUYABLE_STOCK/GENRE_RECIPES
// entries; gladiator does not (its bare ruleset id has no table match) — the
// three together cover both the "genre resolves" and "clean universal
// fallback" halves of V3-GEN-4.

describe('genre-mechanical fix (V3-GEN-1/2/3/4) — starter-level buy/craft genre resolution', () => {
  /**
   * Force a district's category supply comfortably above trade-core's
   * BUY_SUPPLY_FLOOR (30) regardless of the starter's own baseline — true
   * whether that baseline is genre-flavored (economyGenre now threads
   * through every starter's setup.ts, F-V31-ECON-GENRE; e.g. cyberpunk's
   * GENRE_SUPPLY_DEFAULTS.components is 60, pirate's ammunition is 45) or
   * the plain BASELINE+tags a bare id with no GENRE_SUPPLY_DEFAULTS entry
   * still falls back to (economy-core.ts, 50) — every category probed below
   * already clears the floor either way, but this helper keeps the scenario
   * deterministic against future tuning of any of those tables. What's
   * under test here is GENRE RESOLUTION (buy/craft), not supply-economy
   * tuning.
   */
  function ensureSupply(world: WorldState, districtId: string, category: SupplyCategory): void {
    const economy = getDistrictEconomy(world, districtId);
    if (!economy) throw new Error(`no district economy for ${districtId}`);
    const boosted: SupplyLevel = { category, level: 80, trend: 'stable' };
    setDistrictEconomy(world, districtId, {
      ...economy,
      supplies: { ...economy.supplies, [category]: boosted },
    });
  }

  it('cyberpunk: buy resolves cyberpunk-flavored stock, not universal', () => {
    const engine = createCyberpunkGame(42);
    // playerId 'runner' (starter-cyberpunk/src/setup.ts); starts in
    // 'street-level', already inside the 'neon-street' district.
    ensureSupply(engine.world, 'neon-street', 'components');
    engine.world.entities['runner'].resources.coin = 100000;

    // 'circuit-board' is cyberpunk-only (GENRE_BUYABLE_STOCK.cyberpunk.
    // components) — absent from DEFAULT_BUYABLE_STOCK, so success alone
    // proves genre resolution reached the real starter's buy verb.
    const events = engine.submitAction('buy', { targetIds: ['circuit-board'] });
    expect(events.some((e) => e.type === 'item.bought')).toBe(true);
    expect(engine.world.entities['runner'].inventory).toContain('circuit-board');
  });

  it('cyberpunk: craft resolves a cyberpunk-flavored recipe, not universal', () => {
    const engine = createCyberpunkGame(42);
    const runner = engine.world.entities['runner'];
    runner.custom = { ...(runner.custom ?? {}), 'materials.medicine': 2, 'materials.components': 1 };

    // 'craft-stim' is cyberpunk-only (GENRE_RECIPES.cyberpunk) — pre-fix this
    // rejected as 'unknown recipe' from every starter (the isolated mechanism
    // is covered by the craftingGenre pass-through probe above).
    const events = engine.submitAction('craft', { parameters: { recipeId: 'craft-stim' } });
    expect(events.some((e) => e.type === 'item.crafted')).toBe(true);
    expect(engine.world.entities['runner'].inventory).toContain('craft-stim');
  });

  it('pirate: buy resolves pirate-flavored stock, not universal', () => {
    const engine = createPirateGame(42);
    // playerId 'captain'; starts on 'ship-deck', which belongs to NO
    // district — move to the neighboring 'port-tavern' ('port-haven'
    // district) first, same as a real player would to reach a merchant.
    engine.submitAction('move', { targetIds: ['port-tavern'] });
    ensureSupply(engine.world, 'port-haven', 'ammunition');
    engine.world.entities['captain'].resources.coin = 100000;

    // 'cannon-shell' is pirate-only (GENRE_BUYABLE_STOCK.pirate.ammunition).
    const events = engine.submitAction('buy', { targetIds: ['cannon-shell'] });
    expect(events.some((e) => e.type === 'item.bought')).toBe(true);
    expect(engine.world.entities['captain'].inventory).toContain('cannon-shell');
  });

  it('pirate: craft resolves a pirate-flavored recipe, not universal', () => {
    const engine = createPirateGame(42);
    engine.submitAction('move', { targetIds: ['port-tavern'] });
    const captain = engine.world.entities['captain'];
    captain.custom = { ...(captain.custom ?? {}), 'materials.components': 2, 'materials.weapons': 1 };

    // 'craft-grappling-hook' is pirate-only (GENRE_RECIPES.pirate).
    const events = engine.submitAction('craft', { parameters: { recipeId: 'craft-grappling-hook' } });
    expect(events.some((e) => e.type === 'item.crafted')).toBe(true);
    expect(engine.world.entities['captain'].inventory).toContain('craft-grappling-hook');
  });

  it("gladiator: buy/craft cleanly fall back to universal — 'gladiator' has no GENRE_BUYABLE_STOCK/GENRE_RECIPES entry (honest degrade, not a residual bug)", () => {
    const engine = createGladiatorGame(42);
    // playerId 'player'; starts in 'holding-cells', already inside the
    // 'arena-grounds' district.
    ensureSupply(engine.world, 'arena-grounds', 'weapons');
    const player = engine.world.entities['player'];
    player.resources.coin = 100000;
    player.custom = { ...(player.custom ?? {}), 'materials.medicine': 2 };

    // DEFAULT_BUYABLE_STOCK's weapons entry ('short-sword') is offered...
    const bought = engine.submitAction('buy', { targetIds: ['short-sword'] });
    expect(bought.some((e) => e.type === 'item.bought')).toBe(true);
    // ...but another starter's genre-flavored item never resolves here — the
    // fallback is clean, not an accidental cross-genre leak.
    const rejectedBuy = engine.submitAction('buy', { targetIds: ['circuit-board'] });
    expect(rejectedBuy.some((e) => e.type === 'item.bought')).toBe(false);
    expect(rejectedBuy.some((e) => e.type === 'action.rejected')).toBe(true);

    // UNIVERSAL_RECIPES's 'craft-bandage' resolves...
    const crafted = engine.submitAction('craft', { parameters: { recipeId: 'craft-bandage' } });
    expect(crafted.some((e) => e.type === 'item.crafted')).toBe(true);
    // ...but a genre-gated recipe from any table entry never resolves here.
    const rejectedCraft = engine.submitAction('craft', { parameters: { recipeId: 'craft-stim' } });
    expect(rejectedCraft.some((e) => e.type === 'item.crafted')).toBe(false);
    expect(rejectedCraft.some((e) => e.type === 'action.rejected')).toBe(true);
  });
});
