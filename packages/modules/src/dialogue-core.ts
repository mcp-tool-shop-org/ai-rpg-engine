// dialogue-core — NPC dialogue trees with choices and conditions

import type {
  EngineModule,
  ActionIntent,
  WorldState,
  ResolvedEvent,
  ScalarValue,
} from '@ai-rpg-engine/core';
import { makeEvent } from './make-event.js';
import type { DialogueDefinition, DialogueNode, EffectDefinition } from '@ai-rpg-engine/content-schema';
// V3-DLG: dialogue vocabulary that reads/writes the social layer. Social
// READ conditions route through condition-eval (F-d7bab077 / F-6469b38f).
// Last-action dialogueHint, live pressureHint, and generateNpcTextures
// demeanor attach on enterNode without rewriting authored node.text. Write
// effects still call player-leverage. Neither player-leverage nor npc-agency
// import dialogue-core.ts, so this stays a one-directional edge.
import { getLeverageState, applyLeverageDeltas, getStoredFactionAccess } from './player-leverage.js';
import { evaluateCondition as evaluateCompiledCondition, KNOWN_CONDITION_TYPES } from './condition-eval.js';
import type { LeverageCurrency } from './player-leverage.js';
import { generateNpcTextures, getPersistedNpcLastActions, getPersistedNpcProfiles } from './npc-agency.js';
import { getReputationConsequence } from './social-consequence.js';
import { getEntityFaction } from './faction-cognition.js';
import { getVisiblePressures, formatPressureForDialogue, type WorldPressure } from './pressure-system.js';
import { getPartyState, getActiveCompanions, formatPartyPresence } from './companion-core.js';
import { getPersistedOpportunities, getOpportunitiesForNpc, formatOpportunityForDialogue } from './opportunity-core.js';

const KNOWN_CONDITION_TYPE_SET: ReadonlySet<string> = new Set(KNOWN_CONDITION_TYPES);
const VALID_LEVERAGE_CURRENCIES: ReadonlySet<string> = new Set<LeverageCurrency>([
  'favor',
  'debt',
  'blackmail',
  'influence',
  'heat',
  'legitimacy',
]);

export type DialogueState = {
  activeDialogue: string | null;
  activeNodeId: string | null;
  speakerId: string | null;
};

export type DialogueRegistry = Map<string, DialogueDefinition>;

/**
 * Build an action.rejected event that NAMES the rejected verb.
 *
 * The dispatcher (core/actions.ts) stamps `verb: action.verb` into every
 * rejection it raises — unknown verb, a validator/handler throw. Consumers key
 * on that: the CLI's dialogue-trap fall-through (bin.ts `chooseRejected`,
 * CS-C-001) tests `payload.verb === 'choose'`, so a rejection that carried only
 * `{ reason }` was invisible to it — against the real module a mistyped
 * dialogue number was silently accepted as a valid choice and the fall-through
 * never engaged. Routing every rejection here makes "name the verb" structural
 * for this module instead of per-call-site discipline that a future branch can
 * forget (which is exactly how this bug arose).
 */
function rejected(action: ActionIntent, reason: string): ResolvedEvent {
  return makeEvent(action, 'action.rejected', { verb: action.verb, reason });
}

export type DialogueCoreOptions = {
  /** Require speaker and actor to occupy the same zone unless action.parameters.remote === true (default: false for programmatic starter dialogue lookups). */
  requireCoLocation?: boolean;
};

export function createDialogueCore(dialogues: DialogueDefinition[], options?: DialogueCoreOptions): EngineModule {
  const requireCoLocation = options?.requireCoLocation === true;
  const registry: DialogueRegistry = new Map();
  for (const d of dialogues) {
    registry.set(d.id, d);
  }

  return {
    id: 'dialogue-core',
    version: '0.1.0',

    register(ctx) {
      ctx.actions.registerVerb('speak', (action, world) => speakHandler(action, world, registry, requireCoLocation));
      ctx.actions.registerVerb('choose', (action, world) => chooseHandler(action, world, registry));

      ctx.persistence.registerNamespace('dialogue-core', {
        activeDialogue: null,
        activeNodeId: null,
        speakerId: null,
      } satisfies DialogueState);
    },
  };
}

