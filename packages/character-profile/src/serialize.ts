// Profile serialization — save/load to JSON

import type { ItemChronicleEvent } from '@ai-rpg-engine/equipment';
import { EQUIPMENT_SLOTS } from '@ai-rpg-engine/equipment';
import type { CharacterProfile } from './types.js';
import { PROFILE_VERSION } from './types.js';

const FORBIDDEN_CUSTOM_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const EQUIPMENT_SLOT_SET: ReadonlySet<string> = new Set(EQUIPMENT_SLOTS);

function describeValue(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined (missing)';
  if (Array.isArray(value)) return 'an array';
  if (typeof value === 'number' && !Number.isFinite(value)) {
    return `non-finite number (${String(value)})`;
  }
  return typeof value;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateFiniteNumberRecord(
  record: Record<string, unknown>,
  fieldPath: string,
  errors: string[],
): void {
  for (const [key, val] of Object.entries(record)) {
    if (typeof val !== 'number' || !Number.isFinite(val)) {
      errors.push(`Missing or invalid ${fieldPath}.${key}: expected a finite number (got ${describeValue(val)})`);
    }
  }
}

// All chronicle event kinds, typed exhaustively against equipment's
// ItemChronicleEvent (F-08afa14a): `Record<ItemChronicleEvent, true>` fails to
// compile if equipment ever adds, renames, or removes an event and this list
// drifts — the deserializer can never silently reject a newly-legal event or
// accept a removed one. (Type-only import: erased at runtime.)
const ITEM_CHRONICLE_EVENT_FLAGS: Record<ItemChronicleEvent, true> = {
  'acquired': true,
  'lost': true,
  'used-in-kill': true,
  'recognized': true,
  'transformed': true,
  'cursed': true,
  'blessed': true,
};
const ITEM_CHRONICLE_EVENTS: ReadonlySet<string> = new Set(Object.keys(ITEM_CHRONICLE_EVENT_FLAGS));

/** Serialize a profile to JSON string. */
export function serializeProfile(profile: CharacterProfile): string {
  return JSON.stringify(profile, null, 2);
}

/** Deserialize a profile from JSON string. Returns the profile or errors. */
export function deserializeProfile(json: string): {
  profile: CharacterProfile | null;
  errors: string[];
} {
  const errors: string[] = [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return {
      profile: null,
      errors: ['Invalid JSON: profile save may be truncated or corrupted. Restore from a backup or re-export with serializeProfile().'],
    };
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return {
      profile: null,
      errors: [`Expected an object for profile root (got ${describeValue(parsed)}). Pass the JSON produced by serializeProfile().`],
    };
  }

  const obj = parsed as Record<string, unknown>;

  // Required string fields
  for (const field of ['id', 'packId', 'createdAt', 'updatedAt'] as const) {
    if (typeof obj[field] !== 'string') {
      errors.push(`Missing or invalid field: ${field} — expected a string (got ${describeValue(obj[field])})`);
    }
  }

  // Version check. F-586e744e: JSON.parse('{"n":1e400}').n === Infinity, and
  // Infinity > PROFILE_VERSION is true — that used to report "newer than
  // supported" (upgrade the engine) instead of malformed. Number.isNaN does
  // not catch Infinity.
  if (typeof obj['version'] !== 'number') {
    errors.push(`Missing or invalid version: expected a finite number (got ${describeValue(obj['version'])})`);
  } else if (!Number.isFinite(obj['version'])) {
    errors.push(`version is non-finite (${String(obj['version'])}) — not a supported schema version`);
  } else if (obj['version'] > PROFILE_VERSION) {
    errors.push(`Profile version ${obj['version']} is newer than supported version ${PROFILE_VERSION}`);
  }

  // Required objects. Each check also excludes arrays (F-08afa14a):
  // `typeof [] === 'object'` in JS, so without the Array.isArray guard a
  // profile where build/stats/resources/loadout/progression is an array was
  // accepted as fully valid. A `progression` array in particular silently
  // produces NaN-poisoned XP/level once grantXp/computeLevel read
  // profile.progression.xp/.level off the array (`undefined + amount` = NaN)
  // — the same "corrupt input loads clean, then produces a sticky NaN with no
  // signal" failure class the numeric progression-subfield checks below
  // (CP-03) exist to eliminate, just previously unguarded for the array case.
  if (!isPlainRecord(obj['build'])) {
    errors.push(`Missing or invalid build: expected a plain object (got ${describeValue(obj['build'])})`);
  } else {
    const build = obj['build'];
    if (typeof build['name'] !== 'string') {
      errors.push(`Missing or invalid build.name: expected a string (got ${describeValue(build['name'])})`);
    }
    if (typeof build['archetypeId'] !== 'string') {
      errors.push(`Missing or invalid build.archetypeId: expected a string (got ${describeValue(build['archetypeId'])})`);
    }
    if (typeof build['backgroundId'] !== 'string') {
      errors.push(`Missing or invalid build.backgroundId: expected a string (got ${describeValue(build['backgroundId'])})`);
    }
    if (!Array.isArray(build['traitIds'])) {
      errors.push(`Missing or invalid build.traitIds: expected an array of strings (got ${describeValue(build['traitIds'])})`);
    } else {
      for (let i = 0; i < build['traitIds'].length; i++) {
        if (typeof build['traitIds'][i] !== 'string') {
          errors.push(`Missing or invalid build.traitIds[${i}]: expected a string (got ${describeValue(build['traitIds'][i])})`);
        }
      }
    }
    if (build['disciplineId'] !== undefined && typeof build['disciplineId'] !== 'string') {
      errors.push(`Missing or invalid build.disciplineId: expected a string (got ${describeValue(build['disciplineId'])})`);
    }
    if (build['portraitRef'] !== undefined && typeof build['portraitRef'] !== 'string') {
      errors.push(`Missing or invalid build.portraitRef: expected a string (got ${describeValue(build['portraitRef'])})`);
    }
    if (build['statAllocations'] !== undefined) {
      if (!isPlainRecord(build['statAllocations'])) {
        errors.push(`Missing or invalid build.statAllocations: expected a plain object (got ${describeValue(build['statAllocations'])})`);
      } else {
        validateFiniteNumberRecord(build['statAllocations'], 'build.statAllocations', errors);
      }
    }
  }

  if (!isPlainRecord(obj['stats'])) {
    errors.push(`Missing or invalid stats: expected a plain object (got ${describeValue(obj['stats'])})`);
  } else {
    validateFiniteNumberRecord(obj['stats'], 'stats', errors);
  }

  if (!isPlainRecord(obj['resources'])) {
    errors.push(`Missing or invalid resources: expected a plain object (got ${describeValue(obj['resources'])})`);
  } else {
    validateFiniteNumberRecord(obj['resources'], 'resources', errors);
  }

  if (!isPlainRecord(obj['loadout'])) {
    errors.push(`Missing or invalid loadout: expected a plain object (got ${describeValue(obj['loadout'])})`);
  } else {
    const loadout = obj['loadout'];
    if (!isPlainRecord(loadout['equipped'])) {
      errors.push(`Missing or invalid loadout.equipped: expected a plain object (got ${describeValue(loadout['equipped'])})`);
    } else {
      const equipped = loadout['equipped'];
      for (const slot of EQUIPMENT_SLOTS) {
        if (!Object.hasOwn(equipped, slot)) {
          errors.push(`Missing or invalid loadout.equipped.${slot}: expected string or null (got undefined (missing))`);
        } else {
          const val = equipped[slot];
          if (val !== null && typeof val !== 'string') {
            errors.push(`Missing or invalid loadout.equipped.${slot}: expected string or null (got ${describeValue(val)})`);
          }
        }
      }
      for (const [slot, val] of Object.entries(equipped)) {
        if (EQUIPMENT_SLOT_SET.has(slot)) continue;
        if (val !== null && typeof val !== 'string') {
          errors.push(`Missing or invalid loadout.equipped.${slot}: expected string or null (got ${describeValue(val)})`);
        }
      }
    }
    if (!Array.isArray(loadout['inventory'])) {
      errors.push(`Missing or invalid loadout.inventory: expected an array of strings (got ${describeValue(loadout['inventory'])})`);
    } else {
      for (let i = 0; i < loadout['inventory'].length; i++) {
        if (typeof loadout['inventory'][i] !== 'string') {
          errors.push(`Missing or invalid loadout.inventory[${i}]: expected a string (got ${describeValue(loadout['inventory'][i])})`);
        }
      }
    }
  }

  if (!isPlainRecord(obj['progression'])) {
    errors.push(`Missing or invalid progression: expected a plain object (got ${describeValue(obj['progression'])})`);
  }

  // itemChronicle (F-08afa14a) is optional on legacy (v1) saves — migrated to
  // {} below when absent — but had NO shape check at all when present. A
  // wrong-typed value (array, string, or a record whose per-item values
  // aren't arrays) reached packages/equipment consumers (evaluateRelicGrowth,
  // computeItemNotoriety) unchecked, where a non-array entry can raw-throw
  // deep inside relic-growth/provenance logic instead of failing cleanly at
  // this load boundary like every other field in this function.
  if (obj['itemChronicle'] !== undefined) {
    if (
      typeof obj['itemChronicle'] !== 'object' ||
      obj['itemChronicle'] === null ||
      Array.isArray(obj['itemChronicle'])
    ) {
      errors.push(`Missing or invalid itemChronicle: expected a plain object (got ${describeValue(obj['itemChronicle'])})`);
    } else {
      const chronicle = obj['itemChronicle'] as Record<string, unknown>;
      for (const key of Object.keys(chronicle)) {
        const entries = chronicle[key];
        if (!Array.isArray(entries)) {
          errors.push(`Missing or invalid itemChronicle.${key}: expected an array (got ${describeValue(entries)})`);
          continue;
        }
        // Element-level shape (F-08afa14a re-report): a valid ARRAY whose
        // elements are malformed sailed through — `[null]` passed with
        // errors: [] and then evaluateRelicGrowth raw-threw reading `.event`;
        // an object entry with a missing/wrong-typed `tick` never crashed at
        // all, it just made getAge() return NaN so every age milestone
        // silently failed forever. Validate each entry with the same
        // element-level rigor character-creation applies to traitIds/
        // statAllocations, naming the exact element and field.
        for (let i = 0; i < entries.length; i++) {
          const entry: unknown = entries[i];
          if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
            errors.push(`Missing or invalid itemChronicle.${key}[${i}]: expected a plain object (got ${describeValue(entry)})`);
            continue;
          }
          const e = entry as Record<string, unknown>;
          if (typeof e['event'] !== 'string' || !ITEM_CHRONICLE_EVENTS.has(e['event'])) {
            errors.push(`Missing or invalid itemChronicle.${key}[${i}].event: expected a valid chronicle event (got ${describeValue(e['event'])})`);
          }
          if (typeof e['tick'] !== 'number' || !Number.isFinite(e['tick'])) {
            errors.push(`Missing or invalid itemChronicle.${key}[${i}].tick: expected a finite number (got ${describeValue(e['tick'])})`);
          }
          if (typeof e['detail'] !== 'string' || e['detail'].length === 0) {
            errors.push(`Missing or invalid itemChronicle.${key}[${i}].detail: expected a non-empty string (got ${describeValue(e['detail'])})`);
          }
          if (e['zoneId'] !== undefined && typeof e['zoneId'] !== 'string') {
            errors.push(`Missing or invalid itemChronicle.${key}[${i}].zoneId: expected a string (got ${describeValue(e['zoneId'])})`);
          }
        }
      }
    }
  }

  // Required arrays + element validation (F-1c5a381c)
  if (!Array.isArray(obj['tags'])) {
    errors.push(`Missing or invalid tags: expected an array of strings (got ${describeValue(obj['tags'])})`);
  } else {
    for (let i = 0; i < obj['tags'].length; i++) {
      if (typeof obj['tags'][i] !== 'string') {
        errors.push(`Missing or invalid tags[${i}]: expected a string (got ${describeValue(obj['tags'][i])})`);
      }
    }
  }

  if (!Array.isArray(obj['injuries'])) {
    errors.push(`Missing or invalid injuries: expected an array (got ${describeValue(obj['injuries'])})`);
  } else {
    for (let i = 0; i < obj['injuries'].length; i++) {
      const entry = obj['injuries'][i];
      if (!isPlainRecord(entry)) {
        errors.push(`Missing or invalid injuries[${i}]: expected a plain object (got ${describeValue(entry)})`);
        continue;
      }
      if (typeof entry['id'] !== 'string') {
        errors.push(`Missing or invalid injuries[${i}].id: expected a string (got ${describeValue(entry['id'])})`);
      }
      if (typeof entry['name'] !== 'string') {
        errors.push(`Missing or invalid injuries[${i}].name: expected a string (got ${describeValue(entry['name'])})`);
      }
      if (typeof entry['description'] !== 'string') {
        errors.push(`Missing or invalid injuries[${i}].description: expected a string (got ${describeValue(entry['description'])})`);
      }
      if (typeof entry['sustainedAt'] !== 'string') {
        errors.push(`Missing or invalid injuries[${i}].sustainedAt: expected a string (got ${describeValue(entry['sustainedAt'])})`);
      }
      if (typeof entry['healed'] !== 'boolean') {
        errors.push(`Missing or invalid injuries[${i}].healed: expected a boolean (got ${describeValue(entry['healed'])})`);
      }
      if (entry['healedAt'] !== undefined && typeof entry['healedAt'] !== 'string') {
        errors.push(`Missing or invalid injuries[${i}].healedAt: expected a string (got ${describeValue(entry['healedAt'])})`);
      }
      if (!isPlainRecord(entry['statPenalties'])) {
        errors.push(`Missing or invalid injuries[${i}].statPenalties: expected a plain object (got ${describeValue(entry['statPenalties'])})`);
      } else {
        validateFiniteNumberRecord(entry['statPenalties'], `injuries[${i}].statPenalties`, errors);
      }
      if (!isPlainRecord(entry['resourcePenalties'])) {
        errors.push(`Missing or invalid injuries[${i}].resourcePenalties: expected a plain object (got ${describeValue(entry['resourcePenalties'])})`);
      } else {
        validateFiniteNumberRecord(entry['resourcePenalties'], `injuries[${i}].resourcePenalties`, errors);
      }
      if (!Array.isArray(entry['grantedTags'])) {
        errors.push(`Missing or invalid injuries[${i}].grantedTags: expected an array of strings (got ${describeValue(entry['grantedTags'])})`);
      } else {
        for (let j = 0; j < entry['grantedTags'].length; j++) {
          if (typeof entry['grantedTags'][j] !== 'string') {
            errors.push(`Missing or invalid injuries[${i}].grantedTags[${j}]: expected a string (got ${describeValue(entry['grantedTags'][j])})`);
          }
        }
      }
    }
  }

  if (!Array.isArray(obj['milestones'])) {
    errors.push(`Missing or invalid milestones: expected an array (got ${describeValue(obj['milestones'])})`);
  } else {
    for (let i = 0; i < obj['milestones'].length; i++) {
      const entry = obj['milestones'][i];
      if (!isPlainRecord(entry)) {
        errors.push(`Missing or invalid milestones[${i}]: expected a plain object (got ${describeValue(entry)})`);
        continue;
      }
      if (typeof entry['id'] !== 'string') {
        errors.push(`Missing or invalid milestones[${i}].id: expected a string (got ${describeValue(entry['id'])})`);
      }
      if (typeof entry['label'] !== 'string') {
        errors.push(`Missing or invalid milestones[${i}].label: expected a string (got ${describeValue(entry['label'])})`);
      }
      if (typeof entry['description'] !== 'string') {
        errors.push(`Missing or invalid milestones[${i}].description: expected a string (got ${describeValue(entry['description'])})`);
      }
      if (typeof entry['at'] !== 'string') {
        errors.push(`Missing or invalid milestones[${i}].at: expected a string (got ${describeValue(entry['at'])})`);
      }
      if (!Array.isArray(entry['tags'])) {
        errors.push(`Missing or invalid milestones[${i}].tags: expected an array of strings (got ${describeValue(entry['tags'])})`);
      } else {
        for (let j = 0; j < entry['tags'].length; j++) {
          if (typeof entry['tags'][j] !== 'string') {
            errors.push(`Missing or invalid milestones[${i}].tags[${j}]: expected a string (got ${describeValue(entry['tags'][j])})`);
          }
        }
      }
    }
  }

  if (!Array.isArray(obj['reputation'])) {
    errors.push(`Missing or invalid reputation: expected an array (got ${describeValue(obj['reputation'])})`);
  } else {
    for (let i = 0; i < obj['reputation'].length; i++) {
      const entry = obj['reputation'][i];
      if (!isPlainRecord(entry)) {
        errors.push(`Missing or invalid reputation[${i}]: expected a plain object (got ${describeValue(entry)})`);
        continue;
      }
      if (typeof entry['factionId'] !== 'string') {
        errors.push(`Missing or invalid reputation[${i}].factionId: expected a string (got ${describeValue(entry['factionId'])})`);
      }
      if (typeof entry['value'] !== 'number' || !Number.isFinite(entry['value'])) {
        errors.push(`Missing or invalid reputation[${i}].value: expected a finite number (got ${describeValue(entry['value'])})`);
      }
    }
  }

  // Required scalar / plain-object fields (CP-04). A save missing these
  // deserialized as a "valid" but corrupt profile before this check existed.
  // F-586e744e: Number.isNaN(Infinity) is false, so a 1e400 JSON overflow
  // loaded, then JSON.stringify wrote null and the next load rejected it.
  if (typeof obj['totalTurns'] !== 'number') {
    errors.push(`Missing or invalid totalTurns: expected a finite number (got ${describeValue(obj['totalTurns'])})`);
  } else if (!Number.isFinite(obj['totalTurns'])) {
    errors.push(`totalTurns is non-finite (${String(obj['totalTurns'])})`);
  }
  if (!isPlainRecord(obj['custom'])) {
    errors.push(`Missing or invalid custom: expected a plain object (got ${describeValue(obj['custom'])})`);
  } else {
    const custom = obj['custom'];
    for (const key of Object.keys(custom)) {
      if (FORBIDDEN_CUSTOM_KEYS.has(key)) {
        errors.push(`Forbidden key in custom: ${key}`);
        continue;
      }
      const val = custom[key];
      if (typeof val === 'number') {
        if (!Number.isFinite(val)) {
          errors.push(`custom.${key} is non-finite (${String(val)})`);
        }
      } else if (typeof val !== 'string' && typeof val !== 'boolean') {
        errors.push(`Missing or invalid custom.${key}: expected string, finite number, or boolean (got ${describeValue(val)})`);
      }
    }
  }

  // Progression substructure (CP-03). The old code only checked that
  // `progression` was a non-null object and never inspected its numeric fields
  // or traitEvolutions — a corrupt progression slipped through as "valid".
  let needsTraitEvolutionRepair = false;
  if (typeof obj['progression'] === 'object' && obj['progression'] !== null && !Array.isArray(obj['progression'])) {
    const prog = obj['progression'] as Record<string, unknown>;
    for (const numField of ['xp', 'level', 'archetypeRank', 'disciplineRank'] as const) {
      const value = prog[numField];
      if (typeof value !== 'number') {
        errors.push(`Missing or invalid progression.${numField}: expected a finite number (got ${describeValue(value)})`);
      } else if (!Number.isFinite(value)) {
        errors.push(`progression.${numField} is non-finite (${String(value)})`);
      }
    }
    if (prog['traitEvolutions'] === undefined) {
      // Legacy (v1) saves predate traitEvolutions — repair to [] rather than reject.
      needsTraitEvolutionRepair = true;
    } else if (!Array.isArray(prog['traitEvolutions'])) {
      errors.push(`Missing or invalid progression.traitEvolutions: expected an array (got ${describeValue(prog['traitEvolutions'])})`);
    } else {
      for (let i = 0; i < prog['traitEvolutions'].length; i++) {
        const entry = prog['traitEvolutions'][i];
        if (!isPlainRecord(entry)) {
          errors.push(`Missing or invalid progression.traitEvolutions[${i}]: expected a plain object (got ${describeValue(entry)})`);
          continue;
        }
        if (typeof entry['originalTraitId'] !== 'string') {
          errors.push(`Missing or invalid progression.traitEvolutions[${i}].originalTraitId: expected a string (got ${describeValue(entry['originalTraitId'])})`);
        }
        if (typeof entry['evolvedTraitId'] !== 'string') {
          errors.push(`Missing or invalid progression.traitEvolutions[${i}].evolvedTraitId: expected a string (got ${describeValue(entry['evolvedTraitId'])})`);
        }
        if (typeof entry['evolvedAt'] !== 'string') {
          errors.push(`Missing or invalid progression.traitEvolutions[${i}].evolvedAt: expected a string (got ${describeValue(entry['evolvedAt'])})`);
        }
      }
    }
  }
  // (If progression itself was not an object, the earlier check already errored.)

  if (errors.length > 0) {
    return { profile: null, errors };
  }

  // Migrate v1 profiles: add itemChronicle and progression.traitEvolutions if missing.
  const base = parsed as CharacterProfile;
  const profile: CharacterProfile = {
    ...base,
    itemChronicle: base.itemChronicle ?? {},
    progression: needsTraitEvolutionRepair
      ? { ...base.progression, traitEvolutions: [] }
      : base.progression,
    version: Math.max(base.version, PROFILE_VERSION),
  };

  return { profile, errors: [] };
}

/** Validate a serialized profile string. */
export function validateSerializedProfile(json: string): { ok: boolean; errors: string[] } {
  const { errors } = deserializeProfile(json);
  return { ok: errors.length === 0, errors };
}
