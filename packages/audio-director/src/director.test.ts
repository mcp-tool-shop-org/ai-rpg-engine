import { describe, it, expect } from 'vitest';
import { AudioDirector } from './director.js';
import { compareAudioCommands } from './scheduler.js';
import type { SoundLookup, AudioCommand } from './types.js';
import { DEFAULT_DOMAIN_PRIORITIES } from './types.js';
import type { NarrationPlan } from '@ai-rpg-engine/presentation';

const makePlan = (overrides: Partial<NarrationPlan> = {}): NarrationPlan => ({
  sceneText: 'You step into darkness.',
  tone: 'dread',
  urgency: 'normal',
  sfx: [],
  ambientLayers: [],
  uiEffects: [],
  interruptibility: 'free',
  ...overrides,
});

describe('AudioDirector', () => {
  it('should schedule voice commands from plan with speaker', () => {
    const director = new AudioDirector();
    const plan = makePlan({
      speaker: {
        entityId: 'pilgrim',
        voiceId: 'am_adam',
        emotion: 'fearful',
        speed: 0.9,
        text: 'Turn back!',
      },
    });

    const commands = director.schedule(plan, 0);
    const voiceCmd = commands.find((c) => c.domain === 'voice');
    expect(voiceCmd).toBeDefined();
    expect(voiceCmd!.params.text).toBe('Turn back!');
  });

  it('should schedule SFX commands', () => {
    const director = new AudioDirector();
    const plan = makePlan({
      sfx: [{ effectId: 'alert_warning', timing: 'immediate', intensity: 0.8 }],
    });

    const commands = director.schedule(plan, 0);
    const sfxCmd = commands.find((c) => c.domain === 'sfx');
    expect(sfxCmd).toBeDefined();
    expect(sfxCmd!.resourceId).toBe('alert_warning');
  });

  it('resolves file-source effectIds to ingested hashes via soundRegistry (F-2f138ec3)', () => {
    const hash = 'a'.repeat(64);
    const director = new AudioDirector({
      variantRoll: 0,
      soundRegistry: {
        get(id) {
          if (id !== 'tavern_chatter') return undefined;
          return {
            source: 'file',
            variants: ['tavern_chatter_01.wav'],
            hashes: { 'tavern_chatter_01.wav': hash },
          };
        },
        pickVariant(id, _roll) {
          return id === 'tavern_chatter' ? 'tavern_chatter_01.wav' : undefined;
        },
      },
    });
    const plan = makePlan({
      sfx: [{ effectId: 'tavern_chatter', timing: 'immediate', intensity: 0.5 }],
    });
    const commands = director.schedule(plan, 0);
    const sfxCmd = commands.find((c) => c.domain === 'sfx' && c.action === 'play');
    expect(sfxCmd!.resourceId).toBe(hash);
    expect(sfxCmd!.params.effectId).toBe('tavern_chatter');
    expect(sfxCmd!.params.variant).toBe('tavern_chatter_01.wav');
  });

  it('should schedule ambient commands', () => {
    const director = new AudioDirector();
    const plan = makePlan({
      ambientLayers: [{ layerId: 'ambient_drone', action: 'start', volume: 0.3, fadeMs: 1000 }],
    });

    const commands = director.schedule(plan, 0);
    const ambientCmd = commands.find((c) => c.domain === 'ambient');
    expect(ambientCmd).toBeDefined();
    expect(ambientCmd!.resourceId).toBe('ambient_drone');
  });

  it('should add ducking commands when voice is playing', () => {
    const director = new AudioDirector();
    const plan = makePlan({
      speaker: {
        entityId: 'npc',
        voiceId: 'af_bella',
        emotion: 'calm',
        speed: 1.0,
        text: 'Hello.',
      },
    });

    const commands = director.schedule(plan, 0);
    const duckCmd = commands.find((c) => c.action === 'duck');
    expect(duckCmd).toBeDefined();
  });

  it('should apply SFX cooldown', () => {
    const director = new AudioDirector();
    const plan = makePlan({
      sfx: [{ effectId: 'alert_warning', timing: 'immediate', intensity: 0.8 }],
    });

    director.schedule(plan, 0);
    expect(director.isOnCooldown('alert_warning', 0)).toBe(true);

    // Second schedule at the same instant should filter out the cooled-down SFX
    const commands2 = director.schedule(plan, 0);
    const sfxCmds = commands2.filter((c) => c.domain === 'sfx' && c.action === 'play');
    expect(sfxCmds).toHaveLength(0);
  });

  it('should track active ambient layers', () => {
    const director = new AudioDirector();
    const plan = makePlan({
      ambientLayers: [{ layerId: 'ambient_rain', action: 'start', volume: 0.4, fadeMs: 1000 }],
    });

    director.schedule(plan, 0);
    expect(director.getActiveLayers().has('ambient_rain')).toBe(true);
  });

  it('should clear cooldowns', () => {
    const director = new AudioDirector();
    const plan = makePlan({
      sfx: [{ effectId: 'ui_click', timing: 'immediate', intensity: 0.5 }],
    });

    director.schedule(plan, 0);
    expect(director.isOnCooldown('ui_click', 0)).toBe(true);
    director.clearCooldowns();
    expect(director.isOnCooldown('ui_click', 0)).toBe(false);
  });

  it('should schedule music commands', () => {
    const director = new AudioDirector();
    director.schedule(makePlan({
      musicCue: { action: 'play', trackId: 'theme_main', fadeMs: 300 },
    }), 0);
    const plan = makePlan({
      musicCue: { action: 'intensify', fadeMs: 500 },
    });

    const commands = director.schedule(plan, 1000);
    const musicCmd = commands.find((c) => c.domain === 'music');
    expect(musicCmd).toBeDefined();
    expect(musicCmd!.action).toBe('intensify');
    expect(musicCmd!.resourceId).toBe('theme_main');
  });

  // PM-01: schedule/isOnCooldown must be deterministic — time is an explicit input.
  describe('deterministic clock (PM-01)', () => {
    it('schedule accepts an explicit clock and uses it for cooldown bookkeeping', () => {
      const director = new AudioDirector({ defaultCooldownMs: 1000 });
      const plan = makePlan({
        sfx: [{ effectId: 'alert_warning', timing: 'immediate', intensity: 0.8 }],
      });

      // Play at t=0.
      director.schedule(plan, 0);
      // Still on cooldown at t=999 (relative to the explicit clock, not wall time).
      expect(director.isOnCooldown('alert_warning', 999)).toBe(true);
      // Cooldown elapsed at t=1000.
      expect(director.isOnCooldown('alert_warning', 1000)).toBe(false);
    });

    it('second schedule at a later explicit time re-plays once cooldown elapsed', () => {
      const director = new AudioDirector({ defaultCooldownMs: 1000 });
      const plan = makePlan({
        sfx: [{ effectId: 'alert_warning', timing: 'immediate', intensity: 0.8 }],
      });

      director.schedule(plan, 0);
      // Re-schedule before cooldown elapses → SFX filtered out.
      const blocked = director.schedule(plan, 500);
      expect(blocked.filter((c) => c.domain === 'sfx' && c.action === 'play')).toHaveLength(0);

      // Re-schedule after cooldown elapses → SFX plays again.
      const allowed = director.schedule(plan, 2000);
      expect(allowed.filter((c) => c.domain === 'sfx' && c.action === 'play')).toHaveLength(1);
    });

    it('emits stop of the previous music stem then play of the new one (F-c53caff0)', () => {
      const director = new AudioDirector();
      director.schedule(makePlan({
        musicCue: { action: 'play', trackId: 'theme_a', fadeMs: 800 },
      }), 0);
      expect(director.getActiveMusic()).toBe('theme_a');

      const next = director.schedule(makePlan({
        musicCue: { action: 'play', trackId: 'theme_b', fadeMs: 400 },
      }), 1000);
      const music = next.filter((c) => c.domain === 'music');
      const stop = music.find((c) => c.action === 'stop');
      const play = music.find((c) => c.action === 'play');
      expect(stop?.resourceId).toBe('theme_a');
      expect(stop?.params.fadeMs).toBe(400);
      expect(play?.resourceId).toBe('theme_b');
      expect(music.indexOf(stop!)).toBeLessThan(music.indexOf(play!));
      expect(director.getActiveMusic()).toBe('theme_b');
      expect(director.getActiveLayers().get('theme_b')?.domain).toBe('music');
    });

    it('resolves music and voice file-source hashes (F-c53caff0)', () => {
      const musicHash = 'b'.repeat(64);
      const voiceHash = 'c'.repeat(64);
      const director = new AudioDirector({
        variantRoll: 0,
        soundRegistry: {
          get(id: string): ReturnType<SoundLookup['get']> {
            if (id === 'theme_file') {
              return { source: 'file', variants: ['theme.ogg'], hashes: { 'theme.ogg': musicHash } };
            }
            if (id === 'npc_voice') {
              return { source: 'file', variants: ['npc.wav'], hashes: { 'npc.wav': voiceHash } };
            }
            return undefined;
          },
          pickVariant(id) {
            if (id === 'theme_file') return 'theme.ogg';
            if (id === 'npc_voice') return 'npc.wav';
            return undefined;
          },
        },
      });
      const commands = director.schedule(makePlan({
        musicCue: { action: 'play', trackId: 'theme_file', fadeMs: 200 },
        speaker: {
          entityId: 'npc',
          voiceId: 'npc_voice',
          emotion: 'calm',
          speed: 1,
          text: 'Hello.',
        },
      }), 0);
      const music = commands.find((c) => c.domain === 'music' && c.action === 'play');
      const voice = commands.find((c) => c.domain === 'voice' && c.action === 'play');
      expect(music!.resourceId).toBe(musicHash);
      expect(voice!.resourceId).toBe(voiceHash);
      expect(director.getActiveMusic()).toBe(musicHash);
    });

    it('two directors driven by the same explicit clock produce byte-identical command streams', () => {
      const plan = makePlan({
        sfx: [{ effectId: 'alert_warning', timing: 'immediate', intensity: 0.8 }],
        ambientLayers: [{ layerId: 'ambient_drone', action: 'start', volume: 0.3, fadeMs: 1000 }],
      });
      const a = new AudioDirector();
      const b = new AudioDirector();
      // Identical inputs + identical clock ⇒ identical output, regardless of wall time.
      expect(JSON.stringify(a.schedule(plan, 12345))).toBe(JSON.stringify(b.schedule(plan, 12345)));
    });
  });

  // PM-02: per-resource cooldowns must be honored, not a single defaultCooldownMs.
  describe('per-resource cooldowns (PM-02)', () => {
    it('honors distinct per-resource cooldownMs over the default', () => {
      const director = new AudioDirector({
        defaultCooldownMs: 2000,
        cooldownMs: { ui_click: 200, alert_critical: 5000 },
      });

      const clickPlan = makePlan({
        sfx: [{ effectId: 'ui_click', timing: 'immediate', intensity: 0.5 }],
      });
      const critPlan = makePlan({
        sfx: [{ effectId: 'alert_critical', timing: 'immediate', intensity: 1.0 }],
      });

      director.schedule(clickPlan, 0);
      director.schedule(critPlan, 0);

      // At t=300: short-cooldown ui_click has recovered, long-cooldown alert_critical has not.
      expect(director.isOnCooldown('ui_click', 300)).toBe(false);
      expect(director.isOnCooldown('alert_critical', 300)).toBe(true);

      // alert_critical still cooling at t=4999, recovered at t=5000.
      expect(director.isOnCooldown('alert_critical', 4999)).toBe(true);
      expect(director.isOnCooldown('alert_critical', 5000)).toBe(false);
    });

    it('falls back to defaultCooldownMs for resources without a per-resource entry', () => {
      const director = new AudioDirector({
        defaultCooldownMs: 2000,
        cooldownMs: { ui_click: 200 },
      });
      const plan = makePlan({
        sfx: [{ effectId: 'alert_warning', timing: 'immediate', intensity: 0.8 }],
      });

      director.schedule(plan, 0);
      // Uses the 2000ms default since alert_warning has no per-resource override.
      expect(director.isOnCooldown('alert_warning', 1999)).toBe(true);
      expect(director.isOnCooldown('alert_warning', 2000)).toBe(false);
    });
  });

  // AUD-001: schedule() previously read plan.sceneText.split / plan.sfx.map /
  // plan.ambientLayers.map with no guard, so an incomplete plan (a consumer
  // mistake — e.g. forgetting sfx/ambientLayers) crashed with a raw
  // ".map of undefined". Per WARN-AND-DEGRADE it must now degrade: return [] and
  // surface a structured warning naming the missing field, not throw.
  describe('invalid plan handling (AUD-001)', () => {
    it('returns [] instead of crashing when the plan is missing arrays', () => {
      const director = new AudioDirector();
      // Incomplete plan: a consumer built it by hand and forgot sfx/ambientLayers.
      const broken = { sceneText: 'A scene.', tone: 'calm', urgency: 'normal' } as unknown as NarrationPlan;

      expect(() => director.schedule(broken, 0)).not.toThrow();
      expect(director.schedule(broken, 0)).toEqual([]);
    });

    it('surfaces a structured warning naming the offending field via onWarn', () => {
      const warnings: { field: string; message: string }[] = [];
      const director = new AudioDirector({ onWarn: (w) => warnings.push(w) });
      const broken = { sceneText: 'A scene.', tone: 'calm', urgency: 'normal' } as unknown as NarrationPlan;

      director.schedule(broken, 0);

      // At least one warning, and the missing sfx array is named with a fix hint.
      expect(warnings.length).toBeGreaterThan(0);
      const sfxWarn = warnings.find((w) => w.field === 'sfx');
      expect(sfxWarn).toBeDefined();
      expect(sfxWarn!.message).toMatch(/sfx/);
    });

    it('exposes the last batch of warnings via getLastWarnings()', () => {
      const director = new AudioDirector();
      const broken = { sceneText: 'A scene.' } as unknown as NarrationPlan;

      director.schedule(broken, 0);
      const warns = director.getLastWarnings();
      expect(warns.length).toBeGreaterThan(0);
      expect(warns.every((w) => typeof w.field === 'string' && typeof w.message === 'string')).toBe(true);
    });

    it('hard-throws a structured error for a non-object plan (would crash anyway)', () => {
      const director = new AudioDirector();
      expect(() => director.schedule(null as unknown as NarrationPlan, 0)).toThrow(/NarrationPlan/);
    });

    it('still schedules normally and reports no warnings for a valid plan', () => {
      const director = new AudioDirector();
      const plan = makePlan({
        sfx: [{ effectId: 'alert_warning', timing: 'immediate', intensity: 0.8 }],
      });

      const commands = director.schedule(plan, 0);
      expect(commands.length).toBeGreaterThan(0);
      expect(director.getLastWarnings()).toEqual([]);
    });
  });

  // F-fa44e956: gameplay had no way to drive a music sting (victory/defeat
  // fanfare) without killing the zone stem — scheduleMusic's action always
  // folded into schedule()'s single-slot activeMusicId bookkeeping, so any
  // play/crossfade stopped whatever was already playing. scheduleSting is
  // a distinct entry point that never touches activeMusicId/activeLayers.
  describe('music stings (F-fa44e956)', () => {
    it('a sting play must not clear or crossfade-stop activeMusicId', () => {
      const director = new AudioDirector();
      director.schedule(makePlan({
        musicCue: { action: 'play', trackId: 'crypt_theme', fadeMs: 800 },
      }), 0);
      expect(director.getActiveMusic()).toBe('crypt_theme');

      director.scheduleSting('music_victory_sting');

      expect(director.getActiveMusic()).toBe('crypt_theme');
      expect(director.getActiveLayers().get('crypt_theme')?.domain).toBe('music');
    });

    it('returns a music-domain command tagged with a distinct action, not play/crossfade/stop', () => {
      const director = new AudioDirector();
      const cmd = director.scheduleSting('music_victory_sting');
      expect(cmd).toBeDefined();
      expect(cmd!.domain).toBe('music');
      expect(cmd!.resourceId).toBe('music_victory_sting');
      expect(cmd!.action).toBe('sting');
      expect(cmd!.action).not.toBe('play');
      expect(cmd!.action).not.toBe('crossfade');
      expect(cmd!.action).not.toBe('stop');
    });

    it('a sting never appears in getActiveLayers as the active music', () => {
      const director = new AudioDirector();
      director.scheduleSting('music_victory_sting');
      expect(director.getActiveLayers().has('music_victory_sting')).toBe(false);
      expect(director.getActiveMusic()).toBeNull();
    });

    it('a later normal stem crossfade after a sting behaves exactly as if the sting never happened', () => {
      const director = new AudioDirector();
      director.schedule(makePlan({
        musicCue: { action: 'play', trackId: 'theme_a', fadeMs: 800 },
      }), 0);
      director.scheduleSting('music_victory_sting');

      const next = director.schedule(makePlan({
        musicCue: { action: 'play', trackId: 'theme_b', fadeMs: 400 },
      }), 1000);
      const music = next.filter((c) => c.domain === 'music');
      const stop = music.find((c) => c.action === 'stop');
      expect(stop?.resourceId).toBe('theme_a');
      expect(director.getActiveMusic()).toBe('theme_b');
    });

    it('resolves a file-source sting to its ingested hash via soundRegistry, same as a normal play', () => {
      const stingHash = 'd'.repeat(64);
      const director = new AudioDirector({
        variantRoll: 0,
        soundRegistry: {
          get(id: string): ReturnType<SoundLookup['get']> {
            if (id === 'custom_sting') {
              return { source: 'file', variants: ['sting.wav'], hashes: { 'sting.wav': stingHash } };
            }
            return undefined;
          },
          pickVariant(id) {
            return id === 'custom_sting' ? 'sting.wav' : undefined;
          },
        },
      });
      const cmd = director.scheduleSting('custom_sting');
      expect(cmd).toBeDefined();
      expect(cmd!.resourceId).toBe(stingHash);
      expect(cmd!.action).toBe('sting');
      expect(cmd!.params.effectId).toBe('custom_sting');
    });

    it('an optional fadeMs is forwarded in params for a soft fade-in over the mix', () => {
      const director = new AudioDirector();
      const cmd = director.scheduleSting('music_victory_sting', { fadeMs: 250 });
      expect(cmd).toBeDefined();
      expect(cmd!.params.fadeMs).toBe(250);
    });

    it('without now, does not consult or write the sting cooldown clock (explicit now is required)', () => {
      const director = new AudioDirector();
      director.scheduleSting('music_victory_sting');
      expect(director.isOnCooldown('music_victory_sting', 0)).toBe(false);
    });

    it('first sting with now writes cooldown; second at now+1000 is dropped; now+3000 plays (F-500ba292)', () => {
      const director = new AudioDirector({
        cooldownMs: { music_victory_sting: 3000 },
      });
      director.schedule(makePlan({
        musicCue: { action: 'play', trackId: 'crypt_theme', fadeMs: 800 },
      }), 0);
      expect(director.getActiveMusic()).toBe('crypt_theme');

      const first = director.scheduleSting('music_victory_sting', { now: 0 });
      expect(first).toBeDefined();
      expect(first!.action).toBe('sting');
      expect(director.isOnCooldown('music_victory_sting', 0)).toBe(true);
      expect(director.getActiveMusic()).toBe('crypt_theme');

      const second = director.scheduleSting('music_victory_sting', { now: 1000 });
      expect(second).toBeUndefined();
      expect(director.getActiveMusic()).toBe('crypt_theme');
      expect(director.getActiveLayers().has('music_victory_sting')).toBe(false);

      const third = director.scheduleSting('music_victory_sting', { now: 3000 });
      expect(third).toBeDefined();
      expect(third!.action).toBe('sting');
      expect(director.getActiveMusic()).toBe('crypt_theme');
    });

    it('scheduleStingInto with now drops a hot sting and does not push (F-500ba292)', () => {
      const director = new AudioDirector({
        cooldownMs: { music_victory_sting: 3000 },
      });
      const commands = director.schedule(makePlan(), 0);
      director.scheduleStingInto(commands, 'music_victory_sting', { now: 0 });
      expect(commands.filter((c) => c.action === 'sting')).toHaveLength(1);
      const len = commands.length;

      const result = director.scheduleStingInto(commands, 'music_victory_sting', { now: 1000 });
      expect(result).toBe(commands);
      expect(commands.length).toBe(len);
      expect(commands.filter((c) => c.action === 'sting')).toHaveLength(1);
    });
  });

  // F-b4f0d758 / F-6d29e174 (wave-4 composed amend, filed wave-3): the only
  // production call site (TurnPresenter.present(), packages/terminal-ui/src/
  // presentation.ts:251-253) appended the sting via a bare
  // `audioCommands.push(director.scheduleSting(id))` AFTER `schedule()` had
  // already returned its timing/priority-sorted array. A sting always
  // carries `timing: 0` (scheduleSting, above), so a bare push silently put
  // it LAST whenever every other command in the turn had a strictly later
  // timing. Invisible for a 'with-text' sfx (flat 200ms) but severe for the
  // real 'combat.victory' cue: soundpack-core's EXACT_CUE_MAP resolves it to
  // `{ effectId: 'ui_success', timing: 'after-text' }` (cue-map.ts:101), and
  // scheduler.ts's after-text formula (speechDurationMs + 100) can push that
  // sfx several seconds out — so the victory fanfare sting landed physically
  // after a multi-second-delayed blip it was meant to accompany. The only
  // regression test covering this (terminal-ui's presentation.test.ts:130-138)
  // pins `audioCommands[length-1].action === 'sting'` as correct, using a
  // cleared() fixture that (unlike the real combat.encounter.cleared event)
  // omits soundCues, so the collision was never exercised there.
  //
  // scheduleStingInto is the correct merge seam: push via scheduleSting, then
  // re-sort with the SAME comparator schedule()/scheduleAll() already use
  // (compareAudioCommands, below) — so a caller holding
  // `const audioCommands = director.schedule(...)` can swap the bare push for
  // one ordering-safe call.
  describe('scheduleStingInto ordering (F-b4f0d758 / F-6d29e174)', () => {
    it('inserts a sting BEFORE an after-text sfx command, not after it (the combat.victory shape)', () => {
      const director = new AudioDirector();
      // Mirrors the real production shape: EXACT_CUE_MAP resolves
      // 'combat.victory' to { effectId: 'ui_success', timing: 'after-text' }
      // (soundpack-core/src/cue-map.ts:101), and an 11-word turn narration
      // pushes the after-text sfx timing to several seconds — exactly the
      // "final kill during a zone-entry turn" scenario the finding names.
      const plan = makePlan({
        sceneText: 'The last raider falls and the courtyard falls silent at last.',
        sfx: [{ effectId: 'ui_success', timing: 'after-text', intensity: 0.8 }],
      });

      const commands = director.schedule(plan, 0);
      const sfxCmd = commands.find((c) => c.domain === 'sfx');
      expect(sfxCmd).toBeDefined();
      // Multi-second after-text delay, matching the finding's ~4-12s range.
      expect(sfxCmd!.timing).toBeGreaterThan(1000);

      const result = director.scheduleStingInto(commands, 'music_victory_sting');
      const stingCmd = result.find((c) => c.action === 'sting');
      expect(stingCmd).toBeDefined();
      expect(stingCmd!.timing).toBe(0);

      // The bug: a bare push would put the sting (timing:0) AFTER this sfx
      // command despite sorting strictly earlier by timing.
      expect(result.indexOf(stingCmd!)).toBeLessThan(result.indexOf(sfxCmd!));
    });

    it('re-sorts by the full (timing, priority) contract rather than unconditionally inserting at the front', () => {
      const director = new AudioDirector();
      // Two hand-built timing:0 commands straddling the sting's default
      // priority (DEFAULT_DOMAIN_PRIORITIES.music = 50): a higher-priority
      // voice command and a lower-priority ambient command. A naive
      // "unshift the sting at index 0" implementation would satisfy the
      // previous test but fail this one.
      const high: AudioCommand = {
        domain: 'voice', action: 'play', resourceId: 'v',
        priority: DEFAULT_DOMAIN_PRIORITIES.voice, timing: 0, params: {},
      };
      const low: AudioCommand = {
        domain: 'ambient', action: 'start', resourceId: 'a',
        priority: DEFAULT_DOMAIN_PRIORITIES.ambient, timing: 0, params: {},
      };
      const commands = [high, low];

      const result = director.scheduleStingInto(commands, 'music_victory_sting');
      const stingIdx = result.findIndex((c) => c.action === 'sting');

      expect(result.indexOf(high)).toBeLessThan(stingIdx);
      expect(stingIdx).toBeLessThan(result.indexOf(low));
    });

    it('mutates the passed array in place AND returns it, so a bare `.push()` call site swaps in directly', () => {
      const director = new AudioDirector();
      const commands = director.schedule(makePlan(), 0);
      const before = commands;

      const result = director.scheduleStingInto(commands, 'music_victory_sting');

      expect(result).toBe(before);
      expect(commands.some((c) => c.action === 'sting')).toBe(true);
    });

    it('forwards opts (priority/fadeMs) to the underlying scheduleSting, same as calling it directly', () => {
      const director = new AudioDirector();
      const commands = director.schedule(makePlan(), 0);

      const result = director.scheduleStingInto(commands, 'music_victory_sting', { priority: 999, fadeMs: 250 });

      const sting = result.find((c) => c.action === 'sting');
      expect(sting!.priority).toBe(999);
      expect(sting!.params.fadeMs).toBe(250);
    });

    it('does not mutate activeMusicId/activeLayers, same non-stem contract as scheduleSting (F-fa44e956)', () => {
      const director = new AudioDirector();
      const commands = director.schedule(makePlan({
        musicCue: { action: 'play', trackId: 'crypt_theme', fadeMs: 800 },
      }), 0);

      director.scheduleStingInto(commands, 'music_victory_sting');

      expect(director.getActiveMusic()).toBe('crypt_theme');
    });
  });

  // The comparator schedule() (director.ts) and scheduleAll() (scheduler.ts)
  // both independently sorted by — duplicated inline in both places pre-fix.
  // Exported so scheduleStingInto (above) and any external caller merging
  // commands from a second source can preserve the identical contract
  // instead of re-deriving `(a,b) => a.timing - b.timing || b.priority - b.priority`
  // by hand.
  describe('compareAudioCommands (shared ordering contract, F-b4f0d758 / F-6d29e174)', () => {
    const cmd = (overrides: Partial<AudioCommand>): AudioCommand => ({
      domain: 'sfx', action: 'play', resourceId: 'x', priority: 50, timing: 0, params: {},
      ...overrides,
    });

    it('is exported as a real function (guards the two tests below against Array.sort(undefined) silently no-op-ing to the default comparator)', () => {
      expect(typeof compareAudioCommands).toBe('function');
    });

    it('sorts ascending by timing', () => {
      const later = cmd({ timing: 500 });
      const earlier = cmd({ timing: 100 });
      expect(compareAudioCommands(later, earlier)).toBeGreaterThan(0);
      expect(compareAudioCommands(earlier, later)).toBeLessThan(0);
    });

    it('breaks a timing tie by descending priority (higher priority sorts first)', () => {
      const low = cmd({ priority: DEFAULT_DOMAIN_PRIORITIES.ambient, timing: 0 });
      const high = cmd({ priority: DEFAULT_DOMAIN_PRIORITIES.voice, timing: 0 });
      expect(compareAudioCommands(high, low)).toBeLessThan(0);
      expect(compareAudioCommands(low, high)).toBeGreaterThan(0);
    });

    it('is the exact comparator schedule() applies internally (re-sorting scheduled output with it is a no-op)', () => {
      const director = new AudioDirector();
      const plan = makePlan({
        speaker: {
          entityId: 'npc', voiceId: 'af_bella', emotion: 'calm', speed: 1,
          text: 'Two words spoken here for timing purposes only.',
        },
        sfx: [
          { effectId: 'ui_success', timing: 'after-text', intensity: 0.8 },
          { effectId: 'ui_click', timing: 'with-text', intensity: 0.5 },
        ],
        ambientLayers: [{ layerId: 'ambient_drone', action: 'start', volume: 0.3, fadeMs: 1000 }],
      });

      const scheduled = director.schedule(plan, 0);
      const reSorted = [...scheduled].sort(compareAudioCommands);

      expect(reSorted).toEqual(scheduled);
    });
  });

  describe('music stop without trackId, batch cooldown dedup, clock safety, and speaker timing (F-a9978e13, F-c7d7f1ac, F-0a1719f3)', () => {
    it('musicCue stop with omitted trackId clears activeMusicId and activeLayers without bogus crossfade stop on next play (F-a9978e13)', () => {
      const director = new AudioDirector();
      director.schedule(makePlan({ musicCue: { action: 'play', trackId: 'theme_a', fadeMs: 500 } }), 0);
      expect(director.getActiveMusic()).toBe('theme_a');

      director.schedule(makePlan({ musicCue: { action: 'stop', fadeMs: 300 } }), 1000);
      expect(director.getActiveMusic()).toBeNull();
      expect(director.getActiveLayers().has('theme_a')).toBe(false);

      const next = director.schedule(makePlan({ musicCue: { action: 'play', trackId: 'theme_b', fadeMs: 400 } }), 2000);
      expect(next.filter((c) => c.domain === 'music' && c.action === 'stop')).toHaveLength(0);
      expect(director.getActiveMusic()).toBe('theme_b');
    });

    it('warns and skips musicCue play/crossfade with omitted trackId instead of setting activeMusicId to empty string (F-a9978e13)', () => {
      const warnings: { field: string; message: string }[] = [];
      const director = new AudioDirector({ onWarn: (w) => warnings.push(w) });
      const cmds = director.schedule(makePlan({ musicCue: { action: 'play', fadeMs: 200 } }), 0);
      expect(cmds.filter((c) => c.domain === 'music')).toHaveLength(0);
      expect(director.getActiveMusic()).toBeNull();
      expect(warnings.some((w) => w.field === 'musicCue.trackId')).toBe(true);
    });

    it('deduplicates duplicate SFX cues within a single NarrationPlan batch and guards NaN/regressing clock (F-c7d7f1ac)', () => {
      const director = new AudioDirector({ defaultCooldownMs: 2000 });
      const plan = makePlan({
        sfx: [
          { effectId: 'hit', timing: 'immediate', intensity: 0.5 },
          { effectId: 'hit', timing: 'with-text', intensity: 0.7 },
        ],
      });
      const cmds = director.schedule(plan, 1000);
      expect(cmds.filter((c) => c.domain === 'sfx' && c.action === 'play')).toHaveLength(1);

      // NaN must not bypass cooldown; clock regression must not permanently lock.
      expect(director.isOnCooldown('hit', Number.NaN)).toBe(true);
      expect(director.isOnCooldown('hit', 1500)).toBe(true);
      expect(director.isOnCooldown('hit', 500)).toBe(false);
    });

    it('uses speaker.text/speed for after-text timing and trims whitespace in speech duration (F-c7d7f1ac)', () => {
      const director = new AudioDirector();
      const plan = makePlan({
        sceneText: '   short   ',
        speaker: {
          entityId: 'npc',
          voiceId: 'v1',
          emotion: 'calm',
          speed: 0.5,
          text: '  one two three four five six seven eight nine ten  ',
        },
        sfx: [{ effectId: 'chime', timing: 'after-text', intensity: 0.5 }],
      });
      const cmds = director.schedule(plan, 0);
      const chime = cmds.find((c) => c.domain === 'sfx');
      // 10 words at 75 wpm (150 * 0.5) = 8000ms + 100ms = 8100ms
      expect(chime?.timing).toBe(8100);
    });

    it('throws structured root error on array plan and does not crash on null sfx element (F-0a1719f3)', () => {
      const director = new AudioDirector();
      expect(() => director.schedule([] as unknown as NarrationPlan, 0)).toThrow(/NarrationPlan/);
      expect(() =>
        director.schedule(makePlan({ sfx: [null as unknown as NarrationPlan['sfx'][number]] }), 0),
      ).not.toThrow();
    });

    it('keys cooldownMs overrides by logical effectId for hash-resolved SFX and blocks NaN on unseen resources (F-5651113e)', () => {
      const sfxHash = 'e'.repeat(64);
      const stingHash = 'f'.repeat(64);
      const director = new AudioDirector({
        defaultCooldownMs: 2000,
        cooldownMs: { hit_file: 500, sting_file: 750 },
        variantRoll: 0,
        soundRegistry: {
          get(id: string): ReturnType<SoundLookup['get']> {
            if (id === 'hit_file') {
              return { source: 'file', variants: ['hit.wav'], hashes: { 'hit.wav': sfxHash } };
            }
            if (id === 'sting_file') {
              return { source: 'file', variants: ['sting.wav'], hashes: { 'sting.wav': stingHash } };
            }
            return undefined;
          },
          pickVariant(id) {
            if (id === 'hit_file') return 'hit.wav';
            if (id === 'sting_file') return 'sting.wav';
            return undefined;
          },
        },
      });

      const plan = makePlan({
        sfx: [{ effectId: 'hit_file', timing: 'immediate', intensity: 0.8 }],
      });

      // NaN on an unseen resource must be blocked (never play unthrottled)
      expect(director.isOnCooldown('never_seen', Number.NaN)).toBe(true);
      expect(director.schedule(plan, Number.NaN).filter((c) => c.domain === 'sfx' && c.action === 'play')).toHaveLength(0);

      // Finite clock: plays once with resolved hash, cooldown stored under logical effectId
      const first = director.schedule(plan, 0);
      expect(first.find((c) => c.domain === 'sfx' && c.action === 'play')?.resourceId).toBe(sfxHash);
      expect(director.isOnCooldown('hit_file', 499)).toBe(true);
      expect(director.isOnCooldown('hit_file', 500)).toBe(false);
      // Re-plays after the 500ms override, NOT blocked until 2000ms default
      const afterOverride = director.schedule(plan, 500);
      expect(afterOverride.filter((c) => c.domain === 'sfx' && c.action === 'play')).toHaveLength(1);

      // scheduleSting shares the same logical keying
      expect(director.scheduleSting('sting_file', { now: 0 })?.resourceId).toBe(stingHash);
      expect(director.isOnCooldown('sting_file', 749)).toBe(true);
      expect(director.isOnCooldown('sting_file', 750)).toBe(false);
    });
  });

  describe('stopping hash/variant-resolved music and ambient cues by logical id (F-b82f6f77)', () => {
    it('resolves explicit stop cues through soundRegistry so hash-keyed music and ambient state clear cleanly', () => {
      const musicHash = '1'.repeat(64);
      const ambientHash = '2'.repeat(64);
      const director = new AudioDirector({
        variantRoll: 0,
        soundRegistry: {
          get(id: string): ReturnType<SoundLookup['get']> {
            if (id === 'theme_file') {
              return { source: 'file', variants: ['theme.ogg'], hashes: { 'theme.ogg': musicHash } };
            }
            if (id === 'rain_file') {
              return { source: 'file', variants: ['rain.ogg'], hashes: { 'rain.ogg': ambientHash } };
            }
            if (id === 'wind_variant') {
              return { source: 'file', variants: ['wind_01.ogg'] };
            }
            return undefined;
          },
          pickVariant(id) {
            if (id === 'theme_file') return 'theme.ogg';
            if (id === 'rain_file') return 'rain.ogg';
            if (id === 'wind_variant') return 'wind_01.ogg';
            return undefined;
          },
        },
      });

      // Start music + hash-keyed ambient + variant-only ambient
      director.schedule(makePlan({
        musicCue: { action: 'play', trackId: 'theme_file', fadeMs: 300 },
        ambientLayers: [
          { layerId: 'rain_file', action: 'start', volume: 0.4, fadeMs: 200 },
          { layerId: 'wind_variant', action: 'start', volume: 0.2, fadeMs: 200 },
        ],
      }), 0);
      expect(director.getActiveMusic()).toBe(musicHash);
      expect(director.getActiveLayers().has(musicHash)).toBe(true);
      expect(director.getActiveLayers().has(ambientHash)).toBe(true);
      expect(director.getActiveLayers().has('wind_01.ogg')).toBe(true);

      // Stop all three using their logical ids
      const stopCmds = director.schedule(makePlan({
        musicCue: { action: 'stop', trackId: 'theme_file', fadeMs: 250 },
        ambientLayers: [
          { layerId: 'rain_file', action: 'stop', volume: 0, fadeMs: 150 },
          { layerId: 'wind_variant', action: 'stop', volume: 0, fadeMs: 150 },
        ],
      }), 1000);

      const musicStop = stopCmds.find((c) => c.domain === 'music' && c.action === 'stop');
      const rainStop = stopCmds.find((c) => c.domain === 'ambient' && c.resourceId === ambientHash);
      const windStop = stopCmds.find((c) => c.domain === 'ambient' && c.resourceId === 'wind_01.ogg');
      expect(musicStop?.resourceId).toBe(musicHash);
      expect(musicStop?.params.effectId).toBe('theme_file');
      expect(rainStop?.params.effectId).toBe('rain_file');
      expect(windStop?.params.effectId).toBe('wind_variant');

      expect(director.getActiveMusic()).toBeNull();
      expect(director.getActiveLayers().size).toBe(0);

      // Next music play must not emit a bogus crossfade stop for the already-stopped track
      const next = director.schedule(makePlan({
        musicCue: { action: 'play', trackId: 'theme_plain', fadeMs: 100 },
      }), 2000);
      expect(next.filter((c) => c.domain === 'music' && c.action === 'stop')).toHaveLength(0);
      expect(director.getActiveMusic()).toBe('theme_plain');
    });

    it('also clears hash-keyed state when stop passes the already-resolved hash directly', () => {
      const musicHash = '3'.repeat(64);
      const ambientHash = '4'.repeat(64);
      const director = new AudioDirector({
        variantRoll: 0,
        soundRegistry: {
          get(id: string): ReturnType<SoundLookup['get']> {
            if (id === 'theme_file') {
              return { source: 'file', variants: ['theme.ogg'], hashes: { 'theme.ogg': musicHash } };
            }
            if (id === 'rain_file') {
              return { source: 'file', variants: ['rain.ogg'], hashes: { 'rain.ogg': ambientHash } };
            }
            return undefined;
          },
          pickVariant(id) {
            if (id === 'theme_file') return 'theme.ogg';
            if (id === 'rain_file') return 'rain.ogg';
            return undefined;
          },
        },
      });

      director.schedule(makePlan({
        musicCue: { action: 'play', trackId: 'theme_file', fadeMs: 100 },
        ambientLayers: [{ layerId: 'rain_file', action: 'start', volume: 0.4, fadeMs: 100 }],
      }), 0);
      director.schedule(makePlan({
        musicCue: { action: 'stop', trackId: musicHash, fadeMs: 100 },
        ambientLayers: [{ layerId: ambientHash, action: 'stop', volume: 0, fadeMs: 100 }],
      }), 500);

      expect(director.getActiveMusic()).toBeNull();
      expect(director.getActiveLayers().size).toBe(0);
    });
  });

  describe('Wave 9 Stage C fixes (F-3cabf273, F-9dc26e9d, F-da18a721, F-fc98fab3)', () => {
    it('isolates sting cooldowns from musicCue play and skips empty/whitespace sting ids (F-3cabf273)', () => {
      const warnings: { field: string; message: string }[] = [];
      const director = new AudioDirector({
        defaultCooldownMs: 5000,
        onWarn: (w) => warnings.push(w),
      });

      // Empty/whitespace sting id warns, returns undefined, and does not pollute cooldowns
      expect(director.scheduleSting('', { now: 0 })).toBeUndefined();
      expect(director.scheduleSting('   ', { now: 0 })).toBeUndefined();
      expect(director.isOnCooldown('', 0)).toBe(false);
      expect(warnings.filter((w) => w.field === 'sting.resourceId')).toHaveLength(2);

      // Scheduling a sting whose id matches a music track must NOT suppress musicCue play
      const sting = director.scheduleSting('shared_theme', { now: 0 });
      expect(sting?.action).toBe('sting');
      expect(director.isOnCooldown('shared_theme', 100)).toBe(true);

      const cmds = director.schedule(
        makePlan({ musicCue: { action: 'play', trackId: 'shared_theme', fadeMs: 300 } }),
        100,
      );
      const musicPlay = cmds.find((c) => c.domain === 'music' && c.action === 'play');
      expect(musicPlay?.resourceId).toBe('shared_theme');
      expect(director.getActiveMusic()).toBe('shared_theme');
    });

    it('normalizes non-finite/negative cooldown configs and resolves intensify/soften via soundRegistry (F-9dc26e9d)', () => {
      const themeHash = '9'.repeat(64);
      const director = new AudioDirector({
        defaultCooldownMs: Number.NaN,
        cooldownMs: {
          bad_nan: Number.NaN,
          bad_inf: Number.POSITIVE_INFINITY,
          bad_neg: -500,
          good_short: 400,
        },
        soundRegistry: {
          get(id) {
            if (id === 'boss_theme') {
              return { source: 'file', variants: ['boss.ogg'], hashes: { 'boss.ogg': themeHash } };
            }
            return undefined;
          },
          pickVariant(id) {
            return id === 'boss_theme' ? 'boss.ogg' : undefined;
          },
        },
      });

      // NaN/Infinity/negative entries fall back to 2000ms default instead of disabling or locking forever
      director.schedule(
        makePlan({
          sfx: [
            { effectId: 'bad_nan', timing: 'immediate', intensity: 0.5 },
            { effectId: 'bad_inf', timing: 'immediate', intensity: 0.5 },
            { effectId: 'bad_neg', timing: 'immediate', intensity: 0.5 },
            { effectId: 'good_short', timing: 'immediate', intensity: 0.5 },
          ],
        }),
        0,
      );
      expect(director.isOnCooldown('bad_nan', 1999)).toBe(true);
      expect(director.isOnCooldown('bad_nan', 2000)).toBe(false);
      expect(director.isOnCooldown('bad_inf', 2000)).toBe(false);
      expect(director.isOnCooldown('bad_neg', 1999)).toBe(true);
      expect(director.isOnCooldown('bad_neg', 2000)).toBe(false);
      expect(director.isOnCooldown('good_short', 399)).toBe(true);
      expect(director.isOnCooldown('good_short', 400)).toBe(false);

      // Music intensify and soften resolve through soundRegistry
      const intensify = director.schedule(
        makePlan({ musicCue: { action: 'intensify', trackId: 'boss_theme', fadeMs: 250 } }),
        3000,
      );
      const soften = director.schedule(
        makePlan({ musicCue: { action: 'soften', trackId: 'boss_theme', fadeMs: 250 } }),
        4000,
      );
      expect(intensify.find((c) => c.domain === 'music' && c.action === 'intensify')?.resourceId).toBe(themeHash);
      expect(soften.find((c) => c.domain === 'music' && c.action === 'soften')?.resourceId).toBe(themeHash);
    });

    it('reset() clears cooldowns, stingCooldowns, activeLayers, activeMusicId, and warnings (F-da18a721)', () => {
      const director = new AudioDirector();
      director.schedule(
        makePlan({
          sfx: [{ effectId: 'hit', timing: 'immediate', intensity: 0.5 }],
          ambientLayers: [{ layerId: 'rain', action: 'start', volume: 0.3, fadeMs: 500 }],
          musicCue: { action: 'play', trackId: 'theme_old', fadeMs: 500 },
        }),
        0,
      );
      director.scheduleSting('victory_sting', { now: 0 });
      expect(director.isOnCooldown('hit', 100)).toBe(true);
      expect(director.isOnCooldown('victory_sting', 100)).toBe(true);
      expect(director.getActiveMusic()).toBe('theme_old');
      expect(director.getActiveLayers().size).toBe(2);

      director.reset();

      expect(director.isOnCooldown('hit', 100)).toBe(false);
      expect(director.isOnCooldown('victory_sting', 100)).toBe(false);
      expect(director.getActiveMusic()).toBeNull();
      expect(director.getActiveLayers().size).toBe(0);

      // Playing a new theme after reset emits no spurious crossfade stop for theme_old
      const next = director.schedule(
        makePlan({ musicCue: { action: 'play', trackId: 'theme_new', fadeMs: 400 } }),
        100,
      );
      expect(next.filter((c) => c.domain === 'music' && c.action === 'stop')).toHaveLength(0);
    });

    it('deduplicates ducking commands by target domain keeping deepest duckLevel, highest priority, and matching fadeMs (F-fc98fab3)', () => {
      const director = new AudioDirector();
      const cmds = director.schedule(
        makePlan({
          speaker: {
            entityId: 'npc',
            voiceId: 'v1',
            emotion: 'calm',
            speed: 1,
            text: 'Watch out!',
          },
          sfx: [{ effectId: 'bang', timing: 'immediate', intensity: 0.9 }],
        }),
        0,
      );
      const ambientDucks = cmds.filter((c) => c.action === 'duck' && c.domain === 'ambient');
      expect(ambientDucks).toHaveLength(1);
      expect(ambientDucks[0].params).toEqual({ duckLevel: 0.3, fadeMs: 300 });
      expect(ambientDucks[0].priority).toBe(DEFAULT_DOMAIN_PRIORITIES.voice);

      // Even when a lower-priority rule requests a deeper duck, deepest duckLevel + its fadeMs + highest priority win
      const custom = new AudioDirector({
        duckingRules: [
          { trigger: 'voice', target: 'ambient', duckLevel: 0.5, fadeMs: 300 },
          { trigger: 'sfx', target: 'ambient', duckLevel: 0.2, fadeMs: 120 },
        ],
      });
      const customCmds = custom.schedule(
        makePlan({
          speaker: {
            entityId: 'npc',
            voiceId: 'v1',
            emotion: 'calm',
            speed: 1,
            text: 'Boom!',
          },
          sfx: [{ effectId: 'explosion', timing: 'immediate', intensity: 1.0 }],
        }),
        0,
      );
      const customAmbient = customCmds.filter((c) => c.action === 'duck' && c.domain === 'ambient');
      expect(customAmbient).toHaveLength(1);
      expect(customAmbient[0].params).toEqual({ duckLevel: 0.2, fadeMs: 120 });
      expect(customAmbient[0].priority).toBe(DEFAULT_DOMAIN_PRIORITIES.voice);
    });
  });

  describe('Wave 11 fixes (F-62169c17, F-946786ff, F-e382419b, F-d549d960)', () => {
    it('rewrites omitted-trackId music stop to activeMusicId and drops stop when nothing is playing (F-62169c17)', () => {
      const director = new AudioDirector();

      // Stopping when nothing is playing must drop the empty-resource stop command
      const idleStop = director.schedule(makePlan({ musicCue: { action: 'stop', fadeMs: 200 } }), 0);
      expect(idleStop.filter((c) => c.domain === 'music')).toHaveLength(0);
      expect(director.getActiveMusic()).toBeNull();

      // Stopping while a track is playing must emit the stopped track's resourceId
      director.schedule(makePlan({ musicCue: { action: 'play', trackId: 'theme_a', fadeMs: 500 } }), 100);
      expect(director.getActiveMusic()).toBe('theme_a');

      const stopCmds = director.schedule(makePlan({ musicCue: { action: 'stop', fadeMs: 300 } }), 1000);
      const musicStops = stopCmds.filter((c) => c.domain === 'music' && c.action === 'stop');
      expect(musicStops).toHaveLength(1);
      expect(musicStops[0].resourceId).toBe('theme_a');
      expect(musicStops[0].params.fadeMs).toBe(300);
      expect(director.getActiveMusic()).toBeNull();
    });

    it('fails closed on non-finite opts.now in scheduleSting() while preserving omitted-now behavior (F-946786ff)', () => {
      const warnings: { field: string; message: string }[] = [];
      const director = new AudioDirector({ onWarn: (w) => warnings.push(w) });

      for (const badNow of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        expect(director.scheduleSting('victory_sting', { now: badNow })).toBeUndefined();
      }
      expect(warnings.filter((w) => w.field === 'sting.now')).toHaveLength(3);

      // Omitted now still skips cooldown clock and plays
      const ok = director.scheduleSting('victory_sting');
      expect(ok?.action).toBe('sting');
      expect(director.isOnCooldown('victory_sting', 0)).toBe(false);
    });

    it('clones duckingRules and domainPriorities in constructor so addDuckingRule/config mutations do not leak (F-e382419b)', () => {
      const sharedDucking = [{ trigger: 'voice' as const, target: 'music' as const, duckLevel: 0.4, fadeMs: 200 }];
      const sharedPriorities = { ...DEFAULT_DOMAIN_PRIORITIES };

      const dirA = new AudioDirector({ duckingRules: sharedDucking, domainPriorities: sharedPriorities });
      const dirB = new AudioDirector({ duckingRules: sharedDucking, domainPriorities: sharedPriorities });

      dirA.addDuckingRule({ trigger: 'voice', target: 'ambient', duckLevel: 0.1, fadeMs: 100 });
      expect(sharedDucking).toHaveLength(1);

      // Mutating caller's objects after construction must not affect either director
      sharedDucking[0].duckLevel = 0.99;
      sharedPriorities.voice = 1;

      const plan = makePlan({
        speaker: { entityId: 'npc', voiceId: 'v1', emotion: 'calm', speed: 1, text: 'Hi.' },
      });
      const cmdsA = dirA.schedule(plan, 0);
      const cmdsB = dirB.schedule(plan, 0);

      expect(cmdsA.some((c) => c.action === 'duck' && c.domain === 'ambient')).toBe(true);
      expect(cmdsB.some((c) => c.action === 'duck' && c.domain === 'ambient')).toBe(false);
      expect(cmdsB.find((c) => c.action === 'duck' && c.domain === 'music')?.params.duckLevel).toBe(0.4);
      expect(cmdsB.find((c) => c.domain === 'voice')?.priority).toBe(DEFAULT_DOMAIN_PRIORITIES.voice);
    });

    it('guards entry.hashes lookup with Object.hasOwn so inherited Object.prototype properties are never returned (F-d549d960)', () => {
      const director = new AudioDirector({
        variantRoll: 0,
        soundRegistry: {
          get(id) {
            if (id === 'sneaky_sfx') {
              return { source: 'file', variants: ['toString'], hashes: {} };
            }
            return undefined;
          },
          pickVariant(id) {
            return id === 'sneaky_sfx' ? 'toString' : undefined;
          },
        },
      });

      const cmds = director.schedule(
        makePlan({ sfx: [{ effectId: 'sneaky_sfx', timing: 'immediate', intensity: 0.5 }] }),
        0,
      );
      const sfx = cmds.find((c) => c.domain === 'sfx' && c.action === 'play');
      expect(typeof sfx?.resourceId).toBe('string');
      expect(sfx?.resourceId).toBe('toString');
      expect(sfx?.params.hash).toBeUndefined();
    });

    it('emits a single structured warning (field: "now") and keeps fail-closed SFX suppression on non-finite now (F-d78782c5)', () => {
      const warnings: { field: string; message: string }[] = [];
      const director = new AudioDirector({ onWarn: (w) => warnings.push(w) });
      const plan = makePlan({
        sfx: [
          { effectId: 'hit_a', timing: 'immediate', intensity: 0.7 },
          { effectId: 'hit_b', timing: 'with-text', intensity: 0.8 },
        ],
      });

      for (const badNow of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        const cmds = director.schedule(plan, badNow);
        expect(cmds.filter((c) => c.domain === 'sfx' && c.action === 'play')).toHaveLength(0);
        const last = director.getLastWarnings();
        expect(last).toHaveLength(1);
        expect(last[0].field).toBe('now');
        expect(last[0].message).toMatch(/non-finite/i);
      }
      expect(warnings.filter((w) => w.field === 'now')).toHaveLength(3);
    });

    it('rewrites omitted/empty trackId on intensify/soften to activeMusicId, or warns and drops when idle (F-c0609f86)', () => {
      const warnings: { field: string; message: string }[] = [];
      const director = new AudioDirector({ onWarn: (w) => warnings.push(w) });

      for (const action of ['intensify', 'soften'] as const) {
        const idleCmds = director.schedule(makePlan({ musicCue: { action, fadeMs: 300 } }), 0);
        expect(idleCmds.filter((c) => c.domain === 'music')).toHaveLength(0);
        expect(director.getActiveMusic()).toBeNull();
      }
      expect(warnings.filter((w) => w.field === 'musicCue.trackId')).toHaveLength(2);

      director.schedule(makePlan({ musicCue: { action: 'play', trackId: 'theme_boss', fadeMs: 400 } }), 100);
      expect(director.getActiveMusic()).toBe('theme_boss');

      const intensified = director.schedule(makePlan({ musicCue: { action: 'intensify', fadeMs: 250 } }), 200);
      const intensifyCmd = intensified.find((c) => c.domain === 'music' && c.action === 'intensify');
      expect(intensifyCmd?.resourceId).toBe('theme_boss');
      expect(intensifyCmd?.params.fadeMs).toBe(250);
      expect(director.getActiveMusic()).toBe('theme_boss');

      const softened = director.schedule(makePlan({ musicCue: { action: 'soften', trackId: '', fadeMs: 200 } }), 300);
      const softenCmd = softened.find((c) => c.domain === 'music' && c.action === 'soften');
      expect(softenCmd?.resourceId).toBe('theme_boss');
      expect(softenCmd?.params.fadeMs).toBe(200);
      expect(director.getActiveMusic()).toBe('theme_boss');
    });
  });

  describe('transient sting ducking (F-eff561e0)', () => {
    it('appends a timing: 0 music duck command when scheduleStingInto receives valid duck options (default target music)', () => {
      const director = new AudioDirector();
      const plan = makePlan({
        sceneText: 'You shatter the guardian shield with a heavy strike across the chamber.',
        sfx: [{ effectId: 'combat_break', timing: 'after-text', intensity: 0.95 }],
      });
      const commands = director.schedule(plan, 0);
      const sfxCmd = commands.find((c) => c.domain === 'sfx');
      expect(sfxCmd!.timing).toBeGreaterThan(0);

      director.scheduleStingInto(commands, 'music_break_sting', {
        now: 0,
        duck: { duckLevel: 0.35, fadeMs: 120 },
      });

      const sting = commands.find((c) => c.action === 'sting');
      const duck = commands.find((c) => c.action === 'duck' && c.domain === 'music');
      expect(sting).toBeDefined();
      expect(sting!.params.duck).toEqual({ target: 'music', duckLevel: 0.35, fadeMs: 120 });
      expect(duck).toEqual({
        domain: 'music',
        action: 'duck',
        resourceId: '__all__',
        priority: DEFAULT_DOMAIN_PRIORITIES.music,
        timing: 0,
        params: { duckLevel: 0.35, fadeMs: 120, reason: 'sting' },
      });
      expect(commands.indexOf(duck!)).toBeLessThan(commands.indexOf(sfxCmd!));
      expect([...commands].sort(compareAudioCommands)).toEqual(commands);
    });

    it('supports targeting ambient domain and omits duck when sting is suppressed by cooldown', () => {
      const director = new AudioDirector({ cooldownMs: { music_interrupt_sting: 500 } });
      const commands1 = director.schedule(makePlan(), 0);
      director.scheduleStingInto(commands1, 'music_interrupt_sting', {
        now: 0,
        duck: { target: 'ambient', duckLevel: 0.4, fadeMs: 100 },
      });
      expect(commands1.filter((c) => c.action === 'sting')).toHaveLength(1);
      expect(commands1.filter((c) => c.action === 'duck' && c.domain === 'ambient')).toHaveLength(1);

      // Suppressed by cooldown at t=200 -> neither sting nor duck appended.
      const commands2 = director.schedule(makePlan(), 200);
      director.scheduleStingInto(commands2, 'music_interrupt_sting', {
        now: 200,
        duck: { target: 'ambient', duckLevel: 0.4, fadeMs: 100 },
      });
      expect(commands2.filter((c) => c.action === 'sting')).toHaveLength(0);
      expect(commands2.filter((c) => c.action === 'duck')).toHaveLength(0);
    });

    it('degrades safely with a ScheduleWarning on non-finite or out-of-range duckLevel/fadeMs without dropping the sting', () => {
      const warnings: { field: string; message: string }[] = [];
      const director = new AudioDirector({ onWarn: (w) => warnings.push(w) });

      const cmds1 = director.schedule(makePlan(), 0);
      director.scheduleStingInto(cmds1, 'music_break_sting', {
        duck: { duckLevel: Number.NaN, fadeMs: 100 },
      });
      expect(cmds1.filter((c) => c.action === 'sting')).toHaveLength(1);
      expect(cmds1.filter((c) => c.action === 'duck')).toHaveLength(0);
      expect(warnings.some((w) => w.field === 'sting.duck.duckLevel')).toBe(true);

      const cmds2 = director.schedule(makePlan(), 1000);
      director.scheduleStingInto(cmds2, 'music_break_sting', {
        duck: { duckLevel: 0.5, fadeMs: Number.POSITIVE_INFINITY },
      });
      expect(cmds2.filter((c) => c.action === 'sting')).toHaveLength(1);
      expect(cmds2.filter((c) => c.action === 'duck')).toHaveLength(0);
      expect(warnings.some((w) => w.field === 'sting.duck.fadeMs')).toBe(true);

      const direct = director.scheduleSting('music_break_sting', {
        duck: { target: 'bogus' as unknown as 'music', duckLevel: 0.5, fadeMs: 100 },
      });
      expect(direct).toBeDefined();
      expect(direct!.params.duck).toBeUndefined();
      expect(warnings.some((w) => w.field === 'sting.duck.target')).toBe(true);
    });

    it('coalesces timing: 0 duck commands on the same domain so a shallower sting never overwrites a deeper duck (F-a538a9b6)', () => {
      const director = new AudioDirector();

      // Case 1: voice->music (priority 100, duckLevel 0.4, fadeMs 300) + shallower sting (priority 50, duckLevel 0.8, fadeMs 120)
      const shallowVoice = director.schedule(
        makePlan({
          speaker: { entityId: 'npc', voiceId: 'v1', emotion: 'calm', speed: 1, text: 'Listen.' },
        }),
        0,
      );
      director.scheduleStingInto(shallowVoice, 'music_soft_sting', {
        duck: { duckLevel: 0.8, fadeMs: 120 },
      });
      const voiceMusicDucks = shallowVoice.filter((c) => c.action === 'duck' && c.domain === 'music');
      expect(voiceMusicDucks).toHaveLength(1);
      expect(voiceMusicDucks[0].priority).toBe(DEFAULT_DOMAIN_PRIORITIES.voice);
      expect(voiceMusicDucks[0].params).toEqual({ duckLevel: 0.4, fadeMs: 300 });

      // Case 2: voice->music (priority 100, duckLevel 0.4, fadeMs 300) + deeper sting (priority 50, duckLevel 0.35, fadeMs 120)
      const deeperVoice = director.schedule(
        makePlan({
          speaker: { entityId: 'npc', voiceId: 'v1', emotion: 'calm', speed: 1, text: 'Break!' },
        }),
        0,
      );
      director.scheduleStingInto(deeperVoice, 'music_break_sting', {
        duck: { duckLevel: 0.35, fadeMs: 120 },
      });
      const deeperDucks = deeperVoice.filter((c) => c.action === 'duck' && c.domain === 'music');
      expect(deeperDucks).toHaveLength(1);
      expect(deeperDucks[0].priority).toBe(DEFAULT_DOMAIN_PRIORITIES.voice);
      expect(deeperDucks[0].params).toEqual({ duckLevel: 0.35, fadeMs: 120, reason: 'sting' });

      // Case 3: sfx->ambient (priority 75, duckLevel 0.6, fadeMs 150) + shallower ambient sting (priority 50, duckLevel 0.85, fadeMs 90)
      const sfxAmbient = director.schedule(
        makePlan({ sfx: [{ effectId: 'boom', timing: 'immediate', intensity: 0.9 }] }),
        0,
      );
      director.scheduleStingInto(sfxAmbient, 'ambient_sting', {
        duck: { target: 'ambient', duckLevel: 0.85, fadeMs: 90 },
      });
      const ambientDucks = sfxAmbient.filter((c) => c.action === 'duck' && c.domain === 'ambient');
      expect(ambientDucks).toHaveLength(1);
      expect(ambientDucks[0].priority).toBe(DEFAULT_DOMAIN_PRIORITIES.sfx);
      expect(ambientDucks[0].params).toEqual({ duckLevel: 0.6, fadeMs: 150 });

      // Case 4: equal duckLevel with higher sting priority adopts sting priority + fadeMs (mirrors buildDuckingCommands)
      const tieCommands: AudioCommand[] = [
        {
          domain: 'music',
          action: 'duck',
          resourceId: '__all__',
          priority: 50,
          timing: 0,
          params: { duckLevel: 0.4, fadeMs: 300 },
        },
      ];
      director.scheduleStingInto(tieCommands, 'music_tie_sting', {
        priority: 90,
        duck: { duckLevel: 0.4, fadeMs: 100 },
      });
      const tieDucks = tieCommands.filter((c) => c.action === 'duck' && c.domain === 'music');
      expect(tieDucks).toHaveLength(1);
      expect(tieDucks[0].priority).toBe(90);
      expect(tieDucks[0].params).toEqual({ duckLevel: 0.4, fadeMs: 100, reason: 'sting' });

      // Ordering contract preserved after merge
      expect([...shallowVoice].sort(compareAudioCommands)).toEqual(shallowVoice);
      expect([...deeperVoice].sort(compareAudioCommands)).toEqual(deeperVoice);
      expect([...sfxAmbient].sort(compareAudioCommands)).toEqual(sfxAmbient);
      expect([...tieCommands].sort(compareAudioCommands)).toEqual(tieCommands);
    });
  });
});
