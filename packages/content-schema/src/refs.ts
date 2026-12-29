// Cross-reference validation — checks that IDs reference real content

import type { GameManifest, RulesetDefinition, ScalarValue } from '@ai-rpg-engine/core';
import type { ValidationError, ValidationResult } from './validate.js';
import { sanitizeDiagnosticText } from './diagnostic.js';
import type {
  EntityBlueprint,
  ZoneDefinition,
  DialogueDefinition,
  QuestDefinition,
  AbilityDefinition,
  StatusDefinition,
  ConditionSpec,
  HazardSpec,
  ItemDefinition,
} from './schemas.js';

export type ContentPack = {
  entities?: EntityBlueprint[];
  zones?: ZoneDefinition[];
  dialogues?: DialogueDefinition[];
  quests?: QuestDefinition[];
  /** Optional ability definitions — used by validateGameContent to build a verb/status web */
  abilities?: AbilityDefinition[];
  /** Optional status definitions — used by validateGameContent to resolve status references */
  statuses?: StatusDefinition[];
  /** Optional verb definitions — used by validateGameContent to resolve ability verbs */
  verbs?: { id: string }[];
  /**
   * Optional chargen archetype definitions (character-creation's build-catalog
   * `archetypes[]`) — used by validateGameContent to check `startingInventory` kits
   * against the item registry (F-703048a5). Minimal shape mirrors
   * `ArchetypeDefinition` (same pattern as `BuildCatalogShape` in build-catalog.ts);
   * content-schema sits BELOW character-creation in the dependency graph, so
   * importing the real type would invert the layering. A real `ArchetypeDefinition[]`
   * satisfies this shape as-is — no reshaping needed to wire it in.
   */
  archetypes?: { id: string; startingInventory?: string[] }[];
  /**
   * Optional chargen background definitions (character-creation's build-catalog
   * `backgrounds[]`) — used by validateGameContent to check `startingInventory` kits
   * against the item registry (F-703048a5). Minimal shape mirrors
   * `BackgroundDefinition`; see `archetypes` above for the layering rationale.
   */
  backgrounds?: { id: string; startingInventory?: string[] }[];
  /**
   * Optional bespoke item-use-effect definitions (e.g. inventory-core's
   * `ItemEffect[]`) — used by validateGameContent to check each `itemId` against
   * the item registry (F-703048a5). Minimal shape mirrors `ItemEffect` (the `use`
   * function field, if present, is simply ignored here).
   */
  itemUseEffects?: { itemId: string }[];
  /**
   * Pack format version. Emitted by world-forge's `exportToEngine` since the
   * lane existed and, until C1, an UNDECLARED key — so it landed in the same
   * silent-pass bucket as a typo (C0 REPORT §3.1: a nonsense key produced a
   * byte-identical load report to real content). Declared here so the key
   * allowlist can reject genuine unknowns without rejecting a real emitted key.
   */
  schemaVersion?: string;
  /**
   * District topology. Real `DistrictDefinition` data in the shape district-core
   * understands, which arrived at a key `ContentPack` did not declare — one of
   * C0's "cheap wire gaps" (REPORT §3.1). Routed into a booted world by
   * `applyContentPack`'s districts channel: district-core reads its definitions
   * from world state (`district-core.ts:212`), so a post-boot write lands.
   *
   * Minimal structural shape, mirroring the `archetypes`/`backgrounds` pattern
   * above — content-schema sits BELOW @ai-rpg-engine/modules, so importing the
   * real `DistrictDefinition` would invert the layering. A real
   * `DistrictDefinition[]` satisfies this as-is.
   */
  districts?: {
    id: string;
    name: string;
    zoneIds: string[];
    tags: string[];
    controllingFaction?: string;
    baseMetrics?: Record<string, number>;
  }[];
  /**
   * Character-creation catalog. Authored in world-forge and exported — an
   * authoring win previously cancelled by a wire gap (REPORT §4: `archetypes`
   * and `backgrounds` ARE authored and exported, they just landed under a key
   * the engine did not declare).
   *
   * SESSION-SCOPED: consumed by character creation before a session runs, not by
   * any world reader. Read it with `extractSessionContent`, not
   * `applyContentPack`. Shape left open — `validateBuildCatalog` in this package
   * is the checker.
   */
  buildCatalog?: Record<string, unknown>;
  /**
   * Progression trees. SESSION-SCOPED for a structural reason measured in C1:
   * progression-core closure-captures its tree `Map` at construction
   * (`progression-core.ts:70-72`) and never reads trees from world state, so a
   * post-boot write cannot reach it. Read it with `extractSessionContent` and
   * pass it to `createProgressionCore({ trees })`.
   */
  progressionTrees?: unknown[];
  /**
   * WHERE the pack's entities stand (C3/P1).
   *
   * C0's sharpest single drop: `EntityBlueprint` has no location field, so an
   * exported pack knew every NPC and where none of them stood (REPORT §2 —
   * "the single most consequential drop in the lane"), and C1's intake seam
   * reported it as an advisory on every single ingestion because there was
   * nothing better to do about it.
   *
   * Placement is its own record rather than a field on the blueprint, and that
   * is deliberate: a blueprint is a TEMPLATE. `encounter-spawn` already clones
   * templates and overrides `zoneId` per instance, so a location on the
   * template would be a lie for every cloned participant. One template, N
   * placements.
   */
  placements?: EntityPlacementRecord[];
  /**
   * Deterministic per-zone spawn sets (C3/P1) — the charter's Pillar 2
   * "deterministic per-zone spawn sets with cleared/respawn state".
   *
   * Emitted by world-forge since the lane existed and, until now, an UNDECLARED
   * pass-through with zero engine hits (C0 REPORT §3.1). Routed into a booted
   * world by an injected channel that REGISTERS into `encounter-spawn`'s
   * existing content registry — the engine already has a complete spawn system
   * (rolls, one-live-encounter-per-zone ledger, `encounter.spawned` event), and
   * C3 extends it rather than standing a second one beside it.
   *
   * Minimal structural shape, mirroring the `districts` pattern above:
   * content-schema sits BELOW @ai-rpg-engine/modules, so importing the real
   * `EncounterAnchor` would invert the layering.
   */
  encounterAnchors?: EncounterAnchorRecord[];
  /**
   * TYPED environmental hazards (C3/P3) — the vocabulary that lets hazard data
   * MEAN something.
   *
   * C0 §3.2's sharpest measurement: hazard STRINGS carry no engine semantics
   * ("their meaning is JavaScript the pack ships"), so a data-only export was
   * inert by construction, and C0 §9 called closing this "the highest-value single
   * item, because it closes a structural hole rather than a wire hole."
   *
   * Zones bind to these by id through `ZoneDefinition.hazardRefs`. Shape mirrored
   * structurally (the `districts` pattern) because the interpreter lives in
   * @ai-rpg-engine/modules, above this package.
   */
  hazardDefinitions?: HazardSpec[];
  /**
   * Optional item catalog entries. Derived into the item registry by
   * {@link validateGameContent} so a JSON pack that names items in inventory,
   * chargen kits, or quest rewards is not green on a dangling id.
   *
   * Promoted from `{ id: string }` to {@link ItemDefinition} (structural
   * subset of `@ai-rpg-engine/equipment`'s ItemDefinition — that package is
   * the canonical runtime item schema; a real equipment ItemDefinition is
   * assignable here). `id` remains the only required field so a JSON pack
   * that only names ids still loads.
   */
  items?: ItemDefinition[];
  /**
   * Authored giveItem: place a catalog item onto an entity's inventory at
   * intake. `itemId` binds to `items[].id`; `entityId` binds to `entities[].id`.
   * Zone containers stay forbidden (`zone.items` is ANDON'd).
   */
  itemPlacements?: ItemPlacementRecord[];
  /**
   * Per-entity runtime AI overlay, keyed by EntityBlueprint.id. When present,
   * applyContentPack writes EntityState.ai from this record (or from
   * ApplyContentPackOptions.profiles matching aiProfile) instead of dropping
   * the name.
   */
  entityAi?: Record<string, EntityAiState>;
  /**
   * Optional RulesetDefinition the rest of the pack is written against.
   * Overlay-only packs omit this and reuse the host ruleset. When present,
   * loadContent runs validateRulesetDefinition then validateAbilityPack /
   * validateStatusPackAgainstRuleset against it.
   */
  ruleset?: RulesetDefinition;
  /**
   * Optional listing identity (PackMetadata-shaped). Overlay-only packs omit
   * this — packEntryFromJsonFile then stubs id/name from the filename.
   * When present, the JSON path prefers it over the filename stub.
   * Not sim-affecting (listing, not world writes).
   */
  meta?: PackListingMeta;
  /**
   * Optional GameManifest. Overlay-only packs omit this. When present,
   * packEntryFromJsonFile prefers it over a stub built from filename + meta.
   * Not sim-affecting.
   */
  manifest?: GameManifest;
  /**
   * Optional RuleProfile registry keyed by {@link EntityBlueprint.ruleProfileId}.
   * Overlay packs omit this — apply then keeps copy-the-string on the id,
   * unchanged. When present, applyContentPack clones it and MERGES it onto
   * WorldState.ruleProfiles (never replaces — an overlay pack must layer
   * over rule profiles a host already registered; F-9930b9b6). statMapping
   * only (formulaOverrides reserved — closures cannot round-trip).
   * Not sim-affecting.
   */
  ruleProfiles?: Record<string, PackRuleProfile>;
  /**
   * Optional faction registry keyed by {@link EntityBlueprint.faction} and
   * `districts[].controllingFaction` (F-d54f4d67, F-749aba8e).
   * `EntityBlueprint.faction` was always copied verbatim onto EntityState.faction
   * at intake, but until now no pack key could ship the record that id resolves
   * against — the pointer landed, the registry did not. Overlay packs omit this
   * — apply then keeps copy-the-string on the id, unchanged. When present,
   * applyContentPack clones it and MERGES it onto WorldState.factions (never
   * replaces — an overlay pack must layer over factions a host already
   * registered). `districts[].controllingFaction` is walked against the
   * post-merge registry whenever the pointer exists, not only when this key
   * is present. Not sim-affecting — do not add to SIM_AFFECTING_KEYS
   * (world-forge hasher pin, same as ruleProfiles / entityAi / meta / manifest).
   */
  factions?: Record<string, PackFactionRecord>;
  /**
   * Optional non-sim-affecting exporter/authoring debug metadata (F-5e49ed45).
   * Allowed by the load gate and JSON schema, excluded from SIM_AFFECTING_KEYS.
   */
  _debug?: Record<string, unknown>;
  /**
   * Directed or bidirectional zone connections (F-d45a9c2a).
   * Hydrated into `ZoneState.neighbors` and `ZoneState.edgeGates[toZoneId]` during intake.
   * Excluded from v1 `SIM_AFFECTING_KEYS` (preserving the world-forge v1 hasher pin) and
   * included in `SIM_AFFECTING_KEYS_V2`.
   */
  connections?: ConnectionRecord[];
  /**
   * Session/chargen player template metadata lifted by `extractSessionContent` (F-a8f6b8b9).
   */
  playerTemplate?: Record<string, unknown>;
  /**
   * Host/session spawn point definitions lifted by `extractSessionContent` (F-a8f6b8b9).
   */
  spawnPoints?: unknown[];
};

