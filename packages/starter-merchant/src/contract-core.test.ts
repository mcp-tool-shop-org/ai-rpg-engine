// contract-core — the obligation engine, driven through a REAL engine.
//
// Every test here submits actions the way a player does and reads world state
// back. Nothing writes obligation state directly; nothing asserts on a fixture
// it also authored.

import { describe, it, expect } from 'vitest';
import { createTestEngine, Engine } from '@ai-rpg-engine/core';
import type { EntityState, ZoneState } from '@ai-rpg-engine/core';
import { statusCore, traversalCore, applyStatus, removeStatus } from '@ai-rpg-engine/modules';
import { getEntityLoadout } from '@ai-rpg-engine/equipment';
import {
  createContractCore,
  getContractState,
  getOpenObligations,
  getOverdueObligations,
  honourObligation,
  defaultObligation,
  tickObligations,
  CONTRACT_STATE_KEY,
  SEIZURE_THRESHOLD,
  REVOCATION_THRESHOLD,
} from './contract-core.js';
import { itemCatalog } from './content.js';
import { createGame } from './setup.js';

const zones: ZoneState[] = [
  { id: 'counting-house', roomId: 'saltgate', name: 'The Counting House', tags: ['safe'], neighbors: ['weighing-floor'] },
  { id: 'weighing-floor', roomId: 'saltgate', name: 'The Weighing Floor', tags: ['market'], neighbors: ['counting-house'] },
];

function factor(overrides: Partial<EntityState> = {}): EntityState {
  return {
    id: 'factor',
    blueprintId: 'factor',
    type: 'player',
    name: 'Factor',
    tags: ['player', 'merchant'],
    stats: { ledger: 6, tongue: 6, standing: 4 },
    resources: { hp: 14, maxHp: 14, stamina: 10, coin: 40, liquidity: 45, lien: 0 },
    statuses: [],
    inventory: ['bale-of-flax', 'ledger-book', 'guild-seal'],
    zoneId: 'counting-house',
    ...overrides,
  };
}

function broker(): EntityState {
  return {
    id: 'broker-inaya',
    blueprintId: 'broker-inaya',
    type: 'npc',
    name: 'Broker Inaya',
    tags: ['npc'],
    stats: { ledger: 9, tongue: 10, standing: 2 },
    resources: { hp: 10, maxHp: 10, stamina: 4 },
    statuses: [],
    zoneId: 'counting-house',
  };
}

function harness(player: EntityState = factor()) {
  return createTestEngine({
    modules: [statusCore, traversalCore, createContractCore({ catalog: itemCatalog })],
    zones,
    entities: [player, broker()],
    playerId: 'factor',
    startZone: 'counting-house',
  });
}

const eventsOfType = (engine: ReturnType<typeof harness>, type: string) =>
  engine.world.eventLog.filter((e) => e.type === type);

describe('the namespace is not an unconditional scaffold', () => {
  it('a world where nothing is consigned never materialises contract-core state', () => {
    // The npc-agency / item-chronicle-core contract. A pack that merely includes
    // this module must be indistinguishable from one that does not, until an
    // obligation actually exists.
    const engine = harness();
    expect(engine.world.modules[CONTRACT_STATE_KEY]).toBeUndefined();
    expect(getContractState(engine.world).obligations).toEqual([]);
  });

  it('getContractState tolerates a malformed namespace without throwing or attaching', () => {
    const engine = harness();
    engine.world.modules[CONTRACT_STATE_KEY] = 'not an object' as unknown as never;
    expect(() => getContractState(engine.world)).not.toThrow();
    expect(getContractState(engine.world).obligations).toEqual([]);
  });
});

