// Parsers — extract structured content from LLM output

function isAsciiWordChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) || // 0-9
    (code >= 65 && code <= 90) || // A-Z
    code === 95 || // _
    (code >= 97 && code <= 122) // a-z
  );
}

function isWsChar(ch: string): boolean {
  return /\s/u.test(ch);
}

function matchesFenceTag(tag: string, mode: 'yaml' | 'json' | 'any'): boolean {
  if (mode === 'any') {
    for (let i = 0; i < tag.length; i++) {
      if (!isAsciiWordChar(tag[i])) return false;
    }
    return true;
  }
  if (tag === '') return true;
  if (mode === 'yaml') return tag === 'yaml' || tag === 'yml';
  return tag === 'json';
}

function extractFencedBlock(raw: string, mode: 'yaml' | 'json' | 'any'): { content: string; index: number } | null {
  let pos = 0;
  while (pos < raw.length) {
    const openIdx = raw.indexOf('```', pos);
    if (openIdx < 0) return null;
    const nlIdx = raw.indexOf('\n', openIdx + 3);
    if (nlIdx < 0) return null;
    const header = raw.slice(openIdx + 3, nlIdx);
    let tagEnd = 0;
    while (tagEnd < header.length && !isWsChar(header[tagEnd])) tagEnd++;
    const tag = header.slice(0, tagEnd);
    let trailingWsOnly = true;
    for (let k = tagEnd; k < header.length; k++) {
      if (!isWsChar(header[k])) {
        trailingWsOnly = false;
        break;
      }
    }
    if (trailingWsOnly && matchesFenceTag(tag, mode)) {
      const closeIdx = raw.indexOf('```', nlIdx + 1);
      if (closeIdx < 0) return null;
      return { content: raw.slice(nlIdx + 1, closeIdx), index: openIdx };
    }
    pos = nlIdx + 1;
  }
  return null;
}

function parseFoldedHeader(trimmed: string, key: string): { matched: boolean; value: string } {
  const prefix = `${key}:`;
  if (!trimmed.startsWith(prefix)) return { matched: false, value: '' };
  let rest = trimmed.slice(prefix.length).trim();
  if (rest.startsWith('>')) {
    rest = rest.slice(1).trim();
  }
  return { matched: true, value: rest };
}

function parseListItemKv(trimmed: string): [string, string] | null {
  const len = trimmed.length;
  let i = 0;
  while (i < len && isWsChar(trimmed[i])) i++;
  if (i === 0 || i >= len || trimmed[i] !== '-') return null;
  i++;
  const afterDash = i;
  while (i < len && isWsChar(trimmed[i])) i++;
  if (i === afterDash || i >= len) return null;
  const keyStart = i;
  while (i < len && isAsciiWordChar(trimmed[i])) i++;
  if (i === keyStart || i >= len || trimmed[i] !== ':') return null;
  return [trimmed.slice(keyStart, i), trimmed.slice(i + 1).trim()];
}

function parseContinuationKv(trimmed: string): [string, string] | null {
  const len = trimmed.length;
  let i = 0;
  while (i < len && isWsChar(trimmed[i])) i++;
  if (i < 4 || i >= len) return null;
  const keyStart = i;
  while (i < len && isAsciiWordChar(trimmed[i])) i++;
  if (i === keyStart) return null;
  const key = trimmed.slice(keyStart, i);
  while (i < len && isWsChar(trimmed[i])) i++;
  if (i >= len || trimmed[i] !== ':') return null;
  return [key, trimmed.slice(i + 1).trim()];
}

/**
 * Extract a YAML block from model output.
 * Strips markdown fences if present, returns raw text otherwise.
 */
export function extractYaml(raw: string): string {
  // Try fenced block first
  const fenced = extractFencedBlock(raw, 'yaml');
  if (fenced) return fenced.content.trim();

  // Strip any leading prose before the first YAML-looking line
  const lines = raw.split('\n');
  const start = lines.findIndex((l) => /^\s*\w[\w-]*\s*:/.test(l));
  if (start >= 0) return lines.slice(start).join('\n').trim();

  return raw.trim();
}