function speakHandler(
  action: ActionIntent,
  world: WorldState,
  registry: DialogueRegistry,
  requireCoLocation = false,
): ResolvedEvent[] {
  const actorId = action.actorId || world.playerId;
  const actor = world.entities[actorId];
  if (!actor) {
    return [rejected(action, `actor not found: ${actorId}`)];
  }

  const targetId = action.targetIds?.[0];
  if (!targetId) {
    return [rejected(action, 'no one to speak to')];
  }

  const target = world.entities[targetId];
  if (!target) {
    return [rejected(action, `${targetId} not found`)];
  }

  // F-e8500862: refuse dialogue with defeated entities (preserve non-combat NPCs whose hp is undefined)
  if (target.resources.hp !== undefined && target.resources.hp <= 0) {
    return [rejected(action, `${target.name} cannot speak`)];
  }

  // F-e8500862: require co-location when configured on createDialogueCore or action.parameters.requireCoLocation
  const enforceCoLocation = requireCoLocation || action.parameters?.requireCoLocation === true;
  const remote = action.parameters?.remote === true;
  const actorZone = actor.zoneId ?? world.locationId;
  if (enforceCoLocation && !remote && target.zoneId && actorZone && actorZone !== target.zoneId) {
    return [rejected(action, `${target.name} is not here`)];
  }

  // Find dialogue for this NPC
  const dialogueId = action.parameters?.dialogueId as string | undefined;
  let dialogue: DialogueDefinition | undefined;

  if (dialogueId) {
    dialogue = registry.get(dialogueId);
  } else {
    // Find first dialogue that includes this speaker
    for (const d of registry.values()) {
      if (d.speakers.includes(targetId)) {
        dialogue = d;
        break;
      }
    }
  }

  if (!dialogue) {
    return [rejected(action, `${target.name} has nothing to say`)];
  }

  const entryNode = dialogue.nodes[dialogue.entryNodeId];
  if (!entryNode) {
    return [rejected(action, 'dialogue has no entry node')];
  }

  // Set dialogue state
  const dState: DialogueState = {
    activeDialogue: dialogue.id,
    activeNodeId: dialogue.entryNodeId,
    speakerId: targetId,
  };
  world.modules['dialogue-core'] = dState;

  const events: ResolvedEvent[] = [
    makeEvent(action, 'dialogue.started', {
      dialogueId: dialogue.id,
      speakerId: targetId,
      speakerName: target.name,
    }),
  ];

  events.push(...enterNode(action, dialogue, entryNode, dState, world));

  return events;
}

function chooseHandler(
  action: ActionIntent,
  world: WorldState,
  registry: DialogueRegistry,
): ResolvedEvent[] {
  const dState = world.modules['dialogue-core'] as DialogueState | undefined;
  if (!dState?.activeDialogue || !dState.activeNodeId) {
    return [rejected(action, 'no active dialogue')];
  }

  const dialogue = registry.get(dState.activeDialogue);
  if (!dialogue) {
    return [rejected(action, 'dialogue not found')];
  }

  const currentNode = dialogue.nodes[dState.activeNodeId];
  if (!currentNode?.choices) {
    return [rejected(action, 'no choices available')];
  }

  const choiceId = action.parameters?.choiceId as string | undefined;
  const choiceIndex = action.parameters?.choiceIndex as number | undefined;

  let choice;
  let availableCount = 0;
  if (choiceId) {
    choice = currentNode.choices.find(c => c.id === choiceId);
  } else if (choiceIndex !== undefined) {
    const available = currentNode.choices.filter(c => !c.condition || evaluateCondition(c.condition, world));
    availableCount = available.length;
    choice = available[choiceIndex];
  }

  if (!choice) {
    if (choiceId) {
      return [rejected(action, `invalid choice: unknown choiceId "${choiceId}"`)];
    }
    if (choiceIndex !== undefined) {
      const rangeDetail = availableCount > 0
        ? `valid: 0..${availableCount - 1}`
        : 'no available choices';
      return [rejected(action, `invalid choice: choiceIndex ${choiceIndex} out of range (${rangeDetail})`)];
    }
    return [rejected(action, 'invalid choice: no choiceId or choiceIndex provided')];
  }

  // F-61f6bfd8 / F-3f52cf34: enforce choice.condition regardless of whether selected by
  // choiceId or choiceIndex, preserving the 'choice condition not met' prefix while
  // attaching the failing condition verdict reason.
  if (choice.condition) {
    const verdict = evaluateConditionVerdict(choice.condition, world);
    if (!verdict.ok) {
      const detail = verdict.reason ? `: ${verdict.reason}` : '';
      return [rejected(action, `choice condition not met${detail}`)];
    }
  }

  const events: ResolvedEvent[] = [
    makeEvent(action, 'dialogue.choice.selected', {
      dialogueId: dialogue.id,
      choiceId: choice.id,
      choiceText: choice.text,
    }),
  ];

  // Apply choice effects
  if (choice.effects) {
    for (const effect of choice.effects) {
      events.push(...applyDialogueEffect(action, effect, world));
    }
  }

  // Navigate to next node
  const nextNode = dialogue.nodes[choice.nextNodeId];
  if (nextNode) {
    dState.activeNodeId = choice.nextNodeId;
    events.push(...enterNode(action, dialogue, nextNode, dState, world));
  } else {
    // End dialogue (choice's nextNodeId points at no real node)
    dState.activeDialogue = null;
    dState.activeNodeId = null;
    dState.speakerId = null;
    events.push(makeEvent(action, 'dialogue.ended', { dialogueId: dialogue.id }));
  }

  return events;
}

