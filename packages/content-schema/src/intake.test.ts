// intake.test.ts — the content → runtime seam, with its negative controls.
//
// C0 proved four ways that no route existed from a loaded pack into a
// WorldStore (docs/c0-alignment/REPORT.md §3.3). This file proves the route
// exists, converts what it claims to convert, and — the part that matters most —
// NAMES what it does not.
//
// The controls are here because the audit's headline failure was not lost data.
// It was data lost SILENTLY while an instrument reported losslessPercent: 100 on
// an export that dropped 194 fields. A converter that drops without reporting
// rebuilds that exact failure one layer down, and would pass a test suite that
// only checked what it carried.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Engine, type GameManifest, type ZoneState, type EntityState } from '@ai-rpg-engine/core';
import {
  applyContentPack,
  runLoadGate,
  zoneDefinitionToState,
  entityBlueprintToState,
  checkUnresolvedAiProfiles,
  sanitizeDiagnosticText,
  extractSessionContent,
  seedWorldFactionsFromMembership,
  MODULE_INTAKE_KEYS,
  SESSION_SCOPED_KEYS,
  CORE_INTAKE_KEYS,
  EVALUATED_NOT_MAPPED_KEYS,
  UNROUTED_DECLARED_KEYS,
  ALLOWED_PACK_KEYS,
  SIM_AFFECTING_KEYS,
  type ContentPack,
  type DroppedField,
  type IntakeChannel,
} from './index.js';

const MANIFEST: GameManifest = {
  id: 'intake-test',
  title: 'Intake Test',
  version: '1.0.0',
  engineVersion: '3.8.0',
  ruleset: 'standard-v1',
  modules: [],
  contentPacks: [],
};

function bootEngine(): Engine {
  return new Engine({ manifest: MANIFEST, seed: 71 });
}

function pathsOf(dropped: DroppedField[]): string[] {
  return dropped.map((d) => d.path).sort();
}

// --- The converters -------------------------------------------------------

describe('C1/P1 — ZoneDefinition → ZoneState', () => {
  it('carries every field C0 measured as alive, and derives roomId', () => {
    const state = zoneDefinitionToState({
      id: 'zone-yard',
      name: 'Surface Yard',
      tags: ['outdoor', 'safe'],
      neighbors: ['zone-vault'],
      light: 9,
      noise: 4,
      hazards: ['loose cobbles'],
      interactables: ['well'],
    });

    // The four fields the C0 sweep measured alive-as-rules across the catalog:
    // light 12/12, noise 12/12, neighbors 11/12, tags 8+3/12.
    expect(state.light).toBe(9);
    expect(state.noise).toBe(4);
    expect(state.neighbors).toEqual(['zone-vault']);
    expect(state.tags).toEqual(['outdoor', 'safe']);

    // roomId is DERIVED (CONTRACT §2.2): the store requires it, the definition
    // has no counterpart, and C0 measured it stored-inert in 12 of 12 worlds.
    expect(state.roomId).toBe('zone-yard');
  });

  it('defaults the two required array fields rather than emitting undefined', () => {
    const state = zoneDefinitionToState({ id: 'z', name: 'Z' });
    expect(state.tags).toEqual([]);
    expect(state.neighbors).toEqual([]);
    // Optional scalars stay absent — an explicit `undefined` would serialize
    // differently from a pack-authored zone and break byte-identical saves.
    expect('light' in state).toBe(false);
    expect('noise' in state).toBe(false);
  });

  it('leaves `stability` unset — it is alive AND unauthorable', () => {
    // C0's finding I did not expect (REPORT §6.1): stability moves 4 of 12
    // worlds and has four readers, but ZoneDefinition has no such field. C1 does
    // not invent one; making it authorable is a schema change, not a wire change.
    const state = zoneDefinitionToState({ id: 'z', name: 'Z' }) as ZoneState;
    expect(state.stability).toBeUndefined();
    expect(state.authority).toBeUndefined();
  });

  it('CONTROL: names every field it drops, with a reason', () => {
    const dropped: DroppedField[] = [];
    zoneDefinitionToState(
      {
        id: 'z',
        name: 'Z',
        description: [{ text: 'prose' }],
        exits: [{ targetZoneId: 'other', condition: { type: 'has-item', params: { id: 'rope' } } }],
        entities: ['npc-1'],
        hazards: ['loose cobbles'],
      },
      dropped,
    );

    expect(pathsOf(dropped)).toEqual([
      'zones(z).description',
      'zones(z).entities',
      'zones(z).exits',
      'zones(z).hazards',
    ]);
    for (const d of dropped) {
      expect(d.detail.length, `${d.path} needs an actionable detail`).toBeGreaterThan(20);
    }
  });

  it('does not alias the definition — the converter is clean without a store', () => {
    // This control found a real bug in the first draft: `tags: def.tags ?? []`
    // handed the definition's own array to the state. It was invisible through
    // `applyContentPack` because `addZone` structuredClones on the way in — so
    // the "store detaches" test below passed for the STORE's reason, not the
    // converter's. These functions are exported and callable without a store.
    const def = { id: 'z', name: 'Z', tags: ['a'], neighbors: ['n'] };
    const state = zoneDefinitionToState(def);
    state.tags.push('b');
    state.neighbors.push('m');
    expect(def.tags).toEqual(['a']);
    expect(def.neighbors).toEqual(['n']);
  });

  it('does not spread a string hazardRefs into character ids', () => {
    const state = zoneDefinitionToState({
      id: 'z',
      name: 'Z',
      hazardRefs: 'hazard-void-drop',
    } as unknown as Parameters<typeof zoneDefinitionToState>[0]);
    expect(state.hazardRefs).toBeUndefined();
  });

  it('copies an array hazardRefs without aliasing', () => {
    const def = { id: 'z', name: 'Z', hazardRefs: ['hazard-void-drop'] };
    const state = zoneDefinitionToState(def);
    expect(state.hazardRefs).toEqual(['hazard-void-drop']);
    state.hazardRefs!.push('other');
    expect(def.hazardRefs).toEqual(['hazard-void-drop']);
  });

  it('CONTROL: a zone with nothing droppable reports NOTHING dropped', () => {
    // The other half of the previous control. A reporter that always fires is as
    // useless as one that never does — this is what makes the drop list evidence
    // rather than decoration.
    const dropped: DroppedField[] = [];
    zoneDefinitionToState({ id: 'z', name: 'Z', tags: [], neighbors: [], light: 5 }, dropped);
    expect(dropped).toEqual([]);
  });

  it('hazards are carried AND reported inert — the sharpest C0 measurement', () => {
    // Same field, two mutations, twelve worlds: 'unstable floor' moves
    // starter-fantasy because a pack closure matches it at setup.ts:137;
    // 'loose cobbles' moves nothing anywhere. Hazard meaning is JavaScript the
    // pack ships. So the converter carries the strings faithfully and says so.
    const dropped: DroppedField[] = [];
    const state = zoneDefinitionToState({ id: 'z', name: 'Z', hazards: ['loose cobbles'] }, dropped);

    expect(state.hazards).toEqual(['loose cobbles']);
    const entry = dropped.find((d) => d.path.endsWith('.hazards'));
    expect(entry?.reason).toBe('inert-without-pack-code');
  });
});

describe('C1/P1 — EntityBlueprint → EntityState', () => {
  it('carries stats, resources and identity', () => {
    const state = entityBlueprintToState({
      id: 'npc-warden',
      type: 'npc',
      name: 'Warden',
      tags: ['guard'],
      baseStats: { might: 6 },
      baseResources: { hp: 20 },
      inventory: ['item-key'],
      equipment: { hand: 'item-spear' },
    });

    expect(state.id).toBe('npc-warden');
    expect(state.blueprintId).toBe('npc-warden');
    expect(state.stats).toEqual({ might: 6 });
    expect(state.resources).toEqual({ hp: 20 });
    expect(state.statuses).toEqual([]);
    expect(state.inventory).toEqual(['item-key']);
  });

  it('does not alias the blueprint — mutating the state leaves the source clean', () => {
    const bp = { id: 'e', type: 'npc', name: 'E', baseStats: { might: 1 }, tags: ['a'] };
    const state = entityBlueprintToState(bp);
    state.stats.might = 99;
    state.tags.push('b');
    expect(bp.baseStats.might).toBe(1);
    expect(bp.tags).toEqual(['a']);
  });

  it('CONTROL: names the three fields that need module vocabulary', () => {
    const dropped: DroppedField[] = [];
    entityBlueprintToState(
      {
        id: 'e',
        type: 'npc',
        name: 'E',
        startingStatuses: ['status-wary'],
        aiProfile: 'cautious',
        scripts: ['on-enter'],
      },
      dropped,
    );
    expect(pathsOf(dropped)).toEqual([
      'entities(e).aiProfile',
      'entities(e).scripts',
      'entities(e).startingStatuses',
    ]);
  });

  it('F-cf3fc257: copies relations/custom/resistances/faction/ruleProfileId', () => {
    const bp = {
      id: 'aldric',
      type: 'npc',
      name: 'Aldric',
      relations: { 'player-trust': 15 },
      custom: { companionRole: 'healer' },
      resistances: { holy: 'immune' as const },
      faction: 'chapel-order',
      ruleProfileId: 'healer',
    };
    const state = entityBlueprintToState(bp);
    expect(state.relations).toEqual({ 'player-trust': 15 });
    expect(state.custom).toEqual({ companionRole: 'healer' });
    expect(state.resistances).toEqual({ holy: 'immune' });
    expect(state.faction).toBe('chapel-order');
    expect(state.ruleProfileId).toBe('healer');
    state.relations!['player-trust'] = 0;
    expect(bp.relations['player-trust']).toBe(15);
  });

  it('F-cf3fc257: unknown resistance names land in dropped[] and do not skip the entity', () => {
    const dropped: DroppedField[] = [];
    const state = entityBlueprintToState(
      {
        id: 'ghoul',
        type: 'enemy',
        name: 'Ghoul',
        resistances: { holy: 'immune', fire: 'wet' as 'immune' },
      },
      dropped,
    );
    expect(state.resistances).toEqual({ holy: 'immune' });
    expect(dropped.some((d) => d.path.includes('resistances.fire') && d.reason === 'needs-module-vocabulary')).toBe(true);
  });
});

// --- The seam -------------------------------------------------------------