/**
 * Extract a JSON block from model output.
 * Strips markdown fences if present, attempts raw parse otherwise.
 *
 * Best-effort only — this does NOT validate or balance the result:
 * - If the input is truncated mid-object/array (a common failure mode when a
 *   local model hits its token limit), the brace/bracket depth never returns to
 *   zero and this returns the **unbalanced fragment** from the first `{`/`[` to
 *   end-of-input. It never fabricates a closing delimiter.
 * - If no JSON delimiter is found at all, the trimmed raw input is returned.
 *
 * Because of this, the return value is not guaranteed to be parseable. Callers
 * MUST wrap their own `JSON.parse(...)` in a try/catch (or otherwise validate)
 * and degrade gracefully on failure rather than assuming valid JSON.
 */
export function extractJson(raw: string): string {
  const fenced = extractFencedBlock(raw, 'json');
  if (fenced) return fenced.content.trim();

  // Find the first { or [ and take everything to the matching close
  const objStart = raw.indexOf('{');
  const arrStart = raw.indexOf('[');
  let start: number;
  let open: string;
  let close: string;

  if (objStart >= 0 && (arrStart < 0 || objStart < arrStart)) {
    start = objStart;
    open = '{';
    close = '}';
  } else if (arrStart >= 0) {
    start = arrStart;
    open = '[';
    close = ']';
  } else {
    return raw.trim();
  }

  let depth = 0;
  for (let i = start; i < raw.length; i++) {
    if (raw[i] === open) depth++;
    else if (raw[i] === close) depth--;
    if (depth === 0) return raw.slice(start, i + 1);
  }

  return raw.slice(start);
}

/**
 * Extract plain text — strip markdown fences if wrapped in one.
 */
export function extractText(raw: string): string {
  const fenced = extractFencedBlock(raw, 'any');
  if (fenced) return fenced.content.trim();
  return raw.trim();
}

// --- Structured critique types ---

export type CritiqueIssue = {
  code: string;
  severity: 'low' | 'medium' | 'high';
  location: string;
  summary: string;
  simulation_impact: string;
};

export type CritiqueSuggestion = {
  code: string;
  priority: 'low' | 'medium' | 'high';
  action: string;
};

export type StructuredCritique = {
  issues: CritiqueIssue[];
  suggestions: CritiqueSuggestion[];
  summary: string;
};

/**
 * Parse structured critique output from dual-format model response.
 * Returns the prose text and a structured findings object.
 * Gracefully degrades: if no YAML block is found, returns empty structured data.
 */
export function parseCritiqueOutput(raw: string): {
  prose: string;
  structured: StructuredCritique;
} {
  // Find the YAML fenced block
  const fenceMatch = extractFencedBlock(raw, 'yaml');

  if (!fenceMatch) {
    return {
      prose: raw.trim(),
      structured: { issues: [], suggestions: [], summary: '' },
    };
  }

  // Prose = everything before the fence
  const prose = raw.slice(0, fenceMatch.index).trim();
  const yamlBlock = fenceMatch.content.trim();

  // Parse the YAML block using the inline parser
  const structured = parseStructuredCritiqueYaml(yamlBlock);

  return { prose, structured };
}

