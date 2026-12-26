// character-builder.test.ts
//
// F-2c013eff (HIGH): buildCharacter() computed `validation` but never checked
// validation.ok/validation.errors before showing the "ready" summary and
// returning the build unconditionally on confirm. The single-pass trait
// selection step makes it easy to reach an actually-invalid build (missing
// required flaw, or two mutually incompatibleWith traits picked in the same
// batch, since getAvailableTraits only excludes traits blocked by ALREADY
// selected traits — and selectedTraitIds is still [] on the first offer).
// resolveEntity() re-validates and throws `Invalid build: ...` on an invalid
// build; that throw was uncaught by runGame()/main(), crashing the whole CLI
// right after a summary screen that implied everything was fine.
//
// Fix: after computing `validation`, if !validation.ok, print the errors and
// loop back (re-prompt) instead of showing the summary/confirm/returning. This
// makes it structurally impossible for buildCharacter() to hand back a build
// that fails validateBuild(build, catalog, ruleset).ok — the exact invariant
// that was untested (F-0850a894: character-builder.ts had zero coverage).
//
// CS-C-004 (Stage C) upgraded the RECOVERY: the Stage-A gate `continue`d the
// whole wizard — back to name entry, every answer discarded ("maximally
// punishing"). Bad trait batches are now caught IN the trait step (flaw
// minimum + incompatible pairs, phrased as the real rules) and re-prompt just
// that step; the end-of-wizard gate remains as a backstop that also returns
// to the trait step with name/archetype/background preserved. The invariant
// tests below therefore assert promptText was called ONCE on a trait retry.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { RulesetDefinition } from '@ai-rpg-engine/core';
import type { BuildCatalog } from '@ai-rpg-engine/character-creation';
import { validateBuild } from '@ai-rpg-engine/character-creation';

vi.mock('./prompts.js', () => ({
  promptText: vi.fn(),
  promptMenu: vi.fn(),
  promptMultiSelect: vi.fn(),
  promptOptionalMenu: vi.fn(),
  promptConfirm: vi.fn(),
}));

import { buildCharacter } from './character-builder.js';
import * as prompts from './prompts.js';

const mockPromptText = vi.mocked(prompts.promptText);
const mockPromptMenu = vi.mocked(prompts.promptMenu);
const mockPromptMultiSelect = vi.mocked(prompts.promptMultiSelect);
const mockPromptOptionalMenu = vi.mocked(prompts.promptOptionalMenu);
const mockPromptConfirm = vi.mocked(prompts.promptConfirm);

const ruleset: RulesetDefinition = {
  id: 'test-ruleset',
  name: 'Test Ruleset',
  version: '1.0.0',
  stats: [
    { id: 'str', name: 'Strength', min: 1, max: 10, default: 3 },
    { id: 'dex', name: 'Dexterity', min: 1, max: 10, default: 3 },
  ],
  resources: [{ id: 'hp', name: 'HP', min: 0, max: 50, default: 20 }],
  verbs: [{ id: 'attack', name: 'Attack', tags: ['combat'], description: 'Attack a target' }],
  formulas: [],
  defaultModules: [],
  progressionModels: [],
};

/**
 * Trait shape mirrors the finding exactly: `brave` (perk) and `reckless`
 * (flaw) declare each other incompatible, and both are offered in the SAME
 * batch since selectedTraitIds is [] on the first (only) offer. `lucky` is a
 * flaw with no incompatibilities — the "safe" pick used to reach a valid
 * build. Item order in the interactive prompt is perks-then-flaws, so with
 * these three traits the prompt list is [brave, reckless, lucky] -> indices
 * 0, 1, 2 respectively (asserted by the "offers traits" test below).
 */
function makeCatalog(overrides: Partial<BuildCatalog> = {}): BuildCatalog {
  return {
    packId: 'test-pack',
    statBudget: 0,
    maxTraits: 3,
    requiredFlaws: 1,
    archetypes: [
      {
        id: 'fighter',
        name: 'Fighter',
        description: 'Melee combatant',
        statPriorities: { str: 5, dex: 2 },
        startingTags: [],
        progressionTreeId: 'fighter-tree',
      },
    ],
    backgrounds: [
      {
        id: 'wanderer',
        name: 'Wanderer',
        description: 'Roams the land',
        statModifiers: {},
        startingTags: [],
      },
    ],
    traits: [
      {
        id: 'brave',
        name: 'Brave',
        description: 'Fearless in battle',
        category: 'perk',
        effects: [],
        incompatibleWith: ['reckless'],
      },
      {
        id: 'reckless',
        name: 'Reckless',
        description: 'Acts before thinking',
        category: 'flaw',
        effects: [],
        incompatibleWith: ['brave'],
      },
      {
        id: 'lucky',
        name: 'Lucky',
        description: 'Fortune favors them',
        category: 'flaw',
        effects: [],
      },
    ],
    disciplines: [],
    crossTitles: [],
    entanglements: [],
    ...overrides,
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  // Only one archetype/background in the fixture catalog, so index 0 is
  // always the only valid choice; stable across every retry/attempt.
  mockPromptText.mockResolvedValue('Hero');
  mockPromptMenu.mockResolvedValue(0);
  mockPromptOptionalMenu.mockResolvedValue(-1);
});

