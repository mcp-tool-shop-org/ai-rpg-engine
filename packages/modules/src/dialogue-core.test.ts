// dialogue-core.test.ts — behavioral coverage (F-5c0d279a)
//
// Before this file, dialogue-core.ts had ZERO behavioral test coverage: only
// minimal-install-proof.test.ts (constructs createDialogueCore([]) with an
// EMPTY dialogues array — never exercises speakHandler/chooseHandler/
// applyDialogueEffect/evaluateCondition against real content) and
// readme-quickstart.test.ts (a config-string smoke check, not a real
// interaction). This file exercises: speakHandler dialogue/entry-node
// resolution, condition-filtered choice visibility, chooseHandler mid-branch
// navigation vs end-of-branch termination, and effect application — including
// the F-db919552 fix (unsupported effect types surfaced as a warning instead
// of silently doing nothing).

import { describe, it, expect } from 'vitest';
import { createTestEngine } from '@ai-rpg-engine/core';
import type { EntityState, ResolvedEvent } from '@ai-rpg-engine/core';
import type { DialogueDefinition } from '@ai-rpg-engine/content-schema';
import { createDialogueCore } from './dialogue-core.js';
import { getLeverageState } from './player-leverage.js';
import { createObligation, setPersistedNpcState } from './npc-agency.js';
import type { NpcObligationLedger, NpcProfile } from './npc-agency.js';
import { createFactionCognition } from './faction-cognition.js';
import { createCognitionCore } from './cognition-core.js';
import { createWorldTick, getWorldTickState } from './world-tick.js';
import { makePressure, formatPressureForDialogue } from './pressure-system.js';
import { createCompanionCore, getPartyState, setPartyState, adjustCompanionMorale } from './companion-core.js';
import { makeOpportunity, setPersistedOpportunities, formatOpportunityForDialogue } from './opportunity-core.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const npc: EntityState = {
  id: 'merchant', blueprintId: 'merchant', type: 'npc', name: 'Merchant',
  tags: ['npc'], stats: {}, resources: {}, statuses: [], zoneId: 'zone-a',
};
const player: EntityState = {
  id: 'player', blueprintId: 'player', type: 'player', name: 'Hero',
  tags: ['player'], stats: {}, resources: {}, statuses: [], zoneId: 'zone-a',
};
const zones = [{ id: 'zone-a', roomId: 'test', name: 'Zone A', tags: [], neighbors: [] }];

// entry -> {buy: set-global effect -> shop, haggle: resource-modify effect (unsupported) -> shop,
//           hidden: condition-gated -> shop, leave: dangling nextNodeId -> ends}
// shop  -> {done -> farewell}   (mid-branch node: HAS choices, stays active)
// farewell                      (leaf node: NO choices — ends the dialogue, node effect fires)
const dialogue: DialogueDefinition = {
  id: 'merchant-greeting',
  speakers: ['merchant'],
  entryNodeId: 'entry',
  nodes: {
    entry: {
      id: 'entry',
      speaker: 'merchant',
      text: 'Welcome, traveler.',
      choices: [
        {
          id: 'buy', text: 'I want to buy something.', nextNodeId: 'shop',
          effects: [{ type: 'set-global', params: { key: 'metMerchant', value: true } }],
        },
        {
          id: 'haggle', text: 'Give me a discount.', nextNodeId: 'shop',
          effects: [{ type: 'resource-modify', params: { resource: 'reputation', amount: 10 } }],
        },
        {
          id: 'hidden', text: 'Secret option', nextNodeId: 'shop',
          condition: { type: 'global-set', params: { key: 'secretUnlocked' } },
        },
        { id: 'leave', text: 'Never mind.', nextNodeId: 'nowhere' },
      ],
    },
    shop: {
      id: 'shop',
      speaker: 'merchant',
      text: 'Take a look.',
      choices: [
        { id: 'done', text: 'That is all, thanks.', nextNodeId: 'farewell' },
      ],
    },
    farewell: {
      id: 'farewell',
      speaker: 'merchant',
      text: 'Safe travels, friend.',
      effects: [{ type: 'set-global', params: { key: 'farewellGiven', value: true } }],
    },
  },
};

function buildEngine(dialogues: DialogueDefinition[] = [dialogue]) {
  return createTestEngine({
    modules: [createDialogueCore(dialogues)],
    entities: [player, npc],
    zones,
  });
}

// ---------------------------------------------------------------------------
// speakHandler
// ---------------------------------------------------------------------------