function parseStructuredCritiqueYaml(text: string): StructuredCritique {
  // Try JSON first (some models emit JSON inside YAML fences)
  try {
    const parsed = JSON.parse(text);
    return normalizeStructuredCritique(parsed);
  } catch { /* not JSON */ }

  // Minimal state-machine parser for the critique YAML shape
  const result: StructuredCritique = { issues: [], suggestions: [], summary: '' };
  const lines = text.split('\n');

  let section: 'none' | 'issues' | 'suggestions' | 'summary' = 'none';
  let currentItem: Record<string, string> = {};
  let inItem = false;

  for (const line of lines) {
    const trimmed = line.trimEnd();

    // Top-level section headers
    if (trimmed === 'issues:') {
      if (inItem && section === 'suggestions') flushSuggestion(result, currentItem);
      if (inItem && section === 'issues') flushIssue(result, currentItem);
      section = 'issues';
      currentItem = {};
      inItem = false;
      continue;
    }
    if (trimmed === 'suggestions:') {
      if (inItem && section === 'issues') flushIssue(result, currentItem);
      if (inItem && section === 'suggestions') flushSuggestion(result, currentItem);
      section = 'suggestions';
      currentItem = {};
      inItem = false;
      continue;
    }
    const summaryHeader = parseFoldedHeader(trimmed, 'summary');
    if (summaryHeader.matched) {
      if (inItem && section === 'issues') flushIssue(result, currentItem);
      if (inItem && section === 'suggestions') flushSuggestion(result, currentItem);
      if (summaryHeader.value.length > 0) {
        result.summary = summaryHeader.value;
      }
      section = 'summary';
      inItem = false;
      continue;
    }

    // Summary continuation lines
    if (section === 'summary' && trimmed.startsWith('  ')) {
      result.summary += (result.summary ? ' ' : '') + trimmed.trim();
      continue;
    }

    // List item start (- code: ...)
    if (section === 'issues' || section === 'suggestions') {
      const listKv = parseListItemKv(trimmed);
      if (listKv) {
        if (inItem) {
          if (section === 'issues') flushIssue(result, currentItem);
          else flushSuggestion(result, currentItem);
        }
        currentItem = { [listKv[0]]: listKv[1] };
        inItem = true;
        continue;
      }
    }

    // Continuation fields within a list item
    if (inItem) {
      const contKv = parseContinuationKv(trimmed);
      if (contKv) {
        currentItem[contKv[0]] = contKv[1];
      }
    }
  }

  // Flush last item
  if (inItem && section === 'issues') flushIssue(result, currentItem);
  if (inItem && section === 'suggestions') flushSuggestion(result, currentItem);

  return result;
}

function flushIssue(result: StructuredCritique, item: Record<string, string>): void {
  if (!item['code']) return;
  const severity = (['low', 'medium', 'high'] as const).includes(item['severity'] as 'low' | 'medium' | 'high')
    ? item['severity'] as 'low' | 'medium' | 'high'
    : 'medium';
  result.issues.push({
    code: item['code'],
    severity,
    location: item['location'] ?? '',
    summary: item['summary'] ?? '',
    simulation_impact: item['simulation_impact'] ?? '',
  });
}

function flushSuggestion(result: StructuredCritique, item: Record<string, string>): void {
  if (!item['code']) return;
  const priority = (['low', 'medium', 'high'] as const).includes(item['priority'] as 'low' | 'medium' | 'high')
    ? item['priority'] as 'low' | 'medium' | 'high'
    : 'medium';
  result.suggestions.push({
    code: item['code'],
    priority,
    action: item['action'] ?? '',
  });
}

function normalizeStructuredCritique(obj: Record<string, unknown>): StructuredCritique {
  const result: StructuredCritique = { issues: [], suggestions: [], summary: '' };

  if (typeof obj['summary'] === 'string') result.summary = obj['summary'];

  if (Array.isArray(obj['issues'])) {
    for (const item of obj['issues']) {
      if (item && typeof item === 'object' && 'code' in item) {
        const i = item as Record<string, string>;
        flushIssue(result, i);
      }
    }
  }

  if (Array.isArray(obj['suggestions'])) {
    for (const item of obj['suggestions']) {
      if (item && typeof item === 'object' && 'code' in item) {
        const s = item as Record<string, string>;
        flushSuggestion(result, s);
      }
    }
  }

  return result;
}

// --- Guided design types ---

export type NextAction = {
  code: string;
  priority: 'low' | 'medium' | 'high';
  command: string;
  reason: string;
  dependsOn: string[];
  expectedImpact: string;
};

export type GuidedSuggestions = {
  actions: NextAction[];
  summary: string;
};

/**
 * Parse suggest-next output: prose + YAML block with actions[] and summary.
 */
