// Player-facing rumor presentation. The sim record stays the raw Rumor.

import type { Rumor, RumorStatus, RumorStance } from './types.js';

export type FormatRumorOptions = {
  /** Map an entity id in the claim (subject, source, numbered tokens) to a spoken name. */
  resolveName?: (entityId: string) => string;
};

export type PlayerRumorView = {
  spoken: string;
  status: RumorStatus;
  confidencePct: number;
  charge: number;
  factions: string[];
  hops: number;
  mutated: boolean;
};

const SMALL_QTY: Record<number, string> = {
  0: 'zero',
  1: 'one',
  2: 'two',
  3: 'three',
  4: 'four',
  5: 'five',
  6: 'six',
  7: 'seven',
  8: 'eight',
  9: 'nine',
  10: 'ten',
  11: 'eleven',
  12: 'twelve',
};

function quantity(n: number): string {
  return SMALL_QTY[n] ?? String(n);
}

/** `merchant_1` → `merchant`, `town_guard` → `town guard`, `faction:npc:iron-guard-1` → `iron guard`. */
function humanizeId(id: string): string {
  const base = id.includes(':') ? id.slice(id.lastIndexOf(':') + 1) : id;
  return base
    .split(/[_\-\s]+/)
    .filter(Boolean)
    .join(' ')
    .replace(/ \d+$/, '')
    .trim();
}