describe('dialogue-core: speakHandler', () => {
  it('rejects with no target', () => {
    const engine = buildEngine();
    const events = engine.submitAction('speak', {});
    expect(events.some(e => e.type === 'action.rejected' && e.payload.reason === 'no one to speak to')).toBe(true);
  });

  it('rejects when target entity does not exist', () => {
    const engine = buildEngine();
    const events = engine.submitAction('speak', { targetIds: ['nobody'] });
    expect(events.some(e => e.type === 'action.rejected' && e.payload.reason === 'nobody not found')).toBe(true);
  });

  it('rejects when target has no matching dialogue', () => {
    const engine = buildEngine([]);
    const events = engine.submitAction('speak', { targetIds: ['merchant'] });
    expect(events.some(e => e.type === 'action.rejected' && e.payload.reason === 'Merchant has nothing to say')).toBe(true);
  });

  it('finds dialogue by speaker match and enters the entry node', () => {
    const engine = buildEngine();
    const events = engine.submitAction('speak', { targetIds: ['merchant'] });
    expect(events.some(e => e.type === 'dialogue.started')).toBe(true);
    const entered = events.find(e => e.type === 'dialogue.node.entered');
    expect(entered).toBeDefined();
    expect(entered!.payload.nodeId).toBe('entry');
    expect(entered!.payload.text).toBe('Welcome, traveler.');
  });

  it('F-6f730726: speak at reputation -60 attaches the unwelcome dialogueBias; rep 0 does not', () => {
    const guildModules = () => [
      createCognitionCore(),
      createDialogueCore([dialogue]),
      createFactionCognition({ factions: [{ factionId: 'guild', entityIds: ['merchant'] }] }),
    ];
    const unwelcome = createTestEngine({
      modules: guildModules(),
      entities: [player, npc],
      zones,
      globals: { reputation_guild: -60 },
    });
    const cold = unwelcome.submitAction('speak', { targetIds: ['merchant'] })
      .find(e => e.type === 'dialogue.node.entered')!;
    expect(cold.payload.text).toBe('Welcome, traveler.');
    expect(cold.payload.dialogueBias).toBe('This one is not welcome here.');

    const neutral = createTestEngine({
      modules: guildModules(),
      entities: [player, npc],
      zones,
    });
    const warm = neutral.submitAction('speak', { targetIds: ['merchant'] })
      .find(e => e.type === 'dialogue.node.entered')!;
    expect(warm.payload.text).toBe('Welcome, traveler.');
    expect(warm.payload.dialogueBias).toBeUndefined();
  });

  it('WO-dialogueBias-reachability: a plain entity.faction tag (no createFactionCognition registration -- the shape every shipped starter actually uses) still attaches dialogueBias at a friendly reputation', () => {
    // getEntityFaction (faction-cognition.ts) reads a SEPARATE membership
    // registry that is populated ONLY when a pack explicitly registers
    // createFactionCognition({ factions: [{ factionId, entityIds }] }) --
    // verified by grep that NONE of the 12 shipped starters register that
    // module in production (only a starter-cyberpunk TEST file references
    // it), so getEntityFaction returned undefined for every speaker in every
    // shipped pack and dialogueBiasForSpeaker was unreachable dead code
    // end to end. Every sibling faction consumer in this file reads the
    // entity-level `faction` tag directly instead (targeting.ts's
    // affiliationOf, combat-intent.ts, companion-core.ts) -- the same plain
    // faction standing this test authors.
    const taggedNpc: EntityState = { ...npc, faction: 'guild' };
    const engine = createTestEngine({
      modules: [createDialogueCore([dialogue])],
      entities: [player, taggedNpc],
      zones,
      factions: { guild: { id: 'guild', name: 'Guild', reputation: 55, disposition: 'friendly' } },
    });

    const entered = engine.submitAction('speak', { targetIds: ['merchant'] })
      .find(e => e.type === 'dialogue.node.entered')!;

    expect(entered.payload.dialogueBias).toBe('A friend of the faction.');
  });

  it('F-0e4732b4: a warn last-action attaches its dialogueHint; no last-action omits the field', () => {
    const named: EntityState = { ...npc, tags: ['npc', 'named'] };
    const warned = createTestEngine({
      modules: [createDialogueCore([dialogue])],
      entities: [player, named],
      zones,
    });
    setPersistedNpcState(warned.world, [], [{
      action: { npcId: 'merchant', verb: 'warn', description: 'warns the player' },
      effects: [],
      narratorHint: 'glances around nervously',
      dialogueHint: 'urgent, checking if overheard',
    }], new Map());
    const hinted = warned.submitAction('speak', { targetIds: ['merchant'] })
      .find(e => e.type === 'dialogue.node.entered')!;
    expect(hinted.payload.text).toBe('Welcome, traveler.');
    expect(hinted.payload.dialogueHint).toBe('urgent, checking if overheard');

    const quiet = createTestEngine({
      modules: [createDialogueCore([dialogue])],
      entities: [player, named],
      zones,
    });
    const bare = quiet.submitAction('speak', { targetIds: ['merchant'] })
      .find(e => e.type === 'dialogue.node.entered')!;
    expect(bare.payload.text).toBe('Welcome, traveler.');
    expect(bare.payload.dialogueHint).toBeUndefined();
  });

  it('F-da7751a0: a visible high-urgency bounty-issued attaches pressureHint; none omits the field', () => {
    const pressured = createTestEngine({
      modules: [createDialogueCore([dialogue]), createWorldTick()],
      entities: [player, npc],
      zones,
    });
    getWorldTickState(pressured.world).pressures = [makePressure({
      kind: 'bounty-issued',
      sourceFactionId: 'watch',
      description: 'the watch has posted a bounty',
      triggeredBy: 'test',
      urgency: 0.8,
      visibility: 'known',
      turnsRemaining: 8,
      potentialOutcomes: [],
      tags: [],
      currentTick: 0,
    })];
    const hinted = pressured.submitAction('speak', { targetIds: ['merchant'] })
      .find(e => e.type === 'dialogue.node.entered')!;
    expect(hinted.payload.text).toBe('Welcome, traveler.');
    expect(hinted.payload.pressureHint).toBe(
      formatPressureForDialogue(getWorldTickState(pressured.world).pressures[0]),
    );

    const quiet = createTestEngine({
      modules: [createDialogueCore([dialogue])],
      entities: [player, npc],
      zones,
    });
    const bare = quiet.submitAction('speak', { targetIds: ['merchant'] })
      .find(e => e.type === 'dialogue.node.entered')!;
    expect(bare.payload.text).toBe('Welcome, traveler.');
    expect(bare.payload.pressureHint).toBeUndefined();
  });

  it('F-3a991ee0: a same-zone fearful flee NPC attaches textureHint; other-zone or no-goal omits the field', () => {
    const named: EntityState = { ...npc, tags: ['npc', 'named'] };
    const fearful: NpcProfile = {
      npcId: 'merchant',
      name: 'Merchant',
      factionId: null,
      goals: [{ id: 'flee', label: 'Flee', priority: 1, verb: 'flee', reason: 'afraid' }],
      relationship: { trust: 0, fear: 70, greed: 0, loyalty: 0 },
      breakpoint: 'wavering',
      dominantAxis: 'fear',
      leverageAngle: 'fear',
      knownRumors: [],
      underPressure: false,
    };

    const sameZone = createTestEngine({
      modules: [createDialogueCore([dialogue])],
      entities: [player, named],
      zones,
    });
    setPersistedNpcState(sameZone.world, [fearful], [], new Map());
    const hinted = sameZone.submitAction('speak', { targetIds: ['merchant'] })
      .find(e => e.type === 'dialogue.node.entered')!;
    expect(hinted.payload.text).toBe('Welcome, traveler.');
    expect(hinted.payload.textureHint).toBe('Merchant edging toward the exit, eyes darting');

    const otherZone = createTestEngine({
      modules: [createDialogueCore([dialogue])],
      entities: [player, { ...named, zoneId: 'zone-b' }],
      zones: [...zones, { id: 'zone-b', roomId: 'test', name: 'Zone B', tags: [], neighbors: ['zone-a'] }],
    });
    setPersistedNpcState(otherZone.world, [fearful], [], new Map());
    const remote = otherZone.submitAction('speak', { targetIds: ['merchant'], parameters: { remote: true } })
      .find(e => e.type === 'dialogue.node.entered')!;
    expect(remote.payload.text).toBe('Welcome, traveler.');
    expect(remote.payload.textureHint).toBeUndefined();

    const idle = createTestEngine({
      modules: [createDialogueCore([dialogue])],
      entities: [player, named],
      zones,
    });
    setPersistedNpcState(idle.world, [{ ...fearful, goals: [] }], [], new Map());
    const bare = idle.submitAction('speak', { targetIds: ['merchant'] })
      .find(e => e.type === 'dialogue.node.entered')!;
    expect(bare.payload.text).toBe('Welcome, traveler.');
    expect(bare.payload.textureHint).toBeUndefined();
  });

  it('F-472cf3c4: an active party attaches partyPresence; no companions omits the field', () => {
    const heroWithHp: EntityState = { ...player, resources: { hp: 20, maxHp: 20 } };
    const mira: EntityState = {
      id: 'mira', blueprintId: 'mira', type: 'npc', name: 'Mira',
      tags: ['npc', 'recruitable', 'fighter'], stats: {}, resources: {}, statuses: [], zoneId: 'zone-a',
    };
    const withParty = createTestEngine({
      modules: [createCompanionCore(), createDialogueCore([dialogue])],
      entities: [heroWithHp, npc, mira],
      zones,
    });
    withParty.submitAction('recruit', { targetIds: ['mira'] });
    // Bump morale 60 -> 70 via the public accessors so the mood adjective
    // matches the filed example ('confident') rather than recruit's default
    // 'cautious' — getPartyState/setPartyState/adjustCompanionMorale are the
    // only accessors this touches, same ones the fix itself must use.
    setPartyState(withParty.world, adjustCompanionMorale(getPartyState(withParty.world), 'mira', 10));

    const hinted = withParty.submitAction('speak', { targetIds: ['merchant'] })
      .find(e => e.type === 'dialogue.node.entered')!;
    expect(hinted.payload.text).toBe('Welcome, traveler.');
    expect(hinted.payload.partyPresence).toBe('Accompanied by Mira (fighter, confident)');

    const solo = createTestEngine({
      modules: [createCompanionCore(), createDialogueCore([dialogue])],
      entities: [heroWithHp, npc],
      zones,
    });
    const bare = solo.submitAction('speak', { targetIds: ['merchant'] })
      .find(e => e.type === 'dialogue.node.entered')!;
    expect(bare.payload.text).toBe('Welcome, traveler.');
    expect(bare.payload.partyPresence).toBeUndefined();
  });

  it('F-e7fc9018: a visible available opportunity linked to the speaker attaches opportunityHint; none omits the field', () => {
    const withOffer = createTestEngine({
      modules: [createDialogueCore([dialogue])],
      entities: [player, npc],
      zones,
    });
    const offer = makeOpportunity({
      kind: 'contract',
      sourceNpcId: 'merchant',
      title: 'Deliver the Crates',
      description: 'The merchant needs crates moved.',
      objectiveDescription: 'Move the crates to the dock.',
      urgency: 0.6,
      turnsRemaining: null,
      visibility: 'offered',
      rewards: [],
      risks: [],
      genre: 'fantasy',
      currentTick: 0,
    });
    setPersistedOpportunities(withOffer.world, [offer]);

    const hinted = withOffer.submitAction('speak', { targetIds: ['merchant'] })
      .find(e => e.type === 'dialogue.node.entered')!;
    expect(hinted.payload.text).toBe('Welcome, traveler.');
    expect(hinted.payload.opportunityHint).toBe(formatOpportunityForDialogue(offer));

    const quiet = createTestEngine({
      modules: [createDialogueCore([dialogue])],
      entities: [player, npc],
      zones,
    });
    const bare = quiet.submitAction('speak', { targetIds: ['merchant'] })
      .find(e => e.type === 'dialogue.node.entered')!;
    expect(bare.payload.text).toBe('Welcome, traveler.');
    expect(bare.payload.opportunityHint).toBeUndefined();
  });

  it('finds dialogue by explicit dialogueId parameter', () => {
    const engine = buildEngine();
    const events = engine.submitAction('speak', {
      targetIds: ['merchant'],
      parameters: { dialogueId: 'merchant-greeting' },
    });
    expect(events.some(e => e.type === 'dialogue.started' && e.payload.dialogueId === 'merchant-greeting')).toBe(true);
  });

  it('filters choices by condition — an unmet global-set condition hides the choice', () => {
    const engine = buildEngine();
    const events = engine.submitAction('speak', { targetIds: ['merchant'] });
    const entered = events.find(e => e.type === 'dialogue.node.entered')!;
    const choiceIds = (entered.payload.choices as Array<{ id: string }>).map(c => c.id);
    expect(choiceIds).not.toContain('hidden');
    expect(choiceIds).toContain('buy');
  });

  it('meeting the condition reveals the choice', () => {
    const engine = buildEngine();
    engine.store.state.globals.secretUnlocked = true;
    const events = engine.submitAction('speak', { targetIds: ['merchant'] });
    const entered = events.find(e => e.type === 'dialogue.node.entered')!;
    const choiceIds = (entered.payload.choices as Array<{ id: string }>).map(c => c.id);
    expect(choiceIds).toContain('hidden');
  });
});