export function parseSuggestNextOutput(raw: string): {
  prose: string;
  structured: GuidedSuggestions;
} {
  const fenceMatch = extractFencedBlock(raw, 'yaml');

  if (!fenceMatch) {
    return { prose: raw.trim(), structured: { actions: [], summary: '' } };
  }

  const prose = raw.slice(0, fenceMatch.index).trim();
  const yamlBlock = fenceMatch.content.trim();
  const structured = parseSuggestNextYaml(yamlBlock);

  return { prose, structured };
}

function parseSuggestNextYaml(text: string): GuidedSuggestions {
  try {
    const parsed = JSON.parse(text);
    return normalizeGuidedSuggestions(parsed);
  } catch { /* not JSON */ }

  const result: GuidedSuggestions = { actions: [], summary: '' };
  const lines = text.split('\n');

  let section: 'none' | 'actions' | 'summary' = 'none';
  let currentItem: Record<string, string> = {};
  let inItem = false;

  for (const line of lines) {
    const trimmed = line.trimEnd();

    if (trimmed === 'actions:') {
      if (inItem) flushAction(result, currentItem);
      section = 'actions';
      currentItem = {};
      inItem = false;
      continue;
    }
    const summaryHeader = parseFoldedHeader(trimmed, 'summary');
    if (summaryHeader.matched) {
      if (inItem) flushAction(result, currentItem);
      if (summaryHeader.value.length > 0) result.summary = summaryHeader.value;
      section = 'summary';
      inItem = false;
      continue;
    }

    if (section === 'summary' && trimmed.startsWith('  ')) {
      result.summary += (result.summary ? ' ' : '') + trimmed.trim();
      continue;
    }

    if (section === 'actions') {
      const listKv = parseListItemKv(trimmed);
      if (listKv) {
        if (inItem) flushAction(result, currentItem);
        currentItem = { [listKv[0]]: unquote(listKv[1]) };
        inItem = true;
        continue;
      }
    }

    if (inItem) {
      const contKv = parseContinuationKv(trimmed);
      if (contKv) {
        currentItem[contKv[0]] = unquote(contKv[1]);
      }
    }
  }

  if (inItem) flushAction(result, currentItem);
  return result;
}

function flushAction(result: GuidedSuggestions, item: Record<string, string>): void {
  if (!item['command']) return;
  const priority = (['low', 'medium', 'high'] as const).includes(item['priority'] as 'low' | 'medium' | 'high')
    ? item['priority'] as 'low' | 'medium' | 'high'
    : 'medium';
  const dependsOn = item['dependsOn']
    ? item['dependsOn'].replace(/[\[\]]/g, '').split(',').map(s => s.trim()).filter(Boolean)
    : [];
  result.actions.push({
    code: item['code'] ?? `ACTION_${String(result.actions.length + 1).padStart(3, '0')}`,
    priority,
    command: item['command'],
    reason: item['reason'] ?? '',
    dependsOn,
    expectedImpact: item['expectedImpact'] ?? '',
  });
}

function normalizeGuidedSuggestions(obj: Record<string, unknown>): GuidedSuggestions {
  const result: GuidedSuggestions = { actions: [], summary: '' };
  if (typeof obj['summary'] === 'string') result.summary = obj['summary'];
  if (Array.isArray(obj['actions'])) {
    for (const item of obj['actions']) {
      if (item && typeof item === 'object' && 'command' in item) {
        flushAction(result, item as Record<string, string>);
      }
    }
  }
  return result;
}

// --- Design plan types ---

export type PlanStep = {
  order: number;
  command: string;
  produces: string;
  description: string;
  dependsOn: number[];
};

export type DesignPlan = {
  steps: PlanStep[];
  rationale: string;
};

/**
 * Parse plan-district output: prose + YAML block with steps[] and rationale.
 */
export function parsePlanOutput(raw: string): {
  prose: string;
  structured: DesignPlan;
} {
  const fenceMatch = extractFencedBlock(raw, 'yaml');

  if (!fenceMatch) {
    return { prose: raw.trim(), structured: { steps: [], rationale: '' } };
  }

  const prose = raw.slice(0, fenceMatch.index).trim();
  const yamlBlock = fenceMatch.content.trim();
  const structured = parsePlanYaml(yamlBlock);

  return { prose, structured };
}

