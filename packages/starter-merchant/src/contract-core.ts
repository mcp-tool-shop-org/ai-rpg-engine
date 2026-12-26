// contract-core — the obligation engine behind Salt Road Ledger's five verbs.
//
// PACK-LOCAL BY DESIGN. This lives inside the starter rather than in
// @ai-rpg-engine/modules because it has exactly one consumer today
// (DECOMPOSE_BY_SECRETS: do not promote to shared until there are two). If a
// second pack wants obligations, that is the moment to lift it.
//
// ── WHAT THIS IS NOT ────────────────────────────────────────────────────────
// This module has NO knowledge of XRPL, ledgers, or settlement, and it must not
// acquire any. `@ai-rpg-engine/ledger-adapter` is absent from this package's
// dependencies and a test asserts that it stays absent. Every mechanic here
// works fully offline: `consign` creates a real obligation in world state,
// `audit` reconciles the player's own books, and lien seizure takes a real item
// out of a real inventory. An attached ledger adapter MIRRORS these on-chain at
// checkpoints; it never enables them, and the game cannot tell whether one is
// listening.
//
// The coupling surface is one direction only: this module EMITS the events in
// §"Checkpoint event vocabulary" below. A driver subscribes. The pack does not
// know a driver exists.
//
// ── DETERMINISM ─────────────────────────────────────────────────────────────
// No Math.random, no Date.now, no wall clock. Due dates are computed from
// `world.meta.tick` plus an authored term. Seizure picks its victim by sorted
// item id, never by iteration order or a roll — so two same-seed runs seize the
// same asset. Everything here is a pure function of world state plus the action.

import type { ActionIntent, EngineModule, EntityState, ResolvedEvent, WorldState } from '@ai-rpg-engine/core';
import type { ItemCatalog, ItemDefinition } from '@ai-rpg-engine/equipment';
import { getPartyState } from '@ai-rpg-engine/modules';

/** Persisted namespace key (world.modules[CONTRACT_STATE_KEY]). */
export const CONTRACT_STATE_KEY = 'contract-core';

/** Lien at or above this and the Assay Guild takes a consigned asset. */
export const SEIZURE_THRESHOLD = 70;
/** Lien at or above this and the Guild Seal is revoked — the run's soft fail. */
export const REVOCATION_THRESHOLD = 90;
/** Ticks a consignment runs before it is overdue. */
export const DEFAULT_TERM_TICKS = 12;

export type ObligationStatus = 'open' | 'honoured' | 'defaulted' | 'seized';

/** One consignment: goods handed over against a promise of later payment. */
export type Obligation = {
  id: string;
  itemId: string;
  counterparty: string;
  /** Coin owed to the factor when the obligation is honoured. */
  value: number;
  /** The tick at which this becomes overdue (issuedTick + term). */
  dueTick: number;
  issuedTick: number;
  status: ObligationStatus;
};

/** A risk taken on for a fee. Liquidity now, lien later if the claim fires. */
export type UnderwritingPolicy = {
  id: string;
  counterparty: string;
  premium: number;
  /** Lien applied if the claim fires. */
  exposure: number;
  issuedTick: number;
  claimed: boolean;
};

export type ContractModuleState = {
  obligations: Obligation[];
  underwritten: UnderwritingPolicy[];
  /** Monotonic counter for obligation/policy ids — deterministic, never a UUID. */
  nextId: number;
};

/**
 * Status machinery, INJECTED rather than imported — the same seam
 * createEquipmentCore uses, and for the same reason: this module lives in a pack
 * whose dependencies must not grow just to set a status.
 */
export type ContractStatusOps = {
  apply: (entity: EntityState, statusId: string, tick: number) => unknown;
  remove: (entity: EntityState, statusId: string, tick: number) => unknown;
};

export type ContractCoreConfig = {
  /** The pack's item catalog — the same one equipment-core is built with. */
  catalog: ItemCatalog;
  /** Ticks a consignment runs before going overdue. Defaults to DEFAULT_TERM_TICKS. */
  termTicks?: number;
  /**
   * Optional. Supplied, the obligation clock applies/removes the `encumbered`
   * status as lien crosses the seizure threshold. Omitted, the status is simply
   * never applied — which is exactly the state this module shipped in until the
   * P8 audit noticed `encumbered` was a defined status with no producer.
   */
  statuses?: ContractStatusOps;
};

// ── State access (lazy, tolerant, non-attaching) ────────────────────────────

const EMPTY: ContractModuleState = { obligations: [], underwritten: [], nextId: 1 };

function peek(world: WorldState): ContractModuleState | undefined {
  const ns = world.modules[CONTRACT_STATE_KEY];
  return ns && typeof ns === 'object' && !Array.isArray(ns) ? (ns as ContractModuleState) : undefined;
}

/** Read-only view. `EMPTY`-shaped when nothing has been recorded. Never attaches. */
export function getContractState(world: WorldState): ContractModuleState {
  const s = peek(world);
  if (!s) return EMPTY;
  return {
    obligations: Array.isArray(s.obligations) ? s.obligations : [],
    underwritten: Array.isArray(s.underwritten) ? s.underwritten : [],
    nextId: typeof s.nextId === 'number' ? s.nextId : 1,
  };
}

