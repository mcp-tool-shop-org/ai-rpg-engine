// Validation helpers for rumor system types

import type { Rumor, RumorQuery } from './types.js';
import { VALID_STATUSES, VALID_MUTATION_TYPES } from './types.js';

export type ValidationError = { field: string; message: string };

export function validateRumor(rumor: unknown): ValidationError[] {
  const errors: ValidationError[] = [];
  if (!rumor || typeof rumor !== 'object') {
    return [{ field: 'root', message: 'must be an object' }];
  }
  const r = rumor as Record<string, unknown>;

  if (typeof r.id !== 'string' || r.id.length === 0) {
    errors.push({ field: 'id', message: 'must be a non-empty string' });
  }
  if (typeof r.claim !== 'string' || r.claim.length === 0) {
    errors.push({ field: 'claim', message: 'must be a non-empty string' });
  }
  if (typeof r.subject !== 'string' || r.subject.length === 0) {
    errors.push({ field: 'subject', message: 'must be a non-empty string' });
  }
  if (typeof r.key !== 'string' || r.key.length === 0) {
    errors.push({ field: 'key', message: 'must be a non-empty string' });
  }
  if (typeof r.sourceId !== 'string' || r.sourceId.length === 0) {
    errors.push({ field: 'sourceId', message: 'must be a non-empty string' });
  }
  // F-1f8c5a94: the numeric checks below use Number.isFinite (not just
  // typeof) because NaN passes `typeof === 'number'` AND every range
  // comparison (`NaN < 0` and `NaN > 1` are both false). A NaN that slips
  // through here defeats tick()'s fading/death threshold compares, leaving
  // the rumor frozen in its saved status forever.
  if (!Number.isFinite(r.confidence) || (r.confidence as number) < 0 || (r.confidence as number) > 1) {
    errors.push({ field: 'confidence', message: 'must be a finite number between 0 and 1' });
  }
  if (!Number.isFinite(r.emotionalCharge) || (r.emotionalCharge as number) < -1 || (r.emotionalCharge as number) > 1) {
    errors.push({ field: 'emotionalCharge', message: 'must be a finite number between -1 and 1' });
  }
  if (!Number.isFinite(r.originTick)) {
    errors.push({ field: 'originTick', message: 'must be a finite number' });
  }
  if (!Number.isFinite(r.lastSpreadTick)) {
    errors.push({ field: 'lastSpreadTick', message: 'must be a finite number' });
  }
  if (!Array.isArray(r.spreadPath)) {
    errors.push({ field: 'spreadPath', message: 'must be an array' });
  } else if (!r.spreadPath.every((e) => typeof e === 'string')) {
    errors.push({ field: 'spreadPath', message: 'entries must be strings' });
  }
  if (!Number.isFinite(r.mutationCount) || (r.mutationCount as number) < 0) {
    errors.push({ field: 'mutationCount', message: 'must be a finite non-negative number' });
  }
  if (!Array.isArray(r.factionUptake)) {
    errors.push({ field: 'factionUptake', message: 'must be an array' });
  } else if (!r.factionUptake.every((e) => typeof e === 'string')) {
    errors.push({ field: 'factionUptake', message: 'entries must be strings' });
  }
  if (!(VALID_STATUSES as readonly string[]).includes(r.status as string)) {
    errors.push({ field: 'status', message: `must be one of: ${VALID_STATUSES.join(', ')}` });
  }

  return errors;
}

export function isValidRumor(rumor: unknown): rumor is Rumor {
  return validateRumor(rumor).length === 0;
}