// ---------------------------------------------------------------------------
// chooseHandler — end-of-branch vs mid-branch navigation
// ---------------------------------------------------------------------------

describe('dialogue-core: chooseHandler navigation', () => {
  it('rejects when no dialogue is active', () => {
    const engine = buildEngine();
    const events = engine.submitAction('choose', { parameters: { choiceId: 'buy' } });
    expect(events.some(e => e.type === 'action.rejected' && e.payload.reason === 'no active dialogue')).toBe(true);
  });

  it('rejects an invalid choice id', () => {
    const engine = buildEngine();
    engine.submitAction('speak', { targetIds: ['merchant'] });
    const events = engine.submitAction('choose', { parameters: { choiceId: 'nonexistent' } });
    expect(events.some(e => e.type === 'action.rejected' && String(e.payload.reason).startsWith('invalid choice') && String(e.payload.reason).includes('nonexistent'))).toBe(true);
  });

  it('mid-branch: a choice with a valid nextNodeId advances activeNodeId and renders the next node', () => {
    const engine = buildEngine();
    engine.submitAction('speak', { targetIds: ['merchant'] });
    const events = engine.submitAction('choose', { parameters: { choiceId: 'buy' } });

    expect(events.some(e => e.type === 'dialogue.choice.selected')).toBe(true);
    const entered = events.find(e => e.type === 'dialogue.node.entered');
    expect(entered).toBeDefined();
    expect(entered!.payload.nodeId).toBe('shop');

    const dState = engine.world.modules['dialogue-core'] as { activeNodeId: string | null };
    expect(dState.activeNodeId).toBe('shop');
  });

  it('end-of-branch: a choice whose nextNodeId does not resolve to a real node ends the dialogue', () => {
    const engine = buildEngine();
    engine.submitAction('speak', { targetIds: ['merchant'] });
    const events = engine.submitAction('choose', { parameters: { choiceId: 'leave' } });

    expect(events.some(e => e.type === 'dialogue.ended')).toBe(true);
    expect(events.some(e => e.type === 'dialogue.node.entered')).toBe(false);

    const dState = engine.world.modules['dialogue-core'] as {
      activeDialogue: string | null; activeNodeId: string | null; speakerId: string | null;
    };
    expect(dState.activeDialogue).toBeNull();
    expect(dState.activeNodeId).toBeNull();
    expect(dState.speakerId).toBeNull();
  });

  it('selecting by choiceIndex resolves against the SAME condition-filtered list shown to the player', () => {
    const engine = buildEngine();
    engine.submitAction('speak', { targetIds: ['merchant'] });
    // 'hidden' is filtered out (condition unmet), so filtered index 0 is 'buy'.
    const events = engine.submitAction('choose', { parameters: { choiceIndex: 0 } });
    const selected = events.find(e => e.type === 'dialogue.choice.selected');
    expect(selected!.payload.choiceId).toBe('buy');
  });
});

// ---------------------------------------------------------------------------
// Effect application (F-db919552)
// ---------------------------------------------------------------------------

describe('dialogue-core: effect application', () => {
  it('applies a set-global effect and emits world.flag.changed', () => {
    const engine = buildEngine();
    engine.submitAction('speak', { targetIds: ['merchant'] });
    const events = engine.submitAction('choose', { parameters: { choiceId: 'buy' } });

    expect(events.some(
      e => e.type === 'world.flag.changed' && e.payload.key === 'metMerchant' && e.payload.value === true,
    )).toBe(true);
    expect(engine.world.globals.metMerchant).toBe(true);
  });

  it('an unsupported effect type (e.g. resource-modify) is surfaced as a structured warning instead of silently doing nothing', () => {
    const engine = buildEngine();
    engine.submitAction('speak', { targetIds: ['merchant'] });
    const events = engine.submitAction('choose', { parameters: { choiceId: 'haggle' } });

    const unknown = events.find(e => e.type === 'dialogue.effect.unknown');
    expect(unknown).toBeDefined();
    expect(unknown!.payload.effectType).toBe('resource-modify');
  });
});

