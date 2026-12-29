// host.ts — Pillar 1 (F-01ff07b5) browser-pure single-call ContentPack boot entrypoint.
//
// Exported as `@ai-rpg-engine/modules/host` and re-exported from `@ai-rpg-engine/modules`.
// Zero `node:*` imports. Keeps `applyContentPack()` non-deprecated and keeps
// `condition-eval.ts` owned by `@ai-rpg-engine/modules`.

import {
  Engine,
  type ActionLogRetention,
  type EngineModule,
  type EntityState,
  type EventLogRetention,
  type GameManifest,
  type RulesetDefinition,
  type ZoneEntryGate,
} from '@ai-rpg-engine/core';
import {
  applyContentPack,
  extractSessionContent,
  runLoadGate,
  type ApplyContentPackResult,
  type ContentPack,
  type DialogueDefinition,
  type GateContext,
  type GateResult,
  type IntentProfileRef,
  type ProgressionTreeDefinition,
  type QuestDefinition,
  type StatusDefinition,
  type UnresolvedAiProfilePolicy,
  type ValidationError,
  type AbilityDefinition,
} from '@ai-rpg-engine/content-schema/browser';
import { DEFAULT_STAT_MAPPING, type CombatStatMapping } from './state-keys.js';
import { buildCombatStack, type CombatStack } from './combat-builders.js';
import type { CombatC2Config } from './combat-timeline.js';
import { buildWorldStack } from './world-stack.js';
import {
  BUILTIN_INTENT_PROFILES,
  type IntentProfile,
} from './cognition-core.js';
import { statusCore } from './status-core.js';
import { createPerceptionFilter } from './perception-filter.js';
import { createTraversalCore, emitZoneEnteredForPlacement } from './traversal-core.js';
import { inventoryCore } from './inventory-core.js';
import { createDialogueCore } from './dialogue-core.js';
import { createAbilityCore } from './ability-core.js';
import { createAbilityEffects } from './ability-effects.js';
import { createProgressionCore } from './progression-core.js';
import { createStandardChannels } from './intake-channels.js';
import { createWorldSpawns, registerConditionalSpawns, runWorldSpawnStep } from './world-spawns.js';
import { unregisterTypedHazards } from './hazard-interpreter.js';
import { unregisterEncounterSpawnContent } from './encounter-spawn.js';
import { unregisterQuestContent } from './quest-core.js';
import { unregisterObserverPresentation } from './observer-presentation.js';
import {
  getRegisteredStatusIds,
  registerStatusDefinitions,
  unregisterStatusDefinition,
} from './status-semantics.js';
import type { DistrictDefinition } from './district-core.js';
import type { ZoneStateWithEdgeGates } from './movement-gate.js';

export type PackIntakeResult = ApplyContentPackResult;

export type KeyLedgerTier = 'applied' | 'session-lifted' | 'evaluated-not-mapped' | 'dropped';

export type KeyLedgerEntry = {
  key: string;
  tier: KeyLedgerTier;
  records: number;
  detail?: string;
};

export type ModuleBootContext = {
  pack: ContentPack;
  manifest: GameManifest;
  ruleset?: RulesetDefinition;
  playerId: string;
  startZoneId?: string;
  session: ReturnType<typeof extractSessionContent>;
  combatStack?: CombatStack;
};

export type BootContentPackOptions = {
  manifest?: GameManifest;
  seed?: number;
  playerId?: string;
  startZoneId?: string;
  ruleset?: RulesetDefinition;
  statMapping?: CombatStatMapping;
  c2?: CombatC2Config | boolean;
  districtDynamicsVersion?: number;
  modules?: EngineModule[];
  moduleFactory?: (ctx: ModuleBootContext) => EngineModule[];
  moduleRegistry?: Record<string, (ctx: ModuleBootContext) => EngineModule | EngineModule[]>;
  profiles?: readonly IntentProfileRef[];
  unresolvedAiProfile?: UnresolvedAiProfilePolicy;
  gate?: boolean | Partial<GateContext>;
  eventLogRetention?: EventLogRetention;
  actionLogRetention?: ActionLogRetention;
  emitInitialZoneEntry?: boolean;
};

