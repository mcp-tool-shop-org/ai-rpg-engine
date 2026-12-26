import { describe, it, expect } from 'vitest';
import { validateBuild } from './validate.js';
import { testCatalog, testRuleset, validBuild, validBuildWithDiscipline } from './test-fixtures.js';

describe('validateBuild', () => {
  it('accepts a valid build', () => {
    const r = validateBuild(validBuild, testCatalog, testRuleset);
    expect(r.ok).toBe(true);
    expect(r.errors).toHaveLength(0);
  });

  it('computes final stats from archetype + background + traits + allocations', () => {
    const r = validateBuild(validBuild, testCatalog, testRuleset);
    // warrior: str 6, dex 4, wis 2
    // military: str +1, wis -1
    // tough: no stat effect
    // cursed: wis -1
    // allocations: str +2, dex +1
    expect(r.finalStats.str).toBe(9);  // 6+1+2
    expect(r.finalStats.dex).toBe(5);  // 4+1
    expect(r.finalStats.wis).toBe(1);  // 2-1-1=0, clamped to min 1
  });

  it('computes final resources from ruleset defaults + traits', () => {
    const r = validateBuild(validBuild, testCatalog, testRuleset);
    // hp default 20, tough +5 = 25 (cursed has no resource effect)
    expect(r.finalResources.hp).toBe(25);
    expect(r.finalResources.mana).toBe(10);
  });

  it('applies archetype resource overrides', () => {
    const mageBuild = { ...validBuild, archetypeId: 'mage', traitIds: ['cursed'] };
    const r = validateBuild(mageBuild, testCatalog, testRuleset);
    expect(r.finalResources.mana).toBe(20);  // overridden from 10 to 20
  });

  it('rejects unknown archetype', () => {
    const bad = { ...validBuild, archetypeId: 'paladin' };
    const r = validateBuild(bad, testCatalog, testRuleset);
    expect(r.ok).toBe(false);
    expect(r.errors).toContain('Unknown archetype: paladin');
  });

  it('rejects unknown background', () => {
    const bad = { ...validBuild, backgroundId: 'dragon-born' };
    const r = validateBuild(bad, testCatalog, testRuleset);
    expect(r.ok).toBe(false);
    expect(r.errors).toContain('Unknown background: dragon-born');
  });

  it('rejects unknown trait', () => {
    const bad = { ...validBuild, traitIds: ['tough', 'nonexistent', 'frail'] };
    const r = validateBuild(bad, testCatalog, testRuleset);
    expect(r.ok).toBe(false);
    expect(r.errors).toContain('Unknown trait: nonexistent');
  });

  it('rejects too many traits', () => {
    const bad = { ...validBuild, traitIds: ['tough', 'quick', 'frail', 'cursed'] };
    const r = validateBuild(bad, testCatalog, testRuleset);
    expect(r.ok).toBe(false);
    expect(r.errors[0]).toMatch(/Too many traits/);
  });

  it('rejects insufficient flaws', () => {
    const bad = { ...validBuild, traitIds: ['tough', 'quick'] };
    const r = validateBuild(bad, testCatalog, testRuleset);
    expect(r.ok).toBe(false);
    expect(r.errors[0]).toMatch(/Not enough flaws/);
  });

  it('detects incompatible traits', () => {
    const bad = { ...validBuild, traitIds: ['tough', 'frail'] };
    // frail is incompatible with tough
    const r = validateBuild(bad, testCatalog, testRuleset);
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.includes('Incompatible traits'))).toBe(true);
  });

  it('rejects stat budget overflow', () => {
    const bad = { ...validBuild, statAllocations: { str: 2, dex: 2 } };
    const r = validateBuild(bad, testCatalog, testRuleset);
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.includes('Stat budget exceeded'))).toBe(true);
  });

  it('rejects a negative per-stat allocation even when the sum fits the budget (F-3a74d1fe)', () => {
    // dump str: -5 into dex: 8 → allocTotal 3 === catalog.statBudget 3.
    // The sum-only check used to accept this; ruleset clamp then hid the dump.
    const bad = { ...validBuild, statAllocations: { str: -5, dex: 8 } };
    const r = validateBuild(bad, testCatalog, testRuleset);
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.includes('str') && e.includes('>= 0'))).toBe(true);
  });

  it('rejects empty name', () => {
    const bad = { ...validBuild, name: '' };
    const r = validateBuild(bad, testCatalog, testRuleset);
    expect(r.ok).toBe(false);
    expect(r.errors).toContain('Character name is required');
  });

  it('rejects unknown discipline', () => {
    const bad = { ...validBuild, disciplineId: 'necromancer' };
    const r = validateBuild(bad, testCatalog, testRuleset);
    expect(r.ok).toBe(false);
    expect(r.errors).toContain('Unknown discipline: necromancer');
  });

  it('applies discipline passive and drawback effects', () => {
    const r = validateBuild(validBuildWithDiscipline, testCatalog, testRuleset);
    // mage: str 2, dex 3, wis 7
    // noble: wis +1, str -1 → str 1, wis 8
    // quick: dex +1 → dex 4
    // cursed: wis -1 → wis 7
    // smuggler passive: dex +1 → dex 5
    // smuggler drawback: faction-modifier (no stat change)
    expect(r.finalStats.dex).toBe(5);
    expect(r.finalStats.wis).toBe(7);
  });

  it('collects the smuggler faction-modifier drawback into resolvedRelations (F-80d5ef70)', () => {
    const r = validateBuild(validBuildWithDiscipline, testCatalog, testRuleset);
    expect(r.ok).toBe(true);
    expect(r.resolvedRelations.guard).toBe(-10);
  });

  it('folds background.factionModifiers into resolvedRelations (F-80d5ef70)', () => {
    const catalog = structuredClone(testCatalog);
    const noble = catalog.backgrounds.find((b) => b.id === 'noble');
    if (!noble) throw new Error('fixture background missing');
    noble.factionModifiers = { court: 5 };
    const r = validateBuild(validBuildWithDiscipline, catalog, testRuleset);
    expect(r.ok).toBe(true);
    expect(r.resolvedRelations.guard).toBe(-10);
    expect(r.resolvedRelations.court).toBe(5);
  });

  it('resolves cross-discipline title', () => {
    const r = validateBuild(validBuildWithDiscipline, testCatalog, testRuleset);
    expect(r.resolvedTitle).toBe('Relic Runner');
  });

  it('reports entanglement warnings', () => {
    const r = validateBuild(validBuildWithDiscipline, testCatalog, testRuleset);
    expect(r.warnings.length).toBeGreaterThan(0);
    expect(r.warnings[0]).toMatch(/Entanglement/);
    expect(r.resolvedTags).toContain('wanted');
  });

  it('collects tags from archetype, background, traits, discipline', () => {
    const r = validateBuild(validBuildWithDiscipline, testCatalog, testRuleset);
    expect(r.resolvedTags).toContain('player');
    expect(r.resolvedTags).toContain('arcane');    // archetype
    expect(r.resolvedTags).toContain('noble');     // background
    expect(r.resolvedTags).toContain('curse-touched');  // trait
    expect(r.resolvedTags).toContain('relic-runner');    // title
  });

  it('clamps stats to ruleset bounds', () => {
    const maxedBuild = {
      ...validBuild,
      statAllocations: { str: 3 },
      traitIds: ['cursed'],
    };
    const r = validateBuild(maxedBuild, testCatalog, testRuleset);
    // warrior str 6 + military str +1 + alloc 3 = 10 (max)
    expect(r.finalStats.str).toBe(10);
    // warrior wis 2 + military wis -1 + cursed wis -1 = 0, clamped to min 1
    expect(r.finalStats.wis).toBe(1);
  });

  it('rejects prototype keys in statAllocations (F-36360aaa)', () => {
    const bad = {
      ...validBuild,
      statAllocations: { toString: 1 },
    };
    const r = validateBuild(bad, testCatalog, testRuleset);
    expect(r.ok).toBe(false);
    expect(r.errors).toContain('Cannot allocate to unknown stat: toString');
    expect(typeof r.finalStats.toString).not.toBe('string');
  });

  it('clamps entanglement stat/resource effects and keeps maxHp in sync with hp (F-48f1bbda)', () => {
    const catalogWithEntanglement = {
      ...testCatalog,
      entanglements: [
        {
          id: 'ent-1',
          archetypeId: validBuildWithDiscipline.archetypeId,
          disciplineId: validBuildWithDiscipline.disciplineId!,
          description: 'Drains health and wisdom',
          effects: [
            { type: 'stat-modifier' as const, stat: 'wis', amount: -50 },
            { type: 'resource-modifier' as const, resource: 'hp', amount: -5 },
          ],
        },
      ],
    };
    const r = validateBuild(validBuildWithDiscipline, catalogWithEntanglement, testRuleset);
    expect(r.ok).toBe(true);
    expect(r.finalStats.wis).toBe(1); // clamped to ruleset min 1
    expect(r.finalResources.maxHp).toBe(r.finalResources.hp);
  });

  it('F-7f3ecf4d: handles non-string name and ignores non-finite or prototype-key trait effects', () => {
    const nonStringName = { ...validBuild, name: 123 as unknown as string };
    const r1 = validateBuild(nonStringName, testCatalog, testRuleset);
    expect(r1.ok).toBe(false);
    expect(r1.errors).toContain('Character name is required');

    const badTraitCatalog = {
      ...testCatalog,
      traits: [
        ...testCatalog.traits,
        {
          id: 'glitch-trait',
          name: 'Glitch',
          description: 'Malformed effects',
          category: 'perk' as const,
          effects: [
            { type: 'stat-modifier' as const, stat: 'str', amount: Number.NaN },
            { type: 'stat-modifier' as const, stat: 'toString', amount: 5 },
            { type: 'resource-modifier' as const, resource: 'hp', amount: Number.POSITIVE_INFINITY },
            { type: 'faction-modifier' as const, faction: 'guild', amount: Number.NaN },
            { type: 'faction-modifier' as const, faction: '__proto__', amount: 10 },
          ],
        },
      ],
    };
    const r2 = validateBuild(
      { ...validBuild, traitIds: ['cursed', 'glitch-trait'] },
      badTraitCatalog,
      testRuleset,
    );
    expect(r2.ok).toBe(true);
    expect(Number.isFinite(r2.finalStats.str)).toBe(true);
    expect(Number.isFinite(r2.finalResources.hp)).toBe(true);
    expect(r2.resolvedRelations.guild).toBeUndefined();
    expect(Object.hasOwn(r2.resolvedRelations, '__proto__')).toBe(false);
  });

  it('F-4e50bc6a: guards inline archetype/background catalog merges against prototype keys and non-finite numbers', () => {
    const baseArchetype = testCatalog.archetypes.find((a) => a.id === validBuild.archetypeId)!;
    const baseBackground = testCatalog.backgrounds.find((b) => b.id === validBuild.backgroundId)!;
    const pollutedArchetype = {
      ...baseArchetype,
      statPriorities: Object.assign(
        JSON.parse('{"__proto__":99,"constructor":99,"prototype":99,"str":6,"dex":4,"wis":2}') as Record<string, number>,
        { badStat: Number.NaN },
      ),
      resourceOverrides: Object.assign(
        JSON.parse('{"__proto__":50,"hp":25}') as Record<string, number>,
        { mana: Number.POSITIVE_INFINITY },
      ),
    };
    const pollutedBackground = {
      ...baseBackground,
      statModifiers: Object.assign(
        JSON.parse('{"__proto__":10,"toString":3,"str":1}') as Record<string, number>,
        { dex: Number.NaN },
      ),
      factionModifiers: Object.assign(
        JSON.parse('{"__proto__":20,"constructor":5,"toString":2,"guild":10}') as Record<string, number>,
        { rebels: Number.NEGATIVE_INFINITY },
      ),
    };
    const catalog = {
      ...testCatalog,
      archetypes: testCatalog.archetypes.map((a) => (a.id === validBuild.archetypeId ? pollutedArchetype : a)),
      backgrounds: testCatalog.backgrounds.map((b) => (b.id === validBuild.backgroundId ? pollutedBackground : b)),
    };

    const r = validateBuild(
      { ...validBuild, traitIds: ['cursed'], statAllocations: undefined },
      catalog,
      testRuleset,
    );
    expect(r.ok).toBe(true);
    expect(Object.hasOwn(r.finalStats, '__proto__')).toBe(false);
    expect(Object.hasOwn(r.finalStats, 'constructor')).toBe(false);
    expect(Object.hasOwn(r.finalStats, 'prototype')).toBe(false);
    expect(Object.hasOwn(r.finalStats, 'badStat')).toBe(false);
    expect(r.finalStats.str).toBe(7);
    expect(r.finalStats.dex).toBe(4);
    expect(r.finalStats.toString).toBe(3);
    expect(Object.hasOwn(r.finalResources, '__proto__')).toBe(false);
    expect(r.finalResources.hp).toBe(25);
    expect(r.finalResources.mana).toBe(10); // default preserved because Infinity override was skipped
    expect(Object.hasOwn(r.resolvedRelations, '__proto__')).toBe(false);
    expect(Object.hasOwn(r.resolvedRelations, 'constructor')).toBe(false);
    expect(r.resolvedRelations.guild).toBe(10);
    expect(r.resolvedRelations.toString).toBe(2);
    expect(r.resolvedRelations.rebels).toBeUndefined();
  });
});
