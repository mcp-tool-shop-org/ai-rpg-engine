import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CharacterBuild } from '@ai-rpg-engine/character-creation';
import { createProfile, touch, incrementTurns, setCustom, getProfileSummary } from './profile.js';
import { addInjury, healInjury } from './injuries.js';
import { serializeProfile, deserializeProfile } from './serialize.js';
import { PROFILE_VERSION } from './types.js';

const testBuild: CharacterBuild = {
  name: 'Aldric',
  archetypeId: 'penitent-knight',
  backgroundId: 'oath-breaker',
  traitIds: ['iron-frame', 'cursed-blood'],
  disciplineId: 'occultist',
  portraitRef: 'abc123',
};

const testStats = { vigor: 7, instinct: 4, will: 1 };
const testResources = { hp: 25, stamina: 8 };
const testTags = ['martial', 'oath-broken', 'curse-touched'];

describe('createProfile', () => {
  it('creates a profile with correct initial values', () => {
    const profile = createProfile(testBuild, testStats, testResources, testTags, 'fantasy');

    expect(profile.id).toBeTruthy();
    expect(profile.version).toBe(PROFILE_VERSION);
    expect(profile.build).toEqual(testBuild);
    expect(profile.stats).toEqual(testStats);
    expect(profile.resources).toEqual(testResources);
    expect(profile.tags).toEqual(testTags);
    expect(profile.packId).toBe('fantasy');
    expect(profile.portraitRef).toBe('abc123');
    expect(profile.totalTurns).toBe(0);
  });

  it('starts with empty loadout', () => {
    const profile = createProfile(testBuild, testStats, testResources, testTags, 'fantasy');
    expect(profile.loadout.equipped.weapon).toBeNull();
    expect(profile.loadout.inventory).toEqual([]);
  });

  it('starts at level 1 with 0 XP', () => {
    const profile = createProfile(testBuild, testStats, testResources, testTags, 'fantasy');
    expect(profile.progression.level).toBe(1);
    expect(profile.progression.xp).toBe(0);
    expect(profile.progression.archetypeRank).toBe(1);
    expect(profile.progression.disciplineRank).toBe(1);
  });

  it('sets discipline rank to 0 without discipline', () => {
    const build = { ...testBuild, disciplineId: undefined };
    const profile = createProfile(build, testStats, testResources, testTags, 'fantasy');
    expect(profile.progression.disciplineRank).toBe(0);
  });

  it('starts with empty injuries and milestones', () => {
    const profile = createProfile(testBuild, testStats, testResources, testTags, 'fantasy');
    expect(profile.injuries).toEqual([]);
    expect(profile.milestones).toEqual([]);
    expect(profile.reputation).toEqual([]);
  });

  it('does not share reference to input objects', () => {
    const stats = { vigor: 5 };
    const build: CharacterBuild = {
      ...testBuild,
      traitIds: [...testBuild.traitIds],
      statAllocations: { vigor: 2 },
    };
    const profile = createProfile(build, stats, testResources, testTags, 'fantasy');
    stats.vigor = 99;
    build.traitIds.push('illegal');
    build.statAllocations!.vigor = 99;
    build.disciplineId = 'hijacked';
    expect(profile.stats.vigor).toBe(5);
    expect(profile.build).not.toBe(build);
    expect(profile.build.traitIds).toEqual(['iron-frame', 'cursed-blood']);
    expect(profile.build.statAllocations).toEqual({ vigor: 2 });
    expect(profile.build.disciplineId).toBe('occultist');
    // F-68f549c2: CharacterProfile is the persistence boundary — a caller
    // mutation of the input build must not land in serializeProfile.
    expect(serializeProfile(profile)).not.toContain('illegal');
  });

  // CP-05: persisted IDs must be deterministic (no Date.now / Math.random),
  // so the same inputs always yield the same id (reproducible saves).
  it('generates a reproducible id from the same inputs', () => {
    const a = createProfile(testBuild, testStats, testResources, testTags, 'fantasy');
    const b = createProfile(testBuild, testStats, testResources, testTags, 'fantasy');
    expect(a.id).toBe(b.id);
    expect(a.id).toBeTruthy();
  });

  it('stamps portraitRef from a stub PortraitOps inject (F-963fcb3a)', () => {
    const build = { ...testBuild, portraitRef: undefined };
    const profile = createProfile(build, testStats, testResources, testTags, 'fantasy', undefined, {
      ensure: () => 'hash-profile-001',
    });
    expect(profile.portraitRef).toBe('hash-profile-001');
    expect(profile.build.portraitRef).toBe('hash-profile-001');
    expect(build.portraitRef).toBeUndefined();
  });

  it('leaves portraitRef absent without an inject (F-963fcb3a)', () => {
    const build = { name: 'Beric', archetypeId: 'x', backgroundId: 'y', traitIds: [] };
    const profile = createProfile(build, testStats, testResources, testTags, 'fantasy');
    expect(profile.portraitRef).toBeUndefined();
  });

  it('honors a caller-supplied id', () => {
    const profile = createProfile(testBuild, testStats, testResources, testTags, 'fantasy', 'pc-aldric');
    expect(profile.id).toBe('pc-aldric');
  });

  it('derives different ids for materially different builds', () => {
    const a = createProfile(testBuild, testStats, testResources, testTags, 'fantasy');
    const other = { ...testBuild, name: 'Beric' };
    const b = createProfile(other, testStats, testResources, testTags, 'fantasy');
    expect(a.id).not.toBe(b.id);
  });
});