/** The mutable namespace, created on first write. */
function mutable(world: WorldState): ContractModuleState {
  const existing = peek(world);
  if (existing) {
    existing.obligations ??= [];
    existing.underwritten ??= [];
    existing.nextId ??= 1;
    return existing;
  }
  const fresh: ContractModuleState = { obligations: [], underwritten: [], nextId: 1 };
  world.modules[CONTRACT_STATE_KEY] = fresh;
  return fresh;
}

/** Every open obligation, oldest first. */
export function getOpenObligations(world: WorldState): Obligation[] {
  return getContractState(world).obligations.filter((o) => o.status === 'open');
}

/**
 * The pack's answer to the lien question (F-merchant-F): once the Guild has
 * moved against a factor, that factor may not dispose of assets.
 *
 * `give` moves title, and title must not move out from under a claim. The
 * obvious version of that rule — "a consigned lot cannot be handed to a third
 * party" — turns out to be UNREACHABLE in this pack, and saying so is the
 * point: `consign` already takes physical custody (contract-core removes the
 * lot from the factor's inventory when the obligation is written), so an item
 * under an open obligation is never in the factor's bag for `give` to find. A
 * guard against it would have been dead code wearing a safety label, which is
 * exactly the class of thing this cycle exists to stop shipping.
 *
 * The reachable laundering path is the one that runs the other way: a factor
 * whose lien has reached SEIZURE_THRESHOLD is about to have an asset taken,
 * and handing the deed to a friend one step ahead of the collector would empty
 * the seizure of meaning. So the freeze is on the FACTOR, not the lot — every
 * transfer refuses while the Guild's claim stands, and resumes the moment the
 * lien falls back under the threshold.
 *
 * Chosen over "the obligation follows the asset" deliberately. Following would
 * be defensible with assignable paper, but a consignment here is registered
 * against a NAMED factor; a debt cannot quietly become someone else's problem.
 * A refusal is also the more honest failure — it tells the player the claim
 * exists at the moment they try to escape it, rather than silently re-pointing
 * a debt they discover later.
 */
export const consignedLotsAreNotTransferable = (ctx: {
  world: WorldState;
  from: EntityState;
}): { reason: string; hint: string } | null => {
  const lien = resource(ctx.from, 'lien');
  if (lien < SEIZURE_THRESHOLD) return null;
  const open = getOpenObligations(ctx.world);
  return {
    reason: `your assets are attached at lien ${lien}`,
    hint: open.length
      ? 'Settle or default what you owe before you make anything over.'
      : 'Bring the lien down before you make anything over.',
  };
};

/** Obligations past their due tick and still open. */
export function getOverdueObligations(world: WorldState, tick: number): Obligation[] {
  return getOpenObligations(world).filter((o) => tick > o.dueTick);
}

// ── Helpers ─────────────────────────────────────────────────────────────────

function makeEvent(
  action: ActionIntent,
  type: string,
  payload: Record<string, unknown>,
  extra?: Partial<ResolvedEvent>,
): ResolvedEvent {
  return { id: '', tick: action.issuedAtTick, type, actorId: action.actorId, payload, ...extra };
}

function reject(action: ActionIntent, reason: string, hint: string, extra?: Record<string, unknown>): ResolvedEvent[] {
  return [makeEvent(action, 'action.rejected', { verb: action.verb, reason, hint, ...extra })];
}

function findItem(catalog: ItemCatalog, itemId: string): ItemDefinition | undefined {
  return catalog.items.find((i) => i.id === itemId);
}

function itemRefOf(action: ActionIntent): string | undefined {
  const fromParams = action.parameters?.itemId;
  if (typeof fromParams === 'string' && fromParams.length > 0) return fromParams;
  if (typeof action.toolId === 'string' && action.toolId.length > 0) return action.toolId;
  const fromTarget = action.targetIds?.[0];
  if (typeof fromTarget === 'string' && fromTarget.length > 0) return fromTarget;
  return undefined;
}

function resource(entity: EntityState, key: string): number {
  return entity.resources[key] ?? 0;
}

/** Clamped resource move. The engine clamps at 0 too; this keeps ceilings honest. */
function adjust(entity: EntityState, key: string, delta: number, max?: number): void {
  const next = resource(entity, key) + delta;
  entity.resources[key] = max === undefined ? Math.max(0, next) : Math.min(max, Math.max(0, next));
}

/** Rarity → a base unit value. Authored, not rolled. */
const RARITY_VALUE: Record<string, number> = {
  common: 10,
  uncommon: 18,
  rare: 32,
  legendary: 60,
};

function baseValue(item: ItemDefinition): number {
  return RARITY_VALUE[item.rarity] ?? 10;
}