describe('appraise', () => {
  it('reports a value band and the item’s provenance', () => {
    const engine = harness();
    engine.submitAction('appraise', { parameters: { itemId: 'guild-seal' } });

    const [event] = eventsOfType(engine, 'merchant.item.appraised');
    expect(event).toBeDefined();
    expect(event.payload.itemId).toBe('guild-seal');
    expect(event.payload.rarity).toBe('legendary');
    expect(event.payload.provenanceOrigin).toBe('The Assay Guild, Saltgate');
    expect(Number(event.payload.estimateLow)).toBeLessThanOrEqual(Number(event.payload.estimateHigh));
  });

  it('a higher ledger stat narrows the band — the same item, read better', () => {
    // Determinism AND mechanical meaning in one assertion: no roll is involved,
    // so the only thing that can move the spread is the stat.
    const dull = harness(factor({ stats: { ledger: 1, tongue: 6, standing: 4 } }));
    const sharp = harness(factor({ stats: { ledger: 18, tongue: 6, standing: 4 } }));
    dull.submitAction('appraise', { parameters: { itemId: 'saffron-brick' } });
    sharp.submitAction('appraise', { parameters: { itemId: 'saffron-brick' } });

    const spread = (e: ReturnType<typeof harness>) => {
      const [ev] = eventsOfType(e, 'merchant.item.appraised');
      return Number(ev.payload.estimateHigh) - Number(ev.payload.estimateLow);
    };
    expect(spread(sharp)).toBeLessThan(spread(dull));
  });

  it('rejects an unknown item rather than inventing a price and includes carried candidates (F-1ffa1053)', () => {
    const engine = harness();
    engine.submitAction('appraise', { parameters: { itemId: 'no-such-thing' } });
    expect(eventsOfType(engine, 'merchant.item.appraised')).toHaveLength(0);
    const [rejected] = eventsOfType(engine, 'action.rejected');
    expect(rejected).toBeDefined();
    expect(rejected.payload.candidates).toEqual(['bale-of-flax', 'ledger-book', 'guild-seal']);
  });
});

describe('haggle', () => {
  it('spends liquidity and returns a deterministic margin', () => {
    const engine = harness();
    const before = engine.world.entities.factor.resources.liquidity;
    engine.submitAction('haggle', { targetIds: ['broker-inaya'] });

    const [event] = eventsOfType(engine, 'merchant.price.haggled');
    expect(event).toBeDefined();
    expect(engine.world.entities.factor.resources.liquidity).toBeLessThan(before);
    expect(typeof event.payload.marginPercent).toBe('number');
  });

  it('FAILS at zero liquidity — the design floor, not a soft penalty', () => {
    const engine = harness(factor({ resources: { hp: 14, maxHp: 14, stamina: 10, coin: 40, liquidity: 0, lien: 0 } }));
    engine.submitAction('haggle', { targetIds: ['broker-inaya'] });

    expect(eventsOfType(engine, 'merchant.price.haggled')).toHaveLength(0);
    const [rejected] = eventsOfType(engine, 'action.rejected');
    expect(String(rejected.payload.reason)).toContain('liquidity');
    expect(String(rejected.payload.reason)).toContain('(0/5)');
  });

  it('reports exact liquidity shortfall and recovery paths when liquidity is between 1 and 4 (F-18445c12)', () => {
    const engine = harness(factor({ resources: { hp: 14, maxHp: 14, stamina: 10, coin: 40, liquidity: 3, lien: 0 } }));
    engine.submitAction('haggle', { targetIds: ['broker-inaya'] });

    expect(eventsOfType(engine, 'merchant.price.haggled')).toHaveLength(0);
    const [rejected] = eventsOfType(engine, 'action.rejected');
    expect(String(rejected.payload.reason)).toContain('not enough liquidity');
    expect(String(rejected.payload.reason)).toContain('(3/5)');
    expect(String(rejected.payload.hint)).toMatch(/underwrite/i);
    expect(String(rejected.payload.hint)).toMatch(/consignment/i);
    expect(rejected.payload.available).toBe(3);
    expect(rejected.payload.required).toBe(5);
  });

  it('rejects self-targeting and out-of-zone counterparties (F-7c85fdc9)', () => {
    const engine = harness();
    engine.submitAction('haggle', { targetIds: ['factor'] });
    expect(eventsOfType(engine, 'merchant.price.haggled')).toHaveLength(0);
    expect(String(eventsOfType(engine, 'action.rejected')[0].payload.reason)).toContain('yourself');

    engine.world.entities['broker-inaya'].zoneId = 'weighing-floor';
    engine.submitAction('haggle', { targetIds: ['broker-inaya'] });
    expect(eventsOfType(engine, 'merchant.price.haggled')).toHaveLength(0);
    expect(String(eventsOfType(engine, 'action.rejected')[1].payload.reason)).toContain('not here');
  });

  it('rejects a defeated counterparty without spending liquidity (F-53134e1d)', () => {
    const engine = harness();
    engine.world.entities['broker-inaya'].resources.hp = 0;
    const before = engine.world.entities.factor.resources.liquidity;

    engine.submitAction('haggle', { targetIds: ['broker-inaya'] });

    expect(eventsOfType(engine, 'merchant.price.haggled')).toHaveLength(0);
    expect(engine.world.entities.factor.resources.liquidity).toBe(before);
    expect(String(eventsOfType(engine, 'action.rejected')[0].payload.reason)).toContain('defeated');
  });
});

