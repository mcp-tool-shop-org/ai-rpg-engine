import { describe, test, expect } from 'vitest';
import { formatRumorForPlayer, formatRumorBoard } from './format.js';
import type { Rumor } from './types.js';

function rumor(overrides: Partial<Rumor> = {}): Rumor {
  return {
    id: 'rum_1',
    claim: 'player killed merchant_1',
    subject: 'player',
    key: 'killed_merchant',
    value: true,
    originalValue: true,
    sourceId: 'guard_1',
    originTick: 42,
    confidence: 0.9,
    emotionalCharge: -0.7,
    spreadPath: ['guard_1'],
    mutationCount: 0,
    factionUptake: [],
    status: 'spreading',
    lastSpreadTick: 42,
    ...overrides,
  };
}

describe('formatRumorForPlayer (F-9d1fac77)', () => {
  test('unmutated claim is spoken with humanized ids, raw claim stays the sim record', () => {
    const r = rumor();
    const view = formatRumorForPlayer(r);
    expect(view.spoken).toBe('Player killed merchant');
    expect(view.status).toBe('spreading');
    expect(view.confidencePct).toBe(90);
    expect(view.charge).toBe(-0.7);
    expect(view.hops).toBe(0);
    expect(view.mutated).toBe(false);
    expect(r.claim).toBe('player killed merchant_1');
  });

  test('exaggerated numeric value interpolates into the README slaughter line', () => {
    const r = rumor({
      value: 5,
      originalValue: 1,
      mutationCount: 1,
    });
    const view = formatRumorForPlayer(r, {
      resolveName: (id) => (id === 'player' ? 'The player' : id === 'merchant_1' ? 'merchant' : id),
    });
    expect(view.spoken).toBe('The player slaughtered five merchants');
    expect(view.mutated).toBe(true);
    expect(r.claim).toBe('player killed merchant_1');
  });

  test('minimize rewrites killed to fought with the mutated quantity', () => {
    const r = rumor({ value: 3, originalValue: 5, mutationCount: 1 });
    const view = formatRumorForPlayer(r);
    expect(view.spoken).toBe('Player fought three merchants');
  });

  test('inverted boolean flips killed to spared', () => {
    const r = rumor({ value: false, originalValue: true, mutationCount: 1 });
    const view = formatRumorForPlayer(r);
    expect(view.spoken).toBe('Player spared merchant');
    expect(view.mutated).toBe(true);
  });

  test('numeric token in the claim is replaced with the mutated value', () => {
    const r = rumor({
      claim: 'he dealt 10 damage',
      value: 15,
      originalValue: 10,
      mutationCount: 1,
    });
    const view = formatRumorForPlayer(r);
    expect(view.spoken).toBe('He dealt 15 damage');
  });

  test('reports hops, factions, and clone-safe arrays', () => {
    const r = rumor({
      spreadPath: ['guard_1', 'guard_2', 'player'],
      factionUptake: ['town_guard'],
      confidence: 0.42,
    });
    const view = formatRumorForPlayer(r);
    expect(view.hops).toBe(2);
    expect(view.factions).toEqual(['town_guard']);
    expect(view.confidencePct).toBe(42);
    view.factions.push('spies');
    expect(r.factionUptake).toEqual(['town_guard']);
  });
});

