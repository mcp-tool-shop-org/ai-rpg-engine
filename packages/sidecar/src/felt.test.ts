import { describe, it, expect } from 'vitest';
import { createTestEngine, type ResolvedEvent } from '@ai-rpg-engine/core';
import { FeltPresenter } from './felt.js';

function bearing(partial: Partial<ResolvedEvent> & Pick<ResolvedEvent, 'type'>): ResolvedEvent {
  return {
    id: partial.id ?? `evt-${partial.type}`,
    tick: partial.tick ?? 1,
    type: partial.type,
    ...(partial.actorId !== undefined ? { actorId: partial.actorId } : {}),
    payload: partial.payload ?? {},
    presentation: partial.presentation ?? { channels: ['objective'] },
  };
}

function worldOf() {
  return createTestEngine({
    modules: [],
    playerId: 'hero',
    startZone: 'room',
    entities: [
      {
        id: 'hero',
        blueprintId: 'hero',
        type: 'player',
        name: 'Hero',
        tags: ['player'],
        stats: {},
        resources: { hp: 10 },
        statuses: [],
        zoneId: 'room',
      },
    ],
    zones: [{ id: 'room', roomId: 'room', name: 'Room', tags: [], neighbors: [] }],
  }).world;
}

describe('FeltPresenter', () => {
  it('a zone-entry turn schedules a music stem and an ambient bed, not a sting', () => {
    const felt = new FeltPresenter();
    const payload = felt.present(worldOf(), [
      bearing({
        type: 'world.zone.entered',
        actorId: 'hero',
        payload: { zoneId: 'crypt', tone: 'dread' },
      }),
    ]);
    const music = payload.audio.filter((c) => c.domain === 'music');
    const ambient = payload.audio.filter((c) => c.domain === 'ambient');
    expect(music.length).toBeGreaterThan(0);
    expect(music.every((c) => c.action !== 'sting')).toBe(true);
    expect(ambient.length).toBeGreaterThan(0);
    expect(payload.speaker).toBeUndefined();
  });

  it('a victory-cleared turn overlays a sting without replacing the stem action', () => {
    const felt = new FeltPresenter();
    const payload = felt.present(worldOf(), [
      bearing({
        type: 'world.zone.entered',
        actorId: 'hero',
        payload: { zoneId: 'crypt', tone: 'dread' },
      }),
      bearing({
        type: 'combat.encounter.cleared',
        payload: { outcome: 'victory' },
      }),
    ]);
    const stings = payload.audio.filter((c) => c.action === 'sting');
    const stemPlays = payload.audio.filter((c) => c.domain === 'music' && c.action === 'play');
    expect(stings.length).toBe(1);
    expect(stings[0]?.resourceId).toMatch(/sting/);
    expect(stemPlays.length).toBeGreaterThan(0);
    expect(stemPlays.some((c) => c.resourceId === stings[0]?.resourceId)).toBe(false);
  });

  it('a non-player world.zone.entered schedules no zone-entry music or ambient commands', () => {
    const felt = new FeltPresenter();
    const payload = felt.present(worldOf(), [
      bearing({
        type: 'world.zone.entered',
        actorId: 'aldric',
        payload: { zoneId: 'crypt', tone: 'dread' },
      }),
    ]);
    expect(payload.audio.filter((c) => c.domain === 'music')).toEqual([]);
    expect(payload.audio.filter((c) => c.domain === 'ambient')).toEqual([]);
  });

  it('dialogue puts the spoken line on speaker and never on the felt payload as asides', () => {
    const felt = new FeltPresenter();
    const payload = felt.present(worldOf(), [
      bearing({
        type: 'dialogue.node.entered',
        payload: {
          text: 'The quay is closed.',
          textureHint: 'Halle does not look up.',
          dialogueHint: 'cold',
        },
      }),
    ]);
    expect(payload.speaker?.text).toBe('The quay is closed.');
    expect(JSON.stringify(payload)).not.toMatch(/Halle does not look up/);
    expect((payload as { asides?: unknown }).asides).toBeUndefined();
  });

  it('guards non-finite world.meta.tick and scales after-text timing to real narration/speaker text (F-bfbb1f6a)', () => {
    const felt = new FeltPresenter();
    const w = worldOf();
    // Play a combat hit at tick=0, then present again with NaN tick — cooldown must NOT be bypassed
    const hitEvt = bearing({
      type: 'combat.damage.applied',
      presentation: { channels: ['objective'], soundCues: ['combat.hit'] },
    });
    w.meta.tick = 0;
    const first = felt.present(w, [hitEvt]);
    expect(first.audio.filter((c) => c.domain === 'sfx')).toHaveLength(1);

    w.meta.tick = Number.NaN;
    const second = felt.present(w, [hitEvt]);
    expect(second.audio.filter((c) => c.domain === 'sfx')).toHaveLength(0);

    // Real text length (10 words -> 4000ms + 100ms = 4100ms) instead of hardcoded 500ms
    w.meta.tick = 10;
    const victoryPayload = felt.present(w, [
      bearing({
        type: 'combat.encounter.cleared',
        payload: {
          text: 'The final guardian collapses into ash across the broken flagstones.',
        },
        presentation: { channels: ['objective'], soundCues: ['combat.victory'] },
      }),
    ]);
    const victorySfx = victoryPayload.audio.find((c) => c.domain === 'sfx');
    expect(victorySfx).toBeDefined();
    expect(victorySfx!.timing).toBeGreaterThan(1000);
  });

  it('reset() clears active music and cooldowns so post-LOAD zone entry emits no stale crossfade stop (F-da18a721)', () => {
    const felt = new FeltPresenter();
    const w = worldOf();
    w.meta.tick = 1;
    const enterCrypt = bearing({
      type: 'world.zone.entered',
      actorId: 'hero',
      payload: { zoneId: 'crypt', tone: 'dread' },
    });
    const first = felt.present(w, [enterCrypt]);
    const firstTrack = first.audio.find((c) => c.domain === 'music' && c.action === 'play')?.resourceId;
    expect(firstTrack).toBeTruthy();

    felt.reset();

    const enterSanctuary = bearing({
      type: 'world.zone.entered',
      actorId: 'hero',
      payload: { zoneId: 'sanctuary', tone: 'wonder' },
    });
    const afterReset = felt.present(w, [enterSanctuary]);
    expect(afterReset.audio.filter((c) => c.domain === 'music' && c.action === 'stop')).toHaveLength(0);
  });

  it('surfaces additive tone, urgency, and interruptibility on FeltPayload for telegraph and Break beats (F-4d0126ff)', () => {
    const felt = new FeltPresenter();
    const w = worldOf();
    w.meta.tick = 1;

    const telegraphPayload = felt.present(w, [
      bearing({
        type: 'combat.intent.telegraphed',
        payload: { actorId: 'ogre', intentId: 'int-1', label: 'Smash', targetIds: ['hero'], countdown: 1, interruptTags: ['stun'] },
        presentation: { channels: ['objective'], priority: 'high', soundCues: ['combat.intent.telegraphed'] },
      }),
    ]);
    expect(telegraphPayload.tone).toBe('tense');
    expect(telegraphPayload.urgency).toBe('elevated');
    expect(telegraphPayload.interruptibility).toBe('free');
    expect(telegraphPayload.uiEffects).toEqual([{ type: 'border-pulse', durationMs: 400 }]);
    expect(telegraphPayload.audio.some((c) => c.domain === 'sfx' && c.resourceId === 'combat_telegraph')).toBe(true);

    w.meta.tick = 2;
    const breakPayload = felt.present(w, [
      bearing({
        type: 'combat.entity.broken',
        payload: { targetId: 'ogre', attackerId: 'hero', stunTurns: 2 },
        presentation: { channels: ['objective'], priority: 'high', soundCues: ['combat.entity.broken'] },
      }),
    ]);
    expect(breakPayload.tone).toBe('combat');
    expect(breakPayload.urgency).toBe('critical');
    expect(breakPayload.interruptibility).toBe('soft-lock');
    expect(breakPayload.uiEffects).toEqual([{ type: 'shake', durationMs: 350 }]);
    expect(breakPayload.audio.some((c) => c.action === 'sting' && c.resourceId === 'music_break_sting')).toBe(true);
    expect(breakPayload.audio.some((c) => c.action === 'duck' && c.domain === 'music')).toBe(true);
  });

  it('accepts optional soundPack, resolveSoundCue, and resolveMusicSting overrides via FeltPresenterOptions (F-ada7105a)', () => {
    const customPack = {
      name: 'c2-custom',
      version: '1.0.0',
      description: 'Custom C2 combat soundpack',
      author: 'test',
      entries: [
        {
          id: 'custom_break_sfx',
          tags: ['combat', 'break'],
          domain: 'sfx' as const,
          intensity: 'high' as const,
          mood: ['dread'],
          durationClass: 'oneshot' as const,
          cooldownMs: 250,
          variants: [],
          source: 'procedural' as const,
        },
        {
          id: 'custom_break_sting',
          tags: ['sting', 'break'],
          domain: 'music' as const,
          intensity: 'high' as const,
          mood: ['dread'],
          durationClass: 'oneshot' as const,
          cooldownMs: 250,
          variants: [],
          source: 'procedural' as const,
        },
      ],
    };

    const felt = new FeltPresenter({
      soundPack: customPack,
      resolveSoundCue: (cue) =>
        cue === 'combat.entity.broken'
          ? { effectId: 'custom_break_sfx', timing: 'immediate', intensity: 1.0 }
          : { effectId: cue, timing: 'with-text', intensity: 0.5 },
      resolveMusicSting: (cue) =>
        cue === 'combat.entity.broken' ? { trackId: 'custom_break_sting' } : undefined,
    });

    const w = worldOf();
    w.meta.tick = 1;
    const payload = felt.present(w, [
      bearing({
        type: 'combat.entity.broken',
        payload: { targetId: 'ogre', attackerId: 'hero', stunTurns: 2 },
        presentation: { channels: ['objective'], soundCues: ['combat.entity.broken'] },
      }),
    ]);

    expect(payload.audio.some((c) => c.domain === 'sfx' && c.resourceId === 'custom_break_sfx')).toBe(true);
    expect(payload.audio.some((c) => c.action === 'sting' && c.resourceId === 'custom_break_sting')).toBe(true);
  });
});