/**
 * Per-archetype combat mapping a JSON pack can author. Structural copy of
 * core's RuleProfile — content-schema sits beside core so the real type is
 * assignable. formulaOverrides is reserved (closures cannot round-trip).
 */
export type PackRuleProfile = {
  statMapping: { attack: string; precision: string; resolve: string };
};

/**
 * Per-faction registry entry a JSON pack can author, keyed by
 * {@link EntityBlueprint.faction} and `districts[].controllingFaction`
 * (F-d54f4d67, F-749aba8e). Structural copy of core's FactionState —
 * content-schema sits beside core so the real type is assignable, but this
 * stays a separate named type (mirrors PackRuleProfile) so the pack-authoring
 * contract does not drift with FactionState's own optional `data` field,
 * which is not authorable here.
 */
export type PackFactionRecord = {
  id: string;
  name: string;
  reputation: number;
  disposition: string;
};

/**
 * FactionMembership row a TS pack can author (F-749aba8e). Structural
 * superset of modules' FactionMembership — content-schema sits below
 * modules so the real type is not imported. Optional name/reputation/
 * disposition are the content opt-in to WorldState.factions; defaults
 * at seed are name=factionId, reputation=0, disposition='neutral'.
 * `seedWorldFactionsFromMembership` MERGES those onto the registry from
 * this same roster (no third list).
 */
export type AuthoredFactionMembership = {
  factionId: string;
  entityIds: string[];
  cohesion?: number;
  name?: string;
  reputation?: number;
  disposition?: string;
};

/**
 * Listing identity a JSON ContentPack may author. Structural subset of
 * pack-registry's PackMetadata — content-schema sits below that package,
 * so the real type is not imported. A real PackMetadata is assignable.
 */
export type PackListingMeta = {
  id: string;
  name: string;
  tagline?: string;
  genres?: string[];
  difficulty?: string;
  tones?: string[];
  tags?: string[];
  engineVersion?: string;
  version?: string;
  description?: string;
  narratorTone?: string;
};

/** Runtime AI overlay a JSON pack can author (structural AIState). */
export type EntityAiState = {
  profileId: string;
  goals?: string[];
  fears?: string[];
  alertLevel?: number;
  knowledge?: Record<string, unknown>;
};

/** Authored giveItem — place `itemId` onto `entityId`'s inventory at intake, optionally hidden or gated. */
export type ItemPlacementRecord = {
  itemId: string;
  entityId: string;
  /** Optional zone identifier where a hidden/conditional item resides. */
  zoneId?: string;
  /** Optional container identifier when placed inside a container. */
  containerId?: string;
  /** Optional stack quantity (defaults to 1). */
  quantity?: number;
  /** Optional equipment slot hint. */
  slot?: string;
  /** When true, do not grant at tick 0; stage in `world.modules['world-spawns']`. */
  hidden?: boolean;
  /** When present, do not grant at tick 0; stage in `world.modules['world-spawns']`. */
  spawnCondition?: ConditionSpec;
};

/** Directed or bidirectional connection between two zones, optionally gated by a ConditionSpec (F-d45a9c2a). */
export type ConnectionRecord = {
  fromZoneId: string;
  toZoneId: string;
  kind?: string;
  bidirectional?: boolean;
  condition?: ConditionSpec;
  mode?: 'hard' | 'soft';
  reason?: string;
};

/**
 * One entity, placed in one zone, optionally gated on a compiled condition.
 *
 * `spawnCondition` is a {@link ConditionSpec}, not a grammar string: world-forge
 * COMPILES its SpawnCondition grammar at export (RG-C1 Lane 2's ink pattern — a
 * rich authoring grammar compiling to a closed, engine-owned instruction
 * format). The engine never parses author syntax.
 */
export type EntityPlacementRecord = {
  /** An `EntityBlueprint.id` in this pack. Unresolvable ⇒ refused by name. */
  entityId: string;
  /** A `ZoneDefinition.id` in this pack. Unresolvable ⇒ refused by name. */
  zoneId: string;
  /** Absent ⇒ always placed. */
  spawnCondition?: ConditionSpec;
};

/** A per-zone encounter table entry. See {@link ContentPack.encounterAnchors}. */
export type EncounterAnchorRecord = {
  id: string;
  zoneId: string;
  /** Closed set — an unmapped value is REFUSED, never defaulted. */
  encounterType: 'ambush' | 'patrol' | 'horde' | 'duel' | string;
  enemyIds: string[];
  /** Per-anchor spawn chance in [0, 1]. */
  probability: number;
  /** Rounds a zone stays quiet after this anchor fires. */
  cooldownTurns: number;
  tags: string[];
};

/**
 * Result of a cross-reference pass.
 *
 * `errors` set `ok` to false (genuinely broken references). `advisories` never affect
 * `ok` — they are likely-mistake signals the author should look at (mirrors the
 * `validateAbilityPack` / `validateStatusDefinitionPack` warning pattern).
 */
export type RefsResult = ValidationResult & { advisories: ValidationError[] };

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object';
}

function duplicateIdMessage(kind: string, id: string): string {
  const safeId = sanitizeDiagnosticText(id);
  return `duplicate ${kind} id "${safeId}" — ${kind} ids must be unique; rename one of the copies (at load, the later definition silently replaces the earlier one)`;
}

function collectUniqueIds(
  records: Array<{ id?: unknown }>,
  kind: string,
  pathFor: (id: string, index: number) => string,
  errors: ValidationError[],
): Set<string> {
  const ids = new Set<string>();
  for (let i = 0; i < records.length; i++) {
    const id = records[i].id;
    if (typeof id !== 'string') continue;
    if (ids.has(id)) {
      errors.push({ path: pathFor(sanitizeDiagnosticText(id), i), message: duplicateIdMessage(kind, id) });
    }
    ids.add(id);
  }
  return ids;
}

function idsFrom(collection: unknown): string[] | undefined {
  if (!Array.isArray(collection)) return undefined;
  return collection
    .filter(isRecord)
    .map((r) => (r as { id?: unknown }).id)
    .filter((id): id is string => typeof id === 'string');
}