/**
 * Enter a node: emit dialogue.node.entered, apply the node's own effects, and —
 * when the node offers no available choices — end the conversation cleanly.
 *
 * MOD-C-BH-02: before this, dialogue.ended only fired when a choice's
 * nextNodeId pointed at a MISSING node. Advancing into a REAL node with no
 * choices left activeDialogue set forever: every later 'choose' rejected, the
 * choice menu died for the rest of the session, and end-of-conversation hooks
 * (starter-fantasy grants the healing draught on dialogue.ended) never ran —
 * and all 10 starter packs end conversations on choiceless leaf nodes. A node
 * whose choices are ALL condition-hidden is the same dead end, so leaf-ness is
 * judged on the condition-filtered list the player actually sees.
 *
 * Node effects (schema DialogueNode.effects — previously never wired) apply on
 * entry, BEFORE the ended event, so a leaf that grants something on entry does
 * so while listeners can still observe the conversation's final state.
 */
function enterNode(
  action: ActionIntent,
  dialogue: DialogueDefinition,
  node: DialogueNode,
  dState: DialogueState,
  world: WorldState,
): ResolvedEvent[] {
  const text = typeof node.text === 'string' ? node.text : node.text[0]?.text ?? '';

  const availableChoices = node.choices
    ?.filter(c => !c.condition || evaluateCondition(c.condition, world))
    .map((c, i) => ({ id: c.id, text: c.text, index: i })) ?? [];

  const speakerId = node.speaker || dState.speakerId;
  const dialogueBias = dialogueBiasForSpeaker(world, speakerId);
  const dialogueHint = dialogueHintForSpeaker(world, speakerId);
  const pressureHint = pressureHintForWorld(world);
  const textureHint = textureHintForSpeaker(world, speakerId);
  const partyPresence = partyPresenceHint(world);
  const opportunityHint = opportunityHintForSpeaker(world, speakerId);

  const events: ResolvedEvent[] = [
    makeEvent(action, 'dialogue.node.entered', {
      nodeId: node.id,
      speaker: node.speaker,
      text,
      choices: availableChoices,
      hasChoices: availableChoices.length > 0,
      ...(dialogueBias ? { dialogueBias } : {}),
      ...(dialogueHint ? { dialogueHint } : {}),
      ...(pressureHint ? { pressureHint } : {}),
      ...(textureHint ? { textureHint } : {}),
      ...(partyPresence ? { partyPresence } : {}),
      ...(opportunityHint ? { opportunityHint } : {}),
    }, {
      presentation: {
        channels: ['dialogue'],
        priority: 'high',
      },
    }),
  ];

  // The node's own effects fire on entry.
  if (node.effects) {
    for (const effect of node.effects) {
      events.push(...applyDialogueEffect(action, effect, world));
    }
  }

  if (availableChoices.length === 0) {
    // Leaf node — the conversation ends here. Its text has rendered and its
    // effects have applied; clear the active state so the next speak/choose
    // starts fresh instead of hitting "no choices available" forever.
    dState.activeDialogue = null;
    dState.activeNodeId = null;
    dState.speakerId = null;
    events.push(makeEvent(action, 'dialogue.ended', {
      dialogueId: dialogue.id,
      nodeId: node.id,
      reason: 'leaf-node',
    }));
  }

  return events;
}

