// terminal-ui's first test file. This package (the CLI's freeform-text input
// path — packages/cli depends on it) shipped with zero test coverage. Focus
// is parseTextInput (F-1de46432's dead blank-input guard), with baseline
// smoke coverage for the render* functions and parseActionSelection so the
// package has a real regression net going forward.

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { createTestEngine, ENGINE_EVENT_TYPES } from '@ai-rpg-engine/core';
import type { EntityState, ResolvedEvent, ZoneState } from '@ai-rpg-engine/core';
import {
  parseTextInput,
  parseActionSelection,
  renderScene,
  renderEventLog,
  renderActions,
  renderDialogue,
  renderFullScreen,
  buildActionList,
  visibleDialogueChoices,
  formatEventLine,
  SILENT_EVENT_TYPES,
  textBar,
  DIALOGUE_LOOKBACK,
  SCREEN_WIDTH,
  MIN_RENDER_WIDTH,
  resolveRenderWidth,
  wrapToWidth,
  clipToWidth,
  frameRule,
  paddedMenuIndex,
  humanizeStateId,
} from './renderer.js';
import { detectColorEnabled, makePalette, stripAnsi } from './styles.js';
import { detectAsciiOnly, glyphsFor, ASCII_GLYPHS, UNICODE_GLYPHS } from './glyphs.js';

// Pin Unicode-capable TERM for tests that assert default Unicode glyphs even when
// the host runner invokes Vitest under TERM=dumb (F-b17f8e6d removed env.VITEST
// short-circuiting from production detection).
let origTerm: string | undefined;
let origAscii: string | undefined;
beforeAll(() => {
  origTerm = process.env.TERM;
  origAscii = process.env.ASCII_ONLY;
  if (process.env.TERM === 'dumb') process.env.TERM = 'xterm-256color';
  delete process.env.ASCII_ONLY;
});
afterAll(() => {
  if (origTerm === undefined) delete process.env.TERM;
  else process.env.TERM = origTerm;
  if (origAscii === undefined) delete process.env.ASCII_ONLY;
  else process.env.ASCII_ONLY = origAscii;
});

function makeWorld() {
  const zones: ZoneState[] = [
    { id: 'town-square', roomId: 'test', name: 'Town Square', tags: ['safe'], neighbors: ['back-alley'], interactables: ['fountain'] },
    { id: 'back-alley', roomId: 'test', name: 'Back Alley', tags: ['dark'], neighbors: ['town-square'] },
  ];
  const player: EntityState = {
    id: 'hero', blueprintId: 'hero', type: 'player', name: 'Hero',
    tags: ['player'], stats: {}, resources: { hp: 20, stamina: 10 },
    statuses: [], inventory: ['healing-draught'], zoneId: 'town-square',
  };
  const merchant: EntityState = {
    id: 'merchant_bram', blueprintId: 'merchant', type: 'npc', name: 'Merchant Bram',
    tags: ['npc'], stats: {}, resources: { hp: 10 }, statuses: [], zoneId: 'town-square',
  };
  const wolf: EntityState = {
    id: 'wolf', blueprintId: 'wolf', type: 'enemy', name: 'Wolf',
    tags: ['enemy'], stats: {}, resources: { hp: 8 }, statuses: [], zoneId: 'town-square',
  };
  const engine = createTestEngine({
    modules: [],
    zones,
    entities: [player, merchant, wolf],
    playerId: 'hero',
    startZone: 'town-square',
  });
  return engine.world;
}

describe('parseTextInput — equip/unequip item routing (F-ENG008)', () => {
  it('equip <partial> resolves the inventory item as parameters.itemId, never verb use', () => {
    const world = makeWorld();
    const player = world.entities['hero'];
    player.inventory = ['trident-and-net', 'healing-draught'];
    const parsed = parseTextInput('equip trident', world);
    expect(parsed).toEqual({ verb: 'equip', parameters: { itemId: 'trident-and-net' } });
  });

  it('unequip passes its argument through raw (equipped items have left the inventory)', () => {
    const world = makeWorld();
    const parsed = parseTextInput('unequip trident-and-net', world);
    expect(parsed).toEqual({ verb: 'unequip', parameters: { itemId: 'trident-and-net' } });
  });

  it('bare equip carries no parameters — the handler auto-resolves or rejects with a hint', () => {
    const world = makeWorld();
    expect(parseTextInput('equip', world)).toEqual({ verb: 'equip' });
  });
});

describe('parseTextInput — blank input (F-1de46432)', () => {
  it('returns null for an empty string', () => {
    const world = makeWorld();
    expect(parseTextInput('', world)).toBeNull();
  });

  it('returns null for whitespace-only input', () => {
    const world = makeWorld();
    expect(parseTextInput('   ', world)).toBeNull();
    expect(parseTextInput('\t\n', world)).toBeNull();
  });

  it('does not return a real action object with an empty verb', () => {
    // Pin the specific regression: before the fix, blank input fell through
    // to `return { verb: '' }` instead of `null`, because
    // ''.split(/\s+/) === [''] (length 1, never length 0), so the old
    // `parts.length === 0` guard never fired.
    const world = makeWorld();
    const result = parseTextInput('', world);
    expect(result).not.toEqual({ verb: '' });
  });
});

describe('parseTextInput — special verbs', () => {
  it('resolves "look" and its "l" shorthand to inspect', () => {
    const world = makeWorld();
    expect(parseTextInput('look', world)).toEqual({ verb: 'inspect' });
    expect(parseTextInput('l', world)).toEqual({ verb: 'inspect' });
  });

  it('resolves "save"', () => {
    const world = makeWorld();
    expect(parseTextInput('save', world)).toEqual({ verb: 'save' });
  });

  it('resolves "quit" and "exit"', () => {
    const world = makeWorld();
    expect(parseTextInput('quit', world)).toEqual({ verb: 'quit' });
    expect(parseTextInput('exit', world)).toEqual({ verb: 'quit' });
  });
});

describe('parseTextInput — target resolution', () => {
  it('resolves an exact entity name match, case-insensitively', () => {
    const world = makeWorld();
    expect(parseTextInput('speak Merchant Bram', world)).toEqual({ verb: 'speak', targetIds: ['merchant_bram'] });
  });

  it('resolves an exact entity id match', () => {
    const world = makeWorld();
    expect(parseTextInput('attack wolf', world)).toEqual({ verb: 'attack', targetIds: ['wolf'] });
  });

  it('resolves a prefix match on entity name', () => {
    const world = makeWorld();
    expect(parseTextInput('speak merch', world)).toEqual({ verb: 'speak', targetIds: ['merchant_bram'] });
  });

  it('resolves a substring match on entity name when no prefix matches', () => {
    const world = makeWorld();
    expect(parseTextInput('speak bram', world)).toEqual({ verb: 'speak', targetIds: ['merchant_bram'] });
  });

  it('resolves "use" against inventory, returning toolId not targetIds', () => {
    const world = makeWorld();
    expect(parseTextInput('use healing-draught', world)).toEqual({ verb: 'use', toolId: 'healing-draught' });
  });

  it('resolves "use" via a prefix match on an inventory item', () => {
    const world = makeWorld();
    expect(parseTextInput('use healing', world)).toEqual({ verb: 'use', toolId: 'healing-draught' });
  });

  it('resolves a neighbor zone by name for movement', () => {
    const world = makeWorld();
    expect(parseTextInput('move back alley', world)).toEqual({ verb: 'move', targetIds: ['back-alley'] });
  });

  it('falls back to a bare verb when nothing matches the target text', () => {
    const world = makeWorld();
    expect(parseTextInput('attack nonexistent', world)).toEqual({ verb: 'attack' });
  });

  it('returns a bare verb when there is no target text at all', () => {
    const world = makeWorld();
    expect(parseTextInput('inspect', world)).toEqual({ verb: 'inspect' });
  });
});

// P8-PS-003: resolution is verb-aware. Entity-first order let a name-shadowing
// entity hijack travel — live-caught: 'move crypt' next to exit 'Crypt
// Antechamber' matched the DEAD Crypt Stalker corpse instead, submitted move
// with a corpse as target, and the rejected round burned. Travel verbs now try
// neighbor zones first; every other verb keeps entity-first claim.
describe('parseTextInput — verb-aware resolution (P8-PS-003)', () => {
  /** The live trap's shape: an entity sharing a prefix with a destination. */
  function shadowedWorld() {
    const zones: ZoneState[] = [
      { id: 'vestry-passage', roomId: 'test', name: 'Vestry Passage', tags: [], neighbors: ['crypt-antechamber'] },
      { id: 'crypt-antechamber', roomId: 'test', name: 'Crypt Antechamber', tags: [], neighbors: ['vestry-passage'] },
    ];
    const player: EntityState = {
      id: 'hero', blueprintId: 'hero', type: 'player', name: 'Hero',
      tags: ['player'], stats: {}, resources: { hp: 20 }, statuses: [], zoneId: 'vestry-passage',
    };
    const stalker: EntityState = {
      id: 'crypt-stalker', blueprintId: 'stalker', type: 'enemy', name: 'Crypt Stalker',
      tags: ['enemy'], stats: {}, resources: { hp: 0 }, statuses: [], zoneId: 'vestry-passage',
    };
    const engine = createTestEngine({
      modules: [], zones, entities: [player, stalker],
      playerId: 'hero', startZone: 'vestry-passage',
    });
    return engine.world;
  }

  it("'move crypt' prefers the neighbor zone over the name-shadowing entity (the live trap)", () => {
    const world = shadowedWorld();
    expect(parseTextInput('move crypt', world)).toEqual({ verb: 'move', targetIds: ['crypt-antechamber'] });
  });

  it("'go' and 'travel' get the same zone-first treatment", () => {
    const world = shadowedWorld();
    expect(parseTextInput('go crypt', world)).toEqual({ verb: 'go', targetIds: ['crypt-antechamber'] });
    expect(parseTextInput('travel crypt', world)).toEqual({ verb: 'travel', targetIds: ['crypt-antechamber'] });
  });

  it("'attack crypt' still prefers the entity (combat keeps entity-first order)", () => {
    const world = shadowedWorld();
    expect(parseTextInput('attack crypt', world)).toEqual({ verb: 'attack', targetIds: ['crypt-stalker'] });
  });

  it('travel input with NO zone match still falls through to entities, then bare verb', () => {
    const world = shadowedWorld();
    // 'stalker' matches no neighbor — the entity fallback keeps working for
    // packs whose travel points at odd targets (ferries, mounts).
    expect(parseTextInput('move stalker', world)).toEqual({ verb: 'move', targetIds: ['crypt-stalker'] });
    expect(parseTextInput('move nowhere-real', world)).toEqual({ verb: 'move' });
  });

  it('non-travel verbs keep zone fallback when no entity matches (control)', () => {
    const world = shadowedWorld();
    expect(parseTextInput('scout antechamber', world)).toEqual({ verb: 'scout', targetIds: ['crypt-antechamber'] });
  });
});

describe('parseActionSelection', () => {
  it('maps a valid 1-based index to the corresponding action', () => {
    const world = makeWorld();
    const first = parseActionSelection('1', world);
    expect(first).not.toBeNull();
    expect(first!.verb).toBeTruthy();
  });

  it('returns null for an out-of-range index', () => {
    const world = makeWorld();
    expect(parseActionSelection('999', world)).toBeNull();
  });

  it('returns null for non-numeric input', () => {
    const world = makeWorld();
    expect(parseActionSelection('look', world)).toBeNull();
  });

  // F-7d5f3da9: parseInt prefix-parsed mixed tokens as the leading integer, so
  // '1a' / '1.5' / '1e2' fired action 1. Whole-token digits only — same as
  // parseExtraSelection.
  it("returns null for mixed tokens that prefix-parse as a menu index ('1a', '1.5', '1e2')", () => {
    const world = makeWorld();
    const first = parseActionSelection('1', world);
    expect(first).not.toBeNull();
    expect(parseActionSelection('1a', world)).toBeNull();
    expect(parseActionSelection('1.5', world)).toBeNull();
    expect(parseActionSelection('1e2', world)).toBeNull();
    expect(parseActionSelection('99a', world)).toBeNull();
  });
});

describe('render functions — smoke coverage', () => {
  it('renderScene includes the zone name, entities, and exits', () => {
    const world = makeWorld();
    const text = renderScene(world);
    expect(text).toContain('Town Square');
    expect(text).toContain('Merchant Bram');
    expect(text).toContain('Wolf');
    expect(text).toContain('Back Alley');
  });

  it('renderScene reports "nowhere" when the current zone does not exist', () => {
    const world = makeWorld();
    (world.locationId as string) = 'does-not-exist';
    expect(renderScene(world)).toContain('nowhere');
  });

  it('renderActions lists movement, NPC, and enemy options', () => {
    const world = makeWorld();
    const text = renderActions(world);
    expect(text).toContain('Move to Back Alley');
    expect(text).toContain('Speak to Merchant Bram');
    expect(text).toContain('Attack Wolf');
  });

  // F-fea7bb72: the base numbered menu's Attack entry checked `enemy` only,
  // never `hostile` — unlike turns.ts's listHostilesInPlayerZone, menu.ts's
  // menuTargetable, and endgame.ts's detectBaseOutcome, which all treat the
  // two tags as equivalent. A hostile-only entity would take NPC turns and
  // count toward victory, but never receive a numbered Attack entry.
  it('buildActionList offers Attack for a hostile-only entity, exactly like enemy (RED-PROOF: fails pre-fix)', () => {
    const world = makeWorld();
    world.entities['wolf'].tags = ['hostile']; // no 'enemy' tag
    const actions = buildActionList(world);
    expect(actions.some((a) => a.verb === 'attack' && a.label === 'Attack Wolf')).toBe(true);
  });

  it('buildActionList does not offer Attack for a DEFEATED hostile-only entity (hp <= 0 still excluded)', () => {
    const world = makeWorld();
    world.entities['wolf'].tags = ['hostile'];
    world.entities['wolf'].resources.hp = 0;
    const actions = buildActionList(world);
    expect(actions.some((a) => a.verb === 'attack')).toBe(false);
  });

  it('renderEventLog renders known event types and returns "" for none', () => {
    expect(renderEventLog([])).toBe('');
    const text = renderEventLog([
      { id: 'e1', tick: 0, type: 'combat.contact.hit', payload: {} },
    ] as never);
    expect(text).toContain('Hit!');
  });

  it('renderDialogue returns null when there is no active dialogue', () => {
    const world = makeWorld();
    expect(renderDialogue(world)).toBeNull();
  });

  it('renderFullScreen composes scene, actions, and dividers without throwing', () => {
    const world = makeWorld();
    const text = renderFullScreen(world, []);
    expect(text).toContain('Town Square');
    expect(text.length).toBeGreaterThan(0);
  });
});

