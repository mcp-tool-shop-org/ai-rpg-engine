// Pack quality rubric — validates a pack against the full catalog

import { sanitizeDiagnosticText } from '@ai-rpg-engine/content-schema/browser';
import type { PackEntry, RubricCheck, RubricResult } from './types.js';

const BASE_VERBS = new Set(['move', 'inspect', 'attack', 'use', 'speak', 'choose']);

function otherPackLabel(pack: PackEntry): string {
  const id = pack?.meta?.id;
  return typeof id === 'string' && id.trim().length > 0 ? sanitizeDiagnosticText(id) : '(unnamed pack)';
}

function recordIds(raw: unknown): { ids: string[]; missing: boolean } {
  if (!Array.isArray(raw)) return { ids: [], missing: true };
  const ids: string[] = [];
  for (const item of raw) {
    if (item === null || item === undefined) continue;
    if (typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string') {
      ids.push((item as { id: string }).id);
    }
  }
  return { ids, missing: false };
}

function stringArray(raw: unknown): { values: string[]; missing: boolean } {
  if (!Array.isArray(raw)) return { values: [], missing: true };
  return { values: raw.filter((v): v is string => typeof v === 'string'), missing: false };
}

export function validatePackRubric(
  pack: PackEntry,
  // Defaults to [pack] so a one-arg call cannot throw on allPacks.filter.
  allPacks: PackEntry[] = [pack],
): RubricResult {
  if (pack === null || typeof pack !== 'object') {
    return { packId: '', ok: false, checks: [], score: 0, hardScore: 0 };
  }
  const catalog = Array.isArray(allPacks) ? allPacks : [pack];
  const packId = typeof pack.meta?.id === 'string' ? pack.meta.id : '';
  const others = catalog.filter((p) => p !== pack && (packId.length === 0 || p?.meta?.id !== packId));
  const checks: RubricCheck[] = [];

  checks.push(checkDistinctVerbs(pack, others));
  checks.push(checkDistinctResourcePressure(pack));
  checks.push(checkDistinctFactionTopology(pack));
  checks.push(checkDistinctPresentationRule(pack, others));
  checks.push(checkDistinctAudioPalette(pack));
  checks.push(checkDistinctFailureMode(pack, others));
  checks.push(checkDistinctNarrativeFantasy(pack, others));

  const score = checks.filter((c) => c.passed).length;
  // F-8c626575: exclude soft/always-pass checks from the pass threshold so a
  // soft check cannot inflate `ok`. Hard threshold is 4 of 6 real dimensions
  // (matching the live 12-starter catalog floor without counting soft checks).
  const hardScore = checks.filter((c) => !c.soft && c.passed).length;
  const verbs = recordIds(pack.ruleset?.verbs);
  const resources = recordIds(pack.ruleset?.resources);
  const structuralGap = verbs.missing || resources.missing;
  return {
    packId,
    ok: hardScore >= 4 && !structuralGap,
    checks,
    score,
    hardScore,
  };
}

function checkDistinctVerbs(pack: PackEntry, others: PackEntry[]): RubricCheck {
  const own = recordIds(pack.ruleset?.verbs);
  if (own.missing) {
    return {
      dimension: 'distinct-verbs',
      passed: false,
      detail:
        'pack.ruleset.verbs is missing or not an array — set ruleset.verbs to an array of { id } records (null elements are skipped). A missing verbs list cannot prove distinct-verbs.',
    };
  }
  const packVerbs = own.ids;
  const nonBaseVerbs = packVerbs.filter((v) => !BASE_VERBS.has(v));
  const otherVerbSets = others.map((o) => new Set(recordIds(o?.ruleset?.verbs).ids));
  // "Distinct" means distinct across the catalog: at least one non-base verb
  // that no other pack declares. Existence alone is not distinctness.
  const trulyUnique = nonBaseVerbs.filter((v) =>
    otherVerbSets.every((set) => !set.has(v)),
  );

  const safeNonBase = nonBaseVerbs.map((v) => sanitizeDiagnosticText(v));
  const safeTrulyUnique = trulyUnique.map((v) => sanitizeDiagnosticText(v));
  let detail: string;
  if (trulyUnique.length >= 1) {
    detail = `${nonBaseVerbs.length} non-base verb(s): ${safeNonBase.join(', ')}. ` +
      `${trulyUnique.length} unique across catalog: ${safeTrulyUnique.join(', ')}`;
  } else if (nonBaseVerbs.length >= 1) {
    const sharedWith = [
      ...new Set(
        others
          .filter((o, idx) => nonBaseVerbs.some((v) => otherVerbSets[idx].has(v)))
          .map(otherPackLabel),
      ),
    ];
    const suffix = sharedWith.length > 0 ? ` (${sharedWith.join(', ')})` : '';
    detail = `${nonBaseVerbs.length} non-base verb(s) (${safeNonBase.join(', ')}) but all are shared with other packs${suffix}`;
  } else {
    detail = 'No verbs beyond base set';
  }

  return {
    dimension: 'distinct-verbs',
    passed: trulyUnique.length >= 1,
    detail,
  };
}

