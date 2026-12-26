import { describe, it, expect } from 'vitest';
import type { CharacterBuild } from '@ai-rpg-engine/character-creation';
import type { Injury } from './types.js';
import { createProfile } from './profile.js';
import { serializeProfile } from './serialize.js';
import {
  addInjury,
  healInjury,
  getActiveInjuries,
  computeInjuryPenalties,
} from './injuries.js';

const testBuild: CharacterBuild = {
  name: 'Aldric',
  archetypeId: 'penitent-knight',
  backgroundId: 'oath-breaker',
  traitIds: [],
};

function makeProfile() {
  return createProfile(testBuild, { vigor: 6 }, { hp: 20 }, [], 'fantasy');
}

describe('addInjury', () => {
  it('adds an injury', () => {
    const profile = makeProfile();
    const updated = addInjury(profile, {
      name: 'Broken Arm',
      description: 'Fractured in combat.',
      statPenalties: { vigor: -2 },
      resourcePenalties: {},
      grantedTags: ['injured'],
      sustainedAt: 'turn-10',
    });
    expect(updated.injuries).toHaveLength(1);
    expect(updated.injuries[0]!.name).toBe('Broken Arm');
    expect(updated.injuries[0]!.healed).toBe(false);
    expect(updated.injuries[0]!.id).toBeTruthy();
  });

  it('preserves existing injuries', () => {
    let profile = makeProfile();
    profile = addInjury(profile, {
      name: 'Cut',
      description: 'A shallow wound.',
      statPenalties: {},
      resourcePenalties: {},
      grantedTags: [],
      sustainedAt: 'turn-5',
    });
    profile = addInjury(profile, {
      name: 'Burn',
      description: 'A flame burn.',
      statPenalties: {},
      resourcePenalties: {},
      grantedTags: ['burned'],
      sustainedAt: 'turn-8',
    });
    expect(profile.injuries).toHaveLength(2);
  });

  // CP-05: injury ids must be deterministic (no Date.now / Math.random).
  // Typed as addInjury's own parameter type (was `as const`, whose readonly
  // tuple/literal types are not assignable to the mutable Omit<Injury, ...>).
  const cut: Omit<Injury, 'id' | 'healed' | 'healedAt'> = {
    name: 'Cut',
    description: 'A shallow wound.',
    statPenalties: {},
    resourcePenalties: {},
    grantedTags: [],
    sustainedAt: 'turn-5',
  };

  it('generates reproducible injury ids from the same profile state', () => {
    const a = addInjury(makeProfile(), cut);
    const b = addInjury(makeProfile(), cut);
    expect(a.injuries[0]!.id).toBe(b.injuries[0]!.id);
  });

  it('assigns sequential, collision-free ids as injuries accumulate', () => {
    let profile = makeProfile();
    profile = addInjury(profile, cut);
    profile = addInjury(profile, { ...cut, name: 'Burn' });
    profile = addInjury(profile, { ...cut, name: 'Sprain' });
    const ids = profile.injuries.map((i) => i.id);
    expect(new Set(ids).size).toBe(3); // all unique
    expect(ids[0]).toBe('inj-1');
    expect(ids[1]).toBe('inj-2');
    expect(ids[2]).toBe('inj-3');
  });

  it('honors a caller-supplied injury id', () => {
    const profile = addInjury(makeProfile(), cut, 'inj-custom');
    expect(profile.injuries[0]!.id).toBe('inj-custom');
  });

  // F-b5c1a27e: addInjury is an ingest seam on the persistence boundary.
  // A shallow spread of injury aliases caller-owned statPenalties /
  // resourcePenalties / grantedTags — mutating those after addInjury
  // rewrote serializeProfile and computeInjuryPenalties.
  it('does not share nested injury fields with the input (F-b5c1a27e)', () => {
    const penalties = { vigor: -2 };
    const resourcePenalties = { hp: -5 };
    const tags = ['injured'];
    const profile = addInjury(makeProfile(), {
      name: 'Broken Arm',
      description: 'Fractured in combat.',
      statPenalties: penalties,
      resourcePenalties,
      grantedTags: tags,
      sustainedAt: 'turn-10',
    });

    expect(profile.injuries[0]!.statPenalties).not.toBe(penalties);
    expect(profile.injuries[0]!.resourcePenalties).not.toBe(resourcePenalties);
    expect(profile.injuries[0]!.grantedTags).not.toBe(tags);

    penalties.vigor = -99;
    resourcePenalties.hp = -99;
    tags.push('hacked');

    expect(profile.injuries[0]!.statPenalties).toEqual({ vigor: -2 });
    expect(profile.injuries[0]!.resourcePenalties).toEqual({ hp: -5 });
    expect(profile.injuries[0]!.grantedTags).toEqual(['injured']);

    const penaltiesOut = computeInjuryPenalties(profile);
    expect(penaltiesOut.statPenalties.vigor).toBe(-2);
    expect(penaltiesOut.resourcePenalties.hp).toBe(-5);
    expect(penaltiesOut.grantedTags).toEqual(['injured']);

    const saved = JSON.parse(serializeProfile(profile)) as {
      injuries: Array<{
        statPenalties: Record<string, number>;
        resourcePenalties: Record<string, number>;
        grantedTags: string[];
      }>;
    };
    expect(saved.injuries[0]!.statPenalties).toEqual({ vigor: -2 });
    expect(saved.injuries[0]!.resourcePenalties).toEqual({ hp: -5 });
    expect(saved.injuries[0]!.grantedTags).toEqual(['injured']);
    expect(serializeProfile(profile)).not.toContain('hacked');
  });
});