export function validateRefs(pack: ContentPack): RefsResult {
  const errors: ValidationError[] = [];
  const advisories: ValidationError[] = [];
  const path = 'refs';

  // Boundary guard: validateRefs is a public export (and the base of
  // validateGameContent), so a caller may hand it malformed input directly
  // (loadContent guards before calling, but other callers may not). Return a
  // structured error rather than a raw TypeError from `.map(e => e.id)`.
  if (pack === null || typeof pack !== 'object' || Array.isArray(pack)) {
    return { ok: false, errors: [{ path: 'pack', message: 'content pack must be a plain object' }], advisories: [] };
  }

  // Normalize every collection to a safe array of record elements once, so the
  // cross-ref loops below can never raw-throw on a null/non-array collection or a
  // null element (the per-type validators enforce element shape; validateRefs is
  // cross-reference only, but as a public boundary it must degrade, not crash).
  const zones = (Array.isArray(pack.zones) ? pack.zones : []).filter(isRecord) as NonNullable<ContentPack['zones']>;
  const entities = (Array.isArray(pack.entities) ? pack.entities : []).filter(isRecord) as NonNullable<ContentPack['entities']>;
  const dialogues = (Array.isArray(pack.dialogues) ? pack.dialogues : []).filter(isRecord) as NonNullable<ContentPack['dialogues']>;
  const quests = (Array.isArray(pack.quests) ? pack.quests : []).filter(isRecord) as NonNullable<ContentPack['quests']>;
  // Build the id registries WITH duplicate detection (v2.5 PC-4, F-9c5db864).
  // A plain `new Set(map(id))` silently dedups, so a copy-pasted record whose
  // id was never renamed passed validation clean and then silently clobbered
  // at WorldStore / MODULE_INTAKE last-wins — one authored thing missing from
  // the shipped game with zero diagnostic.
  const entityIds = collectUniqueIds(entities, 'entity', (id) => `${path}.entity(${id}).id`, errors);
  const zoneIds = collectUniqueIds(zones, 'zone', (id) => `${path}.zone(${id}).id`, errors);
  collectUniqueIds(dialogues, 'dialogue', (id) => `${path}.dialogue(${id}).id`, errors);
  collectUniqueIds(quests, 'quest', (id) => `${path}.quest(${id}).id`, errors);

  // Zone neighbors must reference existing zones
  for (const zone of zones) {
    const safeZoneId = sanitizeDiagnosticText(zone.id);
    for (const neighbor of Array.isArray(zone.neighbors) ? zone.neighbors : []) {
      if (typeof neighbor !== 'string') continue;
      if (!zoneIds.has(neighbor)) {
        errors.push({
          path: `${path}.zone(${safeZoneId}).neighbors`,
          message: `references unknown zone "${sanitizeDiagnosticText(neighbor)}"`,
        });
      }
    }
    // Exit targets must reference existing zones
    for (const exit of Array.isArray(zone.exits) ? zone.exits : []) {
      if (!isRecord(exit) || typeof exit.targetZoneId !== 'string') continue;
      if (!zoneIds.has(exit.targetZoneId)) {
        errors.push({
          path: `${path}.zone(${safeZoneId}).exits`,
          message: `exit target references unknown zone "${sanitizeDiagnosticText(exit.targetZoneId)}"`,
        });
      }
    }
    // Entities placed in zones must exist
    for (const entityId of Array.isArray(zone.entities) ? zone.entities : []) {
      if (typeof entityId !== 'string') continue;
      if (!entityIds.has(entityId)) {
        errors.push({
          path: `${path}.zone(${safeZoneId}).entities`,
          message: `references unknown entity "${sanitizeDiagnosticText(entityId)}"`,
        });
      }
    }
  }

  // F-6fbd6e71: district zoneIds bind to pack.zones[].id the same way
  // placements bind to entities and hazardRefs bind to hazardDefinitions.
  // A ghost zone is an ERROR. Two districts claiming the same zone is also
  // an error — intake last-wins (`zoneToDistrict[zoneId] = def.id`), so the
  // earlier claim silently disappears.
  const districts = (Array.isArray(pack.districts) ? pack.districts : []).filter(isRecord) as NonNullable<ContentPack['districts']>;
  collectUniqueIds(districts, 'district', (id) => `${path}.district(${id}).id`, errors);
  const claimedZones = new Map<string, string>();
  for (let i = 0; i < districts.length; i++) {
    const d = districts[i];
    const districtId = typeof d.id === 'string' && d.id.length > 0 ? d.id : `districts[${i}]`;
    const safeDistrictId = sanitizeDiagnosticText(districtId);
    const zids = Array.isArray(d.zoneIds) ? d.zoneIds : [];
    for (const zid of zids) {
      if (typeof zid !== 'string') continue;
      const safeZid = sanitizeDiagnosticText(zid);
      if (!zoneIds.has(zid)) {
        errors.push({
          path: `${path}.district(${safeDistrictId}).zoneIds`,
          message: `references unknown zone "${safeZid}" — district zoneIds bind to this pack's zones[].id`,
        });
      }
      const previous = claimedZones.get(zid);
      if (previous !== undefined) {
        errors.push({
          path: `${path}.district(${safeDistrictId}).zoneIds`,
          message: `zone "${safeZid}" is already claimed by district "${sanitizeDiagnosticText(previous)}" — a zone belongs to one district; later claims silently win at intake`,
        });
      } else {
        claimedZones.set(zid, districtId);
      }
    }
  }

  // C3/P3 — hazardRefs bind to hazardDefinitions[].id the same way placements
  // bind to entities and anchors bind to zones: a dangling id is an ERROR, not
  // a DroppedField later. Shape (array-of-string) is validateZoneDefinition's
  // job; a non-array is skipped here so this pass never spreads a string.
  const hazardDefs = (Array.isArray(pack.hazardDefinitions) ? pack.hazardDefinitions : []).filter(isRecord) as NonNullable<ContentPack['hazardDefinitions']>;
  const hazardIds = collectUniqueIds(hazardDefs, 'hazard', (id) => `${path}.hazard(${id}).id`, errors);
  for (const zone of zones) {
    const refs = (zone as { hazardRefs?: unknown }).hazardRefs;
    if (!Array.isArray(refs)) continue;
    const safeZoneId = sanitizeDiagnosticText(zone.id);
    for (const ref of refs) {
      if (typeof ref !== 'string') continue;
      if (!hazardIds.has(ref)) {
        errors.push({
          path: `${path}.zone(${safeZoneId}).hazardRefs`,
          message: `references unknown hazard "${sanitizeDiagnosticText(ref)}" — hazardRefs bind to this pack's hazardDefinitions[].id`,
        });
      }
    }
  }

  // --- C3/P1: placements + spawn sets must resolve ------------------------
  //
  // These are ERRORS, not advisories. The exporter already emits a warning for
  // an entity placed in a deleted zone ("N entity placement(s) reference zones
  // that do not exist and will be unreachable at runtime", export.ts) — but a
  // warning at export time is narration. Arriving at the runtime, the same fact
  // is refusable, and refusing it is the difference between "the NPC is missing"
  // and "the pack told you which NPC and which zone".
  const placements = (Array.isArray(pack.placements) ? pack.placements : []).filter(isRecord) as NonNullable<ContentPack['placements']>;
  for (let i = 0; i < placements.length; i++) {
    const p = placements[i];
    if (typeof p.entityId === 'string' && !entityIds.has(p.entityId)) {
      errors.push({
        path: `${path}.placements[${i}].entityId`,
        message: `references unknown entity "${sanitizeDiagnosticText(p.entityId)}" — a placement names a blueprint in this pack's entities[]`,
      });
    }
    if (typeof p.zoneId === 'string' && !zoneIds.has(p.zoneId)) {
      errors.push({
        path: `${path}.placements[${i}](${sanitizeDiagnosticText(p.entityId)}).zoneId`,
        message: `references unknown zone "${sanitizeDiagnosticText(p.zoneId)}" — the entity would be placed nowhere, which is the exact gap placements exist to close`,
      });
    }
  }
  // One entity placed twice is an authoring error, not a stack of two NPCs: a
  // blueprint converts to ONE EntityState with ONE zoneId, so the second
  // placement would silently win. Same failure shape as the duplicate
  // entity/zone ids above (v2.5 PC-4), and caught for the same reason.
  const placedEntityIds = new Set<string>();
  for (let i = 0; i < placements.length; i++) {
    const id = placements[i].entityId;
    if (typeof id !== 'string') continue;
    if (placedEntityIds.has(id)) {
      errors.push({
        path: `${path}.placements[${i}].entityId`,
        message: `entity "${sanitizeDiagnosticText(id)}" is placed more than once — a blueprint becomes one EntityState with one zoneId, so the later placement would silently win. Use one placement per entity (spawn SETS are encounterAnchors).`,
      });
    }
    placedEntityIds.add(id);
  }

  const itemPlacements = (Array.isArray(pack.itemPlacements) ? pack.itemPlacements : []).filter(isRecord) as NonNullable<ContentPack['itemPlacements']>;
  for (let i = 0; i < itemPlacements.length; i++) {
    const rec = itemPlacements[i];
    if (typeof rec.entityId === 'string' && !entityIds.has(rec.entityId)) {
      errors.push({
        path: `${path}.itemPlacements[${i}].entityId`,
        message: `references unknown entity "${sanitizeDiagnosticText(rec.entityId)}" — itemPlacements give an item to a blueprint in this pack's entities[]`,
      });
    }
  }

  const anchors = (Array.isArray(pack.encounterAnchors) ? pack.encounterAnchors : []).filter(isRecord) as NonNullable<ContentPack['encounterAnchors']>;
  collectUniqueIds(anchors, 'encounter anchor', (id, i) => `${path}.encounterAnchors[${i}].id`, errors);
  for (let i = 0; i < anchors.length; i++) {
    const a = anchors[i];
    const safeAnchorId = sanitizeDiagnosticText(a.id);
    if (typeof a.zoneId === 'string' && !zoneIds.has(a.zoneId)) {
      errors.push({
        path: `${path}.encounterAnchors[${i}](${safeAnchorId}).zoneId`,
        message: `references unknown zone "${sanitizeDiagnosticText(a.zoneId)}" — an anchor keys a per-zone spawn table, so an unknown zone makes it unreachable`,
      });
    }
    for (const enemyId of Array.isArray(a.enemyIds) ? a.enemyIds : []) {
      if (typeof enemyId === 'string' && !entityIds.has(enemyId)) {
        errors.push({
          path: `${path}.encounterAnchors[${i}](${safeAnchorId}).enemyIds`,
          message: `references unknown entity "${sanitizeDiagnosticText(enemyId)}" — spawn participants are cloned from this pack's entity templates`,
        });
      }
    }
  }

  // --- C3/P2: entry-gate operands that name pack content -------------------
  //
  // ⚠ FOUND BY MEASUREMENT, NOT BY DESIGN. The C0 coverage fixture authors the
  // gate `item:rope` on `zone-under-vault` while its item catalog calls the same
  // object `item-rope`. Nothing checked, so the pack shipped a door that can
  // NEVER open: `has-item` looks for an id no item in the pack has. Exactly the
  // phantom-module-id shape from C0 §5 — plausible, and dead — and exactly what
  // C0 §4 warned about in the other direction ("the forge can NAME verbs but
  // cannot DEFINE one; it emits dangling references into a slot it never fills").
  //
  // ADVISORY, not an error, and the distinction is load-bearing: an item id can
  // legitimately be granted by pack CODE, by another pack, or by a reward this
  // pack does not declare, so refusing would break valid content. But a gate
  // whose item matches nothing in a pack that HAS an item catalog is almost
  // always a typo, and saying so costs nothing.
  const itemRecords = (Array.isArray(pack.items) ? pack.items : []).filter(isRecord) as Array<{ id?: unknown }>;
  const itemIds = collectUniqueIds(itemRecords, 'item', (id) => `${path}.item(${id}).id`, errors);
  for (let i = 0; i < itemPlacements.length; i++) {
    const rec = itemPlacements[i];
    if (typeof rec.itemId === 'string' && itemIds.size > 0 && !itemIds.has(rec.itemId)) {
      errors.push({
        path: `${path}.itemPlacements[${i}].itemId`,
        message: `references unknown item "${sanitizeDiagnosticText(rec.itemId)}" — itemPlacements bind to this pack's items[].id`,
      });
    }
  }
  const memberIds = new Set<string>(entityIds);
  const checkConditionOperands = (
    rawCond: unknown,
    diagPath: string,
    subjectLabel: string,
  ): void => {
    if (!isRecord(rawCond)) return;
    const c = rawCond as { type?: unknown; params?: Record<string, unknown> };
    const refId = typeof c.params?.id === 'string' ? c.params.id : undefined;
    if (refId === undefined) return;
    const safeRefId = sanitizeDiagnosticText(refId);

    if (c.type === 'has-item' && itemIds.size > 0 && !itemIds.has(refId)) {
      advisories.push({
        path: diagPath,
        message:
          `${subjectLabel} condition \`has-item\` names "${safeRefId}", which matches no item in this pack ` +
          `(${[...itemIds].sort().map((id) => sanitizeDiagnosticText(id)).join(', ')}). If nothing else grants that id, this condition can never hold. ` +
          'Advisory rather than an error because an item may be granted by pack code or another pack.',
      });
    }
    if (c.type === 'party-member' && memberIds.size > 0 && !memberIds.has(refId)) {
      advisories.push({
        path: diagPath,
        message:
          `${subjectLabel} condition \`party-member\` names "${safeRefId}", which is not an entity in this pack. ` +
          'If no other pack supplies that companion, this condition can never hold.',
      });
    }
  };

  for (const zone of zones) {
    const safeZoneId = sanitizeDiagnosticText(zone.id);
    const gate = (zone as { entryGate?: { conditions?: unknown[] } }).entryGate;
    if (gate && Array.isArray(gate.conditions)) {
      for (const raw of gate.conditions) {
        checkConditionOperands(raw, `${path}.zone(${safeZoneId}).entryGate`, 'gate');
      }
    }
  }
  for (const zone of zones) {
    const safeZoneId = sanitizeDiagnosticText(zone.id);
    for (let i = 0; i < (Array.isArray(zone.exits) ? zone.exits.length : 0); i++) {
      const exit = zone.exits![i];
      if (!isRecord(exit) || exit.condition === undefined) continue;
      checkConditionOperands(exit.condition, `${path}.zone(${safeZoneId}).exits[${i}].condition`, 'exit gate');
    }
  }

  // F-d45a9c2a: connection endpoints must resolve against pack.zones[].id, and
  // connection conditions get the same has-item / party-member operand advisories.
  const connections = (Array.isArray(pack.connections) ? pack.connections : []).filter(isRecord) as NonNullable<ContentPack['connections']>;
  for (let i = 0; i < connections.length; i++) {
    const conn = connections[i];
    if (typeof conn.fromZoneId === 'string' && !zoneIds.has(conn.fromZoneId)) {
      errors.push({
        path: `${path}.connections[${i}].fromZoneId`,
        message: `connection references unknown source zone "${sanitizeDiagnosticText(conn.fromZoneId)}"`,
      });
    }
    if (typeof conn.toZoneId === 'string' && !zoneIds.has(conn.toZoneId)) {
      errors.push({
        path: `${path}.connections[${i}].toZoneId`,
        message: `connection references unknown target zone "${sanitizeDiagnosticText(conn.toZoneId)}"`,
      });
    }
    if (conn.condition !== undefined) {
      checkConditionOperands(conn.condition, `${path}.connections[${i}].condition`, 'connection gate');
    }
  }

  // F-1c540a80: has-item / party-member operand advisories on conditional spawns.
  for (let i = 0; i < placements.length; i++) {
    const p = placements[i];
    if (p.spawnCondition !== undefined) {
      checkConditionOperands(p.spawnCondition, `${path}.placements[${i}].spawnCondition`, 'spawn');
    }
  }
  for (let i = 0; i < itemPlacements.length; i++) {
    const rec = itemPlacements[i];
    if (rec.spawnCondition !== undefined) {
      checkConditionOperands(rec.spawnCondition, `${path}.itemPlacements[${i}].spawnCondition`, 'item spawn');
    }
  }

  // Dialogue speakers should reference known entities
  for (const dialogue of dialogues) {
    const safeDialogueId = sanitizeDiagnosticText(dialogue.id);
    for (const speaker of Array.isArray(dialogue.speakers) ? dialogue.speakers : []) {
      if (typeof speaker !== 'string') continue;
      if (!entityIds.has(speaker)) {
        errors.push({
          path: `${path}.dialogue(${safeDialogueId}).speakers`,
          message: `speaker "${sanitizeDiagnosticText(speaker)}" not found in entities`,
        });
      }
    }
  }

  // Entity starting statuses, inventory — can't fully validate without status/item registries,
  // but we flag duplicates
  for (const entity of entities) {
    if (Array.isArray(entity.inventory)) {
      const safeEntityId = sanitizeDiagnosticText(entity.id);
      const seen = new Set<string>();
      for (const item of entity.inventory) {
        if (typeof item !== 'string') continue;
        if (seen.has(item)) {
          errors.push({
            path: `${path}.entity(${safeEntityId}).inventory`,
            message: `duplicate item "${sanitizeDiagnosticText(item)}"`,
          });
        }
        seen.add(item);
      }
    }
  }

  // Quest stage self-references
  for (const quest of quests) {
    const safeQuestId = sanitizeDiagnosticText(quest.id);
    const stages = (Array.isArray(quest.stages) ? quest.stages : []).filter(isRecord) as NonNullable<QuestDefinition['stages']>;
    const stageIds = new Set(stages.map((s) => s.id).filter((id): id is string => typeof id === 'string'));
    for (const stage of stages) {
      const safeStageId = sanitizeDiagnosticText(stage.id);
      if (typeof stage.nextStage === 'string' && stage.nextStage.length > 0 && !stageIds.has(stage.nextStage)) {
        errors.push({
          path: `${path}.quest(${safeQuestId}).stage(${safeStageId}).nextStage`,
          message: `references unknown stage "${sanitizeDiagnosticText(stage.nextStage)}"`,
        });
      }
      if (typeof stage.failStage === 'string' && stage.failStage.length > 0 && !stageIds.has(stage.failStage)) {
        errors.push({
          path: `${path}.quest(${safeQuestId}).stage(${safeStageId}).failStage`,
          message: `references unknown stage "${sanitizeDiagnosticText(stage.failStage)}"`,
        });
      }
    }
  }

  // Zone neighbor symmetry — ADVISORY only (CA-01). A one-way passage (A→B but B↛A) is a
  // legitimate design choice (a ledge you drop off, a collapsing bridge), so it must not
  // force ok:false. We surface it as an actionable advisory instead.
  // Pre-index zones and neighbor sets once for O(Z + E) lookup (F-800e3ab5).
  const zoneNeighborsById = new Map<string, Set<string>>();
  for (const zone of zones) {
    if (typeof zone.id === 'string' && !zoneNeighborsById.has(zone.id)) {
      const neighbors = Array.isArray(zone.neighbors)
        ? zone.neighbors.filter((n): n is string => typeof n === 'string')
        : [];
      zoneNeighborsById.set(zone.id, new Set(neighbors));
    }
  }
  for (const zone of zones) {
    const safeZoneId = sanitizeDiagnosticText(zone.id);
    for (const neighbor of Array.isArray(zone.neighbors) ? zone.neighbors : []) {
      if (typeof neighbor !== 'string') continue;
      const neighborSet = zoneNeighborsById.get(neighbor);
      if (neighborSet && !neighborSet.has(zone.id)) {
        const safeNeighbor = sanitizeDiagnosticText(neighbor);
        advisories.push({
          path: `${path}.zone(${safeZoneId}).neighbors`,
          message: `one-way passage: zone '${safeZoneId}' lists '${safeNeighbor}' as neighbor but not vice versa — add '${safeZoneId}' to '${safeNeighbor}'.neighbors if the passage should be two-way`,
        });
      }
    }
  }

  return { ok: errors.length === 0, errors, advisories };
}