function checkDistinctResourcePressure(pack: PackEntry): RubricCheck {
  const own = recordIds(pack.ruleset?.resources);
  if (own.missing) {
    return {
      dimension: 'distinct-resource-pressure',
      passed: false,
      detail:
        'pack.ruleset.resources is missing or not an array — set ruleset.resources to an array of { id } records (null elements are skipped).',
    };
  }
  const nonHp = own.ids.filter((id) => id !== 'hp');

  const safeNonHp = nonHp.map((id) => sanitizeDiagnosticText(id));
  return {
    dimension: 'distinct-resource-pressure',
    passed: nonHp.length >= 1,
    detail: nonHp.length >= 1
      ? `Non-HP resources: ${safeNonHp.join(', ')}`
      : 'Only HP resource defined',
  };
}

function checkDistinctFactionTopology(pack: PackEntry): RubricCheck {
  // Inspect the pack's actual district topology: the dimension passes iff at
  // least one declared district is controlled by a faction (F-b2f07f86, F-643f9b98).
  if (pack.districts !== undefined && !Array.isArray(pack.districts)) {
    return {
      dimension: 'distinct-faction-topology',
      passed: false,
      detail:
        'pack.districts must be an array of { id, controllingFaction } records — set districts to an array or omit it.',
    };
  }
  const districts = pack.districts ?? [];
  const controlled = districts.filter(
    (d): d is { id: string; controllingFaction: string } =>
      d !== null &&
      typeof d === 'object' &&
      !Array.isArray(d) &&
      typeof d.controllingFaction === 'string' &&
      d.controllingFaction.length > 0,
  );
  const factions = [...new Set(controlled.map((d) => d.controllingFaction))];
  const safeFactions = factions.map((f) => sanitizeDiagnosticText(f));
  const passed = controlled.length >= 1;

  let detail: string;
  if (passed) {
    detail = `${districts.length} district(s), ${controlled.length} faction-controlled ` +
      `(factions: ${safeFactions.join(', ')})`;
  } else if (districts.length >= 1) {
    detail = `${districts.length} district(s) declared but none has a controllingFaction`;
  } else {
    detail = 'No district topology declared';
  }

  return {
    dimension: 'distinct-faction-topology',
    passed,
    detail,
  };
}

function checkDistinctPresentationRule(pack: PackEntry, others: PackEntry[]): RubricCheck {
  const own = stringArray(pack.meta?.tones);
  if (own.missing) {
    return {
      dimension: 'distinct-presentation-rule',
      passed: false,
      detail:
        "pack.meta.tones is missing or not an array — set meta.tones to an array of tone strings, e.g. ['dark'].",
    };
  }
  if (own.values.length === 0) {
    return {
      dimension: 'distinct-presentation-rule',
      passed: false,
      detail: "No tones declared — set meta.tones to at least one tone string, e.g. ['dark'].",
    };
  }
  const packTones = new Set(own.values);
  const colliding = others.filter((o) => {
    const oTones = new Set(stringArray(o?.meta?.tones).values);
    return packTones.size === oTones.size && [...packTones].every((t) => oTones.has(t));
  });
  const isDuplicate = colliding.length > 0;
  const toneList = [...packTones].map((t) => sanitizeDiagnosticText(t)).join(', ');
  const collidingIds = [...new Set(colliding.map(otherPackLabel))];

  return {
    dimension: 'distinct-presentation-rule',
    passed: !isDuplicate,
    detail: isDuplicate
      ? `Tone set [${toneList}] is identical to another pack (${collidingIds.join(', ')})`
      : `Tones: ${toneList}`,
  };
}