describe('incrementTurns', () => {
  it('increments turn count by 1', () => {
    const profile = createProfile(testBuild, testStats, testResources, testTags, 'fantasy');
    const updated = incrementTurns(profile);
    expect(updated.totalTurns).toBe(1);
  });

  it('increments by custom amount', () => {
    const profile = createProfile(testBuild, testStats, testResources, testTags, 'fantasy');
    const updated = incrementTurns(profile, 5);
    expect(updated.totalTurns).toBe(5);
  });

  // F-586e744e: non-finite count used to poison totalTurns.
  it('skips a non-finite count rather than writing NaN', () => {
    const profile = createProfile(testBuild, testStats, testResources, testTags, 'fantasy');
    const updated = incrementTurns(profile, NaN);
    expect(updated.totalTurns).toBe(0);
    expect(Number.isFinite(updated.totalTurns)).toBe(true);
  });

  it('floors totalTurns at 0 on a large negative count', () => {
    const profile = incrementTurns(
      createProfile(testBuild, testStats, testResources, testTags, 'fantasy'),
      3,
    );
    const updated = incrementTurns(profile, -100);
    expect(updated.totalTurns).toBe(0);
  });
});

describe('setCustom', () => {
  it('sets a custom metadata value', () => {
    const profile = createProfile(testBuild, testStats, testResources, testTags, 'fantasy');
    const updated = setCustom(profile, 'campaign', 'chapel-threshold');
    expect(updated.custom.campaign).toBe('chapel-threshold');
  });

  it('F-3a7e6dfd: skips forbidden prototype keys and non-finite numeric values so serialize round-trips cleanly', () => {
    let profile = createProfile(testBuild, testStats, testResources, testTags, 'fantasy');
    profile = setCustom(profile, '__proto__', 'polluted');
    profile = setCustom(profile, 'constructor', 'polluted');
    profile = setCustom(profile, 'prototype', 'polluted');
    profile = setCustom(profile, 'badNaN', Number.NaN);
    profile = setCustom(profile, 'badInf', Number.POSITIVE_INFINITY);
    profile = setCustom(profile, 'badNegInf', Number.NEGATIVE_INFINITY);
    profile = setCustom(profile, 'ok', 42);

    expect(Object.hasOwn(profile.custom, '__proto__')).toBe(false);
    expect(Object.hasOwn(profile.custom, 'constructor')).toBe(false);
    expect(Object.hasOwn(profile.custom, 'prototype')).toBe(false);
    expect(Object.hasOwn(profile.custom, 'badNaN')).toBe(false);
    expect(Object.hasOwn(profile.custom, 'badInf')).toBe(false);
    expect(Object.hasOwn(profile.custom, 'badNegInf')).toBe(false);
    expect(profile.custom.ok).toBe(42);

    const roundTrip = deserializeProfile(serializeProfile(profile));
    expect(roundTrip.errors).toEqual([]);
    expect(roundTrip.profile?.custom).toEqual({ ok: 42 });
  });
});