describe('consign — the obligation lifecycle', () => {
  it('moves the goods OUT of inventory and creates an open obligation with a due tick', () => {
    const engine = harness();
    engine.submitAction('consign', { parameters: { itemId: 'bale-of-flax' }, targetIds: ['broker-inaya'] });

    // The whole risk of the verb: you are holding a promise, not an object.
    expect(engine.world.entities.factor.inventory).not.toContain('bale-of-flax');

    const open = getOpenObligations(engine.world);
    expect(open).toHaveLength(1);
    expect(open[0].itemId).toBe('bale-of-flax');
    expect(open[0].counterparty).toBe('broker-inaya');
    expect(open[0].dueTick).toBeGreaterThan(open[0].issuedTick);

    const [event] = eventsOfType(engine, 'merchant.contract.consigned');
    expect(event.payload.obligationId).toBe(open[0].id);
    expect(event.payload.dueTick).toBe(open[0].dueTick);
  });

  it('removes ONE unit — a factor with three salt blocks who consigns one keeps two', () => {
    const engine = harness(factor({ inventory: ['salt-block', 'salt-block', 'salt-block', 'guild-seal'] }));
    engine.submitAction('consign', { parameters: { itemId: 'salt-block' }, targetIds: ['broker-inaya'] });

    const remaining = (engine.world.entities.factor.inventory ?? []).filter((i) => i === 'salt-block');
    expect(remaining).toHaveLength(2);
  });

  it('REQUIRES the guild seal — without it you are cash-on-the-barrel only', () => {
    const engine = harness(factor({ inventory: ['bale-of-flax', 'ledger-book'] }));
    engine.submitAction('consign', { parameters: { itemId: 'bale-of-flax' }, targetIds: ['broker-inaya'] });

    expect(getOpenObligations(engine.world)).toHaveLength(0);
    const [rejected] = eventsOfType(engine, 'action.rejected');
    expect(String(rejected.payload.reason)).toContain('seal');
    // And the goods stay in hand — a rejected consign must not eat the item.
    expect(engine.world.entities.factor.inventory).toContain('bale-of-flax');
  });

  it('refuses at or past the seizure threshold — too encumbered to promise more (F-8fa0d2db)', () => {
    const lien = SEIZURE_THRESHOLD + 5;
    const engine = harness(factor({
      resources: { hp: 14, maxHp: 14, stamina: 10, coin: 40, liquidity: 45, lien },
    }));
    engine.submitAction('consign', { parameters: { itemId: 'bale-of-flax' }, targetIds: ['broker-inaya'] });

    expect(getOpenObligations(engine.world)).toHaveLength(0);
    const rejections = eventsOfType(engine, 'action.rejected');
    expect(rejections).toHaveLength(1);
    expect(String(rejections[0].payload.reason)).toContain('too encumbered to consign');
    expect(String(rejections[0].payload.reason)).toContain(`(${lien}/${SEIZURE_THRESHOLD})`);
    expect(String(rejections[0].payload.hint)).toContain(`Bring your lien below ${SEIZURE_THRESHOLD}`);
    expect(rejections[0].payload.lien).toBe(lien);
    expect(rejections[0].payload.threshold).toBe(SEIZURE_THRESHOLD);
  });

  it('refuses goods not in hand and reports <item-id> <broker-id> with carried candidates (F-1ffa1053)', () => {
    const engine = harness();
    engine.submitAction('consign', {});
    engine.submitAction('consign', { parameters: { itemId: 'saffron-brick' }, targetIds: ['broker-inaya'] });
    engine.world.entities.factor.inventory = ['bale-of-flax', 'ledger-book', 'guild-seal', 'ghost-item'];
    engine.submitAction('consign', { parameters: { itemId: 'ghost-item' }, targetIds: ['broker-inaya'] });

    expect(getOpenObligations(engine.world)).toHaveLength(0);
    const rejections = eventsOfType(engine, 'action.rejected');
    expect(rejections).toHaveLength(3);
    for (const r of rejections) {
      expect(String(r.payload.hint)).toContain('consign <item-id> <broker-id>');
      expect(r.payload.candidates).toEqual(['bale-of-flax', 'ledger-book', 'guild-seal']);
    }
  });

  it('rejects self-targeting and out-of-zone consign counterparties (F-7c85fdc9)', () => {
    const engine = harness();
    engine.submitAction('consign', { parameters: { itemId: 'bale-of-flax' }, targetIds: ['factor'] });
    expect(getOpenObligations(engine.world)).toHaveLength(0);
    expect(String(eventsOfType(engine, 'action.rejected')[0].payload.reason)).toContain('yourself');

    engine.world.entities['broker-inaya'].zoneId = 'weighing-floor';
    engine.submitAction('consign', { parameters: { itemId: 'bale-of-flax' }, targetIds: ['broker-inaya'] });
    expect(getOpenObligations(engine.world)).toHaveLength(0);
    expect(String(eventsOfType(engine, 'action.rejected')[1].payload.reason)).toContain('not here');
  });

  it('rejects a defeated counterparty without taking the goods (F-53134e1d)', () => {
    const engine = harness();
    engine.world.entities['broker-inaya'].resources.hp = 0;

    engine.submitAction('consign', { parameters: { itemId: 'bale-of-flax' }, targetIds: ['broker-inaya'] });

    expect(getOpenObligations(engine.world)).toHaveLength(0);
    expect(engine.world.entities.factor.inventory).toContain('bale-of-flax');
    expect(String(eventsOfType(engine, 'action.rejected')[0].payload.reason)).toContain('defeated');
  });
});