describe('C1/P1 — applyContentPack routes content into a booted world', () => {
  const PACK: ContentPack = {
    zones: [
      { id: 'zone-a', name: 'A', tags: ['safe'], neighbors: ['zone-b'], light: 8, noise: 3 },
      { id: 'zone-b', name: 'B', tags: [], neighbors: ['zone-a'], light: 1, noise: 1 },
    ],
    entities: [{ id: 'npc-1', type: 'npc', name: 'One', baseStats: { might: 3 } }],
  };

  it('zones reach the WorldStore and are readable as ZoneState', () => {
    const engine = bootEngine();
    expect(Object.keys(engine.world.zones)).toHaveLength(0);

    const r = applyContentPack(engine, PACK);

    expect(r.ok).toBe(true);
    expect(r.errors).toEqual([]);
    expect(r.applied.zones).toBe(2);
    expect(Object.keys(engine.world.zones).sort()).toEqual(['zone-a', 'zone-b']);

    const a = engine.world.zones['zone-a'] as ZoneState;
    expect(a.roomId).toBe('zone-a');
    expect(a.light).toBe(8);
  });

  it('entities reach the WorldStore', () => {
    const engine = bootEngine();
    applyContentPack(engine, PACK);
    const npc = engine.world.entities['npc-1'] as EntityState;
    expect(npc.name).toBe('One');
    expect(npc.stats.might).toBe(3);
  });

  it('the store detaches what it ingests (no aliasing back to the pack)', () => {
    const engine = bootEngine();
    applyContentPack(engine, PACK);
    (engine.world.zones['zone-a'] as ZoneState).tags.push('mutated');
    expect(PACK.zones![0].tags).toEqual(['safe']);
  });

  it('RED: a malformed zone is refused with a structured error, never a throw', () => {
    const engine = bootEngine();
    const bad = { zones: [{ name: 'no id' }] } as unknown as ContentPack;

    let threw: unknown;
    let r!: ReturnType<typeof applyContentPack>;
    try {
      r = applyContentPack(engine, bad);
    } catch (e) {
      threw = e;
    }

    expect(threw, 'the seam must not raw-throw at its boundary').toBeUndefined();
    expect(r.ok).toBe(false);
    expect(r.errors.length).toBeGreaterThan(0);
    expect(r.errors[0].path).toContain('zones[0]');
    // …and the bad zone did NOT land.
    expect(Object.keys(engine.world.zones)).toHaveLength(0);
  });

  it('RED: a non-array collection is refused, not iterated into a TypeError', () => {
    const engine = bootEngine();
    const r = applyContentPack(engine, { zones: 'not-an-array' } as unknown as ContentPack);
    expect(r.ok).toBe(false);
    expect(r.errors[0].path).toBe('pack.zones');
  });

  it('RED: a non-object pack is refused', () => {
    const engine = bootEngine();
    for (const bad of [null, 42, [], 'pack']) {
      const r = applyContentPack(engine, bad as unknown as ContentPack);
      expect(r.ok).toBe(false);
      expect(r.errors[0].path).toBe('pack');
    }
  });

  it('one bad zone does not block the good ones in lenient mode (atomic: false), and atomic default rolls back', () => {
    const lenientEngine = bootEngine();
    const lenient = applyContentPack(
      lenientEngine,
      { zones: [{ id: 'good', name: 'Good' }, { name: 'bad' }] } as unknown as ContentPack,
      { atomic: false },
    );

    expect(lenient.ok).toBe(false);
    expect(lenient.applied.zones).toBe(1);
    expect(lenientEngine.world.zones.good).toBeDefined();

    const atomicEngine = bootEngine();
    const atomic = applyContentPack(atomicEngine, {
      zones: [{ id: 'good', name: 'Good' }, { name: 'bad' }],
    } as unknown as ContentPack);

    expect(atomic.ok).toBe(false);
    expect(atomic.applied.zones).toBeUndefined();
    expect(atomicEngine.world.zones.good).toBeUndefined();
  });

  it('THE CONTRACT: every dropped field is named, never silently eaten', () => {
    const engine = bootEngine();
    const r = applyContentPack(engine, {
      zones: [{ id: 'z', name: 'Z', description: [{ text: 'prose' }], entities: ['x'] }],
      entities: [{ id: 'e', type: 'npc', name: 'E', aiProfile: 'cautious' }],
      quests: [{ id: 'q', name: 'Q', stages: [] }],
      verbs: [{ id: 'v' }],
    } as unknown as ContentPack);

    const paths = pathsOf(r.dropped);
    expect(paths).toContain('zones[0](z).description');
    expect(paths).toContain('zones[0](z).entities');
    expect(paths).toContain('entities[0](e).aiProfile');
    // Declared, validated, real content — and still unrouted at this rung.
    expect(paths).toContain('pack.quests');
    expect(paths).toContain('pack.verbs');
    // Unresolved aiProfile is named in dropped[] and emitted as a structured
    // warning under default 'warn' mode.
    expect(r.ok).toBe(true);
    expect(r.dropped.some((d) => d.path.includes('aiProfile'))).toBe(true);
    expect(r.warnings).toEqual([
      expect.objectContaining({
        code: 'UNRESOLVED_AI_PROFILE',
        path: 'entities[0](e).aiProfile',
        entityId: 'e',
        profileId: 'cautious',
      }),
    ]);
  });

  it('CLOSED BY C3/P1: the placement hole is a channel now, not an advisory', () => {
    // ⚠ FLIPPED BY C3/P1 (the pinned-test rule). C1 asserted the advisory:
    // "reports the placement hole rather than silently placing entities
    // nowhere" — `pack.entities` carried a note containing "zoneId" and
    // `npc-1.zoneId` was undefined on every single ingestion. C0 called it "the
    // single most consequential drop in the lane" (REPORT §2) and C1 could only
    // report it, because `EntityBlueprint` has no location field.
    //
    // It has a channel now. The advisory that lived on `pack.entities` is GONE,
    // and what remains is the honest remainder: a pack whose entities have no
    // placements is told so once, from the placements pass, with the count and
    // the names.
    const engine = bootEngine();
    const r = applyContentPack(engine, PACK);

    // The old advisory is gone from where it used to be.
    expect(r.advisories.find((a) => a.path === 'pack.entities')).toBeUndefined();

    // This pack authors no placements, so the remainder advisory fires instead —
    // naming the count and the entity, which the old blanket note never did.
    const note = r.advisories.find((a) => a.path === 'pack.placements');
    expect(note?.message).toContain('no placement');
    expect(note?.message).toContain('npc-1');
    expect(engine.world.entities['npc-1'].zoneId).toBeUndefined();
  });

  it('C3/P1: a placement PLACES the entity, and the remainder advisory falls silent', () => {
    // The other half of the flip, and the claim that actually matters: not "the
    // gap is reported differently" but "the gap is closed". Same pack, plus a
    // placement.
    const engine = bootEngine();
    const r = applyContentPack(engine, {
      ...PACK,
      placements: [{ entityId: 'npc-1', zoneId: 'zone-a' }],
    });

    expect(r.ok).toBe(true);
    expect(r.applied.placements).toBe(1);
    expect(engine.world.entities['npc-1'].zoneId).toBe('zone-a');
    // Nothing left unplaced ⇒ no advisory at all. An advisory that fires when
    // there is nothing to report is noise, and noise is how a real one gets
    // ignored.
    expect(r.advisories.find((a) => a.path === 'pack.placements')).toBeUndefined();
  });

  it('C3/P1 RED: a placement into a nonexistent zone is REFUSED, not narrated', () => {
    // The exporter already WARNS about an entity placed in a deleted zone. A
    // warning at export time is narration; arriving at the runtime the same fact
    // is refusable, and refusing it is the difference between "the NPC is
    // missing" and "the pack told you which NPC and which zone".
    const engine = bootEngine();
    const r = applyContentPack(engine, {
      ...PACK,
      placements: [{ entityId: 'npc-1', zoneId: 'no-such-zone' }],
    });
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.message.includes('no-such-zone'))).toBe(true);
    expect(engine.world.entities['npc-1']?.zoneId).toBeUndefined();
    expect(engine.world.entities['npc-1']).toBeUndefined();
  });

  it('C3/P1 RED: a placement of an unknown entity is REFUSED', () => {
    const engine = bootEngine();
    const r = applyContentPack(engine, {
      ...PACK,
      placements: [{ entityId: 'ghost', zoneId: 'zone-a' }],
    });
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.message.includes('ghost'))).toBe(true);
  });

  it('C3/P1: a spawnCondition is CARRIED and reported unevaluated, never silently applied', () => {
    // Intake is not a tick: there is no actor, no party and no tick to evaluate
    // `party-level:>=10` against. Carrying it and saying so is honest; evaluating
    // it at the wrong moment, or dropping it silently, are the two ways to be
    // wrong here.
    const engine = bootEngine();
    const r = applyContentPack(engine, {
      ...PACK,
      placements: [
        { entityId: 'npc-1', zoneId: 'zone-a', spawnCondition: { type: 'has-item', params: { id: 'rope' } } },
      ],
    });
    expect(r.ok).toBe(true);
    // Placed unconditionally…
    expect(engine.world.entities['npc-1'].zoneId).toBe('zone-a');
    // …and the deferral is NAMED.
    const drop = r.dropped.find((d) => d.path.includes('spawnCondition'));
    expect(drop?.reason).toBe('needs-module-vocabulary');
    expect(drop?.detail).toContain('NOT evaluated at intake');
  });

  it('CONTROL: an empty declared key produces no drop noise', () => {
    const engine = bootEngine();
    const r = applyContentPack(engine, { zones: [], entities: [], quests: [] });
    expect(r.dropped).toEqual([]);
    expect(r.applied).toEqual({});
  });
});

// --- Channels -------------------------------------------------------------

describe('C1/P1 — module-owned channels', () => {
  it('F-5b62643f: a pack with districts and no channels still advisories (do not auto-inject)', () => {
    const engine = bootEngine();
    const r = applyContentPack(engine, { districts: [{ id: 'd', name: 'D', zoneIds: [], tags: [] }] });
    const note = r.advisories.find((a) => a.path === 'pack.districts');
    expect(note?.message).toContain('no intake channel supplied');
    expect(note?.message).toContain('createStandardChannels()');
    expect(r.applied.districts).toBeUndefined();
    expect(r.ok).toBe(true);
  });

  it('a supplied channel receives its slice and its count is reported', () => {
    const engine = bootEngine();
    const seen: unknown[] = [];
    const channel: IntakeChannel = {
      key: 'districts',
      apply(_e, data) {
        seen.push(data);
        return { applied: (data as unknown[]).length };
      },
    };
    const r = applyContentPack(
      engine,
      { districts: [{ id: 'd', name: 'D', zoneIds: ['zone-a'], tags: [] }] },
      { channels: [channel] },
    );
    expect(r.applied.districts).toBe(1);
    expect(seen).toHaveLength(1);
  });

  it('a channel for an unrecognised key is called out, not quietly ignored', () => {
    const engine = bootEngine();
    const r = applyContentPack(engine, { zones: [] }, {
      channels: [{ key: 'typo-districts', apply: () => ({ applied: 0 }) }],
    });
    expect(r.advisories.some((a) => a.path === 'channels.typo-districts')).toBe(true);
  });

  it('a channel error surfaces as a pack error', () => {
    const engine = bootEngine();
    const r = applyContentPack(
      engine,
      { districts: 'nope' as unknown as ContentPack['districts'] },
      { channels: [{ key: 'districts', apply: () => ({ applied: 0, errors: [{ path: 'pack.districts', message: 'bad' }] }) }] },
    );
    expect(r.ok).toBe(false);
  });

  it('F-f7358f53: a throwing channel does not rethrow and rolls back core writes', () => {
    const engine = bootEngine();
    let result!: ReturnType<typeof applyContentPack>;
    expect(() => {
      result = applyContentPack(
        engine,
        {
          zones: [{ id: 'z', name: 'Z' }],
          districts: [{ id: 'd', name: 'D', zoneIds: ['z'], tags: [] }],
        },
        {
          channels: [{
            key: 'districts',
            apply: () => {
              throw new Error('garbage district');
            },
          }],
        },
      );
    }).not.toThrow();
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.path === 'pack.districts' && e.message.includes('threw') && e.message.includes('districts'))).toBe(true);
    expect(engine.world.zones.z).toBeUndefined();
    expect(result.applied.zones).toBeUndefined();
  });

  it('F-f7358f53: duplicate channel keys warn and keep the first handler', () => {
    const engine = bootEngine();
    const order: string[] = [];
    const r = applyContentPack(
      engine,
      { districts: [{ id: 'd', name: 'D', zoneIds: [], tags: [] }] },
      {
        channels: [
          { key: 'districts', apply: () => { order.push('first'); return { applied: 1 }; } },
          { key: 'districts', apply: () => { order.push('second'); return { applied: 99 }; } },
        ],
      },
    );
    expect(order).toEqual(['first']);
    expect(r.applied.districts).toBe(1);
    expect(r.advisories.some((a) => a.path === 'channels.districts' && a.message.includes('duplicate intake channel key'))).toBe(true);
  });
});

// --- The session-scoped split (a correction this cycle earned) -------------