export type BootContentPackResult = {
  ok: boolean;
  playable: boolean;
  engine: Engine;
  playerId: string;
  startZoneId: string | null;
  intake: PackIntakeResult;
  gateResult?: GateResult;
  keyLedger: KeyLedgerEntry[];
  warnings: string[];
  errors: ValidationError[];
  dispose: () => void;
};

const HOST_ENGINE_VERSION = '4.2.0';

const SESSION_LIFTED_KEYS = new Set<string>([
  'manifest',
  'meta',
  'ruleset',
  'dialogues',
  'quests',
  'abilities',
  'statuses',
  'progressionTrees',
  'buildCatalog',
  'archetypes',
  'backgrounds',
  'playerTemplate',
  'spawnPoints',
]);

const EVALUATED_NOT_MAPPED_SET = new Set<string>([
  'factionPresences',
  'pressureHotspots',
  'lootTables',
  'landmarks',
  'strata',
  'stratumLinks',
  'transitions',
  'craftingStations',
  'marketNodes',
  'buildings',
  'hubs',
  'strongholds',
  '_debug',
  'schemaVersion',
]);

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function isFullIntentProfile(p: IntentProfileRef): p is IntentProfile {
  return typeof (p as Partial<IntentProfile>).evaluate === 'function';
}

function countRecords(val: unknown): number {
  if (Array.isArray(val)) return val.length;
  if (isRecord(val)) return Object.keys(val).length;
  return val !== undefined ? 1 : 0;
}

function resolveManifest(
  pack: ContentPack,
  options?: BootContentPackOptions,
): { manifest: GameManifest; hasAuthoredManifest: boolean } {
  if (options?.manifest !== undefined) {
    return { manifest: options.manifest, hasAuthoredManifest: true };
  }
  const raw = (pack as unknown as { manifest?: unknown }).manifest;
  if (
    isRecord(raw) &&
    typeof raw.id === 'string' &&
    raw.id.length > 0 &&
    typeof raw.title === 'string' &&
    typeof raw.version === 'string' &&
    typeof raw.engineVersion === 'string' &&
    typeof raw.ruleset === 'string' &&
    Array.isArray(raw.modules)
  ) {
    return { manifest: raw as unknown as GameManifest, hasAuthoredManifest: true };
  }
  const meta = (pack as unknown as { meta?: unknown }).meta;
  const id = isRecord(meta) && typeof meta.id === 'string' && meta.id.length > 0 ? meta.id : 'content-pack';
  const title = isRecord(meta) && typeof meta.name === 'string' && meta.name.length > 0 ? meta.name : id;
  return {
    manifest: {
      id,
      title,
      version: '1.0.0',
      engineVersion: '>=4.0.0 <5.0.0',
      ruleset: typeof options?.ruleset?.id === 'string' ? options.ruleset.id : 'default',
      modules: [],
      contentPacks: [id],
    },
    hasAuthoredManifest: false,
  };
}

type PlayerTemplateLike = {
  id?: string;
  name?: string;
  blueprintId?: string;
  stats?: Record<string, number>;
  resources?: Record<string, number>;
  tags?: string[];
  inventory?: string[];
  equipment?: Record<string, string | null>;
  spawnZoneId?: string;
  zoneId?: string;
};

type SpawnPointLike = {
  id?: string;
  zoneId?: string;
  isDefault?: boolean;
  default?: boolean;
  kind?: string;
};

function readPlayerTemplate(
  pack: ContentPack,
  session: ReturnType<typeof extractSessionContent>,
): PlayerTemplateLike | undefined {
  const fromSession = (session as unknown as { playerTemplate?: unknown }).playerTemplate;
  const raw = fromSession !== undefined
    ? fromSession
    : (pack as unknown as { playerTemplate?: unknown }).playerTemplate;
  return isRecord(raw) ? (raw as PlayerTemplateLike) : undefined;
}