/**
 * Apply a haggled margin to a base value, guaranteeing it MOVES the number.
 *
 * Plain rounding hid the mechanic on cheap goods: a won margin of 4% against a
 * common lot (base 10) is 10.4, which rounds straight back to 10 — so haggling
 * a bale of flax was provably pointless while looking wired. A won negotiation
 * is worth at least one coin, and a lost one costs at least one, or the verb has
 * no observable effect on exactly the goods a new factor is carrying.
 */
function applyMargin(base: number, marginPercent: number): number {
  if (marginPercent === 0) return base;
  const scaled = Math.round(base * (1 + marginPercent / 100));
  if (marginPercent > 0) return Math.max(base + 1, scaled);
  return Math.max(1, Math.min(base - 1, scaled));
}

/** Does the actor hold an item granting this verb? (The seal grants consign.) */
function holdsVerbGrantingItem(actor: EntityState, catalog: ItemCatalog, verb: string): boolean {
  for (const id of actor.inventory ?? []) {
    const item = findItem(catalog, id);
    if (item?.grantedVerbs?.includes(verb)) return true;
  }
  // Equipped items count too — read through the equipment namespace as plain
  // data rather than importing equipment-core's reader, so this module keeps a
  // type-only relationship with that package.
  const equip = world_equipped(actor);
  for (const id of equip) {
    const item = findItem(catalog, id);
    if (item?.grantedVerbs?.includes(verb)) return true;
  }
  return false;
}

/** Equipped ids for an entity, read off the entity's own statuses. */
function world_equipped(actor: EntityState): string[] {
  // equipment-core mirrors each equipped item into an `equipped-<itemId>`
  // status. Reading that prefix keeps this module free of any dependency on
  // equipment-core's module-state shape.
  return actor.statuses
    .map((s) => s.statusId)
    .filter((id) => id.startsWith('equipped-'))
    .map((id) => id.slice('equipped-'.length));
}

// ── appraise ────────────────────────────────────────────────────────────────

function appraiseHandler(action: ActionIntent, world: WorldState, catalog: ItemCatalog): ResolvedEvent[] {
  const actor = world.entities[action.actorId];
  if (!actor) return reject(action, 'actor not found', 'Only a live entity can appraise.');

  const carried = (actor.inventory ?? []).filter((id) => findItem(catalog, id));
  const ref = itemRefOf(action);
  if (!ref) {
    return reject(action, 'appraise what?', 'appraise <item-id>', { candidates: carried });
  }
  const item = findItem(catalog, ref);
  if (!item) return reject(action, `no such item: ${ref}`, 'appraise <item-id>', { candidates: carried });

  // Accuracy is a function of ledger vs the item's rarity — a common bale is
  // easy to price, a legendary instrument is not. Deterministic: no roll.
  const difficulty = Math.min(20, baseValue(item) / 4);
  const accuracy = Math.max(0, Math.min(100, Math.round(50 + (actor.stats.ledger ?? 0) * 5 - difficulty * 2)));
  const trueValue = baseValue(item);
  // A poor appraisal reports a band rather than a number — you know you do not
  // know. The band is derived, never randomised.
  const spread = Math.round((trueValue * (100 - accuracy)) / 100);

  return [
    makeEvent(action, 'merchant.item.appraised', {
      itemId: item.id,
      itemName: item.name,
      rarity: item.rarity,
      accuracy,
      estimateLow: Math.max(1, trueValue - spread),
      estimateHigh: trueValue + spread,
      provenanceOrigin: item.provenance?.origin ?? null,
      provenanceFlags: item.provenance?.flags ?? [],
      exact: spread === 0,
    }),
  ];
}

// ── haggle ──────────────────────────────────────────────────────────────────

const HAGGLE_LIQUIDITY_COST = 5;

/** world.globals key holding a margin banked against one counterparty. */
function haggleKey(counterpartyId: string): string {
  return `haggle-margin:${counterpartyId}`;
}

/** Margin points added per active companion who can read a counterparty's book. */
const LEDGER_READING_MARGIN_BONUS = 5;

/** The pack ability tag Tally-Clerk Vessa carries (content.ts). */
const LEDGER_READING_ABILITY = 'ledger-reading';

/**
 * How many ACTIVE companions are reading the other side's book.
 *
 * Deliberately a pack-local read of companion-core's party state rather than a
 * use of its AbilityModifiers bundle: six of the seven engine modifier fields
 * (`commerceGainBonus` among them) are computed and then read by nothing —
 * companion-core documents that gap and defers it to a wave that threads both
 * modifier bundles into their resolution functions at once. Wiring Vessa to
 * `trade-advantage` would have produced a companion who looked economic in the
 * data and changed no price in the game, which is the exact class of defect
 * this pack exists to catch.
 */
function ledgerReadersInParty(world: WorldState): number {
  return getPartyState(world).companions.filter(
    (c) => c.active && c.abilityTags.includes(LEDGER_READING_ABILITY),
  ).length;
}