describe('C1/P1 — session-scoped keys are not pretended to be routable', () => {
  it('the three "cheap wire gaps" are NOT one class — only districts is routable', () => {
    // C0 filed districts/buildCatalog/progressionTrees together as "the cheapest
    // thing on this whole list to close" (REPORT §3.1). Right about SHAPE, wrong
    // about INGESTION — and C1's definition of "real" (reaches a runtime) is what
    // exposes it. Pinned here so the split cannot quietly re-merge.
    //
    // ⚠ WIDENED BY C3/P1. `encounterAnchors` joins the module-intake keys, for
    // the SAME reason districts qualifies and its two siblings do not:
    // `encounter-spawn` holds its content in a module-side registry it reads at
    // tick time, so a registration after boot is seen by every later roll. The
    // split itself is unchanged — this is a third key on the routable side, not
    // a softening of the rule. The session-scoped pair is untouched, which is
    // the part that would signal a re-merge.
    expect([...MODULE_INTAKE_KEYS]).toEqual(['districts', 'encounterAnchors', 'hazardDefinitions']);
    expect([...SESSION_SCOPED_KEYS]).toEqual(['buildCatalog', 'archetypes', 'backgrounds', 'progressionTrees', 'ruleset']);
  });

  it('every ALLOWED_PACK_KEYS key is either applied or named', () => {
    const named = new Set<string>([
      ...CORE_INTAKE_KEYS,
      ...MODULE_INTAKE_KEYS,
      ...SESSION_SCOPED_KEYS,
      ...Object.keys(EVALUATED_NOT_MAPPED_KEYS),
      ...UNROUTED_DECLARED_KEYS.map(([k]) => k),
      'schemaVersion',
      'meta',
      'manifest',
      '_debug',
    ]);
    for (const key of ALLOWED_PACK_KEYS) {
      expect(named.has(key), `${key} is neither applied nor named`).toBe(true);
    }
  });

  it('applyContentPack reports them as session-scoped, with the reason', () => {
    const engine = bootEngine();
    const r = applyContentPack(engine, {
      buildCatalog: { archetypes: [] },
      archetypes: [{ id: 'gravewalker' }],
      backgrounds: [{ id: 'oath-breaker' }],
      progressionTrees: [{ id: 'tree' }],
    });

    const drops = r.dropped.filter((d) => d.reason === 'session-scoped');
    expect(pathsOf(drops)).toEqual([
      'pack.archetypes',
      'pack.backgrounds',
      'pack.buildCatalog',
      'pack.progressionTrees',
    ]);
    // The detail names the mechanism, not just the verdict — this is the
    // difference between a user who can act and a user who files an issue.
    expect(drops.find((d) => d.path === 'pack.progressionTrees')?.detail)
      .toContain('closure-captures');
    expect(drops.find((d) => d.path === 'pack.archetypes')?.detail).toContain('character creation');
  });

  it('extractSessionContent is the seam that DOES serve them', () => {
    const session = extractSessionContent({
      buildCatalog: { archetypes: [{ id: 'a' }] },
      archetypes: [{ id: 'gravewalker' }],
      backgrounds: [{ id: 'oath-breaker' }],
      progressionTrees: [{ id: 'tree-1' }, { id: 'tree-2' }],
    } as unknown as ContentPack);

    expect(session.buildCatalog).toEqual({ archetypes: [{ id: 'a' }] });
    expect(session.archetypes).toEqual([{ id: 'gravewalker' }]);
    expect(session.backgrounds).toEqual([{ id: 'oath-breaker' }]);
    expect(session.progressionTrees).toHaveLength(2);
    expect(session.advisories).toEqual([]);
  });

  it('RED: extractSessionContent refuses malformed slices instead of passing them on', () => {
    const session = extractSessionContent({
      buildCatalog: 'not-an-object',
      progressionTrees: 'not-an-array',
    } as unknown as ContentPack);

    expect(session.buildCatalog).toBeUndefined();
    expect(session.progressionTrees).toBeUndefined();
    expect(session.advisories.map((a) => a.path).sort()).toEqual([
      'pack.buildCatalog',
      'pack.progressionTrees',
    ]);
  });

  it('CONTROL: a pack carrying neither key produces no advisories', () => {
    const session = extractSessionContent({ zones: [] });
    expect(session.advisories).toEqual([]);
    expect(session.buildCatalog).toBeUndefined();
  });

  it('F-53fd73dc: extractSessionContent surfaces pack.ruleset', () => {
    const session = extractSessionContent({
      ruleset: { id: 'r', name: 'R', version: '1', stats: [], resources: [], verbs: [], formulas: [], defaultModules: [], progressionModels: [] },
    } as unknown as ContentPack);
    expect(session.ruleset).toBeDefined();
    expect((session.ruleset as { id: string }).id).toBe('r');
  });

  it('F-df51e0bf: extractSessionContent surfaces pack.manifest', () => {
    const session = extractSessionContent({
      manifest: { id: 'g', title: 'G', version: '1.0.0', engineVersion: '3.8.0', ruleset: 'r', modules: [] },
    } as unknown as ContentPack);
    expect(session.manifest).toBeDefined();
    expect((session.manifest as { id: string }).id).toBe('g');
    expect(session.advisories).toEqual([]);
  });

  it('F-df51e0bf: a malformed pack.manifest is advisory-skipped, not carried', () => {
    const session = extractSessionContent({ manifest: 'nope' } as unknown as ContentPack);
    expect(session.manifest).toBeUndefined();
    expect(session.advisories).toEqual([
      { path: 'pack.manifest', message: 'must be a GameManifest object — skipped.' },
    ]);
  });

  it('F-2f4bfcdf: a structurally incomplete pack.manifest (missing required GameManifest fields) is advisory-skipped, not carried', () => {
    // {title: 'Foo'} is a non-null, non-array object — the OLD check (isRecord
    // only) accepted this and handed it straight to `new Engine({ manifest:
    // session.manifest, ... })`, where WorldStore does `gameId:
    // options.manifest.id` with no validation of its own, silently producing
    // `world.meta.gameId = undefined`. pack-registry's discover.ts isManifest()
    // already refuses/stubs the identical field for the catalog/listing path;
    // this mirrors that same structural check locally (content-schema must not
    // import pack-registry).
    const session = extractSessionContent({ manifest: { title: 'Foo' } } as unknown as ContentPack);
    expect(session.manifest).toBeUndefined();
    expect(session.advisories).toEqual([
      { path: 'pack.manifest', message: 'must be a GameManifest object — skipped.' },
    ]);
  });

  it('F-2f4bfcdf: a pack.manifest with an empty-string id is advisory-skipped (mirrors isManifest\'s id.length > 0 check)', () => {
    const session = extractSessionContent({
      manifest: { id: '', title: 'G', version: '1.0.0', engineVersion: '3.8.0', ruleset: 'r', modules: [] },
    } as unknown as ContentPack);
    expect(session.manifest).toBeUndefined();
    expect(session.advisories).toEqual([
      { path: 'pack.manifest', message: 'must be a GameManifest object — skipped.' },
    ]);
  });

  it('F-2f4bfcdf: a pack.manifest whose modules field is not an array is advisory-skipped', () => {
    const session = extractSessionContent({
      manifest: { id: 'g', title: 'G', version: '1.0.0', engineVersion: '3.8.0', ruleset: 'r', modules: 'nope' },
    } as unknown as ContentPack);
    expect(session.manifest).toBeUndefined();
    expect(session.advisories).toEqual([
      { path: 'pack.manifest', message: 'must be a GameManifest object — skipped.' },
    ]);
  });

  it('F-82b17cb3: extractSessionContent surfaces dialogues/quests/abilities/statuses/items', () => {
    const session = extractSessionContent({
      dialogues: [{ id: 'd' }],
      quests: [{ id: 'q' }],
      abilities: [{ id: 'a' }],
      statuses: [{ id: 's' }],
      items: [{ id: 'i' }],
    } as unknown as ContentPack);
    expect(session.dialogues).toEqual([{ id: 'd' }]);
    expect(session.quests).toEqual([{ id: 'q' }]);
    expect(session.abilities).toEqual([{ id: 'a' }]);
    expect(session.statuses).toEqual([{ id: 's' }]);
    expect(session.items).toEqual([{ id: 'i' }]);
    expect(session.advisories).toEqual([]);
  });

  it('F-82b17cb3: malformed construction-time slices are advisory-skipped', () => {
    const session = extractSessionContent({
      dialogues: 'nope',
      quests: {},
      abilities: 1,
      statuses: null,
      items: 'nope',
    } as unknown as ContentPack);
    expect(session.dialogues).toBeUndefined();
    expect(session.quests).toBeUndefined();
    expect(session.abilities).toBeUndefined();
    expect(session.statuses).toBeUndefined();
    expect(session.items).toBeUndefined();
    expect(session.advisories.map((a) => a.path).sort()).toEqual([
      'pack.abilities',
      'pack.dialogues',
      'pack.items',
      'pack.quests',
      'pack.statuses',
    ]);
  });

  it('F-5b62643f: extractSessionContent surfaces districts/encounterAnchors/hazardDefinitions', () => {
    const session = extractSessionContent({
      districts: [{ id: 'chapel-grounds' }],
      encounterAnchors: [{ id: 'crypt-ambush' }],
      hazardDefinitions: [{ id: 'unstable-floor' }],
    } as unknown as ContentPack);
    expect(session.districts).toEqual([{ id: 'chapel-grounds' }]);
    expect(session.encounterAnchors).toEqual([{ id: 'crypt-ambush' }]);
    expect(session.hazardDefinitions).toEqual([{ id: 'unstable-floor' }]);
    expect(session.advisories).toEqual([]);
  });

  it('F-5b62643f: malformed MODULE_INTAKE slices are advisory-skipped', () => {
    const session = extractSessionContent({
      districts: 'nope',
      encounterAnchors: {},
      hazardDefinitions: 1,
    } as unknown as ContentPack);
    expect(session.districts).toBeUndefined();
    expect(session.encounterAnchors).toBeUndefined();
    expect(session.hazardDefinitions).toBeUndefined();
    expect(session.advisories.map((a) => a.path).sort()).toEqual([
      'pack.districts',
      'pack.encounterAnchors',
      'pack.hazardDefinitions',
    ]);
  });

  it('F-5b62643f: extractSessionContent(pack).districts is defined for chapel-threshold content.json', () => {
    const chapelPath = join(
      dirname(fileURLToPath(import.meta.url)),
      '..', '..', 'starter-fantasy', 'src', 'content.json',
    );
    const pack = JSON.parse(readFileSync(chapelPath, 'utf8')) as ContentPack;
    const session = extractSessionContent(pack);
    expect(session.districts).toBeDefined();
    expect(Array.isArray(session.districts)).toBe(true);
    expect((session.districts as { id: string }[]).some((d) => d.id === 'chapel-grounds')).toBe(true);
    // F-df51e0bf: EngineOptions.manifest is REQUIRED (no default) — a JSON pack
    // that authors one must have it lifted the same way ruleset is, or the
    // documented boot recipe is missing a required constructor argument.
    expect(session.manifest).toBeDefined();
    expect((session.manifest as { id: string }).id).toBe('chapel-threshold');
    expect(session.advisories).toEqual([]);
  });

  it('F-5b62643f: JSON boot recipe documents channels + session.districts without importing modules', () => {
    const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'intake.ts'), 'utf8');
    expect(src).toContain('districts: session.districts');
    expect(src).toContain('channels: createStandardChannels()');
    // F-df51e0bf: the recipe must supply the required `manifest` constructor arg.
    expect(src).toContain('manifest: session.manifest');
    expect(src).toContain("from '@ai-rpg-engine/modules'");
    expect(src).not.toMatch(/^import .* from '@ai-rpg-engine\/modules'/m);
    expect([...SIM_AFFECTING_KEYS]).toContain('districts');
    expect([...SIM_AFFECTING_KEYS]).toContain('encounterAnchors');
    expect([...SIM_AFFECTING_KEYS]).toContain('hazardDefinitions');
    expect([...SIM_AFFECTING_KEYS]).not.toContain('ruleProfiles');
    expect([...SIM_AFFECTING_KEYS]).not.toContain('factions');
  });

  it('F-82b17cb3: applyContentPack stays UNROUTED for dialogues/quests/abilities/statuses', () => {
    const engine = bootEngine();
    const r = applyContentPack(engine, {
      dialogues: [{ id: 'd' }],
      quests: [{ id: 'q' }],
      abilities: [{ id: 'a' }],
      statuses: [{ id: 's' }],
    } as unknown as ContentPack);
    expect(r.ok).toBe(true);
    const paths = r.dropped.map((d) => d.path).sort();
    expect(paths).toEqual(['pack.abilities', 'pack.dialogues', 'pack.quests', 'pack.statuses']);
    expect(r.dropped.every((d) => d.reason === 'needs-module-vocabulary')).toBe(true);
  });
});

