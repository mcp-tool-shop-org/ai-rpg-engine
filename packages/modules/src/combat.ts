// @ai-rpg-engine/modules/combat — tactical combat stack, C2 timeline, roles, and encounters

export * from './combat-core.js';
export * from './combat-builders.js';
export * from './combat-timeline.js';
export {
  createCombatTactics,
  getRoundFlags,
  setRoundFlag,
  clearRoundFlags,
  clearEntityRoundFlags,
} from './combat-tactics.js';
export type {
  CombatActionKind,
  CombatZone,
  CombatIntent as TacticalIntent,
  RoundFlags,
  TacticalHooks,
  CombatTacticsConfig,
} from './combat-tactics.js';
export * from './combat-resources.js';
export * from './combat-intent.js';
export * from './combat-review.js';
export * from './combat-recovery.js';
export * from './combat-roles.js';
export * from './combat-state-narration.js';
export * from './combat-summary.js';
export * from './engagement-core.js';
export * from './engagement-narration.js';
export * from './defeat-fallout.js';
export * from './defeat-narration.js';
export * from './encounter-library.js';
export * from './encounter-spawn.js';
export * from './unified-decision.js';
export * from './targeting.js';