// ---------------------------------------------------------------------------
// Leaf-node termination (MOD-C-BH-02)
//
// Before this fix, dialogue.ended only fired when a choice's nextNodeId pointed
// at a MISSING node. Advancing into a REAL node with no choices left
// activeDialogue set forever: every later 'choose' rejected with "no choices
// available", the numbered menu was dead for the rest of the session, and
// end-of-conversation hooks (starter-fantasy's healing-draught gift grants on
// dialogue.ended) never ran. All 10 starter packs end conversations on
// choiceless nodes (dismiss / end-gift / end-info), so every conversation
// hit this. A leaf node now renders its text, applies its own effects, and
// ends the conversation cleanly.
// ---------------------------------------------------------------------------

describe('dialogue-core: leaf-node termination (MOD-C-BH-02)', () => {
  it('advancing into a choiceless node renders it, fires dialogue.ended, and clears active dialogue', () => {
    const engine = buildEngine();
    engine.submitAction('speak', { targetIds: ['merchant'] });
    engine.submitAction('choose', { parameters: { choiceId: 'buy' } }); // -> shop (has choices)
    const events = engine.submitAction('choose', { parameters: { choiceId: 'done' } }); // -> farewell (leaf)

    // The closing line still renders — the player sees the farewell text.
    const entered = events.find(e => e.type === 'dialogue.node.entered');
    expect(entered).toBeDefined();
    expect(entered!.payload.nodeId).toBe('farewell');
    expect(entered!.payload.hasChoices).toBe(false);

    const ended = events.find(e => e.type === 'dialogue.ended');
    expect(ended).toBeDefined();
    expect(ended!.payload.dialogueId).toBe('merchant-greeting');
    expect(ended!.payload.nodeId).toBe('farewell');

    const dState = engine.world.modules['dialogue-core'] as {
      activeDialogue: string | null; activeNodeId: string | null; speakerId: string | null;
    };
    expect(dState.activeDialogue).toBeNull();
    expect(dState.activeNodeId).toBeNull();
    expect(dState.speakerId).toBeNull();
  });

  it("the leaf node's own effects still apply, and fire BEFORE dialogue.ended", () => {
    const engine = buildEngine();
    engine.submitAction('speak', { targetIds: ['merchant'] });
    engine.submitAction('choose', { parameters: { choiceId: 'buy' } });
    const events = engine.submitAction('choose', { parameters: { choiceId: 'done' } });

    expect(engine.world.globals.farewellGiven).toBe(true);
    const flagIdx = events.findIndex(e => e.type === 'world.flag.changed' && e.payload.key === 'farewellGiven');
    const endedIdx = events.findIndex(e => e.type === 'dialogue.ended');
    expect(flagIdx).toBeGreaterThanOrEqual(0);
    expect(endedIdx).toBeGreaterThan(flagIdx);
  });

  it('a conversation can start again after ending on a leaf (the menu is not dead)', () => {
    const engine = buildEngine();
    engine.submitAction('speak', { targetIds: ['merchant'] });
    engine.submitAction('choose', { parameters: { choiceId: 'buy' } });
    engine.submitAction('choose', { parameters: { choiceId: 'done' } }); // ends on leaf

    // Speaking again starts a FRESH conversation at the entry node...
    const again = engine.submitAction('speak', { targetIds: ['merchant'] });
    expect(again.some(e => e.type === 'dialogue.started')).toBe(true);
    expect(again.find(e => e.type === 'dialogue.node.entered')!.payload.nodeId).toBe('entry');

    // ...and choosing works. Previously activeNodeId stayed stuck on the
    // choiceless node, so every subsequent choose was rejected.
    const chosen = engine.submitAction('choose', { parameters: { choiceId: 'buy' } });
    expect(chosen.some(e => e.type === 'dialogue.choice.selected')).toBe(true);
    expect(chosen.some(e => e.type === 'action.rejected')).toBe(false);
  });

  it('a single-node dialogue (choiceless entry node) speaks its line and ends immediately', () => {
    const oneLiner: DialogueDefinition = {
      id: 'guard-bark',
      speakers: ['merchant'],
      entryNodeId: 'only',
      nodes: {
        only: { id: 'only', speaker: 'merchant', text: 'Move along.' },
      },
    };
    const engine = buildEngine([oneLiner]);
    const events = engine.submitAction('speak', { targetIds: ['merchant'] });

    expect(events.some(e => e.type === 'dialogue.started')).toBe(true);
    expect(events.find(e => e.type === 'dialogue.node.entered')!.payload.text).toBe('Move along.');
    expect(events.some(e => e.type === 'dialogue.ended')).toBe(true);
    const dState = engine.world.modules['dialogue-core'] as { activeDialogue: string | null };
    expect(dState.activeDialogue).toBeNull();
  });

  it('a node whose choices are ALL condition-hidden is the same dead end and also ends', () => {
    const gated: DialogueDefinition = {
      id: 'gated',
      speakers: ['merchant'],
      entryNodeId: 'start',
      nodes: {
        start: {
          id: 'start', speaker: 'merchant', text: 'Only the worthy may answer.',
          choices: [
            {
              id: 'secret', text: 'The password.', nextNodeId: 'start',
              condition: { type: 'global-set', params: { key: 'password' } },
            },
          ],
        },
      },
    };
    const engine = buildEngine([gated]);
    const events = engine.submitAction('speak', { targetIds: ['merchant'] });
    expect(events.some(e => e.type === 'dialogue.ended')).toBe(true);
    const dState = engine.world.modules['dialogue-core'] as { activeDialogue: string | null };
    expect(dState.activeDialogue).toBeNull();
  });

  it('dialogue.ended from a leaf reaches store listeners (the starter gift-grant pattern)', () => {
    const engine = buildEngine();
    let endedDialogueId: string | null = null;
    engine.store.events.on('dialogue.ended', (e: ResolvedEvent) => {
      endedDialogueId = e.payload.dialogueId as string;
    });
    engine.submitAction('speak', { targetIds: ['merchant'] });
    engine.submitAction('choose', { parameters: { choiceId: 'buy' } });
    engine.submitAction('choose', { parameters: { choiceId: 'done' } });
    expect(endedDialogueId).toBe('merchant-greeting');
  });
});

// ---------------------------------------------------------------------------
// action.rejected payloads name the verb (convention parity with the dispatcher)
//
// Every action.rejected the DISPATCHER emits — unknown verb, a validator or
// handler throw (core/actions.ts dispatch) — stamps `verb: action.verb` into
// the payload. dialogue-core's own rejections, built through makeEvent, carried
// only `{ reason }` with NO verb. That broke any consumer keying on the verb:
// the CLI's dialogue-trap fall-through (bin.ts `chooseRejected`, CS-C-001)
// tests `payload.verb === 'choose'`, so against the REAL module a rejected
// `choose` was invisible to it — a mistyped dialogue number was silently
// accepted as a valid selection and the fall-through never engaged. The gap
// hid because the CLI's own trap tests use a synthetic engine with NO `choose`
// verb, so the DISPATCHER rejects it (and DOES stamp verb) — the real handler
// path was never exercised. These tests pin the contract against a real, wired
// engine: dialogue-core rejections name their verb, like every other
// action.rejected payload in the codebase.
// ---------------------------------------------------------------------------