describe('F-035ac806 — aiProfile resolves through profiles / entityAi', () => {
  it('writes EntityState.ai when options.profiles names the authored profile', () => {
    const engine = bootEngine();
    const r = applyContentPack(
      engine,
      {
        entities: [{ id: 'grunt', type: 'npc', name: 'Grunt', tags: ['enemy'], aiProfile: 'aggressive' }],
      },
      { profiles: [{ id: 'aggressive' }] },
    );
    expect(r.ok).toBe(true);
    expect(r.dropped.find((d) => d.path.includes('aiProfile'))).toBeUndefined();
    expect(engine.world.entities['grunt'].ai?.profileId).toBe('aggressive');
    expect(r.applied.entityAi).toBe(1);
  });

  it('writes EntityState.ai from ContentPack.entityAi when profileId is registered (goals/fears survive)', () => {
    const engine = bootEngine();
    const r = applyContentPack(
      engine,
      {
        entities: [{ id: 'grunt', type: 'npc', name: 'Grunt', aiProfile: 'aggressive' }],
        entityAi: {
          grunt: { profileId: 'aggressive', goals: ['guard-zone'], fears: ['fire'], alertLevel: 2, knowledge: { seen: true } },
        },
      },
      { profiles: [{ id: 'aggressive' }], unresolvedAiProfile: 'fail' },
    );
    expect(r.ok).toBe(true);
    expect(engine.world.entities['grunt'].ai).toEqual({
      profileId: 'aggressive',
      goals: ['guard-zone'],
      fears: ['fire'],
      alertLevel: 2,
      knowledge: { seen: true },
    });
  });

  it('pack.entityAi cannot bypass registered profile checks under fail or warn', () => {
    const pack: ContentPack = {
      entities: [{ id: 'grunt', type: 'npc', name: 'Grunt', aiProfile: 'aggressive' }],
      entityAi: {
        grunt: { profileId: 'ghost-brain', goals: ['guard-zone'] },
      },
    };
    const failEngine = bootEngine();
    const failRes = applyContentPack(failEngine, pack, {
      profiles: [{ id: 'aggressive' }],
      unresolvedAiProfile: 'fail',
    });
    expect(failRes.ok).toBe(false);
    expect(failRes.warnings).toEqual([]);
    expect(failRes.errors).toEqual([
      expect.objectContaining({
        code: 'UNRESOLVED_AI_PROFILE',
        path: 'entityAi.grunt.profileId',
        entityId: 'grunt',
        profileId: 'ghost-brain',
      }),
    ]);
    expect(failEngine.world.entities['grunt']).toBeUndefined();

    const warnEngine = bootEngine();
    const warnRes = applyContentPack(warnEngine, pack, {
      profiles: [{ id: 'aggressive' }],
      unresolvedAiProfile: 'warn',
    });
    expect(warnRes.ok).toBe(true);
    expect(warnRes.errors).toEqual([]);
    expect(warnRes.warnings).toEqual([
      expect.objectContaining({
        code: 'UNRESOLVED_AI_PROFILE',
        path: 'entityAi.grunt.profileId',
        entityId: 'grunt',
        profileId: 'ghost-brain',
      }),
    ]);
    expect(warnEngine.world.entities['grunt'].ai).toBeUndefined();

    const orphanPack: ContentPack = {
      entityAi: { orphan: { profileId: 'ghost-brain' } },
    };
    const orphanFail = applyContentPack(bootEngine(), orphanPack, {
      profiles: [{ id: 'aggressive' }],
      unresolvedAiProfile: 'fail',
    });
    expect(orphanFail.ok).toBe(false);
    expect(orphanFail.errors).toEqual([
      expect.objectContaining({ code: 'UNRESOLVED_AI_PROFILE', entityId: 'orphan', profileId: 'ghost-brain' }),
    ]);

    const orphanWarn = applyContentPack(bootEngine(), orphanPack, {
      profiles: [{ id: 'aggressive' }],
      unresolvedAiProfile: 'warn',
    });
    expect(orphanWarn.ok).toBe(true);
    expect(orphanWarn.warnings).toEqual([
      expect.objectContaining({ code: 'UNRESOLVED_AI_PROFILE', entityId: 'orphan', profileId: 'ghost-brain' }),
    ]);
  });

  it('profiles map form checks target profileId against registered profiles under fail and warn', () => {
    const mapProfiles = {
      brutal: { profileId: 'aggressive', goals: ['rush'] },
      phantom: { profileId: 'ghost-brain', goals: ['ambush'] },
    };
    const goodRes = applyContentPack(
      bootEngine(),
      { entities: [{ id: 'raider', type: 'enemy', name: 'Raider', aiProfile: 'brutal' }] },
      {
        profiles: mapProfiles,
        registeredProfiles: [{ id: 'aggressive' }],
        unresolvedAiProfile: 'fail',
      },
    );
    expect(goodRes.ok).toBe(true);

    const badPack: ContentPack = {
      entities: [{ id: 'stalker', type: 'enemy', name: 'Stalker', aiProfile: 'phantom' }],
    };
    const failEngine = bootEngine();
    const failRes = applyContentPack(failEngine, badPack, {
      profiles: mapProfiles,
      registeredProfiles: [{ id: 'aggressive' }],
      unresolvedAiProfile: 'fail',
    });
    expect(failRes.ok).toBe(false);
    expect(failRes.errors).toEqual([
      expect.objectContaining({
        code: 'UNRESOLVED_AI_PROFILE',
        path: 'entities[0](stalker).aiProfile',
        entityId: 'stalker',
        profileId: 'ghost-brain',
      }),
    ]);
    expect(failEngine.world.entities['stalker']).toBeUndefined();

    const warnEngine = bootEngine();
    const warnRes = applyContentPack(warnEngine, badPack, {
      profiles: mapProfiles,
      unresolvedAiProfile: 'warn',
    });
    expect(warnRes.ok).toBe(true);
    expect(warnRes.warnings).toEqual([
      expect.objectContaining({
        code: 'UNRESOLVED_AI_PROFILE',
        entityId: 'stalker',
        profileId: 'ghost-brain',
      }),
    ]);
    expect(warnEngine.world.entities['stalker'].ai).toBeUndefined();

    const unmappedRes = applyContentPack(
      bootEngine(),
      { entities: [{ id: 'scout', type: 'npc', name: 'Scout', aiProfile: 'unlisted' }] },
      { profiles: mapProfiles, registeredProfiles: [{ id: 'aggressive' }], unresolvedAiProfile: 'fail' },
    );
    expect(unmappedRes.ok).toBe(false);
    expect(unmappedRes.errors).toEqual([
      expect.objectContaining({ code: 'UNRESOLVED_AI_PROFILE', entityId: 'scout', profileId: 'unlisted' }),
    ]);
  });

  it('unresolved aiProfile emits a structured warning by default and under warn policy', () => {
    const engine = bootEngine();
    const pack: ContentPack = {
      entities: [
        { id: 'grunt', type: 'npc', name: 'Grunt', aiProfile: 'ghost-brain' },
        { id: 'stalker', type: 'enemy', name: 'Stalker', aiProfile: 'shadow-mind' },
      ],
    };
    const r = applyContentPack(engine, pack, { profiles: [{ id: 'aggressive' }] });
    expect(r.ok).toBe(true);
    expect(r.errors).toEqual([]);
    expect(r.warnings).toHaveLength(2);
    expect(r.warnings).toEqual([
      expect.objectContaining({
        code: 'UNRESOLVED_AI_PROFILE',
        path: 'entities[0](grunt).aiProfile',
        entityId: 'grunt',
        profileId: 'ghost-brain',
      }),
      expect.objectContaining({
        code: 'UNRESOLVED_AI_PROFILE',
        path: 'entities[1](stalker).aiProfile',
        entityId: 'stalker',
        profileId: 'shadow-mind',
      }),
    ]);
    expect(r.dropped.some((d) => d.path.includes('aiProfile') && d.detail?.includes('ghost-brain'))).toBe(true);
    expect(engine.world.entities['grunt'].ai).toBeUndefined();
    expect(engine.world.entities['stalker'].ai).toBeUndefined();

    const engineExplicitWarn = bootEngine();
    const explicit = applyContentPack(engineExplicitWarn, pack, {
      profiles: [{ id: 'aggressive' }],
      unresolvedAiProfile: 'warn',
    });
    expect(explicit.ok).toBe(true);
    expect(explicit.warnings).toHaveLength(2);
  });

  it('unresolvedAiProfile: fail collects structured errors for every entity+profile before any mutation', () => {
    const engine = bootEngine();
    const zonesBefore = Object.keys(engine.world.zones).length;
    const entitiesBefore = Object.keys(engine.world.entities).length;

    const errors: Array<{ path: string; message: string; code?: string; entityId?: string; profileId?: string }> = [];
    const warnings: Array<{ code: string }> = [];
    const directState = entityBlueprintToState(
      { id: 'probe', type: 'npc', name: 'Probe', aiProfile: 'missing-direct' },
      [],
      'entities[0](probe)',
      { profiles: [{ id: 'aggressive' }] },
      errors,
      warnings as never,
      'fail',
    );
    expect(directState.ai).toBeUndefined();
    expect(errors).toHaveLength(1);
    expect(errors[0].code).toBe('UNRESOLVED_AI_PROFILE');
    expect(errors[0].entityId).toBe('probe');
    expect(errors[0].profileId).toBe('missing-direct');
    expect(errors[0].message).toContain('missing-direct');
    expect(warnings).toEqual([]);

    const r = applyContentPack(
      engine,
      {
        zones: [{ id: 'staged-zone', name: 'Staged Zone' }],
        entities: [
          { id: 'ok-guard', type: 'npc', name: 'OK Guard', aiProfile: 'aggressive' },
          { id: 'grunt', type: 'npc', name: 'Grunt', aiProfile: 'ghost-brain' },
          { id: 'stalker', type: 'enemy', name: 'Stalker', aiProfile: 'feral-mind' },
        ],
      },
      {
        profiles: [{ id: 'aggressive' }],
        unresolvedAiProfile: 'fail',
      },
    );

    expect(r.ok).toBe(false);
    expect(r.warnings).toEqual([]);
    expect(r.errors).toHaveLength(2);
    expect(r.errors[0]).toMatchObject({
      code: 'UNRESOLVED_AI_PROFILE',
      path: 'entities[1](grunt).aiProfile',
      entityId: 'grunt',
      profileId: 'ghost-brain',
    });
    expect(r.errors[1]).toMatchObject({
      code: 'UNRESOLVED_AI_PROFILE',
      path: 'entities[2](stalker).aiProfile',
      entityId: 'stalker',
      profileId: 'feral-mind',
    });
    expect(r.applied).toEqual({});
    expect(Object.keys(engine.world.zones).length).toBe(zonesBefore);
    expect(Object.keys(engine.world.entities).length).toBe(entitiesBefore);
    expect(engine.world.zones['staged-zone']).toBeUndefined();
    expect(engine.world.entities['ok-guard']).toBeUndefined();
    expect(engine.world.entities['grunt']).toBeUndefined();
  });

  it('entities refused by validation or the load gate still report their unresolved profiles', () => {
    const invalidEntityPack = {
      entities: [{ id: 'bad-entity', type: 'npc', name: '', aiProfile: 'ghost-brain' }],
    } as unknown as ContentPack;

    const failInvalid = applyContentPack(bootEngine(), invalidEntityPack, {
      profiles: [{ id: 'aggressive' }],
      unresolvedAiProfile: 'fail',
    });
    expect(failInvalid.ok).toBe(false);
    expect(failInvalid.errors.some((e) => e.path.includes('.name'))).toBe(true);
    expect(failInvalid.errors).toContainEqual(
      expect.objectContaining({
        code: 'UNRESOLVED_AI_PROFILE',
        entityId: 'bad-entity',
        profileId: 'ghost-brain',
      }),
    );

    const warnInvalid = applyContentPack(bootEngine(), invalidEntityPack, {
      profiles: [{ id: 'aggressive' }],
      unresolvedAiProfile: 'warn',
    });
    expect(warnInvalid.ok).toBe(false);
    expect(warnInvalid.warnings).toContainEqual(
      expect.objectContaining({
        code: 'UNRESOLVED_AI_PROFILE',
        entityId: 'bad-entity',
        profileId: 'ghost-brain',
      }),
    );

    const gateRefusedPack = {
      unknownTopLevelKey: true,
      entities: [{ id: 'gated-npc', type: 'npc', name: 'Gated', aiProfile: 'ghost-brain' }],
    } as unknown as ContentPack;
    const failGated = applyContentPack(bootEngine(), gateRefusedPack, {
      profiles: [{ id: 'aggressive' }],
      unresolvedAiProfile: 'fail',
      gate: { engineVersion: '3.12.2' },
    });
    expect(failGated.ok).toBe(false);
    expect(failGated.gate?.ok).toBe(false);
    expect(failGated.errors).toContainEqual(
      expect.objectContaining({
        code: 'UNRESOLVED_AI_PROFILE',
        entityId: 'gated-npc',
        profileId: 'ghost-brain',
      }),
    );

    const warnGated = applyContentPack(bootEngine(), gateRefusedPack, {
      profiles: [{ id: 'aggressive' }],
      unresolvedAiProfile: 'warn',
      gate: { engineVersion: '3.12.2' },
    });
    expect(warnGated.ok).toBe(false);
    expect(warnGated.gate?.ok).toBe(false);
    expect(warnGated.warnings).toContainEqual(
      expect.objectContaining({
        code: 'UNRESOLVED_AI_PROFILE',
        entityId: 'gated-npc',
        profileId: 'ghost-brain',
      }),
    );
  });

  it('preserves raw entityId/profileId on structured errors and warnings while escaping/capping rendered output', () => {
    const longId = `\x1b[31mevil\nline\x07\u202e_${'x'.repeat(120)}`;
    const badProfile = `\x1b[2Jbad\r\t_${'p'.repeat(120)}`;
    const pack: ContentPack = {
      entities: [{ id: longId, type: 'npc', name: 'Evil', aiProfile: badProfile }],
    };

    const failRes = applyContentPack(bootEngine(), pack, { unresolvedAiProfile: 'fail' });
    expect(failRes.ok).toBe(false);
    const err = failRes.errors[0];
    expect(longId.length).toBeGreaterThan(64);
    expect(badProfile.length).toBeGreaterThan(64);
    expect(err.entityId).toBe(longId);
    expect(err.profileId).toBe(badProfile);
    expect(err.path).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
    expect(err.message).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
    expect(err.message).toContain('\\x1b[31m');
    expect(err.message).toContain('...');

    const warnEngine = bootEngine();
    const warnRes = applyContentPack(warnEngine, pack, { unresolvedAiProfile: 'warn' });
    expect(warnRes.ok).toBe(true);
    expect(warnRes.warnings[0].entityId).toBe(longId);
    expect(warnRes.warnings[0].profileId).toBe(badProfile);
    expect(warnRes.warnings[0].message).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
    expect(warnRes.dropped[0].detail).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
    expect(checkUnresolvedAiProfiles(pack)).toEqual(warnRes.warnings);
  });

  it('stores raw empty profileId on orphan entityAi warn path (matching fail and checkUnresolvedAiProfiles) while printing (empty) in message', () => {
    const pack: ContentPack = {
      entityAi: { 'orphan-npc': { profileId: '' } },
    };
    const failRes = applyContentPack(bootEngine(), pack, {
      profiles: [{ id: 'aggressive' }],
      unresolvedAiProfile: 'fail',
    });
    expect(failRes.ok).toBe(false);
    expect(failRes.errors[0]).toMatchObject({
      code: 'UNRESOLVED_AI_PROFILE',
      entityId: 'orphan-npc',
      profileId: '',
    });
    expect(failRes.errors[0].message).toContain('(empty)');

    const warnRes = applyContentPack(bootEngine(), pack, {
      profiles: [{ id: 'aggressive' }],
      unresolvedAiProfile: 'warn',
    });
    expect(warnRes.ok).toBe(true);
    expect(warnRes.warnings[0]).toMatchObject({
      code: 'UNRESOLVED_AI_PROFILE',
      entityId: 'orphan-npc',
      profileId: '',
    });
    expect(warnRes.warnings[0].message).toContain('(empty)');
    expect(checkUnresolvedAiProfiles(pack, { profiles: [{ id: 'aggressive' }] })).toEqual(warnRes.warnings);
  });

  it('coerces non-string inputs cleanly in sanitizeDiagnosticText', () => {
    expect(sanitizeDiagnosticText(null)).toBe('null');
    expect(sanitizeDiagnosticText(['x'])).toBe('x');
  });

  it('reports non-string aiProfile (null and array) without throwing under fail and warn, including prevalidated: true', () => {
    for (const badAiProfile of [null, ['x']] as const) {
      const pack = {
        zones: [{ id: 'staged-zone', name: 'Staged Zone' }],
        entities: [
          { id: 'ok-npc', type: 'npc', name: 'Ok', aiProfile: 'aggressive' },
          { id: 'bad', type: 'npc', name: 'Bad', aiProfile: badAiProfile },
        ],
      } as unknown as ContentPack;

      const failEngine = bootEngine();
      let failRes!: ReturnType<typeof applyContentPack>;
      expect(() => {
        failRes = applyContentPack(failEngine, pack, {
          profiles: [{ id: 'aggressive' }],
          unresolvedAiProfile: 'fail',
        });
      }).not.toThrow();
      expect(failRes.ok).toBe(false);
      expect(failRes.warnings).toEqual([]);
      expect(failRes.applied).toEqual({});
      expect(failRes.errors).toContainEqual(
        expect.objectContaining({
          path: 'entities[1](bad).aiProfile',
          message: expect.stringMatching(/must be a string/),
        }),
      );
      expect(failEngine.world.zones['staged-zone']).toBeUndefined();
      expect(failEngine.world.entities['ok-npc']).toBeUndefined();

      for (const prevalidated of [false, true] as const) {
        const warnEngine = bootEngine();
        let warnRes!: ReturnType<typeof applyContentPack>;
        expect(() => {
          warnRes = applyContentPack(warnEngine, pack, {
            profiles: [{ id: 'aggressive' }],
            unresolvedAiProfile: 'warn',
            ...(prevalidated ? { prevalidated: true } : {}),
          });
        }).not.toThrow();
        expect(warnRes.ok).toBe(false);
        expect(warnRes.warnings).toEqual([]);
        expect(warnRes.errors).toContainEqual(
          expect.objectContaining({
            path: 'entities[1](bad).aiProfile',
            message: expect.stringMatching(/must be a string/),
          }),
        );
        expect(warnEngine.world.entities['bad']).toBeUndefined();
      }
    }
  });

  it('unresolvedAiProfile: fail succeeds with empty warnings when every profile resolves', () => {
    const engine = bootEngine();
    const r = applyContentPack(
      engine,
      {
        entities: [{ id: 'guard', type: 'npc', name: 'Guard', aiProfile: 'aggressive' }],
      },
      {
        profiles: [{ id: 'aggressive' }],
        unresolvedAiProfile: 'fail',
      },
    );
    expect(r.ok).toBe(true);
    expect(r.errors).toEqual([]);
    expect(r.warnings).toEqual([]);
    expect(engine.world.entities['guard'].ai?.profileId).toBe('aggressive');
  });

  it('F-cf3fc257: unknown resistance names stay dropped[] only — do not flip ok', () => {
    const engine = bootEngine();
    const r = applyContentPack(engine, {
      entities: [{
        id: 'warden',
        type: 'enemy',
        name: 'Warden',
        resistances: { holy: 'immune', fire: 'soggy' as 'immune' },
        relations: { 'player-trust': 1 },
      }],
    });
    expect(r.ok).toBe(true);
    expect(engine.world.entities['warden'].resistances).toEqual({ holy: 'immune' });
    expect(engine.world.entities['warden'].relations).toEqual({ 'player-trust': 1 });
    expect(r.dropped.some((d) => d.path.includes('resistances.fire'))).toBe(true);
  });
});