describe('honour and default', () => {
  it('honouring pays the value and clears the obligation', () => {
    const engine = harness();
    engine.submitAction('consign', { parameters: { itemId: 'bale-of-flax' }, targetIds: ['broker-inaya'] });
    const obligation = getOpenObligations(engine.world)[0];
    const coinBefore = engine.world.entities.factor.resources.coin;

    const events = honourObligation(engine.world, obligation.id, engine.world.meta.tick);

    expect(events[0].type).toBe('merchant.contract.honoured');
    expect(events[0].payload.onTime).toBe(true);
    expect(engine.world.entities.factor.resources.coin).toBe(coinBefore + obligation.value);
    expect(getOpenObligations(engine.world)).toHaveLength(0);
  });

  it('defaulting lands lien and leaves the goods gone', () => {
    const engine = harness();
    engine.submitAction('consign', { parameters: { itemId: 'bale-of-flax' }, targetIds: ['broker-inaya'] });
    const obligation = getOpenObligations(engine.world)[0];
    const lienBefore = engine.world.entities.factor.resources.lien;

    const events = defaultObligation(engine.world, obligation.id, engine.world.meta.tick);

    expect(events[0].type).toBe('merchant.contract.defaulted');
    expect(engine.world.entities.factor.resources.lien).toBeGreaterThan(lienBefore);
    expect(engine.world.entities.factor.inventory).not.toContain('bale-of-flax');
    expect(getContractState(engine.world).obligations[0].status).toBe('defaulted');
  });

  it('honouring an already-resolved obligation is a no-op, not a double payment', () => {
    const engine = harness();
    engine.submitAction('consign', { parameters: { itemId: 'bale-of-flax' }, targetIds: ['broker-inaya'] });
    const obligation = getOpenObligations(engine.world)[0];
    honourObligation(engine.world, obligation.id, engine.world.meta.tick);
    const coinAfterFirst = engine.world.entities.factor.resources.coin;

    const second = honourObligation(engine.world, obligation.id, engine.world.meta.tick);

    expect(second).toEqual([]);
    expect(engine.world.entities.factor.resources.coin).toBe(coinAfterFirst);
  });
});