describe('dialogue-core: action.rejected payloads name the verb', () => {
  const rejectionOf = (events: ResolvedEvent[]) =>
    events.find(e => e.type === 'action.rejected');

  it("chooseHandler names verb 'choose' on all four rejection branches", () => {
    // 1. No dialogue active (no speak first) -> "no active dialogue".
    const e1 = buildEngine();
    const r1 = rejectionOf(e1.submitAction('choose', { parameters: { choiceId: 'buy' } }));
    expect(r1?.payload).toMatchObject({ verb: 'choose', reason: 'no active dialogue' });

    // 2. Active dialogue whose id is not in the registry -> "dialogue not found".
    const e2 = buildEngine();
    e2.world.modules['dialogue-core'] = { activeDialogue: 'ghost', activeNodeId: 'entry', speakerId: null };
    const r2 = rejectionOf(e2.submitAction('choose', { parameters: { choiceId: 'buy' } }));
    expect(r2?.payload).toMatchObject({ verb: 'choose', reason: 'dialogue not found' });

    // 3. Current node has no choices ('farewell' is a leaf) -> "no choices available".
    const e3 = buildEngine();
    e3.world.modules['dialogue-core'] = { activeDialogue: 'merchant-greeting', activeNodeId: 'farewell', speakerId: 'merchant' };
    const r3 = rejectionOf(e3.submitAction('choose', { parameters: { choiceId: 'x' } }));
    expect(r3?.payload).toMatchObject({ verb: 'choose', reason: 'no choices available' });

    // 4. Out-of-range choiceIndex on a node that HAS choices -> "invalid choice" with range detail.
    const e4 = buildEngine();
    e4.submitAction('speak', { targetIds: ['merchant'] });
    const r4 = rejectionOf(e4.submitAction('choose', { parameters: { choiceIndex: 99 } }));
    expect(r4?.payload).toMatchObject({ verb: 'choose', reason: expect.stringContaining('invalid choice') });
    expect(String(r4?.payload.reason)).toContain('99');
  });

  it("speakHandler names verb 'speak' on its rejection branches", () => {
    const e1 = buildEngine();
    const r1 = rejectionOf(e1.submitAction('speak', {}));
    expect(r1?.payload).toMatchObject({ verb: 'speak', reason: 'no one to speak to' });

    const e2 = buildEngine();
    const r2 = rejectionOf(e2.submitAction('speak', { targetIds: ['nobody'] }));
    expect(r2?.payload).toMatchObject({ verb: 'speak', reason: 'nobody not found' });

    const e3 = buildEngine([]); // empty registry -> "<name> has nothing to say"
    const r3 = rejectionOf(e3.submitAction('speak', { targetIds: ['merchant'] }));
    expect(r3?.payload).toMatchObject({ verb: 'speak', reason: 'Merchant has nothing to say' });
  });
});

// ---------------------------------------------------------------------------
// V3-DLG: dialogue vocabulary that reads/writes the social layer.
//
// New condition kinds (V3-DLG-1): leverage-at-least, reputation-at-least,
// npc-relationship-at-least. New effect kinds (V3-DLG-2): leverage-adjust,
// reputation-adjust. All four are handled EXPLICITLY before the existing
// fallbacks (V3-DLG-3) — an unhandled condition still returns true, an
// unhandled effect still emits dialogue.effect.unknown, both untouched.
//
// 'obligation-exists' (F-V31-OBLIG-DLG) was DEFERRED through v3.0 on a
// claim that no NpcObligationLedger was ever persisted in WorldState — that
// claim went stale the moment world-tick.ts's setPersistedNpcState started
// writing world.modules['npc-agency'].obligationLedgers every round a named
// NPC exists (v3.0). It is now implemented in its own describe block below,
// seeded via npc-agency.ts's own setPersistedNpcState/createObligation
// (mirrors npc-agency.test.ts's "V3R-NPC-4" persistence round-trip), rather
// than in this shared socialDialogue fixture.
//
// Tests mutate `engine.store.state...` directly to set up preconditions —
// the same convention the pre-existing 'secretUnlocked' test above uses —
// then read back via `engine.world...` for assertions.
// ---------------------------------------------------------------------------

const socialDialogue: DialogueDefinition = {
  id: 'social-vocab',
  speakers: ['merchant'],
  entryNodeId: 'entry',
  nodes: {
    entry: {
      id: 'entry',
      speaker: 'merchant',
      text: 'Let us speak plainly.',
      choices: [
        {
          id: 'leverage-gated', text: '[favor >= 20] Call in a favor.', nextNodeId: 'shop',
          condition: { type: 'leverage-at-least', params: { currency: 'favor', amount: 20 } },
        },
        {
          id: 'reputation-gated', text: '[guild rep >= 10] Speak as a friend.', nextNodeId: 'shop',
          condition: { type: 'reputation-at-least', params: { factionId: 'guild', amount: 10 } },
        },
        {
          id: 'relationship-gated', text: '[trust >= 50] Share a secret.', nextNodeId: 'shop',
          condition: { type: 'npc-relationship-at-least', params: { npcId: 'merchant', axis: 'trust', amount: 50 } },
        },
        {
          id: 'grant-favor', text: 'Do a favor.', nextNodeId: 'shop',
          effects: [{ type: 'leverage-adjust', params: { currency: 'favor', delta: 15 } }],
        },
        {
          id: 'boost-rep', text: 'Improve standing.', nextNodeId: 'shop',
          effects: [{ type: 'reputation-adjust', params: { factionId: 'guild', delta: 12 } }],
        },
      ],
    },
    shop: { id: 'shop', speaker: 'merchant', text: 'Very well.' },
  },
};

function enteredChoiceIds(events: ResolvedEvent[]): string[] {
  const entered = events.find(e => e.type === 'dialogue.node.entered')!;
  return (entered.payload.choices as Array<{ id: string }>).map(c => c.id);
}

describe('dialogue-core: leverage-at-least condition (V3-DLG-1)', () => {
  it('reveals the choice when the player has enough of the named currency', () => {
    const engine = buildEngine([socialDialogue]);
    engine.store.state.entities['player'].custom = { 'leverage.favor': 25 };
    const events = engine.submitAction('speak', { targetIds: ['merchant'] });
    expect(enteredChoiceIds(events)).toContain('leverage-gated');
  });

  it('hides the choice when the player does not have enough', () => {
    const engine = buildEngine([socialDialogue]);
    engine.store.state.entities['player'].custom = { 'leverage.favor': 5 };
    const events = engine.submitAction('speak', { targetIds: ['merchant'] });
    expect(enteredChoiceIds(events)).not.toContain('leverage-gated');
  });

  it('a player with no leverage custom fields at all reads as 0 (hidden)', () => {
    const engine = buildEngine([socialDialogue]); // player.custom is undefined on the shared fixture
    const events = engine.submitAction('speak', { targetIds: ['merchant'] });
    expect(enteredChoiceIds(events)).not.toContain('leverage-gated');
  });
});

