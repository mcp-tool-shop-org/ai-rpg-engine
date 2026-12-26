import { describe, it, expect } from 'vitest';
import { loadContent } from './loader.js';
import type { ContentPack } from './refs.js';

// Fixture: valid chapel-threshold-style content
const chapelPack: ContentPack = {
  entities: [
    { id: 'player', type: 'player', name: 'Wanderer', tags: ['player'], baseStats: { vigor: 5, instinct: 4 }, baseResources: { hp: 20, stamina: 8 } },
    { id: 'pilgrim', type: 'npc', name: 'Suspicious Pilgrim', tags: ['npc'], baseStats: { vigor: 2 } },
    { id: 'ash-ghoul', type: 'enemy', name: 'Ash Ghoul', tags: ['enemy', 'undead'], baseStats: { vigor: 4 }, baseResources: { hp: 12 } },
  ],
  zones: [
    { id: 'chapel-entrance', name: 'Ruined Chapel Entrance', tags: ['interior'], neighbors: ['chapel-nave', 'chapel-alcove'], light: 3 },
    { id: 'chapel-nave', name: 'Chapel Nave', tags: ['interior'], neighbors: ['chapel-entrance', 'vestry-door'], light: 4 },
    { id: 'chapel-alcove', name: 'Shadowed Alcove', tags: ['interior', 'dark'], neighbors: ['chapel-entrance'], light: 1 },
    { id: 'vestry-door', name: 'Vestry Passage', tags: ['interior'], neighbors: ['chapel-nave', 'crypt-chamber'], light: 2 },
    { id: 'crypt-chamber', name: 'Crypt Antechamber', tags: ['interior', 'cursed'], neighbors: ['vestry-door'], light: 1 },
  ],
  dialogues: [
    {
      id: 'pilgrim-talk',
      speakers: ['pilgrim'],
      entryNodeId: 'greeting',
      nodes: {
        greeting: { id: 'greeting', speaker: 'Pilgrim', text: 'You should not be here.', choices: [{ id: 'ask', text: 'Why?', nextNodeId: 'warn' }] },
        warn: { id: 'warn', speaker: 'Pilgrim', text: 'Danger below.' },
      },
    },
  ],
  quests: [],
};