function parsePlanYaml(text: string): DesignPlan {
  try {
    const parsed = JSON.parse(text);
    return normalizePlan(parsed);
  } catch { /* not JSON */ }

  const result: DesignPlan = { steps: [], rationale: '' };
  const lines = text.split('\n');

  let section: 'none' | 'steps' | 'rationale' = 'none';
  let currentItem: Record<string, string> = {};
  let inItem = false;

  for (const line of lines) {
    const trimmed = line.trimEnd();

    if (trimmed === 'steps:') {
      if (inItem) flushStep(result, currentItem);
      section = 'steps';
      currentItem = {};
      inItem = false;
      continue;
    }
    const rationaleHeader = parseFoldedHeader(trimmed, 'rationale');
    if (rationaleHeader.matched) {
      if (inItem) flushStep(result, currentItem);
      if (rationaleHeader.value.length > 0) result.rationale = rationaleHeader.value;
      section = 'rationale';
      inItem = false;
      continue;
    }

    if (section === 'rationale' && trimmed.startsWith('  ')) {
      result.rationale += (result.rationale ? ' ' : '') + trimmed.trim();
      continue;
    }

    if (section === 'steps') {
      const listKv = parseListItemKv(trimmed);
      if (listKv) {
        if (inItem) flushStep(result, currentItem);
        currentItem = { [listKv[0]]: unquote(listKv[1]) };
        inItem = true;
        continue;
      }
    }

    if (inItem) {
      const contKv = parseContinuationKv(trimmed);
      if (contKv) {
        currentItem[contKv[0]] = unquote(contKv[1]);
      }
    }
  }

  if (inItem) flushStep(result, currentItem);
  return result;
}

function flushStep(result: DesignPlan, item: Record<string, string>): void {
  if (!item['command']) return;
  // v2.6 audit F-65bfc680 — `parseInt(...) || fallback` discards an explicit
  // `order: 0` because 0 is falsy in JS. Check for NaN explicitly instead so
  // a legitimate zero-indexed step is honored; only a missing/non-numeric
  // value falls back to the sequential default.
  const parsedOrder = parseInt(item['order'] ?? '', 10);
  const order = Number.isNaN(parsedOrder) ? result.steps.length + 1 : parsedOrder;
  const dependsOn = item['dependsOn']
    ? item['dependsOn'].replace(/[\[\]]/g, '').split(',').map(s => parseInt(s.trim(), 10)).filter(n => !isNaN(n))
    : [];
  result.steps.push({
    order,
    command: item['command'],
    produces: item['produces'] ?? '',
    description: item['description'] ?? '',
    dependsOn,
  });
}

function normalizePlan(obj: Record<string, unknown>): DesignPlan {
  const result: DesignPlan = { steps: [], rationale: '' };
  if (typeof obj['rationale'] === 'string') result.rationale = obj['rationale'];
  if (Array.isArray(obj['steps'])) {
    for (const item of obj['steps']) {
      if (item && typeof item === 'object' && 'command' in item) {
        flushStep(result, item as Record<string, string>);
      }
    }
  }
  return result;
}

// --- Replay comparison types ---

export type ReplayChange = {
  area: string;
  description: string;
};

export type ReplayComparison = {
  improvements: ReplayChange[];
  regressions: ReplayChange[];
  unchanged: ReplayChange[];
  verdict: string;
  summary: string;
};

/**
 * Parse compare-replays output: prose + YAML block with improvements/regressions/unchanged.
 */
export function parseCompareOutput(raw: string): {
  prose: string;
  structured: ReplayComparison;
} {
  const fenceMatch = extractFencedBlock(raw, 'yaml');

  if (!fenceMatch) {
    return {
      prose: raw.trim(),
      structured: { improvements: [], regressions: [], unchanged: [], verdict: 'neutral', summary: '' },
    };
  }

  const prose = raw.slice(0, fenceMatch.index).trim();
  const yamlBlock = fenceMatch.content.trim();
  const structured = parseCompareYaml(yamlBlock);

  return { prose, structured };
}