describe('dialogue-core: reputation-at-least condition (V3-DLG-1)', () => {
  it('reveals the choice when the accrued reputation_<factionId> global meets the threshold', () => {
    const engine = buildEngine([socialDialogue]);
    engine.store.state.globals['reputation_guild'] = 15;
    const events = engine.submitAction('speak', { targetIds: ['merchant'] });
    expect(enteredChoiceIds(events)).toContain('reputation-gated');
  });

  it('hides the choice when reputation is below the threshold (default 0)', () => {
    const engine = buildEngine([socialDialogue]);
    const events = engine.submitAction('speak', { targetIds: ['merchant'] });
    expect(enteredChoiceIds(events)).not.toContain('reputation-gated');
  });

  it('merges the authored faction baseline with the accrued global, matching player-leverage.ts\'s reputation merge', () => {
    const engine = buildEngine([socialDialogue]);
    engine.store.state.factions['guild'] = { id: 'guild', name: 'The Guild', reputation: 6, disposition: 'neutral' };
    engine.store.state.globals['reputation_guild'] = 5; // 6 + 5 = 11 >= 10
    const events = engine.submitAction('speak', { targetIds: ['merchant'] });
    expect(enteredChoiceIds(events)).toContain('reputation-gated');
  });
});

describe('dialogue-core: npc-relationship-at-least condition (V3-DLG-1)', () => {
  it('reveals the choice when the derived relationship axis meets the threshold', () => {
    const engine = buildEngine([socialDialogue]);
    engine.store.state.entities['merchant'].relations = { 'player-trust': 60 };
    const events = engine.submitAction('speak', { targetIds: ['merchant'] });
    expect(enteredChoiceIds(events)).toContain('relationship-gated');
  });

  it('hides the choice when trust defaults to neutral (0)', () => {
    const engine = buildEngine([socialDialogue]);
    const events = engine.submitAction('speak', { targetIds: ['merchant'] });
    expect(enteredChoiceIds(events)).not.toContain('relationship-gated');
  });
});

// ---------------------------------------------------------------------------
// obligation-exists condition (F-V31-OBLIG-DLG)
//
// Persisted via npc-agency.ts's own setPersistedNpcState/createObligation —
// the exact writer world-tick.ts uses every round a named NPC exists — read
// back through getPersistedNpcObligations inside evaluateCondition. A
// dedicated fixture (not socialDialogue above) with its own `preEntry` node
// lets the "no resolvable speaker" fallback test force
// world.modules['dialogue-core'] into a speakerId:null state the same way
// the action.rejected suite above directly authors that namespace.
// ---------------------------------------------------------------------------

const obligationDialogue: DialogueDefinition = {
  id: 'obligation-vocab',
  speakers: ['merchant'],
  entryNodeId: 'entry',
  nodes: {
    preEntry: {
      id: 'preEntry',
      speaker: 'merchant',
      text: 'One moment.',
      choices: [{ id: 'proceed', text: 'Continue.', nextNodeId: 'entry' }],
    },
    entry: {
      id: 'entry',
      speaker: 'merchant',
      text: 'You owe me, or I owe you — let us settle it.',
      choices: [
        {
          id: 'owed-by-merchant', text: '[merchant owes player] Call it in.', nextNodeId: 'shop',
          condition: { type: 'obligation-exists', params: { npcId: 'merchant', direction: 'npc-owes-player' } },
        },
        {
          id: 'owed-to-merchant', text: '[player owes merchant] Pay the debt.', nextNodeId: 'shop',
          condition: { type: 'obligation-exists', params: { npcId: 'merchant', direction: 'player-owes-npc' } },
        },
        {
          id: 'any-obligation', text: '[any obligation with merchant, either direction] Speak of it.', nextNodeId: 'shop',
          condition: { type: 'obligation-exists', params: { npcId: 'merchant' } },
        },
        {
          id: 'default-speaker-obligation', text: '[no npcId param] Hm.', nextNodeId: 'shop',
          condition: { type: 'obligation-exists', params: {} },
        },
      ],
    },
    shop: { id: 'shop', speaker: 'merchant', text: 'Settled.' },
  },
};

function engineWithLedgers(ledgers: Map<string, NpcObligationLedger>) {
  const engine = buildEngine([obligationDialogue]);
  setPersistedNpcState(engine.world, [], [], ledgers);
  return engine;
}

describe('dialogue-core: obligation-exists condition (F-V31-OBLIG-DLG)', () => {
  it('reveals the choice when a persisted obligation matches both npcId and direction', () => {
    const ledgers = new Map<string, NpcObligationLedger>([
      ['merchant', { obligations: [createObligation('favor', 'npc-owes-player', 'merchant', 'player', 3, 'test', 0, null)] }],
    ]);
    const events = engineWithLedgers(ledgers).submitAction('speak', { targetIds: ['merchant'] });
    expect(enteredChoiceIds(events)).toContain('owed-by-merchant');
    expect(enteredChoiceIds(events)).not.toContain('owed-to-merchant'); // direction filter excludes it
  });

  it('hides the choice when the persisted obligation is for the same NPC but the opposite direction', () => {
    const ledgers = new Map<string, NpcObligationLedger>([
      ['merchant', { obligations: [createObligation('debt', 'player-owes-npc', 'merchant', 'player', 3, 'test', 0, null)] }],
    ]);
    const events = engineWithLedgers(ledgers).submitAction('speak', { targetIds: ['merchant'] });
    expect(enteredChoiceIds(events)).not.toContain('owed-by-merchant');
    expect(enteredChoiceIds(events)).toContain('owed-to-merchant');
  });

  it('hides every obligation-gated choice when nothing is persisted at all', () => {
    const engine = buildEngine([obligationDialogue]); // world.modules['npc-agency'] never written
    const events = engine.submitAction('speak', { targetIds: ['merchant'] });
    const ids = enteredChoiceIds(events);
    expect(ids).not.toContain('owed-by-merchant');
    expect(ids).not.toContain('owed-to-merchant');
    expect(ids).not.toContain('any-obligation');
    expect(ids).not.toContain('default-speaker-obligation');
  });

  it('an npcId filter with no direction matches an obligation of ANY direction for that NPC', () => {
    const ledgers = new Map<string, NpcObligationLedger>([
      ['merchant', { obligations: [createObligation('bribed', 'npc-owes-npc', 'merchant', 'guard', 2, 'test', 0, null)] }],
    ]);
    const events = engineWithLedgers(ledgers).submitAction('speak', { targetIds: ['merchant'] });
    expect(enteredChoiceIds(events)).toContain('any-obligation');
  });

  it('an npcId filter does not match a ledger persisted under a different NPC', () => {
    const ledgers = new Map<string, NpcObligationLedger>([
      ['guard', { obligations: [createObligation('favor', 'npc-owes-player', 'guard', 'player', 3, 'test', 0, null)] }],
    ]);
    const events = engineWithLedgers(ledgers).submitAction('speak', { targetIds: ['merchant'] });
    expect(enteredChoiceIds(events)).not.toContain('owed-by-merchant');
    expect(enteredChoiceIds(events)).not.toContain('any-obligation');
  });

  it('an omitted npcId defaults to the dialogue\'s current speaker', () => {
    const ledgers = new Map<string, NpcObligationLedger>([
      ['merchant', { obligations: [createObligation('saved', 'npc-owes-player', 'merchant', 'player', 3, 'test', 0, null)] }],
    ]);
    const events = engineWithLedgers(ledgers).submitAction('speak', { targetIds: ['merchant'] });
    expect(enteredChoiceIds(events)).toContain('default-speaker-obligation');
  });

  it('an omitted npcId does NOT match a ledger belonging to a different NPC than the current speaker', () => {
    const ledgers = new Map<string, NpcObligationLedger>([
      ['guard', { obligations: [createObligation('saved', 'npc-owes-player', 'guard', 'player', 3, 'test', 0, null)] }],
    ]);
    const events = engineWithLedgers(ledgers).submitAction('speak', { targetIds: ['merchant'] });
    expect(enteredChoiceIds(events)).not.toContain('default-speaker-obligation');
  });

  it('with no npcId param AND no resolvable dialogue speaker, matches across every persisted ledger', () => {
    const ledgers = new Map<string, NpcObligationLedger>([
      ['guard', { obligations: [createObligation('saved', 'npc-owes-player', 'guard', 'player', 3, 'test', 0, null)] }],
    ]);
    const engine = engineWithLedgers(ledgers);
    // Force the dialogue-core namespace into a state with a real active node
    // but no speaker — the same direct-authoring technique the
    // action.rejected suite above uses (e2's 'ghost'/e3's 'farewell' cases).
    engine.world.modules['dialogue-core'] = { activeDialogue: 'obligation-vocab', activeNodeId: 'preEntry', speakerId: null };
    const events = engine.submitAction('choose', { parameters: { choiceId: 'proceed' } });
    expect(enteredChoiceIds(events)).toContain('default-speaker-obligation');
  });
});

