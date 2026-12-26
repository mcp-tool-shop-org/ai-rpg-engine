// Placeholder image provider — generates SVG portraits with zero external deps
// Always available, deterministic, useful for testing and development.

import type { ImageProvider, GenerationOutcome, GenerationOptions } from './types.js';

/** Deterministic WCAG-AA-safe background color for a given hue (0..359).
 * Lightness 28% at 45% saturation yields >= 5.88:1 contrast against #ffffff
 * across all 360 hues (worst case h=60), comfortably exceeding WCAG 2.1 AA 4.5:1 (F-0fbb339e).
 */
export function placeholderColorForHue(hue: number): string {
  const h = ((Math.floor(hue) % 360) + 360) % 360;
  return `hsl(${h}, 45%, 28%)`;
}

/** Deterministic color from a string (hash-based). */
function stringToColor(s: string): string {
  let hash = 0;
  for (let i = 0; i < s.length; i++) {
    hash = s.charCodeAt(i) + ((hash << 5) - hash);
  }
  const h = Math.abs(hash) % 360;
  return placeholderColorForHue(h);
}

/** Extract initials from a name (up to 2 characters). */
function initials(name: string): string {
  return name
    .split(/[\s-]+/)
    .map((w) => w[0])
    .filter(Boolean)
    .join('')
    .slice(0, 2)
    .toUpperCase();
}

type PlaceholderKind = 'portrait' | 'scene' | 'background' | 'icon';

/**
 * Pull character name plus title/class and asset kind from an engine prompt.
 * Engine prompts are `(Portrait|Scene|Background|Icon) of {name}[, {title}], {archetype}…, {origin}, {style}`.
 * Style/origin/trait tails are dropped so the subtitle is the class or title,
 * not a mid-prompt fragment of the SD string (F-e27ee3c1, F-d7670637).
 */
function extractNameAndSubtitle(prompt: string): { name: string; subtitle: string; kind: PlaceholderKind } {
  const nameMatch = prompt.match(/(Portrait|Scene|Background|Icon) of ([^,]+)/i);
  const rawKind = (nameMatch?.[1]?.toLowerCase() ?? 'portrait') as PlaceholderKind;
  const name = (nameMatch?.[2] ?? 'Unknown').trim() || 'Unknown';
  const afterName = nameMatch
    ? prompt.slice((nameMatch.index ?? 0) + nameMatch[0].length).replace(/^,\s*/, '')
    : '';
  const identity: string[] = [];
  for (const raw of afterName.split(',')) {
    const seg = raw.trim();
    if (!seg) continue;
    const lower = seg.toLowerCase();
    if (/\borigin\b/.test(lower)) break;
    if (/^known for being\b/.test(lower)) break;
    if (/^[.…]+$/.test(seg)) break;
    if (/\b(oil painting|digital art|concept art|cinematic lighting|painterly|illustration|neon lighting|dramatic lighting|high contrast)\b/i.test(seg)) {
      break;
    }
    identity.push(trimTrailingEllipsis(seg).trim());
  }
  return { name, subtitle: identity.find(Boolean) ?? '', kind: rawKind };
}

function trimTrailingEllipsis(s: string): string {
  let end = s.length;
  while (end > 0) {
    const ch = s.charCodeAt(end - 1);
    if (ch === 46 || ch === 0x2026) {
      end--;
    } else {
      break;
    }
  }
  return end === s.length ? s : s.slice(0, end);
}

function clipId(name: string): string {
  let hash = 0;
  for (let i = 0; i < name.length; i++) {
    hash = name.charCodeAt(i) + ((hash << 5) - hash);
  }
  return Math.abs(hash).toString(36);
}

const COMPACT_CARD_THRESHOLD = 96;