function parseCompareYaml(text: string): ReplayComparison {
  try {
    const parsed = JSON.parse(text);
    return normalizeComparison(parsed);
  } catch { /* not JSON */ }

  const result: ReplayComparison = {
    improvements: [],
    regressions: [],
    unchanged: [],
    verdict: 'neutral',
    summary: '',
  };
  const lines = text.split('\n');

  let section: 'none' | 'improvements' | 'regressions' | 'unchanged' | 'verdict' | 'summary' = 'none';
  let currentItem: Record<string, string> = {};
  let inItem = false;

  for (const line of lines) {
    const trimmed = line.trimEnd();

    if (trimmed === 'improvements:') {
      if (inItem) flushChange(result, section as 'improvements' | 'regressions' | 'unchanged', currentItem);
      section = 'improvements';
      currentItem = {};
      inItem = false;
      continue;
    }
    if (trimmed === 'regressions:') {
      if (inItem) flushChange(result, section as 'improvements' | 'regressions' | 'unchanged', currentItem);
      section = 'regressions';
      currentItem = {};
      inItem = false;
      continue;
    }
    if (trimmed === 'unchanged:') {
      if (inItem) flushChange(result, section as 'improvements' | 'regressions' | 'unchanged', currentItem);
      section = 'unchanged';
      currentItem = {};
      inItem = false;
      continue;
    }
    if (trimmed.startsWith('verdict:')) {
      const verdictVal = trimmed.slice('verdict:'.length).trim();
      if (verdictVal.length > 0) {
        if (inItem) flushChange(result, section as 'improvements' | 'regressions' | 'unchanged', currentItem);
        result.verdict = verdictVal;
        inItem = false;
        continue;
      }
    }
    const summaryHeader = parseFoldedHeader(trimmed, 'summary');
    if (summaryHeader.matched) {
      if (inItem) flushChange(result, section as 'improvements' | 'regressions' | 'unchanged', currentItem);
      if (summaryHeader.value.length > 0) result.summary = summaryHeader.value;
      section = 'summary';
      inItem = false;
      continue;
    }

    if (section === 'summary' && trimmed.startsWith('  ')) {
      result.summary += (result.summary ? ' ' : '') + trimmed.trim();
      continue;
    }

    if (section === 'improvements' || section === 'regressions' || section === 'unchanged') {
      const listKv = parseListItemKv(trimmed);
      if (listKv) {
        if (inItem) flushChange(result, section, currentItem);
        currentItem = { [listKv[0]]: unquote(listKv[1]) };
        inItem = true;
        continue;
      }
    }

    if (inItem) {
      const contKv = parseContinuationKv(trimmed);
      if (contKv) {
        currentItem[contKv[0]] = unquote(contKv[1]);
      }
    }
  }

  if (inItem && (section === 'improvements' || section === 'regressions' || section === 'unchanged')) {
    flushChange(result, section, currentItem);
  }
  return result;
}

function flushChange(
  result: ReplayComparison,
  section: 'improvements' | 'regressions' | 'unchanged',
  item: Record<string, string>,
): void {
  if (!item['area'] && !item['description']) return;
  result[section].push({
    area: item['area'] ?? '',
    description: item['description'] ?? '',
  });
}

function normalizeComparison(obj: Record<string, unknown>): ReplayComparison {
  const result: ReplayComparison = {
    improvements: [],
    regressions: [],
    unchanged: [],
    verdict: 'neutral',
    summary: '',
  };
  if (typeof obj['verdict'] === 'string') result.verdict = obj['verdict'];
  if (typeof obj['summary'] === 'string') result.summary = obj['summary'];

  for (const key of ['improvements', 'regressions', 'unchanged'] as const) {
    if (Array.isArray(obj[key])) {
      for (const item of obj[key]) {
        if (item && typeof item === 'object') {
          flushChange(result, key, item as Record<string, string>);
        }
      }
    }
  }
  return result;
}

/** Strip surrounding quotes from a YAML string value. */
function unquote(s: string): string {
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}
