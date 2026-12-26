import { describe, it, expect } from 'vitest';
import { validatePackRubric } from './rubric.js';
import type { PackEntry } from './types.js';

function makePack(id: string, overrides: {
  verbs?: { id: string; name: string }[];
  resources?: { id: string; name: string; min: number; max: number; default: number }[];
  genres?: PackEntry['meta']['genres'];
  tones?: PackEntry['meta']['tones'];
  tags?: string[];
  defaultModules?: string[];
  districts?: { id: string; controllingFaction?: string }[];
} = {}): PackEntry {
  return {
    meta: {
      id,
      name: id,
      tagline: 'test',
      genres: overrides.genres ?? ['fantasy'],
      difficulty: 'beginner',
      tones: overrides.tones ?? ['dark'],
      tags: overrides.tags ?? [],
      engineVersion: '2.0.0',
      version: '2.0.0',
      description: 'test',
      narratorTone: 'test',
    },
    manifest: {
      id,
      title: id,
      version: '0.1.0',
      engineVersion: '0.1.0',
      ruleset: `${id}-minimal`,
      modules: [],
      contentPacks: [id],
    },
    ruleset: {
      id: `${id}-minimal`,
      name: `${id} Minimal`,
      version: '0.1.0',
      stats: [],
      resources: overrides.resources ?? [
        { id: 'hp', name: 'HP', min: 0, max: 100, default: 50 },
      ],
      verbs: overrides.verbs ?? [
        { id: 'move', name: 'Move' },
        { id: 'attack', name: 'Attack' },
      ],
      formulas: [],
      defaultModules: overrides.defaultModules ?? ['dialogue-core'],
      progressionModels: [],
      contentConventions: { entityTypes: [], statusTags: [] },
    },
    districts: overrides.districts,
    createGame: () => ({} as any),
  };
}

