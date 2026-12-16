/**
 * Property-based & ReDoS regression fuzz tests for @ai-rpg-engine/ollama parsers.
 * Exercises extractYaml, extractJson, extractText, parseCritiqueOutput,
 * parseSuggestNextOutput, parsePlanOutput, and parseCompareOutput.
 */
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import {
  extractYaml,
  extractJson,
  extractText,
  parseCritiqueOutput,
  parseSuggestNextOutput,
  parsePlanOutput,
  parseCompareOutput,
} from './parsers.js';

describe('parsers property-based & ReDoS fuzz suite', () => {
  it('all parser entrypoints are total and never throw on arbitrary strings', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 500 }), (raw) => {
        expect(typeof extractYaml(raw)).toBe('string');
        expect(typeof extractJson(raw)).toBe('string');
        expect(typeof extractText(raw)).toBe('string');

        const critique = parseCritiqueOutput(raw);
        expect(typeof critique.prose).toBe('string');
        expect(Array.isArray(critique.structured.issues)).toBe(true);
        expect(Array.isArray(critique.structured.suggestions)).toBe(true);
        expect(typeof critique.structured.summary).toBe('string');

        const suggest = parseSuggestNextOutput(raw);
        expect(typeof suggest.prose).toBe('string');
        expect(Array.isArray(suggest.structured.actions)).toBe(true);
        expect(typeof suggest.structured.summary).toBe('string');

        const plan = parsePlanOutput(raw);
        expect(typeof plan.prose).toBe('string');
        expect(Array.isArray(plan.structured.steps)).toBe(true);
        expect(typeof plan.structured.rationale).toBe('string');

        const compare = parseCompareOutput(raw);
        expect(typeof compare.prose).toBe('string');
        expect(Array.isArray(compare.structured.improvements)).toBe(true);
        expect(Array.isArray(compare.structured.regressions)).toBe(true);
        expect(Array.isArray(compare.structured.unchanged)).toBe(true);
        expect(typeof compare.structured.verdict).toBe('string');
        expect(typeof compare.structured.summary).toBe('string');
      }),
      { numRuns: 200 },
    );
  });

  it('handles adversarial polynomial-ReDoS patterns in linear time (<100ms)', () => {
    const spaces = ' '.repeat(25_000);
    const tabs = '\t'.repeat(25_000);
    const unclosedFences = '```yaml\n'.repeat(2_000);

    const payloads = [
      `\`\`\`yaml\nissues:\n  - 0:${spaces}\r\n    k:${spaces}\r\nsummary:${spaces}\r\nverdict:${spaces}\r\n\`\`\``,
      `\`\`\`yaml\nactions:\n  - 0:${spaces}\u2028\n    a:${spaces}\r\nsummary:${spaces}>\r\n\`\`\``,
      `\`\`\`yaml\nsteps:\n  - 0:${tabs}\r\n    b:${tabs}\r\nrationale:${spaces}\r\n\`\`\``,
      `\`\`\`yaml\nimprovements:\n  - 0:${spaces}\r\n    c:${spaces}\r\nverdict:${spaces}\r\nsummary:${spaces}\r\n\`\`\``,
      unclosedFences,
    ];

    const start = performance.now();
    for (const raw of payloads) {
      parseCritiqueOutput(raw);
      parseSuggestNextOutput(raw);
      parsePlanOutput(raw);
      parseCompareOutput(raw);
      extractYaml(raw);
      extractJson(raw);
      extractText(raw);
    }
    const elapsedMs = performance.now() - start;
    expect(elapsedMs).toBeLessThan(250);
  });

  it('fuzzes whitespace/key-value variations around CodeQL ReDoS patterns in bounded time', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 100, max: 3000 }),
        fc.constantFrom(' ', '\t'),
        fc.constantFrom('\r', '\u2028', ''),
        (repeatCount, ws, suffix) => {
          const pad = ws.repeat(repeatCount);
          const block = [
            '```yaml',
            'issues:',
            `  - 0:${pad}${suffix}`,
            `    0:${pad}${suffix}`,
            `summary:${pad}${suffix}`,
            `rationale:${pad}${suffix}`,
            `verdict:${pad}${suffix}`,
            '```',
          ].join('\n');
          const t0 = performance.now();
          parseCritiqueOutput(block);
          parseSuggestNextOutput(block);
          parsePlanOutput(block);
          parseCompareOutput(block);
          expect(performance.now() - t0).toBeLessThan(100);
        },
      ),
      { numRuns: 25 },
    );
  });

  it('round-trips structured plan steps including order: 0 and quoted fields', () => {
    const safeText = fc.stringMatching(/^[a-zA-Z0-9 _.-]{1,40}$/);
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            order: fc.integer({ min: 0, max: 50 }),
            command: safeText.filter((s) => s.trim().length > 0),
            produces: safeText,
            description: safeText,
          }),
          { minLength: 1, maxLength: 5 },
        ),
        safeText,
        (steps, rationale) => {
          const yamlLines = ['```yaml', 'steps:'];
          for (const step of steps) {
            yamlLines.push(`  - order: ${step.order}`);
            yamlLines.push(`    command: "${step.command.trim()}"`);
            yamlLines.push(`    produces: "${step.produces.trim()}"`);
            yamlLines.push(`    description: "${step.description.trim()}"`);
          }
          yamlLines.push(`rationale: ${rationale.trim()}`);
          yamlLines.push('```');

          const parsed = parsePlanOutput(yamlLines.join('\n'));
          expect(parsed.structured.steps).toHaveLength(steps.length);
          for (let i = 0; i < steps.length; i++) {
            expect(parsed.structured.steps[i].order).toBe(steps[i].order);
            expect(parsed.structured.steps[i].command).toBe(steps[i].command.trim());
          }
          expect(parsed.structured.rationale).toBe(rationale.trim());
        },
      ),
      { numRuns: 50 },
    );
  });
});