describe('F-4ed3d82e — pack.items apply onto entity inventory/equipment', () => {
  it('copies inventory/equipment ids that resolve against pack.items and does not ANDON pack.items', () => {
    const engine = bootEngine();
    const r = applyContentPack(engine, {
      entities: [{
        id: 'hero',
        type: 'player',
        name: 'Hero',
        inventory: ['worn-blade', 'torch'],
        equipment: { hand: 'worn-blade' },
      }],
      items: [
        { id: 'worn-blade', name: 'Worn Blade' },
        { id: 'torch', name: 'Torch' },
      ],
    });
    expect(r.ok).toBe(true);
    expect(r.dropped.find((d) => d.path === 'pack.items')).toBeUndefined();
    expect(r.applied.items).toBe(2);
    expect(engine.world.entities['hero'].inventory).toEqual(['worn-blade', 'torch']);
    expect(engine.world.entities['hero'].equipment).toEqual({ hand: 'worn-blade' });
    expect(engine.store.state.modules['content-pack-items']).toBeDefined();
  });

  it('itemPlacements give a catalog item onto an existing entity', () => {
    const engine = bootEngine();
    const r = applyContentPack(engine, {
      entities: [{ id: 'hero', type: 'player', name: 'Hero', inventory: [] }],
      items: [{ id: 'healing-draught', name: 'Healing Draught' }],
      itemPlacements: [{ itemId: 'healing-draught', entityId: 'hero' }],
    });
    expect(r.ok).toBe(true);
    expect(r.applied.itemPlacements).toBe(1);
    expect(engine.world.entities['hero'].inventory).toEqual(['healing-draught']);
  });

  it('ANDON remains on a hypothetical zone.items field', () => {
    const dropped: DroppedField[] = [];
    zoneDefinitionToState(
      { id: 'z', name: 'Z', items: ['crate'] } as unknown as Parameters<typeof zoneDefinitionToState>[0],
      dropped,
    );
    const entry = dropped.find((d) => d.path.endsWith('.items'));
    expect(entry?.reason).toBe('evaluated-not-mapped');
    expect(entry?.detail).toContain('ANDON');
  });

  it('an inventory id missing from pack.items is a structured error', () => {
    const engine = bootEngine();
    const r = applyContentPack(engine, {
      entities: [{ id: 'hero', type: 'player', name: 'Hero', inventory: ['ghost-item'] }],
      items: [{ id: 'worn-blade' }],
    });
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.message.includes('ghost-item'))).toBe(true);
  });
});

describe('F-0987c369 — pack.ruleProfiles clones onto WorldState.ruleProfiles', () => {
  it('writes a cloned map onto engine.store.state.ruleProfiles when present', () => {
    const engine = bootEngine();
    const pack: ContentPack = {
      entities: [{ id: 'aldric', type: 'npc', name: 'Aldric', ruleProfileId: 'healer' }],
      ruleProfiles: {
        healer: { statMapping: { attack: 'will', precision: 'instinct', resolve: 'will' } },
      },
    };
    const r = applyContentPack(engine, pack);
    expect(r.ok).toBe(true);
    expect(r.applied.ruleProfiles).toBe(1);
    expect(engine.store.state.ruleProfiles).toEqual({
      healer: { statMapping: { attack: 'will', precision: 'instinct', resolve: 'will' } },
    });
    expect(engine.world.entities['aldric'].ruleProfileId).toBe('healer');
    engine.store.state.ruleProfiles!.healer.statMapping.attack = 'vigor';
    expect(pack.ruleProfiles!.healer.statMapping.attack).toBe('will');
  });

  it('MERGES onto ruleProfiles a host already registered, never replaces the map (F-9930b9b6)', () => {
    const engine = bootEngine();
    engine.store.state.ruleProfiles = {
      brute: { statMapping: { attack: 'vigor', precision: 'vigor', resolve: 'vigor' } },
    };
    const r = applyContentPack(engine, {
      ruleProfiles: {
        healer: { statMapping: { attack: 'will', precision: 'instinct', resolve: 'will' } },
      },
    });
    expect(r.ok).toBe(true);
    expect(engine.store.state.ruleProfiles!.brute).toBeDefined();
    expect(engine.store.state.ruleProfiles!.healer).toBeDefined();
  });

  it('an entity ruleProfileId resolving only against a HOST-registered profile is not reported unresolved (F-9930b9b6)', () => {
    const engine = bootEngine();
    engine.store.state.ruleProfiles = {
      brute: { statMapping: { attack: 'vigor', precision: 'vigor', resolve: 'vigor' } },
    };
    const r = applyContentPack(engine, {
      entities: [{ id: 'ogre', type: 'npc', name: 'Ogre', ruleProfileId: 'brute' }],
      ruleProfiles: {
        healer: { statMapping: { attack: 'will', precision: 'instinct', resolve: 'will' } },
      },
    });
    expect(r.ok).toBe(true);
    expect(r.dropped.find((d) => d.path.includes('ruleProfileId'))).toBeUndefined();
  });

  it('a missing ruleProfileId lands in dropped[] only — does not flip ok', () => {
    const engine = bootEngine();
    const r = applyContentPack(engine, {
      entities: [{ id: 'aldric', type: 'npc', name: 'Aldric', ruleProfileId: 'ghost-healer' }],
      ruleProfiles: {
        healer: { statMapping: { attack: 'will', precision: 'instinct', resolve: 'will' } },
      },
    });
    expect(r.ok).toBe(true);
    expect(r.errors).toEqual([]);
    expect(engine.world.entities['aldric'].ruleProfileId).toBe('ghost-healer');
    expect(r.dropped.some((d) => d.path.includes('ruleProfileId') && d.detail.includes('ghost-healer'))).toBe(true);
  });

  it('overlay packs that omit the key keep copy-the-string', () => {
    const engine = bootEngine();
    const r = applyContentPack(engine, {
      entities: [{ id: 'aldric', type: 'npc', name: 'Aldric', ruleProfileId: 'healer' }],
    });
    expect(r.ok).toBe(true);
    expect(r.applied.ruleProfiles).toBeUndefined();
    expect(engine.store.state.ruleProfiles).toBeUndefined();
    expect(engine.world.entities['aldric'].ruleProfileId).toBe('healer');
    expect(r.dropped.find((d) => d.path.includes('ruleProfileId'))).toBeUndefined();
  });

  it('malformed ruleProfiles stay dropped[] — overlay intake still loads', () => {
    const engine = bootEngine();
    const r = applyContentPack(engine, {
      entities: [{ id: 'aldric', type: 'npc', name: 'Aldric', ruleProfileId: 'healer' }],
      ruleProfiles: 'nope' as unknown as ContentPack['ruleProfiles'],
    });
    expect(r.ok).toBe(true);
    expect(engine.world.entities['aldric'].ruleProfileId).toBe('healer');
    expect(r.dropped.some((d) => d.path === 'pack.ruleProfiles')).toBe(true);
    expect(engine.store.state.ruleProfiles).toBeUndefined();
  });

  it('ruleProfiles is allowlisted and is NOT sim-affecting', () => {
    expect([...ALLOWED_PACK_KEYS]).toContain('ruleProfiles');
    expect([...CORE_INTAKE_KEYS]).toContain('ruleProfiles');
    expect([...SIM_AFFECTING_KEYS]).not.toContain('ruleProfiles');
  });
});

describe('F-67786a6c — identity stamp: playerId/locationId from a single type:player entity', () => {
  it('stamps playerId + locationId when the pack authors exactly one type:player entity, placed', () => {
    const engine = bootEngine();
    expect(engine.store.state.playerId).toBe('');
    const r = applyContentPack(engine, {
      zones: [{ id: 'start', name: 'Start' }],
      entities: [{ id: 'hero', type: 'player', name: 'Hero' }],
      placements: [{ entityId: 'hero', zoneId: 'start' }],
    });
    expect(r.ok).toBe(true);
    expect(engine.store.state.playerId).toBe('hero');
    expect(engine.store.state.locationId).toBe('start');
  });

  it('stamps playerId only — never guesses locationId — when the player entity has no placement', () => {
    const engine = bootEngine();
    const r = applyContentPack(engine, {
      entities: [{ id: 'hero', type: 'player', name: 'Hero' }],
    });
    expect(r.ok).toBe(true);
    expect(engine.store.state.playerId).toBe('hero');
    expect(engine.store.state.locationId).toBe('');
  });

  it('does not overwrite a playerId a host already set before calling applyContentPack', () => {
    const engine = bootEngine();
    engine.store.state.playerId = 'host-hero';
    const r = applyContentPack(engine, {
      entities: [{ id: 'hero', type: 'player', name: 'Hero' }],
    });
    expect(r.ok).toBe(true);
    expect(engine.store.state.playerId).toBe('host-hero');
  });

  it('zero type:player entities: leaves playerId untouched, no advisory noise', () => {
    const engine = bootEngine();
    const r = applyContentPack(engine, {
      entities: [{ id: 'npc-1', type: 'npc', name: 'One' }],
    });
    expect(r.ok).toBe(true);
    expect(engine.store.state.playerId).toBe('');
    expect(r.advisories.find((a) => a.path === 'pack.playerId')).toBeUndefined();
  });

  it('two or more type:player entities: ambiguous, advisory only, never guesses', () => {
    const engine = bootEngine();
    const r = applyContentPack(engine, {
      entities: [
        { id: 'hero-a', type: 'player', name: 'Hero A' },
        { id: 'hero-b', type: 'player', name: 'Hero B' },
      ],
    });
    expect(r.ok).toBe(true);
    expect(engine.store.state.playerId).toBe('');
    const note = r.advisories.find((a) => a.path === 'pack.playerId');
    expect(note?.message).toContain('hero-a');
    expect(note?.message).toContain('hero-b');
  });

  it('F-67786a6c: applyContentPack on the real chapel-threshold content.json stamps playerId/locationId with no manual stamp line', () => {
    const chapelPath = join(
      dirname(fileURLToPath(import.meta.url)),
      '..', '..', 'starter-fantasy', 'src', 'content.json',
    );
    const pack = JSON.parse(readFileSync(chapelPath, 'utf8')) as ContentPack;
    const engine = bootEngine();
    expect(engine.store.state.playerId).toBe('');
    expect(engine.store.state.locationId).toBe('');
    const r = applyContentPack(engine, pack);
    expect(r.ok).toBe(true);
    // No manual `engine.store.state.playerId = ...` line above — applyContentPack
    // alone resolves it from the pack's single type:'player' entity + placement.
    expect(engine.store.state.playerId).toBe('player');
    expect(engine.store.state.locationId).toBe('chapel-entrance');
  });
});