describe('healInjury', () => {
  it('heals an injury by ID', () => {
    let profile = makeProfile();
    profile = addInjury(profile, {
      name: 'Broken Arm',
      description: 'Fractured.',
      statPenalties: { vigor: -2 },
      resourcePenalties: {},
      grantedTags: ['injured'],
      sustainedAt: 'turn-10',
    });
    const injuryId = profile.injuries[0]!.id;
    const result = healInjury(profile, injuryId, 'turn-12');
    expect(result.found).toBe(true);
    expect(result.profile.injuries[0]!.healed).toBe(true);
    expect(result.profile.injuries[0]!.healedAt).toBe('turn-12');
  });

  it('returns false for unknown injury', () => {
    const profile = makeProfile();
    const result = healInjury(profile, 'nonexistent', 'turn-12');
    expect(result.found).toBe(false);
  });

  // F-c3cedcb3: healedAt used to be new Date().toISOString(), so two replays
  // of the same heal produced different serializeProfile JSON. Callers supply
  // the event time (sibling of sustainedAt).
  it('two heals of the same injury with a supplied at value share serialized healedAt', () => {
    const wounded = addInjury(makeProfile(), {
      name: 'Broken Arm',
      description: 'Fractured.',
      statPenalties: { vigor: -2 },
      resourcePenalties: {},
      grantedTags: ['injured'],
      sustainedAt: 'turn-10',
    });
    const injuryId = wounded.injuries[0]!.id;
    const a = healInjury(wounded, injuryId, 'turn-12');
    const b = healInjury(wounded, injuryId, 'turn-12');
    expect(a.profile.injuries[0]!.healedAt).toBe('turn-12');
    expect(b.profile.injuries[0]!.healedAt).toBe('turn-12');
    expect(a.profile.injuries[0]!.healedAt).toBe(b.profile.injuries[0]!.healedAt);
    const savedA = JSON.parse(serializeProfile(a.profile)) as { injuries: Array<{ healedAt?: string }> };
    const savedB = JSON.parse(serializeProfile(b.profile)) as { injuries: Array<{ healedAt?: string }> };
    expect(savedA.injuries[0]!.healedAt).toBe(savedB.injuries[0]!.healedAt);
    expect(savedA.injuries[0]!.healedAt).toBe('turn-12');
  });
});

describe('getActiveInjuries', () => {
  it('filters healed injuries', () => {
    let profile = makeProfile();
    profile = addInjury(profile, {
      name: 'Cut',
      description: 'Shallow.',
      statPenalties: {},
      resourcePenalties: {},
      grantedTags: [],
      sustainedAt: 'turn-5',
    });
    profile = addInjury(profile, {
      name: 'Burn',
      description: 'Flame.',
      statPenalties: {},
      resourcePenalties: {},
      grantedTags: [],
      sustainedAt: 'turn-8',
    });
    const cutId = profile.injuries[0]!.id;
    profile = healInjury(profile, cutId, 'turn-9').profile;

    const active = getActiveInjuries(profile);
    expect(active).toHaveLength(1);
    expect(active[0]!.name).toBe('Burn');
  });
});