/** Collect every string logged to console.log across the whole run. */
function loggedLines(): string[] {
  return (console.log as unknown as { mock: { calls: unknown[][] } }).mock.calls.map((c) =>
    String(c[0] ?? ''),
  );
}

describe('buildCharacter — trait offer shape (pins the exploit precondition)', () => {
  it('offers brave (perk) and reckless (flaw) in the same batch at indices 0 and 1, lucky at 2', async () => {
    const catalog = makeCatalog();
    mockPromptMultiSelect.mockResolvedValueOnce([2]); // pick lucky only -> valid first try
    mockPromptConfirm.mockResolvedValueOnce(true);

    await buildCharacter(catalog, ruleset);

    const [items] = mockPromptMultiSelect.mock.calls[0];
    expect(items.map((i) => i.label)).toEqual(['Brave', 'Reckless (flaw)', 'Lucky (flaw)']);
  });

  it('passes Perks/Flaws groups into the numbered list, never stacked empty headers (F-3414d208)', async () => {
    const catalog = makeCatalog();
    mockPromptMultiSelect.mockResolvedValueOnce([2]);
    mockPromptConfirm.mockResolvedValueOnce(true);

    await buildCharacter(catalog, ruleset);

    const [items] = mockPromptMultiSelect.mock.calls[0] as [{ label: string; group?: string }[]];
    expect(items.map((i) => i.group)).toEqual(['Perks', 'Flaws', 'Flaws']);
    const lines = loggedLines();
    const stacked = lines.some((l, i) => l.includes('[Perks]') && (lines[i + 1] ?? '').includes('[Flaws]'));
    expect(stacked).toBe(false);
  });
});