const chapelDialogue: DialogueDefinition = {
  id: 'chapel-gates',
  speakers: ['merchant'],
  entryNodeId: 'entry',
  nodes: {
    entry: {
      id: 'entry',
      speaker: 'merchant',
      text: 'The chapel waits.',
      choices: [
        {
          id: 'dusk-gate', text: '[dusk] Enter at dusk.', nextNodeId: 'shop',
          condition: { type: 'time-of-day', params: { equals: 'dusk' } },
        },
        {
          id: 'key-gate', text: '[chapel-key] Unlock the chapel.', nextNodeId: 'shop',
          condition: { type: 'has-item', params: { id: 'chapel-key' } },
        },
        {
          id: 'flag-gate', text: '[rite-done] Speak of the rite.', nextNodeId: 'shop',
          condition: { type: 'has-flag', params: { id: 'rite-done' } },
        },
        {
          id: 'always-open', text: 'Always.', nextNodeId: 'shop',
          condition: { type: 'always', params: {} },
        },
        {
          id: 'never-open', text: 'Never.', nextNodeId: 'shop',
          condition: { type: 'never', params: {} },
        },
        {
          id: 'level-gate', text: '[level] Power.', nextNodeId: 'shop',
          condition: { type: 'player-level', params: { op: '>=', value: 5 } },
        },
        {
          id: 'unknown-gate', text: 'Mystery.', nextNodeId: 'shop',
          condition: { type: 'not-a-real-operand', params: {} },
        },
      ],
    },
    shop: { id: 'shop', speaker: 'merchant', text: 'Very well.' },
  },
};

function chapelEngine(timeOfDay: string, inventory?: string[]) {
  return createTestEngine({
    modules: [createDialogueCore([chapelDialogue])],
    entities: [{ ...player, inventory }, npc],
    zones: [{ id: 'zone-a', roomId: 'test', name: 'Zone A', tags: [], neighbors: [], scene: { timeOfDay } }],
  });
}

describe('dialogue-core: remaining C3 families via condition-eval (F-6469b38f)', () => {
  it('a dusk gate is hidden at morning and visible at dusk', () => {
    const morning = chapelEngine('morning');
    expect(enteredChoiceIds(morning.submitAction('speak', { targetIds: ['merchant'] }))).not.toContain('dusk-gate');
    const dusk = chapelEngine('dusk');
    expect(enteredChoiceIds(dusk.submitAction('speak', { targetIds: ['merchant'] }))).toContain('dusk-gate');
  });

  it('has-item chapel-key is hidden until granted', () => {
    const locked = chapelEngine('dusk');
    expect(enteredChoiceIds(locked.submitAction('speak', { targetIds: ['merchant'] }))).not.toContain('key-gate');
    const unlocked = chapelEngine('dusk', ['chapel-key']);
    expect(enteredChoiceIds(unlocked.submitAction('speak', { targetIds: ['merchant'] }))).toContain('key-gate');
  });

  it('has-flag, always, and never follow the shared evaluator; player-level stays fail-closed; unknown kinds stay silent-true', () => {
    const engine = chapelEngine('dusk');
    const hidden = enteredChoiceIds(engine.submitAction('speak', { targetIds: ['merchant'] }));
    expect(hidden).not.toContain('flag-gate');
    expect(hidden).toContain('always-open');
    expect(hidden).not.toContain('never-open');
    expect(hidden).not.toContain('level-gate');
    expect(hidden).toContain('unknown-gate');

    const flagged = createTestEngine({
      modules: [createDialogueCore([chapelDialogue])],
      entities: [player, npc],
      zones: [{ id: 'zone-a', roomId: 'test', name: 'Zone A', tags: [], neighbors: [], scene: { timeOfDay: 'dusk' } }],
      globals: { 'rite-done': true },
    });
    expect(enteredChoiceIds(flagged.submitAction('speak', { targetIds: ['merchant'] }))).toContain('flag-gate');
  });
});

describe('dialogue-core: leverage-adjust effect (V3-DLG-2)', () => {
  it('writes the delta via applyLeverageDeltas onto the player custom fields and emits leverage.adjusted', () => {
    const engine = buildEngine([socialDialogue]);
    engine.store.state.entities['player'].custom = { 'leverage.favor': 10 };
    engine.submitAction('speak', { targetIds: ['merchant'] });
    const events = engine.submitAction('choose', { parameters: { choiceId: 'grant-favor' } });

    expect(getLeverageState(engine.world.entities['player'].custom ?? {}).favor).toBe(25); // 10 + 15
    const adjusted = events.find(e => e.type === 'leverage.adjusted');
    expect(adjusted).toBeDefined();
    expect(adjusted!.payload).toMatchObject({ currency: 'favor', delta: 15, value: 25 });
  });

  it('clamps at 100 — the same MAX_LEVERAGE clamp adjustLeverage enforces for the leverage verbs', () => {
    const engine = buildEngine([socialDialogue]);
    engine.store.state.entities['player'].custom = { 'leverage.favor': 90 };
    engine.submitAction('speak', { targetIds: ['merchant'] });
    const events = engine.submitAction('choose', { parameters: { choiceId: 'grant-favor' } });

    expect(getLeverageState(engine.world.entities['player'].custom ?? {}).favor).toBe(100); // clamped, not 105
    const adjusted = events.find(e => e.type === 'leverage.adjusted');
    expect(adjusted!.payload.value).toBe(100);
  });
});

describe('dialogue-core: reputation-adjust effect (V3-DLG-2)', () => {
  it('writes into the reputation_<factionId> global and emits reputation.adjusted', () => {
    const engine = buildEngine([socialDialogue]);
    engine.submitAction('speak', { targetIds: ['merchant'] });
    const events = engine.submitAction('choose', { parameters: { choiceId: 'boost-rep' } });

    expect(engine.world.globals['reputation_guild']).toBe(12);
    const adjusted = events.find(e => e.type === 'reputation.adjusted');
    expect(adjusted).toBeDefined();
    expect(adjusted!.payload).toMatchObject({ factionId: 'guild', delta: 12, value: 12 });
  });

  it('accumulates on top of an existing accrued value rather than overwriting it', () => {
    const engine = buildEngine([socialDialogue]);
    engine.store.state.globals['reputation_guild'] = 5;
    engine.submitAction('speak', { targetIds: ['merchant'] });
    engine.submitAction('choose', { parameters: { choiceId: 'boost-rep' } });

    expect(engine.world.globals['reputation_guild']).toBe(17); // 5 + 12, not overwritten to 12
  });
});