describe('F-d54f4d67 — pack.factions merges onto WorldState.factions', () => {
  it('writes a cloned map onto engine.store.state.factions when present', () => {
    const engine = bootEngine();
    const pack: ContentPack = {
      entities: [{ id: 'aldric', type: 'npc', name: 'Aldric', faction: 'chapel-order' }],
      factions: {
        'chapel-order': { id: 'chapel-order', name: 'The Chapel Order', reputation: 10, disposition: 'friendly' },
      },
    };
    const r = applyContentPack(engine, pack);
    expect(r.ok).toBe(true);
    expect(r.applied.factions).toBe(1);
    expect(engine.store.state.factions).toEqual({
      'chapel-order': { id: 'chapel-order', name: 'The Chapel Order', reputation: 10, disposition: 'friendly' },
    });
    expect(engine.world.entities['aldric'].faction).toBe('chapel-order');
    engine.store.state.factions['chapel-order'].reputation = 999;
    expect(pack.factions!['chapel-order'].reputation).toBe(10);
  });

  it('MERGES onto factions a host already registered, never replaces the map', () => {
    const engine = bootEngine();
    engine.store.state.factions['colonial-navy'] = {
      id: 'colonial-navy', name: 'The Colonial Navy', reputation: -35, disposition: 'hostile',
    };
    const r = applyContentPack(engine, {
      factions: {
        'brethren-of-the-coast': { id: 'brethren-of-the-coast', name: 'The Brethren', reputation: 15, disposition: 'wary' },
      },
    });
    expect(r.ok).toBe(true);
    expect(engine.store.state.factions['colonial-navy']).toBeDefined();
    expect(engine.store.state.factions['brethren-of-the-coast']).toBeDefined();
  });

  it('an entity faction id resolving only against a HOST-registered faction is not reported unresolved', () => {
    const engine = bootEngine();
    engine.store.state.factions['colonial-navy'] = {
      id: 'colonial-navy', name: 'The Colonial Navy', reputation: -35, disposition: 'hostile',
    };
    const r = applyContentPack(engine, {
      entities: [{ id: 'marine', type: 'npc', name: 'Marine', faction: 'colonial-navy' }],
      factions: {
        'brethren-of-the-coast': { id: 'brethren-of-the-coast', name: 'The Brethren', reputation: 15, disposition: 'wary' },
      },
    });
    expect(r.ok).toBe(true);
    expect(r.dropped.find((d) => d.path.includes('.faction'))).toBeUndefined();
  });

  it('a missing faction id lands in dropped[] only — does not flip ok', () => {
    const engine = bootEngine();
    const r = applyContentPack(engine, {
      entities: [{ id: 'aldric', type: 'npc', name: 'Aldric', faction: 'ghost-faction' }],
      factions: {
        'chapel-order': { id: 'chapel-order', name: 'The Chapel Order', reputation: 10, disposition: 'friendly' },
      },
    });
    expect(r.ok).toBe(true);
    expect(r.errors).toEqual([]);
    expect(engine.world.entities['aldric'].faction).toBe('ghost-faction');
    expect(r.dropped.some((d) => d.path.includes('.faction') && d.detail.includes('ghost-faction'))).toBe(true);
  });

  it('overlay packs that omit the key keep copy-the-string, and do not check unresolved refs', () => {
    const engine = bootEngine();
    const r = applyContentPack(engine, {
      entities: [{ id: 'aldric', type: 'npc', name: 'Aldric', faction: 'chapel-order' }],
    });
    expect(r.ok).toBe(true);
    expect(r.applied.factions).toBeUndefined();
    expect(engine.store.state.factions).toEqual({});
    expect(engine.world.entities['aldric'].faction).toBe('chapel-order');
    expect(r.dropped.find((d) => d.path.includes('.faction'))).toBeUndefined();
  });

  it('malformed factions entries stay dropped[] only — overlay intake still loads', () => {
    const engine = bootEngine();
    const r = applyContentPack(engine, {
      entities: [{ id: 'aldric', type: 'npc', name: 'Aldric', faction: 'chapel-order' }],
      factions: {
        'chapel-order': { id: 'chapel-order', name: 'The Chapel Order' },
      } as unknown as ContentPack['factions'],
    });
    expect(r.ok).toBe(true);
    expect(engine.world.entities['aldric'].faction).toBe('chapel-order');
    expect(r.dropped.some((d) => d.path === 'pack.factions.chapel-order')).toBe(true);
    expect(engine.store.state.factions).toEqual({});
  });

  it('a non-object pack.factions stays dropped[] only — overlay intake still loads', () => {
    const engine = bootEngine();
    const r = applyContentPack(engine, {
      entities: [{ id: 'aldric', type: 'npc', name: 'Aldric' }],
      factions: 'nope' as unknown as ContentPack['factions'],
    });
    expect(r.ok).toBe(true);
    expect(r.dropped.some((d) => d.path === 'pack.factions')).toBe(true);
    expect(engine.store.state.factions).toEqual({});
  });

  it('factions is allowlisted, core-intake, and is NOT sim-affecting', () => {
    expect([...ALLOWED_PACK_KEYS]).toContain('factions');
    expect([...CORE_INTAKE_KEYS]).toContain('factions');
    expect([...SIM_AFFECTING_KEYS]).not.toContain('factions');
  });

  it('a throwing module channel also rolls back factions writes and clears applied.factions', () => {
    const engine = bootEngine();
    const r = applyContentPack(
      engine,
      {
        factions: {
          'chapel-order': { id: 'chapel-order', name: 'The Chapel Order', reputation: 10, disposition: 'friendly' },
        },
        districts: [{ id: 'd', name: 'D', zoneIds: [], tags: [] }],
      },
      { channels: [{ key: 'districts', apply: () => { throw new Error('garbage district'); } }] },
    );
    expect(r.ok).toBe(false);
    expect(engine.store.state.factions).toEqual({});
    expect(r.applied.factions).toBeUndefined();
  });
});

describe('F-749aba8e — districts[].controllingFaction unresolved walk', () => {
  it('drops an unresolved controllingFaction even when pack.factions is omitted', () => {
    const engine = bootEngine();
    const r = applyContentPack(engine, {
      districts: [{
        id: 'crypt-depths',
        name: 'Crypt Depths',
        zoneIds: ['vestry-door'],
        tags: ['cursed'],
        controllingFaction: 'chapel-undead',
      }],
    });
    expect(r.ok).toBe(true);
    expect(engine.store.state.factions).toEqual({});
    const drop = r.dropped.find((d) => d.path.includes('controllingFaction'));
    expect(drop).toBeDefined();
    expect(drop!.path).toBe('districts[0](crypt-depths).controllingFaction');
    expect(drop!.reason).toBe('needs-module-vocabulary');
    expect(drop!.detail).toContain('chapel-undead');
  });

  it('does not drop a controllingFaction that resolves against pack.factions after merge', () => {
    const engine = bootEngine();
    const r = applyContentPack(engine, {
      districts: [{
        id: 'crypt-depths',
        name: 'Crypt Depths',
        zoneIds: ['vestry-door'],
        tags: ['cursed'],
        controllingFaction: 'chapel-undead',
      }],
      factions: {
        'chapel-undead': {
          id: 'chapel-undead', name: 'Chapel Undead', reputation: 0, disposition: 'neutral',
        },
      },
    });
    expect(r.ok).toBe(true);
    expect(r.dropped.find((d) => d.path.includes('controllingFaction'))).toBeUndefined();
    expect(engine.store.state.factions['chapel-undead']).toEqual({
      id: 'chapel-undead', name: 'Chapel Undead', reputation: 0, disposition: 'neutral',
    });
  });

  it('does not drop a controllingFaction that resolves only against a host-registered faction', () => {
    const engine = bootEngine();
    engine.store.state.factions['chapel-undead'] = {
      id: 'chapel-undead', name: 'Chapel Undead', reputation: 0, disposition: 'neutral',
    };
    const r = applyContentPack(engine, {
      districts: [{
        id: 'crypt-depths',
        name: 'Crypt Depths',
        zoneIds: ['vestry-door'],
        tags: ['cursed'],
        controllingFaction: 'chapel-undead',
      }],
    });
    expect(r.ok).toBe(true);
    expect(r.dropped.find((d) => d.path.includes('controllingFaction'))).toBeUndefined();
  });

  it('uncontrolled districts (no controllingFaction) are not reported', () => {
    const engine = bootEngine();
    const r = applyContentPack(engine, {
      districts: [{
        id: 'the-warrens',
        name: 'The Warrens',
        zoneIds: ['crooked-stair'],
        tags: ['unbonded'],
      }],
    });
    expect(r.ok).toBe(true);
    expect(r.dropped.find((d) => d.path.includes('controllingFaction'))).toBeUndefined();
    expect(engine.store.state.factions).toEqual({});
  });

  it('chapel-threshold content.json merges chapel-undead onto WorldState.factions', () => {
    const chapelPath = join(
      dirname(fileURLToPath(import.meta.url)),
      '..', '..', 'starter-fantasy', 'src', 'content.json',
    );
    const pack = JSON.parse(readFileSync(chapelPath, 'utf8')) as ContentPack;
    const engine = bootEngine();
    const r = applyContentPack(engine, pack);
    expect(r.ok).toBe(true);
    expect(engine.store.state.factions['chapel-undead']).toEqual({
      id: 'chapel-undead', name: 'Chapel Undead', reputation: 0, disposition: 'neutral',
    });
    expect(r.dropped.find((d) => d.path.includes('controllingFaction'))).toBeUndefined();
  });
});

describe('F-749aba8e — seedWorldFactionsFromMembership', () => {
  it('writes defaults (name=factionId, reputation=0, disposition=neutral) for a bare membership row', () => {
    const engine = bootEngine();
    seedWorldFactionsFromMembership(engine.store.state, [
      { factionId: 'chapel-undead' },
    ]);
    expect(engine.store.state.factions['chapel-undead']).toEqual({
      id: 'chapel-undead',
      name: 'chapel-undead',
      reputation: 0,
      disposition: 'neutral',
    });
  });

  it('lifts authored name/reputation/disposition off the same membership row (no third list)', () => {
    const engine = bootEngine();
    seedWorldFactionsFromMembership(engine.store.state, [
      {
        factionId: 'colonial-navy',
        name: 'The Colonial Navy',
        reputation: -35,
        disposition: 'hostile',
      },
    ]);
    expect(engine.store.state.factions['colonial-navy']).toEqual({
      id: 'colonial-navy',
      name: 'The Colonial Navy',
      reputation: -35,
      disposition: 'hostile',
    });
  });

  it('does not replace a host-registered (or pack.factions-merged) record', () => {
    const engine = bootEngine();
    engine.store.state.factions['chapel-undead'] = {
      id: 'chapel-undead', name: 'Chapel Undead', reputation: 4, disposition: 'wary',
    };
    seedWorldFactionsFromMembership(engine.store.state, [
      { factionId: 'chapel-undead', reputation: 0, disposition: 'neutral' },
    ]);
    expect(engine.store.state.factions['chapel-undead'].reputation).toBe(4);
    expect(engine.store.state.factions['chapel-undead'].name).toBe('Chapel Undead');
  });

  it('does not invent ids that were not on the membership roster', () => {
    const engine = bootEngine();
    seedWorldFactionsFromMembership(engine.store.state, [
      { factionId: 'survivors' },
    ]);
    expect(Object.keys(engine.store.state.factions)).toEqual(['survivors']);
  });
});

describe('Step 1 Route E — 13 world-forge C4 keys declared, dropped as evaluated-not-mapped, typos still refused', () => {
  const THIRTEEN_FORGE_KEYS = [
    'connections',
    'spawnPoints',
    'playerTemplate',
    'lootTables',
    'landmarks',
    'strata',
    'stratumLinks',
    'transitions',
    'craftingStations',
    'marketNodes',
    'buildings',
    'hubs',
    'strongholds',
  ] as const;

  it('allows all 13 keys through runLoadGate and leaves them out of SIM_AFFECTING_KEYS', () => {
    const pack: Record<string, unknown> = { zones: [], entities: [] };
    for (const k of THIRTEEN_FORGE_KEYS) {
      pack[k] = k === 'playerTemplate' ? { name: 'Hero' } : [];
      expect([...ALLOWED_PACK_KEYS]).toContain(k);
      expect([...SIM_AFFECTING_KEYS]).not.toContain(k);
      expect(typeof EVALUATED_NOT_MAPPED_KEYS[k]).toBe('string');
      expect(EVALUATED_NOT_MAPPED_KEYS[k].length).toBeGreaterThan(0);
    }

    const gate = runLoadGate(pack as unknown as ContentPack, { engineVersion: '3.12.1' });
    expect(gate.ok, gate.report).toBe(true);
  });

  it('applyContentPack reports each present key among the 13 in dropped[] as evaluated-not-mapped', () => {
    const engine = bootEngine();
    const pack: Record<string, unknown> = { zones: [], entities: [] };
    for (const k of THIRTEEN_FORGE_KEYS) {
      pack[k] = k === 'playerTemplate' ? { name: 'Hero' } : [{ id: `${k}-1` }];
    }

    const r = applyContentPack(engine, pack as unknown as ContentPack);
    expect(r.ok).toBe(true);
    for (const k of THIRTEEN_FORGE_KEYS) {
      const entry = r.dropped.find((d) => d.path === `pack.${k}`);
      expect(entry, `expected dropped entry for pack.${k}`).toBeDefined();
      expect(entry!.reason).toBe('evaluated-not-mapped');
      expect(entry!.detail.length).toBeGreaterThan(0);
    }
  });

  it('still refuses a typo key by name even with the 13 C4 keys allowed', () => {
    const gate = runLoadGate(
      { zones: [], connectionz: [] } as unknown as ContentPack,
      { engineVersion: '3.12.1' },
    );
    expect(gate.ok).toBe(false);
    const allowlist = gate.checks.find((c) => c.check === 'key-allowlist');
    expect(allowlist?.ok).toBe(false);
    expect(allowlist?.actual).toContain('connectionz');
    expect(gate.report).toContain('connectionz');
  });

  it('connections reason agrees with zoneDefinitionToState: traversal reads only neighbors and exits is dropped with no-runtime-field', () => {
    const reason = EVALUATED_NOT_MAPPED_KEYS.connections;
    expect(reason).not.toMatch(/\breads\b[^;]*\bexits\b/i);
    expect(reason.startsWith('EVALUATED, not mapped into runtime intake:')).toBe(true);
    expect(reason).toContain('only `zones[].neighbors`');
    expect(reason).toContain('`zones[].exits` is dropped with `no-runtime-field`');
    expect(reason).toContain('typed edge records (`kind`, `bidirectional`, `condition`) have no WorldState channel yet');

    const engine = bootEngine();
    const r = applyContentPack(engine, {
      zones: [],
      entities: [],
      connections: [{ fromZoneId: 'a', toZoneId: 'b', kind: 'door', bidirectional: true }],
    } as unknown as ContentPack);
    const droppedConn = r.dropped.find((d) => d.path === 'pack.connections');
    expect(droppedConn).toBeDefined();
    expect(droppedConn!.detail).not.toMatch(/\breads\b[^;]*\bexits\b/i);
    expect(droppedConn!.detail).toContain('only `zones[].neighbors`');
  });
});