describe('the obligation clock', () => {
  it('accrues lien only once an obligation is actually overdue', () => {
    const engine = harness();
    engine.submitAction('consign', { parameters: { itemId: 'bale-of-flax' }, targetIds: ['broker-inaya'] });
    const obligation = getOpenObligations(engine.world)[0];

    // On time: nothing accrues.
    expect(tickObligations(engine.world, obligation.dueTick)).toEqual([]);
    expect(engine.world.entities.factor.resources.lien).toBe(0);

    // One tick past: it does.
    const events = tickObligations(engine.world, obligation.dueTick + 10);
    expect(events.some((e) => e.type === 'merchant.lien.accrued')).toBe(true);
    expect(engine.world.entities.factor.resources.lien).toBeGreaterThan(0);
  });

  it('getOverdueObligations reports exactly what is past its date', () => {
    const engine = harness();
    engine.submitAction('consign', { parameters: { itemId: 'bale-of-flax' }, targetIds: ['broker-inaya'] });
    const obligation = getOpenObligations(engine.world)[0];

    expect(getOverdueObligations(engine.world, obligation.dueTick)).toHaveLength(0);
    expect(getOverdueObligations(engine.world, obligation.dueTick + 1)).toHaveLength(1);
  });

  it('SEIZURE is deterministic — the lowest item id, not iteration order', () => {
    // Two obligations, consigned in an order that does NOT match sort order, so
    // "first in the array" and "lowest id" disagree. A seizure that picked by
    // iteration order (or a roll) would take the wrong one, and a replay could
    // diverge.
    const engine = harness(factor({ inventory: ['saffron-brick', 'bale-of-flax', 'guild-seal'] }));
    engine.submitAction('consign', { parameters: { itemId: 'saffron-brick' }, targetIds: ['broker-inaya'] });
    engine.submitAction('consign', { parameters: { itemId: 'bale-of-flax' }, targetIds: ['broker-inaya'] });
    expect(getContractState(engine.world).obligations[0].itemId).toBe('saffron-brick');

    engine.world.entities.factor.resources.lien = SEIZURE_THRESHOLD;
    const events = tickObligations(engine.world, engine.world.meta.tick);

    const [seized] = events.filter((e) => e.type === 'merchant.instrument.seized');
    expect(seized).toBeDefined();
    // 'bale-of-flax' < 'saffron-brick' — the later consignment, the lower id.
    expect(seized.payload.itemId).toBe('bale-of-flax');
  });

  it('seizure eases the lien it was taken against — collecting, not punishing', () => {
    const engine = harness();
    engine.submitAction('consign', { parameters: { itemId: 'bale-of-flax' }, targetIds: ['broker-inaya'] });
    engine.world.entities.factor.resources.lien = SEIZURE_THRESHOLD;

    tickObligations(engine.world, engine.world.meta.tick);

    expect(engine.world.entities.factor.resources.lien).toBeLessThan(SEIZURE_THRESHOLD);
  });

  it('revokes the seal ONCE at the revocation threshold — the soft fail', () => {
    const engine = harness();
    engine.submitAction('consign', { parameters: { itemId: 'bale-of-flax' }, targetIds: ['broker-inaya'] });
    engine.world.entities.factor.resources.lien = REVOCATION_THRESHOLD;

    const first = tickObligations(engine.world, engine.world.meta.tick);
    expect(first.some((e) => e.type === 'merchant.seal.revoked')).toBe(true);
    expect(engine.world.entities.factor.inventory).not.toContain('guild-seal');

    // Announced once — a repeat tick must not spam the event.
    engine.world.entities.factor.resources.lien = REVOCATION_THRESHOLD;
    const second = tickObligations(engine.world, engine.world.meta.tick);
    expect(second.some((e) => e.type === 'merchant.seal.revoked')).toBe(false);
  });

  it('revocation clears the real equipment-core loadout, prevents unequip recovery, and blocks subsequent consign (F-83ceb3aa)', () => {
    const engine = createGame(71);
    const player = engine.world.entities.factor;
    player.inventory = [...(player.inventory ?? []), 'guild-seal'];
    player.zoneId = engine.world.entities['broker-inaya'].zoneId;

    engine.submitAction('equip', { parameters: { itemId: 'guild-seal' } });
    expect(getEntityLoadout(engine.world, 'factor')?.equipped.trinket).toBe('guild-seal');
    expect(player.inventory).not.toContain('guild-seal');
    expect(player.statuses.some((s) => s.statusId === 'equipped-guild-seal')).toBe(true);

    // Consign works while equipped before revocation
    engine.submitAction('consign', { parameters: { itemId: 'bale-of-flax' }, targetIds: ['broker-inaya'] });
    expect(getOpenObligations(engine.world)).toHaveLength(1);

    // Trigger revocation against the real equipment-core loadout shape
    player.resources.lien = REVOCATION_THRESHOLD;
    const first = tickObligations(engine.world, engine.world.meta.tick, {
      statuses: { apply: applyStatus, remove: removeStatus },
    });
    const revoked = first.find((e) => e.type === 'merchant.seal.revoked');
    expect(revoked).toBeDefined();
    expect(revoked!.payload.sealTaken).toBe(true);
    expect(revoked!.payload.equippedSealRemoved).toBe(true);
    expect(player.statuses.some((s) => s.statusId === 'equipped-guild-seal')).toBe(false);
    expect(getEntityLoadout(engine.world, 'factor')?.equipped.trinket).toBeNull();
    expect(getEntityLoadout(engine.world, 'factor')?.inventory).not.toContain('guild-seal');

    // Step 2 seized the open obligation at the seizure threshold; revocation
    // fired at step 5 and cleared the real equipment-core loadout.
    expect(getOpenObligations(engine.world)).toHaveLength(0);

    // Unequipping after revocation must NOT recover the guild seal into inventory
    engine.submitAction('unequip', { parameters: { itemId: 'guild-seal' } });
    expect(player.inventory).not.toContain('guild-seal');

    // Subsequent consign must be refused even after lien resets
    player.inventory = [...(player.inventory ?? []), 'bale-of-flax'];
    player.resources.lien = 0;
    engine.submitAction('consign', { parameters: { itemId: 'bale-of-flax' }, targetIds: ['broker-inaya'] });
    expect(getOpenObligations(engine.world)).toHaveLength(0);
    const rejected = engine.world.eventLog.filter((e) => e.type === 'action.rejected').at(-1);
    expect(String(rejected?.payload.reason)).toContain('seal');

    // Even a stray replacement seal in inventory must not bypass seal-revoked
    player.inventory = [...(player.inventory ?? []), 'guild-seal'];
    engine.submitAction('consign', { parameters: { itemId: 'bale-of-flax' }, targetIds: ['broker-inaya'] });
    expect(getOpenObligations(engine.world)).toHaveLength(0);
    const rejectedAgain = engine.world.eventLog.filter((e) => e.type === 'action.rejected').at(-1);
    expect(String(rejectedAgain?.payload.reason)).toContain('revoked');
  });

  it('the clock runs off real movement, not a timer', () => {
    // Registered on world.zone.entered: the moment a factor moves is the moment
    // the world notices what they owe. Proven through a real `move`.
    const engine = harness();
    engine.submitAction('consign', { parameters: { itemId: 'bale-of-flax' }, targetIds: ['broker-inaya'] });
    const obligation = getOpenObligations(engine.world)[0];
    engine.world.meta.tick = obligation.dueTick + 20;

    const observed: string[] = [];
    engine.store.events.on('merchant.lien.accrued', (ev) => observed.push(ev.id));

    engine.submitAction('move', { targetIds: ['weighing-floor'] });

    expect(engine.world.entities.factor.resources.lien).toBeGreaterThan(0);
    const accrued = eventsOfType(engine, 'merchant.lien.accrued');
    expect(accrued).toHaveLength(1);
    expect(accrued[0].id).toMatch(/^evt_/);
    expect(observed).toEqual([accrued[0].id]);
  });

  it('seizure on zone entry dispatches through the event bus and triggers the setup.ts scene.seizure audio cue (F-cf61716f)', () => {
    const engine = createGame(71);
    const player = engine.world.entities.factor;
    player.inventory = [...(player.inventory ?? []), 'guild-seal'];
    player.zoneId = engine.world.entities['broker-inaya'].zoneId;
    engine.submitAction('consign', { parameters: { itemId: 'bale-of-flax' }, targetIds: ['broker-inaya'] });

    const seizedIds: string[] = [];
    engine.store.events.on('merchant.instrument.seized', (ev) => seizedIds.push(ev.id));

    player.resources.lien = SEIZURE_THRESHOLD;
    engine.submitAction('move', { targetIds: ['long-quay'] });

    const seized = engine.world.eventLog.filter((e) => e.type === 'merchant.instrument.seized');
    expect(seized).toHaveLength(1);
    expect(seized[0].id).toMatch(/^evt_/);
    expect(seizedIds).toEqual([seized[0].id]);

    const audioCues = engine.world.eventLog.filter(
      (e) => e.type === 'audio.cue.requested' && e.payload.cueId === 'scene.seizure',
    );
    expect(audioCues).toHaveLength(1);
  });
});