describe('computeInjuryPenalties', () => {
  it('sums penalties from active injuries', () => {
    let profile = makeProfile();
    profile = addInjury(profile, {
      name: 'Broken Arm',
      description: 'Fracture.',
      statPenalties: { vigor: -2 },
      resourcePenalties: { hp: -5 },
      grantedTags: ['injured'],
      sustainedAt: 'turn-10',
    });
    profile = addInjury(profile, {
      name: 'Concussion',
      description: 'Head trauma.',
      statPenalties: { vigor: -1, instinct: -2 },
      resourcePenalties: {},
      grantedTags: ['dazed'],
      sustainedAt: 'turn-12',
    });

    const penalties = computeInjuryPenalties(profile);
    expect(penalties.statPenalties.vigor).toBe(-3);
    expect(penalties.statPenalties.instinct).toBe(-2);
    expect(penalties.resourcePenalties.hp).toBe(-5);
    expect(penalties.grantedTags).toContain('injured');
    expect(penalties.grantedTags).toContain('dazed');
  });

  it('ignores healed injuries', () => {
    let profile = makeProfile();
    profile = addInjury(profile, {
      name: 'Cut',
      description: 'Shallow.',
      statPenalties: { vigor: -1 },
      resourcePenalties: {},
      grantedTags: ['bleeding'],
      sustainedAt: 'turn-5',
    });
    const cutId = profile.injuries[0]!.id;
    profile = healInjury(profile, cutId, 'turn-9').profile;

    const penalties = computeInjuryPenalties(profile);
    expect(penalties.statPenalties).toEqual({});
    expect(penalties.grantedTags).toEqual([]);
  });

  it('returns empty for no injuries', () => {
    const profile = makeProfile();
    const penalties = computeInjuryPenalties(profile);
    expect(penalties.statPenalties).toEqual({});
    expect(penalties.resourcePenalties).toEqual({});
    expect(penalties.grantedTags).toEqual([]);
  });

  it('F-e22a0c96: skips forbidden prototype keys, non-finite values, and guards Object.hasOwn on inherited keys', () => {
    let profile = makeProfile();
    const pollutedStats = JSON.parse('{"__proto__":-5,"constructor":-3,"prototype":-2,"toString":-1,"vigor":-2}') as Record<string, number>;
    pollutedStats.badNaN = Number.NaN;
    pollutedStats.badInf = Number.POSITIVE_INFINITY;
    const pollutedRes = JSON.parse('{"__proto__":-4,"toString":-2,"hp":-6}') as Record<string, number>;
    pollutedRes.badInf = Number.NEGATIVE_INFINITY;

    profile = {
      ...profile,
      injuries: [
        {
          id: 'inj-1',
          name: 'Corrupt Wound',
          description: 'Malformed penalty maps.',
          statPenalties: pollutedStats,
          resourcePenalties: pollutedRes,
          grantedTags: ['cursed'],
          sustainedAt: 'turn-1',
          healed: false,
        },
      ],
    };

    const penalties = computeInjuryPenalties(profile);
    expect(Object.hasOwn(penalties.statPenalties, '__proto__')).toBe(false);
    expect(Object.hasOwn(penalties.statPenalties, 'constructor')).toBe(false);
    expect(Object.hasOwn(penalties.statPenalties, 'prototype')).toBe(false);
    expect(Object.hasOwn(penalties.statPenalties, 'badNaN')).toBe(false);
    expect(Object.hasOwn(penalties.statPenalties, 'badInf')).toBe(false);
    expect(penalties.statPenalties.vigor).toBe(-2);
    expect(penalties.statPenalties.toString).toBe(-1);
    expect(penalties.resourcePenalties.hp).toBe(-6);
    expect(penalties.resourcePenalties.toString).toBe(-2);
    expect(Object.hasOwn(penalties.resourcePenalties, '__proto__')).toBe(false);
    expect(Object.hasOwn(penalties.resourcePenalties, 'badInf')).toBe(false);
  });
});