function checkCounterparty(
  action: ActionIntent,
  actor: EntityState,
  target: EntityState | undefined,
  missingReason: string,
  missingHint: string,
  selfReason: string,
): ResolvedEvent[] | null {
  if (!target) return reject(action, missingReason, missingHint);
  if (target.id === actor.id) {
    return reject(action, selfReason, 'Choose a counterparty other than yourself.', { targetId: target.id });
  }
  if (target.zoneId !== actor.zoneId) {
    return reject(action, `${target.name} is not here`, 'You have to be in the same zone to deal with them.', { targetId: target.id });
  }
  if (typeof target.resources?.hp === 'number' && target.resources.hp <= 0) {
    return reject(action, `${target.name} is defeated`, 'You cannot deal with someone who is down.', { targetId: target.id });
  }
  return null;
}

function haggleHandler(action: ActionIntent, world: WorldState): ResolvedEvent[] {
  const actor = world.entities[action.actorId];
  if (!actor) return reject(action, 'actor not found', 'Only a live entity can haggle.');

  const available = resource(actor, 'liquidity');
  if (available < HAGGLE_LIQUIDITY_COST) {
    // Contesting a price requires HAGGLE_LIQUIDITY_COST (5) liquidity. You
    // cannot push on a price without enough working capital behind you.
    return reject(
      action,
      `not enough liquidity to push with (${available}/${HAGGLE_LIQUIDITY_COST})`,
      `Need at least ${HAGGLE_LIQUIDITY_COST} liquidity to haggle. Underwrite a counterparty, honour an open consignment, or let liquidity recover before contesting a price.`,
      { required: HAGGLE_LIQUIDITY_COST, available },
    );
  }

  const targetId = action.targetIds?.[0];
  const target = targetId ? world.entities[targetId] : undefined;
  const badTarget = checkCounterparty(action, actor, target, 'haggle with whom?', 'haggle <npc-id>', 'cannot haggle with yourself');
  if (badTarget) return badTarget;
  const counterparty = target!;

  adjust(actor, 'liquidity', -HAGGLE_LIQUIDITY_COST);

  // tongue vs their ledger, clamped. Deterministic — the same pairing always
  // yields the same margin, so a replay reproduces the price.
  //
  // A companion who reads ledgers adds to the RAW figure and the clamp is
  // applied once, afterwards. Clamping first and then adding would quietly
  // raise this verb's documented ceiling from 25 to 30 — the same
  // evaluate-the-threshold-against-the-wrong-value trap that let seizure ease
  // the lien it was collecting against (see tickObligations).
  const readers = ledgerReadersInParty(world);
  const companionBonus = readers * LEDGER_READING_MARGIN_BONUS;
  const raw = (actor.stats.tongue ?? 0) * 3 - (counterparty.stats.ledger ?? 0) * 2 + companionBonus;
  const margin = Math.max(-15, Math.min(25, raw));

  // The margin is BANKED against this counterparty and consumed by the next
  // `consign` with them (see consignHandler). Before the P8 audit this verb
  // spent liquidity and emitted a percentage that nothing read — a number in the
  // log, not a mechanic. Banking it makes haggle-then-consign a real sequence:
  // you talk the terms up before you hand the goods over.
  world.globals[haggleKey(counterparty.id)] = margin;

  return [
    makeEvent(action, 'merchant.price.haggled', {
      counterparty: counterparty.id,
      counterpartyName: counterparty.name,
      marginPercent: margin,
      liquiditySpent: HAGGLE_LIQUIDITY_COST,
      won: margin > 0,
      // Stated so the player can see what the clerk at their shoulder bought
      // them, and so a test can assert the companion changed the PRICE rather
      // than merely appearing in the party roster.
      companionMarginBonus: companionBonus,
      ledgerReaders: readers,
      // Stated in the event so a UI can tell the player what it bought them.
      appliesToNextConsignWith: counterparty.id,
    }, { targetIds: [counterparty.id] }),
  ];
}

// ── consign ─────────────────────────────────────────────────────────────────