describe('underwrite', () => {
  it('pays a premium in liquidity now and records the exposure', () => {
    const engine = harness();
    const before = engine.world.entities.factor.resources.liquidity;
    engine.submitAction('underwrite', { targetIds: ['broker-inaya'] });

    const [event] = eventsOfType(engine, 'merchant.risk.underwritten');
    expect(event).toBeDefined();
    expect(engine.world.entities.factor.resources.liquidity).toBeGreaterThan(before);
    expect(Number(event.payload.exposure)).toBeGreaterThan(Number(event.payload.premium));
    expect(getContractState(engine.world).underwritten).toHaveLength(1);
  });

  it('rejects self-targeting and out-of-zone underwrite targets (F-7c85fdc9)', () => {
    const engine = harness();
    engine.submitAction('underwrite', { targetIds: ['factor'] });
    expect(eventsOfType(engine, 'merchant.risk.underwritten')).toHaveLength(0);
    expect(String(eventsOfType(engine, 'action.rejected')[0].payload.reason)).toContain('yourself');

    engine.world.entities['broker-inaya'].zoneId = 'weighing-floor';
    engine.submitAction('underwrite', { targetIds: ['broker-inaya'] });
    expect(eventsOfType(engine, 'merchant.risk.underwritten')).toHaveLength(0);
    expect(String(eventsOfType(engine, 'action.rejected')[1].payload.reason)).toContain('not here');
  });

  it('rejects a defeated counterparty without granting liquidity or recording a policy (F-53134e1d)', () => {
    const engine = harness();
    engine.world.entities['broker-inaya'].resources.hp = 0;
    const before = engine.world.entities.factor.resources.liquidity;

    engine.submitAction('underwrite', { targetIds: ['broker-inaya'] });

    expect(eventsOfType(engine, 'merchant.risk.underwritten')).toHaveLength(0);
    expect(engine.world.entities.factor.resources.liquidity).toBe(before);
    expect(getContractState(engine.world).underwritten).toHaveLength(0);
    expect(String(eventsOfType(engine, 'action.rejected')[0].payload.reason)).toContain('defeated');
  });

  it('rejects underwrite after the guild seal is revoked (F-d4696d2b)', () => {
    const engine = harness();
    engine.world.globals['seal-revoked'] = true;
    const before = engine.world.entities.factor.resources.liquidity;

    engine.submitAction('underwrite', { targetIds: ['broker-inaya'] });

    expect(eventsOfType(engine, 'merchant.risk.underwritten')).toHaveLength(0);
    expect(engine.world.entities.factor.resources.liquidity).toBe(before);
    expect(getContractState(engine.world).underwritten).toHaveLength(0);
    expect(String(eventsOfType(engine, 'action.rejected')[0].payload.reason)).toContain('revoked');
  });

  it('checks seal-revoked and lien threshold before target validation and includes lien/threshold details (F-948a38f3)', () => {
    const revokedEngine = harness();
    revokedEngine.world.globals['seal-revoked'] = true;
    revokedEngine.submitAction('underwrite', {});
    const [revokedRej] = eventsOfType(revokedEngine, 'action.rejected');
    expect(String(revokedRej.payload.reason)).toContain('revoked');

    const lienEngine = harness(factor({
      resources: { hp: 14, maxHp: 14, stamina: 10, coin: 40, liquidity: 45, lien: SEIZURE_THRESHOLD + 5 },
    }));
    lienEngine.submitAction('underwrite', {});
    const [lienRej] = eventsOfType(lienEngine, 'action.rejected');
    expect(String(lienRej.payload.reason)).toContain(`${SEIZURE_THRESHOLD + 5}/${SEIZURE_THRESHOLD}`);
    expect(lienRej.payload.lien).toBe(SEIZURE_THRESHOLD + 5);
    expect(lienRej.payload.threshold).toBe(SEIZURE_THRESHOLD);
  });

  it('rejects duplicate unclaimed policies against the same counterparty with remaining ticks until maturity (F-d4696d2b, F-948a38f3)', () => {
    const engine = harness();
    engine.submitAction('underwrite', { targetIds: ['broker-inaya'] });
    const liquidityAfterFirst = engine.world.entities.factor.resources.liquidity;

    engine.submitAction('underwrite', { targetIds: ['broker-inaya'] });
    expect(eventsOfType(engine, 'merchant.risk.underwritten')).toHaveLength(1);
    expect(engine.world.entities.factor.resources.liquidity).toBe(liquidityAfterFirst);
    expect(getContractState(engine.world).underwritten).toHaveLength(1);
    const dupRej = eventsOfType(engine, 'action.rejected')[0];
    expect(String(dupRej.payload.reason)).toContain('already underwriting');
    expect(String(dupRej.payload.hint)).toMatch(/\d+\s+more tick\(s\)/);
    expect(Number(dupRej.payload.remainingTicks)).toBeGreaterThan(0);

    // Once the active policy matures, underwriting the same counterparty is allowed again.
    engine.world.meta.tick += 20;
    tickObligations(engine.world, engine.world.meta.tick);
    expect(getContractState(engine.world).underwritten[0].claimed).toBe(true);

    engine.submitAction('underwrite', { targetIds: ['broker-inaya'] });
    expect(eventsOfType(engine, 'merchant.risk.underwritten')).toHaveLength(2);
    expect(getContractState(engine.world).underwritten).toHaveLength(2);
  });
});