// ---------------------------------------------------------------------------
// V3-DLG-4: SEED-0 IDENTITY. No pre-existing pack's dialogue content
// references the new V3-DLG condition/effect kinds, so existing playthroughs
// are unaffected — new branches fire only when content opts in. These tests
// pin the three PRE-EXISTING kinds (global-equals, global-set, set-global) as
// byte-unchanged after this wave: a dedicated fixture exercising all three
// (global-equals had no coverage anywhere before this wave), plus a full
// re-run of the ORIGINAL merchant-greeting conversation's exact event-type
// trace end to end.
// ---------------------------------------------------------------------------

const seedZeroDialogue: DialogueDefinition = {
  id: 'seed-zero-identity',
  speakers: ['merchant'],
  entryNodeId: 'entry',
  nodes: {
    entry: {
      id: 'entry',
      speaker: 'merchant',
      text: 'Old business, unchanged.',
      choices: [
        {
          id: 'equals-gated', text: '[mood=friendly] Chat.', nextNodeId: 'shop',
          condition: { type: 'global-equals', params: { key: 'mood', value: 'friendly' } },
        },
        {
          id: 'set-gated', text: '[secretFlag set] Whisper.', nextNodeId: 'shop',
          condition: { type: 'global-set', params: { key: 'secretFlag' } },
        },
        {
          id: 'write-flag', text: 'Mark this meeting.', nextNodeId: 'shop',
          effects: [{ type: 'set-global', params: { key: 'meetingMarked', value: true } }],
        },
      ],
    },
    shop: { id: 'shop', speaker: 'merchant', text: 'Farewell.' },
  },
};

describe('dialogue-core: SEED-0 identity — global-equals/global-set/set-global unchanged (V3-DLG-4)', () => {
  it('global-equals: reveals the choice only when the global exactly matches (never tested before this wave)', () => {
    const engineMatch = buildEngine([seedZeroDialogue]);
    engineMatch.store.state.globals.mood = 'friendly';
    expect(enteredChoiceIds(engineMatch.submitAction('speak', { targetIds: ['merchant'] }))).toContain('equals-gated');

    const engineWrong = buildEngine([seedZeroDialogue]);
    engineWrong.store.state.globals.mood = 'hostile';
    expect(enteredChoiceIds(engineWrong.submitAction('speak', { targetIds: ['merchant'] }))).not.toContain('equals-gated');

    const engineUnset = buildEngine([seedZeroDialogue]);
    expect(enteredChoiceIds(engineUnset.submitAction('speak', { targetIds: ['merchant'] }))).not.toContain('equals-gated');
  });

  it('global-set: reveals the choice only when the global key is defined at all', () => {
    const engineSet = buildEngine([seedZeroDialogue]);
    engineSet.store.state.globals.secretFlag = true;
    expect(enteredChoiceIds(engineSet.submitAction('speak', { targetIds: ['merchant'] }))).toContain('set-gated');

    const engineUnset = buildEngine([seedZeroDialogue]);
    expect(enteredChoiceIds(engineUnset.submitAction('speak', { targetIds: ['merchant'] }))).not.toContain('set-gated');
  });

  it('set-global: writes the global and emits world.flag.changed, exactly as before', () => {
    const engine = buildEngine([seedZeroDialogue]);
    engine.submitAction('speak', { targetIds: ['merchant'] });
    const events = engine.submitAction('choose', { parameters: { choiceId: 'write-flag' } });

    expect(engine.world.globals.meetingMarked).toBe(true);
    const flagEvent = events.find(e => e.type === 'world.flag.changed');
    expect(flagEvent).toBeDefined();
    expect(flagEvent!.payload).toMatchObject({ key: 'meetingMarked', value: true });
  });

  it('a full run of the ORIGINAL merchant-greeting dialogue produces the exact same event-type trace as before this wave', () => {
    const engine = buildEngine(); // default: the pre-existing `dialogue` fixture, untouched by V3-DLG
    const speakEvents = engine.submitAction('speak', { targetIds: ['merchant'] });
    const buyEvents = engine.submitAction('choose', { parameters: { choiceId: 'buy' } });
    const doneEvents = engine.submitAction('choose', { parameters: { choiceId: 'done' } });

    expect(speakEvents.map(e => e.type)).toEqual(['dialogue.started', 'dialogue.node.entered']);
    expect(buyEvents.map(e => e.type)).toEqual([
      'dialogue.choice.selected', 'world.flag.changed', 'dialogue.node.entered',
    ]);
    // 'done' has no effects of its own; navigating into the leaf 'farewell'
    // node enters it, fires ITS effect, then ends — in that order (MOD-C-BH-02).
    expect(doneEvents.map(e => e.type)).toEqual([
      'dialogue.choice.selected', 'dialogue.node.entered', 'world.flag.changed', 'dialogue.ended',
    ]);
  });
});

describe('dialogue-core: faction-access condition (F-7d2c4c59)', () => {
  const accessDialogue: DialogueDefinition = {
    id: 'access-vocab',
    speakers: ['merchant'],
    entryNodeId: 'entry',
    nodes: {
      entry: {
        id: 'entry',
        speaker: 'merchant',
        text: 'State your business.',
        choices: [
          {
            id: 'privileged-node', text: '[privileged] Enter the back room.', nextNodeId: 'back',
            condition: { type: 'faction-access', params: { factionId: 'guild', minLevel: 'privileged' } },
          },
          {
            id: 'normal-node', text: '[normal] Speak as a member.', nextNodeId: 'shop',
            condition: { type: 'faction-access', params: { factionId: 'guild', minLevel: 'normal' } },
          },
        ],
      },
      back: { id: 'back', speaker: 'merchant', text: 'The inner office.' },
      shop: { id: 'shop', speaker: 'merchant', text: 'Very well.' },
    },
  };

  it('opens a restricted node after negotiate-access writes the stored mark', () => {
    const locked = buildEngine([accessDialogue]);
    const hidden = locked.submitAction('speak', { targetIds: ['merchant'] });
    expect(enteredChoiceIds(hidden)).not.toContain('normal-node');

    const opened = buildEngine([accessDialogue]);
    opened.store.state.entities['player'].custom = { 'access.guild': 'normal' };
    const shown = opened.submitAction('speak', { targetIds: ['merchant'] });
    expect(enteredChoiceIds(shown)).toContain('normal-node');
    expect(enteredChoiceIds(shown)).not.toContain('privileged-node');
  });

  it('denied is fail-closed against a privileged node', () => {
    const engine = buildEngine([accessDialogue]);
    engine.store.state.entities['player'].custom = { 'access.guild': 'denied' };
    const events = engine.submitAction('speak', { targetIds: ['merchant'] });
    expect(enteredChoiceIds(events)).not.toContain('privileged-node');
    expect(enteredChoiceIds(events)).not.toContain('normal-node');
  });
});