function consignHandler(
  action: ActionIntent,
  world: WorldState,
  catalog: ItemCatalog,
  termTicks: number,
): ResolvedEvent[] {
  const actor = world.entities[action.actorId];
  if (!actor) return reject(action, 'actor not found', 'Only a live entity can consign.');

  // The seal is the licence. Once revoked, even a stray seal cannot reopen
  // consignment; without a seal you are cash-on-the-barrel only, which is the
  // Warrens' whole pitch — and the reason seizing the seal hurts.
  if (world.globals['seal-revoked']) {
    return reject(
      action,
      'your guild seal has been revoked — nobody will hold goods against your word',
      'The Assay Guild struck your name off the rolls.',
    );
  }
  if (!holdsVerbGrantingItem(actor, catalog, 'consign')) {
    return reject(
      action,
      'no guild seal — nobody will hold goods against your word',
      'Register with the Assay Guild to consign.',
    );
  }

  const lien = resource(actor, 'lien');
  if (lien >= SEIZURE_THRESHOLD) {
    return reject(
      action,
      `too encumbered to consign — your lien (${lien}/${SEIZURE_THRESHOLD}) is public`,
      `Bring your lien below ${SEIZURE_THRESHOLD} before consigning more goods.`,
      { lien, threshold: SEIZURE_THRESHOLD },
    );
  }

  const carried = (actor.inventory ?? []).filter((id) => findItem(catalog, id));
  const ref = itemRefOf(action);
  if (!ref) {
    return reject(action, 'consign what?', 'consign <item-id> <broker-id>', { candidates: carried });
  }
  if (!(actor.inventory ?? []).includes(ref)) {
    return reject(
      action,
      `not carrying ${ref}`,
      'You can only consign goods in hand: consign <item-id> <broker-id>.',
      { candidates: carried },
    );
  }
  const item = findItem(catalog, ref);
  if (!item) return reject(action, `no such item: ${ref}`, 'consign <item-id> <broker-id>', { candidates: carried });

  const counterpartyId = action.targetIds?.[0];
  const counterparty = counterpartyId ? world.entities[counterpartyId] : undefined;
  const badCounterparty = checkCounterparty(
    action,
    actor,
    counterparty,
    'consign to whom?',
    'consign <item-id> <broker-id>',
    'cannot consign goods to yourself',
  );
  if (badCounterparty) return badCounterparty;
  const broker = counterparty!;

  const state = mutable(world);
  const id = `obl-${state.nextId++}`;

  // Consume any margin banked by a prior `haggle` with THIS counterparty. The
  // margin is spent whether or not it helped, so haggling badly and then
  // consigning anyway costs you — which is the point of contesting a price.
  const bankedKey = haggleKey(broker.id);
  const banked = typeof world.globals[bankedKey] === 'number' ? (world.globals[bankedKey] as number) : 0;
  delete world.globals[bankedKey];
  const base = baseValue(item);
  const value = applyMargin(base, banked);

  const dueTick = world.meta.tick + termTicks;

  // The goods LEAVE your hands now. That is the whole risk: you are holding a
  // promise instead of an object. Remove ONE unit — a factor carrying three
  // salt blocks and consigning one keeps two.
  const inventory = [...(actor.inventory ?? [])];
  inventory.splice(inventory.indexOf(ref), 1);
  actor.inventory = inventory;

  state.obligations.push({
    id,
    itemId: item.id,
    counterparty: broker.id,
    value,
    dueTick,
    issuedTick: world.meta.tick,
    status: 'open',
  });

  return [
    makeEvent(action, 'merchant.contract.consigned', {
      obligationId: id,
      itemId: item.id,
      itemName: item.name,
      counterparty: broker.id,
      counterpartyName: broker.name,
      value,
      baseValue: base,
      haggledMarginPercent: banked,
      dueTick,
      termTicks,
    }, { targetIds: [broker.id] }),
  ];
}

// ── underwrite ──────────────────────────────────────────────────────────────

function underwriteHandler(action: ActionIntent, world: WorldState, termTicks: number): ResolvedEvent[] {
  const actor = world.entities[action.actorId];
  if (!actor) return reject(action, 'actor not found', 'Only a live entity can underwrite.');

  if (world.globals['seal-revoked']) {
    return reject(
      action,
      'your guild seal has been revoked — nobody will accept your underwriting',
      'The Assay Guild struck your name off the rolls.',
    );
  }

  const lien = resource(actor, 'lien');
  if (lien >= SEIZURE_THRESHOLD) {
    return reject(
      action,
      `nobody will accept your guarantee at lien ${lien}/${SEIZURE_THRESHOLD}`,
      `Bring your lien below ${SEIZURE_THRESHOLD} before underwriting another counterparty.`,
      { lien, threshold: SEIZURE_THRESHOLD },
    );
  }

  const targetId = action.targetIds?.[0];
  const target = targetId ? world.entities[targetId] : undefined;
  const badTarget = checkCounterparty(
    action,
    actor,
    target,
    'underwrite whose risk?',
    'underwrite <npc-id>',
    'cannot underwrite yourself',
  );
  if (badTarget) return badTarget;
  const counterparty = target!;

  const existingPolicy = getContractState(world).underwritten.find(
    (p) => !p.claimed && p.counterparty === counterparty.id,
  );
  if (existingPolicy) {
    const matureTick = existingPolicy.issuedTick + termTicks;
    const remainingTicks = Math.max(0, matureTick - world.meta.tick);
    const maturityHint =
      remainingTicks > 0
        ? `Wait ${remainingTicks} more tick(s) (until tick ${matureTick}) for the active policy to mature before underwriting this counterparty again.`
        : 'Move to advance the obligation clock so the matured policy settles before underwriting this counterparty again.';
    return reject(
      action,
      `already underwriting ${counterparty.name}`,
      maturityHint,
      { counterparty: counterparty.id, policyId: existingPolicy.id, matureTick, remainingTicks },
    );
  }

  // Premium scales with your standing — a well-vouched factor is worth paying.
  // Exposure scales with the premium: the better the fee, the worse the claim.
  const premium = 6 + (actor.stats.standing ?? 0) * 2;
  const exposure = premium * 2;

  const state = mutable(world);
  const id = `pol-${state.nextId++}`;
  state.underwritten.push({
    id,
    counterparty: counterparty.id,
    premium,
    exposure,
    issuedTick: world.meta.tick,
    claimed: false,
  });

  adjust(actor, 'liquidity', premium, 100);

  return [
    makeEvent(action, 'merchant.risk.underwritten', {
      policyId: id,
      counterparty: counterparty.id,
      counterpartyName: counterparty.name,
      premium,
      exposure,
    }, { targetIds: [counterparty.id] }),
  ];
}

