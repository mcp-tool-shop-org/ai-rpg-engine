import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { sha256Hex } from './sha256.js';

describe('pure-JS FIPS 180-4 sha256Hex parity against node:crypto', () => {
  it('matches node:crypto createHash("sha256") byte-for-byte across ASCII, block boundaries, CJK, accents, and emoji surrogates', () => {
    const vectors = [
      '',
      'abc',
      'a'.repeat(55),
      'a'.repeat(56),
      'a'.repeat(63),
      'a'.repeat(64),
      'a'.repeat(65),
      'a'.repeat(128),
      'a'.repeat(1000),
      'Brother Aldric — "The Chapel Threshold" (é, ü, ñ, ß)',
      '日本語テキスト・中文测试・हिन्दी・العربية',
      'Surrogate pairs: 🗡️🛡️🎲🧪🔥✨',
      JSON.stringify({ zone: 'chapel-nave', flags: { lantern_lit: true }, hp: 12 }),
    ];

    for (const v of vectors) {
      const expected = createHash('sha256').update(v, 'utf8').digest('hex');
      expect(sha256Hex(v), `vector length=${v.length}`).toBe(expected);
    }
  });
});