describe('getProfileSummary', () => {
  it('returns a display-ready summary with humanized ids', () => {
    const profile = createProfile(testBuild, testStats, testResources, testTags, 'fantasy');
    const summary = getProfileSummary(profile);
    expect(summary.name).toBe('Aldric');
    expect(summary.level).toBe(1);
    expect(summary.archetype).toBe('Penitent Knight');
    expect(summary.background).toBe('Oath Breaker');
    expect(summary.discipline).toBe('Occultist');
    expect(summary.activeInjuries).toEqual([]);
    expect(summary.milestoneCount).toBe(0);
    expect(summary.totalTurns).toBe(0);
  });

  it('prints active injury names and compact penalties (F-ca340f5d)', () => {
    const profile = createProfile(testBuild, testStats, testResources, testTags, 'fantasy');
    const wounded = addInjury(profile, {
      name: 'Broken Arm',
      description: 'Fractured in combat.',
      statPenalties: { vigor: -2 },
      resourcePenalties: {},
      grantedTags: ['injured'],
      sustainedAt: 'turn-10',
    });
    const summary = getProfileSummary(wounded);
    expect(summary.activeInjuries).toEqual(['Broken Arm (vigor -2)']);
  });

  it('omits healed injuries from the display list', () => {
    let profile = createProfile(testBuild, testStats, testResources, testTags, 'fantasy');
    profile = addInjury(profile, {
      name: 'Broken Arm',
      description: 'Fractured in combat.',
      statPenalties: { vigor: -2 },
      resourcePenalties: {},
      grantedTags: ['injured'],
      sustainedAt: 'turn-10',
    });
    const injuryId = profile.injuries[0]!.id;
    const healed = healInjury(profile, injuryId, 'turn-12').profile;
    expect(getProfileSummary(healed).activeInjuries).toEqual([]);
  });

  it('F-9538e533: includes resourcePenalties, humanizes penalty keys, and prefixes positive modifiers with +', () => {
    let profile = createProfile(testBuild, testStats, testResources, testTags, 'fantasy');
    profile = addInjury(profile, {
      name: 'Concussion',
      description: 'Ringing ears.',
      statPenalties: {},
      resourcePenalties: { maxHp: -5 },
      grantedTags: ['dazed'],
      sustainedAt: 'turn-10',
    });
    profile = addInjury(profile, {
      name: 'Feverish Surge',
      description: 'Unstable strength.',
      statPenalties: { 'stat:iron_will': 2, move_speed: -1, bad: Number.NaN },
      resourcePenalties: { max_stamina: -3, ignored: 0 },
      grantedTags: [],
      sustainedAt: 'turn-11',
    });
    const summary = getProfileSummary(profile);
    expect(summary.activeInjuries).toEqual([
      'Concussion (max hp -5)',
      'Feverish Surge (iron will +2, move speed -1, max stamina -3)',
    ]);
  });

  it('F-922be00c: strips all colon-delimited namespace prefixes in profile summary and penalty keys', () => {
    let profile = createProfile(
      {
        ...testBuild,
        archetypeId: 'pack:class:iron_warden',
        backgroundId: 'world:origin:street_urchin',
        disciplineId: 'guild:path:blood_alchemist',
      },
      testStats,
      testResources,
      testTags,
      'fantasy',
    );
    profile = addInjury(profile, {
      name: 'Hexed Nerve',
      description: 'Lingering shock.',
      statPenalties: { 'core:stat:iron_will': -2 },
      resourcePenalties: { 'core:res:maxHp': -4 },
      grantedTags: [],
      sustainedAt: 'turn-12',
    });
    const summary = getProfileSummary(profile);
    expect(summary.archetype).toBe('Iron Warden');
    expect(summary.background).toBe('Street Urchin');
    expect(summary.discipline).toBe('Blood Alchemist');
    expect(summary.activeInjuries).toEqual(['Hexed Nerve (iron will -2, max hp -4)']);
  });
});

describe('deterministic timestamps (F-988766d5) & package manifest (F-e055547e)', () => {
  it('createProfile and touch/mutators are deterministic with no wall-clock drift', () => {
    const a = createProfile(testBuild, testStats, testResources, testTags, 'fantasy');
    const b = createProfile(testBuild, testStats, testResources, testTags, 'fantasy');
    expect(a.createdAt).toBe('tick:0');
    expect(a.updatedAt).toBe('tick:0');
    expect(serializeProfile(a)).toBe(serializeProfile(b));

    const customTime = createProfile(testBuild, testStats, testResources, testTags, 'fantasy', undefined, undefined, 'tick:12');
    expect(customTime.createdAt).toBe('tick:12');
    expect(customTime.updatedAt).toBe('tick:12');

    const touched = touch(a, 'tick:5');
    expect(touched.updatedAt).toBe('tick:5');
    const mutated = incrementTurns(touched, 2);
    expect(mutated.updatedAt).toBe('tick:5');
  });

  it('declares @ai-rpg-engine/core in package.json dependencies for public .d.ts resolution', () => {
    const pkgPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
      dependencies?: Record<string, string>;
    };
    expect(pkg.dependencies?.['@ai-rpg-engine/core']).toBe('^4.0.0');
  });
});