// ── audit ───────────────────────────────────────────────────────────────────

function auditHandler(action: ActionIntent, world: WorldState, catalog: ItemCatalog): ResolvedEvent[] {
  const actor = world.entities[action.actorId];
  if (!actor) return reject(action, 'actor not found', 'Only a live entity can audit.');

  if (!holdsVerbGrantingItem(actor, catalog, 'audit')) {
    return reject(action, 'no ledger book to audit from', 'You need your ledger book in hand.');
  }

  const state = getContractState(world);
  const tick = world.meta.tick;
  const open = state.obligations.filter((o) => o.status === 'open');
  const overdue = open.filter((o) => tick > o.dueTick);
  const receivable = open.reduce((sum, o) => sum + o.value, 0);
  const exposure = state.underwritten
    .filter((p) => !p.claimed)
    .reduce((sum, p) => sum + p.exposure, 0);

  // The player-facing verifier. Engine-internal only — this reconciles the
  // factor's OWN books. A ledger driver hearing `merchant.audit.requested`
  // performs the on-chain reconcile separately, outside the tick.
  const discrepancies: string[] = [];
  for (const o of overdue) {
    discrepancies.push(`${o.id}: ${o.itemId} to ${o.counterparty} overdue by ${tick - o.dueTick} tick(s)`);
  }
  if (resource(actor, 'lien') >= SEIZURE_THRESHOLD) {
    discrepancies.push(`lien ${resource(actor, 'lien')} is at or past the seizure threshold ${SEIZURE_THRESHOLD}`);
  }

  return [
    makeEvent(action, 'merchant.audit.requested', {
      districtZoneId: actor.zoneId ?? null,
      openCount: open.length,
      overdueCount: overdue.length,
      receivable,
      underwritingExposure: exposure,
      coin: resource(actor, 'coin'),
      liquidity: resource(actor, 'liquidity'),
      lien: resource(actor, 'lien'),
      discrepancies,
      balanced: discrepancies.length === 0,
    }),
  ];
}

// ── The obligation clock: accrual, honour, default, seizure ─────────────────

/**
 * Advance the obligation clock one step and return the events it produced.
 *
 * Called off the world's own event stream (see `register`), never on a timer.
 * Every decision here is deterministic:
 *   - lien accrues by `overdueTicks * value / 10`, floored, per overdue item
 *   - an obligation honoured on time pays its value and clears
 *   - seizure at lien >= SEIZURE_THRESHOLD takes the obligation whose itemId
 *     sorts LOWEST, not the first in iteration order and not a random pick
 */