describe('validatePackRubric', () => {
  it('passes a well-differentiated pack', () => {
    const pack = makePack('good', {
      verbs: [
        { id: 'move', name: 'Move' },
        { id: 'attack', name: 'Attack' },
        { id: 'interrogate', name: 'Interrogate' },
      ],
      resources: [
        { id: 'hp', name: 'HP', min: 0, max: 100, default: 50 },
        { id: 'composure', name: 'Composure', min: 0, max: 20, default: 12 },
      ],
      genres: ['mystery'],
      tones: ['noir'],
      districts: [{ id: 'old-quarter', controllingFaction: 'the-syndicate' }],
    });
    const result = validatePackRubric(pack, [pack]);
    expect(result.ok).toBe(true);
    expect(result.score).toBeGreaterThanOrEqual(5);
  });

  it('fails a pack with only base verbs and HP', () => {
    const pack = makePack('bare', {
      verbs: [{ id: 'move', name: 'Move' }],
      resources: [{ id: 'hp', name: 'HP', min: 0, max: 100, default: 50 }],
      defaultModules: [],
    });
    const result = validatePackRubric(pack, [pack]);
    // Should fail: no distinct verbs, no distinct resource, no faction, no failure mode
    expect(result.score).toBeLessThan(5);
    expect(result.ok).toBe(false);
  });

  it('detects duplicate genre combination', () => {
    const a = makePack('a', { genres: ['fantasy'] });
    const b = makePack('b', { genres: ['fantasy'] });
    const result = validatePackRubric(b, [a, b]);
    const genreCheck = result.checks.find((c) => c.dimension === 'distinct-narrative-fantasy');
    expect(genreCheck?.passed).toBe(false);
  });

  it('detects duplicate tone set', () => {
    const a = makePack('a', { tones: ['dark', 'gritty'] });
    const b = makePack('b', { tones: ['dark', 'gritty'] });
    const result = validatePackRubric(b, [a, b]);
    const toneCheck = result.checks.find((c) => c.dimension === 'distinct-presentation-rule');
    expect(toneCheck?.passed).toBe(false);
  });

  it('always passes audio palette (soft check)', () => {
    const pack = makePack('soft');
    const result = validatePackRubric(pack, [pack]);
    const audioCheck = result.checks.find((c) => c.dimension === 'distinct-audio-palette');
    expect(audioCheck?.passed).toBe(true);
  });

  it('recognizes distinct verbs across catalog', () => {
    const a = makePack('a', { verbs: [{ id: 'move', name: 'Move' }, { id: 'pray', name: 'Pray' }] });
    const b = makePack('b', { verbs: [{ id: 'move', name: 'Move' }, { id: 'hack', name: 'Hack' }] });
    const resultA = validatePackRubric(a, [a, b]);
    const verbCheck = resultA.checks.find((c) => c.dimension === 'distinct-verbs');
    expect(verbCheck?.passed).toBe(true);
    expect(verbCheck?.detail).toContain('pray');
  });

  it('returns 7 checks total', () => {
    const pack = makePack('full');
    const result = validatePackRubric(pack, [pack]);
    expect(result.checks).toHaveLength(7);
  });

  // --- D1 meta-tests: faction topology must inspect real faction data ---

  it('D1 meta: a pack with dialogue-core but zero factions FAILS faction topology', () => {
    // Mutation under test: the pack declares the dialogue module (the field the
    // old check wrongly inspected) but defines no districts and no factions.
    const pack = makePack('dialogue-only', { defaultModules: ['dialogue-core'] });
    const result = validatePackRubric(pack, [pack]);
    const check = result.checks.find((c) => c.dimension === 'distinct-faction-topology');
    expect(check?.passed).toBe(false);
    // The detail string must describe what was actually inspected — not dialogue.
    expect(check?.detail.toLowerCase()).not.toContain('dialogue');
  });

  it('D1: districts without any controllingFaction still fail faction topology', () => {
    const pack = makePack('unclaimed', {
      districts: [{ id: 'wilds' }, { id: 'ruins' }],
    });
    const result = validatePackRubric(pack, [pack]);
    const check = result.checks.find((c) => c.dimension === 'distinct-faction-topology');
    expect(check?.passed).toBe(false);
  });

  it('D1: passes faction topology when a district declares a controlling faction, and the detail names it', () => {
    const pack = makePack('factioned', {
      districts: [
        { id: 'docks', controllingFaction: 'smugglers' },
        { id: 'temple' },
      ],
    });
    const result = validatePackRubric(pack, [pack]);
    const check = result.checks.find((c) => c.dimension === 'distinct-faction-topology');
    expect(check?.passed).toBe(true);
    expect(check?.detail).toContain('smugglers');
  });

  // --- D6: cross-catalog uniqueness must actually consult the catalog ---

  it('D6: fails distinct-verbs when every non-base verb is shared with another pack', () => {
    const a = makePack('a', {
      verbs: [{ id: 'move', name: 'Move' }, { id: 'duel', name: 'Duel' }],
    });
    const b = makePack('b', {
      verbs: [{ id: 'move', name: 'Move' }, { id: 'duel', name: 'Duel' }],
    });
    const result = validatePackRubric(a, [a, b]);
    const check = result.checks.find((c) => c.dimension === 'distinct-verbs');
    expect(check?.passed).toBe(false);
  });

  it('D6: fails distinct-failure-mode when the failure resource is shared with another pack', () => {
    const shared = [
      { id: 'hp', name: 'HP', min: 0, max: 100, default: 50 },
      { id: 'corruption', name: 'Corruption', min: 0, max: 10, default: 0 },
    ];
    const a = makePack('a', { resources: shared });
    const b = makePack('b', { resources: shared });
    const result = validatePackRubric(a, [a, b]);
    const check = result.checks.find((c) => c.dimension === 'distinct-failure-mode');
    expect(check?.passed).toBe(false);
  });

  it('D6: passes distinct-failure-mode when the pack has a failure resource no other pack shares', () => {
    const a = makePack('a', {
      resources: [
        { id: 'hp', name: 'HP', min: 0, max: 100, default: 50 },
        { id: 'corruption', name: 'Corruption', min: 0, max: 10, default: 0 },
      ],
    });
    const b = makePack('b', {
      resources: [
        { id: 'hp', name: 'HP', min: 0, max: 100, default: 50 },
        { id: 'suspicion', name: 'Suspicion', min: 0, max: 10, default: 0 },
      ],
    });
    const result = validatePackRubric(a, [a, b]);
    const check = result.checks.find((c) => c.dimension === 'distinct-failure-mode');
    expect(check?.passed).toBe(true);
  });

  it('F-94cfb964: one-arg call does not throw; defaults allPacks to [pack]', () => {
    const pack = makePack('solo', {
      verbs: [
        { id: 'move', name: 'Move' },
        { id: 'interrogate', name: 'Interrogate' },
      ],
      resources: [
        { id: 'hp', name: 'HP', min: 0, max: 100, default: 50 },
        { id: 'composure', name: 'Composure', min: 0, max: 20, default: 12 },
      ],
      genres: ['mystery'],
      tones: ['noir'],
      districts: [{ id: 'old-quarter', controllingFaction: 'the-syndicate' }],
    });
    expect(() => validatePackRubric(pack)).not.toThrow();
    const oneArg = validatePackRubric(pack);
    const twoArg = validatePackRubric(pack, [pack]);
    expect(oneArg).toEqual(twoArg);
  });

  it('F-ee2bf238: verbs:undefined is ok:false with a structured detail, not a TypeError', () => {
    const pack = makePack('no-verbs');
    (pack.ruleset as { verbs?: unknown }).verbs = undefined;
    let result!: ReturnType<typeof validatePackRubric>;
    expect(() => { result = validatePackRubric(pack); }).not.toThrow();
    expect(result.ok).toBe(false);
    const check = result.checks.find((c) => c.dimension === 'distinct-verbs');
    expect(check?.passed).toBe(false);
    expect(check?.detail).toContain('pack.ruleset.verbs');
    expect(check?.detail).toContain('array of { id }');
  });

  it('F-ee2bf238: verbs:[null] is ok:false, not a TypeError', () => {
    const pack = makePack('null-verbs');
    (pack.ruleset as { verbs?: unknown }).verbs = [null];
    let result!: ReturnType<typeof validatePackRubric>;
    expect(() => { result = validatePackRubric(pack, [pack]); }).not.toThrow();
    expect(result.ok).toBe(false);
    const check = result.checks.find((c) => c.dimension === 'distinct-verbs');
    expect(check?.passed).toBe(false);
  });

  it('F-ee2bf238: a catalog neighbour with verbs:[null] does not take the call down', () => {
    const good = makePack('good', {
      verbs: [
        { id: 'move', name: 'Move' },
        { id: 'interrogate', name: 'Interrogate' },
      ],
      resources: [
        { id: 'hp', name: 'HP', min: 0, max: 100, default: 50 },
        { id: 'composure', name: 'Composure', min: 0, max: 20, default: 12 },
      ],
      genres: ['mystery'],
      tones: ['noir'],
      districts: [{ id: 'old-quarter', controllingFaction: 'the-syndicate' }],
    });
    const neighbour = makePack('neighbour');
    (neighbour.ruleset as { verbs?: unknown }).verbs = [null];
    let result!: ReturnType<typeof validatePackRubric>;
    expect(() => { result = validatePackRubric(good, [good, neighbour]); }).not.toThrow();
    expect(result.checks.find((c) => c.dimension === 'distinct-verbs')?.passed).toBe(true);
  });

  it('F-b2f07f86: checkDistinctFactionTopology guards non-array districts, null elements, and null/empty controllingFaction', () => {
    const nonArray = makePack('non-array-districts');
    (nonArray as { districts?: unknown }).districts = 'not-an-array';
    expect(() => validatePackRubric(nonArray)).not.toThrow();
    expect(
      validatePackRubric(nonArray).checks.find((c) => c.dimension === 'distinct-faction-topology')?.passed,
    ).toBe(false);

    const malformed = makePack('malformed-districts');
    (malformed as { districts?: unknown }).districts = [
      null,
      { id: 'a', controllingFaction: null },
      { id: 'b', controllingFaction: '' },
    ];
    expect(() => validatePackRubric(malformed)).not.toThrow();
    expect(
      validatePackRubric(malformed).checks.find((c) => c.dimension === 'distinct-faction-topology')?.passed,
    ).toBe(false);
  });

  it('F-8c626575: soft audio check is excluded from hardScore/ok; narrative fantasy deduplicates and avoids + collisions', () => {
    // 3 hard passes + 1 soft audio pass => score 4, hardScore 3, ok false
    const threeHard = makePack('three-hard', {
      verbs: [{ id: 'move', name: 'Move' }], // fail
      resources: [
        { id: 'hp', name: 'HP', min: 0, max: 100, default: 50 },
        { id: 'stamina', name: 'Stamina', min: 0, max: 10, default: 10 }, // passes resource-pressure, fails failure-mode
      ],
      genres: ['mystery'], // pass
      tones: ['noir'], // pass
      districts: [], // fail
    });
    const res = validatePackRubric(threeHard, [threeHard]);
    expect(res.checks.find((c) => c.dimension === 'distinct-audio-palette')?.soft).toBe(true);
    expect(res.hardScore).toBe(3);
    expect(res.ok).toBe(false);

    // Duplicate genres collapse to the same set
    const a = makePack('a', { genres: ['fantasy'] });
    const dup = makePack('dup', { genres: ['fantasy', 'fantasy'] });
    const dupRes = validatePackRubric(dup, [a, dup]);
    expect(dupRes.checks.find((c) => c.dimension === 'distinct-narrative-fantasy')?.passed).toBe(false);

    // '+' inside a genre string cannot collide with two separate genres
    const plusOne = makePack('p1', { genres: ['a+b' as any] });
    const twoSep = makePack('p2', { genres: ['a' as any, 'b' as any] });
    const sepRes = validatePackRubric(plusOne, [plusOne, twoSep]);
    expect(sepRes.checks.find((c) => c.dimension === 'distinct-narrative-fantasy')?.passed).toBe(true);
  });

  it('F-643f9b98: excludes self by reference when meta.id is undefined, rejects empty tones/genres, and flags non-array districts explicitly', () => {
    const nameless = makePack('tmp', {
      verbs: [{ id: 'move', name: 'Move' }, { id: 'forage', name: 'Forage' }],
      resources: [
        { id: 'hp', name: 'HP', min: 0, max: 100, default: 50 },
        { id: 'morale', name: 'Morale', min: 0, max: 10, default: 5 },
      ],
      genres: ['western'],
      tones: ['gritty'],
      districts: [{ id: 'mesa', controllingFaction: 'rangers' }],
    });
    delete (nameless.meta as { id?: string }).id;
    const namelessRes = validatePackRubric(nameless, [nameless]);
    expect(namelessRes.checks.find((c) => c.dimension === 'distinct-verbs')?.passed).toBe(true);
    expect(namelessRes.checks.find((c) => c.dimension === 'distinct-presentation-rule')?.passed).toBe(true);
    expect(namelessRes.checks.find((c) => c.dimension === 'distinct-narrative-fantasy')?.passed).toBe(true);

    // Empty tones and empty genres must FAIL distinctness checks
    const emptyMeta = makePack('empty-meta', { tones: [], genres: [] });
    const emptyRes = validatePackRubric(emptyMeta, [emptyMeta]);
    const toneCheck = emptyRes.checks.find((c) => c.dimension === 'distinct-presentation-rule');
    const genreCheck = emptyRes.checks.find((c) => c.dimension === 'distinct-narrative-fantasy');
    expect(toneCheck?.passed).toBe(false);
    expect(toneCheck?.detail).toContain('No tones declared');
    expect(genreCheck?.passed).toBe(false);
    expect(genreCheck?.detail).toContain('No genres declared');

    // Non-array districts reports malformed type explicitly instead of "No district topology declared"
    const badDistricts = makePack('bad-districts');
    (badDistricts as { districts?: unknown }).districts = { id: 'not-array' };
    const distCheck = validatePackRubric(badDistricts, [badDistricts]).checks.find(
      (c) => c.dimension === 'distinct-faction-topology',
    );
    expect(distCheck?.passed).toBe(false);
    expect(distCheck?.detail).toContain('must be an array');
  });

  it('F-a584e50e: rubric collision messages name colliding pack IDs (and colliding tones)', () => {
    const sharedResources = [
      { id: 'hp', name: 'HP', min: 0, max: 100, default: 50 },
      { id: 'dread', name: 'Dread', min: 0, max: 10, default: 0 },
    ];
    const sharedVerbs = [
      { id: 'move', name: 'Move' },
      { id: 'banish', name: 'Banish' },
    ];
    const alpha = makePack('pack-alpha', {
      verbs: sharedVerbs,
      resources: sharedResources,
      genres: ['horror', 'mystery'],
      tones: ['eerie', 'tense'],
    });
    const beta = makePack('pack-beta', {
      verbs: sharedVerbs,
      resources: sharedResources,
      genres: ['horror', 'mystery'],
      tones: ['eerie', 'tense'],
    });
    const res = validatePackRubric(beta, [alpha, beta]);

    const verbCheck = res.checks.find((c) => c.dimension === 'distinct-verbs');
    expect(verbCheck?.passed).toBe(false);
    expect(verbCheck?.detail).toContain('pack-alpha');

    const toneCheck = res.checks.find((c) => c.dimension === 'distinct-presentation-rule');
    expect(toneCheck?.passed).toBe(false);
    expect(toneCheck?.detail).toContain('pack-alpha');
    expect(toneCheck?.detail).toContain('eerie');
    expect(toneCheck?.detail).toContain('tense');

    const failCheck = res.checks.find((c) => c.dimension === 'distinct-failure-mode');
    expect(failCheck?.passed).toBe(false);
    expect(failCheck?.detail).toContain('pack-alpha');

    const genreCheck = res.checks.find((c) => c.dimension === 'distinct-narrative-fantasy');
    expect(genreCheck?.passed).toBe(false);
    expect(genreCheck?.detail).toContain('duplicates another pack');
    expect(genreCheck?.detail).toContain('pack-alpha');
  });

  it('F-efac41b4: sanitizes control/ANSI characters in pack-authored identifiers in rubric detail strings', () => {
    const dirtyVerb = 'slash\x1b[31m\nnow';
    const dirtyRes = 'dread\x1b[32m\nbar';
    const dirtyFaction = 'guild\x1b[33m\none';
    const dirtyTone = 'grim\x1b[34m\nnoir';
    const dirtyGenre = 'horror\x1b[35m\nsci';

    const dirtyPack = makePack('dirty-pack', {
      verbs: [{ id: 'move', name: 'Move' }, { id: dirtyVerb, name: 'Slash' }],
      resources: [
        { id: 'hp', name: 'HP', min: 0, max: 100, default: 50 },
        { id: dirtyRes, name: 'Dread', min: 0, max: 10, default: 0 },
      ],
      districts: [{ id: 'd1', controllingFaction: dirtyFaction }],
      tones: [dirtyTone] as unknown as PackEntry['meta']['tones'],
      genres: [dirtyGenre] as unknown as PackEntry['meta']['genres'],
    });
    const peerPack = makePack('peer-pack', {
      verbs: [{ id: 'move', name: 'Move' }, { id: dirtyVerb, name: 'Slash' }],
      resources: [
        { id: 'hp', name: 'HP', min: 0, max: 100, default: 50 },
        { id: dirtyRes, name: 'Dread', min: 0, max: 10, default: 0 },
      ],
      tones: [dirtyTone] as unknown as PackEntry['meta']['tones'],
      genres: [dirtyGenre] as unknown as PackEntry['meta']['genres'],
    });

    const uniqueResult = validatePackRubric(dirtyPack, [dirtyPack]);
    for (const check of uniqueResult.checks) {
      expect(check.detail).not.toContain('\x1b');
      expect(check.detail).not.toContain('\n');
    }
    expect(uniqueResult.checks.find((c) => c.dimension === 'distinct-verbs')?.detail).toContain('slash\\x1b[31m\\nnow');
    expect(uniqueResult.checks.find((c) => c.dimension === 'distinct-resource-pressure')?.detail).toContain('dread\\x1b[32m\\nbar');
    expect(uniqueResult.checks.find((c) => c.dimension === 'distinct-faction-topology')?.detail).toContain('guild\\x1b[33m\\none');
    expect(uniqueResult.checks.find((c) => c.dimension === 'distinct-presentation-rule')?.detail).toContain('grim\\x1b[34m\\nnoir');
    expect(uniqueResult.checks.find((c) => c.dimension === 'distinct-failure-mode')?.detail).toContain('dread\\x1b[32m\\nbar');
    expect(uniqueResult.checks.find((c) => c.dimension === 'distinct-narrative-fantasy')?.detail).toContain('horror\\x1b[35m\\nsci');

    const collidingResult = validatePackRubric(dirtyPack, [dirtyPack, peerPack]);
    for (const check of collidingResult.checks) {
      expect(check.detail).not.toContain('\x1b');
      expect(check.detail).not.toContain('\n');
    }
    expect(collidingResult.checks.find((c) => c.dimension === 'distinct-verbs')?.detail).toContain('slash\\x1b[31m\\nnow');
    expect(collidingResult.checks.find((c) => c.dimension === 'distinct-failure-mode')?.detail).toContain('dread\\x1b[32m\\nbar');
  });
});