/**
 * Optional registries that define the ids entities/abilities reference. Each is optional:
 * when a registry is absent AND the pack itself does not define that category, the
 * corresponding cross-check is skipped (warn-and-degrade — we only flag what we can verify).
 */
export type GameContentRegistries = {
  /** Known status ids (e.g. from a StatusDefinition pack) */
  statusIds?: string[];
  /** Known verb ids (e.g. from a ruleset's verbs) */
  verbIds?: string[];
  /** Known ability ids */
  abilityIds?: string[];
  /** Known item ids (inventory / equipment) */
  itemIds?: string[];
};

/**
 * Whole-game cross-validator (CA-05).
 *
 * Runs the structural `validateRefs` pass, then — when the relevant registry is available
 * (supplied explicitly OR derivable from the pack itself) — ties entity- and ability-level
 * references to the ids that actually define them:
 *
 * - entity.startingStatuses → status registry
 * - entity.inventory / entity.equipment → item registry
 * - archetype.startingInventory / background.startingInventory → item registry
 *   (chargen build-catalog kits)
 * - itemUseEffect.itemId → item registry (bespoke item-use-effect definitions)
 * - quest.rewards[type="item"].params.itemId → item registry
 * - ability.verb → verb registry
 * - ability `apply-status` effects (params.statusId) → status registry
 *
 * A misspelled status/verb/item id is reported as an ERROR here, instead of failing
 * silently at runtime. Categories with no available registry are skipped (not invented as
 * errors). One-way neighbor advisories from `validateRefs` flow through unchanged.
 *
 * F-703048a5: the item-registry check originally covered only entity inventory/equipment,
 * so the same "typo'd itemId ships silently" bug kept recurring on three other
 * itemId-shaped surfaces — e.g. a fantasy-starter archetype shipping
 * `startingInventory: ['torch']` with no matching catalog entry anywhere in that starter.
 * All four surfaces now share this one structural check and the same finding shape.
 */