describe('buildCharacter — F-2c013eff: never returns an invalid build, never throws', () => {
  it('missing required flaw: re-prompts the TRAIT step (name is NOT re-asked), and does not show the confirm screen for the bad attempt', async () => {
    const catalog = makeCatalog();

    // Attempt 1: pick only the perk (index 0 = brave) -> 0 flaws, requiredFlaws=1 -> invalid.
    // Attempt 2: pick the safe flaw (index 2 = lucky) -> valid.
    mockPromptMultiSelect.mockResolvedValueOnce([0]).mockResolvedValueOnce([2]);
    mockPromptConfirm.mockResolvedValue(true);

    const result = await buildCharacter(catalog, ruleset);

    // Never crashes, never returns garbage: the returned build is valid.
    expect(validateBuild(result, catalog, ruleset).ok).toBe(true);
    expect(result.traitIds).toEqual(['lucky']);

    // It actually retried (proves the gate looped rather than silently
    // upgrading/dropping the bad pick).
    expect(mockPromptMultiSelect).toHaveBeenCalledTimes(2);

    // CS-C-004: the retry starts at the TRAIT step. Name entry and the
    // archetype/background menus must NOT run again (Stage A restarted the
    // whole wizard from name entry here).
    expect(mockPromptText).toHaveBeenCalledTimes(1);
    expect(mockPromptMenu).toHaveBeenCalledTimes(2); // archetype + background, once each

    // The "ready to play" confirm screen must never have been shown for the
    // invalid attempt — only once, for the valid retry.
    expect(mockPromptConfirm).toHaveBeenCalledTimes(1);

    // The error states the REAL rule, at the step where it can be fixed.
    const lines = loggedLines();
    expect(lines.some((l) => l.includes('Pick at least 1 flaw'))).toBe(true);
  });

  it('incompatible pair picked in the same batch: re-prompts the TRAIT step, and does not show the confirm screen for the bad attempt', async () => {
    const catalog = makeCatalog();

    // Attempt 1: pick brave (0) AND reckless (1) together -> mutually
    // incompatible, both offered in the same batch (selectedTraitIds is [] at
    // filter time). Attempt 2: pick the safe flaw only.
    mockPromptMultiSelect.mockResolvedValueOnce([0, 1]).mockResolvedValueOnce([2]);
    mockPromptConfirm.mockResolvedValue(true);

    const result = await buildCharacter(catalog, ruleset);

    expect(validateBuild(result, catalog, ruleset).ok).toBe(true);
    expect(result.traitIds).toEqual(['lucky']);
    expect(mockPromptMultiSelect).toHaveBeenCalledTimes(2);
    expect(mockPromptText).toHaveBeenCalledTimes(1); // CS-C-004: no wizard restart
    expect(mockPromptConfirm).toHaveBeenCalledTimes(1);

    // Both trait names and the remedy are stated.
    const lines = loggedLines();
    expect(lines.some((l) => l.includes('Brave and Reckless are incompatible'))).toBe(true);
  });

  it('never throws across two consecutive invalid attempts before recovering', async () => {
    const catalog = makeCatalog();

    // Two bad attempts in a row (missing flaw, then incompatible pair), then a
    // good one. resolveEntity's `throw new Error('Invalid build: ...')` must
    // never be reachable from buildCharacter's own return value, no matter how
    // many bad attempts precede the good one.
    mockPromptMultiSelect
      .mockResolvedValueOnce([0]) // missing flaw
      .mockResolvedValueOnce([0, 1]) // incompatible pair
      .mockResolvedValueOnce([2]); // valid
    mockPromptConfirm.mockResolvedValue(true);

    const result = await buildCharacter(catalog, ruleset);

    expect(validateBuild(result, catalog, ruleset).ok).toBe(true);
    expect(mockPromptMultiSelect).toHaveBeenCalledTimes(3);
    // Both retries stayed at the trait step — one name entry for the session.
    expect(mockPromptText).toHaveBeenCalledTimes(1);
    // The confirm ("ready to play") screen must only ever appear once, for
    // the one attempt that was actually valid.
    expect(mockPromptConfirm).toHaveBeenCalledTimes(1);
  });
});

// CS-C-004 — the trait step must state the REAL rule, not just a selection
// count. The visible constraint used to be "select 1-3 items" (min = 1 of
// ANYTHING) while the actual rule was "at least 1 FLAW"; a player could
// satisfy the count with a single perk, invest in discipline + stat
// allocation, and only then learn the build was doomed.
describe('buildCharacter — CS-C-004: trait-step constraint states the real rule', () => {
  it('passes a flaw-rule hint into the trait multi-select', async () => {
    const catalog = makeCatalog();
    mockPromptMultiSelect.mockResolvedValueOnce([2]);
    mockPromptConfirm.mockResolvedValueOnce(true);

    await buildCharacter(catalog, ruleset);

    expect(mockPromptMultiSelect).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ hint: expect.stringContaining('at least 1 flaw') }),
    );
  });

  it('omits the hint when the catalog requires no flaws (no false rule stated)', async () => {
    const catalog = makeCatalog({ requiredFlaws: 0 });
    mockPromptMultiSelect.mockResolvedValueOnce([0]); // a lone perk is now valid
    mockPromptConfirm.mockResolvedValueOnce(true);

    const result = await buildCharacter(catalog, ruleset);

    expect(validateBuild(result, catalog, ruleset).ok).toBe(true);
    expect(result.traitIds).toEqual(['brave']);
    const [, opts] = mockPromptMultiSelect.mock.calls[0];
    expect(opts?.hint).toBeUndefined();
  });
});