export function tickObligations(
  world: WorldState,
  tick: number,
  options: { termTicks?: number; statuses?: ContractStatusOps } = {},
): ResolvedEvent[] {
  const termTicks = options.termTicks ?? DEFAULT_TERM_TICKS;
  const statuses = options.statuses;
  const state = peek(world);
  // Policies mature on this clock too, so a world with policies but no
  // obligations still needs a pass.
  if (!state) return [];
  const hasWork =
    (Array.isArray(state.obligations) && state.obligations.length > 0) ||
    (Array.isArray(state.underwritten) && state.underwritten.length > 0);
  if (!hasWork) return [];

  const player = world.entities[world.playerId];
  if (!player) return [];

  const events: ResolvedEvent[] = [];
  const base = (type: string, payload: Record<string, unknown>): ResolvedEvent => ({
    id: '', tick, type, actorId: world.playerId, payload,
  });

  // The lien BEFORE any consequence lands this step. Both thresholds are
  // evaluated against this, not against the running value — otherwise the
  // ordering silently disables the more severe consequence: seizure at 70 eases
  // the lien, so a factor arriving at exactly 90 would drop to ~80 and the
  // revocation check below could NEVER fire. The thresholds are meant to
  // escalate (70 costs you an asset, 90 costs you the seal); at 90 both are
  // owed. Caught by the revocation test, which would otherwise have pinned an
  // unreachable branch as working.
  const lienAtEntry = resource(player, 'lien');

  // 1. Accrue lien on everything overdue.
  for (const o of state.obligations) {
    if (o.status !== 'open' || tick <= o.dueTick) continue;
    const overdueTicks = tick - o.dueTick;
    const accrual = Math.floor((overdueTicks * o.value) / 10);
    if (accrual <= 0) continue;
    const before = resource(player, 'lien');
    adjust(player, 'lien', accrual, 100);
    const after = resource(player, 'lien');
    if (after !== before) {
      events.push(base('merchant.lien.accrued', {
        obligationId: o.id, itemId: o.itemId, overdueTicks, accrued: after - before, lien: after,
      }));
    }
  }

  // 2. Seizure. Deterministic victim: lowest itemId among open obligations.
  if (lienAtEntry >= SEIZURE_THRESHOLD) {
    const open = state.obligations.filter((o) => o.status === 'open');
    if (open.length > 0) {
      const victim = [...open].sort((a, b) => (a.itemId < b.itemId ? -1 : a.itemId > b.itemId ? 1 : 0))[0];
      victim.status = 'seized';
      // Seizure eases the lien it was taken against — the Guild is collecting,
      // not punishing.
      adjust(player, 'lien', -Math.min(20, victim.value), 100);
      events.push(base('merchant.instrument.seized', {
        obligationId: victim.id, itemId: victim.itemId, value: victim.value, lien: resource(player, 'lien'),
      }));
    }
  }

  // 3. Underwriting claims MATURE. A policy is a bet that the party you
  //    guaranteed stays good; past its term it resolves either way.
  //
  //    Before the P8 audit this never happened: `claimed` was written `false` at
  //    issue and nothing ever set it, so `underwrite` was pure upside — free
  //    liquidity with a documented downside that could not occur. A verb whose
  //    stated risk is unreachable is not a risk mechanic.
  for (const policy of state.underwritten) {
    if (policy.claimed || tick < policy.issuedTick + termTicks) continue;
    policy.claimed = true;
    // Deterministic: the claim fires iff the party you guaranteed has actually
    // defaulted on something. No roll.
    const wentBad = state.obligations.some(
      (o) => o.counterparty === policy.counterparty && o.status === 'defaulted',
    );
    if (wentBad) {
      adjust(player, 'lien', policy.exposure, 100);
      events.push(base('merchant.risk.claimed', {
        policyId: policy.id, counterparty: policy.counterparty,
        exposure: policy.exposure, lien: resource(player, 'lien'),
      }));
    } else {
      events.push(base('merchant.risk.lapsed', {
        policyId: policy.id, counterparty: policy.counterparty, premiumKept: policy.premium,
      }));
    }
  }

  // 4. The `encumbered` status — lien heavy enough that everyone can smell it.
  //    Defined in content.ts since P3 and applied by nothing until the P8 audit.
  if (statuses) {
    // Gated on the ENTRY lien, like the two thresholds above and for the same
    // reason: step 2's seizure eases the lien it collects against, so reading the
    // CURRENT value here meant a factor who arrived at exactly 70 had already
    // dropped to ~60 by the time this ran and was never marked. Second time this
    // exact ordering trap has bitten in this file.
    const marked = player.statuses.some((s) => s.statusId === 'encumbered');
    if (lienAtEntry >= SEIZURE_THRESHOLD && !marked) {
      statuses.apply(player, 'encumbered', tick);
      events.push(base('merchant.factor.encumbered', { lien: lienAtEntry, threshold: SEIZURE_THRESHOLD }));
    } else if (lienAtEntry < SEIZURE_THRESHOLD && marked) {
      statuses.remove(player, 'encumbered', tick);
      events.push(base('merchant.factor.unencumbered', { lien: lienAtEntry }));
    }
  }

  // 5. Revocation — the soft fail. Announced once, and gated on the ENTRY
  //    lien so step 2's collection cannot suppress it.
  if (lienAtEntry >= REVOCATION_THRESHOLD && !world.globals['seal-revoked']) {
    world.globals['seal-revoked'] = true;
    const held = (player.inventory ?? []).includes('guild-seal');
    if (held) player.inventory = (player.inventory ?? []).filter((i) => i !== 'guild-seal');

    const equippedStatusId = 'equipped-guild-seal';
    const equippedStatus = player.statuses.some((s) => s.statusId === equippedStatusId);
    if (equippedStatus) {
      if (statuses) {
        statuses.remove(player, equippedStatusId, tick);
      } else {
        player.statuses = player.statuses.filter((s) => s.statusId !== equippedStatusId);
      }
    }

    let equippedInLoadout = false;
    let inventoryInLoadout = false;
    const equipNs = world.modules['equipment-core'] as {
      loadouts?: Record<string, {
        equipped?: Record<string, string | null | undefined>;
        inventory?: string[];
      }>;
    } | undefined;
    const loadout = equipNs?.loadouts?.[player.id];
    if (loadout && typeof loadout === 'object') {
      if (loadout.equipped && typeof loadout.equipped === 'object' && !Array.isArray(loadout.equipped)) {
        for (const slot of Object.keys(loadout.equipped)) {
          if (loadout.equipped[slot] === 'guild-seal') {
            loadout.equipped[slot] = null;
            equippedInLoadout = true;
          }
        }
      }
      if (Array.isArray(loadout.inventory) && loadout.inventory.includes('guild-seal')) {
        loadout.inventory = loadout.inventory.filter((id) => id !== 'guild-seal');
        inventoryInLoadout = true;
      }
    }

    const equippedRemoved = equippedStatus || equippedInLoadout;
    events.push(base('merchant.seal.revoked', {
      lien: resource(player, 'lien'),
      threshold: REVOCATION_THRESHOLD,
      sealTaken: held || equippedRemoved || inventoryInLoadout,
      equippedSealRemoved: equippedRemoved,
    }));
  }

  return events;
}