function readSpawnPoints(
  pack: ContentPack,
  session: ReturnType<typeof extractSessionContent>,
): SpawnPointLike[] {
  const fromSession = (session as unknown as { spawnPoints?: unknown }).spawnPoints;
  const raw = fromSession !== undefined
    ? fromSession
    : (pack as unknown as { spawnPoints?: unknown }).spawnPoints;
  return Array.isArray(raw) ? raw.filter(isRecord).map((r) => r as SpawnPointLike) : [];
}

function resolveStartZoneId(
  pack: ContentPack,
  playerId: string,
  playerTemplate: PlayerTemplateLike | undefined,
  spawnPoints: readonly SpawnPointLike[],
  explicitStartZoneId?: string,
): string | undefined {
  if (explicitStartZoneId) return explicitStartZoneId;
  if (typeof playerTemplate?.spawnZoneId === 'string' && playerTemplate.spawnZoneId.length > 0) {
    return playerTemplate.spawnZoneId;
  }
  if (typeof playerTemplate?.zoneId === 'string' && playerTemplate.zoneId.length > 0) {
    return playerTemplate.zoneId;
  }
  const defaultSp = spawnPoints.find((sp) => (sp.isDefault === true || sp.default === true) && typeof sp.zoneId === 'string');
  if (defaultSp?.zoneId) return defaultSp.zoneId;
  const firstSp = spawnPoints.find((sp) => typeof sp.zoneId === 'string' && sp.zoneId.length > 0);
  if (firstSp?.zoneId) return firstSp.zoneId;

  const placements = (pack as unknown as { placements?: unknown }).placements;
  if (Array.isArray(placements)) {
    for (const p of placements) {
      if (isRecord(p) && p.entityId === playerId && typeof p.zoneId === 'string' && p.spawnCondition === undefined) {
        return p.zoneId;
      }
    }
  }
  if (Array.isArray(pack.zones) && pack.zones.length > 0) {
    const first = pack.zones[0];
    if (isRecord(first) && typeof first.id === 'string' && first.id.length > 0) return first.id;
  }
  return undefined;
}

function resolvePlayerId(
  pack: ContentPack,
  playerTemplate: PlayerTemplateLike | undefined,
  explicitPlayerId?: string,
): string {
  if (explicitPlayerId) return explicitPlayerId;
  if (typeof playerTemplate?.id === 'string' && playerTemplate.id.length > 0) return playerTemplate.id;
  if (Array.isArray(pack.entities)) {
    const found = pack.entities.find((e) => isRecord(e) && e.type === 'player' && typeof e.id === 'string');
    if (found && typeof found.id === 'string') return found.id;
  }
  return 'player';
}

function synthesizePlayerEntity(
  playerId: string,
  template: PlayerTemplateLike,
  startZoneId: string | undefined,
): EntityState {
  const stats: Record<string, number> = {};
  if (isRecord(template.stats)) {
    for (const [k, v] of Object.entries(template.stats)) {
      if (typeof v === 'number' && Number.isFinite(v)) stats[k] = v;
    }
  }
  const resources: Record<string, number> = { hp: 20, maxHp: 20, stamina: 10, maxStamina: 10 };
  if (isRecord(template.resources)) {
    for (const [k, v] of Object.entries(template.resources)) {
      if (typeof v === 'number' && Number.isFinite(v)) resources[k] = v;
    }
    if (resources.maxHp === undefined && resources.hp !== undefined) resources.maxHp = resources.hp;
  }
  const tags = Array.isArray(template.tags)
    ? template.tags.filter((t): t is string => typeof t === 'string')
    : ['player'];
  if (!tags.includes('player')) tags.push('player');

  return {
    id: playerId,
    blueprintId: typeof template.blueprintId === 'string' && template.blueprintId.length > 0 ? template.blueprintId : playerId,
    type: 'player',
    name: typeof template.name === 'string' && template.name.length > 0 ? template.name : 'Hero',
    tags,
    stats: Object.keys(stats).length > 0 ? stats : { vigor: 6, instinct: 6, will: 5 },
    resources,
    statuses: [],
    ...(startZoneId ? { zoneId: startZoneId } : {}),
    ...(Array.isArray(template.inventory) ? { inventory: [...template.inventory] } : {}),
    ...(isRecord(template.equipment) ? { equipment: { ...(template.equipment as Record<string, string | null>) } } : {}),
  };
}