export function validateGameContent(
  pack: ContentPack,
  registries: GameContentRegistries = {},
): RefsResult {
  const base = validateRefs(pack);
  // If the pack is not a usable object, validateRefs already produced the
  // structured 'pack' error — return before dereferencing pack.statuses/verbs/
  // abilities/entities below (e.g. `null.statuses` would raw-throw).
  if (pack === null || typeof pack !== 'object' || Array.isArray(pack)) return base;
  const errors: ValidationError[] = [...base.errors];
  const advisories: ValidationError[] = [...base.advisories];
  const path = 'game';

  // Build effective registries: explicit input first, otherwise derive from the pack.
  // F-b6ded9eb: filter isRecord + optional-chain .id before any .map/.verb/.effects
  // walk so a null element cannot TypeError (validateRefs and pack.items already do).
  const safeRegistries: GameContentRegistries =
    registries && typeof registries === 'object' && !Array.isArray(registries) ? registries : {};
  const statusReg = buildRegistry(safeRegistries.statusIds, idsFrom(pack.statuses));
  const verbReg = buildRegistry(safeRegistries.verbIds, idsFrom(pack.verbs));
  // Derive from pack.items[].id the same way statuses/verbs are derived, so a
  // JSON pack loaded with no explicit registries cannot stay green on a
  // dangling itemId. Absent items[] AND absent registries.itemIds → skip
  // (warn-and-degrade), matching the other categories.
  const packItemIds = idsFrom(pack.items);
  const itemReg = buildRegistry(safeRegistries.itemIds, packItemIds);
  const abilityReg = buildRegistry(safeRegistries.abilityIds, idsFrom(pack.abilities));
  void abilityReg; // reserved for future entity→ability references; no current source field

  const entities = (Array.isArray(pack.entities) ? pack.entities : []).filter(isRecord) as NonNullable<ContentPack['entities']>;
  const abilities = (Array.isArray(pack.abilities) ? pack.abilities : []).filter(isRecord) as NonNullable<ContentPack['abilities']>;
  const statuses = (Array.isArray(pack.statuses) ? pack.statuses : []).filter(isRecord) as NonNullable<ContentPack['statuses']>;
  const statusById = new Map<string, (typeof statuses)[number]>();
  for (const s of statuses) {
    if (typeof s.id === 'string' && !statusById.has(s.id)) {
      statusById.set(s.id, s);
    }
  }
  const quests = (Array.isArray(pack.quests) ? pack.quests : []).filter(isRecord) as NonNullable<ContentPack['quests']>;
  const archetypes = (Array.isArray(pack.archetypes) ? pack.archetypes : []).filter(isRecord) as NonNullable<ContentPack['archetypes']>;
  const backgrounds = (Array.isArray(pack.backgrounds) ? pack.backgrounds : []).filter(isRecord) as NonNullable<ContentPack['backgrounds']>;

  // entity.startingStatuses → status registry
  if (statusReg) {
    for (const entity of entities) {
      const safeEntityId = sanitizeDiagnosticText(entity.id);
      for (const statusId of Array.isArray(entity.startingStatuses) ? entity.startingStatuses : []) {
        if (typeof statusId !== 'string') continue;
        if (!statusReg.has(statusId)) {
          errors.push({
            path: `${path}.entity(${safeEntityId}).startingStatuses`,
            message: `references unknown status "${sanitizeDiagnosticText(statusId)}" — define it in the status registry or fix the id`,
          });
        }
      }
    }
  }

  // entity.inventory + entity.equipment → item registry
  if (itemReg) {
    for (const entity of entities) {
      const safeEntityId = sanitizeDiagnosticText(entity.id);
      for (const item of Array.isArray(entity.inventory) ? entity.inventory : []) {
        if (typeof item !== 'string') continue;
        if (!itemReg.has(item)) {
          errors.push({
            path: `${path}.entity(${safeEntityId}).inventory`,
            message: `references unknown item "${sanitizeDiagnosticText(item)}" — define it in the item registry or fix the id`,
          });
        }
      }
      if (isRecord(entity.equipment)) {
        for (const [slot, item] of Object.entries(entity.equipment)) {
          if (typeof item !== 'string') continue;
          if (!itemReg.has(item)) {
            errors.push({
              path: `${path}.entity(${safeEntityId}).equipment.${sanitizeDiagnosticText(slot)}`,
              message: `references unknown item "${sanitizeDiagnosticText(item)}" — define it in the item registry or fix the id`,
            });
          }
        }
      }
    }

    // chargen archetype/background startingInventory kits → item registry (F-703048a5).
    // Same bug class as entity.inventory above: a typo'd id in a character-creation
    // build-catalog kit ships silently because nothing cross-checks it.
    for (const archetype of archetypes) {
      const safeArchetypeId = sanitizeDiagnosticText(archetype.id);
      for (const item of Array.isArray(archetype.startingInventory) ? archetype.startingInventory : []) {
        if (typeof item !== 'string') continue;
        if (!itemReg.has(item)) {
          errors.push({
            path: `${path}.archetype(${safeArchetypeId}).startingInventory`,
            message: `references unknown item "${sanitizeDiagnosticText(item)}" — define it in the item registry or fix the id`,
          });
        }
      }
    }
    for (const background of backgrounds) {
      const safeBackgroundId = sanitizeDiagnosticText(background.id);
      for (const item of Array.isArray(background.startingInventory) ? background.startingInventory : []) {
        if (typeof item !== 'string') continue;
        if (!itemReg.has(item)) {
          errors.push({
            path: `${path}.background(${safeBackgroundId}).startingInventory`,
            message: `references unknown item "${sanitizeDiagnosticText(item)}" — define it in the item registry or fix the id`,
          });
        }
      }
    }

    // buildCatalog kits — starters put archetypes/backgrounds here, not at the
    // top level. Same startingInventory shape, same silent-typo class.
    const catalogKits = kitsFromBuildCatalog(pack.buildCatalog);
    for (const kit of catalogKits) {
      const safeKitId = sanitizeDiagnosticText(kit.id);
      for (const item of kit.startingInventory) {
        if (!itemReg.has(item)) {
          errors.push({
            path: `${path}.${kit.kind}(${safeKitId}).startingInventory`,
            message: `references unknown item "${sanitizeDiagnosticText(item)}" — define it in the item registry or fix the id`,
          });
        }
      }
    }

    // itemPlacements[].itemId → external item registry (F-a20ea802, F-800e3ab5).
    // When pack.items is non-empty, validateRefs() already checked itemPlacements[].itemId
    // against pack.items; only check here when pack.items is empty to avoid duplicate reports.
    if (!packItemIds || packItemIds.length === 0) {
      const itemPlacements = Array.isArray(pack.itemPlacements) ? pack.itemPlacements : [];
      for (let i = 0; i < itemPlacements.length; i++) {
        const rec = itemPlacements[i];
        if (!isRecord(rec)) continue;
        if (typeof rec.itemId === 'string' && !itemReg.has(rec.itemId)) {
          errors.push({
            path: `${path}.itemPlacements[${i}].itemId`,
            message: `references unknown item "${sanitizeDiagnosticText(rec.itemId)}" — define it in the item registry or fix the id`,
          });
        }
      }
    }

    // bespoke item-use-effect itemId fields → item registry (F-703048a5). Runtime
    // item-use wiring (e.g. inventory-core's ItemEffect[]) keys effects by itemId
    // with no catalog cross-check today — same silent-typo risk as above.
    const itemUseEffects = Array.isArray(pack.itemUseEffects) ? pack.itemUseEffects : [];
    for (let i = 0; i < itemUseEffects.length; i++) {
      const effect = itemUseEffects[i];
      if (isRecord(effect) && typeof effect.itemId === 'string' && !itemReg.has(effect.itemId)) {
        errors.push({
          path: `${path}.itemUseEffect[${i}].itemId`,
          message: `references unknown item "${sanitizeDiagnosticText(effect.itemId)}" — define it in the item registry or fix the id`,
        });
      }
    }

    // quest.rewards item-type rewards → item registry (F-703048a5). Mirrors the
    // shape modules' quest-core.ts already expects at apply time
    // (reward.type === 'item' && typeof reward.params.itemId === 'string').
    for (const quest of quests) {
      const safeQuestId = sanitizeDiagnosticText(quest.id);
      const rewards = Array.isArray(quest.rewards) ? quest.rewards : [];
      for (let i = 0; i < rewards.length; i++) {
        const reward = rewards[i];
        const itemId =
          isRecord(reward) && reward.type === 'item' && isRecord(reward.params)
            ? reward.params.itemId
            : undefined;
        if (typeof itemId === 'string' && !itemReg.has(itemId)) {
          errors.push({
            path: `${path}.quest(${safeQuestId}).rewards[${i}].params.itemId`,
            message: `references unknown item "${sanitizeDiagnosticText(itemId)}" — define it in the item registry or fix the id`,
          });
        }
      }
    }
  }

  // ability.verb → verb registry; apply-status effects → status registry
  for (const ability of abilities) {
    const safeAbilityId = sanitizeDiagnosticText(ability.id);
    if (verbReg && typeof ability.verb === 'string' && !verbReg.has(ability.verb)) {
      errors.push({
        path: `${path}.ability(${safeAbilityId}).verb`,
        message: `references unknown verb "${sanitizeDiagnosticText(ability.verb)}" — declare it in the ruleset's verbs or fix the id`,
      });
    }

    if (statusReg) {
      const effects = Array.isArray(ability.effects) ? ability.effects : [];
      for (let i = 0; i < effects.length; i++) {
        const effect = effects[i];
        if (effect && effect.type === 'apply-status') {
          const statusId = effect.params?.statusId;
          if (typeof statusId === 'string' && !statusReg.has(statusId)) {
            errors.push({
              path: `${path}.ability(${safeAbilityId}).effects[${i}].params.statusId`,
              message: `apply-status references unknown status "${sanitizeDiagnosticText(statusId)}" — define it in the status registry or fix the id`,
            });
          }
          // Timed StatusDefinition.duration is unread at apply time — the
          // effect's params.duration is what ability-effects actually uses.
          // Eleven packs duplicate it on the effect; a missing number against
          // a ticks-duration definition applies as permanent.
          if (typeof statusId === 'string' && effect.params?.duration === undefined) {
            const def = statusById.get(statusId);
            if (def?.duration?.type === 'ticks') {
              errors.push({
                path: `${path}.ability(${safeAbilityId}).effects[${i}].params.duration`,
                message:
                  `apply-status on timed status "${sanitizeDiagnosticText(statusId)}" is missing params.duration ` +
                  `(definition is ${def.duration.value ?? '?'} ticks) — without it the status applies as permanent`,
              });
            }
          }
        }
      }
    }
  }

  return { ok: errors.length === 0, errors, advisories };
}