function replaceWholeIdToken(text: string, id: string, replacement: string): string | null {
  if (id.length === 0) return null;
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?<![A-Za-z0-9_:-])${escaped}(?![A-Za-z0-9_:-])`, 'g');
  if (!re.test(text)) return null;
  return text.replace(re, () => replacement);
}

function rewriteIds(claim: string, rumor: Rumor, resolveName: (id: string) => string): string {
  const ids = new Set<string>([rumor.subject, rumor.sourceId, ...rumor.spreadPath]);
  const tokenRe = /[A-Za-z][A-Za-z0-9_-]*(?::[A-Za-z0-9_-]+)*/g;
  const found = claim.match(tokenRe) ?? [];
  for (const token of found) {
    if (/[_-]\d+$/.test(token) || token.includes(':') || ids.has(token)) ids.add(token);
  }
  let text = claim;
  const sorted = [...ids].sort((a, b) => b.length - a.length);
  for (const id of sorted) {
    const name = resolveName(id);
    if (!name || name === id) continue;
    const replaced = replaceWholeIdToken(text, id, name);
    if (replaced !== null) text = replaced;
  }
  return text;
}

function isMutated(rumor: Rumor): boolean {
  return rumor.mutationCount > 0 || !Object.is(rumor.value, rumor.originalValue);
}

const INDEX_LABEL_BEFORE_NUM =
  /(?:\b(?:day|turn|tick|room|floor|level|tier|act|chapter|stage|ward|gate|district|sector|zone|block|cell|rank|grade|mark|phase|round|wave|year|hour|minute|second|no)\.?|#)\s*$/i;

const TAIL_BOUNDARY_WORDS =
  'in|at|on|by|near|from|with|for|of|to|under|over|into|inside|outside|before|after|during|behind|beside|between|through|across|around|against|without|within|and|or|but|while|when|where|that|which|who|whom|whose';

const KILLED_OBJECT_RE = new RegExp(
  `\\bkilled\\b(\\s+)(?:(?:a|an|the)\\s+)?([A-Za-z][A-Za-z'-]*(?:\\s+[A-Za-z][A-Za-z'-]*)*?)(\\s+(?:${TAIL_BOUNDARY_WORDS})\\b.*|[.,!?;:]+.*|$)`,
  'i',
);

const QUANTITY_NOUN_PHRASE_RE = new RegExp(
  `^(\\s+)((?!(?:${TAIL_BOUNDARY_WORDS})\\b)[A-Za-z][A-Za-z'-]*(?:\\s+[A-Za-z][A-Za-z'-]*)*?)(?=\\s+(?:${TAIL_BOUNDARY_WORDS})\\b|[.,!?;:]+|$)`,
  'i',
);

const UNCOUNTABLE_NOUNS = new Set([
  'damage',
  'gold',
  'silver',
  'copper',
  'mana',
  'hp',
  'xp',
  'stamina',
  'health',
  'armor',
  'armour',
  'food',
  'water',
  'ammo',
  'loot',
  'blood',
  'iron',
  'wood',
  'stone',
  'steel',
  'fuel',
  'cargo',
  'reputation',
  'news',
  'chaos',
  'debris',
  'series',
  'species',
  'sheep',
  'deer',
  'fish',
  'elk',
]);

const IRREGULAR_PLURAL_TO_SINGULAR: Record<string, string> = {
  wolves: 'wolf',
  thieves: 'thief',
  knives: 'knife',
  wives: 'wife',
  lives: 'life',
  leaves: 'leaf',
  loaves: 'loaf',
  halves: 'half',
  calves: 'calf',
  shelves: 'shelf',
  selves: 'self',
  sheaves: 'sheaf',
  staves: 'staff',
  dwarves: 'dwarf',
  elves: 'elf',
  men: 'man',
  women: 'woman',
  children: 'child',
  people: 'person',
  mice: 'mouse',
  geese: 'goose',
  teeth: 'tooth',
  feet: 'foot',
  oxen: 'ox',
  heroes: 'hero',
};

const IRREGULAR_SINGULAR_TO_PLURAL: Record<string, string> = {
  wolf: 'wolves',
  thief: 'thieves',
  knife: 'knives',
  wife: 'wives',
  life: 'lives',
  leaf: 'leaves',
  loaf: 'loaves',
  half: 'halves',
  calf: 'calves',
  shelf: 'shelves',
  self: 'selves',
  sheaf: 'sheaves',
  dwarf: 'dwarves',
  elf: 'elves',
  man: 'men',
  woman: 'women',
  child: 'children',
  person: 'people',
  mouse: 'mice',
  goose: 'geese',
  tooth: 'teeth',
  foot: 'feet',
  ox: 'oxen',
  hero: 'heroes',
};

function matchWordCase(source: string, replacement: string): string {
  if (source === source.toUpperCase() && source !== source.toLowerCase()) {
    return replacement.toUpperCase();
  }
  const first = source.charAt(0);
  if (first === first.toUpperCase() && first !== first.toLowerCase()) {
    return replacement.charAt(0).toUpperCase() + replacement.slice(1);
  }
  return replacement;
}

function singularizeNoun(word: string): string {
  if (word.length <= 2) return word;
  if (word.includes('-')) {
    const idx = word.lastIndexOf('-');
    return `${word.slice(0, idx + 1)}${singularizeNoun(word.slice(idx + 1))}`;
  }
  const lower = word.toLowerCase();
  if (UNCOUNTABLE_NOUNS.has(lower)) return word;
  if (Object.hasOwn(IRREGULAR_PLURAL_TO_SINGULAR, lower)) {
    return matchWordCase(word, IRREGULAR_PLURAL_TO_SINGULAR[lower]!);
  }
  if (Object.hasOwn(IRREGULAR_SINGULAR_TO_PLURAL, lower)) {
    return word;
  }
  if (lower.endsWith('ss') || lower.endsWith('us') || lower.endsWith('is')) {
    return word;
  }
  if (lower.endsWith('ies') && word.length > 3) {
    return `${word.slice(0, -3)}y`;
  }
  if (/(?:ches|shes|xes|zes|ses)$/i.test(word) && word.length > 4) {
    return word.slice(0, -2);
  }
  if (lower.endsWith('s')) {
    return word.slice(0, -1);
  }
  return word;
}

function pluralizeNoun(word: string): string {
  if (word.length === 0) return word;
  if (word.includes('-')) {
    const idx = word.lastIndexOf('-');
    return `${word.slice(0, idx + 1)}${pluralizeNoun(word.slice(idx + 1))}`;
  }
  const lower = word.toLowerCase();
  if (UNCOUNTABLE_NOUNS.has(lower)) return word;
  if (Object.hasOwn(IRREGULAR_SINGULAR_TO_PLURAL, lower)) {
    return matchWordCase(word, IRREGULAR_SINGULAR_TO_PLURAL[lower]!);
  }
  if (Object.hasOwn(IRREGULAR_PLURAL_TO_SINGULAR, lower)) {
    return word;
  }
  if (lower.endsWith('s')) return word;
  if (/(?:ch|sh|x|z)$/i.test(word)) return `${word}es`;
  if (/[^aeiou]y$/i.test(word)) return `${word.slice(0, -1)}ies`;
  return `${word}s`;
}

function adjustTrailingNoun(phrase: string, count: number): string {
  const parts = phrase.split(/(\s+)/);
  const lastIdx = parts.length - 1;
  const last = parts[lastIdx] ?? '';
  parts[lastIdx] = count === 1 ? singularizeNoun(last) : pluralizeNoun(last);
  return parts.join('');
}

function replaceQuantityNumber(text: string, value: number, originalValue: unknown): string | null {
  const matches: Array<{ index: number; length: number; numStr: string }> = [];
  const numRe = /\b\d+\b/g;
  let m: RegExpExecArray | null;
  while ((m = numRe.exec(text)) !== null) {
    const before = text.slice(0, m.index);
    if (INDEX_LABEL_BEFORE_NUM.test(before)) continue;
    matches.push({ index: m.index, length: m[0].length, numStr: m[0] });
  }
  if (matches.length === 0) return null;

  const origStr =
    typeof originalValue === 'number' && Number.isFinite(originalValue)
      ? String(originalValue)
      : null;
  const target = (origStr !== null ? matches.find((c) => c.numStr === origStr) : undefined) ?? matches[0]!;

  const prefix = text.slice(0, target.index);
  let suffix = text.slice(target.index + target.length);
  const origNum = Number(target.numStr);
  if (value === 1 || origNum === 1) {
    suffix = suffix.replace(QUANTITY_NOUN_PHRASE_RE, (_full, ws: string, nounPhrase: string) => {
      return `${ws}${adjustTrailingNoun(nounPhrase, value)}`;
    });
  }
  return `${prefix}${String(value)}${suffix}`;
}

function interpolateValue(text: string, rumor: Rumor): { text: string; negated: boolean } {
  const mutated = isMutated(rumor);

  if (typeof rumor.value === 'number') {
    const numValue = rumor.value;
    const replaced = replaceQuantityNumber(text, numValue, rumor.originalValue);
    if (replaced !== null) return { text: replaced, negated: false };

    if (mutated) {
      const orig = typeof rumor.originalValue === 'number' ? rumor.originalValue : numValue;
      const exaggerated = numValue > orig;
      const qty = quantity(numValue);
      if (KILLED_OBJECT_RE.test(text)) {
        const verb = exaggerated ? 'slaughtered' : 'fought';
        return {
          text: text.replace(
            KILLED_OBJECT_RE,
            (_full, space: string, nounPhrase: string, tail: string) =>
              `${verb}${space}${qty} ${adjustTrailingNoun(nounPhrase, numValue)}${tail}`,
          ),
          negated: false,
        };
      }
      if (/\bkilled\b/i.test(text)) {
        const verb = exaggerated ? 'slaughtered' : 'fought';
        return { text: text.replace(/\bkilled\b/i, `${verb} ${qty}`), negated: false };
      }
      return { text: `${text} (${numValue})`, negated: false };
    }
    return { text, negated: false };
  }

  if (typeof rumor.value === 'boolean' && mutated && rumor.value !== rumor.originalValue) {
    const rewritten =
      rumor.value === false
        ? text.replace(/\bkilled\b/i, 'spared').replace(/\bhelped\b/i, 'harmed')
        : text.replace(/\bspared\b/i, 'killed').replace(/\bharmed\b/i, 'helped');
    return { text: rewritten, negated: rewritten !== text };
  }

  return { text, negated: false };
}

function capitalizeSpoken(text: string): string {
  if (text.length === 0) return text;
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function formatRumorInternal(
  rumor: Rumor,
  opts?: FormatRumorOptions,
): { view: PlayerRumorView; negated: boolean } {
  const resolve = opts?.resolveName ?? humanizeId;
  const withNames = rewriteIds(rumor.claim, rumor, resolve);
  const { text, negated } = interpolateValue(withNames, rumor);
  return {
    view: {
      spoken: capitalizeSpoken(text),
      status: rumor.status,
      confidencePct: Math.round(rumor.confidence * 100),
      charge: rumor.emotionalCharge,
      factions: [...rumor.factionUptake],
      hops: Math.max(0, rumor.spreadPath.length - 1),
      mutated: isMutated(rumor),
    },
    negated,
  };
}

/**
 * Present a rumor as a spoken line plus UI fields. Does not mutate `rumor`.
 * Mutated numeric/boolean `value` is interpolated into `spoken` so a host that
 * prints this (not `rumor.claim`) sees the README mutation example.
 */
export function formatRumorForPlayer(rumor: Rumor, opts?: FormatRumorOptions): PlayerRumorView {
  return formatRumorInternal(rumor, opts).view;
}

export type FormatRumorBoardOptions = FormatRumorOptions & {
  /** Include dead rumors as denied board lines. Default: live statuses only. */
  includeDead?: boolean;
  /** Entity whose believed/doubted stance is attached to each line (F-959f6ee9). */
  entityId?: string;
  /** `(rumorId) => stance`. Hosts pass `id => engine.stanceOf(entityId, id)`. */
  stanceOf?: (rumorId: string) => RumorStance | undefined;
  /** Per-rumor-id stance map for `entityId` (from serialize().stances). */
  stances?: Readonly<Record<string, RumorStance>>;
};

export type RumorBoardLine = PlayerRumorView & {
  subject: string;
  key: string;
  /** Unique witnesses (`sourceId` ∪ `spreadPath`) across the collapsed group. */
  witnessCount: number;
  /** Value inverted vs `originalValue`, or the winning row is dead. */
  denied: boolean;
  /** Player-facing denial when {@link RumorBoardLine.denied} — else omitted. */
  denialLine?: string;
  /** Entity stance when `entityId` / `stanceOf` / `stances` is provided. */
  stance?: RumorStance;
  /** True when the entity believes the winning row (F-959f6ee9). */
  believed: boolean;
  /** True when the entity doubts the winning row (F-959f6ee9). */
  doubted: boolean;
};

function resolveBoardStance(rumorId: string, opts?: FormatRumorBoardOptions): RumorStance {
  if (opts?.stanceOf) return opts.stanceOf(rumorId) ?? 'unknown';
  if (opts?.stances) {
    return (Object.hasOwn(opts.stances, rumorId) ? opts.stances[rumorId] : undefined) ?? 'unknown';
  }
  return 'unknown';
}

function isValueInverted(rumor: Rumor): boolean {
  if (typeof rumor.value === 'boolean' && typeof rumor.originalValue === 'boolean') {
    return rumor.value !== rumor.originalValue;
  }
  if (typeof rumor.value === 'number' && typeof rumor.originalValue === 'number') {
    return rumor.value === -rumor.originalValue && rumor.value !== rumor.originalValue;
  }
  return false;
}

/**
 * Collapse rumors into one board line per `(subject, key)` (F-823e0edf).
 * Picks the highest-confidence row, keeps {@link formatRumorForPlayer} as the
 * spoken line, and attaches witness count plus a denial flag/line.
 * Does not mint or corroborate — `create()` stays mint-always.
 */
/** Deterministic UTF-16 code-unit comparator (locale-independent, F-b811285b). */
function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function formatRumorBoard(
  rumors: readonly Rumor[],
  opts?: FormatRumorBoardOptions,
): RumorBoardLine[] {
  const includeDead = opts?.includeDead === true;
  const groups = new Map<string, Rumor[]>();
  for (const rumor of rumors) {
    if (!includeDead && rumor.status === 'dead') continue;
    const groupKey = `${rumor.subject}\0${rumor.key}`;
    const list = groups.get(groupKey);
    if (list) list.push(rumor);
    else groups.set(groupKey, [rumor]);
  }

  const lines: RumorBoardLine[] = [];
  for (const group of groups.values()) {
    group.sort(
      (a, b) => b.confidence - a.confidence || a.originTick - b.originTick || compareCodeUnits(a.id, b.id),
    );
    const top = group[0];
    const witnesses = new Set<string>();
    for (const r of group) {
      if (r.sourceId) witnesses.add(r.sourceId);
      for (const id of r.spreadPath) witnesses.add(id);
    }
    const { view, negated } = formatRumorInternal(top, opts);
    const valueInverted = isValueInverted(top);
    const denied = top.status === 'dead' || valueInverted;
    const stance = resolveBoardStance(top.id, opts);
    const hasStanceInput =
      opts?.entityId !== undefined || opts?.stanceOf !== undefined || opts?.stances !== undefined;
    const line: RumorBoardLine = {
      ...view,
      subject: top.subject,
      key: top.key,
      witnessCount: witnesses.size,
      denied,
      believed: stance === 'believe',
      doubted: stance === 'doubt',
    };
    if (hasStanceInput) line.stance = stance;
    if (denied) {
      line.denialLine =
        valueInverted && negated
          ? view.spoken
          : top.status === 'dead'
            ? `No longer credited: ${view.spoken}`
            : `Disputed: ${view.spoken}`;
    }
    lines.push(line);
  }

  lines.sort(
    (a, b) => b.confidencePct - a.confidencePct || compareCodeUnits(a.subject, b.subject) || compareCodeUnits(a.key, b.key),
  );
  return lines;
}
