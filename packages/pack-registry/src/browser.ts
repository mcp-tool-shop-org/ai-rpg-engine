// @ai-rpg-engine/pack-registry/browser — 100% browser-pure starter pack catalog and rubric

export type {
  PackGenre,
  PackDifficulty,
  PackTone,
  PackMetadata,
  PackDistrictInfo,
  PackBuildCatalog,
  PackItemCatalog,
  PackProgressionTree,
  PackStatusDefinition,
  PackEntry,
  PackContent,
  PackSummary,
  PackFilter,
  DiscoverFrom,
  DiscoverGateContext,
  DiscoverInstalledPacksOptions,
  RubricDimension,
  RubricCheck,
  RubricResult,
} from './types.js';

export {
  VALID_GENRES,
  PACK_GENRE_LABELS,
  genreLabel,
  VALID_DIFFICULTIES,
  VALID_TONES,
  RUBRIC_DIMENSIONS,
} from './types.js';

export {
  registerPack,
  unregisterPack,
  getPack,
  getAllPacks,
  filterPacks,
  getPackIds,
  getPackSummaries,
  clearRegistry,
} from './registry.js';

export { validatePackRubric } from './rubric.js';

export {
  metaFromJsonPack,
  packEntryFromJsonPack,
  registerFromJsonPack,
  packEntryFromModule,
  registerFromModule,
  type JsonPackLiftOptions,
} from './lift.js';