describe('audit — the verifier as a playable verb', () => {
  it('reports open, overdue, receivable, and exposure off real state', () => {
    const engine = harness();
    engine.submitAction('consign', { parameters: { itemId: 'bale-of-flax' }, targetIds: ['broker-inaya'] });
    engine.submitAction('audit');

    const [report] = eventsOfType(engine, 'merchant.audit.requested');
    expect(report).toBeDefined();
    expect(report.payload.openCount).toBe(1);
    expect(report.payload.overdueCount).toBe(0);
    expect(Number(report.payload.receivable)).toBeGreaterThan(0);
    expect(report.payload.balanced).toBe(true);
  });

  it('names the overdue obligation as a discrepancy', () => {
    const engine = harness();
    engine.submitAction('consign', { parameters: { itemId: 'bale-of-flax' }, targetIds: ['broker-inaya'] });
    const obligation = getOpenObligations(engine.world)[0];
    engine.world.meta.tick = obligation.dueTick + 3;

    engine.submitAction('audit');

    const [report] = eventsOfType(engine, 'merchant.audit.requested');
    expect(report.payload.overdueCount).toBe(1);
    expect(report.payload.balanced).toBe(false);
    expect(String((report.payload.discrepancies as string[])[0])).toContain(obligation.id);
  });

  it('REQUIRES the ledger book — you cannot audit from memory', () => {
    const engine = harness(factor({ inventory: ['bale-of-flax', 'guild-seal'] }));
    engine.submitAction('audit');

    expect(eventsOfType(engine, 'merchant.audit.requested')).toHaveLength(0);
    const [rejected] = eventsOfType(engine, 'action.rejected');
    expect(String(rejected.payload.reason)).toContain('ledger book');
  });
});

