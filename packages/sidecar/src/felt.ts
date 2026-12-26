// felt.ts — compose one turn of AudioCommand[] + SpeakerCue for a GUI client.
//
// The terminal already does this in TurnPresenter and then stays silent (no
// backend). The sidecar is the first host that can hand the same commands to a
// renderer that owns speakers. Composition is duplicated here rather than
// importing terminal-ui: sidecar must not depend on a terminal renderer.
//
// The payload is PRESENTATION. It never writes WorldState and is omitted from
// the state hash (GGPO: audio/video are non-state).

import type { ResolvedEvent, WorldState } from '@ai-rpg-engine/core';
import {
  buildNarrationPlan,
  deriveStingCue,
  type Interruptibility,
  type NarrationTone,
  type SoundCueResolver,
  type Urgency,
} from '@ai-rpg-engine/presentation';
import { AudioDirector, type AudioCommand } from '@ai-rpg-engine/audio-director';
import {
  CORE_SOUND_PACK,
  SoundRegistry,
  districtToneToSoundMood,
  hashRoll,
  resolveMusicSting,
  resolveSoundCue,
  type SoundPackManifest,
} from '@ai-rpg-engine/soundpack-core';
import type { FeltPayload, FeltSpeaker, FeltUiEffect } from './protocol.js';

/** Same clock the terminal presenter uses so cooldowns agree across hosts. */
export const FELT_TICK_MS = 1000;

/** Custom gameplay-cue -> music-sting resolver signature for {@link FeltPresenterOptions}. */
export type FeltMusicStingResolver = (cue: string) => { trackId: string } | undefined;

/**
 * Optional configuration for {@link FeltPresenter} (F-ada7105a).
 * Omitting every field keeps zero-config behavior identical to CORE_SOUND_PACK
 * + built-in `resolveSoundCue` / `resolveMusicSting`.
 */
export type FeltPresenterOptions = {
  soundPack?: SoundPackManifest;
  resolveSoundCue?: SoundCueResolver;
  resolveMusicSting?: FeltMusicStingResolver;
};

function packCooldowns(pack: SoundPackManifest): Record<string, number> {
  const out: Record<string, number> = {};
  for (const entry of pack.entries) {
    if (typeof entry.cooldownMs === 'number') out[entry.id] = entry.cooldownMs;
  }
  return out;
}

function deriveSceneText(events: readonly ResolvedEvent[]): string {
  const parts: string[] = [];
  for (const event of events) {
    if (event.presentation === undefined) continue;
    const payload = event.payload;
    if (!payload || typeof payload !== 'object') continue;
    for (const key of ['text', 'message', 'description'] as const) {
      const value = payload[key];
      if (typeof value === 'string' && value.trim().length > 0) {
        parts.push(value.trim());
        break;
      }
    }
  }
  return parts.length > 0 ? parts.join(' ') : '…';
}

/**
 * One composer per sidecar session so SFX cooldowns and ambient tracking
 * survive across turns the way TurnPresenter does for the CLI.
 */
export class FeltPresenter {
  private readonly director: AudioDirector;
  private readonly zoneRegistry = new SoundRegistry();
  private readonly cueResolver: SoundCueResolver;
  private readonly stingResolver: FeltMusicStingResolver;

  constructor(options?: FeltPresenterOptions) {
    const pack = options?.soundPack ?? CORE_SOUND_PACK;
    this.zoneRegistry.load(pack);
    this.director = new AudioDirector({
      cooldownMs: packCooldowns(pack),
      soundRegistry: this.zoneRegistry,
    });
    this.cueResolver = options?.resolveSoundCue ?? resolveSoundCue;
    this.stingResolver = options?.resolveMusicSting ?? resolveMusicSting;
  }

  /** Clear accumulated audio state (cooldowns, active layers, active music) on LOAD / timeline rebase. */
  reset(): void {
    this.director.reset();
  }

  present(world: WorldState, events: readonly ResolvedEvent[]): FeltPayload {
    const playerId = world.playerId;
    const plan = buildNarrationPlan({
      sceneText: deriveSceneText(events),
      events: [...events],
      resolveSoundCue: this.cueResolver,
      ...(typeof playerId === 'string' ? { playerId } : {}),
      resolveZoneMood: this.resolveZoneMood,
    });

    const rawTick = world.meta?.tick;
    const tick = typeof rawTick === 'number' && Number.isFinite(rawTick) ? rawTick : 0;
    const now = tick * FELT_TICK_MS;
    const audioCommands = this.director.schedule(plan, now);

    const stingCue = deriveStingCue(events, playerId);
    const sting = stingCue ? this.stingResolver(stingCue) : undefined;
    if (sting) {
      const isC2Sting =
        stingCue === 'combat.entity.broken' || stingCue === 'combat.intent.interrupted';
      this.director.scheduleStingInto(
        audioCommands,
        sting.trackId,
        isC2Sting
          ? { now, duck: { target: 'music', duckLevel: 0.35, fadeMs: 120 } }
          : { now },
      );
    }

    return toFeltPayload(
      audioCommands,
      plan.speaker,
      plan.uiEffects,
      plan.tone,
      plan.urgency,
      plan.interruptibility,
    );
  }

  private resolveZoneMood = (
    tone: string,
    zoneId?: string,
  ): { trackId?: string; layerId?: string } | undefined => {
    const moods = districtToneToSoundMood(tone);
    if (!moods) return undefined;
    const roll = zoneId ? hashRoll(zoneId) : 0;
    const stem = this.zoneRegistry.pickMusicStem({ mood: [...moods] }, roll);
    const bed = this.zoneRegistry.pickAmbientBed({ mood: [...moods] }, roll);
    if (!stem && !bed) return undefined;
    return {
      ...(stem ? { trackId: stem.id } : {}),
      ...(bed ? { layerId: bed.id } : {}),
    };
  };
}

function toFeltPayload(
  audio: AudioCommand[],
  speaker: FeltSpeaker | undefined,
  uiEffects: FeltUiEffect[] | undefined,
  tone: NarrationTone,
  urgency: Urgency,
  interruptibility: Interruptibility,
): FeltPayload {
  const payload: FeltPayload = {
    audio,
    tone,
    urgency,
    interruptibility,
  };
  if (speaker && typeof speaker.text === 'string' && speaker.text.length > 0) {
    payload.speaker = {
      entityId: speaker.entityId,
      voiceId: speaker.voiceId,
      emotion: speaker.emotion,
      speed: speaker.speed,
      text: speaker.text,
    };
  }
  if (uiEffects && uiEffects.length > 0) payload.uiEffects = uiEffects;
  return payload;
}