// F-2ae7c051: the retry gate above (F-2c013eff) `continue`s on ANY validation
// failure — a strict improvement for every satisfiable catalog, but for a
// HYPOTHETICALLY unsatisfiable one (requiredFlaws exceeding the pack's actual
// flaw traits, or every flaw mutually incompatible) every possible selection
// re-fails forever: the player is trapped in a silent, structurally
// un-winnable retry loop instead of getting a diagnosable failure. The
// catalog must be checked for self-consistency BEFORE the loop, failing loud
// with a structured [CATALOG_UNSATISFIABLE] error naming the defect.
describe('buildCharacter — F-2ae7c051: unsatisfiable catalog fails loud up front, never loops', () => {
  it('rejects a catalog demanding more flaws than it defines, before any prompting', async () => {
    const catalog = makeCatalog({
      requiredFlaws: 2,
      traits: [
        { id: 'brave', name: 'Brave', description: 'Fearless', category: 'perk', effects: [] },
        { id: 'lucky', name: 'Lucky', description: 'Fortunate', category: 'flaw', effects: [] },
      ],
    });

    await expect(buildCharacter(catalog, ruleset)).rejects.toThrow('[CATALOG_UNSATISFIABLE]');
    // Failed at the gate — the player was never dragged into the doomed flow.
    expect(mockPromptText).not.toHaveBeenCalled();
    expect(mockPromptMultiSelect).not.toHaveBeenCalled();
  });

  it('rejects a catalog whose two required flaws are mutually incompatible', async () => {
    const catalog = makeCatalog({
      requiredFlaws: 2,
      traits: [
        { id: 'grim', name: 'Grim', description: 'Never smiles', category: 'flaw', effects: [], incompatibleWith: ['dour'] },
        { id: 'dour', name: 'Dour', description: 'Never laughs', category: 'flaw', effects: [], incompatibleWith: ['grim'] },
      ],
    });

    await expect(buildCharacter(catalog, ruleset)).rejects.toThrow('[CATALOG_UNSATISFIABLE]');
    expect(mockPromptText).not.toHaveBeenCalled();
  });

  it('control — the standard satisfiable fixture still passes the gate and completes', async () => {
    const catalog = makeCatalog();
    mockPromptMultiSelect.mockResolvedValueOnce([2]);
    mockPromptConfirm.mockResolvedValueOnce(true);

    const result = await buildCharacter(catalog, ruleset);
    expect(validateBuild(result, catalog, ruleset).ok).toBe(true);
  });
});

// F-d17afbec: content-schema's validateBuildCatalog (the F-2ae7c051 gate
// above) checks requiredFlaws/maxTraits/traits only — it has no opinion on
// archetypes/backgrounds. An empty either array used to sail past that gate
// and reach promptMenu(items=[]), which asks forever for "a number between 1
// and 0": the exact unwinnable-hang defect class F-2ae7c051 closes, for a
// field that gate doesn't cover.
describe('buildCharacter — F-d17afbec: empty archetypes/backgrounds fails loud, never reaches promptMenu([])', () => {
  it('rejects a catalog with zero archetypes, before any prompting (RED-PROOF: fails pre-fix)', async () => {
    const catalog = makeCatalog({ archetypes: [] });

    await expect(buildCharacter(catalog, ruleset)).rejects.toThrow('[CATALOG_UNSATISFIABLE]');
    await expect(buildCharacter(catalog, ruleset)).rejects.toThrow(/archetypes/);
    // Failed at the gate — promptMenu(items=[]) (the unwinnable hang) never ran.
    expect(mockPromptText).not.toHaveBeenCalled();
    expect(mockPromptMenu).not.toHaveBeenCalled();
  });

  it('rejects a catalog with zero backgrounds, before any prompting (RED-PROOF: fails pre-fix)', async () => {
    const catalog = makeCatalog({ backgrounds: [] });

    await expect(buildCharacter(catalog, ruleset)).rejects.toThrow('[CATALOG_UNSATISFIABLE]');
    await expect(buildCharacter(catalog, ruleset)).rejects.toThrow(/backgrounds/);
    expect(mockPromptText).not.toHaveBeenCalled();
    expect(mockPromptMenu).not.toHaveBeenCalled();
  });

  it('rejects a catalog with BOTH empty, naming both fields in one error', async () => {
    const catalog = makeCatalog({ archetypes: [], backgrounds: [] });

    await expect(buildCharacter(catalog, ruleset)).rejects.toThrow(/archetypes/);
    await expect(buildCharacter(catalog, ruleset)).rejects.toThrow(/backgrounds/);
  });

  it('control — the standard fixture (non-empty archetypes/backgrounds) still passes the gate and completes', async () => {
    const catalog = makeCatalog();
    mockPromptMultiSelect.mockResolvedValueOnce([2]);
    mockPromptConfirm.mockResolvedValueOnce(true);

    const result = await buildCharacter(catalog, ruleset);
    expect(validateBuild(result, catalog, ruleset).ok).toBe(true);
  });
});