// F-4b7e6f01: renderDialogue used to do up to three full
// `[...world.eventLog].reverse().find(...)` passes per render — each one
// copying and reversing the ENTIRE unbounded event log (core never caps or
// trims it), on every single turn via the CLI's render(), whether or not
// dialogue was active. renderEventLog's caller already demonstrated the
// bounded pattern (`eventLog.slice(-8)`); renderDialogue reached past it into
// the full log, so every turn's render cost grew with total session length —
// a silent session-long slowdown. These tests pin the bounded-scan contract.
describe('renderDialogue — bounded event-log scan (F-4b7e6f01)', () => {
  function ev(type: string, tick: number, payload: Record<string, unknown> = {}): ResolvedEvent {
    return { id: `e${tick}-${type}`, tick, type, payload };
  }

  function withEventLog(world: ReturnType<typeof makeWorld>, log: ResolvedEvent[], activeDialogue: string | null) {
    world.modules['dialogue-core'] = { activeDialogue };
    (world as { eventLog: ResolvedEvent[] }).eventLog = log;
    return world;
  }

  it('finds the active dialogue node within the recent window of a huge log', () => {
    const filler = Array.from({ length: 5000 }, (_, i) => ev('combat.contact.hit', i));
    const log = [
      ...filler,
      ev('dialogue.node.entered', 5000, {
        speaker: 'Bram',
        text: 'Well met.',
        choices: [{ id: 'c1', text: 'And you.', index: 0 }],
      }),
    ];
    const world = withEventLog(makeWorld(), log, 'bram-talk');

    const out = renderDialogue(world);
    expect(out).toContain('Bram');
    expect(out).toContain('Well met.');
    expect(out).toContain('[1] And you.');
  });

  it('does not scan past the lookback window — a node buried deeper than DIALOGUE_LOOKBACK is out of reach', () => {
    const buried = ev('dialogue.node.entered', 1, { speaker: 'Ghost', text: 'You cannot hear me.' });
    const filler = Array.from({ length: DIALOGUE_LOOKBACK + 50 }, (_, i) => ev('combat.contact.hit', i + 2));
    const world = withEventLog(makeWorld(), [buried, ...filler], 'ghost-talk');

    // Bounded work means the ancient node is genuinely out of reach: the
    // dialogue box degrades to null instead of paying a full-log scan.
    expect(renderDialogue(world)).toBeNull();
  });

  it('performs bounded work per render regardless of total log length', () => {
    // Worst old case: the no-active-dialogue branch copied + reversed the
    // whole log via [...world.eventLog] on every turn. Count element reads
    // through a Proxy — the read count must be a function of the lookback
    // window, not of the 50k-event session log.
    const filler = Array.from({ length: 50_000 }, (_, i) => ev('combat.contact.hit', i));
    let reads = 0;
    const proxied = new Proxy(filler, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && /^\d+$/.test(prop)) reads++;
        return Reflect.get(target, prop, receiver);
      },
    });
    const world = withEventLog(makeWorld(), proxied as unknown as ResolvedEvent[], null);

    renderDialogue(world);
    expect(reads).toBeLessThanOrEqual(DIALOGUE_LOOKBACK * 3);
  });

  it('still renders the just-ended dialogue line when it is recent (regression guard)', () => {
    const world = makeWorld();
    world.meta.tick = 6;
    withEventLog(world, [
      ev('dialogue.node.entered', 4, { speaker: 'Bram', text: 'Farewell, friend.' }),
      ev('dialogue.ended', 5),
    ], null);

    expect(renderDialogue(world)).toContain('Farewell, friend.');
  });

  it('does not render a stale ended-dialogue line from earlier ticks', () => {
    const world = makeWorld();
    world.meta.tick = 20;
    withEventLog(world, [
      ev('dialogue.node.entered', 4, { speaker: 'Bram', text: 'Farewell, friend.' }),
      ev('dialogue.ended', 5),
    ], null);

    expect(renderDialogue(world)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Stage C behavioral fixes — the render loop must give the player feedback.
// ---------------------------------------------------------------------------

function cev(type: string, payload: Record<string, unknown> = {}, extra: Partial<ResolvedEvent> = {}): ResolvedEvent {
  return { id: `e-${type}`, tick: 1, type, payload, ...extra };
}

// F-fdc1f590 / F-3b87da72: Director ruling R4 — eight narrator-voice hint
// fields (dialogueBias, dialogueHint, pressureHint, textureHint,
// opportunityHint, partyPresence on dialogue.node.entered; moodHint,
// situationHint on world.zone.entered/inspected) were computed by
// packages/modules and attached to event payloads with zero readers in
// terminal-ui or presentation. Six render in the Dialogue section (this
// block); two render inline in the event log (see the formatEvent describe
// block further down). Every case is a byte-attached/byte-absent pair, per
// hint, mirroring dialogue-core.test.ts's own per-hint pinning.
describe('renderDialogue — R4 hint placements (F-fdc1f590)', () => {
  function dialogueWorldWith(payload: Record<string, unknown>) {
    const world = makeWorld();
    world.modules['dialogue-core'] = { activeDialogue: 'mira-talk' };
    (world as { eventLog: ResolvedEvent[] }).eventLog = [
      cev('dialogue.node.entered', {
        speaker: 'Mira',
        text: "I don't know what you're talking about.",
        choices: [{ id: 'c1', text: 'Ask about the shipment', index: 0 }, { id: 'c2', text: 'Leave', index: 1 }],
        ...payload,
      }),
    ];
    return world;
  }

  it('textureHint renders on its own line, verbatim, above the speaker line — omitted, it is byte-absent', () => {
    const withHint = renderDialogue(dialogueWorldWith({ textureHint: 'Mira edging toward the exit, eyes darting' }), PLAIN);
    expect(withHint).toContain('  Mira edging toward the exit, eyes darting');
    const lines = withHint!.split('\n');
    expect(lines[0]).toBe('  Mira edging toward the exit, eyes darting');

    const without = renderDialogue(dialogueWorldWith({}), PLAIN);
    expect(without).not.toContain('edging toward the exit');
  });

  it('dialogueBias renders on its own line, verbatim, between textureHint and the speaker line — omitted, byte-absent', () => {
    const withHint = renderDialogue(
      dialogueWorldWith({ textureHint: 'Mira edging toward the exit, eyes darting', dialogueBias: 'A friend of the faction.' }),
      PLAIN,
    );
    const lines = withHint!.split('\n');
    expect(lines[0]).toBe('  Mira edging toward the exit, eyes darting');
    expect(lines[1]).toBe('  A friend of the faction.');
    expect(lines[2]).toContain('Mira:');

    const without = renderDialogue(dialogueWorldWith({}), PLAIN);
    expect(without).not.toContain('A friend of the faction.');
  });

  it('dialogueHint renders as a parenthetical on the SAME line as the speaker name — omitted, the speaker line is unchanged', () => {
    const withHint = renderDialogue(dialogueWorldWith({ dialogueHint: 'evasive, deflecting, changing subject' }), PLAIN);
    // Longer than SCREEN_WIDTH once the parenthetical joins it — wraps like
    // every other HUD/dialogue line; wrapToWidth is the source of truth for
    // exactly where.
    const expectedSpokenLines = wrapToWidth(
      '  Mira (evasive, deflecting, changing subject): "I don\'t know what you\'re talking about."',
    ).join('\n');
    expect(withHint).toContain(expectedSpokenLines);

    const without = renderDialogue(dialogueWorldWith({}), PLAIN);
    expect(without).toContain('Mira: "I don\'t know what you\'re talking about."');
    expect(without).not.toContain('(');
  });

  it('partyPresence renders as a trailing footer aside, wrapped in parens, verbatim, AFTER the numbered choices — omitted, byte-absent', () => {
    const withHint = renderDialogue(
      dialogueWorldWith({ partyPresence: 'Accompanied by Doc (support, HP 8/8, cautious)' }),
      PLAIN,
    );
    expect(withHint).toContain('  (Accompanied by Doc (support, HP 8/8, cautious))');
    const lines = withHint!.split('\n');
    const choiceIdx = lines.findIndex((l) => l.includes('[2] Leave'));
    const asideIdx = lines.findIndex((l) => l.includes('Accompanied by Doc'));
    expect(asideIdx).toBeGreaterThan(choiceIdx);

    const without = renderDialogue(dialogueWorldWith({}), PLAIN);
    expect(without).not.toContain('Accompanied by');
  });

  it('pressureHint renders as a labeled "Meanwhile:" footer aside — omitted, byte-absent', () => {
    const withHint = renderDialogue(
      dialogueWorldWith({
        pressureHint: 'faction-retaliation (imminent): the Ironclad Watch are mustering to move against you.',
      }),
      PLAIN,
    );
    // Longer than SCREEN_WIDTH — wraps, same guarantee as every other line.
    expect(withHint).toContain(
      wrapToWidth(
        '  (Meanwhile: faction-retaliation (imminent): the Ironclad Watch are mustering to move against you.)',
      ).join('\n'),
    );

    const without = renderDialogue(dialogueWorldWith({}), PLAIN);
    expect(without).not.toContain('Meanwhile:');
  });

  it('opportunityHint renders as a labeled "Unfinished business:" footer aside — omitted, byte-absent', () => {
    const withHint = renderDialogue(
      dialogueWorldWith({
        opportunityHint: 'delivery (available): Smuggle medicine past the checkpoint — 3 turns remaining',
      }),
      PLAIN,
    );
    expect(withHint).toContain(
      wrapToWidth(
        '  (Unfinished business: delivery (available): Smuggle medicine past the checkpoint — 3 turns remaining)',
      ).join('\n'),
    );

    const without = renderDialogue(dialogueWorldWith({}), PLAIN);
    expect(without).not.toContain('Unfinished business:');
  });

  it('combined frame: all six hints compose in the exact approved R4 order (finding mock, verbatim, wrapped at 60 cols like every other line)', () => {
    const world = dialogueWorldWith({
      textureHint: 'Mira edging toward the exit, eyes darting',
      dialogueBias: 'A friend of the faction.',
      dialogueHint: 'evasive, deflecting, changing subject',
      partyPresence: 'Accompanied by Doc (support, HP 8/8, cautious)',
      pressureHint: 'faction-retaliation (imminent): the Ironclad Watch are mustering to move against you.',
      opportunityHint: 'delivery (available): Smuggle medicine past the checkpoint — 3 turns remaining',
    });
    const out = renderDialogue(world, PLAIN);
    // Every line the finding's mock specifies, in the same order — several
    // exceed SCREEN_WIDTH once composed, so wrapToWidth (the same function
    // the implementation uses) is the source of truth for exactly where
    // each wraps, rather than assuming the mock's prose is unwrapped.
    const expected = [
      ...wrapToWidth('  Mira edging toward the exit, eyes darting'),
      ...wrapToWidth('  A friend of the faction.'),
      ...wrapToWidth('  Mira (evasive, deflecting, changing subject): "I don\'t know what you\'re talking about."'),
      '',
      '  [1] Ask about the shipment',
      '  [2] Leave',
      '',
      ...wrapToWidth('  (Accompanied by Doc (support, HP 8/8, cautious))'),
      ...wrapToWidth('  (Meanwhile: faction-retaliation (imminent): the Ironclad Watch are mustering to move against you.)'),
      ...wrapToWidth('  (Unfinished business: delivery (available): Smuggle medicine past the checkpoint — 3 turns remaining)'),
      '',
    ].join('\n');
    expect(out).toBe(expected);
  });

  it('no hints at all: byte-identical to the pre-R4 dialogue frame (regression guard)', () => {
    const out = renderDialogue(dialogueWorldWith({}), PLAIN);
    expect(out).toBe(
      [
        '  Mira: "I don\'t know what you\'re talking about."',
        '',
        '  [1] Ask about the shipment',
        '  [2] Leave',
        '',
      ].join('\n'),
    );
  });

  it('NO_COLOR / plain rendering is byte-identical to stripping ANSI from the colored path — no hint carries color-only signaling', () => {
    const world = dialogueWorldWith({
      textureHint: 'Mira edging toward the exit, eyes darting',
      dialogueBias: 'A friend of the faction.',
      dialogueHint: 'evasive, deflecting, changing subject',
    });
    const colored = renderDialogue(world, { color: true });
    const plain = renderDialogue(world, PLAIN);
    expect(stripAnsi(colored!)).toBe(plain);
  });
});

// CS-C-002: action.rejected / ability.rejected used to render null — a typo,
// "not enough stamina", "cannot reach X from Y", "on cooldown until tick N",
// or attacking a corpse all redrew an identical screen with zero feedback,
// even though the modules author player-grade `reason` strings.
describe('formatEvent — rejections surface their reason (CS-C-002)', () => {
  it('renders the module-authored reason for each rejection kind', () => {
    const reasons = [
      'not enough stamina',
      'cannot reach back-alley from town-square',
      'target is already defeated',
      'no target specified',
      'nothing to inspect: ghost',
    ];
    for (const reason of reasons) {
      const text = renderEventLog([cev('action.rejected', { reason })]);
      expect(text).toContain("You can't do that");
      expect(text.replace(/\s+/g, ' ')).toContain(reason);
    }
  });

  it('falls back to a generic line when reason is missing (never prints undefined)', () => {
    const text = renderEventLog([cev('action.rejected', {})]);
    expect(text).toContain("You can't do that");
    expect(text).not.toContain('undefined');
  });

  it('renders ability.rejected with the ability name and reason', () => {
    const text = renderEventLog([
      cev('ability.rejected', { abilityId: 'fireball', abilityName: 'Fireball', reason: 'on cooldown until tick 12' }),
    ]);
    expect(text).toContain('Fireball');
    expect(text).toContain('on cooldown until tick 12');
  });

  it('renders ability.check.failed as a visible failure', () => {
    const text = renderEventLog([
      cev('ability.check.failed', { abilityId: 'fireball', abilityName: 'Fireball', aborted: true }),
    ]);
    expect(text).toContain('Fireball');
    expect(text.toLowerCase()).toContain('fail');
  });
});

// F-ENG005: world-tick's pressure lifecycle events are player-facing — the
// world reacting to accumulated heat. Every visible transition renders in the
// telegraph voice; hidden ones render null (the reveal is their debut).
describe('formatEvent — pressure lifecycle renders (F-ENG005)', () => {
  const DESC = 'the city watch has placed a bounty on the player';

  it('renders a rumored spawn as spreading rumor', () => {
    const line = formatEventLine(
      cev('pressure.spawned', { kind: 'bounty-issued', description: DESC, visibility: 'rumored' }),
    );
    expect(line).toBe(`> Rumor spreads: ${DESC}.`);
  });

  it('renders known and public spawns with their own framings', () => {
    expect(
      formatEventLine(cev('pressure.spawned', { description: DESC, visibility: 'known' })),
    ).toBe(`> Word is out: ${DESC}.`);
    expect(
      formatEventLine(cev('pressure.spawned', { description: DESC, visibility: 'public' })),
    ).toBe(`> Proclaimed: ${DESC}.`);
  });

  it('renders a hidden spawn as null — the player must not see it yet', () => {
    expect(
      formatEventLine(cev('pressure.spawned', { description: DESC, visibility: 'hidden' })),
    ).toBeNull();
  });

  it('renders a fallout chain spawn as a consequence', () => {
    const line = formatEventLine(
      cev('pressure.spawned', {
        description: 'the watch sends hunters after the player',
        visibility: 'rumored',
        chainedFrom: 'wp_1',
      }),
    );
    expect(line).toBe('> Consequence: the watch sends hunters after the player.');
  });

  it('renders a reveal — the moment a hidden pressure surfaces', () => {
    const line = formatEventLine(
      cev('pressure.revealed', { description: DESC, visibility: 'rumored' }),
    );
    expect(line).toBe(`> Whispers reach you: ${DESC}.`);
  });

  it('renders escalations by band — growing mounts, urgent demands', () => {
    expect(
      formatEventLine(cev('pressure.escalated', { description: DESC, band: 'growing' })),
    ).toBe(`> Pressure mounts: ${DESC}.`);
    expect(
      formatEventLine(cev('pressure.escalated', { description: DESC, band: 'urgent' })),
    ).toBe(`> It can no longer be ignored: ${DESC}.`);
  });

  it('renders a visible expiry with the fallout summary; hidden expiry stays null', () => {
    expect(
      formatEventLine(
        cev('pressure.expired', {
          summary: 'bounty issued expired without resolution',
          visibility: 'rumored',
        }),
      ),
    ).toBe('> The moment passes: bounty issued expired without resolution.');
    expect(
      formatEventLine(cev('pressure.expired', { summary: 'x', visibility: 'hidden' })),
    ).toBeNull();
  });

  it('never prints undefined when descriptions are missing', () => {
    for (const type of ['pressure.spawned', 'pressure.revealed', 'pressure.escalated']) {
      const line = formatEventLine(cev(type, { visibility: 'rumored' }));
      expect(line).not.toBeNull();
      expect(line).not.toContain('undefined');
    }
    expect(formatEventLine(cev('pressure.expired', { visibility: 'rumored' }))).not.toContain(
      'undefined',
    );
  });

  it('renders an encounter spawn as label + authored trigger hook', () => {
    const line = formatEventLine(
      cev('encounter.spawned', {
        label: 'Patrol',
        description: 'Noise attracts the dead from nearby blocks',
      }),
    );
    expect(line).toBe('> Patrol: Noise attracts the dead from nearby blocks.');
  });

  it('encounter spawn falls back without undefined when payload fields are missing', () => {
    const line = formatEventLine(cev('encounter.spawned', {}));
    expect(line).toBe('> Encounter: something moves against you.');
  });
});

// F-ENG005: quest-core's three lifecycle events — the loop that gives the
// player an explicit reason to return. Same telegraph family as the
// pressure/encounter lines; every field falls back so a sparse payload still
// renders a complete sentence (never "undefined").
describe('formatEvent — quest lifecycle renders (F-ENG005)', () => {
  it('renders an offer with the quest name and the stage hook', () => {
    const line = formatEventLine(
      cev('quest.offered', {
        questId: 'ashes-below',
        questName: 'Ashes Below',
        stageName: 'Cross to the Vestry',
        stageDescription: 'Something scratches beyond the nave — find the vestry passage',
      }),
    );
    expect(line).toBe(
      '> New quest — Ashes Below: Something scratches beyond the nave — find the vestry passage.',
    );
  });

  it('renders a stage advance with the NEXT stage hook', () => {
    const line = formatEventLine(
      cev('quest.stage.advanced', {
        questName: 'Ashes Below',
        via: 'advance',
        stageName: 'Lay the Dead to Rest',
        stageDescription: 'Put two of the risen brothers back in the ground',
      }),
    );
    expect(line).toBe(
      '> Quest advanced — Ashes Below: Put two of the risen brothers back in the ground.',
    );
  });

  it("renders the fail branch as a turn, not progress (via:'fail')", () => {
    const line = formatEventLine(
      cev('quest.stage.advanced', {
        questName: 'The Oath',
        via: 'fail',
        stageName: 'Do Penance',
      }),
    );
    expect(line).toBe('> The quest turns — The Oath: Do Penance.');
  });

  it('renders completion with the reward summary', () => {
    const line = formatEventLine(
      cev('quest.completed', {
        questName: "The Warden's Rest",
        rewardSummary: ['30 xp', 'healing-draught'],
      }),
    );
    expect(line).toBe("> Quest complete — The Warden's Rest. Reward: 30 xp, healing-draught.");
  });

  it('renders completion without rewards as a clean sentence', () => {
    expect(formatEventLine(cev('quest.completed', { questName: 'The Echo' }))).toBe(
      '> Quest complete — The Echo.',
    );
  });

  it('never prints undefined when quest payload fields are missing', () => {
    for (const type of ['quest.offered', 'quest.stage.advanced', 'quest.completed']) {
      const line = formatEventLine(cev(type, {}));
      expect(line).not.toBeNull();
      expect(line).not.toContain('undefined');
    }
    // questId fallback when the name is absent
    expect(formatEventLine(cev('quest.offered', { questId: 'hunt' }))).toContain('hunt');
  });
});

// CS-C-003: the renderer's own menu items "[7] Look around" and
// "[N] Inspect X" emit world.zone.inspected / world.entity.inspected with
// rich payloads — and then rendered null, a visible no-op.
describe('formatEvent — inspect and look produce output (CS-C-003)', () => {
  it('renders world.zone.inspected with zone name, other entities, and interactables', () => {
    const text = renderEventLog([
      cev('world.zone.inspected', {
        zoneId: 'town-square',
        zoneName: 'Town Square',
        tags: ['safe'],
        entities: [
          { id: 'hero', name: 'Hero', type: 'player', tags: ['player'] },
          { id: 'merchant_bram', name: 'Merchant Bram', type: 'npc', tags: ['npc'] },
          { id: 'wolf', name: 'Wolf', type: 'enemy', tags: ['enemy'] },
        ],
        interactables: ['fountain'],
        exits: ['back-alley'],
        hazards: [],
      }, { actorId: 'hero' }),
    ]);
    expect(text).toContain('Town Square');
    expect(text).toContain('Merchant Bram');
    expect(text).toContain('Wolf');
    expect(text).toContain('fountain');
    // The inspecting actor is not listed among the things they "see"
    expect(text).not.toContain('Hero');
  });

  it('renders zone hazards when present', () => {
    const text = renderEventLog([
      cev('world.zone.inspected', {
        zoneId: 'crypt', zoneName: 'Crypt', tags: [], entities: [],
        interactables: [], exits: [], hazards: ['unstable-floor'],
      }, { actorId: 'hero' }),
    ]);
    expect(text).toContain('Crypt');
    expect(text.toLowerCase()).toContain('hazard');
  });

  it('renders world.entity.inspected with name, HP, and humanized statuses', () => {
    const text = renderEventLog([
      cev('world.entity.inspected', {
        entityId: 'wolf', name: 'Wolf', type: 'enemy', tags: ['enemy'],
        stats: {}, resources: { hp: 8, maxHp: 10 },
        statuses: ['combat:off_balance'],
      }),
    ]);
    expect(text).toContain('Wolf');
    expect(text).toContain('HP: 8/10');
    expect(text).toContain('Off Balance');
    expect(text).not.toContain('combat:off_balance');
  });

  it('renders a defeated inspect target as defeated, not as a raw HP: 0 line', () => {
    const text = renderEventLog([
      cev('world.entity.inspected', {
        entityId: 'warden', name: 'Crypt Warden', type: 'enemy', tags: ['enemy'],
        stats: {}, resources: { hp: 0, maxHp: 12 }, statuses: ['combat:fleeing'],
      }),
    ]);
    expect(text).toContain('Crypt Warden');
    expect(text.toLowerCase()).toContain('defeated');
    expect(text).not.toContain('combat:fleeing');
  });
});

// F-fdc1f590 / F-3b87da72 (R4): moodHint/situationHint are the two hints that
// render inline in the EVENT LOG (not the Dialogue section — see the
// renderDialogue describe block above for the other six). Both require only
// a formatEventLineRaw change and reach narration/TTS for free once rendered
// here (narrationTextFromEvents reads formatEventLine's output directly).
describe('formatEvent — moodHint / situationHint hint placements (F-fdc1f590)', () => {
  it('moodHint appends a verbatim parenthetical after the zone-entered line, with a period separating the two clauses', () => {
    const text = renderEventLog([
      cev('world.zone.entered', {
        zoneId: 'chapel-steps', zoneName: 'Chapel Steps', moodHint: 'Chapel Grounds: calm and watchful',
      }),
    ]);
    // renderEventLog wraps every line at SCREEN_WIDTH (same as every other
    // log line) — wrapToWidth is the source of truth for exactly where.
    expect(text).toContain(
      wrapToWidth('  > Entered Chapel Steps. (Chapel Grounds: calm and watchful)').join('\n'),
    );
  });

  it('omitted moodHint: byte-identical to the pre-R4 zone-entered line (regression guard)', () => {
    const text = renderEventLog([cev('world.zone.entered', { zoneId: 'chapel-steps', zoneName: 'Chapel Steps' })]);
    expect(text).toContain('Entered Chapel Steps');
    expect(text).not.toContain('(');
  });

  it('actor gate: follower world.zone.entered produces no "> Entered" line while player line is byte-identical', () => {
    const followerEntry = cev(
      'world.zone.entered',
      { zoneId: 'chapel-steps', zoneName: 'Chapel Steps', moodHint: 'Chapel Grounds: calm and watchful' },
      { actorId: 'aldric' },
    );
    const playerEntryPlain = cev(
      'world.zone.entered',
      { zoneId: 'chapel-steps', zoneName: 'Chapel Steps' },
      { actorId: 'hero' },
    );
    const playerEntryMood = cev(
      'world.zone.entered',
      { zoneId: 'chapel-steps', zoneName: 'Chapel Steps', moodHint: 'Chapel Grounds: calm and watchful' },
      { actorId: 'hero' },
    );

    // Non-player zone entry suppressed across single-line, log, and full-screen callers
    expect(formatEventLine(followerEntry, { playerId: 'hero' })).toBeNull();
    expect(renderEventLog([followerEntry], 8, { color: false, playerId: 'hero' })).toBe('');

    const world = makeWorld();
    const screen = stripAnsi(renderFullScreen(world, [followerEntry], PLAIN));
    expect(screen).not.toContain('> Entered');
    expect(screen).not.toContain('Entered Chapel Steps');

    // Player entry stays byte-identical with and without moodHint
    expect(formatEventLine(playerEntryPlain, { playerId: 'hero' })).toBe(
      '> Entered Chapel Steps',
    );
    expect(formatEventLine(playerEntryMood, { playerId: 'hero' })).toBe(
      '> Entered Chapel Steps. (Chapel Grounds: calm and watchful)',
    );

    // Standalone formatEventLine with no playerId preserves existing unattributed behavior
    expect(formatEventLine(playerEntryPlain)).toBe('> Entered Chapel Steps');
  });

  it('situationHint appends a labeled "Situation:" clause after You-see/Points-of-interest/Hazards, verbatim', () => {
    const text = renderEventLog([
      cev('world.zone.inspected', {
        zoneId: 'market-square', zoneName: 'the Market Square', tags: [],
        entities: [{ id: 'old-tomas', name: 'Old Tomas', type: 'npc', tags: [] }],
        interactables: [], exits: [], hazards: [],
        situationHint: 'Market feels unstable and high-alert. The watch are on high alert',
      }, { actorId: 'hero' }),
    ]);
    expect(text).toContain(
      wrapToWidth(
        '  > You look around the Market Square. You see: Old Tomas. Situation: Market feels unstable and high-alert. The watch are on high alert.',
      ).join('\n'),
    );
  });

  it('omitted situationHint: byte-identical to the pre-R4 inspect line (regression guard)', () => {
    const text = renderEventLog([
      cev('world.zone.inspected', {
        zoneId: 'market-square', zoneName: 'the Market Square', tags: [],
        entities: [{ id: 'old-tomas', name: 'Old Tomas', type: 'npc', tags: [] }],
        interactables: [], exits: [], hazards: [],
      }, { actorId: 'hero' }),
    ]);
    expect(text).toContain('You look around the Market Square. You see: Old Tomas.');
    expect(text).not.toContain('Situation:');
  });

  // F-9b93f45b optional sibling: inspect already carries moodHint from
  // walk-in; render it after the look-around clause. Omitted stays today's bytes.
  it('inspect moodHint appends a parenthetical after the look-around clause', () => {
    const text = renderEventLog([
      cev('world.zone.inspected', {
        zoneId: 'chapel-entrance', zoneName: 'Ruined Chapel Entrance', tags: [],
        entities: [], interactables: [], exits: [], hazards: [],
        moodHint: 'Chapel Grounds: calm and watchful',
      }, { actorId: 'hero' }),
    ]);
    expect(text).toContain(
      wrapToWidth('  > You look around Ruined Chapel Entrance. (Chapel Grounds: calm and watchful)').join('\n'),
    );
  });

  it('omitted inspect moodHint: byte-identical to today\'s look-around line', () => {
    const text = renderEventLog([
      cev('world.zone.inspected', {
        zoneId: 'chapel-entrance', zoneName: 'Ruined Chapel Entrance', tags: [],
        entities: [], interactables: [], exits: [], hazards: [],
      }, { actorId: 'hero' }),
    ]);
    expect(text).toContain('You look around Ruined Chapel Entrance.');
    expect(text).not.toContain('(');
  });
});

// CS-C-004: renderEventLog sliced the last N events BEFORE filtering, so the
// killing blow "X defeated!" was pushed out of the window by unrenderable
// defeat.fallout/aftermath bookkeeping — the fight climax rendered as an
// empty divider.
describe('renderEventLog — filter first, then window (CS-C-004)', () => {
  it('keeps the defeat line visible when bookkeeping events follow it', () => {
    const bookkeeping = Array.from({ length: 10 }, (_, i) =>
      cev(`defeat.fallout.step${i}`, { detail: i }),
    );
    const text = renderEventLog([
      cev('combat.entity.defeated', { entityId: 'wolf', entityName: 'Wolf' }),
      ...bookkeeping,
    ]);
    expect(text).toContain('Wolf defeated!');
  });

  it('returns "" (not a lone newline) when no event is renderable — no empty divider', () => {
    const bookkeeping = Array.from({ length: 5 }, (_, i) => cev(`world.flag.changed`, { i }));
    expect(renderEventLog(bookkeeping)).toBe('');
  });

  it('still caps output at the limit, counting renderable lines only', () => {
    const hits = Array.from({ length: 12 }, (_, i) =>
      cev('combat.damage.applied', { damage: i, currentHp: 20 - i }),
    );
    const text = renderEventLog(hits, 8);
    const lines = text.split('\n').filter(l => l.trim().length > 0);
    expect(lines).toHaveLength(8);
    // The newest events win the window
    expect(text).toContain('11 damage dealt');
    expect(text).not.toContain('> 0 damage dealt');
  });

  it('renderFullScreen shows the killing blow even through the CLI\'s raw slice(-8) window', () => {
    // The CLI passes world.eventLog.slice(-8) — a RAW window. With ≥8
    // bookkeeping events after the defeat, the defeat event never reaches
    // renderEventLog via the argument. renderFullScreen owns the fix: it
    // renders from world.eventLog itself.
    const world = makeWorld();
    const bookkeeping = Array.from({ length: 9 }, (_, i) =>
      cev(`defeat.fallout.step${i}`, { detail: i }),
    );
    (world as { eventLog: ResolvedEvent[] }).eventLog = [
      cev('combat.entity.defeated', { entityId: 'wolf', entityName: 'Wolf' }),
      ...bookkeeping,
    ];
    const cliStyleWindow = world.eventLog.slice(-8);
    const text = renderFullScreen(world, cliStyleWindow);
    expect(text).toContain('Wolf defeated!');
  });
});

// Item 4: guard, disengage, interception, and the DoT/HoT lifecycle were all
// silent — visible state changes with no text.
describe('formatEvent — combat maneuver events render (CS-C amend)', () => {
  it('renders combat.guard.start', () => {
    const text = renderEventLog([cev('combat.guard.start', { entityId: 'hero', entityName: 'Hero' })]);
    expect(text).toContain('Hero');
    expect(text.toLowerCase()).toContain('guard');
  });

  it('renders combat.guard.absorbed with the damage reduction', () => {
    const text = renderEventLog([
      cev('combat.guard.absorbed', { entityId: 'hero', entityName: 'Hero', originalDamage: 6, reducedDamage: 3 }),
    ]);
    expect(text).toContain('Hero');
    expect(text).toContain('6');
    expect(text).toContain('3');
  });

  it('renders combat.guard.broken', () => {
    const text = renderEventLog([
      cev('combat.guard.broken', { attackerId: 'wolf', attackerName: 'Wolf', targetId: 'hero', targetName: 'Hero' }),
    ]);
    expect(text).toContain('Wolf');
    expect(text).toContain('Hero');
    expect(text.toLowerCase()).toContain('guard');
  });

  it('renders combat.counter.off_balance', () => {
    const text = renderEventLog([
      cev('combat.counter.off_balance', { entityId: 'wolf', entityName: 'Wolf', causedBy: 'hero', causedByName: 'Hero' }),
    ]);
    expect(text).toContain('Wolf');
    expect(text.toLowerCase()).toContain('off balance');
  });

  it('renders combat.companion.intercepted', () => {
    const text = renderEventLog([
      cev('combat.companion.intercepted', {
        interceptorId: 'ally', interceptorName: 'Mira', targetId: 'hero', targetName: 'Hero', damage: 4,
      }),
    ]);
    expect(text).toContain('Mira');
    expect(text).toContain('Hero');
    expect(text.toLowerCase()).toContain('intercept');
  });

  it('renders disengage success and failure distinctly', () => {
    const ok = renderEventLog([cev('combat.disengage.success', { entityId: 'hero', entityName: 'Hero', fromZoneId: 'a', toZoneId: 'b' })]);
    expect(ok).toContain('Hero');
    expect(ok.toLowerCase()).toContain('break');

    const fail = renderEventLog([cev('combat.disengage.fail', { entityId: 'hero', entityName: 'Hero', roll: 90, needed: 40 })]);
    expect(fail).toContain('Hero');
    expect(fail.toLowerCase()).toContain('fail');
  });
});

// F-deb1375c / R4: combat.encounter.cleared is the clearance discriminant.
// Victory (and omitted) stay null so "X defeated!" remains the win beat;
// retreat renders one muted line.
describe('formatEvent — combat.encounter.cleared outcome (F-deb1375c)', () => {
  it('victory (and omitted) stay null so the kill line remains the win beat', () => {
    expect(formatEventLine(cev('combat.encounter.cleared', { outcome: 'victory' }))).toBeNull();
    expect(formatEventLine(cev('combat.encounter.cleared', {}))).toBeNull();
    expect(formatEventLine(cev('combat.encounter.cleared', { outcome: 'draw' }))).toBeNull();
  });

  it('retreat renders a single clearance line', () => {
    expect(formatEventLine(cev('combat.encounter.cleared', { outcome: 'retreat' }))).toBe(
      '> The fight breaks off.',
    );
  });

  it('the retreat line is dim (MUTED_EVENTS), not alert-bold', () => {
    const colored = renderEventLog(
      [cev('combat.encounter.cleared', { outcome: 'retreat' })],
      8,
      { color: true },
    );
    const line = colored.split('\n').find((l) => stripAnsi(l).includes('The fight breaks off.')) ?? '';
    expect(line).toContain('\u001b[2m');
    expect(line).not.toContain('\u001b[1m');
  });
});

describe('formatEvent — DoT/HoT lifecycle renders (CS-C amend)', () => {
  it('renders status.periodic.damage as "Burning: -3 HP"', () => {
    const text = renderEventLog([
      cev('status.periodic.damage', { statusId: 'burning', amount: 3, hpBefore: 10, hpAfter: 7 }),
    ]);
    expect(text).toContain('Burning');
    expect(text).toContain('-3 HP');
  });

  it('renders status.periodic.heal as "Regenerating: +2 HP"', () => {
    const text = renderEventLog([
      cev('status.periodic.heal', { statusId: 'regenerating', amount: 2, actual: 2, resource: 'hp' }),
    ]);
    expect(text).toContain('Regenerating');
    expect(text).toContain('+2 HP');
  });

  it('renders non-hp periodic heals with their resource name', () => {
    const text = renderEventLog([
      cev('status.periodic.heal', { statusId: 'second-wind', amount: 2, actual: 2, resource: 'stamina' }),
    ]);
    expect(text).toContain('+2 stamina');
  });

  it('renders status.periodic.expired as "X wore off"', () => {
    const text = renderEventLog([
      cev('status.periodic.expired', { statusId: 'burning', appliedAtTick: 1, durationTicks: 3 }),
    ]);
    expect(text).toContain('Burning');
    expect(text).toContain('wore off');
  });

  it('prefers module-authored description metadata when present', () => {
    const text = renderEventLog([
      cev('status.periodic.damage', { statusId: 'burning', amount: 3, description: 'The flames gnaw deeper.' }),
    ]);
    expect(text).toContain('The flames gnaw deeper.');
  });

  it('humanizes status ids in the applied/removed/expired lines', () => {
    const applied = renderEventLog([cev('status.applied', { statusId: 'combat:guarded', stacks: 1 })]);
    expect(applied).toContain('Guarded');
    expect(applied).not.toContain('combat:guarded');

    const expired = renderEventLog([cev('status.expired', { statusId: 'engagement:isolated', stacks: 1 })]);
    expect(expired).toContain('Isolated');
    expect(expired).not.toContain('engagement:isolated');
  });
});

describe('formatEvent — ability.used renders with flavor text (CS-C amend)', () => {
  it('renders actor, ability name, and targets', () => {
    const text = renderEventLog([
      cev('ability.used', {
        abilityId: 'fireball', abilityName: 'Fireball', actorId: 'hero', actorName: 'Hero',
        targetIds: ['wolf'], targetNames: ['Wolf'],
      }),
    ]);
    expect(text).toContain('Hero');
    expect(text).toContain('Fireball');
    expect(text).toContain('Wolf');
  });

  it('appends ui flavor text when authored', () => {
    const text = renderEventLog([
      cev('ability.used', {
        abilityId: 'fireball', abilityName: 'Fireball', actorId: 'hero', actorName: 'Hero',
        targetIds: [], targetNames: [],
        ui: { text: 'A roaring gout of flame.' },
      }),
    ]);
    expect(text).toContain('A roaring gout of flame.');
  });
});

// F-0a572dd7: progression.node.unlocked rendered null — selecting a menu
// unlock entry ("[N] Unlock Toughened (10 xp)") narrated "All is quiet."
// and logged nothing after a successful XP spend.
describe('formatEvent — progression unlocks render (F-0a572dd7)', () => {
  it('renders the unlocked node by humanized id', () => {
    const text = renderEventLog([
      cev('progression.node.unlocked', {
        treeId: 'combat-mastery', nodeId: 'toughened', effects: ['stat-boost'],
      }),
    ]);
    expect(text).toContain('Unlocked Toughened');
  });

  it('falls back gracefully when nodeId is missing (never prints undefined)', () => {
    const text = renderEventLog([cev('progression.node.unlocked', {})]);
    expect(text).toContain('Unlocked');
    expect(text).not.toContain('undefined');
  });

  it('renders unlock rejections with the module-authored reason', () => {
    const text = renderEventLog([
      cev('progression.unlock.rejected', {
        treeId: 'combat-mastery', nodeId: 'keen-eye', reason: 'insufficient xp: have 5, need 15',
      }),
    ]);
    expect(text).toContain("You can't unlock Keen Eye");
    expect(text.replace(/\s+/g, ' ')).toContain('insufficient xp: have 5, need 15');
  });
});

// MEDIUM: raw state ids leaked into the HUD ("Status: engagement:isolated",
// "! Crypt Warden (HP: 0) [combat:fleeing]" for a corpse).
describe('renderScene — humanized state labels, no corpse statuses (CS-C amend)', () => {
  it('humanizes the player status line', () => {
    const world = makeWorld();
    world.entities['hero'].statuses = [
      { id: 's1', statusId: 'engagement:isolated', appliedAtTick: 0 },
    ];
    const text = renderScene(world);
    expect(text).toContain('Isolated');
    expect(text).not.toContain('engagement:isolated');
  });

  it('humanizes entity status tags in the scene list', () => {
    const world = makeWorld();
    world.entities['wolf'].statuses = [
      { id: 's2', statusId: 'combat:off_balance', appliedAtTick: 0 },
    ];
    const text = renderScene(world);
    expect(text).toContain('Off Balance');
    expect(text).not.toContain('combat:off_balance');
  });

  it('suppresses statuses on defeated entities and marks them defeated', () => {
    const world = makeWorld();
    world.entities['wolf'].resources.hp = 0;
    world.entities['wolf'].statuses = [
      { id: 's3', statusId: 'combat:fleeing', appliedAtTick: 0 },
    ];
    const text = renderScene(world);
    expect(text).toContain('Wolf');
    expect(text).toContain('defeated');
    expect(text).not.toContain('Fleeing');
    expect(text).not.toContain('combat:fleeing');
    expect(text).not.toContain('(HP: 0)');
  });
});

// entityKind() classified 'enemy' via the `enemy` tag only, never `hostile` —
// contradicting turns.ts's documented parity claim ("the same
// explicit-hostility convention the terminal-ui scene list uses") and this
// codebase's other hostility checks (turns.ts's listHostilesInPlayerZone,
// menu.ts's menuTargetable, endgame.ts's detectBaseOutcome). A hostile-only
// entity rendered as kind 'other': no red color, and no HP/status line at
// all (entityLine only shows one for kind 'enemy'/'ally').
describe('entityKind — hostile tag parity with enemy (F-7e0ff4be)', () => {
  function hostileOnlyWorld() {
    const world = makeWorld();
    world.entities['wolf'].tags = ['hostile']; // no 'enemy' tag
    return world;
  }

  it('a hostile-only entity gets an HP line, exactly like an enemy would (RED-PROOF: fails pre-fix, kind would be "other")', () => {
    const world = hostileOnlyWorld();
    const text = renderScene(world, PLAIN);
    expect(text).toContain('HP 8');
  });

  it('a hostile-only entity paints red and uses the enemy icon, exactly like an enemy would', () => {
    const world = hostileOnlyWorld();
    const text = renderScene(world, COLORED);
    const pal = makePalette(true);
    expect(text).toContain(pal.red('! Wolf'));
  });

  it('control: the plain enemy tag still classifies as enemy', () => {
    const world = makeWorld(); // wolf keeps its default ['enemy'] tag
    const text = renderScene(world, PLAIN);
    expect(text).toContain('HP 8');
  });
});

// ---------------------------------------------------------------------------
// Stage D — visual composition. The screen is the product's only "screen":
// labeled section rules, a glanceable HUD, a grouped/aligned menu, and an
// optional color layer that degrades to byte-identical plain text.
// ---------------------------------------------------------------------------

const PLAIN = { color: false } as const;
const COLORED = { color: true } as const;

/** Rule lines are every line made of `─` (plain or labeled). */
function ruleLines(screen: string): string[] {
  return screen.split('\n').filter(l => l.startsWith('─'));
}

describe('Stage D — labeled section rules frame the screen', () => {
  it('renders zone name, Status, and Actions as labeled rules', () => {
    const world = makeWorld();
    const screen = renderFullScreen(world, [], PLAIN);
    expect(screen).toContain('── Town Square ');
    expect(screen).toContain('── Status ');
    expect(screen).toContain('── Actions ');
  });

  it('every rule line is exactly SCREEN_WIDTH characters wide', () => {
    const world = makeWorld();
    const screen = renderFullScreen(world, [], PLAIN);
    const rules = ruleLines(screen);
    expect(rules.length).toBeGreaterThanOrEqual(4); // zone, Status, Actions, closer
    for (const line of rules) {
      expect(line).toHaveLength(SCREEN_WIDTH);
    }
  });

  it('closes the screen with a plain full-width rule directly under the menu', () => {
    const world = makeWorld();
    const screen = renderFullScreen(world, [], PLAIN);
    const lines = screen.split('\n');
    expect(lines[lines.length - 1]).toBe('─'.repeat(SCREEN_WIDTH));
    // Tight: no blank line between the last action and the closing rule.
    expect(lines[lines.length - 2]).toContain('Look around');
  });

  it('skips the Log section entirely when no event is renderable — no lone divider', () => {
    const world = makeWorld();
    const screen = renderFullScreen(world, [], PLAIN);
    expect(screen).not.toContain('── Log ');
  });

  it('shows the Log section when a renderable event exists', () => {
    const world = makeWorld();
    (world as { eventLog: ResolvedEvent[] }).eventLog = [
      { id: 'e1', tick: 1, type: 'combat.contact.hit', payload: {} },
    ];
    const screen = renderFullScreen(world, [], PLAIN);
    expect(screen).toContain('── Log ');
    expect(screen).toContain('> Hit!');
  });

  it('shows a labeled Dialogue section when dialogue is active', () => {
    const world = makeWorld();
    world.modules['dialogue-core'] = { activeDialogue: 'bram-talk' };
    (world as { eventLog: ResolvedEvent[] }).eventLog = [
      {
        id: 'e1', tick: 1, type: 'dialogue.node.entered',
        payload: { speaker: 'Bram', text: 'Well met.', choices: [{ id: 'c1', text: 'And you.', index: 0 }] },
      },
    ];
    const screen = renderFullScreen(world, [], PLAIN);
    expect(screen).toContain('── Dialogue ');
    expect(screen).toContain('Bram: "Well met."');
    expect(screen).toContain('[1] And you.');
  });

  // T0-menu-collisions (a): during active dialogue the base action menu used
  // to render below the dialogue choices — two colliding `[1]`/`[2]` columns
  // on one frame, and the base menu's numbers were lies (the router resolves
  // numbers to dialogue choices first). The Actions section now yields the
  // frame to the dialogue.
  describe('action menu suppression during dialogue (T0-menu-collisions)', () => {
    function dialogueWorld() {
      const world = makeWorld();
      world.modules['dialogue-core'] = { activeDialogue: 'bram-talk' };
      (world as { eventLog: ResolvedEvent[] }).eventLog = [
        {
          id: 'e1', tick: 1, type: 'dialogue.node.entered',
          payload: { speaker: 'Bram', text: 'Well met.', choices: [{ id: 'c1', text: 'And you.', index: 0 }] },
        },
      ];
      return world;
    }

    it('an active dialogue frame carries NO base-action numbers — only the choice numbers', () => {
      const screen = renderFullScreen(dialogueWorld(), [], PLAIN);
      expect(screen).not.toContain('── Actions ');
      // The base menu's first entries for this world (pinned by the
      // renderActions tests) must not share the frame with the choices.
      expect(screen).not.toContain('Move to Back Alley');
      expect(screen).not.toContain('Look around');
      // The dialogue choice keeps its number — the only [1] on screen.
      expect(screen).toContain('[1] And you.');
      expect(screen.match(/\[1\]/g)).toHaveLength(1);
    });

    it('the menu returns once the dialogue is no longer active', () => {
      const world = dialogueWorld();
      world.modules['dialogue-core'] = { activeDialogue: null };
      const screen = renderFullScreen(world, [], PLAIN);
      expect(screen).toContain('── Actions ');
      expect(screen).toContain('Move to Back Alley');
    });

    it('explicit { actions: false } suppresses the menu on any frame (session-end screens)', () => {
      const world = makeWorld();
      const screen = renderFullScreen(world, [], { ...PLAIN, actions: false });
      // Scene, HUD, and closing rule survive; the menu does not.
      expect(screen).toContain('── Town Square ');
      expect(screen).toContain('── Status ');
      expect(screen).not.toContain('── Actions ');
      expect(screen).not.toMatch(/\[\s*\d+\]/);
      const lines = screen.split('\n');
      expect(lines[lines.length - 1]).toBe('─'.repeat(SCREEN_WIDTH));
    });

    // F-c7ac6a7c: the original trap (activeDialogue, no visible choices) is
    // the one case the CLI still falls through to parseActionSelection — so
    // the Actions section must actually be on screen, matching that comment.
    it('the original trap (activeDialogue, no visible choices) still shows the action menu', () => {
      const world = makeWorld();
      world.modules['dialogue-core'] = { activeDialogue: 'stuck-dialogue' };
      const screen = renderFullScreen(world, [], PLAIN);
      expect(screen).toContain('── Actions ');
      expect(screen).toContain('Look around');
      expect(visibleDialogueChoices(world)).toEqual([]);
    });
  });

  // F-c7ac6a7c: "choices on screen" is the same event-log payload
  // renderDialogue numbers from — CLI routing and the Actions-section
  // gate share this so they cannot drift.
  describe('visibleDialogueChoices (F-c7ac6a7c)', () => {
    it('is empty when dialogue is not active, even if a node.entered is in the log', () => {
      const world = makeWorld();
      world.modules['dialogue-core'] = { activeDialogue: null };
      (world as { eventLog: ResolvedEvent[] }).eventLog = [
        {
          id: 'e1', tick: 1, type: 'dialogue.node.entered',
          payload: { speaker: 'Bram', text: 'Well met.', choices: [{ id: 'c1', text: 'And you.', index: 0 }] },
        },
      ];
      expect(visibleDialogueChoices(world)).toEqual([]);
    });

    it('is empty during the original trap — activeDialogue but no node.entered', () => {
      const world = makeWorld();
      world.modules['dialogue-core'] = { activeDialogue: 'stuck-dialogue' };
      expect(visibleDialogueChoices(world)).toEqual([]);
    });

    it('returns the numbered choices renderDialogue would print', () => {
      const world = makeWorld();
      world.modules['dialogue-core'] = { activeDialogue: 'bram-talk' };
      const choices = [
        { id: 'c1', text: 'Hello.', index: 0 },
        { id: 'c2', text: 'Goodbye.', index: 1 },
      ];
      (world as { eventLog: ResolvedEvent[] }).eventLog = [
        {
          id: 'e1', tick: 1, type: 'dialogue.node.entered',
          payload: { speaker: 'Bram', text: 'Well?', choices },
        },
      ];
      expect(visibleDialogueChoices(world)).toEqual(choices);
    });
  });

  it('never emits double blank lines or two rules back to back', () => {
    const worlds = [makeWorld(), makeWorld()];
    // Second world: stress edge states — defeated enemy, statuses, events.
    worlds[1].entities['wolf'].resources.hp = 0;
    worlds[1].entities['hero'].statuses = [{ id: 's', statusId: 'burning', appliedAtTick: 0 }];
    (worlds[1] as { eventLog: ResolvedEvent[] }).eventLog = [
      { id: 'e1', tick: 1, type: 'combat.entity.defeated', payload: { entityName: 'Wolf' } },
    ];
    for (const world of worlds) {
      const screen = renderFullScreen(world, [], PLAIN);
      expect(screen).not.toContain('\n\n\n');
      const lines = screen.split('\n');
      for (let i = 1; i < lines.length; i++) {
        const both = lines[i - 1].startsWith('─') && lines[i].startsWith('─');
        expect(both).toBe(false);
      }
    }
  });

  it('composes the nowhere edge state cleanly', () => {
    const world = makeWorld();
    (world.locationId as string) = 'does-not-exist';
    const screen = renderFullScreen(world, [], PLAIN);
    expect(screen).toContain('── Scene ');
    expect(screen).toContain('You are nowhere.');
    // Look around stays reachable even from nowhere, and parse agrees.
    expect(screen).toContain('[1] Look around');
    expect(parseActionSelection('1', world)).toEqual({ verb: 'inspect' });
  });

  it('a zone name longer than the rule width is ellipsized to SCREEN_WIDTH (F-9916b83c)', () => {
    const world = makeWorld();
    world.zones['town-square'].name = 'The Extraordinarily Long-Named Grand Plaza of the Ancient Merchant Republic';
    const screen = stripAnsi(renderFullScreen(world, [], PLAIN));
    const zoneRule = screen.split('\n').find(l => l.startsWith('─') && l.includes('Grand Plaza'));
    expect(zoneRule).toBeDefined();
    expect(zoneRule).toHaveLength(SCREEN_WIDTH);
    expect(zoneRule).toContain('Grand Plaza');
    expect(zoneRule).toContain('…');
  });
});

// P8-PS-005: appended menu entries (the CLI's ability/journal/director layer)
// render INSIDE the frame — below the base list, above the screen-closing
// rule, one shared number width. The old embedder pattern printed them after
// renderFullScreen's return, so the closing rule bisected the menu on every
// frame and the columns misaligned at the seam ('[8] Look around' / '[ 9]').
describe('renderFullScreen — appended menu entries inside the frame (P8-PS-005)', () => {
  const EXTRAS = [
    { label: 'Rally the Crowd', group: 'ability' },
    { label: 'Journal — quests and undertakings', group: 'journal' },
    { label: "Director's Ledger — the strategic picture", group: 'director' },
  ] as const;

  it('extras render ABOVE the closing rule — the rule closes the whole menu', () => {
    const world = makeWorld();
    const screen = renderFullScreen(world, [], { ...PLAIN, extraActions: EXTRAS });
    const lines = screen.split('\n');
    expect(lines[lines.length - 1]).toBe('─'.repeat(SCREEN_WIDTH));
    // The LAST content line is the last extra — nothing renders below it but
    // the closing rule.
    expect(lines[lines.length - 2]).toContain("Director's Ledger");
    // And no rule line sits between the base list and the extras.
    const lookAround = lines.findIndex((l) => l.includes('Look around'));
    const rally = lines.findIndex((l) => l.includes('Rally the Crowd'));
    expect(lookAround).toBeGreaterThan(-1);
    expect(rally).toBeGreaterThan(lookAround);
    for (const between of lines.slice(lookAround + 1, rally)) {
      expect(between.startsWith('─')).toBe(false);
    }
  });

  it('base and extras share ONE number width — no seam misalignment', () => {
    const world = makeWorld();
    // makeWorld's base menu is 7 entries; +3 extras crosses into double
    // digits, exactly the misalignment case: base must pad to width 2 too.
    const base = buildActionList(world);
    expect(base.length + EXTRAS.length).toBeGreaterThanOrEqual(10);
    const screen = renderFullScreen(world, [], { ...PLAIN, extraActions: EXTRAS });
    expect(screen).toContain(`[ 1] Move to ${world.zones['back-alley'].name}`);
    expect(screen).toContain(`[ ${base.length}] Look around`);
    expect(screen).toContain(`[ ${base.length + 1}] Rally the Crowd`);
    expect(screen).toContain(`[${base.length + 3}] Director's Ledger`);
  });

  it('extras continue the base numbering exactly where parseExtraSelection expects', () => {
    const world = makeWorld();
    const base = buildActionList(world);
    const screen = renderFullScreen(world, [], { ...PLAIN, extraActions: EXTRAS });
    // Every number from 1..base+extras appears exactly once.
    const numbers = [...screen.matchAll(/\[\s*(\d+)\]/g)].map((m) => Number(m[1]));
    expect([...numbers].sort((a, b) => a - b)).toEqual(
      Array.from({ length: base.length + EXTRAS.length }, (_, i) => i + 1),
    );
  });

  it('group separation holds across the seam and between extras groups', () => {
    const world = makeWorld();
    const screen = renderFullScreen(world, [], { ...PLAIN, extraActions: EXTRAS });
    const lines = screen.split('\n');
    const lookAround = lines.findIndex((l) => l.includes('Look around'));
    const rally = lines.findIndex((l) => l.includes('Rally the Crowd'));
    const journal = lines.findIndex((l) => l.includes('Journal'));
    // One blank line between the base list's last group and the first extras
    // group, and between distinct extras groups — the base list's own rule.
    expect(lines[lookAround + 1]).toBe('');
    expect(rally).toBe(lookAround + 2);
    expect(lines[rally + 1]).toBe('');
    expect(journal).toBe(rally + 2);
  });

  it('no extras → byte-identical to the pre-option frame (default unchanged)', () => {
    const world = makeWorld();
    expect(renderFullScreen(world, [], { ...PLAIN, extraActions: [] })).toBe(
      renderFullScreen(world, [], PLAIN),
    );
  });

  it('extras are suppressed with the Actions section: dialogue frames and actions:false', () => {
    const world = makeWorld();
    world.modules['dialogue-core'] = { activeDialogue: 'bram-talk' };
    (world as { eventLog: ResolvedEvent[] }).eventLog = [
      {
        id: 'e1', tick: 1, type: 'dialogue.node.entered',
        payload: { speaker: 'Bram', text: 'Well met.', choices: [{ id: 'c1', text: 'And you.', index: 0 }] },
      },
    ];
    const dialogueScreen = renderFullScreen(world, [], { ...PLAIN, extraActions: EXTRAS });
    expect(dialogueScreen).not.toContain('Rally the Crowd');

    const endWorld = makeWorld();
    const endScreen = renderFullScreen(endWorld, [], { ...PLAIN, actions: false, extraActions: EXTRAS });
    expect(endScreen).not.toContain('Rally the Crowd');
    expect(endScreen).not.toContain('── Actions ');
  });
});

describe('Stage D — HUD vitals: HP bar and resource readout', () => {
  it('renders HP cur/max with a filled text bar when maxHp is known', () => {
    const world = makeWorld();
    world.entities['hero'].resources = { hp: 18, maxHp: 20, stamina: 10 };
    const text = renderScene(world, PLAIN);
    expect(text).toContain('HP 18/20 [#########-]');
  });

  it('renders a full bar at full HP and an empty bar at 0 HP', () => {
    expect(textBar(20, 20)).toBe('[##########]');
    expect(textBar(0, 20)).toBe('[----------]');
  });

  it('never shows an empty bar while alive, never a full bar while damaged', () => {
    expect(textBar(1, 100)).toBe('[#---------]'); // alive → at least one tick
    expect(textBar(19, 20)).toBe('[#########-]'); // damaged → never reads untouched
  });

  it('appends a plain-text (low) marker at or below 25% — the warning is words, not color', () => {
    const world = makeWorld();
    world.entities['hero'].resources = { hp: 5, maxHp: 20, stamina: 10 };
    expect(renderScene(world, PLAIN)).toContain('(low)');
    world.entities['hero'].resources = { hp: 6, maxHp: 20, stamina: 10 };
    expect(renderScene(world, PLAIN)).not.toContain('(low)');
  });

  it('shows a bare HP value and NO bar when the world does not track maxHp', () => {
    const world = makeWorld(); // hero: hp 20, stamina 10, no maxHp
    const text = renderScene(world, PLAIN);
    const hpLine = text.split('\n').find(l => l.startsWith('  HP '));
    expect(hpLine).toBe('  HP 20');
    expect(text).toContain('  Stamina 10');
  });

  it('lists every tracked resource, with cur/max when a max exists', () => {
    const world = makeWorld();
    world.entities['hero'].resources = { hp: 20, maxHp: 20, stamina: 8, maxStamina: 12, mana: 4 };
    const text = renderScene(world, PLAIN);
    expect(text).toContain('Stamina 8/12');
    expect(text).toContain('Mana 4');
    expect(text).not.toContain('MaxStamina'); // max* keys are denominators, not resources
  });

  it('falls back to stats.maxHp (legacy convention) for the bar denominator', () => {
    const world = makeWorld();
    world.entities['hero'].stats = { maxHp: 40 };
    world.entities['hero'].resources = { hp: 10, stamina: 10 };
    expect(renderScene(world, PLAIN)).toContain('HP 10/40');
  });
});

// F-dc8a82be / F-b30e754a: formatPartyStatusLine (modules' companion-core) was
// finished, tested, and exported, but nothing in terminal-ui read it — the
// Status HUD stayed silent about a party the player was traveling with. The
// CLI composes the line (buildPartyStatusLine, menu.ts) and passes it in as
// `opts.partyLine`; renderer.ts's job is just to render it when present.
describe('Stage D — party status line in the Status HUD (F-dc8a82be)', () => {
  it('renders the partyLine option inside the Status section, after Equipped, wrapped at 60 cols', () => {
    const world = makeWorld();
    const longLine = '  Party: Mira (fighter, HP 12/20, morale 70) | Doc (support, HP 8/8, morale 55) | Cohesion: 62';
    const text = renderScene(world, { ...PLAIN, partyLine: longLine });
    expect(text).toContain('Mira (fighter, HP 12/20, morale 70)');
    // Every physical line of the rendered scene stays within SCREEN_WIDTH,
    // including the wrapped party line — the same guarantee every other HUD
    // line already gets.
    for (const line of text.split('\n')) {
      expect(stripAnsi(line).length).toBeLessThanOrEqual(SCREEN_WIDTH);
    }
    // Placed after Equipped, inside Status (before the section's trailing
    // blank line that closes renderSceneInner's HUD block).
    const equippedIdx = text.split('\n').findIndex((l) => l.includes('  HP ')); // vitals line, sanity anchor
    expect(equippedIdx).toBeGreaterThanOrEqual(0);
  });

  it('partyLine omitted: byte-identical to today\'s output — no empty "Party:" label, no option threaded means no behavior change', () => {
    const world = makeWorld();
    expect(renderScene(world, PLAIN)).toBe(renderScene(world, { ...PLAIN, partyLine: undefined }));
    expect(renderScene(world, PLAIN)).not.toContain('Party:');
  });

  it('renderFullScreen forwards opts.partyLine through to the Status section', () => {
    const world = makeWorld();
    const screen = renderFullScreen(world, [], { ...PLAIN, partyLine: '  Party: Mira (fighter, HP 12/20, morale 70) | Cohesion: 62' });
    expect(screen).toContain('Party: Mira (fighter, HP 12/20, morale 70) | Cohesion: 62');
  });

  it('renderFullScreen with no partyLine is byte-identical to before this option existed', () => {
    const world = makeWorld();
    expect(renderFullScreen(world, [], PLAIN)).toBe(renderFullScreen(world, [], { ...PLAIN }));
  });
});

describe('Stage D — scene entity lines', () => {
  it('shows HP for enemies (with max when known) but not for NPCs', () => {
    const world = makeWorld();
    world.entities['wolf'].resources = { hp: 8, maxHp: 10 };
    const text = renderScene(world, PLAIN);
    expect(text).toContain('! Wolf · HP 8/10');
    const bramLine = text.split('\n').find(l => l.includes('Merchant Bram'));
    expect(bramLine).toBe('  ? Merchant Bram');
  });

  it('marks companions with a + icon and shows their HP', () => {
    const world = makeWorld();
    world.entities['mira'] = {
      id: 'mira', blueprintId: 'companion', type: 'npc', name: 'Mira',
      tags: ['npc', 'companion'], stats: {}, resources: { hp: 12, maxHp: 15 },
      statuses: [], zoneId: 'town-square',
    };
    const text = renderScene(world, PLAIN);
    expect(text).toContain('+ Mira · HP 12/15');
  });

  it('appends humanized statuses after the HP readout', () => {
    const world = makeWorld();
    world.entities['wolf'].statuses = [
      { id: 's1', statusId: 'combat:off_balance', appliedAtTick: 0 },
      { id: 's2', statusId: 'burning', appliedAtTick: 0 },
    ];
    const text = renderScene(world, PLAIN);
    expect(text).toContain('! Wolf · HP 8 · Off Balance, Burning');
  });

  it('renders a defeated entity as a single quiet line', () => {
    const world = makeWorld();
    world.entities['wolf'].resources.hp = 0;
    const text = renderScene(world, PLAIN);
    expect(text).toContain('! Wolf · defeated');
    expect(text).not.toContain('Wolf · HP');
  });
});

describe('Stage D — action menu grouping, alignment, and parse sync', () => {
  it('separates travel / interact / items / system groups with blank lines', () => {
    const world = makeWorld();
    const text = renderActions(world, PLAIN);
    expect(text).toContain('Move to Back Alley\n\n  [2] Speak to Merchant Bram');
    expect(text).toContain('Use Healing Draught\n\n  [7] Look around');
  });

  it('right-aligns numbers when the menu reaches double digits', () => {
    const world = makeWorld();
    // Widen the menu past 9 entries with extra exits.
    for (let i = 0; i < 6; i++) {
      const id = `road-${i}`;
      world.zones[id] = { id, roomId: 'test', name: `Road ${i}`, tags: [], neighbors: [] };
      world.zones['town-square'].neighbors.push(id);
    }
    const text = renderActions(world, PLAIN);
    expect(text).toContain('[ 1] Move to Back Alley');
    expect(text).toContain('[10]');
    // Single-digit menus stay unpadded.
    expect(renderActions(makeWorld(), PLAIN)).toContain('[1] Move to Back Alley');
  });

  it('parseActionSelection agrees with buildActionList for EVERY index — display and input cannot drift', () => {
    const world = makeWorld();
    world.entities['wolf'].statuses = [{ id: 's', statusId: 'burning', appliedAtTick: 0 }];
    const list = buildActionList(world);
    expect(list.length).toBeGreaterThanOrEqual(7);
    list.forEach((opt, i) => {
      const parsed = parseActionSelection(String(i + 1), world);
      expect(parsed).not.toBeNull();
      expect(parsed!.verb).toBe(opt.verb);
      expect(parsed!.targetIds).toEqual(opt.targetIds);
      expect(parsed!.toolId).toEqual(opt.toolId);
    });
    expect(parseActionSelection(String(list.length + 1), world)).toBeNull();
  });

  it('renders exactly one numbered line per action option', () => {
    const world = makeWorld();
    const list = buildActionList(world);
    const numbered = renderActions(world, PLAIN)
      .split('\n')
      .filter(l => /^ {2}\[\s*\d+\]/.test(l));
    expect(numbered).toHaveLength(list.length);
  });
});

describe('Stage D — color layer detection (NO_COLOR / TTY contract)', () => {
  it('NO_COLOR wins over everything, including FORCE_COLOR and a live TTY', () => {
    expect(detectColorEnabled({ NO_COLOR: '1', FORCE_COLOR: '1' }, { isTTY: true })).toBe(false);
  });

  it('an empty NO_COLOR is ignored per the no-color.org spec', () => {
    expect(detectColorEnabled({ NO_COLOR: '' }, { isTTY: true })).toBe(true);
  });

  it('FORCE_COLOR enables color even when piped; FORCE_COLOR=0 does not force', () => {
    expect(detectColorEnabled({ FORCE_COLOR: '1' }, { isTTY: false })).toBe(true);
    expect(detectColorEnabled({ FORCE_COLOR: '0' }, { isTTY: false })).toBe(false);
  });

  it('disables color for dumb terminals, piped output, and missing streams', () => {
    expect(detectColorEnabled({ TERM: 'dumb' }, { isTTY: true })).toBe(false);
    expect(detectColorEnabled({}, { isTTY: false })).toBe(false);
    expect(detectColorEnabled({}, undefined)).toBe(false);
    expect(detectColorEnabled({}, { isTTY: true })).toBe(true);
  });

  it('does not short-circuit TTY/TERM detection when VITEST is set in env (F-b17f8e6d)', () => {
    expect(detectColorEnabled({ VITEST: 'true' }, { isTTY: true })).toBe(true);
    expect(detectColorEnabled({ VITEST: 'true', TERM: 'dumb' }, { isTTY: true })).toBe(false);
    expect(detectColorEnabled({ VITEST: 'true' }, { isTTY: false })).toBe(false);
  });

  it('a disabled palette is pure identity; an enabled one wraps and empty strings pass through', () => {
    const off = makePalette(false);
    expect(off.red('x')).toBe('x');
    expect(off.bold('x')).toBe('x');
    const on = makePalette(true);
    expect(on.red('x')).toBe('\u001b[31mx\u001b[39m');
    expect(on.bold('x')).toBe('\u001b[1mx\u001b[22m');
    expect(on.red('')).toBe('');
    expect(stripAnsi(on.dim(on.cyan('hi')))).toBe('hi');
  });
});

describe('Stage D — colored output degrades to byte-identical plain text', () => {
  /** A world exercising every visual path at once. */
  function richWorld() {
    const world = makeWorld();
    world.entities['hero'].resources = { hp: 4, maxHp: 20, stamina: 3, maxStamina: 10 };
    world.entities['hero'].statuses = [{ id: 's1', statusId: 'burning', appliedAtTick: 0 }];
    world.entities['wolf'].resources = { hp: 8, maxHp: 10 };
    world.entities['wolf'].statuses = [{ id: 's2', statusId: 'combat:off_balance', appliedAtTick: 0 }];
    world.entities['mira'] = {
      id: 'mira', blueprintId: 'companion', type: 'npc', name: 'Mira',
      tags: ['companion'], stats: {}, resources: { hp: 0 }, statuses: [], zoneId: 'town-square',
    };
    (world as { eventLog: ResolvedEvent[] }).eventLog = [
      { id: 'e1', tick: 1, type: 'combat.damage.applied', payload: { damage: 3, currentHp: 5 } },
      { id: 'e2', tick: 1, type: 'status.periodic.heal', payload: { statusId: 'regenerating', amount: 2, actual: 2, resource: 'hp' } },
      { id: 'e3', tick: 1, type: 'combat.entity.defeated', payload: { entityName: 'Bandit' } },
      { id: 'e4', tick: 1, type: 'action.rejected', payload: { reason: 'not enough stamina' } },
      { id: 'e5', tick: 1, type: 'combat.contact.miss', payload: {} },
    ];
    return world;
  }

  it('stripAnsi(colored screen) === plain screen, byte for byte', () => {
    const colored = renderFullScreen(richWorld(), [], COLORED);
    const plain = renderFullScreen(richWorld(), [], PLAIN);
    expect(colored).toContain('\u001b[');
    expect(stripAnsi(colored)).toBe(plain);
  });

  it('rule lines stay exactly SCREEN_WIDTH visible characters in color mode', () => {
    const colored = renderFullScreen(richWorld(), [], COLORED);
    for (const line of ruleLines(stripAnsi(colored))) {
      expect(line).toHaveLength(SCREEN_WIDTH);
    }
  });

  it('the plain path emits zero escape codes from every render function', () => {
    const world = richWorld();
    world.modules['dialogue-core'] = { activeDialogue: 'talk' };
    (world as { eventLog: ResolvedEvent[] }).eventLog.push({
      id: 'e6', tick: 1, type: 'dialogue.node.entered',
      payload: { speaker: 'Bram', text: 'Hm.', choices: [{ id: 'c', text: 'Yes.', index: 0 }] },
    });
    const outputs = [
      renderScene(world, PLAIN),
      renderEventLog(world.eventLog, 8, PLAIN),
      renderActions(world, PLAIN),
      renderDialogue(world, PLAIN) ?? '',
      renderFullScreen(world, [], PLAIN),
    ];
    for (const out of outputs) {
      expect(out).not.toContain('\u001b');
    }
  });

  it('classifies event lines semantically: damage red, heal green, rejection yellow, defeat bold, miss dim', () => {
    const log = richWorld().eventLog;
    const colored = renderEventLog(log, 8, COLORED);
    const lineFor = (needle: string) =>
      colored.split('\n').find(l => stripAnsi(l).includes(needle)) ?? '';
    expect(lineFor('damage dealt')).toContain('\u001b[31m');
    expect(lineFor('Regenerating')).toContain('\u001b[32m');
    expect(lineFor("can't do that")).toContain('\u001b[33m');
    expect(lineFor('defeated!')).toContain('\u001b[1m');
    expect(lineFor('Miss.')).toContain('\u001b[2m');
  });

  it('event text is identical with and without color — color is never the message', () => {
    const log = richWorld().eventLog;
    expect(stripAnsi(renderEventLog(log, 8, COLORED))).toBe(renderEventLog(log, 8, PLAIN));
  });

  it('renders plain by default under the test runner (auto-detection path)', () => {
    // vitest sets env.VITEST and pipes worker stdout; both independently
    // disable auto-color, keeping every assertion in this file deterministic.
    const screen = renderFullScreen(richWorld(), []);
    expect(screen).not.toContain('\u001b');
  });
});

describe('wrapToWidth / clipToWidth / frameRule (F-9916b83c, F-fe70f1bf)', () => {
  it('clipToWidth ellipsizes at the budget and never exceeds it', () => {
    expect(clipToWidth('Town Square', 56)).toBe('Town Square');
    expect(clipToWidth('x'.repeat(80), 10)).toHaveLength(10);
    expect(clipToWidth('x'.repeat(80), 10).endsWith('…')).toBe(true);
  });

  it('wrapToWidth continues at the 2-space indent instead of the terminal edge', () => {
    const long = '  ' + 'word '.repeat(20).trim();
    const lines = wrapToWidth(long, SCREEN_WIDTH);
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) {
      expect(line.length).toBeLessThanOrEqual(SCREEN_WIDTH);
    }
    expect(lines[1].startsWith('  ')).toBe(true);
  });

  it('frameRule is exactly SCREEN_WIDTH of the play-screen rule character', () => {
    expect(frameRule()).toBe('─'.repeat(SCREEN_WIDTH));
    expect(frameRule()).toHaveLength(SCREEN_WIDTH);
  });
});

describe('ASCII glyph layer (F-99681db1)', () => {
  let prevAscii: string | undefined;
  let prevTerm: string | undefined;

  beforeEach(() => {
    prevAscii = process.env.ASCII_ONLY;
    prevTerm = process.env.TERM;
  });

  afterEach(() => {
    if (prevAscii === undefined) delete process.env.ASCII_ONLY;
    else process.env.ASCII_ONLY = prevAscii;
    if (prevTerm === undefined) delete process.env.TERM;
    else process.env.TERM = prevTerm;
  });

  it('detectAsciiOnly: ASCII_ONLY=1 and TERM=dumb; NO_COLOR does not flip glyphs; VITEST does not mask TERM=dumb (F-b17f8e6d)', () => {
    expect(detectAsciiOnly({ ASCII_ONLY: '1' })).toBe(true);
    expect(detectAsciiOnly({ ASCII_ONLY: '0' })).toBe(false);
    expect(detectAsciiOnly({ TERM: 'dumb' })).toBe(true);
    expect(detectAsciiOnly({ NO_COLOR: '1' })).toBe(false);
    expect(detectAsciiOnly({ VITEST: 'true', TERM: 'dumb' })).toBe(true);
    expect(detectAsciiOnly({ VITEST: 'true', ASCII_ONLY: '1' })).toBe(true);
  });

  it('ASCII_ONLY=1: stripAnsi(renderFullScreen) has no codepoint > 127, hyphen rule is SCREEN_WIDTH', () => {
    process.env.ASCII_ONLY = '1';
    delete process.env.TERM;
    expect(frameRule()).toBe('-'.repeat(SCREEN_WIDTH));
    expect(frameRule()).toHaveLength(SCREEN_WIDTH);
    const world = makeWorld();
    world.entities['wolf'].statuses = [{ id: 's', statusId: 'off-balance', appliedAtTick: 0 }];
    (world as { eventLog: ResolvedEvent[] }).eventLog = [
      { id: 'e1', tick: 1, type: 'world.entity.inspected', payload: { name: 'Wolf', resources: { hp: 0 } } },
      { id: 'e2', tick: 1, type: 'resource.changed', payload: { resource: 'hp', previous: 8, current: 5 } },
    ];
    const text = stripAnsi(renderFullScreen(world, [], { color: false, ascii: true }));
    for (const ch of text) {
      expect(ch.codePointAt(0)!).toBeLessThanOrEqual(127);
    }
    const rules = text.split('\n').filter((l) => /^-+$/.test(l));
    expect(rules.length).toBeGreaterThan(0);
    expect(rules[0]).toHaveLength(SCREEN_WIDTH);
  });

  it('default glyphs stay unicode; ASCII_ONLY swaps ticks and the rule char', () => {
    delete process.env.ASCII_ONLY;
    expect(glyphsFor({ ascii: false })).toEqual(UNICODE_GLYPHS);
    expect(glyphsFor({ ascii: true }).rule).toBe(ASCII_GLYPHS.rule);
    expect(glyphsFor({ ascii: true }).ellipsis).toBe('...');
    expect(clipToWidth('x'.repeat(80), 10, { ascii: true })).toBe('xxxxxxx...');
    expect(clipToWidth('x'.repeat(80), 10, { ascii: true })).toHaveLength(10);
  });
});

describe('HUD vitals wrap to SCREEN_WIDTH (F-1d24d0ce)', () => {
  it('hp+stamina+mana+xp+level+(low) never exceeds 60 visible columns or splits the bar', () => {
    const world = makeWorld();
    world.entities['hero'].resources = {
      hp: 5, maxHp: 20, stamina: 8, maxStamina: 12, mana: 4, xp: 0, level: 1,
    };
    const text = stripAnsi(renderScene(world, PLAIN));
    const lines = text.split('\n');
    const statusAt = lines.findIndex(l => l.startsWith('── Status'));
    expect(statusAt).toBeGreaterThan(-1);
    let end = lines.length;
    for (let i = statusAt + 1; i < lines.length; i++) {
      if (lines[i].startsWith('─')) { end = i; break; }
    }
    const hud = lines.slice(statusAt + 1, end).filter(l => l.length > 0);
    for (const line of hud) {
      expect(line.length).toBeLessThanOrEqual(SCREEN_WIDTH);
      if (line.includes('[')) expect(line).toContain(']');
    }
    expect(hud[0]).toMatch(/HP 5\/20 \[[#\-]+\] \(low\)/);
    expect(hud.some(l => l.includes('Stamina 8/12'))).toBe(true);
    expect(hud.some(l => l.includes('Mana 4'))).toBe(true);
    expect(hud.some(l => l.includes('Xp 0'))).toBe(true);
    expect(hud.some(l => l.includes('Level 1'))).toBe(true);
  });

  it('wraps a long Items line instead of overflowing the frame', () => {
    const world = makeWorld();
    world.entities['hero'].inventory = [
      'ancient-bronze-ceremonial-warhammer',
      'bloodstained-heirloom-family-locket',
      'weathered-travelers-field-journal',
    ];
    const text = stripAnsi(renderScene(world, PLAIN));
    const itemLines = text.split('\n').filter(l =>
      l.includes('Items:') || l.includes('Warhammer') || l.includes('Locket') || l.includes('Journal'),
    );
    expect(itemLines.length).toBeGreaterThan(0);
    for (const line of itemLines) {
      if (line.startsWith('──')) continue;
      expect(line.length).toBeLessThanOrEqual(SCREEN_WIDTH);
    }
  });
});

describe('Status HUD identity/stats (F-16a9449d)', () => {
  it("a hero with might:4 shows 'Might 4'; empty custom does not grow an Identity label", () => {
    const world = makeWorld();
    world.entities['hero'].stats = { might: 4, instinct: 2 };
    world.entities['hero'].custom = { archetypeId: 'grave-walker', title: 'Ash Knight' };
    const text = stripAnsi(renderScene(world, PLAIN));
    expect(text).toContain('Might 4');
    expect(text).toContain('Identity: Ash Knight · Grave Walker');
    const hud = text.split('\n').filter((l) => !l.startsWith('──'));
    for (const line of hud) {
      expect(line.length).toBeLessThanOrEqual(SCREEN_WIDTH);
    }

    const bare = makeWorld();
    bare.entities['hero'].stats = {};
    delete bare.entities['hero'].custom;
    const bareText = stripAnsi(renderScene(bare, PLAIN));
    expect(bareText).not.toMatch(/Identity/);
    expect(bareText).not.toContain('Might');
  });
});

describe('humanize ungrown item ids (F-bfd20ef8)', () => {
  it("a fresh hero carrying rusted-mace shows 'Rusted Mace' on HUD and Use, not the kebab id", () => {
    const world = makeWorld();
    world.entities['hero'].inventory = ['rusted-mace'];
    const scene = renderScene(world, PLAIN);
    expect(scene).toContain('Items: Rusted Mace');
    expect(scene).not.toContain('rusted-mace');
    const actions = renderActions(world, PLAIN);
    expect(actions).toContain('Use Rusted Mace');
    expect(actions).not.toContain('Use rusted-mace');
    expect(humanizeStateId('rusted-mace')).toBe('Rusted Mace');
  });
});

describe('dialogue choice padStart (F-da435841)', () => {
  it('a 10-choice dialogue node matches the action-menu tens width', () => {
    const world = makeWorld();
    world.modules['dialogue-core'] = { activeDialogue: 'bram-talk' };
    const choices = Array.from({ length: 10 }, (_, i) => ({
      id: `c${i}`, text: `Choice ${i + 1}`, index: i,
    }));
    (world as { eventLog: ResolvedEvent[] }).eventLog = [
      {
        id: 'e1', tick: 1, type: 'dialogue.node.entered',
        payload: { speaker: 'Bram', text: 'Pick.', choices },
      },
    ];
    const dialogue = renderDialogue(world, PLAIN)!;
    expect(dialogue).toContain('[ 1] Choice 1');
    expect(dialogue).toContain('[10] Choice 10');
    expect(paddedMenuIndex(0, 10)).toBe('[ 1]');
    expect(paddedMenuIndex(9, 10)).toBe('[10]');

    for (let i = 0; i < 6; i++) {
      const id = `road-${i}`;
      world.zones[id] = { id, roomId: 'test', name: `Road ${i}`, tags: [], neighbors: [] };
      world.zones['town-square'].neighbors.push(id);
    }
    const actions = renderActions(world, PLAIN);
    expect(actions).toContain('[ 1] Move to Back Alley');
    expect(actions).toContain('[10]');
  });
});

describe('Wave 2 hardening regressions (F-1fb2ff49, F-5a5bf5f9, F-a1ae86a9, F-a8272e28, F-d9b7579e, F-db8f1527)', () => {
  it('F-1fb2ff49: textBar, HUD vitals/stats, and world.entity.inspected guard non-finite numbers', () => {
    expect(textBar(NaN, 10, 10)).toBe('');
    expect(textBar(Infinity, 10, 10)).toBe('');
    expect(textBar(5, NaN, 10)).toBe('');
    expect(textBar(5, Infinity, 10)).toBe('');

    const world = makeWorld();
    world.entities['hero'].resources = { hp: NaN, maxHp: 20, stamina: NaN };
    world.entities['hero'].stats = { might: NaN, instinct: 4 };
    const scene = renderScene(world, PLAIN);
    expect(scene).not.toContain('NaN');
    expect(scene).toContain('HP 0/20');
    expect(scene).toContain('Instinct 4');
    expect(scene).not.toContain('Might');

    const inspected = formatEventLine({
      id: 'e1',
      tick: 1,
      type: 'world.entity.inspected',
      payload: { name: 'Wolf', resources: { hp: NaN, maxHp: NaN } },
    });
    expect(inspected).toBe('> Wolf');
    expect(inspected).not.toContain('NaN');
  });

  it('F-5a5bf5f9: speaker names containing $ replacement tokens render literally in dialogue', () => {
    const world = makeWorld();
    world.modules['dialogue-core'] = { activeDialogue: 'dollar-talk' };
    (world as { eventLog: ResolvedEvent[] }).eventLog = [
      {
        id: 'e1',
        tick: 1,
        type: 'dialogue.node.entered',
        payload: { speaker: 'Boss $& $$ $1', text: 'Pay up.', choices: [] },
      },
    ];
    const colored = renderDialogue(world, COLORED)!;
    expect(stripAnsi(colored)).toContain('Boss $& $$ $1: "Pay up."');
  });

  it('F-d9b7579e: sparse/empty event and dialogue payloads never emit "undefined" or NaN menu widths', () => {
    const emptyEvents: ResolvedEvent[] = [
      { id: 'e1', tick: 1, type: 'world.zone.entered', payload: {} },
      { id: 'e2', tick: 1, type: 'world.zone.gate.refused', payload: {} },
      { id: 'e3', tick: 1, type: 'world.zone.gate.warned', payload: {} },
      { id: 'e4', tick: 1, type: 'combat.damage.applied', payload: {} },
      { id: 'e5', tick: 1, type: 'combat.entity.defeated', payload: {} },
      { id: 'e6', tick: 1, type: 'combat.guard.start', payload: {} },
      { id: 'e7', tick: 1, type: 'combat.guard.absorbed', payload: {} },
      { id: 'e8', tick: 1, type: 'combat.guard.broken', payload: {} },
      { id: 'e9', tick: 1, type: 'combat.counter.off_balance', payload: {} },
      { id: 'e10', tick: 1, type: 'combat.companion.intercepted', payload: {} },
      { id: 'e11', tick: 1, type: 'combat.disengage.success', payload: {} },
      { id: 'e12', tick: 1, type: 'combat.disengage.fail', payload: {} },
      { id: 'e13', tick: 1, type: 'status.periodic.damage', payload: {} },
      { id: 'e14', tick: 1, type: 'status.periodic.heal', payload: {} },
      { id: 'e15', tick: 1, type: 'item.used', payload: {} },
      { id: 'e16', tick: 1, type: 'item.acquired', payload: {} },
      { id: 'e17', tick: 1, type: 'resource.changed', payload: {} },
      { id: 'e18', tick: 1, type: 'dialogue.started', payload: {} },
      { id: 'e19', tick: 1, type: 'dialogue.choice.selected', payload: {} },
    ];
    for (const ev of emptyEvents) {
      const line = formatEventLine(ev);
      expect(line).not.toBeNull();
      expect(line).not.toContain('undefined');
      expect(line).not.toContain('NaN');
    }

    const world = makeWorld();
    world.modules['dialogue-core'] = { activeDialogue: 'sparse' };
    (world as { eventLog: ResolvedEvent[] }).eventLog = [
      {
        id: 'd1',
        tick: 1,
        type: 'dialogue.node.entered',
        payload: { choices: [{ id: 'c1', text: 'Continue' }] },
      },
    ];
    const rendered = renderDialogue(world, PLAIN)!;
    expect(rendered).not.toContain('undefined');
    expect(rendered).not.toContain('NaN');
    expect(rendered).toContain('[1] Continue');
  });

  it('F-db8f1527 & F-a8272e28: formatEventLine honors ascii:true and Identity separator uses glyphsFor().midDot', () => {
    const line = formatEventLine(
      { id: 'e1', tick: 1, type: 'resource.changed', payload: { resource: 'hp', previous: 10, current: 7 } },
      { ascii: true },
    );
    expect(line).toBe('> hp: 10 -> 7');

    const world = makeWorld();
    world.entities['hero'].custom = { title: 'Ash Knight', archetypeId: 'grave-walker' };
    const asciiScene = renderScene(world, { color: false, ascii: true });
    expect(asciiScene).toContain('Identity: Ash Knight - Grave Walker');
    for (const ch of asciiScene) {
      expect(ch.codePointAt(0)!).toBeLessThanOrEqual(127);
    }
  });

  it('F-a1ae86a9: every ENGINE_EVENT_TYPES entry either renders a player line or is pinned in SILENT_EVENT_TYPES', () => {
    const uncategorized: string[] = [];
    for (const type of ENGINE_EVENT_TYPES) {
      const payload = type === 'combat.encounter.cleared' ? { outcome: 'retreat' } : {};
      const rendered = formatEventLine({ id: 'e1', tick: 1, type, payload });
      const silent = SILENT_EVENT_TYPES.has(type);
      if (rendered === null && !silent) uncategorized.push(type);
      if (rendered !== null && silent) {
        throw new Error(`Event "${type}" both renders ("${rendered}") and is listed in SILENT_EVENT_TYPES`);
      }
      if (rendered !== null) {
        expect(rendered).not.toContain('undefined');
        expect(rendered).not.toContain('NaN');
      }
    }
    expect(uncategorized).toEqual([]);

    expect(
      formatEventLine({
        id: 'h1',
        tick: 1,
        type: 'hazard.damage.applied',
        payload: { hazardName: 'Poison Mist', amount: 3, currentHp: 7 },
      }),
    ).toBe('> Poison Mist deals 3 damage (HP: 7)');
    expect(
      formatEventLine({
        id: 'm1',
        tick: 1,
        type: 'module.round.failed',
        payload: { moduleId: 'ai', reason: 'boom' },
      }),
    ).toBe('> Module error (ai): boom');
    expect(
      formatEventLine({
        id: 'z1',
        tick: 1,
        type: 'world.zone.state.changed',
        payload: { zoneName: 'Dockward', from: 'calm', to: 'locked_down' },
      }),
    ).toBe('> Dockward shifts from Calm to Locked Down.');
  });
});

describe('F-03fb5549: RenderOptions.width and narrow-TTY width clamping', () => {
  it('defaults to deterministic SCREEN_WIDTH (60) in non-TTY contexts', () => {
    const origIsTTY = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
    const origColumns = Object.getOwnPropertyDescriptor(process.stdout, 'columns');
    try {
      Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true });
      Object.defineProperty(process.stdout, 'columns', { value: 40, configurable: true });
      expect(resolveRenderWidth()).toBe(SCREEN_WIDTH);
      expect(frameRule().length).toBe(SCREEN_WIDTH);
    } finally {
      if (origIsTTY) Object.defineProperty(process.stdout, 'isTTY', origIsTTY);
      else delete (process.stdout as { isTTY?: unknown }).isTTY;
      if (origColumns) Object.defineProperty(process.stdout, 'columns', origColumns);
      else delete (process.stdout as { columns?: unknown }).columns;
    }
  });

  it('clamps to [MIN_RENDER_WIDTH, SCREEN_WIDTH] when stdout is a narrow or wide TTY', () => {
    const origIsTTY = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
    const origColumns = Object.getOwnPropertyDescriptor(process.stdout, 'columns');
    try {
      Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
      Object.defineProperty(process.stdout, 'columns', { value: 44, configurable: true });
      expect(resolveRenderWidth()).toBe(44);
      expect(frameRule().length).toBe(44);

      Object.defineProperty(process.stdout, 'columns', { value: 20, configurable: true });
      expect(resolveRenderWidth()).toBe(MIN_RENDER_WIDTH);

      Object.defineProperty(process.stdout, 'columns', { value: 120, configurable: true });
      expect(resolveRenderWidth()).toBe(SCREEN_WIDTH);
    } finally {
      if (origIsTTY) Object.defineProperty(process.stdout, 'isTTY', origIsTTY);
      else delete (process.stdout as { isTTY?: unknown }).isTTY;
      if (origColumns) Object.defineProperty(process.stdout, 'columns', origColumns);
      else delete (process.stdout as { columns?: unknown }).columns;
    }
  });

  it('honors explicit RenderOptions.width across renderScene, renderEventLog, renderDialogue, and renderFullScreen', () => {
    const world = makeWorld();
    world.zones['town-square'].name = 'The Grand Market Square of the Outer Harbor';
    world.zones['town-square'].tags = ['safe', 'crowded', 'lantern-lit', 'cobblestone'];
    const player = world.entities['hero'];
    player.resources.hp = 5;
    player.resources.maxHp = 20;
    const events: ResolvedEvent[] = [
      {
        id: 'e1',
        tick: 1,
        type: 'world.zone.entered',
        actorId: 'hero',
        payload: { zoneName: 'The Grand Market Square of the Outer Harbor' },
      },
    ];
    world.eventLog.push(...events);
    const width = 40;
    const screen = renderFullScreen(world, events, { color: false, ascii: true, width });
    const lines = screen.split('\n');
    // Closing rule and labeled section headers obey the requested width.
    expect(lines[lines.length - 1]).toBe('-'.repeat(width));
    expect(lines[0].length).toBe(width);
    // Every scene/status/log/rule line respects the narrow width (no hard-wrap overflow).
    for (const line of lines) {
      expect(stripAnsi(line).length).toBeLessThanOrEqual(width);
    }
  });

  it('F-3f4adee2: wraps renderActions and ended-dialogue echo to narrow RenderOptions.width', () => {
    const world = makeWorld();
    world.zones['back-alley'].name = 'The Narrow Cobblestone Smugglers Alleyway Behind the Old Wharf';
    world.meta.tick = 5;
    world.modules['dialogue-core'] = { activeDialogue: null };
    (world as { eventLog: ResolvedEvent[] }).eventLog = [
      {
        id: 'd-node',
        tick: 4,
        type: 'dialogue.node.entered',
        payload: {
          speaker: 'Quartermaster Veren',
          text: 'Keep your lantern hooded past the cistern, or the watch will take your papers and your boots.',
        },
      },
      {
        id: 'd-end',
        tick: 4,
        type: 'dialogue.ended',
        payload: {},
      },
    ];
    const width = 36;

    const actions = renderActions(world, {
      color: false,
      ascii: true,
      width,
      extras: [{ label: "Director's Ledger - inspect every faction, district, and active pressure", group: 'director' }],
    });
    expect(actions).toContain('Smugglers');
    for (const line of actions.split('\n')) {
      expect(stripAnsi(line).length).toBeLessThanOrEqual(width);
    }

    const endedDialogue = renderDialogue(world, { color: false, ascii: true, width });
    expect(endedDialogue).not.toBeNull();
    expect(endedDialogue!).toContain('Quartermaster Veren:');
    for (const line of endedDialogue!.split('\n')) {
      expect(stripAnsi(line).length).toBeLessThanOrEqual(width);
    }

    // Color mode preserves bold speaker prefix on line 0 while still wrapping.
    const endedDialogueColored = renderDialogue(world, { color: true, ascii: true, width });
    expect(endedDialogueColored).not.toBeNull();
    expect(endedDialogueColored!).toContain('\x1b[1m');
    for (const line of endedDialogueColored!.split('\n')) {
      expect(stripAnsi(line).length).toBeLessThanOrEqual(width);
    }

    const full = renderFullScreen(world, [], { color: false, ascii: true, width });
    for (const line of full.split('\n')) {
      expect(stripAnsi(line).length).toBeLessThanOrEqual(width);
    }
  });
});

describe('F-a9a497b3: progression.effect.unknown renders as a yellow REJECT_EVENTS warning', () => {
  it('styles progression.effect.unknown with ANSI yellow when color is enabled', () => {
    const events: ResolvedEvent[] = [
      {
        id: 'p1',
        tick: 1,
        type: 'progression.effect.unknown',
        payload: { treeId: 'combat', nodeId: 'n1', effectType: 'mystery-effect' },
      },
    ];
    const colored = renderEventLog(events, 8, { color: true, ascii: true });
    const plain = renderEventLog(events, 8, { color: false, ascii: true });
    expect(colored).toContain('\x1b[33m');
    expect(stripAnsi(colored)).toBe(plain);
  });
});

describe('F-be9fa7e5: hpVitalsLine never slices through ANSI SGR escapes on ultra-narrow widths', () => {
  it('clips plain text without emitting raw or unclosed ESC sequences at width 14 and width 10', () => {
    const world = makeWorld();
    world.entities['hero'].resources = { hp: 1, maxHp: 20 };

    const cases: Array<{ width: number; expected: string }> = [
      { width: 14, expected: '  HP 1/20 (...' },
      { width: 10, expected: '  HP 1/...' },
    ];

    for (const { width, expected } of cases) {
      const colored = renderScene(world, { color: true, ascii: true, width });
      const plain = renderScene(world, { color: false, ascii: true, width });

      const coloredLines = colored.split('\n');
      const plainLines = plain.split('\n');
      const statusIdx = plainLines.findIndex((l) => l.includes('Status'));
      expect(statusIdx).toBeGreaterThanOrEqual(0);
      const coloredHpLine = coloredLines[statusIdx + 1];
      const plainHpLine = plainLines[statusIdx + 1];

      expect(coloredHpLine).toBe(expected);
      expect(coloredHpLine).toBe(plainHpLine);
      expect(coloredHpLine).not.toContain('\x1b');
      expect(coloredHpLine.length).toBeLessThanOrEqual(width);
      expect(stripAnsi(colored)).toBe(plain);
    }
  });
});

describe('Wave 17 visual polish (F-b0106395, F-a1ed99c5)', () => {
  it('F-b0106395: wrapToWidth preserves ANSI SGR across wrapped lines and closes each line cleanly', () => {
    const pal = makePalette(true);
    const tagged = `  ${pal.dim('[safe, crowded, lantern-lit, cobblestone, ancient-stone]')}`;
    const wrapped = wrapToWidth(tagged, 36);
    const plain = wrapToWidth(stripAnsi(tagged), 36);

    expect(wrapped.length).toBeGreaterThan(1);
    expect(wrapped.map(stripAnsi)).toEqual(plain);
    for (const line of wrapped) {
      expect(line).toContain('\u001b[2m');
      expect(stripAnsi(line).length).toBeLessThanOrEqual(36);
    }
    expect(wrapped[0].endsWith('\u001b[0m')).toBe(true);
    expect(wrapped[wrapped.length - 1].endsWith('\u001b[22m')).toBe(true);
  });

  it('F-b0106395: renderScene preserves dim on wrapped tags and color on wrapped entities while stripAnsi matches plain', () => {
    const world = makeWorld();
    world.zones['town-square'].tags = ['safe', 'crowded', 'lantern-lit', 'cobblestone', 'ancient'];
    world.entities['wolf'].name = 'Venerable Crypt Warden of the Sunken Catacombs';
    world.entities['wolf'].resources = { hp: 40, maxHp: 40 };

    const colored = renderScene(world, { color: true, ascii: false, width: 36 });
    const plain = renderScene(world, { color: false, ascii: false, width: 36 });

    expect(stripAnsi(colored)).toBe(plain);

    const coloredLines = colored.split('\n');
    const tagLines = coloredLines.filter((l) => stripAnsi(l).includes('safe,') || stripAnsi(l).includes('ancient]'));
    expect(tagLines.length).toBeGreaterThanOrEqual(2);
    for (const line of tagLines) {
      expect(line).toContain('\u001b[2m');
    }

    const wardenLines = coloredLines.filter(
      (l) => stripAnsi(l).includes('Venerable') || stripAnsi(l).includes('Catacombs'),
    );
    expect(wardenLines.length).toBeGreaterThanOrEqual(2);
    for (const line of wardenLines) {
      expect(line).toContain('\u001b[31m');
    }
  });

  it('F-b0106395 & F-a1ed99c5: renderActions and renderDialogue preserve cyan [N] and hanging-indent wrapped continuations', () => {
    const world = makeWorld();
    world.zones['back-alley'].name = 'Perform a very long tactical maneuver across the shadowed nave';
    const width = 36;

    const actionsColored = renderActions(world, { color: true, ascii: true, width });
    const actionsPlain = renderActions(world, { color: false, ascii: true, width });
    expect(stripAnsi(actionsColored)).toBe(actionsPlain);

    const actionLines = actionsColored.split('\n');
    const firstIdx = actionLines.findIndex((l) => stripAnsi(l).includes('[1] Move to'));
    expect(firstIdx).toBeGreaterThanOrEqual(0);
    expect(actionLines[firstIdx]).toContain('\u001b[36m[1]\u001b[39m');
    // Continuation aligns under "Move" (col 6: "  [1] ")
    expect(stripAnsi(actionLines[firstIdx + 1])).toMatch(/^ {6}\S/);
    for (const line of actionLines) {
      expect(stripAnsi(line).length).toBeLessThanOrEqual(width);
    }

    // Double-digit menu: "[ 1] " -> 7-space hanging indent
    const tenChoiceWorld = makeWorld();
    tenChoiceWorld.modules['dialogue-core'] = { activeDialogue: 'long-talk' };
    const choices = Array.from({ length: 10 }, (_, i) => ({
      id: `c${i}`,
      text: i === 0
        ? 'Ask the archivist about every forgotten ledger in the drowned cellar'
        : `Short choice ${i + 1}`,
      index: i,
    }));
    (tenChoiceWorld as { eventLog: ResolvedEvent[] }).eventLog = [
      {
        id: 'd1',
        tick: 1,
        type: 'dialogue.node.entered',
        payload: { speaker: 'Archivist', text: 'Choose.', choices },
      },
    ];

    const dlgColored = renderDialogue(tenChoiceWorld, { color: true, ascii: true, width })!;
    const dlgPlain = renderDialogue(tenChoiceWorld, { color: false, ascii: true, width })!;
    expect(stripAnsi(dlgColored)).toBe(dlgPlain);

    const dlgLines = dlgColored.split('\n');
    const c1Idx = dlgLines.findIndex((l) => stripAnsi(l).includes('[ 1] Ask'));
    expect(c1Idx).toBeGreaterThanOrEqual(0);
    expect(dlgLines[c1Idx]).toContain('\u001b[36m[ 1]\u001b[39m');
    // Continuation aligns under "Ask" (col 7: "  [ 1] ")
    expect(stripAnsi(dlgLines[c1Idx + 1])).toMatch(/^ {7}\S/);
    // Short unwrapped choice stays byte-identical
    expect(stripAnsi(dlgLines.find((l) => stripAnsi(l).includes('Short choice 2'))!)).toBe('  [ 2] Short choice 2');
    for (const line of dlgLines) {
      expect(stripAnsi(line).length).toBeLessThanOrEqual(width);
    }
  });
});

describe('v4.2.0 C2 tactical combat & conditional spawn rendering (F-9b28a455, F-e946f2b7)', () => {
  const V420_EVENTS: Array<{ type: string; payload: Record<string, unknown>; expectedSubstr: string }> = [
    {
      type: 'world.entity.spawned',
      payload: { entityId: 'ambusher_1', entityName: 'Dockside Raider', zoneId: 'back-alley', spawnId: 'sp-1' },
      expectedSubstr: 'Dockside Raider appears in Back Alley.',
    },
    {
      type: 'world.item.revealed',
      payload: { itemId: 'brass-key', itemName: 'Brass Key', zoneId: 'town-square', quantity: 2, spawnId: 'sp-2' },
      expectedSubstr: 'Revealed Brass Key x2 in Town Square.',
    },
    {
      type: 'combat.intent.telegraphed',
      payload: {
        actorId: 'wolf',
        actorName: 'Wolf',
        intentId: 'feral-lunge',
        label: 'Feral Lunge',
        targetIds: ['hero'],
        countdown: 2,
        interruptTags: ['stagger', 'shield-bash'],
      },
      expectedSubstr: 'Wolf telegraphs Feral Lunge (2 turns)',
    },
    {
      type: 'combat.intent.interrupted',
      payload: {
        targetId: 'wolf',
        targetName: 'Wolf',
        byActorId: 'hero',
        byActorName: 'Hero',
        intentId: 'feral-lunge',
        label: 'Feral Lunge',
        matchedTag: 'stagger',
      },
      expectedSubstr: "Hero interrupts Wolf's Feral Lunge (Stagger)!",
    },
    {
      type: 'combat.shield.damaged',
      payload: {
        targetId: 'wolf',
        targetName: 'Wolf',
        attackerId: 'hero',
        damageType: 'pierce',
        shieldBefore: 3,
        shieldAfter: 1,
        maxShield: 3,
      },
      expectedSubstr: "Wolf's shield takes damage (Pierce): 3",
    },
    {
      type: 'combat.entity.broken',
      payload: {
        targetId: 'wolf',
        targetName: 'Wolf',
        attackerId: 'hero',
        damageType: 'pierce',
        stunTurns: 2,
      },
      expectedSubstr: "Wolf's guard is broken",
    },
    {
      type: 'combat.entity.break_recovered',
      payload: {
        entityId: 'wolf',
        entityName: 'Wolf',
        restoredShield: 3,
      },
      expectedSubstr: 'Wolf recovers from break (shield 3).',
    },
  ];

  it('formats all 7 v4.2.0 events cleanly for full and sparse {} payloads without undefined or NaN', () => {
    for (const { type, payload, expectedSubstr } of V420_EVENTS) {
      const full = formatEventLine({ id: `full-${type}`, tick: 1, type, payload });
      expect(full).not.toBeNull();
      expect(full!).toContain(expectedSubstr);
      expect(full!).not.toContain('undefined');
      expect(full!).not.toContain('NaN');

      const sparse = formatEventLine({ id: `sparse-${type}`, tick: 1, type, payload: {} });
      expect(sparse).not.toBeNull();
      expect(sparse!).not.toContain('undefined');
      expect(sparse!).not.toContain('NaN');
      expect(SILENT_EVENT_TYPES.has(type)).toBe(false);
    }
  });

  it('classifies C2 and spawn events semantically with ANSI color and preserves stripAnsi(colored) === plain', () => {
    const events: ResolvedEvent[] = V420_EVENTS.map((e, i) => ({
      id: `v420-${i}`,
      tick: 1,
      type: e.type,
      payload: e.payload,
    }));

    const colored = renderEventLog(events, 20, { color: true, ascii: false, width: 60 });
    const plain = renderEventLog(events, 20, { color: false, ascii: false, width: 60 });
    expect(stripAnsi(colored)).toBe(plain);

    const lineFor = (needle: string) =>
      colored.split('\n').find((l) => stripAnsi(l).includes(needle)) ?? '';
    expect(lineFor('Dockside Raider appears')).toContain('\u001b[1m');
    expect(lineFor('telegraphs Feral Lunge')).toContain('\u001b[1m');
    expect(lineFor("Hero interrupts Wolf's Feral Lunge")).toContain('\u001b[33m');
    expect(lineFor("Wolf's shield takes damage")).toContain('\u001b[31m');
    expect(lineFor("Wolf's guard is broken")).toContain('\u001b[1m');
    expect(lineFor('Wolf recovers from break')).toContain('\u001b[2m');
  });

  it('renders pure 7-bit ASCII under { ascii: true } and wraps to <= 36 visible columns at width 36', () => {
    const events: ResolvedEvent[] = V420_EVENTS.map((e, i) => ({
      id: `v420-ascii-${i}`,
      tick: 1,
      type: e.type,
      payload: e.payload,
    }));

    const asciiPlain = renderEventLog(events, 30, { color: false, ascii: true, width: 36 });
    const asciiColored = renderEventLog(events, 30, { color: true, ascii: true, width: 36 });
    expect(stripAnsi(asciiColored)).toBe(asciiPlain);

    for (const ch of asciiPlain) {
      expect(ch.codePointAt(0)!).toBeLessThanOrEqual(127);
    }
    expect(asciiPlain).toContain('3 -> 1/3');
    for (const line of asciiColored.split('\n')) {
      expect(stripAnsi(line).length).toBeLessThanOrEqual(36);
    }
  });

  it('surfaces compact C2 telegraph/shield/break HUD chips in renderScene only when combat-c2 state is active', () => {
    const baselineWorld = makeWorld();
    const baselineScene = renderScene(baselineWorld, { color: false, ascii: false, width: 60 });

    // Empty combat-c2 slice stays byte-identical to absent slice.
    const emptyC2World = makeWorld();
    emptyC2World.modules['combat-c2'] = {
      activeTelegraphs: {},
      interruptedTelegraphs: [],
      shieldStates: {},
      brokenEntities: {},
    };
    expect(renderScene(emptyC2World, { color: false, ascii: false, width: 60 })).toBe(baselineScene);

    // Populated combat-c2 slice renders shield, broken, and telegraph chips on enemy + player.
    const activeWorld = makeWorld();
    activeWorld.entities['wolf'].resources = { hp: 8, maxHp: 10 };
    activeWorld.modules['combat-c2'] = {
      activeTelegraphs: {
        'intent-1': {
          intentId: 'intent-1',
          actorId: 'wolf',
          label: 'Crushing Bite',
          targetIds: ['hero'],
          countdown: 1,
          interruptTags: ['stagger'],
        },
      },
      interruptedTelegraphs: [],
      shieldStates: {
        wolf: { current: 2, max: 3, weaknesses: ['pierce'] },
        hero: { current: 1, max: 2, weaknesses: ['shock'] },
      },
      brokenEntities: {
        hero: { stunTurnsRemaining: 1, brokenAtTick: 1, restoreShieldTo: 2 },
      },
    };

    const colored = renderScene(activeWorld, { color: true, ascii: false, width: 36 });
    const plain = renderScene(activeWorld, { color: false, ascii: false, width: 36 });
    expect(stripAnsi(colored)).toBe(plain);
    expect(plain).toContain('Shield 2/3');
    expect(plain).toContain('Telegraph: Crushing Bite (1)');
    expect(plain).toContain('Shield 1/2');
    expect(plain).toContain('Broken (1)');
    for (const line of colored.split('\n')) {
      expect(stripAnsi(line).length).toBeLessThanOrEqual(36);
    }

    const ascii = renderScene(activeWorld, { color: false, ascii: true, width: 36 });
    for (const ch of ascii) {
      expect(ch.codePointAt(0)!).toBeLessThanOrEqual(127);
    }
    for (const line of ascii.split('\n')) {
      expect(line.length).toBeLessThanOrEqual(36);
    }
  });
});
