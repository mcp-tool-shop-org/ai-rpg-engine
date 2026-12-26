import { describe, it, expect } from 'vitest';
import { validateNarrationPlan, isValidNarrationPlan } from './validate.js';

describe('validateNarrationPlan', () => {
  const validPlan = {
    sceneText: 'You step into a dimly lit chapel.',
    tone: 'dread',
    urgency: 'normal',
    sfx: [{ effectId: 'ui_whoosh', timing: 'immediate', intensity: 0.5 }],
    ambientLayers: [{ layerId: 'ambient_drone', action: 'start', volume: 0.3, fadeMs: 1000 }],
    uiEffects: [],
    interruptibility: 'free',
  };

  it('should accept a valid plan', () => {
    const errors = validateNarrationPlan(validPlan);
    expect(errors).toHaveLength(0);
    expect(isValidNarrationPlan(validPlan)).toBe(true);
  });

  it('should reject non-object', () => {
    expect(validateNarrationPlan(null)).toHaveLength(1);
    expect(validateNarrationPlan('string')).toHaveLength(1);
  });

  it('should reject empty sceneText', () => {
    const errors = validateNarrationPlan({ ...validPlan, sceneText: '' });
    expect(errors.some((e) => e.field === 'sceneText')).toBe(true);
  });

  it('should reject whitespace-only sceneText (F-3542b7a7)', () => {
    const errors = validateNarrationPlan({ ...validPlan, sceneText: '   \t\n  ' });
    expect(errors.some((e) => e.field === 'sceneText')).toBe(true);
    expect(isValidNarrationPlan({ ...validPlan, sceneText: '   ' })).toBe(false);
  });

  it('should reject invalid tone', () => {
    const errors = validateNarrationPlan({ ...validPlan, tone: 'invalid' });
    expect(errors.some((e) => e.field === 'tone')).toBe(true);
  });

  it('should reject invalid sfx timing', () => {
    const errors = validateNarrationPlan({
      ...validPlan,
      sfx: [{ effectId: 'x', timing: 'invalid', intensity: 0.5 }],
    });
    expect(errors.some((e) => e.field.includes('timing'))).toBe(true);
  });

  it('should reject sfx intensity out of range', () => {
    const errors = validateNarrationPlan({
      ...validPlan,
      sfx: [{ effectId: 'x', timing: 'immediate', intensity: 1.5 }],
    });
    expect(errors.some((e) => e.field.includes('intensity'))).toBe(true);
  });

  // F-629fd699: ambientLayers/uiEffects were only checked for array-ness, not
  // element shape, and the optional single-object fields (speaker, musicCue,
  // voiceProfile) were never validated at all. audio-director's director.ts
  // documents validateNarrationPlan as the full guard for its untrusted-input
  // boundary — a malformed element here used to pass validation cleanly and
  // flow through as undefined fields instead of being rejected.
  describe('element-level shape (F-629fd699)', () => {
    it('rejects an ambientLayers entry missing layerId/volume/fadeMs', () => {
      const errors = validateNarrationPlan({
        ...validPlan,
        ambientLayers: [{}],
      });
      expect(errors.some((e) => e.field === 'ambientLayers[0].layerId')).toBe(true);
      expect(errors.some((e) => e.field === 'ambientLayers[0].volume')).toBe(true);
      expect(errors.some((e) => e.field === 'ambientLayers[0].fadeMs')).toBe(true);
    });

    it('rejects an ambientLayers entry with an invalid action', () => {
      const errors = validateNarrationPlan({
        ...validPlan,
        ambientLayers: [{ layerId: 'drone', action: 'nonsense', volume: 0.5, fadeMs: 500 }],
      });
      expect(errors.some((e) => e.field === 'ambientLayers[0].action')).toBe(true);
    });

    it('accepts a well-formed ambientLayers entry', () => {
      const errors = validateNarrationPlan({
        ...validPlan,
        ambientLayers: [{ layerId: 'drone', action: 'crossfade', volume: 0.5, fadeMs: 500 }],
      });
      expect(errors).toHaveLength(0);
    });

    it('rejects a uiEffects entry with an invalid type or missing durationMs', () => {
      const errors = validateNarrationPlan({
        ...validPlan,
        uiEffects: [{ type: 'not-a-type' }],
      });
      expect(errors.some((e) => e.field === 'uiEffects[0].type')).toBe(true);
      expect(errors.some((e) => e.field === 'uiEffects[0].durationMs')).toBe(true);
    });

    it('rejects a uiEffects entry whose optional color is not a string', () => {
      const errors = validateNarrationPlan({
        ...validPlan,
        uiEffects: [{ type: 'flash', durationMs: 200, color: 42 }],
      });
      expect(errors.some((e) => e.field === 'uiEffects[0].color')).toBe(true);
    });

    it('accepts a well-formed uiEffects entry', () => {
      const errors = validateNarrationPlan({
        ...validPlan,
        uiEffects: [{ type: 'shake', durationMs: 300 }],
      });
      expect(errors).toHaveLength(0);
    });

    it('does not require speaker/musicCue/voiceProfile — absent is valid', () => {
      const errors = validateNarrationPlan(validPlan);
      expect(errors).toHaveLength(0);
    });

    it('rejects a malformed speaker when present', () => {
      const errors = validateNarrationPlan({
        ...validPlan,
        speaker: { entityId: 'narrator' }, // missing voiceId/emotion/speed/text
      });
      expect(errors.some((e) => e.field === 'speaker.voiceId')).toBe(true);
      expect(errors.some((e) => e.field === 'speaker.emotion')).toBe(true);
      expect(errors.some((e) => e.field === 'speaker.speed')).toBe(true);
      expect(errors.some((e) => e.field === 'speaker.text')).toBe(true);
    });

    it('accepts a well-formed speaker', () => {
      const errors = validateNarrationPlan({
        ...validPlan,
        speaker: { entityId: 'narrator', voiceId: 'v1', emotion: 'calm', speed: 1, text: 'Hello.' },
      });
      expect(errors).toHaveLength(0);
    });

    it('rejects a malformed musicCue when present', () => {
      const errors = validateNarrationPlan({
        ...validPlan,
        musicCue: { action: 'not-an-action', fadeMs: 'soon' },
      });
      expect(errors.some((e) => e.field === 'musicCue.action')).toBe(true);
      expect(errors.some((e) => e.field === 'musicCue.fadeMs')).toBe(true);
    });

    it('accepts a well-formed musicCue', () => {
      const errors = validateNarrationPlan({
        ...validPlan,
        musicCue: { action: 'intensify', fadeMs: 1000 },
      });
      expect(errors).toHaveLength(0);
    });

    it('rejects a malformed voiceProfile when present', () => {
      const errors = validateNarrationPlan({
        ...validPlan,
        voiceProfile: { voiceId: 'v1', preset: 'not-a-preset' }, // missing emotion/speed too
      });
      expect(errors.some((e) => e.field === 'voiceProfile.preset')).toBe(true);
      expect(errors.some((e) => e.field === 'voiceProfile.emotion')).toBe(true);
      expect(errors.some((e) => e.field === 'voiceProfile.speed')).toBe(true);
    });

    it('accepts a well-formed voiceProfile', () => {
      const errors = validateNarrationPlan({
        ...validPlan,
        voiceProfile: { voiceId: 'v1', preset: 'narrator', emotion: 'calm', speed: 1 },
      });
      expect(errors).toHaveLength(0);
    });

    // asides (TTS-pipeline expansion, wave-2 R4): optional string[], validated
    // the same "only checked when present" way as speaker/musicCue/voiceProfile.
    it('does not require asides — absent is valid', () => {
      const errors = validateNarrationPlan(validPlan);
      expect(errors).toHaveLength(0);
    });

    it('rejects a non-array asides when present', () => {
      const errors = validateNarrationPlan({ ...validPlan, asides: 'not an array' });
      expect(errors.some((e) => e.field === 'asides')).toBe(true);
    });

    it('rejects a non-string entry inside asides', () => {
      const errors = validateNarrationPlan({ ...validPlan, asides: ['fine', 42, 'also fine'] });
      expect(errors.some((e) => e.field === 'asides[1]')).toBe(true);
    });

    it('accepts a well-formed asides array, including empty', () => {
      expect(validateNarrationPlan({ ...validPlan, asides: [] })).toHaveLength(0);
      expect(
        validateNarrationPlan({ ...validPlan, asides: ['Mira edging toward the exit.', 'A friend of the faction.'] }),
      ).toHaveLength(0);
    });
  });

  // F-0363af9b: typeof === 'number' accepts NaN/Infinity; intensity: NaN used to
  // pass because NaN < 0 and NaN > 1 are both false. Number.isFinite on every
  // numeric field; reject negative duration/fade/volume. Must not throw.
  describe('non-finite / negative numerics (F-0363af9b)', () => {
    it('rejects intensity: NaN as a field error, isValidNarrationPlan false, no throw', () => {
      let errors: ReturnType<typeof validateNarrationPlan> = [];
      expect(() => {
        errors = validateNarrationPlan({
          ...validPlan,
          sfx: [{ effectId: 'x', timing: 'immediate', intensity: NaN }],
        });
      }).not.toThrow();
      expect(errors.some((e) => e.field === 'sfx[0].intensity')).toBe(true);
      expect(isValidNarrationPlan({
        ...validPlan,
        sfx: [{ effectId: 'x', timing: 'immediate', intensity: NaN }],
      })).toBe(false);
    });

    it('rejects durationMs: Infinity as a field error, isValidNarrationPlan false, no throw', () => {
      let errors: ReturnType<typeof validateNarrationPlan> = [];
      expect(() => {
        errors = validateNarrationPlan({
          ...validPlan,
          uiEffects: [{ type: 'flash', durationMs: Infinity }],
        });
      }).not.toThrow();
      expect(errors.some((e) => e.field === 'uiEffects[0].durationMs')).toBe(true);
      expect(isValidNarrationPlan({
        ...validPlan,
        uiEffects: [{ type: 'flash', durationMs: Infinity }],
      })).toBe(false);
    });

    it('rejects volume: -1 as a field error, isValidNarrationPlan false, no throw', () => {
      let errors: ReturnType<typeof validateNarrationPlan> = [];
      expect(() => {
        errors = validateNarrationPlan({
          ...validPlan,
          ambientLayers: [{ layerId: 'drone', action: 'start', volume: -1, fadeMs: 500 }],
        });
      }).not.toThrow();
      expect(errors.some((e) => e.field === 'ambientLayers[0].volume')).toBe(true);
      expect(isValidNarrationPlan({
        ...validPlan,
        ambientLayers: [{ layerId: 'drone', action: 'start', volume: -1, fadeMs: 500 }],
      })).toBe(false);
    });
  });

  describe('null/primitive sfx elements and array rejection (F-0a1719f3)', () => {
    it('rejects null, primitive, and array elements in sfx[] without throwing', () => {
      let errors: ReturnType<typeof validateNarrationPlan> = [];
      expect(() => {
        errors = validateNarrationPlan({
          ...validPlan,
          sfx: [null, 'boom', []],
        });
      }).not.toThrow();
      expect(errors.some((e) => e.field === 'sfx[0]')).toBe(true);
      expect(errors.some((e) => e.field === 'sfx[1]')).toBe(true);
      expect(errors.some((e) => e.field === 'sfx[2]')).toBe(true);
      expect(isValidNarrationPlan({ ...validPlan, sfx: [null] })).toBe(false);
    });

    it('rejects arrays at root, ambientLayers[i], uiEffects[i], speaker, musicCue, and voiceProfile', () => {
      expect(validateNarrationPlan([])).toEqual([
        { field: 'root', message: 'NarrationPlan must be an object' },
      ]);
      const errs = validateNarrationPlan({
        ...validPlan,
        ambientLayers: [[]],
        uiEffects: [[]],
        speaker: [],
        musicCue: [],
        voiceProfile: [],
      });
      expect(errs.some((e) => e.field === 'ambientLayers[0]')).toBe(true);
      expect(errs.some((e) => e.field === 'uiEffects[0]')).toBe(true);
      expect(errs.some((e) => e.field === 'speaker')).toBe(true);
      expect(errs.some((e) => e.field === 'musicCue')).toBe(true);
      expect(errs.some((e) => e.field === 'voiceProfile')).toBe(true);
    });
  });

  describe('positive finite speed validation (F-d0fa9732)', () => {
    it('rejects 0, negative, and non-finite speaker.speed and voiceProfile.speed', () => {
      for (const badSpeed of [0, -0.5, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        const speakerErrs = validateNarrationPlan({
          ...validPlan,
          speaker: { entityId: 'npc', voiceId: 'v1', emotion: 'calm', speed: badSpeed, text: 'Hi.' },
        });
        expect(speakerErrs).toContainEqual({
          field: 'speaker.speed',
          message: 'speed must be a positive finite number',
        });

        const profileErrs = validateNarrationPlan({
          ...validPlan,
          voiceProfile: { voiceId: 'v1', preset: 'narrator', emotion: 'calm', speed: badSpeed },
        });
        expect(profileErrs).toContainEqual({
          field: 'voiceProfile.speed',
          message: 'speed must be a positive finite number',
        });
      }

      // Positive finite speeds remain valid
      expect(
        validateNarrationPlan({
          ...validPlan,
          speaker: { entityId: 'npc', voiceId: 'v1', emotion: 'calm', speed: 0.25, text: 'Slow.' },
          voiceProfile: { voiceId: 'v1', preset: 'narrator', emotion: 'calm', speed: 1.5 },
        }),
      ).toEqual([]);
    });
  });
});