/**
 * Returns a Set of ids when at least one source is present, otherwise `null` to signal
 * "no registry available — skip this category" (warn-and-degrade).
 */
function buildRegistry(
  explicit: string[] | undefined,
  fromPack: string[] | undefined,
): Set<string> | null {
  const validExplicit = Array.isArray(explicit)
    ? explicit.filter((id): id is string => typeof id === 'string')
    : undefined;
  if (validExplicit === undefined && fromPack === undefined) return null;
  return new Set([...(validExplicit ?? []), ...(fromPack ?? [])]);
}

function isKitRecord(v: unknown): v is { id: string; startingInventory?: string[] } {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && typeof (v as { id?: unknown }).id === 'string';
}

/** Chargen kits nested under buildCatalog — same shape as top-level archetypes/backgrounds. */
function kitsFromBuildCatalog(
  catalog: ContentPack['buildCatalog'],
): Array<{ kind: 'archetype' | 'background'; id: string; startingInventory: string[] }> {
  if (catalog === null || typeof catalog !== 'object' || Array.isArray(catalog)) return [];
  const out: Array<{ kind: 'archetype' | 'background'; id: string; startingInventory: string[] }> = [];
  const rec = catalog as { archetypes?: unknown; backgrounds?: unknown };
  if (Array.isArray(rec.archetypes)) {
    for (const a of rec.archetypes) {
      if (!isKitRecord(a) || !Array.isArray(a.startingInventory)) continue;
      out.push({ kind: 'archetype', id: a.id, startingInventory: a.startingInventory.filter((id): id is string => typeof id === 'string') });
    }
  }
  if (Array.isArray(rec.backgrounds)) {
    for (const b of rec.backgrounds) {
      if (!isKitRecord(b) || !Array.isArray(b.startingInventory)) continue;
      out.push({ kind: 'background', id: b.id, startingInventory: b.startingInventory.filter((id): id is string => typeof id === 'string') });
    }
  }
  return out;
}

// --- Zone reachability & edge-gate self-lock diagnostics (F-d45a9c2a) ---

export type EdgeGateReachabilityOptions = {
  /**
   * When true, provably unsatisfiable closed self-locks (e.g. a `{ type: 'never' }`
   * hard gate sealing sole ingress, or a `has-item` / `party-member` requirement
   * whose only declared source(s) in this pack sit strictly behind the locked zone)
   * are emitted as hard `errors` (`ok: false`).
   * When false/omitted (default), they are emitted as `advisories` (`ok: true`)
   * so packs relying on external packs, `startingInventory`, or pack-code hooks
   * never false-positive.
   */
  closedAuthority?: boolean;
  /** Explicit start zone id(s). When omitted, inferred from spawnPoints, player placement, or zones[0].id. */
  startZoneIds?: readonly string[];
  /** Initial world flags known to be set before traversal begins. */
  initialFlags?: Record<string, ScalarValue>;
  /** Initial items held by the player before traversal begins (e.g. from startingInventory / chargen). */
  initialItems?: readonly string[];
  /** Initial party member entity ids present before traversal begins. */
  initialPartyMembers?: readonly string[];
};

export type ZoneReachabilityResult = RefsResult & {
  startZoneIds: string[];
  reachableZoneIds: string[];
  unreachableZoneIds: string[];
};

type NormalizedGateCondition = {
  type: string;
  params?: Record<string, ScalarValue>;
};

type NormalizedGate = {
  conditions: NormalizedGateCondition[];
  mode: 'hard' | 'soft';
};

function normalizeGateCondition(raw: unknown): NormalizedGateCondition | undefined {
  if (!isRecord(raw) || typeof raw.type !== 'string' || raw.type.length === 0) return undefined;
  const params: Record<string, ScalarValue> | undefined = isRecord(raw.params)
    ? (Object.fromEntries(
        Object.entries(raw.params).filter(
          ([, val]) => typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean',
        ),
      ) as Record<string, ScalarValue>)
    : undefined;
  return params ? { type: raw.type, params } : { type: raw.type };
}

function mergeNormalizedGate(
  existing: NormalizedGate | undefined,
  condition: NormalizedGateCondition,
  mode: 'hard' | 'soft',
): NormalizedGate {
  if (!existing) {
    return { conditions: [condition], mode };
  }
  return {
    conditions: [...existing.conditions, condition],
    mode: existing.mode === 'hard' || mode === 'hard' ? 'hard' : 'soft',
  };
}

function addSource(map: Map<string, Set<string>>, key: string, sourceZone: string): void {
  let set = map.get(key);
  if (!set) {
    set = new Set<string>();
    map.set(key, set);
  }
  set.add(sourceZone);
}

/**
 * Deterministic zone reachability and edge-gate / entry-gate self-lock analyzer (F-d45a9c2a).
 *
 * Traverses from declared start zone(s) while monotonically collecting acquirable items
 * and party members. Emits a hard `ValidationError` ONLY when `options.closedAuthority`
 * is `true` AND a zone's sole ingress is blocked by a provably closed self-lock
 * (`{ type: 'never' }`, or a `has-item` / `party-member` requirement whose declared
 * source(s) lie strictly inside the unreachable region behind the gate). Otherwise emits
 * advisory warnings so external packs, `startingInventory`, or code hooks never false-positive.
 */