/** Generate an SVG asset placeholder. */
function generateSvg(
  name: string,
  subtitle: string,
  width: number,
  height: number,
  kind: PlaceholderKind = 'portrait',
): Uint8Array {
  const bg = stringToColor(name);
  const letters = initials(name) || '??';
  const minDim = Math.min(width, height);
  const compact = minDim < COMPACT_CARD_THRESHOLD;
  const fontSize = Math.max(1, Math.floor(minDim * 0.35));
  // Scale padding proportionally without a 12px floor on small icons (F-39de8262)
  const pad = Math.min(Math.floor(minDim / 4), Math.max(2, Math.floor(minDim * 0.05)));
  const subtitleSize = Math.max(9, Math.floor(fontSize * 0.22));
  const markSize = Math.max(8, Math.floor(minDim * 0.04));
  const clipW = Math.max(1, width - pad * 2);
  const subY = height * 0.72;
  const clipH = Math.max(subtitleSize * 1.6, 1);
  const id = clipId(name);
  const clipPathId = `ph-clip-${id}`;
  const titleId = `ph-title-${id}`;
  const maxChars = Math.max(8, Math.floor(clipW / (subtitleSize * 0.55)));
  const shown = compact
    ? ''
    : subtitle.length > maxChars
      ? `${subtitle.slice(0, Math.max(1, maxChars - 1))}\u2026`
      : subtitle;
  const descSubtitle = compact ? subtitle : shown;
  const kindLabel = kind.charAt(0).toUpperCase() + kind.slice(1);
  const initialsY = compact ? height * 0.5 : height * 0.45;

  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-labelledby="${titleId}">`,
    `  <title id="${titleId}">${escapeXml(kindLabel)} placeholder: ${escapeXml(name)}</title>`,
    `  <desc>Initials placeholder for ${escapeXml(name)}${descSubtitle ? `, ${escapeXml(descSubtitle)}` : ''}. Not a final ${escapeXml(kind)}.</desc>`,
    shown ? `  <defs>` : '',
    shown ? `    <clipPath id="${clipPathId}">` : '',
    shown ? `      <rect x="${pad}" y="${subY - clipH * 0.75}" width="${clipW}" height="${clipH}"/>` : '',
    shown ? `    </clipPath>` : '',
    shown ? `  </defs>` : '',
    `  <rect width="${width}" height="${height}" fill="${bg}"/>`,
    `  <text x="${width / 2}" y="${initialsY}" font-size="${fontSize}" fill="#ffffff" text-anchor="middle" dominant-baseline="central" font-family="sans-serif" font-weight="bold">${escapeXml(letters)}</text>`,
    shown
      ? `  <text x="${width / 2}" y="${subY}" font-size="${subtitleSize}" fill="#ffffff" text-anchor="middle" font-family="sans-serif" clip-path="url(#${clipPathId})">${escapeXml(shown)}</text>`
      : '',
    !compact
      ? `  <text x="${width - pad}" y="${height - pad}" font-size="${markSize}" fill="#ffffff" text-anchor="end" font-family="sans-serif">placeholder</text>`
      : '',
    `</svg>`,
  ].filter((line) => line.length > 0).join('\n');

  return new TextEncoder().encode(svg);
}

function escapeXml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

/** Bounding box of non-zero mask pixels so inpaint overlays stay local (F-f4a0a8ec). */
function maskBBox(
  mask: Uint8Array,
  width: number,
  height: number,
): { x: number; y: number; w: number; h: number } | null {
  const n = width * height;
  if (n <= 0 || mask.length === 0) return null;
  const sample = (i: number): number => {
    if (mask.length >= n * 4) return mask[i * 4] || mask[i * 4 + 3];
    if (mask.length >= n) return mask[i];
    return mask[Math.min(mask.length - 1, Math.floor((i / n) * mask.length))] ?? 0;
  };
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (sample(y * width + x) > 0) {
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) return null;
  return { x: minX, y: minY, w: Math.max(1, maxX - minX + 1), h: Math.max(1, maxY - minY + 1) };
}

/** Overlay a corner mark so img2img variants are visually distinct (F-9daede34). */
function overlayVariantMark(
  svgBytes: Uint8Array,
  width: number,
  height: number,
  mask?: Uint8Array,
): Uint8Array {
  const text = new TextDecoder().decode(svgBytes);
  if (!/<svg\b/i.test(text)) return svgBytes;
  let x = 0;
  let y = 0;
  let markW = Math.max(8, Math.floor(width * 0.12));
  let markH = Math.max(8, Math.floor(height * 0.12));
  let masked = false;
  if (mask && mask.length > 0) {
    const bbox = maskBBox(mask, width, height);
    if (bbox) {
      x = bbox.x;
      y = bbox.y;
      markW = bbox.w;
      markH = bbox.h;
      masked = true;
    }
  }
  const mark = `  <rect x="${x}" y="${y}" width="${markW}" height="${markH}" fill="#c9a227" data-variant="1"${masked ? ' data-mask="1"' : ''}/>`;
  const patched = /<\/svg>/i.test(text)
    ? text.replace(/<\/svg>/i, `${mark}\n</svg>`)
    : `${text}\n${mark}`;
  return new TextEncoder().encode(patched);
}

const MIN_PLACEHOLDER_DIM = 1;
const MAX_PLACEHOLDER_DIM = 4096;

function clampDimension(value: unknown, fallback = 512): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(MAX_PLACEHOLDER_DIM, Math.max(MIN_PLACEHOLDER_DIM, Math.floor(value)));
}

const ALLOWED_SVG_TAGS: ReadonlySet<string> = new Set([
  'svg', 'g', 'defs', 'clippath', 'title', 'desc',
  'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'path',
  'text', 'tspan', 'lineargradient', 'radialgradient', 'stop',
]);

/** Reject untrusted initImage SVGs that carry active, scripted, or external-resource constructs. */
function isSafeSvgInitImage(text: string): boolean {
  if (!/<svg\b/i.test(text)) return false;
  if (/<!|<\?/i.test(text)) return false;
  // Reject XML numeric character entity obfuscation (e.g. &#x6a;avascript:)
  if (/&#(?:x[0-9a-f]+|\d+);?/i.test(text)) return false;
  // Strict element allowlist: blocks <script>, <foreignObject>, <feImage>,
  // <animateMotion>, <style>, <use>, <iframe>, <a>, <image>, etc.
  const tagRe = /<\/?\s*([a-z][a-z0-9:_-]*)/gi;
  let tagMatch: RegExpExecArray | null;
  while ((tagMatch = tagRe.exec(text)) !== null) {
    if (!ALLOWED_SVG_TAGS.has(tagMatch[1].toLowerCase())) return false;
  }
  if (/\bon[a-z]+\s*=/i.test(text)) return false;
  if (/\b(?:style|filter)\s*=/i.test(text)) return false;
  if (/\b(?:[a-z0-9_-]+:)?href\s*=/i.test(text)) return false;
  if (/\b(?:javascript|vbscript|data)\s*:/i.test(text)) return false;
  // Permit only local fragment url(#id) references (e.g. clip-path="url(#...)");
  // reject external or unclosed url(...) references.
  const urlRe = /\burl\s*\(/gi;
  let urlMatch: RegExpExecArray | null;
  while ((urlMatch = urlRe.exec(text)) !== null) {
    const rest = text.slice(urlMatch.index);
    if (!/^url\s*\(\s*#[a-z0-9_-]+\s*\)/i.test(rest)) return false;
  }
  return true;
}

export class PlaceholderProvider implements ImageProvider {
  readonly name = 'placeholder';

  async generate(prompt: string, opts?: GenerationOptions): Promise<GenerationOutcome> {
    const width = clampDimension(opts?.width, 512);
    const height = clampDimension(opts?.height, 512);
    const start = Date.now();

    const { name, subtitle, kind } = extractNameAndSubtitle(prompt);
    let image = generateSvg(name, subtitle, width, height, kind);
    if (opts?.initImage && opts.initImage.length > 0) {
      const asText = new TextDecoder().decode(opts.initImage);
      image = isSafeSvgInitImage(asText)
        ? overlayVariantMark(opts.initImage, width, height, opts.mask)
        : overlayVariantMark(image, width, height, opts.mask);
    }

    // Local + synchronous: this provider has no failure modes, so it always
    // resolves the ok:true arm of the GenerationOutcome contract.
    return {
      ok: true,
      image,
      mimeType: 'image/svg+xml',
      width,
      height,
      prompt,
      seed: opts?.seed,
      model: 'placeholder-svg',
      durationMs: Date.now() - start,
    };
  }

  async isAvailable(): Promise<boolean> {
    return true; // Always available
  }
}