function checkDistinctAudioPalette(pack: PackEntry): RubricCheck {
  const tags = Array.isArray(pack.meta?.tags) ? pack.meta.tags : [];
  const hasAudio = tags.some((t) => typeof t === 'string' && t.includes('audio')) ||
    pack.manifest?.audioProfile !== undefined;

  return {
    dimension: 'distinct-audio-palette',
    passed: true,
    soft: true,
    detail: hasAudio
      ? 'Audio profile defined'
      : 'No audio profile (soft check — excluded from hardScore)',
  };
}

function checkDistinctFailureMode(pack: PackEntry, others: PackEntry[]): RubricCheck {
  const own = recordIds(pack.ruleset?.resources);
  if (own.missing) {
    return {
      dimension: 'distinct-failure-mode',
      passed: false,
      detail:
        'pack.ruleset.resources is missing or not an array — set ruleset.resources to an array of { id } records (null elements are skipped).',
    };
  }
  const failureIds = own.ids.filter((id) => id !== 'hp' && id !== 'stamina');
  // "Distinct" means distinct across the catalog: at least one failure-pressure
  // resource no other pack declares. A shared pressure resource is a shared
  // failure mode, not a distinct one.
  const otherFailureSets = others.map(
    (o) => new Set(recordIds(o?.ruleset?.resources).ids.filter((id) => id !== 'hp' && id !== 'stamina')),
  );
  const trulyUnique = failureIds.filter((id) =>
    otherFailureSets.every((set) => !set.has(id)),
  );

  const safeFailureIds = failureIds.map((id) => sanitizeDiagnosticText(id));
  const safeTrulyUnique = trulyUnique.map((id) => sanitizeDiagnosticText(id));
  let detail: string;
  if (trulyUnique.length >= 1) {
    detail = `Unique pressure resource(s) across catalog: ${safeTrulyUnique.join(', ')}`;
  } else if (failureIds.length >= 1) {
    const sharedWith = [
      ...new Set(
        others
          .filter((o, idx) => failureIds.some((id) => otherFailureSets[idx].has(id)))
          .map(otherPackLabel),
      ),
    ];
    const suffix = sharedWith.length > 0 ? ` (${sharedWith.join(', ')})` : '';
    detail = `Pressure resource(s) (${safeFailureIds.join(', ')}) all shared with other packs${suffix}`;
  } else {
    detail = 'No distinct failure pressure beyond HP/stamina';
  }

  return {
    dimension: 'distinct-failure-mode',
    passed: trulyUnique.length >= 1,
    detail,
  };
}

function canonicalGenreKey(genres: readonly string[]): string {
  return JSON.stringify([...new Set(genres)].sort());
}

function checkDistinctNarrativeFantasy(pack: PackEntry, others: PackEntry[]): RubricCheck {
  const own = stringArray(pack.meta?.genres);
  if (own.missing) {
    return {
      dimension: 'distinct-narrative-fantasy',
      passed: false,
      detail:
        "pack.meta.genres is missing or not an array — set meta.genres to an array of genre strings, e.g. ['fantasy'].",
    };
  }
  if (own.values.length === 0) {
    return {
      dimension: 'distinct-narrative-fantasy',
      passed: false,
      detail: "No genres declared — set meta.genres to at least one genre string, e.g. ['fantasy'].",
    };
  }
  const uniqueGenres = [...new Set(own.values)].sort();
  const genreKey = canonicalGenreKey(uniqueGenres);
  const displayGenres = uniqueGenres.map((g) => sanitizeDiagnosticText(g)).join('+');
  const colliding = others.filter(
    (o) => canonicalGenreKey(stringArray(o?.meta?.genres).values) === genreKey,
  );
  const isDuplicate = colliding.length > 0;
  const collidingIds = [...new Set(colliding.map(otherPackLabel))];

  return {
    dimension: 'distinct-narrative-fantasy',
    passed: !isDuplicate,
    detail: isDuplicate
      ? `Genre combination "${displayGenres}" duplicates another pack (${collidingIds.join(', ')})`
      : `Genre combination: ${displayGenres}`,
  };
}