export function checkZoneReachability(
  pack: ContentPack,
  options: EdgeGateReachabilityOptions = {},
): ZoneReachabilityResult {
  if (pack === null || typeof pack !== 'object' || Array.isArray(pack)) {
    return {
      ok: false,
      errors: [{ path: 'pack', message: 'content pack must be a plain object' }],
      advisories: [],
      startZoneIds: [],
      reachableZoneIds: [],
      unreachableZoneIds: [],
    };
  }

  const zones = (Array.isArray(pack.zones) ? pack.zones : []).filter(isRecord) as NonNullable<ContentPack['zones']>;
  const zoneById = new Map<string, ZoneDefinition>();
  const allZoneIds: string[] = [];
  for (const z of zones) {
    if (typeof z.id === 'string' && z.id.length > 0 && !zoneById.has(z.id)) {
      zoneById.set(z.id, z);
      allZoneIds.push(z.id);
    }
  }
  if (allZoneIds.length === 0) {
    return {
      ok: true,
      errors: [],
      advisories: [],
      startZoneIds: [],
      reachableZoneIds: [],
      unreachableZoneIds: [],
    };
  }

  const entities = (Array.isArray(pack.entities) ? pack.entities : []).filter(isRecord) as NonNullable<ContentPack['entities']>;
  const entityById = new Map<string, EntityBlueprint>();
  for (const e of entities) {
    if (typeof e.id === 'string' && e.id.length > 0 && !entityById.has(e.id)) {
      entityById.set(e.id, e);
    }
  }
  const placements = (Array.isArray(pack.placements) ? pack.placements : []).filter(isRecord) as NonNullable<ContentPack['placements']>;
  const itemPlacements = (Array.isArray(pack.itemPlacements) ? pack.itemPlacements : []).filter(isRecord) as NonNullable<ContentPack['itemPlacements']>;
  const connections = (Array.isArray(pack.connections) ? pack.connections : []).filter(isRecord) as NonNullable<ContentPack['connections']>;

  // 1. Determine start zones
  const startZoneSet = new Set<string>();
  if (Array.isArray(options.startZoneIds) && options.startZoneIds.length > 0) {
    for (const zid of options.startZoneIds) {
      if (typeof zid === 'string' && zoneById.has(zid)) startZoneSet.add(zid);
    }
  } else {
    if (Array.isArray(pack.spawnPoints)) {
      for (const sp of pack.spawnPoints) {
        if (isRecord(sp) && typeof sp.zoneId === 'string' && zoneById.has(sp.zoneId)) {
          startZoneSet.add(sp.zoneId);
        }
      }
    }
    if (startZoneSet.size === 0) {
      for (const p of placements) {
        if (typeof p.entityId !== 'string' || typeof p.zoneId !== 'string') continue;
        if (p.spawnCondition !== undefined) continue;
        const ent = entityById.get(p.entityId);
        if (ent?.type === 'player' && zoneById.has(p.zoneId)) {
          startZoneSet.add(p.zoneId);
        }
      }
    }
    if (startZoneSet.size === 0) {
      startZoneSet.add(allZoneIds[0]);
    }
  }
  const startZoneIds = [...startZoneSet];

  // 2. Build directed graph: from -> (to -> { gate? })
  const edgesFrom = new Map<string, Map<string, { gate?: NormalizedGate }>>();
  const incomingCount = new Map<string, number>();
  for (const zid of allZoneIds) {
    edgesFrom.set(zid, new Map());
    incomingCount.set(zid, 0);
  }

  const addEdge = (from: string, to: string, cond?: NormalizedGateCondition, mode: 'hard' | 'soft' = 'hard'): void => {
    const out = edgesFrom.get(from);
    if (!out || !zoneById.has(to)) return;
    const prev = out.get(to);
    if (!prev) {
      incomingCount.set(to, (incomingCount.get(to) ?? 0) + 1);
      out.set(to, cond ? { gate: { conditions: [cond], mode } } : {});
    } else if (cond) {
      prev.gate = mergeNormalizedGate(prev.gate, cond, mode);
    }
  };

  for (const z of zones) {
    if (typeof z.id !== 'string' || !zoneById.has(z.id)) continue;
    for (const neighbor of Array.isArray(z.neighbors) ? z.neighbors : []) {
      if (typeof neighbor === 'string') addEdge(z.id, neighbor);
    }
    for (const exit of Array.isArray(z.exits) ? z.exits : []) {
      if (!isRecord(exit) || typeof exit.targetZoneId !== 'string') continue;
      const cond = exit.condition !== undefined ? normalizeGateCondition(exit.condition) : undefined;
      const mode: 'hard' | 'soft' = exit.mode === 'soft' ? 'soft' : 'hard';
      addEdge(z.id, exit.targetZoneId, cond, mode);
    }
  }

  for (const conn of connections) {
    if (typeof conn.fromZoneId !== 'string' || typeof conn.toZoneId !== 'string') continue;
    const cond = conn.condition !== undefined ? normalizeGateCondition(conn.condition) : undefined;
    const mode: 'hard' | 'soft' = conn.mode === 'soft' ? 'soft' : 'hard';
    addEdge(conn.fromZoneId, conn.toZoneId, cond, mode);
    if (conn.bidirectional === true) {
      addEdge(conn.toZoneId, conn.fromZoneId, cond, mode);
    }
  }

  // 3. Collect initial resources and zone-resident sources
  const INITIAL_SOURCE = '__initial__';
  const knownItems = new Set<string>();
  const knownParty = new Set<string>();
  const knownFlags = new Map<string, ScalarValue>(Object.entries(options.initialFlags ?? {}));
  const itemSources = new Map<string, Set<string>>();
  const partySources = new Map<string, Set<string>>();

  for (const item of options.initialItems ?? []) {
    if (typeof item === 'string' && item.length > 0) {
      knownItems.add(item);
      addSource(itemSources, item, INITIAL_SOURCE);
    }
  }
  for (const member of options.initialPartyMembers ?? []) {
    if (typeof member === 'string' && member.length > 0) {
      knownParty.add(member);
      addSource(partySources, member, INITIAL_SOURCE);
    }
  }

  // Chargen kits supply startingInventory items
  const archetypes = (Array.isArray(pack.archetypes) ? pack.archetypes : []).filter(isRecord) as NonNullable<ContentPack['archetypes']>;
  const backgrounds = (Array.isArray(pack.backgrounds) ? pack.backgrounds : []).filter(isRecord) as NonNullable<ContentPack['backgrounds']>;
  for (const kit of [...archetypes, ...backgrounds, ...kitsFromBuildCatalog(pack.buildCatalog)]) {
    for (const item of Array.isArray(kit.startingInventory) ? kit.startingInventory : []) {
      if (typeof item === 'string' && item.length > 0) {
        knownItems.add(item);
        addSource(itemSources, item, INITIAL_SOURCE);
      }
    }
  }

  // Player entities supply initial inventory/equipment/party membership
  const playerIds = new Set<string>();
  for (const e of entities) {
    if (e.type !== 'player' || typeof e.id !== 'string') continue;
    playerIds.add(e.id);
    knownParty.add(e.id);
    addSource(partySources, e.id, INITIAL_SOURCE);
    for (const item of Array.isArray(e.inventory) ? e.inventory : []) {
      if (typeof item === 'string') {
        knownItems.add(item);
        addSource(itemSources, item, INITIAL_SOURCE);
      }
    }
    if (isRecord(e.equipment)) {
      for (const item of Object.values(e.equipment)) {
        if (typeof item === 'string') {
          knownItems.add(item);
          addSource(itemSources, item, INITIAL_SOURCE);
        }
      }
    }
  }

  // Map entities to their placed zones
  type ZoneEntityPlacement = { entityId: string; condition?: NormalizedGateCondition };
  const entitiesInZone = new Map<string, ZoneEntityPlacement[]>();
  const entityZones = new Map<string, Set<string>>();
  for (const p of placements) {
    if (typeof p.entityId !== 'string' || typeof p.zoneId !== 'string' || !zoneById.has(p.zoneId)) continue;
    const cond = p.spawnCondition !== undefined ? normalizeGateCondition(p.spawnCondition) : undefined;
    let list = entitiesInZone.get(p.zoneId);
    if (!list) {
      list = [];
      entitiesInZone.set(p.zoneId, list);
    }
    list.push({ entityId: p.entityId, condition: cond });
    addSource(entityZones, p.entityId, p.zoneId);
    addSource(partySources, p.entityId, p.zoneId);
  }
  for (const z of zones) {
    if (typeof z.id !== 'string' || !zoneById.has(z.id)) continue;
    for (const eid of Array.isArray(z.entities) ? z.entities : []) {
      if (typeof eid !== 'string') continue;
      let list = entitiesInZone.get(z.id);
      if (!list) {
        list = [];
        entitiesInZone.set(z.id, list);
      }
      if (!list.some((entry) => entry.entityId === eid)) {
        list.push({ entityId: eid });
      }
      addSource(entityZones, eid, z.id);
      addSource(partySources, eid, z.id);
    }
  }

  // Map items on zone-resident entities and itemPlacements
  type ZoneItemGrant = { itemId: string; condition?: NormalizedGateCondition };
  const itemsInZone = new Map<string, ZoneItemGrant[]>();
  const addZoneItem = (zoneId: string, itemId: string, condition?: NormalizedGateCondition): void => {
    let list = itemsInZone.get(zoneId);
    if (!list) {
      list = [];
      itemsInZone.set(zoneId, list);
    }
    list.push({ itemId, condition });
    addSource(itemSources, itemId, zoneId);
  };

  for (const [zoneId, list] of entitiesInZone.entries()) {
    for (const { entityId, condition } of list) {
      const ent = entityById.get(entityId);
      if (!ent || playerIds.has(entityId)) continue;
      for (const item of Array.isArray(ent.inventory) ? ent.inventory : []) {
        if (typeof item === 'string') addZoneItem(zoneId, item, condition);
      }
      if (isRecord(ent.equipment)) {
        for (const item of Object.values(ent.equipment)) {
          if (typeof item === 'string') addZoneItem(zoneId, item, condition);
        }
      }
    }
  }

  for (const rec of itemPlacements) {
    if (typeof rec.itemId !== 'string' || typeof rec.entityId !== 'string') continue;
    const cond = rec.spawnCondition !== undefined ? normalizeGateCondition(rec.spawnCondition) : undefined;
    if (playerIds.has(rec.entityId) && rec.hidden !== true && cond === undefined) {
      knownItems.add(rec.itemId);
      addSource(itemSources, rec.itemId, INITIAL_SOURCE);
      continue;
    }
    const zonesForHolder = entityZones.get(rec.entityId);
    if (zonesForHolder && zonesForHolder.size > 0) {
      for (const zid of zonesForHolder) {
        addZoneItem(zid, rec.itemId, cond);
      }
    }
  }

  // 4. Fixed-point monotone traversal
  const conditionPassable = (cond: NormalizedGateCondition): boolean => {
    if (cond.type === 'never') return false;
    if (cond.type === 'always') return true;
    if (cond.type === 'has-item') {
      const id = cond.params?.id;
      return typeof id === 'string' ? knownItems.has(id) : true;
    }
    if (cond.type === 'party-member') {
      const id = cond.params?.id;
      return typeof id === 'string' ? knownParty.has(id) : true;
    }
    if (cond.type === 'flag' || cond.type === 'has-flag') {
      const key =
        typeof cond.params?.flag === 'string'
          ? cond.params.flag
          : typeof cond.params?.key === 'string'
            ? cond.params.key
            : typeof cond.params?.id === 'string'
              ? cond.params.id
              : undefined;
      if (key !== undefined && knownFlags.has(key)) {
        const current = knownFlags.get(key);
        return cond.params?.value !== undefined ? current === cond.params.value : Boolean(current);
      }
      return true;
    }
    return true;
  };

  const gatePassable = (gate: NormalizedGate | undefined): boolean => {
    if (!gate || gate.mode === 'soft') return true;
    return gate.conditions.every(conditionPassable);
  };

  const entryGateOf = (zoneId: string): NormalizedGate | undefined => {
    const rawGate = zoneById.get(zoneId)?.entryGate;
    if (!isRecord(rawGate) || !Array.isArray(rawGate.conditions)) return undefined;
    const conditions = rawGate.conditions
      .map(normalizeGateCondition)
      .filter((c): c is NormalizedGateCondition => c !== undefined);
    if (conditions.length === 0) return undefined;
    return {
      conditions,
      mode: rawGate.mode === 'soft' ? 'soft' : 'hard',
    };
  };

  const reachable = new Set<string>(startZoneIds);
  let changed = true;
  while (changed) {
    changed = false;
    // Acquire resources in all currently reachable zones
    for (const zid of reachable) {
      for (const { entityId, condition } of entitiesInZone.get(zid) ?? []) {
        if (condition && !conditionPassable(condition)) continue;
        if (!knownParty.has(entityId)) {
          knownParty.add(entityId);
          changed = true;
        }
      }
      for (const { itemId, condition } of itemsInZone.get(zid) ?? []) {
        if (condition && !conditionPassable(condition)) continue;
        if (!knownItems.has(itemId)) {
          knownItems.add(itemId);
          changed = true;
        }
      }
    }
    // Expand across passable outgoing edges
    for (const from of [...reachable]) {
      const out = edgesFrom.get(from);
      if (!out) continue;
      for (const [to, edge] of out.entries()) {
        if (reachable.has(to)) continue;
        if (!gatePassable(edge.gate)) continue;
        if (!gatePassable(entryGateOf(to))) continue;
        reachable.add(to);
        changed = true;
      }
    }
  }

  const reachableZoneIds = allZoneIds.filter((zid) => reachable.has(zid));
  const unreachableZoneIds = allZoneIds.filter((zid) => !reachable.has(zid));
  const unreachableSet = new Set(unreachableZoneIds);
  const closedAuthority = options.closedAuthority === true;
  const errors: ValidationError[] = [];
  const advisories: ValidationError[] = [];

  const emitDiagnostic = (isProvableSelfLock: boolean, err: ValidationError): void => {
    if (closedAuthority && isProvableSelfLock) {
      errors.push(err);
    } else {
      advisories.push(err);
    }
  };

  const inspectBlockingGate = (
    diagPath: string,
    targetZoneId: string,
    gate: NormalizedGate,
  ): boolean => {
    if (gate.mode === 'soft') return false;
    const safeTarget = sanitizeDiagnosticText(targetZoneId);
    for (const cond of gate.conditions) {
      if (conditionPassable(cond)) continue;
      if (cond.type === 'never') {
        emitDiagnostic(true, {
          path: diagPath,
          code: 'EDGE_GATE_SELF_LOCK',
          message:
            `zone "${safeTarget}" is permanently sealed by a hard \`never\` gate with no alternate path`,
        });
        return true;
      }
      if (cond.type === 'has-item' && typeof cond.params?.id === 'string') {
        const keyId = cond.params.id;
        const safeKey = sanitizeDiagnosticText(keyId);
        const sources = itemSources.get(keyId);
        const trappedBehindGate =
          sources !== undefined &&
          sources.size > 0 &&
          [...sources].every((src) => unreachableSet.has(src));
        emitDiagnostic(trappedBehindGate, {
          path: diagPath,
          code: trappedBehindGate ? 'EDGE_GATE_SELF_LOCK' : 'EDGE_GATE_UNSATISFIED',
          message: trappedBehindGate
            ? `closed self-lock: entering zone "${safeTarget}" requires item "${safeKey}", whose only declared source(s) (${[...sources].map((s) => sanitizeDiagnosticText(s)).join(', ')}) lie strictly behind the locked gate`
            : `zone "${safeTarget}" requires item "${safeKey}", which is not obtainable from reachable zones in this pack (may rely on startingInventory, another pack, or code hooks)`,
        });
        return true;
      }
      if (cond.type === 'party-member' && typeof cond.params?.id === 'string') {
        const memberId = cond.params.id;
        const safeMember = sanitizeDiagnosticText(memberId);
        const sources = partySources.get(memberId);
        const trappedBehindGate =
          sources !== undefined &&
          sources.size > 0 &&
          [...sources].every((src) => unreachableSet.has(src));
        emitDiagnostic(trappedBehindGate, {
          path: diagPath,
          code: trappedBehindGate ? 'EDGE_GATE_SELF_LOCK' : 'EDGE_GATE_UNSATISFIED',
          message: trappedBehindGate
            ? `closed self-lock: entering zone "${safeTarget}" requires party member "${safeMember}", whose only declared location(s) (${[...sources].map((s) => sanitizeDiagnosticText(s)).join(', ')}) lie strictly behind the locked gate`
            : `zone "${safeTarget}" requires party member "${safeMember}", who is not obtainable from reachable zones in this pack`,
        });
        return true;
      }
    }
    return false;
  };

  for (const targetZoneId of unreachableZoneIds) {
    const safeTarget = sanitizeDiagnosticText(targetZoneId);
    let reportedForTarget = false;
    const tEntryGate = entryGateOf(targetZoneId);

    for (const from of reachableZoneIds) {
      const edge = edgesFrom.get(from)?.get(targetZoneId);
      if (!edge) continue;
      if (edge.gate && !gatePassable(edge.gate)) {
        if (
          inspectBlockingGate(
            `reachability.zone(${sanitizeDiagnosticText(from)}->${safeTarget}).edgeGate`,
            targetZoneId,
            edge.gate,
          )
        ) {
          reportedForTarget = true;
        }
      }
      if (!reportedForTarget && tEntryGate && !gatePassable(tEntryGate)) {
        if (
          inspectBlockingGate(
            `reachability.zone(${safeTarget}).entryGate`,
            targetZoneId,
            tEntryGate,
          )
        ) {
          reportedForTarget = true;
        }
      }
    }

    if (!reportedForTarget && (incomingCount.get(targetZoneId) ?? 0) === 0) {
      advisories.push({
        path: `reachability.zone(${safeTarget})`,
        code: 'ZONE_UNREACHABLE',
        message: `zone "${safeTarget}" has no incoming edges from start zone(s) (${startZoneIds.map((s) => sanitizeDiagnosticText(s)).join(', ')})`,
      });
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    advisories,
    startZoneIds,
    reachableZoneIds,
    unreachableZoneIds,
  };
}

/**
 * Contract alias for {@link checkZoneReachability} (v4.2.0 §2.1 / F-d45a9c2a).
 * Emits a hard `ValidationError` ONLY when `options.closedAuthority` is `true`
 * and an exit/connection/entry gate forms a provably closed self-lock; emits
 * advisory warnings otherwise.
 */
export function checkEdgeGateSelfLocks(
  pack: ContentPack,
  options?: EdgeGateReachabilityOptions,
): ZoneReachabilityResult {
  return checkZoneReachability(pack, options);
}