describe('buildCharacter — baseline coverage (F-0850a894: previously zero test coverage)', () => {
  it('returns a valid build immediately on a clean single-pass run', async () => {
    const catalog = makeCatalog();
    mockPromptMultiSelect.mockResolvedValueOnce([2]); // lucky: satisfies requiredFlaws=1
    mockPromptConfirm.mockResolvedValueOnce(true);

    const result = await buildCharacter(catalog, ruleset);

    expect(result.name).toBe('Hero');
    expect(result.archetypeId).toBe('fighter');
    expect(result.backgroundId).toBe('wanderer');
    expect(result.traitIds).toEqual(['lucky']);
    expect(result.disciplineId).toBeUndefined();
    expect(validateBuild(result, catalog, ruleset).ok).toBe(true);

    expect(mockPromptText).toHaveBeenCalledTimes(1);
    expect(mockPromptConfirm).toHaveBeenCalledTimes(1);
    // No disciplines in this catalog -> optional menu must never be shown.
    expect(mockPromptOptionalMenu).not.toHaveBeenCalled();
  });

  it('declining the confirm screen on a VALID build restarts character creation (pre-existing behavior, now covered)', async () => {
    const catalog = makeCatalog();
    mockPromptMultiSelect.mockResolvedValueOnce([2]).mockResolvedValueOnce([2]);
    mockPromptConfirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);

    const result = await buildCharacter(catalog, ruleset);

    expect(validateBuild(result, catalog, ruleset).ok).toBe(true);
    expect(mockPromptConfirm).toHaveBeenCalledTimes(2);
    expect(mockPromptText).toHaveBeenCalledTimes(2);
    const lines = loggedLines();
    expect(lines.some((l) => l.includes('Starting over'))).toBe(true);
  });

  it('exercises discipline selection and stat-point allocation', async () => {
    const catalog = makeCatalog({
      statBudget: 2,
      disciplines: [
        {
          id: 'duelist',
          name: 'Duelist',
          description: 'Master of blades',
          grantedVerb: 'attack',
          passive: { type: 'stat-modifier', stat: 'dex', amount: 1 },
          drawback: { type: 'resource-modifier', resource: 'hp', amount: -2 },
        },
      ],
    });
    mockPromptMultiSelect.mockResolvedValueOnce([2]); // lucky
    mockPromptOptionalMenu.mockResolvedValueOnce(0); // pick the duelist discipline
    mockPromptMenu
      .mockResolvedValueOnce(0) // archetype
      .mockResolvedValueOnce(0) // background
      .mockResolvedValueOnce(0) // stat point 1 -> str
      .mockResolvedValueOnce(1); // stat point 2 -> dex
    mockPromptConfirm.mockResolvedValueOnce(true);

    const result = await buildCharacter(catalog, ruleset);

    expect(result.disciplineId).toBe('duelist');
    expect(result.statAllocations).toEqual({ str: 1, dex: 1 });
    expect(validateBuild(result, catalog, ruleset).ok).toBe(true);
  });

  it('F-f2f35644: summary frame rule, title clipping, and wrapped lines match narrow interactive TTY width', async () => {
    const origIsTTY = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
    const origColumns = Object.getOwnPropertyDescriptor(process.stdout, 'columns');
    const origAscii = process.env.ASCII_ONLY;
    process.env.ASCII_ONLY = '1';
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
    Object.defineProperty(process.stdout, 'columns', { value: 36, configurable: true });
    try {
      const catalog = makeCatalog();
      mockPromptText.mockResolvedValueOnce('A Very Long Hero Name That Exceeds Narrow Terminal Width');
      mockPromptMultiSelect.mockResolvedValueOnce([2]); // lucky
      mockPromptConfirm.mockResolvedValueOnce(true);

      await buildCharacter(catalog, ruleset);

      const lines = loggedLines().flatMap((l) => l.split('\n'));
      const ruleIdx = lines.findIndex((l) => l === '-'.repeat(36));
      expect(ruleIdx).toBeGreaterThanOrEqual(0);
      const closeIdx = lines.findIndex((l, i) => i > ruleIdx && l === '-'.repeat(36));
      expect(closeIdx).toBeGreaterThan(ruleIdx);
      for (const frameLine of lines.slice(ruleIdx, closeIdx + 1)) {
        expect(frameLine.length).toBeLessThanOrEqual(36);
      }
    } finally {
      if (origIsTTY) Object.defineProperty(process.stdout, 'isTTY', origIsTTY);
      else delete (process.stdout as { isTTY?: boolean }).isTTY;
      if (origColumns) Object.defineProperty(process.stdout, 'columns', origColumns);
      else delete (process.stdout as { columns?: number }).columns;
      if (origAscii === undefined) delete process.env.ASCII_ONLY;
      else process.env.ASCII_ONLY = origAscii;
    }
  });
});