function applyDialogueEffect(
  action: ActionIntent,
  effect: EffectDefinition,
  world: WorldState,
): ResolvedEvent[] {
  const params = (effect.params ?? {}) as Record<string, unknown>;

  if (effect.type === 'set-global') {
    const key = params.key;
    const value = params.value as ScalarValue | undefined;
    if (typeof key !== 'string' || key.trim().length === 0) {
      return [makeEvent(action, 'dialogue.effect.unknown', {
        effectType: effect.type,
        reason: "set-global requires a non-empty string 'key'",
      })];
    }
    if (value === undefined) {
      return [makeEvent(action, 'dialogue.effect.unknown', {
        effectType: effect.type,
        reason: `set-global for key '${key}' requires a defined 'value'`,
      })];
    }
    world.globals[key] = value;
    return [makeEvent(action, 'world.flag.changed', { key, value })];
  }

  // V3-DLG-2: social-state WRITE effects. Dialogue content can now move the
  // SAME stores player-leverage.ts's verb layer writes (bribe/intimidate/seed/
  // petition), so a dialogue choice's consequence lands in the identical place
  // a mechanical action's consequence would — trade pricing, faction-cognition
  // reads, a later leverage-at-least/reputation-at-least gate, etc. all see it.
  // Handled explicitly, BEFORE the generic unknown-effect fallback below
  // (V3-DLG-3).
  if (effect.type === 'leverage-adjust') {
    const currencyRaw = params.currency;
    const delta = params.delta;
    if (typeof currencyRaw !== 'string' || !VALID_LEVERAGE_CURRENCIES.has(currencyRaw)) {
      return [makeEvent(action, 'dialogue.effect.unknown', {
        effectType: effect.type,
        reason: `leverage-adjust requires a valid currency (${[...VALID_LEVERAGE_CURRENCIES].join(', ')}); got '${String(currencyRaw)}'`,
      })];
    }
    if (typeof delta !== 'number' || !Number.isFinite(delta)) {
      return [makeEvent(action, 'dialogue.effect.unknown', {
        effectType: effect.type,
        reason: `leverage-adjust requires a finite numeric 'delta' (got ${String(delta)})`,
      })];
    }
    const currency = currencyRaw as LeverageCurrency;
    const player = world.entities[world.playerId];
    if (!player) {
      // Same warn-and-degrade posture as the fallback below — a dialogue
      // effect that cannot resolve its target is surfaced, never silently
      // dropped. world.playerId is always SET, but the entity it names is
      // not guaranteed to exist in every constructed WorldState (mirrors the
      // defensive `if (actor)` guard applyLeverageEffects itself uses).
      return [makeEvent(action, 'dialogue.effect.unknown', {
        effectType: effect.type,
        reason: `no player entity at world.playerId ('${world.playerId}')`,
      })];
    }
    // applyLeverageDeltas clamps 0-100 via player-leverage.ts's adjustLeverage
    // — write back, then re-read so the emitted value reflects the CLAMPED
    // result, not the raw requested delta.
    player.custom = applyLeverageDeltas(player.custom ?? {}, { [currency]: delta });
    const value = getLeverageState(player.custom)[currency];
    return [makeEvent(action, 'leverage.adjusted', { currency, delta, value })];
  }

  if (effect.type === 'reputation-adjust') {
    const factionId = params.factionId;
    const delta = params.delta;
    if (typeof factionId !== 'string' || factionId.trim().length === 0) {
      return [makeEvent(action, 'dialogue.effect.unknown', {
        effectType: effect.type,
        reason: "reputation-adjust requires a non-empty string 'factionId'",
      })];
    }
    if (typeof delta !== 'number' || !Number.isFinite(delta)) {
      return [makeEvent(action, 'dialogue.effect.unknown', {
        effectType: effect.type,
        reason: `reputation-adjust requires a finite numeric 'delta' (got ${String(delta)})`,
      })];
    }
    // The exact accrued-global store player-leverage.ts's applyLeverageEffects
    // writes for its own 'reputation' effect case (addGlobal(world,
    // `reputation_${factionId}`, delta)) and evaluateCondition's
    // factionReputationFor (below) reads back. Both addGlobal/numGlobal there
    // are unexported, so this ADDS to the existing value (never overwrites) —
    // inlined here rather than imported, same reasoning as the reputation
    // merge below: two unexported private helpers, kept in sync by hand
    // against the one documented contract instead of a fragile re-import.
    const key = `reputation_${factionId}`;
    const current = world.globals[key];
    const currentValue = typeof current === 'number' && Number.isFinite(current) ? current : 0;
    const value = currentValue + delta;
    world.globals[key] = value;
    return [makeEvent(action, 'reputation.adjusted', { factionId, delta, value })];
  }

  // Warn-and-degrade (F-db919552 / F-5c289637): dialogue-core handles
  // 'set-global', 'leverage-adjust', and 'reputation-adjust'. EffectDefinition
  // is the SAME shared type ability-effects.ts implements (damage, heal, ...),
  // so surfacing unhandled effect types avoids silent drops.
  return [makeEvent(action, 'dialogue.effect.unknown', {
    effectType: effect.type,
    reason: `dialogue-core only handles 'set-global', 'leverage-adjust', and 'reputation-adjust' effects; no handler for effect type: ${effect.type}`,
  })];
}