describe('applyContentPack — JSON state validation & upfront clone guard', () => {
  it('allows canonical-only edge cases (non-ASCII keys, >9e9 numbers, NUL, lone surrogates) through content intake', () => {
    const engine = bootEngine();
    const r = applyContentPack(engine, {
      zones: [{ id: 'clean-zone', name: 'Clean' }],
      entities: [
        {
          id: 'npc-edge',
          type: 'npc',
          name: 'Npc',
          custom: {
            ['caf\u00e9']: 1,
            gold: 1e10,
            nul: 'a\u0000b',
            surrogate: 'x\ud800y',
          },
        },
      ],
    } as unknown as ContentPack);

    expect(r.ok).toBe(true);
    expect(r.applied.zones).toBe(1);
    expect(r.applied.entities).toBe(1);
    expect(engine.world.zones['clean-zone']).toBeDefined();
    expect(engine.world.entities['npc-edge']).toBeDefined();
  });

  it('refuses non-JSON values introduced by a pack (NaN) or channel (bigint) and rolls back applied writes', () => {
    const engineNaN = bootEngine();
    let resNaN!: ReturnType<typeof applyContentPack>;
    expect(() => {
      resNaN = applyContentPack(
        engineNaN,
        {
          zones: [{ id: 'clean-zone', name: 'Clean' }],
          entities: [
            {
              id: 'npc-bad',
              type: 'npc',
              name: 'Npc',
              custom: { hp: Number.NaN },
            },
          ],
        } as unknown as ContentPack,
        { prevalidated: true },
      );
    }).not.toThrow();

    expect(resNaN.ok).toBe(false);
    expect(resNaN.errors.some((e) => e.code === 'NON_FINITE_NUMBER')).toBe(true);
    expect(engineNaN.world.zones['clean-zone']).toBeUndefined();
    expect(engineNaN.world.entities['npc-bad']).toBeUndefined();
    expect(resNaN.applied.zones).toBeUndefined();
    expect(resNaN.applied.entities).toBeUndefined();

    const engineBig = bootEngine();
    const resBig = applyContentPack(
      engineBig,
      {
        zones: [{ id: 'clean-zone', name: 'Clean' }],
        districts: [{ id: 'd1', name: 'District', zoneIds: ['clean-zone'], tags: [] }],
      },
      {
        channels: [
          {
            key: 'districts',
            apply: (target) => {
              target.world.globals.big = 42n as unknown as never;
              return { applied: 1 };
            },
          },
        ],
      },
    );
    expect(resBig.ok).toBe(false);
    expect(resBig.errors.some((e) => e.code === 'UNSUPPORTED_VALUE_TYPE')).toBe(true);
    expect(engineBig.world.zones['clean-zone']).toBeUndefined();
    expect(engineBig.world.globals.big).toBeUndefined();
    expect(resBig.applied).toEqual({});
  });

  it('refuses pre-existing closure or uncloneable (WeakMap) world state upfront without applying anything', () => {
    const fnEngine = bootEngine();
    fnEngine.world.globals.fn = (() => 1) as unknown as never;
    const fnResult = applyContentPack(fnEngine, {
      zones: [{ id: 'clean-zone', name: 'Clean' }],
      entities: [{ id: 'npc-1', type: 'npc', name: 'One' }],
    } as unknown as ContentPack);
    expect(fnResult.ok).toBe(false);
    expect(fnResult.errors.some((e) => e.code === 'UNSUPPORTED_VALUE_TYPE')).toBe(true);
    expect(fnResult.applied).toEqual({});
    expect(fnEngine.world.zones['clean-zone']).toBeUndefined();
    expect(fnEngine.world.entities['npc-1']).toBeUndefined();

    const wmEngine = bootEngine();
    wmEngine.world.globals.handle = new WeakMap() as unknown as never;
    const wmResult = applyContentPack(wmEngine, {
      zones: [{ id: 'clean-zone', name: 'Clean' }],
      entities: [{ id: 'npc-1', type: 'npc', name: 'One' }],
    } as unknown as ContentPack);
    expect(wmResult.ok).toBe(false);
    expect(wmResult.errors.some((e) => e.code === 'UNCLONEABLE_WORLD_STATE')).toBe(true);
    expect(wmResult.applied).toEqual({});
    expect(wmEngine.world.zones['clean-zone']).toBeUndefined();
    expect(wmEngine.world.entities['npc-1']).toBeUndefined();
  });

  it('rolls back applied world writes before rethrowing a non-digest validation error', () => {
    const engine = bootEngine();
    expect(() =>
      applyContentPack(
        engine,
        {
          zones: [{ id: 'rollback-zone', name: 'Rollback Zone' }],
          districts: [{ id: 'd1', name: 'District', zoneIds: ['rollback-zone'], tags: [] }],
        },
        {
          channels: [
            {
              key: 'districts',
              apply: (target) => {
                Object.defineProperty(target.world.globals, 'exploding', {
                  enumerable: true,
                  configurable: true,
                  get() {
                    throw new TypeError('getter exploded');
                  },
                });
                return { applied: 1 };
              },
            },
          ],
        },
      ),
    ).toThrow(TypeError);

    expect(engine.world.zones['rollback-zone']).toBeUndefined();
    expect('exploding' in engine.world.globals).toBe(false);
  });
});

