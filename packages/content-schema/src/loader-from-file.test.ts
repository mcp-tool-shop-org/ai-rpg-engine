import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { loadContentFromFile } from './loader-node.js';

// CA-DX-01: loadContentFromFile reads a JSON file from local disk, parses it
// (guarding malformed JSON with a STRUCTURED error in the LoadResult shape — never
// a raw throw), and runs it through loadContent + validateGameContent. Deterministic,
// local fs only (no network, no clock, no RNG).

describe('loadContentFromFile', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rpg-loadfile-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function writePack(name: string, contents: string): string {
    const p = path.join(tmpDir, name);
    fs.writeFileSync(p, contents, 'utf-8');
    return p;
  }

  it('loads a valid content pack from a JSON file', () => {
    const pack = {
      entities: [
        { id: 'player', type: 'player', name: 'Wanderer' },
        { id: 'goblin', type: 'enemy', name: 'Goblin', baseResources: { hp: 10 } },
      ],
      zones: [{ id: 'cave', name: 'Cave', neighbors: [] }],
    };
    const file = writePack('good.json', JSON.stringify(pack));

    const r = loadContentFromFile(file);
    expect(r.ok).toBe(true);
    expect(r.errors).toHaveLength(0);
    expect(r.summary).toContain('2 entities');
    expect(r.summary).toContain('1 zones');
  });

  it('reports a structured error (no raw throw) when the JSON is malformed', () => {
    const file = writePack('broken.json', '{ "entities": [  ');

    let r!: ReturnType<typeof loadContentFromFile>;
    expect(() => {
      r = loadContentFromFile(file);
    }).not.toThrow();
    expect(r.ok).toBe(false);
    // The error must name the file boundary, carry a parse hint, and NOT be a raw stack.
    const parseErr = r.errors.find((e) => e.path === 'file');
    expect(parseErr).toBeDefined();
    expect(parseErr!.message.toLowerCase()).toContain('json');
  });

  it('reports a structured error (no raw throw) when the file does not exist', () => {
    const file = path.join(tmpDir, 'does-not-exist.json');

    let r!: ReturnType<typeof loadContentFromFile>;
    expect(() => {
      r = loadContentFromFile(file);
    }).not.toThrow();
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.path === 'file')).toBe(true);
  });

  it('surfaces schema validation errors from the loaded pack', () => {
    // entity with an empty id is structurally invalid.
    const file = writePack('bad-schema.json', JSON.stringify({ entities: [{ id: '', type: 'x', name: 'Y' }] }));

    const r = loadContentFromFile(file);
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.path.includes('id'))).toBe(true);
  });

  it('surfaces cross-reference (validateGameContent) errors — bad startingStatuses', () => {
    // A pack that is structurally fine but references a status that the pack's own
    // status registry does not define. validateGameContent derives the registry from
    // pack.statuses, so the dangling reference must be reported as an error.
    const pack = {
      entities: [{ id: 'hero', type: 'player', name: 'Hero', startingStatuses: ['ghost-buff'] }],
      statuses: [{ id: 'real-buff', name: 'Real Buff', tags: ['buff'], stacking: 'refresh' }],
    };
    const file = writePack('bad-ref.json', JSON.stringify(pack));

    const r = loadContentFromFile(file);
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.message.includes('ghost-buff'))).toBe(true);
  });

  it('returns advisories separately from errors (does not flip ok)', () => {
    // One-way passage is an ADVISORY, not an error (CA-01) — the pack still loads ok.
    const pack = {
      zones: [
        { id: 'a', name: 'A', neighbors: ['b'] },
        { id: 'b', name: 'B', neighbors: [] },
      ],
    };
    const file = writePack('advisory.json', JSON.stringify(pack));

    const r = loadContentFromFile(file);
    expect(r.ok).toBe(true);
    expect(r.advisories.length).toBeGreaterThan(0);
    expect(r.advisories.some((a) => a.message.includes('one-way'))).toBe(true);
  });

  it('refuses a dangling inventory itemId derived from pack.items (file path)', () => {
    const pack = {
      items: [{ id: 'chapel-lantern' }],
      entities: [{ id: 'p', type: 'player', name: 'P', inventory: ['torch'] }],
    };
    const file = writePack('dangling-item.json', JSON.stringify(pack));
    const r = loadContentFromFile(file);
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.message.includes('"torch"'))).toBe(true);
  });

  it('reports abilities:[null] as a structured error, never a TypeError', () => {
    const file = writePack('null-ability.json', JSON.stringify({ abilities: [null] }));
    let r!: ReturnType<typeof loadContentFromFile>;
    expect(() => {
      r = loadContentFromFile(file);
    }).not.toThrow();
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.path.includes('abilities'))).toBe(true);
  });

  it('is deterministic — same file yields byte-identical result twice', () => {
    const pack = {
      entities: [{ id: 'p', type: 'player', name: 'P' }],
      zones: [{ id: 'z', name: 'Z', neighbors: [] }],
    };
    const file = writePack('determinism.json', JSON.stringify(pack));

    const a = loadContentFromFile(file);
    const b = loadContentFromFile(file);
    expect(JSON.stringify(a.errors)).toBe(JSON.stringify(b.errors));
    expect(JSON.stringify(a.advisories)).toBe(JSON.stringify(b.advisories));
    expect(a.summary).toBe(b.summary);
  });

  it('F-4dd861cb: rejects non-regular files (directories) and oversized files via lstatSync', () => {
    const dirResult = loadContentFromFile(tmpDir);
    expect(dirResult.ok).toBe(false);
    expect(dirResult.errors.some((e) => e.path === 'file' && e.message.includes('not a regular file'))).toBe(true);

    const file = writePack('big.json', JSON.stringify({ zones: [{ id: 'z', name: 'Z' }] }));
    const tooBig = loadContentFromFile(file, { maxBytes: 10 });
    expect(tooBig.ok).toBe(false);
    expect(tooBig.errors.some((e) => e.path === 'file' && e.message.includes('exceeds maximum allowed file size'))).toBe(true);
  });

  it('F-8213f39e: forwards structural dialogue advisories in loadContentFromFile', () => {
    const file = writePack(
      'orphan-dialogue.json',
      JSON.stringify({
        entities: [{ id: 'npc', type: 'npc', name: 'NPC' }],
        dialogues: [
          {
            id: 'd1',
            speakers: ['npc'],
            entryNodeId: 'start',
            nodes: {
              start: { id: 'start', text: 'Hi.' },
              orphan: { id: 'orphan', text: 'Lost.' },
            },
          },
        ],
      }),
    );
    const r = loadContentFromFile(file);
    expect(r.ok).toBe(true);
    expect(r.advisories.some((a) => a.message.includes('unreachable'))).toBe(true);
  });

  it('F-2ba531fe: rejects invalid options.maxBytes (NaN, <= 0, Infinity) with a structured boundary error', () => {
    const file = writePack('valid.json', JSON.stringify({ zones: [{ id: 'z', name: 'Z' }] }));
    for (const badMax of [Number.NaN, 0, -100, Number.POSITIVE_INFINITY]) {
      const r = loadContentFromFile(file, { maxBytes: badMax });
      expect(r.ok).toBe(false);
      expect(r.errors.some((e) => e.path === 'options.maxBytes' && e.message.includes('positive finite number'))).toBe(true);
    }
  });

  it('F-3603ce56: returns a structured boundary error (never TypeError) when options is null or non-object', () => {
    const file = writePack('valid.json', JSON.stringify({ zones: [{ id: 'z', name: 'Z' }] }));
    for (const badOpts of [null, 42, 'bad', []]) {
      let r!: ReturnType<typeof loadContentFromFile>;
      expect(() => {
        r = loadContentFromFile(file, badOpts as unknown as Parameters<typeof loadContentFromFile>[1]);
      }).not.toThrow();
      expect(r.ok).toBe(false);
      expect(r.errors.some((e) => e.path === 'options')).toBe(true);
    }
  });

  it('F-71e9625a: oversized-file error hints options.maxBytes and sanitizes control/ANSI characters in filePath and reasons', () => {
    const file = writePack('big-hint.json', JSON.stringify({ zones: [{ id: 'z', name: 'Z' }] }));
    const tooBig = loadContentFromFile(file, { maxBytes: 10 });
    expect(tooBig.ok).toBe(false);
    expect(tooBig.errors[0].message).toContain('exceeds maximum allowed file size');
    expect(tooBig.errors[0].message).toContain('options.maxBytes');

    const badPath = path.join(tmpDir, 'missing\x1b[31m\npack.json');
    const missing = loadContentFromFile(badPath);
    expect(missing.ok).toBe(false);
    expect(missing.errors[0].message).not.toContain('\x1b');
    expect(missing.errors[0].message).not.toContain('\n');
    expect(missing.errors[0].message).toContain('missing\\x1b[31m\\npack.json');
    expect(missing.summary).not.toContain('\x1b');
    expect(missing.summary).not.toContain('\n');
  });

  it('F-d738389c: singularizes "(1 error)" vs plural "(N errors)" in loadContentFromFile summary', () => {
    const singleFile = writePack('single-err.json', JSON.stringify({ verbs: [{ id: 'a' }, { id: 'a' }] }));
    const singleRes = loadContentFromFile(singleFile);
    expect(singleRes.ok).toBe(false);
    expect(singleRes.errors).toHaveLength(1);
    expect(singleRes.summary).toContain('Content invalid (1 error):');

    const pluralFile = writePack('plural-err.json', JSON.stringify({ verbs: [{ id: 'a' }, { id: 'a' }, { id: 'a' }] }));
    const pluralRes = loadContentFromFile(pluralFile);
    expect(pluralRes.ok).toBe(false);
    expect(pluralRes.errors).toHaveLength(2);
    expect(pluralRes.summary).toContain('Content invalid (2 errors):');
  });
});