/**
 * Hydrate directed `zones[].exits[].condition` and `pack.connections[]` into
 * `ZoneState.edgeGates` when not already hydrated by `applyContentPack`.
 * Ensures Pillar 2A works seamlessly both pre-merge and post-merge.
 */
function hydrateDirectedEdgeGatesIfAbsent(engine: Engine, pack: ContentPack): number {
  let hydrated = 0;
  const world = engine.store.state;
  const explicitExits = new Set<string>();

  const setGate = (fromZoneId: string, toZoneId: string, condition: unknown, mode: 'hard' | 'soft', reason?: string): void => {
    const fromZone = world.zones[fromZoneId] as ZoneStateWithEdgeGates | undefined;
    if (!fromZone) return;
    if (!fromZone.neighbors.includes(toZoneId) && world.zones[toZoneId]) {
      fromZone.neighbors.push(toZoneId);
    }
    if (!isRecord(condition) || typeof condition.type !== 'string') return;
    if (fromZone.edgeGates && Object.hasOwn(fromZone.edgeGates, toZoneId)) return;
    fromZone.edgeGates ??= {};
    const gate: ZoneEntryGate = {
      conditions: [
        {
          type: condition.type,
          ...(isRecord(condition.params) ? { params: { ...(condition.params as Record<string, string | number | boolean>) } } : {}),
        },
      ],
      mode,
      ...(typeof reason === 'string' && reason.length > 0 ? { reason } : {}),
    };
    fromZone.edgeGates[toZoneId] = gate;
    hydrated++;
  };

  if (Array.isArray(pack.zones)) {
    for (const z of pack.zones) {
      if (!isRecord(z) || typeof z.id !== 'string' || !Array.isArray(z.exits)) continue;
      for (const rawExit of z.exits) {
        if (!isRecord(rawExit)) continue;
        const exitRec = rawExit as unknown as Record<string, unknown>;
        if (typeof exitRec.targetZoneId !== 'string' || exitRec.targetZoneId.length === 0) continue;
        explicitExits.add(`${z.id}\0${exitRec.targetZoneId}`);
        if (exitRec.condition !== undefined) {
          const mode = exitRec.mode === 'soft' ? 'soft' : 'hard';
          const reason = typeof exitRec.reason === 'string'
            ? exitRec.reason
            : typeof exitRec.label === 'string'
              ? exitRec.label
              : undefined;
          setGate(z.id, exitRec.targetZoneId, exitRec.condition, mode, reason);
        }
      }
    }
  }

  const connections = (pack as unknown as { connections?: unknown }).connections;
  if (Array.isArray(connections)) {
    for (const conn of connections) {
      if (!isRecord(conn)) continue;
      const fromId = typeof conn.fromZoneId === 'string' ? conn.fromZoneId : typeof conn.from === 'string' ? conn.from : undefined;
      const toId = typeof conn.toZoneId === 'string' ? conn.toZoneId : typeof conn.to === 'string' ? conn.to : undefined;
      if (!fromId || !toId) continue;
      if (conn.condition !== undefined) {
        const mode = conn.mode === 'soft' ? 'soft' : 'hard';
        const reason = typeof conn.reason === 'string' ? conn.reason : undefined;
        setGate(fromId, toId, conn.condition, mode, reason);
        if (conn.bidirectional === true && !explicitExits.has(`${toId}\0${fromId}`)) {
          setGate(toId, fromId, conn.condition, mode, reason);
        }
      }
    }
  }

  return hydrated;
}