describe('formatRumorBoard (F-823e0edf)', () => {
  test('collapses (subject, key) to the highest-confidence row with witness count', () => {
    const low = rumor({
      id: 'rum_low',
      confidence: 0.4,
      sourceId: 'guard_1',
      spreadPath: ['guard_1'],
    });
    const high = rumor({
      id: 'rum_high',
      confidence: 0.9,
      sourceId: 'priest_1',
      spreadPath: ['priest_1', 'innkeep'],
    });
    const other = rumor({
      id: 'rum_other',
      subject: 'merchant',
      key: 'missing',
      claim: 'merchant_1 fled town',
      sourceId: 'beggar',
      spreadPath: ['beggar'],
      confidence: 0.5,
    });
    const board = formatRumorBoard([low, high, other]);
    expect(board).toHaveLength(2);
    const killed = board.find((line) => line.key === 'killed_merchant');
    expect(killed?.spoken).toBe('Player killed merchant');
    expect(killed?.witnessCount).toBe(3);
    expect(killed?.denied).toBe(false);
    expect(killed?.denialLine).toBeUndefined();
    expect(killed?.confidencePct).toBe(90);
  });

  test('sets denied + denialLine when the winning value is inverted', () => {
    const denied = rumor({
      value: false,
      originalValue: true,
      mutationCount: 1,
      spreadPath: ['guard_1', 'priest_1'],
    });
    const board = formatRumorBoard([denied], {
      resolveName: (id) => (id === 'player' ? 'The player' : id === 'merchant_1' ? 'merchant' : id),
    });
    expect(board).toHaveLength(1);
    expect(board[0].denied).toBe(true);
    expect(board[0].spoken).toBe('The player spared merchant');
    expect(board[0].denialLine).toBe('The player spared merchant');
    expect(board[0].witnessCount).toBe(2);
  });

  test('omits dead rumors unless includeDead, then flags them as denied', () => {
    const live = rumor({ id: 'live', status: 'spreading' });
    const dead = rumor({
      id: 'dead',
      status: 'dead',
      key: 'cursed',
      claim: 'player is cursed',
      sourceId: 'priest_1',
      spreadPath: ['priest_1'],
    });
    expect(formatRumorBoard([live, dead])).toHaveLength(1);
    const withDead = formatRumorBoard([live, dead], { includeDead: true });
    expect(withDead).toHaveLength(2);
    const cursed = withDead.find((line) => line.key === 'cursed');
    expect(cursed?.denied).toBe(true);
    expect(cursed?.denialLine).toBe('No longer credited: Player is cursed');
    expect(cursed?.status).toBe('dead');
  });

  test('attaches believed/doubted stance for an entity (F-959f6ee9)', () => {
    const high = rumor({ id: 'rum_high', confidence: 0.9 });
    const other = rumor({
      id: 'rum_other',
      subject: 'merchant',
      key: 'missing',
      claim: 'merchant_1 fled town',
      confidence: 0.5,
    });
    const board = formatRumorBoard([high, other], {
      entityId: 'player',
      stances: { rum_high: 'believe', rum_other: 'doubt' },
    });
    const killed = board.find((line) => line.key === 'killed_merchant');
    const missing = board.find((line) => line.key === 'missing');
    expect(killed?.stance).toBe('believe');
    expect(killed?.believed).toBe(true);
    expect(killed?.doubted).toBe(false);
    expect(missing?.stance).toBe('doubt');
    expect(missing?.believed).toBe(false);
    expect(missing?.doubted).toBe(true);
  });

  test('F-b811285b: formatRumorBoard orders tied rows by UTF-16 code units deterministically', () => {
    const a = rumor({ id: 'rum_1', subject: 'alpha', key: 'k', confidence: 0.8 });
    const b = rumor({ id: 'rum_2', subject: 'Beta', key: 'k', confidence: 0.8 });
    const board = formatRumorBoard([a, b]);
    // UTF-16: 'B' (66) < 'a' (97)
    expect(board.map((line) => line.subject)).toEqual(['Beta', 'alpha']);
  });

  test("F-2f79d707: formatRumorForPlayer inserts '$' sequences literally when rewriting IDs", () => {
    const r = rumor({
      claim: 'merchant_1 saw guard_1 leave',
      subject: 'merchant_1',
      sourceId: 'guard_1',
    });
    const view = formatRumorForPlayer(r, {
      resolveName: (id) => (id === 'merchant_1' ? 'Mr. $& $1' : id === 'guard_1' ? "$` $'" : id),
    });
    expect(view.spoken).toBe("Mr. $& $1 saw $` $' leave");
  });

  test('F-3dca88af: resolveBoardStance ignores Object.prototype keys in stances map', () => {
    const r = rumor({ id: 'toString', key: 'k1' });
    const r2 = rumor({ id: 'constructor', key: 'k2' });
    const board = formatRumorBoard([r, r2], {
      entityId: 'player',
      stances: {},
    });
    for (const line of board) {
      expect(line.stance).toBe('unknown');
      expect(line.believed).toBe(false);
      expect(line.doubted).toBe(false);
    }
  });

  test('F-222b6b0c: dead non-inverted rumors carry explicit retraction wording; dead inverted rumors keep inverted text', () => {
    const deadPlain = rumor({
      id: 'dead_plain',
      status: 'dead',
      claim: 'marcus killed the guard',
      subject: 'marcus',
      key: 'killed_guard',
      value: true,
      originalValue: true,
    });
    const deadInverted = rumor({
      id: 'dead_inv',
      status: 'dead',
      claim: 'marcus killed the guard',
      subject: 'marcus',
      key: 'killed_guard_inv',
      value: false,
      originalValue: true,
      mutationCount: 1,
    });
    const board = formatRumorBoard([deadPlain, deadInverted], { includeDead: true });
    const plainLine = board.find((l) => l.key === 'killed_guard');
    const invLine = board.find((l) => l.key === 'killed_guard_inv');
    expect(plainLine?.denied).toBe(true);
    expect(plainLine?.denialLine).toBe('No longer credited: Marcus killed the guard');
    expect(invLine?.denied).toBe(true);
    expect(invLine?.denialLine).toBe('Marcus spared the guard');
  });

  test('F-ab564343: preserves index numbers, singularizes count=1, avoids corrupting punctuation/prepositions, and humanizes hyphen/namespace ids', () => {
    // (1) Do not overwrite day/room index and singularize trailing plural noun when value === 1
    const dayAndGuards = formatRumorForPlayer(
      rumor({
        claim: 'on day 3 marcus killed 5 guards',
        subject: 'marcus',
        value: 1,
        originalValue: 5,
        mutationCount: 1,
      }),
    );
    expect(dayAndGuards.spoken).toBe('On day 3 marcus killed 1 guard');

    const dayOnly = formatRumorForPlayer(
      rumor({
        claim: 'on day 3 player killed merchant_1',
        value: 5,
        originalValue: 1,
        mutationCount: 1,
      }),
    );
    expect(dayOnly.spoken).toBe('On day 3 player slaughtered five merchants');

    // (2) Punctuated endings and prepositional phrases pluralize the object noun, not punctuation/preposition tail
    const punctuated = formatRumorForPlayer(
      rumor({
        claim: 'player killed guard.',
        value: 3,
        originalValue: 1,
        mutationCount: 1,
      }),
    );
    expect(punctuated.spoken).toBe('Player slaughtered three guards.');

    const prep = formatRumorForPlayer(
      rumor({
        claim: 'player killed guard in town',
        value: 3,
        originalValue: 1,
        mutationCount: 1,
      }),
    );
    expect(prep.spoken).toBe('Player slaughtered three guards in town');

    // (3) Hyphenated and namespaced IDs are humanized
    const ids = formatRumorForPlayer(
      rumor({
        claim: 'npc:iron-guard-1 warned npc:merchant_1',
        subject: 'npc:iron-guard-1',
        sourceId: 'npc:merchant_1',
      }),
    );
    expect(ids.spoken).toBe('Iron guard warned merchant');
  });

  test('F-922be00c: humanizeId strips all colon-delimited namespace prefixes', () => {
    const view = formatRumorForPlayer(
      rumor({
        claim: 'faction:npc:iron_guard_1 warned guild:role:silver_merchant_2',
        subject: 'faction:npc:iron_guard_1',
        sourceId: 'guild:role:silver_merchant_2',
      }),
    );
    expect(view.spoken).toBe('Iron guard warned silver merchant');
  });

  test('F-a3d2391c: denialLine always carries explicit denial framing when claim verb is not negated', () => {
    const liveBool = rumor({
      id: 'r_bool_live',
      subject: 'mara',
      key: 'broke_treaty',
      claim: 'mara broke the treaty',
      value: false,
      originalValue: true,
      mutationCount: 1,
      status: 'spreading',
    });
    const deadBool = rumor({
      id: 'r_bool_dead',
      subject: 'mara',
      key: 'broke_treaty_dead',
      claim: 'mara broke the treaty',
      value: false,
      originalValue: true,
      mutationCount: 1,
      status: 'dead',
    });
    const liveNum = rumor({
      id: 'r_num_live',
      subject: 'mara',
      key: 'trusted',
      claim: 'mara is trusted',
      value: -1,
      originalValue: 1,
      mutationCount: 1,
      status: 'spreading',
    });
    const helpedInverted = rumor({
      id: 'r_helped_inv',
      subject: 'mara',
      key: 'helped_guild',
      claim: 'mara helped the guild',
      value: false,
      originalValue: true,
      mutationCount: 1,
      status: 'spreading',
    });

    const board = formatRumorBoard([liveBool, deadBool, liveNum, helpedInverted], { includeDead: true });
    const byKey = new Map(board.map((l) => [l.key, l]));

    expect(byKey.get('broke_treaty')?.denied).toBe(true);
    expect(byKey.get('broke_treaty')?.denialLine).toBe('Disputed: Mara broke the treaty');

    expect(byKey.get('broke_treaty_dead')?.denied).toBe(true);
    expect(byKey.get('broke_treaty_dead')?.denialLine).toBe('No longer credited: Mara broke the treaty');

    expect(byKey.get('trusted')?.denied).toBe(true);
    expect(byKey.get('trusted')?.denialLine).toBe('Disputed: Mara is trusted (-1)');

    expect(byKey.get('helped_guild')?.denied).toBe(true);
    expect(byKey.get('helped_guild')?.denialLine).toBe('Mara harmed the guild');
  });

  test('F-b10e2f0c: adjusts multi-word noun phrases, pluralizes 1->N, and handles irregular -ves/-f/-fe nouns', () => {
    expect(
      formatRumorForPlayer(
        rumor({
          claim: 'mara killed 3 town guards',
          subject: 'mara',
          value: 1,
          originalValue: 3,
          mutationCount: 1,
        }),
      ).spoken,
    ).toBe('Mara killed 1 town guard');

    expect(
      formatRumorForPlayer(
        rumor({
          claim: 'mara killed 3 town guards in town',
          subject: 'mara',
          value: 1,
          originalValue: 3,
          mutationCount: 1,
        }),
      ).spoken,
    ).toBe('Mara killed 1 town guard in town');

    expect(
      formatRumorForPlayer(
        rumor({
          claim: 'mara killed 1 guard',
          subject: 'mara',
          value: 3,
          originalValue: 1,
          mutationCount: 1,
        }),
      ).spoken,
    ).toBe('Mara killed 3 guards');

    expect(
      formatRumorForPlayer(
        rumor({
          claim: 'mara killed 1 town guard.',
          subject: 'mara',
          value: 3,
          originalValue: 1,
          mutationCount: 1,
        }),
      ).spoken,
    ).toBe('Mara killed 3 town guards.');

    expect(
      formatRumorForPlayer(
        rumor({
          claim: 'mara killed 3 wolves',
          subject: 'mara',
          value: 1,
          originalValue: 3,
          mutationCount: 1,
        }),
      ).spoken,
    ).toBe('Mara killed 1 wolf');

    expect(
      formatRumorForPlayer(
        rumor({
          claim: 'mara killed 1 wolf',
          subject: 'mara',
          value: 4,
          originalValue: 1,
          mutationCount: 1,
        }),
      ).spoken,
    ).toBe('Mara killed 4 wolves');

    expect(
      formatRumorForPlayer(
        rumor({
          claim: 'mara stole 3 knives',
          subject: 'mara',
          value: 1,
          originalValue: 3,
          mutationCount: 1,
        }),
      ).spoken,
    ).toBe('Mara stole 1 knife');

    expect(
      formatRumorForPlayer(
        rumor({
          claim: 'mara caught 3 thieves in the alley',
          subject: 'mara',
          value: 1,
          originalValue: 3,
          mutationCount: 1,
        }),
      ).spoken,
    ).toBe('Mara caught 1 thief in the alley');

    expect(
      formatRumorForPlayer(
        rumor({
          claim: 'he dealt 1 damage',
          subject: 'he',
          value: 5,
          originalValue: 1,
          mutationCount: 1,
        }),
      ).spoken,
    ).toBe('He dealt 5 damage');
  });
});