/**
 * Honour an obligation: the counterparty pays, the factor is made whole.
 * Exported so quests/dialogue can resolve a specific contract; the module also
 * honours nothing automatically (a promise kept is a thing that happens TO you).
 */
export function honourObligation(world: WorldState, obligationId: string, tick: number): ResolvedEvent[] {
  const state = peek(world);
  const obligation = state?.obligations.find((o) => o.id === obligationId && o.status === 'open');
  if (!state || !obligation) return [];
  const player = world.entities[world.playerId];
  if (!player) return [];

  obligation.status = 'honoured';
  adjust(player, 'coin', obligation.value);
  adjust(player, 'liquidity', Math.floor(obligation.value / 2), 100);

  return [{
    id: '', tick, type: 'merchant.contract.honoured', actorId: world.playerId,
    payload: {
      obligationId: obligation.id,
      itemId: obligation.itemId,
      counterparty: obligation.counterparty,
      value: obligation.value,
      onTime: tick <= obligation.dueTick,
    },
  }];
}

/** Default an obligation: it lapses unpaid. Standing suffers; lien lands. */
export function defaultObligation(world: WorldState, obligationId: string, tick: number): ResolvedEvent[] {
  const state = peek(world);
  const obligation = state?.obligations.find((o) => o.id === obligationId && o.status === 'open');
  if (!state || !obligation) return [];
  const player = world.entities[world.playerId];
  if (!player) return [];

  obligation.status = 'defaulted';
  adjust(player, 'lien', Math.floor(obligation.value / 2), 100);

  return [{
    id: '', tick, type: 'merchant.contract.defaulted', actorId: world.playerId,
    payload: {
      obligationId: obligation.id,
      itemId: obligation.itemId,
      counterparty: obligation.counterparty,
      value: obligation.value,
      lien: resource(player, 'lien'),
    },
  }];
}

// ── The module ──────────────────────────────────────────────────────────────

/**
 * contract-core — obligations, liens, and the five commerce verbs.
 *
 * Registers `appraise`, `haggle`, `consign`, `underwrite`, `audit`, and drives
 * the obligation clock off the world's own event stream. Emits the checkpoint
 * event vocabulary a ledger driver can subscribe to, while knowing nothing
 * about ledgers.
 *
 * ── Checkpoint event vocabulary (the entire coupling surface) ───────────────
 *   merchant.books.opened        — registration complete (a driver's enable())
 *   merchant.contract.consigned  — obligation created (an escrow mirror)
 *   merchant.contract.honoured   — obligation paid (an escrow finish)
 *   merchant.contract.defaulted  — obligation lapsed (an escrow cancel)
 *   merchant.instrument.seized   — asset taken at the lien threshold (a burn)
 *   merchant.audit.requested     — the player ran the verifier
 *   merchant.lien.accrued        — pressure moved
 *   merchant.seal.revoked        — the soft fail
 *   merchant.item.appraised / merchant.price.haggled / merchant.risk.underwritten
 */
export function createContractCore(config: ContractCoreConfig): EngineModule {
  const termTicks = config.termTicks ?? DEFAULT_TERM_TICKS;

  return {
    id: 'contract-core',
    version: '1.0.0',
    dependsOn: ['status-core'],

    register(ctx) {
      ctx.actions.registerVerb('appraise', (action, world) => appraiseHandler(action, world, config.catalog));
      ctx.actions.registerVerb('haggle', (action, world) => haggleHandler(action, world));
      ctx.actions.registerVerb('consign', (action, world) => consignHandler(action, world, config.catalog, termTicks));
      ctx.actions.registerVerb('underwrite', (action, world) => underwriteHandler(action, world, termTicks));
      ctx.actions.registerVerb('audit', (action, world) => auditHandler(action, world, config.catalog));

      // The obligation clock rides zone entry — the moment a factor moves is
      // the moment the world gets to notice what they owe. Deliberately NOT a
      // per-tick hook: there is no tick event to subscribe to (advanceTick only
      // increments meta.tick), and hanging this off movement keeps it on the
      // resolved event stream where replay reproduces it exactly.
      ctx.events.on('world.zone.entered', (event, world) => {
        for (const produced of tickObligations(world, event.tick, { termTicks, statuses: config.statuses })) {
          ctx.events.emit(produced);
        }
      });

      // NO registered namespace default. A world where nothing is ever
      // consigned never materialises world.modules['contract-core'] at all —
      // the npc-agency / item-chronicle-core contract, which keeps a pack that
      // merely INCLUDES this module byte-identical to one that does not until
      // the first obligation actually exists.
    },
  };
}