function buildKeyLedger(
  pack: ContentPack,
  intake: ApplyContentPackResult,
  consumedSessionKeys: ReadonlySet<string>,
  extraAppliedKeys: Readonly<Record<string, number>>,
): KeyLedgerEntry[] {
  const raw = pack as unknown as Record<string, unknown>;
  const entries: KeyLedgerEntry[] = [];
  const droppedByTopKey = new Map<string, { reason: string; details: string[] }>();

  for (const d of intake.dropped) {
    const topKey = d.path.replace(/^pack\./, '').split(/[.[\](]/)[0] || d.path;
    const prev = droppedByTopKey.get(topKey) ?? { reason: d.reason, details: [] };
    prev.details.push(d.detail);
    droppedByTopKey.set(topKey, prev);
  }

  for (const key of Object.keys(raw).sort()) {
    const val = raw[key];
    if (val === undefined) continue;
    const totalCount = countRecords(val);

    if (intake.applied[key] !== undefined && intake.applied[key] > 0) {
      entries.push({ key, tier: 'applied', records: intake.applied[key] });
      continue;
    }
    if (extraAppliedKeys[key] !== undefined && extraAppliedKeys[key] > 0) {
      entries.push({ key, tier: 'applied', records: extraAppliedKeys[key] });
      continue;
    }
    if (consumedSessionKeys.has(key) || SESSION_LIFTED_KEYS.has(key)) {
      entries.push({ key, tier: 'session-lifted', records: totalCount });
      continue;
    }
    const dropInfo = droppedByTopKey.get(key);
    if (EVALUATED_NOT_MAPPED_SET.has(key) || dropInfo?.reason === 'evaluated-not-mapped') {
      entries.push({
        key,
        tier: 'evaluated-not-mapped',
        records: totalCount,
        ...(dropInfo?.details[0] ? { detail: dropInfo.details[0] } : {}),
      });
      continue;
    }
    if (dropInfo) {
      entries.push({
        key,
        tier: 'dropped',
        records: totalCount,
        detail: dropInfo.details[0],
      });
      continue;
    }
    // Empty arrays/objects on applied channels still count as applied (0 records)
    entries.push({ key, tier: 'applied', records: totalCount });
  }

  return entries;
}

/**
 * Boot a ContentPack into a live, playable `Engine` through a single browser-pure
 * host pipeline.
 *
 * - Verifies `manifest.contentHash` against the pristine input pack BEFORE any
 *   hydration or state mutation (fail-closed on hash mismatch).
 * - Resolves entity `aiProfile` / `entityAi` against `options.profiles` merged over
 *   `BUILTIN_INTENT_PROFILES`.
 * - Synthesizes player & starting zone from `playerTemplate` / `spawnPoints` when needed.
 * - Wires `world-spawns` for conditional entity & hidden/conditional item placements.
 * - Returns a deterministic 4-tier `keyLedger`, `playable: boolean`, and `dispose()`.
 */
export function bootContentPack(
  pack: ContentPack,
  options?: BootContentPackOptions,
): BootContentPackResult {
  const warnings: string[] = [];
  const errors: ValidationError[] = [];

  const { manifest, hasAuthoredManifest } = resolveManifest(pack, options);
  const session = extractSessionContent(pack);
  for (const adv of session.advisories) {
    warnings.push(`${adv.path}: ${adv.message}`);
  }

  const playerTemplate = readPlayerTemplate(pack, session);
  const spawnPoints = readSpawnPoints(pack, session);
  const ruleset = options?.ruleset ?? (session.ruleset as RulesetDefinition | undefined);
  const playerId = resolvePlayerId(pack, playerTemplate, options?.playerId);
  const startZoneId = resolveStartZoneId(pack, playerId, playerTemplate, spawnPoints, options?.startZoneId);

  // Merge caller intent profiles over BUILTIN_INTENT_PROFILES (deduplicated by id, caller wins)
  const mergedProfileRefs: IntentProfileRef[] = [];
  const seenProfileIds = new Set<string>();
  for (const ref of [...(options?.profiles ?? []), ...BUILTIN_INTENT_PROFILES]) {
    if (!seenProfileIds.has(ref.id)) {
      seenProfileIds.add(ref.id);
      mergedProfileRefs.push(ref);
    }
  }
  const cognitionProfiles: IntentProfile[] = [];
  const seenCogIds = new Set<string>();
  for (const ref of [...(options?.profiles ?? []), ...BUILTIN_INTENT_PROFILES]) {
    if (isFullIntentProfile(ref) && !seenCogIds.has(ref.id)) {
      seenCogIds.add(ref.id);
      cognitionProfiles.push(ref);
    }
  }

  // Track newly registered status definitions so dispose() cleans up only what this boot added
  const preExistingStatuses = new Set(getRegisteredStatusIds());
  const addedStatusIds: string[] = [];
  if (Array.isArray(session.statuses) && session.statuses.length > 0) {
    const validStatuses = session.statuses.filter(
      (s): s is StatusDefinition => isRecord(s) && typeof s.id === 'string' && s.id.length > 0,
    );
    for (const s of validStatuses) {
      if (!preExistingStatuses.has(s.id)) addedStatusIds.push(s.id);
    }
    registerStatusDefinitions(validStatuses);
  }

  const statMapping: CombatStatMapping = options?.statMapping ?? DEFAULT_STAT_MAPPING;

  // Assemble modules
  let combatStack: CombatStack | undefined;
  let assembledModules: EngineModule[];

  if (options?.modules) {
    assembledModules = [...options.modules];
  } else {
    combatStack = buildCombatStack({
      statMapping,
      playerId,
      cognition: { profiles: cognitionProfiles },
      ...(options?.c2 !== undefined ? { c2: options.c2 } : {}),
    });
    warnings.push(...combatStack.warnings);

    const dialogues = Array.isArray(session.dialogues)
      ? (session.dialogues as DialogueDefinition[])
      : [];
    const abilities = Array.isArray(session.abilities)
      ? (session.abilities as AbilityDefinition[])
      : [];
    const progressionTrees = Array.isArray(session.progressionTrees)
      ? (session.progressionTrees as ProgressionTreeDefinition[])
      : [];
    const quests = Array.isArray(session.quests)
      ? (session.quests as QuestDefinition[])
      : [];
    const districts = Array.isArray(session.districts)
      ? (session.districts as DistrictDefinition[])
      : [];

    const worldStack = buildWorldStack({
      playerId,
      districts,
      ...(quests.length > 0 ? { quests: { gameId: manifest.id, quests } } : {}),
      ...(options?.districtDynamicsVersion !== undefined
        ? { districtDynamicsVersion: options.districtDynamicsVersion }
        : {}),
    });
    warnings.push(...worldStack.warnings);

    assembledModules = [
      statusCore,
      ...combatStack.modules,
      createPerceptionFilter(),
      createTraversalCore({ enforceHazardPassability: true }),
      inventoryCore,
      createDialogueCore(dialogues),
      ...(abilities.length > 0
        ? [createAbilityCore({ abilities }), createAbilityEffects()]
        : []),
      ...(progressionTrees.length > 0
        ? [createProgressionCore({ trees: progressionTrees })]
        : []),
      ...worldStack.modules,
      createWorldSpawns(),
    ];
  }

  const bootCtx: ModuleBootContext = {
    pack,
    manifest,
    ...(ruleset ? { ruleset } : {}),
    playerId,
    ...(startZoneId ? { startZoneId } : {}),
    session,
    ...(combatStack ? { combatStack } : {}),
  };

  const registeredIds = new Set(assembledModules.map((m) => m.id));
  if (options?.moduleFactory) {
    for (const mod of options.moduleFactory(bootCtx)) {
      if (!registeredIds.has(mod.id)) {
        assembledModules.push(mod);
        registeredIds.add(mod.id);
      }
    }
  }
  if (options?.moduleRegistry) {
    const gateManifest =
      isRecord(options.gate) && isRecord(options.gate.manifest)
        ? (options.gate.manifest as { modules?: unknown; optionalModules?: unknown })
        : undefined;
    const requestedModules: unknown[] = [
      ...(Array.isArray(manifest.modules) ? manifest.modules : []),
      ...(Array.isArray(manifest.optionalModules) ? manifest.optionalModules : []),
      ...(Array.isArray(gateManifest?.modules) ? gateManifest.modules : []),
      ...(Array.isArray(gateManifest?.optionalModules) ? gateManifest.optionalModules : []),
    ];
    for (const modId of requestedModules) {
      if (typeof modId !== 'string' || registeredIds.has(modId)) continue;
      const factory = Object.hasOwn(options.moduleRegistry, modId)
        ? options.moduleRegistry[modId]
        : undefined;
      if (!factory) continue;
      const produced = factory(bootCtx);
      const list = Array.isArray(produced) ? produced : [produced];
      for (const mod of list) {
        if (!registeredIds.has(mod.id)) {
          assembledModules.push(mod);
          registeredIds.add(mod.id);
        }
      }
    }
  }

  const engine = new Engine({
    manifest,
    seed: options?.seed ?? 1,
    modules: assembledModules,
    ...(options?.eventLogRetention ? { eventLogRetention: options.eventLogRetention } : {}),
    ...(options?.actionLogRetention ? { actionLogRetention: options.actionLogRetention } : {}),
  });

  const dispose = (): void => {
    const mm = engine.moduleManager as unknown as { teardownAll?: () => void };
    mm.teardownAll?.();
    unregisterTypedHazards(engine);
    unregisterEncounterSpawnContent(engine.store.state);
    unregisterQuestContent(engine.store.state);
    unregisterObserverPresentation(engine.store.state);
    for (const id of addedStatusIds) {
      unregisterStatusDefinition(id);
    }
  };

  // --- Pristine pre-hydration contentHash / load-gate check ---
  const manifestHash = (manifest as unknown as { contentHash?: unknown }).contentHash;
  const hasOptionalModules =
    Array.isArray((manifest as unknown as { optionalModules?: unknown }).optionalModules) &&
    ((manifest as unknown as { optionalModules?: unknown[] }).optionalModules?.length ?? 0) > 0;
  const shouldRunGate =
    options?.gate !== false &&
    (options?.gate !== undefined || manifestHash !== undefined || hasOptionalModules);
  let gateResult: GateResult | undefined;

  if (shouldRunGate) {
    const gateOverrides = isRecord(options?.gate) ? (options.gate as Partial<GateContext>) : {};
    const resolvedGateManifest =
      gateOverrides.manifest !== undefined
        ? gateOverrides.manifest
        : hasAuthoredManifest
          ? (manifest as unknown as GateContext['manifest'])
          : undefined;
    const gateCtx: GateContext = {
      engineVersion: gateOverrides.engineVersion ?? HOST_ENGINE_VERSION,
      registeredModuleIds:
        gateOverrides.registeredModuleIds ?? engine.moduleManager.getModules().map((m) => m.id),
      ...(resolvedGateManifest !== undefined ? { manifest: resolvedGateManifest } : {}),
    };
    gateResult = runLoadGate(pack, gateCtx);
    for (const adv of gateResult.advisories) {
      warnings.push(`${adv.path}: ${adv.message}`);
    }
    if (!gateResult.ok) {
      errors.push(...gateResult.errors);
      const emptyIntake: ApplyContentPackResult = {
        ok: false,
        gate: gateResult,
        applied: {},
        dropped: [],
        errors: [...gateResult.errors],
        warnings: [],
        advisories: [...gateResult.advisories],
      };
      return {
        ok: false,
        playable: false,
        engine,
        playerId,
        startZoneId: startZoneId ?? null,
        intake: emptyIntake,
        gateResult,
        keyLedger: buildKeyLedger(pack, emptyIntake, new Set(), {}),
        warnings,
        errors,
        dispose,
      };
    }
  }

  // --- Hydrate via non-deprecated applyContentPack ---
  const consumedSessionKeys = new Set<string>([
    'manifest',
    'meta',
    'ruleset',
    'dialogues',
    'quests',
    'abilities',
    'statuses',
    'progressionTrees',
    'buildCatalog',
    'archetypes',
    'backgrounds',
    'playerTemplate',
    'spawnPoints',
  ]);

  const intake = applyContentPack(engine, pack, {
    channels: createStandardChannels(),
    profiles: mergedProfileRefs,
    registeredProfiles: mergedProfileRefs,
    unresolvedAiProfile: options?.unresolvedAiProfile ?? 'warn',
    consumedKeys: consumedSessionKeys,
    sessionKeysHandled: true,
  });

  for (const w of intake.warnings) {
    warnings.push(`${w.path}: ${w.message}`);
  }
  for (const adv of intake.advisories) {
    warnings.push(`${adv.path}: ${adv.message}`);
  }
  if (!intake.ok) {
    errors.push(...intake.errors);
    return {
      ok: false,
      playable: false,
      engine,
      playerId,
      startZoneId: startZoneId ?? null,
      intake,
      ...(gateResult ? { gateResult } : {}),
      keyLedger: buildKeyLedger(pack, intake, consumedSessionKeys, {}),
      warnings,
      errors,
      dispose,
    };
  }

  // Hydrate directed edgeGates (if not already populated by schema-registries) & conditional spawns
  const extraApplied: Record<string, number> = {};
  const edgeGateCount = hydrateDirectedEdgeGatesIfAbsent(engine, pack);
  if (edgeGateCount > 0) {
    extraApplied.connections = edgeGateCount;
  }

  const spawnReport = registerConditionalSpawns(engine, pack);
  if (spawnReport.dropped.length > 0) {
    intake.dropped.push(...spawnReport.dropped);
    for (const d of spawnReport.dropped) {
      warnings.push(`${d.path}: ${d.detail}`);
    }
  }

  // Synthesize missing player entity from playerTemplate when pack had no player in entities[]
  if (!engine.store.state.entities[playerId] && playerTemplate) {
    engine.store.addEntity(synthesizePlayerEntity(playerId, playerTemplate, startZoneId));
  }
  engine.store.state.playerId = playerId;

  const resolvedStartZone =
    startZoneId && engine.store.state.zones[startZoneId]
      ? startZoneId
      : Object.keys(engine.store.state.zones)[0] ?? null;

  if (resolvedStartZone && engine.store.state.entities[playerId]) {
    engine.store.setPlayerLocation(resolvedStartZone);
  }

  const hasPlayer = Boolean(engine.store.state.entities[playerId]);
  const hasStartZone = Boolean(resolvedStartZone && engine.store.state.zones[resolvedStartZone]);
  const playable = hasPlayer && hasStartZone;

  if (!hasPlayer) {
    errors.push({
      path: 'pack.entities',
      message: `playable boot requires player entity "${playerId}" (via pack.entities or pack.playerTemplate).`,
    });
  }
  if (!hasStartZone) {
    errors.push({
      path: 'pack.zones',
      message: 'playable boot requires at least one valid starting zone.',
    });
  }

  if (playable && resolvedStartZone && options?.emitInitialZoneEntry !== false) {
    emitZoneEnteredForPlacement(engine, resolvedStartZone);
    runWorldSpawnStep(engine, { enteredZoneId: resolvedStartZone, actorId: playerId });
  }

  const keyLedger = buildKeyLedger(pack, intake, consumedSessionKeys, extraApplied);

  return {
    ok: errors.length === 0,
    playable,
    engine,
    playerId,
    startZoneId: resolvedStartZone,
    intake,
    ...(gateResult ? { gateResult } : {}),
    keyLedger,
    warnings,
    errors,
    dispose,
  };
}