describe('Wave 2 intake hardening — F-12cef80e, F-15abf76a, F-72ad1409, F-73ec5bad, F-94ada3d2, F-b119f384', () => {
  it('F-12cef80e: rejects non-finite reputations and malformed entityAi fields', () => {
    const engine = bootEngine();
    const r = applyContentPack(
      engine,
      {
        entities: [{ id: 'g', type: 'npc', name: 'G' }],
        entityAi: {
          g: {
            profileId: 'aggressive',
            goals: 'not-an-array' as unknown as string[],
            fears: [42 as unknown as string, 'fire'],
            alertLevel: Number.POSITIVE_INFINITY,
            knowledge: 'nope' as unknown as Record<string, unknown>,
          },
        },
        factions: {
          bad: { id: 'bad', name: 'Bad', reputation: Number.NaN, disposition: 'neutral' },
          good: { id: 'good', name: 'Good', reputation: 5, disposition: 'friendly' },
        },
      },
      { profiles: [{ id: 'aggressive' }] },
    );
    expect(r.ok).toBe(true);
    expect(engine.world.entities['g'].ai).toEqual({
      profileId: 'aggressive',
      goals: [],
      fears: ['fire'],
      alertLevel: 0,
      knowledge: {},
    });
    expect(engine.store.state.factions['bad']).toBeUndefined();
    expect(engine.store.state.factions['good']?.reputation).toBe(5);

    const world = { factions: {} as Record<string, any> };
    seedWorldFactionsFromMembership(world, [
      { factionId: 'inf-fac', reputation: Number.NEGATIVE_INFINITY },
    ]);
    expect(world.factions['inf-fac'].reputation).toBe(0);
  });

  it('F-94ada3d2 & F-b119f384: Object.hasOwn guards prototype keys and handles undefined state.factions', () => {
    const engine = bootEngine();
    const r = applyContentPack(engine, {
      entities: [
        { id: 'e1', type: 'npc', name: 'E1', ruleProfileId: 'toString', faction: 'constructor' },
      ],
      ruleProfiles: {
        healer: { statMapping: { attack: 'will', precision: 'instinct', resolve: 'will' } },
      },
      factions: {
        order: { id: 'order', name: 'Order', reputation: 1, disposition: 'friendly' },
      },
      districts: [
        { id: 'd1', name: 'D1', zoneIds: [], tags: [], controllingFaction: 'toString' },
      ],
    });
    expect(r.ok).toBe(true);
    expect(r.dropped.some((d) => d.path.includes('ruleProfileId') && d.detail.includes('toString'))).toBe(true);
    expect(r.dropped.some((d) => d.path.includes('.faction') && d.detail.includes('constructor'))).toBe(true);
    expect(r.dropped.some((d) => d.path.includes('controllingFaction') && d.detail.includes('toString'))).toBe(true);

    // Undefined engine.store.state.factions must not throw TypeError
    const noFactionsEngine = bootEngine();
    (noFactionsEngine.store.state as unknown as { factions?: unknown }).factions = undefined;
    expect(() =>
      applyContentPack(noFactionsEngine, {
        districts: [{ id: 'd1', name: 'D1', zoneIds: [], tags: [], controllingFaction: 'guild' }],
      }),
    ).not.toThrow();
  });

  it('F-15abf76a: retainResolvedItems error prevents adding partially stripped entity, applied skips 0 counts, and entryGate tolerates non-object conditions', () => {
    const engine = bootEngine();
    const r = applyContentPack(
      engine,
      {
        items: [{ id: 'real-item' }],
        entities: [{ id: 'hero', type: 'player', name: 'Hero', inventory: ['real-item', 'missing-item'] }],
      },
      { atomic: false },
    );
    expect(r.ok).toBe(false);
    expect(engine.world.entities['hero']).toBeUndefined();
    expect(r.applied.entities).toBeUndefined();

    const zone = zoneDefinitionToState({
      id: 'gated',
      name: 'Gated',
      entryGate: {
        mode: 'hard',
        conditions: [null as unknown as any, { type: 'has-item', params: { id: 'key' } }],
      },
    });
    expect(zone.entryGate?.conditions).toHaveLength(1);
    expect(zone.entryGate?.conditions[0].type).toBe('has-item');
  });

  it('F-72ad1409: atomic rollback restores WorldState and invokes channel rollback hooks on non-throwing channel errors', () => {
    const engine = bootEngine();
    const externalRegistry: string[] = [];
    const r = applyContentPack(
      engine,
      {
        zones: [{ id: 'z1', name: 'Z1' }],
        districts: [{ id: 'd1', name: 'D1', zoneIds: ['z1'], tags: [] }],
        encounterAnchors: [{ id: 'a1', zoneId: 'z1', encounterType: 'ambush', enemyIds: [], probability: 0.5, cooldownTurns: 1, tags: [] }],
      },
      {
        channels: [
          {
            key: 'districts',
            apply: () => {
              externalRegistry.push('d1');
              return { applied: 1 };
            },
            rollback: () => {
              externalRegistry.length = 0;
            },
          },
          {
            key: 'encounterAnchors',
            apply: () => ({
              applied: 0,
              errors: [{ path: 'pack.encounterAnchors', message: 'invalid anchor' }],
            }),
          },
        ],
      },
    );
    expect(r.ok).toBe(false);
    expect(engine.world.zones['z1']).toBeUndefined();
    expect(r.applied).toEqual({});
    expect(externalRegistry).toEqual([]);
  });

  it('F-73ec5bad: consumedKeys and sessionKeysHandled suppress false-positive dropped[] notices', async () => {
    const { consumedKeysFromSession } = await import('./intake.js');
    const pack: ContentPack = {
      zones: [{ id: 'z1', name: 'Z1' }],
      buildCatalog: { requiredFlaws: 0, maxTraits: 2, traits: [] },
      progressionTrees: [{ id: 't1', name: 'T1', currency: 'xp', nodes: [] }],
      dialogues: [{ id: 'd1', speakers: [], entryNodeId: 'n1', nodes: { n1: { id: 'n1', text: 'hi' } } }],
      quests: [{ id: 'q1', name: 'Q1', stages: [{ id: 's1', name: 'S1' }] }],
    };
    const session = extractSessionContent(pack);
    const r = applyContentPack(bootEngine(), pack, {
      consumedKeys: consumedKeysFromSession(session),
    });
    expect(r.ok).toBe(true);
    expect(r.dropped).toEqual([]);

    const rSessionOnly = applyContentPack(bootEngine(), pack, {
      sessionKeysHandled: true,
    });
    expect(rSessionOnly.dropped.some((d) => d.path === 'pack.buildCatalog')).toBe(false);
    expect(rSessionOnly.dropped.some((d) => d.path === 'pack.progressionTrees')).toBe(false);
    // Unhandled unrouted keys still reported when not in consumedKeys
    expect(rSessionOnly.dropped.some((d) => d.path === 'pack.dialogues')).toBe(true);
  });

  it('F-ca5ec220: cloneFactions drops mismatched faction record id vs map key with a diagnostic notice', () => {
    const engine = bootEngine();
    const r = applyContentPack(engine, {
      factions: {
        guild: { id: 'other', name: 'Guild', reputation: 0, disposition: 'neutral' },
      },
    });
    expect(r.ok).toBe(true);
    expect(engine.store.state.factions.guild).toBeUndefined();
    expect(r.dropped.some((d) => d.path === 'pack.factions.guild.id' && d.detail.includes('does not match map key'))).toBe(true);
  });

  it('F-e945c48e: sanitizes untrusted placement and itemPlacement IDs in diagnostics', () => {
    const engine = bootEngine();
    const r = applyContentPack(engine, {
      items: [{ id: 'torch', name: 'Torch' }],
      placements: [{ entityId: 'ghost\x1b[31m\nspoof', zoneId: 'missing\x1b[32m\nzone' }],
      itemPlacements: [{ itemId: 'bad\x1b[33m\nitem', entityId: 'bad\x1b[34m\nactor' }],
    });
    expect(r.ok).toBe(false);
    for (const err of r.errors) {
      expect(err.path).not.toContain('\x1b');
      expect(err.path).not.toContain('\n');
      expect(err.message).not.toContain('\x1b');
      expect(err.message).not.toContain('\n');
    }
    expect(r.errors.some((e) => e.message.includes('ghost\\x1b[31m\\nspoof'))).toBe(true);
    expect(r.errors.some((e) => e.message.includes('bad\\x1b[33m\\nitem'))).toBe(true);
  });

  it('F-d894e9bb: surfaces channel rollback() exceptions as structured channel_rollback_failed errors', () => {
    const engine = bootEngine();
    const r = applyContentPack(
      engine,
      {
        districts: [{ id: 'd1', name: 'D1', zoneIds: [], tags: [] }],
        encounterAnchors: [
          { id: 'e1', zoneId: 'z1', encounterType: 'ambush', enemyIds: [], probability: 0.5, cooldownTurns: 1, tags: [] },
        ],
      },
      {
        channels: [
          {
            key: 'districts',
            apply: () => ({ applied: 1 }),
            rollback: () => {
              throw new Error('registry locked\x1b[31m\nnow');
            },
          },
          {
            key: 'encounterAnchors',
            apply: () => {
              throw new Error('anchor boom');
            },
          },
        ],
      },
    );
    expect(r.ok).toBe(false);
    const rbErr = r.errors.find((e) => e.code === 'channel_rollback_failed');
    expect(rbErr).toBeDefined();
    expect(rbErr?.path).toBe('pack.districts');
    expect(rbErr?.message).toContain('registry locked\\x1b[31m\\nnow');
    expect(rbErr?.message).not.toContain('\x1b');
  });

  it('F-ff9b3c65: registerItemCatalog deep-clones items, merges overlays by id, and omits applied.items if state.modules is unavailable', () => {
    const engine = bootEngine();
    const baseItem = {
      id: 'sword',
      name: 'Iron Sword',
      statModifiers: { might: 2 },
      grantedTags: ['blade'],
    };
    const shieldItem = { id: 'shield', name: 'Oak Shield', grantedTags: ['armor'] };
    const r1 = applyContentPack(engine, { items: [baseItem, shieldItem] });
    expect(r1.ok).toBe(true);
    expect(r1.applied.items).toBe(2);

    // Mutating the input pack must NOT mutate stored module catalog
    baseItem.statModifiers.might = 999;
    baseItem.grantedTags.push('mutated');
    const storedAfterBase = engine.store.state.modules['content-pack-items'] as Array<Record<string, unknown>>;
    expect((storedAfterBase.find((i) => i.id === 'sword')?.statModifiers as Record<string, number>)?.might).toBe(2);
    expect(storedAfterBase.find((i) => i.id === 'sword')?.grantedTags).toEqual(['blade']);

    // Overlay pack merges by id without wiping base shield
    const r2 = applyContentPack(engine, {
      items: [
        { id: 'sword', name: 'Steel Sword', statModifiers: { might: 5 } },
        { id: 'potion', name: 'Healing Draught' },
      ],
    });
    expect(r2.ok).toBe(true);
    expect(r2.applied.items).toBe(2);
    const storedAfterOverlay = engine.store.state.modules['content-pack-items'] as Array<Record<string, unknown>>;
    expect(storedAfterOverlay.map((i) => i.id)).toEqual(['sword', 'shield', 'potion']);
    expect(storedAfterOverlay.find((i) => i.id === 'sword')?.name).toBe('Steel Sword');

    // Non-object state.modules must not report applied.items
    const brokenEngine = bootEngine();
    (brokenEngine.store.state as { modules?: unknown }).modules = null;
    const r3 = applyContentPack(brokenEngine, { items: [{ id: 'dagger', name: 'Dagger' }] });
    expect(r3.applied.items).toBeUndefined();
  });

  it('F-fd807240: sanitizes untrusted keys/ids in intake dropped[] and retainResolvedItems() diagnostics', () => {
    const engine = bootEngine();
    const r = applyContentPack(engine, {
      entities: [
        {
          id: 'hero',
          type: 'player',
          name: 'Hero',
          faction: 'fac\x1b[31m\nmissing',
          ruleProfileId: 'rp\x1b[32m\nmissing',
          inventory: ['inv\x1b[33m\nmissing'],
          equipment: { ['slot\x1b[34m\nx']: 'eq\x1b[35m\nmissing' },
        },
      ],
      items: [{ id: 'real-item', name: 'Real Item' }],
      factions: { 'bad\x1b[36m\nfac': { id: '' } as unknown as { id: string; name: string; reputation: number; disposition: string } },
      ruleProfiles: { 'bad\x1b[37m\nrp': { statMapping: null } as unknown as { statMapping: { attack: string; precision: string; resolve: string } } },
      districts: [{ id: 'd1', name: 'D1', zoneIds: [], tags: [], controllingFaction: 'dist\x1b[31m\nfac' }],
    }, { atomic: false });
    for (const d of r.dropped) {
      expect(d.path).not.toContain('\x1b');
      expect(d.path).not.toContain('\n');
      expect(d.detail).not.toContain('\x1b');
      expect(d.detail).not.toContain('\n');
    }
    for (const e of r.errors) {
      expect(e.path).not.toContain('\x1b');
      expect(e.path).not.toContain('\n');
      expect(e.message).not.toContain('\x1b');
      expect(e.message).not.toContain('\n');
    }
  });

  it('F-98e0793d: skips channel.apply() when channel.validate() returns blocking errors even under atomic: false', () => {
    const engine = bootEngine();
    let districtsApplyCalls = 0;
    let hazardsApplyCalls = 0;
    const r = applyContentPack(
      engine,
      {
        districts: [{ id: 'd1', name: 'Bad District', zoneIds: [], tags: [] }],
        hazardDefinitions: [{ id: 'h1', trigger: 'enter', effects: [] }],
      },
      {
        atomic: false,
        channels: [
          {
            key: 'districts',
            validate: () => [{ path: 'districts[0]', message: 'bad district' }],
            apply: () => {
              districtsApplyCalls++;
              return { applied: 1 };
            },
          },
          {
            key: 'hazardDefinitions',
            validate: () => [],
            apply: () => {
              hazardsApplyCalls++;
              return { applied: 1 };
            },
          },
        ],
      },
    );
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.path === 'districts[0]' && e.message === 'bad district')).toBe(true);
    expect(districtsApplyCalls).toBe(0);
    expect(hazardsApplyCalls).toBe(1);
    expect(r.applied.hazardDefinitions).toBe(1);
    expect(r.applied.districts).toBeUndefined();
  });

  it('F-3603ce56: extractSessionContent rejects manifests with empty or whitespace-only title', () => {
    const emptyTitle = extractSessionContent({
      manifest: {
        id: 'pack-1',
        title: '   ',
        version: '1.0.0',
        engineVersion: '>=4.0.0 <5.0.0',
        ruleset: 'r',
        modules: [],
      } as unknown as ContentPack['manifest'],
    });
    expect(emptyTitle.manifest).toBeUndefined();
    expect(emptyTitle.advisories.some((a) => a.path === 'pack.manifest')).toBe(true);
  });

  it('F-5228ff36: UNROUTED_DECLARED_KEYS uses plain author-facing guidance without internal C3/REPORT jargon', () => {
    for (const [key, detail] of UNROUTED_DECLARED_KEYS) {
      expect(detail, `${key} should omit internal C3 jargon`).not.toMatch(/\bC3\b/);
      expect(detail, `${key} should omit REPORT §4 jargon`).not.toContain('REPORT §4');
      expect(detail, `${key} should omit authoring hole jargon`).not.toContain('authoring hole');
      expect(detail, `${key} should mention consumedKeys`).toContain('consumedKeys');
    }
    const dialoguesDetail = UNROUTED_DECLARED_KEYS.find(([k]) => k === 'dialogues')![1];
    expect(dialoguesDetail).toContain('extractSessionContent');
    expect(dialoguesDetail).toContain('consumedKeysFromSession');
    expect(dialoguesDetail).toContain('createDialogueCore');
  });

  it('F-14bcde54: atomic rollback clears reverted dropped[]/warnings[] and emits an ATOMIC_ROLLBACK advisory', () => {
    const engine = bootEngine();
    const r = applyContentPack(engine, {
      zones: [
        { id: 'good-z', name: 'Good', description: [{ text: 'prose dropped on valid slice' }] },
        { id: '', name: 'Broken Zone' },
      ],
      entities: [
        { id: 'ok-npc', type: 'npc', name: 'OK', aiProfile: 'ghost-brain' },
      ],
    });
    expect(r.ok).toBe(false);
    expect(r.applied).toEqual({});
    expect(engine.world.zones['good-z']).toBeUndefined();
    expect(engine.world.entities['ok-npc']).toBeUndefined();
    expect(r.dropped).toEqual([]);
    expect(r.warnings).toEqual([]);
    const rbAdv = r.advisories.find((a) => a.code === 'ATOMIC_ROLLBACK');
    expect(rbAdv).toBeDefined();
    expect(rbAdv!.message).toContain('atomic rollback reverted all world mutations');
  });

  it('F-a3877425: cyclic item objects in pack.items fail with a structured error and roll back cleanly instead of RangeError', () => {
    const engine = bootEngine();
    const cyclicItem: Record<string, unknown> = { id: 'ring', name: 'Ouroboros Ring' };
    cyclicItem.provenance = { source: cyclicItem };
    let r!: ReturnType<typeof applyContentPack>;
    expect(() => {
      r = applyContentPack(engine, {
        zones: [{ id: 'z1', name: 'Z1' }],
        items: [cyclicItem as unknown as NonNullable<ContentPack['items']>[number]],
      });
    }).not.toThrow();
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.code === 'CYCLIC_ITEM_VALUE' && e.message.includes('circular reference'))).toBe(true);
    expect(engine.world.zones['z1']).toBeUndefined();
  });

  it('F-8bac5feb & F-410e8fc5: extractSessionContent() and seedWorldFactionsFromMembership() guard null/non-object inputs', () => {
    const nullSession = extractSessionContent(null as unknown as ContentPack);
    expect(nullSession.advisories).toEqual([
      { path: 'pack', message: 'content pack must be a plain object' },
    ]);

    expect(() =>
      seedWorldFactionsFromMembership(
        null as unknown as Parameters<typeof seedWorldFactionsFromMembership>[0],
        [],
      ),
    ).not.toThrow();
    const world: Parameters<typeof seedWorldFactionsFromMembership>[0] = { factions: {} };
    expect(() =>
      seedWorldFactionsFromMembership(
        world,
        [null, undefined, 42, { factionId: 'guild', name: 'Guild' }] as unknown as Parameters<typeof seedWorldFactionsFromMembership>[1],
      ),
    ).not.toThrow();
    expect(world.factions.guild?.name).toBe('Guild');
    expect(() =>
      seedWorldFactionsFromMembership(
        world,
        null as unknown as Parameters<typeof seedWorldFactionsFromMembership>[1],
      ),
    ).not.toThrow();
  });

  it('F-30661e5f & F-42ea7588: unplaced-entities advisory skips unconverted/missing-id entities and sanitizes entity IDs', () => {
    const engine = bootEngine();
    const r = applyContentPack(
      engine,
      {
        entities: [
          { type: 'npc', name: 'No ID' } as unknown as NonNullable<ContentPack['entities']>[number],
          { id: 'bad\x1b[31m\nnpc', type: 'npc', name: 'Dirty ID' },
        ],
      },
      { atomic: false },
    );
    const placementAdv = r.advisories.find((a) => a.path === 'pack.placements');
    expect(placementAdv).toBeDefined();
    expect(placementAdv!.message).not.toContain('undefined');
    expect(placementAdv!.message).not.toContain('\x1b');
    expect(placementAdv!.message).not.toContain('\n');
    expect(placementAdv!.message).toContain('bad\\x1b[31m\\nnpc');
    expect(placementAdv!.message).toContain('1 of 1 converted entity');
  });

  it('F-6aad746c: sanitizes control/ANSI characters in duplicate and unrecognized channel keys', () => {
    const engine = bootEngine();
    const dirtyUnknown = 'bogus\x1b[31m\nkey';
    const r = applyContentPack(
      engine,
      { districts: [] },
      {
        channels: [
          { key: 'districts', apply: () => ({ applied: 0 }) },
          { key: 'districts', apply: () => ({ applied: 0 }) },
          { key: dirtyUnknown, apply: () => ({ applied: 0 }) },
        ],
      },
    );
    const unknownAdv = r.advisories.find((a) => a.path.includes('bogus'));
    expect(unknownAdv).toBeDefined();
    expect(unknownAdv!.path).toBe('channels.bogus\\x1b[31m\\nkey');
    expect(unknownAdv!.message).toContain('bogus\\x1b[31m\\nkey');
    expect(unknownAdv!.message).not.toContain('\x1b');
    expect(unknownAdv!.message).not.toContain('\n');

    const dirtyDup = 'dup\x1b[32m\nchan';
    const r2 = applyContentPack(
      engine,
      {},
      {
        channels: [
          { key: dirtyDup, apply: () => ({ applied: 0 }) },
          { key: dirtyDup, apply: () => ({ applied: 0 }) },
        ],
      },
    );
    const dupAdv = r2.advisories.find((a) => a.message.includes('duplicate intake channel key'));
    expect(dupAdv).toBeDefined();
    expect(dupAdv!.path).toBe('channels.dup\\x1b[32m\\nchan');
    expect(dupAdv!.message).toContain('dup\\x1b[32m\\nchan');
    expect(dupAdv!.message).not.toContain('\x1b');
    expect(dupAdv!.message).not.toContain('\n');
  });

  it('F-9d9b93ce: ATOMIC_ROLLBACK reports channel rollback failures and clears pre-rollback slice advisories', () => {
    const engine = bootEngine();
    const r = applyContentPack(
      engine,
      {
        zones: [{ id: 'z1', name: 'Z1' }],
        entities: [
          { id: 'p1', type: 'player', name: 'Hero 1' },
          { id: 'p2', type: 'player', name: 'Hero 2' },
        ],
        districts: [{ id: 'd1', name: 'D1', zoneIds: ['z1'], tags: [] }],
        encounterAnchors: [
          {
            id: 'a1',
            zoneId: 'z1',
            encounterType: 'ambush',
            enemyIds: [],
            probability: 1,
            cooldownTurns: 1,
            tags: [],
          },
        ],
      },
      {
        channels: [
          {
            key: 'districts',
            apply: () => ({ applied: 1 }),
            rollback: () => {
              throw new Error('registry locked');
            },
          },
          {
            key: 'encounterAnchors',
            apply: () => {
              throw new Error('boom');
            },
          },
        ],
      },
    );
    expect(r.ok).toBe(false);
    expect(engine.world.zones['z1']).toBeUndefined();
    expect(r.errors.some((e) => e.code === 'channel_rollback_failed')).toBe(true);
    expect(r.advisories.some((a) => a.path === 'pack.placements')).toBe(false);
    expect(r.advisories.some((a) => a.path === 'pack.playerId')).toBe(false);
    const rbAdv = r.advisories.find((a) => a.code === 'ATOMIC_ROLLBACK');
    expect(rbAdv).toBeDefined();
    expect(rbAdv!.message).toContain('external intake channel rollbacks failed');
    expect(rbAdv!.message).not.toContain('no state was persisted');
  });
});