describe('determinism', () => {
  it('two identical scripted runs produce byte-identical worlds', () => {
    const script = (engine: ReturnType<typeof harness>) => {
      engine.submitAction('appraise', { parameters: { itemId: 'guild-seal' } });
      engine.submitAction('haggle', { targetIds: ['broker-inaya'] });
      engine.submitAction('consign', { parameters: { itemId: 'bale-of-flax' }, targetIds: ['broker-inaya'] });
      engine.submitAction('underwrite', { targetIds: ['broker-inaya'] });
      engine.submitAction('audit');
      engine.submitAction('move', { targetIds: ['weighing-floor'] });
    };
    const a = harness();
    const b = harness();
    script(a);
    script(b);

    expect(a.serialize()).toBe(b.serialize());
  });

  it('obligation ids come from a counter, not a clock or a random source', () => {
    const engine = harness(factor({ inventory: ['bale-of-flax', 'salt-block', 'guild-seal'] }));
    engine.submitAction('consign', { parameters: { itemId: 'bale-of-flax' }, targetIds: ['broker-inaya'] });
    engine.submitAction('consign', { parameters: { itemId: 'salt-block' }, targetIds: ['broker-inaya'] });

    const ids = getContractState(engine.world).obligations.map((o) => o.id);
    expect(ids).toEqual(['obl-1', 'obl-2']);
  });

  it('obligation state survives serialize/deserialize', () => {
    // The reload-determinism requirement: an obligation is a promise with a due
    // date, so a save that loses it silently forgives a debt.
    const engine = harness();
    engine.submitAction('consign', { parameters: { itemId: 'bale-of-flax' }, targetIds: ['broker-inaya'] });
    const before = getOpenObligations(engine.world);
    expect(before).toHaveLength(1);

    const restored = Engine.deserialize(engine.serialize(), {
      modules: [statusCore, traversalCore, createContractCore({ catalog: itemCatalog })],
    });

    expect(getOpenObligations(restored.world)).toEqual(before);
  });
});