/**
 * Reputation merge: authored faction baseline + the accrued delta global —
 * the SAME merge player-leverage.ts's (unexported) playerReputationFor,
 * trade-core.ts's sellHandler, and world-tick.ts's buildPressureInputs all
 * use, so a dialogue-authored reputation gate can never disagree with a
 * leverage action or a sale about how a faction feels about the player.
 * INLINED here (not imported) — playerReputationFor is unexported; kept in
 * sync by hand against the one documented contract, not a private import.
 */
function factionReputationFor(world: WorldState, factionId: string): number {
  const baseline = world.factions?.[factionId]?.reputation ?? 0;
  const globalValue = world.globals[`reputation_${factionId}`];
  const accrued = typeof globalValue === 'number' && Number.isFinite(globalValue) ? globalValue : 0;
  return baseline + accrued;
}

/**
 * Faction-band one-liner for a speaker. Empty when the speaker has no
 * faction or the band is the middle (authored node.text stays untouched).
 *
 * WO-dialogueBias-reachability: `getEntityFaction` (faction-cognition.ts)
 * reads a SEPARATE membership registry populated only when a pack
 * explicitly registers `createFactionCognition({ factions: [{ factionId,
 * entityIds }] })` at setup — a second, easy-to-forget authoring surface
 * distinct from the entity-level `faction` tag (EntityState.faction) every
 * other faction consumer reads directly (targeting.ts's affiliationOf,
 * combat-intent.ts, companion-core.ts). None of the 12 shipped starters
 * register that module in production (verified: zero production
 * createFactionCognition call sites across every starter package's src
 * directory, only a starter-cyberpunk TEST file references it), so
 * getEntityFaction returned
 * undefined for every speaker in every shipped pack and this function was
 * unreachable dead code end to end — a faction-tagged, reputable speaker
 * never got a dialogueBias line no matter how friendly or hostile the
 * faction stood. Falling back to the entity's own authored `faction` field
 * closes that gap with the same plain-faction-standing signal every sibling
 * consumer already trusts, without requiring the redundant
 * factionCognition registration step.
 */
function dialogueBiasForSpeaker(world: WorldState, speakerId: string | null | undefined): string {
  if (!speakerId) return '';
  const factionId = getEntityFaction(world, speakerId) ?? world.entities[speakerId]?.faction;
  if (!factionId) return '';
  const player = world.entities[world.playerId];
  const stored = getStoredFactionAccess(player?.custom, factionId);
  return getReputationConsequence(factionReputationFor(world, factionId), stored).dialogueBias;
}

/**
 * Last-action dialogueHint for this speaker (F-0e4732b4). Reads the same
 * NpcActionResult.dialogueHint resolveNpcAction authors; empty last-action
 * (or a speaker with none) leaves the field off the payload.
 */
function dialogueHintForSpeaker(world: WorldState, speakerId: string | null | undefined): string {
  if (!speakerId) return '';
  const last = getPersistedNpcLastActions(world).find((r) => r.action.npcId === speakerId);
  return typeof last?.dialogueHint === 'string' ? last.dialogueHint : '';
}

/**
 * Zone-scoped demeanor from generateNpcTextures (F-3a991ee0). Speakers in
 * another zone, empty profiles, or a profile with no goal omit the field.
 * Authored node.text is never rewritten.
 */
function textureHintForSpeaker(world: WorldState, speakerId: string | null | undefined): string {
  if (!speakerId) return '';
  const profiles = getPersistedNpcProfiles(world).filter((p) => p.npcId === speakerId);
  if (profiles.length === 0) return '';
  return generateNpcTextures(profiles, world, world.playerId)[0] ?? '';
}