describe('loadContent', () => {
  it('loads valid chapel content', () => {
    const r = loadContent(chapelPack);
    expect(r.ok).toBe(true);
    expect(r.errors).toHaveLength(0);
    expect(r.summary).toContain('3 entities');
    expect(r.summary).toContain('5 zones');
    expect(r.summary).toContain('1 dialogues');
  });

  it('loads dialogue nodes whose speaker is empty or omitted when dialogue speaker resolves', () => {
    const r = loadContent({
      entities: [{ id: 'keeper', type: 'npc', name: 'Keeper' }],
      dialogues: [
        {
          id: 'keeper-talk',
          speakers: ['keeper'],
          entryNodeId: 'start',
          nodes: {
            start: { id: 'start', speaker: '', text: 'Step inside.', nextNodeId: 'follow' },
            follow: { id: 'follow', text: 'Ask what you will.' },
          },
        },
      ],
    });
    expect(r.ok, JSON.stringify(r.errors)).toBe(true);
    expect(r.errors).toHaveLength(0);
  });

  it('loads empty pack', () => {
    const r = loadContent({});
    expect(r.ok).toBe(true);
    expect(r.summary).toContain('0 entities');
  });

  it('catches schema errors in entities', () => {
    const r = loadContent({
      entities: [{ id: '', type: 'x', name: 'Y' } as any],
    });
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.path.includes('id'))).toBe(true);
  });

  it('catches schema errors in zones', () => {
    const r = loadContent({
      zones: [{ id: 'z1' } as any],
    });
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.path.includes('name'))).toBe(true);
  });

  it('catches schema + ref errors together', () => {
    const r = loadContent({
      entities: [{ id: 'p', type: 'player', name: 'P' }],
      zones: [
        { id: 'a', name: 'A', neighbors: ['ghost-zone'] },
      ],
      dialogues: [
        {
          id: 'd1',
          speakers: ['missing-npc'],
          entryNodeId: 'start',
          nodes: { start: { id: 'start', speaker: 'X', text: 'Hi.' } },
        },
      ],
    });
    expect(r.ok).toBe(false);
    // ref error: ghost-zone
    expect(r.errors.some((e) => e.message.includes('ghost-zone'))).toBe(true);
    // ref error: missing-npc
    expect(r.errors.some((e) => e.message.includes('missing-npc'))).toBe(true);
  });

  // PC-4: the silent-clobber case goes loud. Two structurally-valid entities
  // (or zones) sharing an id previously produced ok:true from loadContent, and
  // the second silently overwrote the first at WorldStore.addEntity/addZone.
  it('pc4-005: duplicate entity ids fail loadContent with a structured error (was: silent clobber)', () => {
    const r = loadContent({
      entities: [
        { id: 'pilgrim', type: 'npc', name: 'Suspicious Pilgrim' },
        { id: 'pilgrim', type: 'npc', name: 'Pasted Pilgrim' },
      ],
    });
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.message.includes('duplicate entity id "pilgrim"'))).toBe(true);
    expect(r.summary).toContain('duplicate entity id');
  });

  it('pc4-006: duplicate zone ids fail loadContent with a structured error', () => {
    const r = loadContent({
      zones: [
        { id: 'chapel-nave', name: 'Chapel Nave' },
        { id: 'chapel-nave', name: 'Chapel Nave (copy)' },
      ],
    });
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.message.includes('duplicate zone id "chapel-nave"'))).toBe(true);
  });

  it('summary includes error details when invalid', () => {
    const r = loadContent({
      zones: [{ id: 'a', name: 'A', neighbors: ['nowhere'] }],
    });
    expect(r.ok).toBe(false);
    expect(r.summary).toContain('1 error');
    expect(r.summary).toContain('nowhere');
  });

  // CA-02: guard the boundary. A malformed pack must fail with a structured error
  // naming the offending field — never silently return ok:true and never throw a raw
  // TypeError on a null element.

  it('rejects null as a content pack with a structured error', () => {
    const r = loadContent(null as any);
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.path === 'pack')).toBe(true);
  });

  it('rejects a non-object content pack (string)', () => {
    const r = loadContent('not-a-pack' as any);
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.path === 'pack')).toBe(true);
  });

  it('rejects a content pack that is an array', () => {
    const r = loadContent([] as any);
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.path === 'pack')).toBe(true);
  });

  it('rejects entities that is not an array (naming the field)', () => {
    const r = loadContent({ entities: 'nope' } as any);
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.path === 'pack.entities')).toBe(true);
  });

  it('rejects zones that is not an array (naming the field)', () => {
    const r = loadContent({ zones: 42 } as any);
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.path === 'pack.zones')).toBe(true);
  });

  it('does not throw on a null element in entities — reports it structurally', () => {
    let r!: ReturnType<typeof loadContent>;
    expect(() => {
      r = loadContent({ entities: [null] } as any);
    }).not.toThrow();
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.path.includes('entities'))).toBe(true);
  });

  it('does not throw on a null element in zones — reports it structurally', () => {
    let r!: ReturnType<typeof loadContent>;
    expect(() => {
      r = loadContent({ zones: [null] } as any);
    }).not.toThrow();
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.path.includes('zones'))).toBe(true);
  });

  // F-b6ded9eb: abilities/statuses/verbs were unwalked, so a null element
  // survived loadContent as ok:true then TypeError'd in validateGameContent.
  it('does not throw on a null element in abilities — reports it structurally', () => {
    let r!: ReturnType<typeof loadContent>;
    expect(() => {
      r = loadContent({ abilities: [null] } as any);
    }).not.toThrow();
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.path.includes('abilities'))).toBe(true);
  });

  it('does not throw on a null element in statuses — reports it structurally', () => {
    let r!: ReturnType<typeof loadContent>;
    expect(() => {
      r = loadContent({ statuses: [null] } as any);
    }).not.toThrow();
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.path.includes('statuses'))).toBe(true);
  });

  it('does not throw on a null element in verbs — reports it structurally', () => {
    let r!: ReturnType<typeof loadContent>;
    expect(() => {
      r = loadContent({ verbs: [null] } as any);
    }).not.toThrow();
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.path.includes('verbs'))).toBe(true);
  });

  // F-6fbd6e71: districts were an unvalidated collection; a null element or a
  // record missing id/name/zoneIds/tags must fail structurally, not green.
  it('does not throw on a null element in districts — reports it structurally', () => {
    let r!: ReturnType<typeof loadContent>;
    expect(() => {
      r = loadContent({ districts: [null] } as any);
    }).not.toThrow();
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.path.includes('districts'))).toBe(true);
  });

  it('rejects a district missing zoneIds', () => {
    const r = loadContent({
      districts: [{ id: 'd', name: 'D', tags: [] } as any],
    });
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.path.includes('zoneIds'))).toBe(true);
  });

  it('F-9c5db864: duplicate ability ids fail loadContent with a unique-id error', () => {
    const ability = { id: 'slash', name: 'Slash', verb: 'attack', tags: [], effects: [], target: { type: 'single' as const } };
    const r = loadContent({ abilities: [ability, { ...ability }] });
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.message.includes('duplicate ability id "slash"') && e.message.includes('unique'))).toBe(true);
  });

  it('F-9c5db864: duplicate status ids fail loadContent with a unique-id error', () => {
    const status = { id: 'burn', name: 'Burn', tags: ['fire'], stacking: 'replace' as const };
    const r = loadContent({ statuses: [status, { ...status }] });
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.message.includes('duplicate status id "burn"') && e.message.includes('unique'))).toBe(true);
  });

  it('F-da9018b8: summary names present REFS_ITERATED_KEYS collections after the four cores', () => {
    const r = loadContent({
      entities: [{ id: 'p', type: 'player', name: 'P' }],
      zones: [{ id: 'z', name: 'Z' }],
      hazardDefinitions: [{ id: 'fire', effects: [], trigger: 'enter' }],
      districts: [{ id: 'd', name: 'D', zoneIds: ['z'], tags: [] }],
      items: [{ id: 'rope' }],
    } as any);
    expect(r.ok).toBe(true);
    expect(r.summary).toContain('1 entities');
    expect(r.summary).toContain('1 zones');
    expect(r.summary).toContain('0 dialogues');
    expect(r.summary).toContain('0 quests');
    expect(r.summary).toContain('1 hazardDefinitions');
    expect(r.summary).toContain('1 districts');
    expect(r.summary).toContain('1 items');
    expect(r.summary.indexOf('entities')).toBeLessThan(r.summary.indexOf('hazardDefinitions'));
  });

  it('F-da9018b8: absent extra collections are omitted from the summary', () => {
    const r = loadContent({ entities: [{ id: 'p', type: 'player', name: 'P' }] });
    expect(r.summary).toContain('1 entities');
    expect(r.summary).not.toContain('hazardDefinitions');
    expect(r.summary).not.toContain('abilities');
  });

  it('F-8ff6c29c: JSON 1e1000 cooldown fails loadContent, not ok:true', () => {
    const parsed = JSON.parse(
      '{"abilities":[{"id":"slash","name":"Slash","verb":"attack","tags":[],"effects":[],"cooldown":1e1000}]}',
    );
    const r = loadContent(parsed);
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.path.includes('cooldown') && e.message.includes('finite'))).toBe(true);
  });

  it('F-b6a8aa78: a hazard with non-array effects fails loadContent', () => {
    const r = loadContent({
      hazardDefinitions: [{ trigger: 'whenever', effects: 'nope' }] as any,
    });
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.path.includes('hazardDefinitions') && e.path.includes('effects'))).toBe(true);
  });

  it('F-b6a8aa78: items:[{id:1}] fails loadContent', () => {
    const r = loadContent({ items: [{ id: 1 }] as any });
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.path.includes('items') && e.path.includes('id'))).toBe(true);
  });

  it('F-b6a8aa78: a null item element is a structured error, not ok:true', () => {
    let r!: ReturnType<typeof loadContent>;
    expect(() => {
      r = loadContent({ items: [null] as any });
    }).not.toThrow();
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.path.includes('items'))).toBe(true);
  });

  it('F-b6a8aa78: duplicate hazard ids fail loadContent', () => {
    const h = { id: 'fire', trigger: 'on-enter', effects: [] };
    const r = loadContent({ hazardDefinitions: [h, { ...h }] });
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.message.includes('duplicate hazard id "fire"'))).toBe(true);
  });

  it('F-53fd73dc: pack.ruleset is validated and binds ability costs to declared resources', () => {
    const r = loadContent({
      ruleset: {
        id: 'test',
        name: 'Test',
        version: '1.0.0',
        stats: [{ id: 'might', name: 'Might', default: 1 }],
        resources: [{ id: 'mana', name: 'Mana', default: 5 }],
        verbs: [{ id: 'cast', name: 'Cast' }],
        formulas: [],
        defaultModules: [],
        progressionModels: [],
      },
      abilities: [{
        id: 'bolt',
        name: 'Bolt',
        verb: 'cast',
        tags: [],
        target: { type: 'single' },
        costs: [{ resourceId: 'ghost-mana', amount: 1 }],
        effects: [{ type: 'damage', params: { amount: 1 } }],
      }],
    } as ContentPack);
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.message.includes('ghost-mana') || e.path.includes('resource'))).toBe(true);
  });

  it('F-53fd73dc: overlay packs without a ruleset still load (key is optional)', () => {
    const r = loadContent({
      entities: [{ id: 'p', type: 'player', name: 'P' }],
    });
    expect(r.ok).toBe(true);
  });

  it('F-0987c369: overlay packs without ruleProfiles still load (key is optional)', () => {
    const r = loadContent({
      entities: [{ id: 'p', type: 'player', name: 'P', ruleProfileId: 'healer' }],
    });
    expect(r.ok).toBe(true);
  });

  it('F-0987c369: pack.ruleProfiles entries are shape-checked', () => {
    const r = loadContent({
      ruleProfiles: {
        healer: { statMapping: { attack: 'will' } },
      },
    } as unknown as ContentPack);
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.path.includes('precision') || e.path.includes('statMapping'))).toBe(true);
  });

  it('F-4432e397: validates progressionTrees, buildCatalog, factions, and full entityAi subfields', () => {
    // Malformed shapes caught at boundary
    expect(loadContent({ progressionTrees: 'nope' } as any).ok).toBe(false);
    expect(loadContent({ buildCatalog: 'nope' } as any).ok).toBe(false);
    expect(loadContent({ factions: 'nope' } as any).ok).toBe(false);

    // Invalid buildCatalog (unsatisfiable)
    const badCatalog = loadContent({
      buildCatalog: { requiredFlaws: 2, maxTraits: 1, traits: [] },
    });
    expect(badCatalog.ok).toBe(false);
    expect(badCatalog.errors.some((e) => e.path.includes('buildCatalog'))).toBe(true);

    // Invalid progressionTrees (cycle + duplicate tree id)
    const badTree = loadContent({
      progressionTrees: [
        {
          id: 't1',
          name: 'T1',
          currency: 'xp',
          nodes: [
            { id: 'a', name: 'A', cost: 1, requires: ['b'], effects: [] },
            { id: 'b', name: 'B', cost: 1, requires: ['a'], effects: [] },
          ],
        },
        { id: 't1', name: 'Dup', currency: 'xp', nodes: [] },
      ],
    });
    expect(badTree.ok).toBe(false);
    expect(badTree.errors.some((e) => e.message.includes('circular'))).toBe(true);
    expect(badTree.errors.some((e) => e.message.includes('duplicate progression tree id'))).toBe(true);

    // Non-finite faction reputation
    const badFaction = loadContent({
      factions: {
        guild: { id: 'guild', name: 'Guild', reputation: Number.NaN, disposition: 'neutral' },
      },
    });
    expect(badFaction.ok).toBe(false);
    expect(badFaction.errors.some((e) => e.path.includes('factions.guild.reputation'))).toBe(true);

    // Malformed entityAi subfields
    const badAi = loadContent({
      entityAi: {
        guard: {
          profileId: 'aggressive',
          goals: 'not-an-array' as any,
          fears: [42 as any],
          alertLevel: Number.POSITIVE_INFINITY,
          knowledge: [] as any,
        },
      },
    });
    expect(badAi.ok).toBe(false);
    expect(badAi.errors.some((e) => e.path.includes('entityAi.guard.goals'))).toBe(true);
    expect(badAi.errors.some((e) => e.path.includes('entityAi.guard.fears'))).toBe(true);
    expect(badAi.errors.some((e) => e.path.includes('entityAi.guard.alertLevel'))).toBe(true);
    expect(badAi.errors.some((e) => e.path.includes('entityAi.guard.knowledge'))).toBe(true);
  });

  it('F-8213f39e: surfaces dialogue and ability-pack advisories on LoadResult', () => {
    const r = loadContent({
      entities: [{ id: 'npc', type: 'npc', name: 'NPC' }],
      dialogues: [
        {
          id: 'd1',
          speakers: ['npc'],
          entryNodeId: 'start',
          nodes: {
            start: { id: 'start', text: 'Hello.' },
            orphan: { id: 'orphan', text: 'Unreachable.' },
          },
        },
      ],
      ruleset: {
        id: 'r',
        name: 'R',
        version: '1.0.0',
        stats: [{ id: 'might', name: 'Might', default: 5 }],
        resources: [],
        verbs: [{ id: 'attack', name: 'Attack' }],
        formulas: [],
        defaultModules: [],
        progressionModels: [],
      },
      abilities: [
        {
          id: 'free-hit',
          name: 'Free Hit',
          verb: 'attack',
          tags: [],
          target: { type: 'single' },
          effects: [{ type: 'damage', params: { amount: 5 } }],
          cooldown: 0,
        },
      ],
    });
    expect(r.ok).toBe(true);
    expect(r.advisories.some((a) => a.message.includes('unreachable'))).toBe(true);
    expect(r.advisories.some((a) => a.message.includes('zero cost and zero cooldown'))).toBe(true);
  });

  it('F-ca5ec220: rejects faction records whose rec.id does not match the map key', () => {
    const r = loadContent({
      factions: {
        guild: { id: 'other', name: 'Guild', reputation: 0, disposition: 'neutral' },
      },
    });
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.path === 'factions.guild.id' && e.message.includes('does not match map key'))).toBe(true);
  });

  it('F-a8d37af0: does not duplicate ability/status structural or duplicate-ID errors when pack.ruleset is valid', () => {
    const r = loadContent({
      ruleset: {
        id: 'test-rs',
        name: 'Test',
        version: '1.0.0',
        stats: [{ id: 'might', name: 'Might', default: 5 }],
        resources: [{ id: 'mana', name: 'Mana', default: 10 }],
        verbs: [{ id: 'cast', name: 'Cast' }],
        formulas: [],
        defaultModules: [],
        progressionModels: [],
      },
      abilities: [
        {
          id: 'bolt',
          name: 'Bolt',
          verb: 'cast',
          tags: [],
          target: { type: 'single' },
          effects: [{ type: 'damage', params: { amount: 5 } }],
        },
        {
          id: 'bolt',
          name: 'Bolt 2',
          verb: 'cast',
          tags: [],
          target: { type: 'single' },
          effects: 'not-an-array' as unknown as [],
        },
      ],
      statuses: [
        { id: 'burn', name: 'Burn', tags: [], stacking: 'stack' },
        { id: 'burn', name: 'Burn 2', tags: [], stacking: 'bogus' as unknown as 'stack' },
      ],
    });
    expect(r.ok).toBe(false);
    expect(r.errors.filter((e) => e.message.includes('duplicate ability id "bolt"'))).toHaveLength(1);
    expect(r.errors.filter((e) => e.message.includes('duplicate status id "burn"'))).toHaveLength(1);
    expect(r.errors.filter((e) => e.path.endsWith('.effects'))).toHaveLength(1);
    expect(r.errors.filter((e) => e.path.endsWith('.stacking'))).toHaveLength(1);
  });

  it('F-fd807240: sanitizes untrusted entityAi/ruleProfiles map keys and element IDs in loadContent diagnostics', () => {
    const r = loadContent({
      entities: [{ id: 'bad\x1b[31m\nhero', type: 'player' } as unknown as { id: string; type: string; name: string }],
      entityAi: { 'ai\x1b[32m\nkey': 'not-object' as unknown as { profileId: string } },
      ruleProfiles: { 'rp\x1b[33m\nkey': { statMapping: 'nope' } as unknown as { statMapping: { attack: string; precision: string; resolve: string } } },
    });
    expect(r.ok).toBe(false);
    for (const err of r.errors) {
      expect(err.path).not.toContain('\x1b');
      expect(err.path).not.toContain('\n');
      expect(err.message).not.toContain('\x1b');
      expect(err.message).not.toContain('\n');
    }
    expect(r.errors.some((e) => e.path.includes('bad\\x1b[31m\\nhero'))).toBe(true);
    expect(r.errors.some((e) => e.path.includes('entityAi.ai\\x1b[32m\\nkey'))).toBe(true);
    expect(r.errors.some((e) => e.path.includes('ruleProfiles.rp\\x1b[33m\\nkey'))).toBe(true);
  });

  it('F-2307294c: forwards validateRefs() advisories (one-way zone neighbors and entryGate) from loadContent()', () => {
    const r = loadContent({
      zones: [
        { id: 'ledge', name: 'Ledge', neighbors: ['pit'] },
        {
          id: 'pit',
          name: 'Pit',
          neighbors: [],
          entryGate: {
            mode: 'hard',
            conditions: [{ type: 'has-item', params: { id: 'missing-rope' } }],
          },
        },
      ],
      items: [{ id: 'real-rope', name: 'Real Rope' }],
    });
    expect(r.ok).toBe(true);
    expect(r.errors).toHaveLength(0);
    expect(r.advisories.some((a) => a.message.includes('one-way passage') && a.path.includes('zone(ledge).neighbors'))).toBe(true);
    expect(r.advisories.some((a) => a.message.includes('missing-rope') && a.path.includes('zone(pit).entryGate'))).toBe(true);
  });

  it('F-a9f0be65: loadContent rejects duplicate verb IDs in pack.verbs', () => {
    const r = loadContent({
      verbs: [{ id: 'slash' }, { id: 'slash' }],
    });
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.path === 'verbs[1](slash).id' && e.message.includes('duplicate verb id "slash"'))).toBe(true);
  });

  it('F-8ee9498e: notes skipped validateRefs in summary on structural failure and includes fix hint on faction key mismatch', () => {
    const r = loadContent({
      factions: {
        guild: { id: 'other', name: 'Guild', reputation: 0, disposition: 'neutral' },
      },
    });
    expect(r.ok).toBe(false);
    const mismatch = r.errors.find((e) => e.path === 'factions.guild.id');
    expect(mismatch?.message).toContain('does not match map key');
    expect(mismatch?.message).toContain('applyContentPack will drop it');
    expect(r.summary).toContain('cross-reference validation (validateRefs) was skipped');
  });

  it('F-d738389c: singularizes "(1 error)" vs plural "(N errors)" in loadContent summary', () => {
    const shapeSingle = loadContent('not-an-object' as unknown as ContentPack);
    expect(shapeSingle.ok).toBe(false);
    expect(shapeSingle.summary).toContain('Content invalid (1 error):');

    const structuralSingle = loadContent({
      verbs: [{ id: 'slash' }, { id: 'slash' }],
    });
    expect(structuralSingle.ok).toBe(false);
    expect(structuralSingle.errors).toHaveLength(1);
    expect(structuralSingle.summary).toContain('Content invalid (1 error):');

    const structuralPlural = loadContent({
      verbs: [{ id: 'slash' }, { id: 'slash' }, { id: 'slash' }],
    });
    expect(structuralPlural.ok).toBe(false);
    expect(structuralPlural.errors).toHaveLength(2);
    expect(structuralPlural.summary).toContain('Content invalid (2 errors):');
  });
});