/**
 * Active-party presence line (F-472cf3c4). World-scoped, not speaker-scoped —
 * whoever the player is talking to, an active party still travels with them.
 * An empty or fully-inactive party omits the field, matching the other
 * hints' byte-identical-when-absent guarantee (formatPartyPresence already
 * returns undefined in that case).
 */
function partyPresenceHint(world: WorldState): string {
  const party = getPartyState(world);
  if (getActiveCompanions(party).length === 0) return '';
  const names: Record<string, string> = {};
  for (const c of party.companions) {
    const name = world.entities[c.npcId]?.name;
    if (name) names[c.npcId] = name;
  }
  return formatPartyPresence(party, names, world) ?? '';
}

/**
 * Highest-urgency open opportunity linked to this speaker, NPC-facing
 * (F-e7fc9018). Only 'available'/'accepted' status and non-'hidden'
 * visibility surface — a speaker with no open, visible offer omits the field.
 */
function opportunityHintForSpeaker(world: WorldState, speakerId: string | null | undefined): string {
  if (!speakerId) return '';
  const open = getOpportunitiesForNpc(getPersistedOpportunities(world), speakerId)
    .filter((o) => (o.status === 'available' || o.status === 'accepted') && o.visibility !== 'hidden');
  if (open.length === 0) return '';
  let highest = open[0];
  for (let i = 1; i < open.length; i++) {
    if (open[i].urgency > highest.urgency) highest = open[i];
  }
  return formatOpportunityForDialogue(highest);
}

/**
 * Highest-urgency visible pressure, formatted by formatPressureForDialogue
 * (F-da7751a0). Peeks the world-tick namespace rather than importing the
 * tick driver (player-leverage already cycles with world-tick). Empty when
 * no visible pressure is persisted.
 */
function peekActivePressures(world: WorldState): WorldPressure[] {
  const ns = world.modules['world-tick'];
  if (!ns || typeof ns !== 'object' || Array.isArray(ns)) return [];
  const pressures = (ns as { pressures?: unknown }).pressures;
  return Array.isArray(pressures)
    ? pressures.filter((p): p is WorldPressure => typeof p === 'object' && p !== null)
    : [];
}

function pressureHintForWorld(world: WorldState): string {
  const visible = getVisiblePressures(peekActivePressures(world));
  if (visible.length === 0) return '';
  let highest = visible[0];
  for (let i = 1; i < visible.length; i++) {
    if (visible[i].urgency > highest.urgency) highest = visible[i];
  }
  return formatPressureForDialogue(highest);
}

function evaluateConditionVerdict(
  condition: import('@ai-rpg-engine/content-schema').ConditionSpec,
  world: WorldState,
): { ok: boolean; reason?: string } {
  const params = (
    condition.params && typeof condition.params === 'object' ? condition.params : {}
  ) as Record<string, unknown>;
  if (condition.type === 'global-equals') {
    const key = params.key;
    if (typeof key !== 'string' || key.length === 0) {
      return { ok: false, reason: "global-equals requires a non-empty string 'key'" };
    }
    const expected = params.value;
    const actual = world.globals[key];
    return actual === expected
      ? { ok: true }
      : { ok: false, reason: `global "${key}" is ${String(actual)}, expected ${String(expected)}` };
  }
  if (condition.type === 'global-set') {
    const key = params.key;
    if (typeof key !== 'string' || key.length === 0) {
      return { ok: false, reason: "global-set requires a non-empty string 'key'" };
    }
    return world.globals[key] !== undefined
      ? { ok: true }
      : { ok: false, reason: `global "${key}" is not set` };
  }

  // Every evaluable KNOWN_CONDITION_TYPES family routes through the one
  // closed evaluator (F-6469b38f / F-d7bab077) so a dusk chapel line and a
  // traversal exit cannot disagree. player-level / party-level stay
  // unevaluable (fail-closed); random-probability stays GATE_REFUSED.
  // Unknown kinds still fall through to the silent-true default below
  // (V3-DLG-3) so existing content is unchanged.
  if (KNOWN_CONDITION_TYPE_SET.has(condition.type)) {
    const verdict = evaluateCompiledCondition(condition, world, world.playerId);
    return { ok: verdict.ok, reason: verdict.reason };
  }

  // Unknown condition kind: warn-and-degrade default of true (V3-DLG-3,
  // untouched — existing content may rely on it).
  return { ok: true };
}

function evaluateCondition(
  condition: import('@ai-rpg-engine/content-schema').ConditionSpec,
  world: WorldState,
): boolean {
  return evaluateConditionVerdict(condition, world).ok;
}

