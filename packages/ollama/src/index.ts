// @ai-rpg-engine/ollama — optional local AI layer

// Config
export {
  resolveConfig,
  clampTimeoutMs,
  clampMaxAttempts,
  clampRetryDelayMs,
  MAX_OLLAMA_TIMEOUT_MS,
  MAX_OLLAMA_ATTEMPTS,
  MAX_RETRY_DELAY_MS,
} from './config.js';
export type { OllamaConfig } from './config.js';

// Client
export { createClient, formatModelsReport, combineAbortSignals, MAX_GENERATE_BODY_BYTES } from './client.js';
export type {
  OllamaTextClient, PromptInput, PromptResult,
  OllamaRetryInfo, OllamaClientOptions, RequestOptions,
  GenerateOptions, GenerateStreamInput, GenerateStreamChunk,
  OllamaModelInfo, ListModelsResult, VersionResult,
} from './client.js';

// Commands
export { explainValidationError } from './commands/explain-validation-error.js';
export type { ValidationExplainInput } from './commands/explain-validation-error.js';

export { summarizeBeliefTrace } from './commands/summarize-belief-trace.js';
export type { BeliefTraceSummaryInput } from './commands/summarize-belief-trace.js';

export { createRoom } from './commands/create-room.js';
export type { CreateRoomInput, GeneratedTextResult } from './commands/create-room.js';

export { createFaction } from './commands/create-faction.js';
export type { CreateFactionInput, GeneratedFactionResult } from './commands/create-faction.js';

export { createQuest } from './commands/create-quest.js';
export type { CreateQuestInput, GeneratedQuestResult } from './commands/create-quest.js';

export { explainLint } from './commands/explain-lint.js';
export type { LintExplainInput } from './commands/explain-lint.js';

export { createDistrict } from './commands/create-district.js';
export type { CreateDistrictInput, GeneratedDistrictResult } from './commands/create-district.js';

export { explainBeliefDivergence } from './commands/explain-belief-divergence.js';
export type { BeliefDivergenceInput } from './commands/explain-belief-divergence.js';

export { createLocationPack } from './commands/create-location-pack.js';
export type { CreateLocationPackInput, GeneratedLocationPackResult } from './commands/create-location-pack.js';

export { createEncounterPack } from './commands/create-encounter-pack.js';
export type { CreateEncounterPackInput, GeneratedEncounterPackResult } from './commands/create-encounter-pack.js';

export { createDialogue } from './commands/create-dialogue.js';
export type { CreateDialogueInput, GeneratedDialogueResult } from './commands/create-dialogue.js';

export { createEntity } from './commands/create-entity.js';
export type { CreateEntityInput, GeneratedEntityResult } from './commands/create-entity.js';

export { createAbility } from './commands/create-ability.js';
export type { CreateAbilityInput, GeneratedAbilityResult } from './commands/create-ability.js';

export { createStatus } from './commands/create-status.js';
export type { CreateStatusInput, GeneratedStatusResult } from './commands/create-status.js';

export { createItem } from './commands/create-item.js';
export type { CreateItemInput, GeneratedItemResult } from './commands/create-item.js';

export { createHazard } from './commands/create-hazard.js';
export type { CreateHazardInput, GeneratedHazardResult } from './commands/create-hazard.js';

export { createArchetype } from './commands/create-archetype.js';
export type { CreateArchetypeInput, GeneratedArchetypeResult } from './commands/create-archetype.js';

export { createBackground } from './commands/create-background.js';
export type { CreateBackgroundInput, GeneratedBackgroundResult } from './commands/create-background.js';

export { createBuildCatalog } from './commands/create-build-catalog.js';
export type { CreateBuildCatalogInput, GeneratedBuildCatalogResult } from './commands/create-build-catalog.js';

export { createEntityAi } from './commands/create-entity-ai.js';
export type { CreateEntityAiInput, GeneratedEntityAiResult } from './commands/create-entity-ai.js';

export { createPlacement, placementYaml, placementRecordId } from './commands/create-placement.js';
export type { CreatePlacementInput, GeneratedPlacementResult } from './commands/create-placement.js';

export { createEncounterAnchor } from './commands/create-encounter-anchor.js';
export type { CreateEncounterAnchorInput, GeneratedEncounterAnchorResult } from './commands/create-encounter-anchor.js';

export { createProgressionTree } from './commands/create-progression-tree.js';
export type { CreateProgressionTreeInput, GeneratedProgressionTreeResult } from './commands/create-progression-tree.js';

export { assembleContentPack, classifyDocument, idsFromPack, packJson } from './commands/emit-pack.js';
export type { EmitPackResult, ClassifiedDoc } from './commands/emit-pack.js';

export { importSessionArtifacts, collectImportIds, extractIdsFromContentTs } from './session-import.js';
export type { ImportSessionResult } from './session-import.js';

export { generateWithRepair } from './generate-with-repair.js';
export type { GeneratedTextResult as GeneratedRepairResult, GenerateWithRepairInput } from './generate-with-repair.js';

export { explainDistrictState } from './commands/explain-district-state.js';
export type { DistrictStateInput } from './commands/explain-district-state.js';

export { explainFactionAlert } from './commands/explain-faction-alert.js';
export type { FactionAlertInput } from './commands/explain-faction-alert.js';

export { improveContent } from './commands/improve-content.js';
export type { ImproveContentInput, ImproveContentResult } from './commands/improve-content.js';

export { expandPack } from './commands/expand-pack.js';
export type { ExpandPackInput, ExpandPackResult } from './commands/expand-pack.js';

export { critiqueContent } from './commands/critique-content.js';
export type { CritiqueContentInput, CritiqueContentResult } from './commands/critique-content.js';

export { normalizeContent } from './commands/normalize-content.js';
export type { NormalizeContentInput, NormalizeContentResult } from './commands/normalize-content.js';

export { diffSummary } from './commands/diff-summary.js';
export type { DiffSummaryInput, DiffSummaryResult } from './commands/diff-summary.js';

export { analyzeReplay } from './commands/analyze-replay.js';
export type { AnalyzeReplayInput, AnalyzeReplayResult } from './commands/analyze-replay.js';

export { explainWhy } from './commands/explain-why.js';
export type { ExplainWhyInput } from './commands/explain-why.js';

export { suggestNext } from './commands/suggest-next.js';
export type { SuggestNextInput, SuggestNextResult } from './commands/suggest-next.js';

export { planDistrict } from './commands/plan-district.js';
export type { PlanDistrictInput, PlanDistrictResult } from './commands/plan-district.js';

export { compareReplays } from './commands/compare-replays.js';
export type { CompareReplaysInput, CompareReplaysResult } from './commands/compare-replays.js';

// Parsers (useful for custom prompt workflows)
export {
  extractYaml, extractJson, extractText,
  parseCritiqueOutput, parseSuggestNextOutput, parsePlanOutput, parseCompareOutput,
} from './parsers.js';
export type {
  CritiqueIssue, CritiqueSuggestion, StructuredCritique,
  NextAction, GuidedSuggestions,
  PlanStep, DesignPlan,
  ReplayChange, ReplayComparison,
} from './parsers.js';

// Validators
export {
  parseYamlish,
  validateGeneratedRoom,
  validateGeneratedQuest,
  validateGeneratedFaction,
  validateGeneratedDistrict,
  validateGeneratedLocationPack,
  validateGeneratedEncounterPack,
  validateGeneratedEntity,
  validateGeneratedDialogue,
  validateGeneratedAbility,
  validateGeneratedStatus,
  validateGeneratedItem,
  validateGeneratedHazard,
  validateGeneratedArchetype,
  validateGeneratedBackground,
  validateGeneratedBuildCatalog,
  validateGeneratedEntityAi,
  validateGeneratedPlacement,
  validateFactionDefinition,
  validateDistrictDefinition,
  validateLocationPackDefinition,
  validateEncounterPackDefinition,
  validateArchetypeDefinition,
  validateBackgroundDefinition,
  validateBuildCatalogDefinition,
  validateEntityAiOverlay,
} from './validators.js';
export type { GeneratedContentResult } from './validators.js';

// Session
export {
  loadSession,
  tryLoadSession,
  SessionLoadError,
  saveSession,
  persistInFlight,
  deleteSession,
  endSession,
  listSessions,
  formatSessionList,
  switchSession,
  resumeNamedSession,
  exportSession,
  createSession,
  addThemes,
  addConstraints,
  addArtifact,
  addCritiqueIssues,
  acceptSuggestion,
  resolveIssue,
  recordEvent,
  renderSessionContext,
  formatSessionStatus,
  formatSessionHistory,
  sessionSlug,
  artifactBucketForKind,
  emptyArtifacts,
  normalizeArtifacts,
  countArtifacts,
  MAX_SESSION_HISTORY_EVENTS,
  MAX_SESSION_JSON_BYTES,
  ARTIFACT_KINDS,
  REQUIRED_ARTIFACT_KINDS,
  OPTIONAL_ARTIFACT_KINDS,
  SESSION_FILENAME,
  SESSIONS_DIR,
} from './session.js';
export type {
  DesignSession,
  PendingWriteBatchOwner,
  InFlightPersistInput,
  PersistInFlightResult,
  SessionArtifacts,
  SessionIssue,
  SessionEvent,
  SessionEventKind,
  SessionSlot,
  ArtifactKind,
} from './session.js';

// Session doctor
export { sessionDoctor, formatDoctorReport } from './session-doctor.js';
export type { SessionDiagnostic, SessionDoctorResult } from './session-doctor.js';

// Workflow macros
export {
  scaffoldAndCritique,
  compareAndFix,
  planAndGenerate,
  createMacroProgress,
  buildMacroResult,
} from './macros.js';
export type {
  MacroStep,
  MacroProgress,
  MacroResult,
  ProgressCallback,
  ScaffoldKind,
  ScaffoldAndCritiqueInput,
  CompareAndFixInput,
  PlanAndGenerateInput,
} from './macros.js';

// Apply preview
export {
  generatePreview, applyConfirmed, formatUnifiedDiff, restoreFromBackup, parseContentAppliedDetail, undoLastApply,
  formatContentAppliedDetail, formatUndoResultDetail,
} from './apply-preview.js';
export type { ApplyPreviewInput, ApplyPreviewResult, ApplyWriteResult, ParsedContentAppliedDetail } from './apply-preview.js';

// Chat
export type {
  ChatRole, ChatMessage, ChatIntent, IntentClassification,
  PlannedAction, ChatTool, ChatToolParams, ChatToolResult,
  ChatMemory, ChatTranscript, ChatConfig,
} from './chat-types.js';
export { DEFAULT_CHAT_CONFIG } from './chat-types.js';
export { classifyIntent, classifyByKeywords, classifyByLLM } from './chat-router.js';
export { findToolForIntent, getAllTools } from './chat-tools.js';
export { createChatEngine, createChatMemory, addMessage, getRecentContext, capturePlanFromOutput } from './chat-engine.js';
export type {
  ChatEngine, ChatEngineOptions, ChatProcessOptions, LoadoutHistoryEntry,
  BatchStepProgress, BatchStepCallback,
} from './chat-engine.js';
export { createTranscript, addToTranscript, saveTranscript, loadTranscript, defaultTranscriptPath } from './chat-transcript.js';
export type { TranscriptSaveResult } from './chat-transcript.js';
export { runChatShell, persistTranscriptAtExit, formatChatTurn, formatTranscriptPretty } from './chat-shell.js';
export type { ChatShellOptions } from './chat-shell.js';

// RAG — project-grounded retrieval
export { retrieve, extractKeywords, formatRetrievedContext, MAX_RETRIEVE_SNIPPETS, MAX_RETRIEVE_CHARS } from './chat-rag.js';
export type { SourceKind, RetrievedSnippet, RetrievalQuery, RetrievalResult } from './chat-rag.js';

// Memory shaping
export { shapeMemory, formatShapedContext, MAX_SHAPED_MEMORY_CHARS } from './chat-memory-shaper.js';
export type { MemoryClass, ShapedMemory, ShapedContext } from './chat-memory-shaper.js';

// Personality profiles
export { WORLDBUILDER_PROFILE, ANALYST_PROFILE, GENERATOR_PROFILE, ROUTER_PROFILE, getProfileForIntent, buildSystemPrompt } from './chat-personality.js';
export type { PersonalityProfile } from './chat-personality.js';

// Webfetch adapter
export { webfetch, isAllowedUrlResolved, formatWebfetchForPrompt, MAX_WEBFETCH_CHARS, MAX_WEBFETCH_TIMEOUT_MS } from './chat-webfetch.js';
// The syntax-only URL check is exported under a self-documenting name so no
// consumer mistakes it for the live SSRF gate — that gate is
// isAllowedUrlResolved(), which resolves DNS and re-checks every address
// (v2.6 audit F-7f6ca7bd). isAllowedUrl() alone does NOT resolve DNS and is
// insufficient as a security boundary; the rename makes that impossible to
// miss at the call site.
export { isAllowedUrl as isSyntacticallyAllowedUrl } from './chat-webfetch.js';
export type { WebfetchResult, WebfetchOptions } from './chat-webfetch.js';

// Planner — session-aware multi-step planning
export { planFromSession, formatPlan, validatePlan } from './chat-planner.js';
export type { PlanStep as ActionPlanStep, ActionPlan, PlanSignal } from './chat-planner.js';

// Recommendations — leverage-scored structured suggestions
export { generateRecommendations, formatRecommendations } from './chat-recommendations.js';
export type { Recommendation, RecommendationSet } from './chat-recommendations.js';

// Replay classifier — deeper replay diff classification
export { classifyReplayChanges, formatClassification } from './replay-classifier.js';
export type { ChangeClassification, ClassifiedChange, ClassificationResult, ClassificationSummary } from './replay-classifier.js';

// Context browser — introspection into RAG/shaping/profile decisions
export { buildContextSnapshot, formatContextSnapshot, formatSources, formatLoadoutHistory } from './chat-context-browser.js';
export type { ContextSnapshot, RetrievalSummary, SnippetSummary, ShapingSummary, BudgetSummary, LoadoutSummary, LoadoutHistoryRow } from './chat-context-browser.js';

// Loadout — pre-retrieval context routing via @mcptoolshop/ai-loadout (optional)
export { buildTaskString, routeContext, recordContextLoads, formatLoadoutRoute } from './chat-loadout.js';
export type { LoadoutRoutePlan, RoutedEntry, ContextLoadMode } from './chat-loadout.js';

// Build planner — session-aware plan-first build workflows
export {
  generateBuildPlan, createBuildState, nextPendingStep,
  markStepExecuted, markStepFailed, isBuildComplete, finalizeBuild,
  formatBuildPlan, formatBuildPreview, formatBuildStatus,
  buildDiagnostics, formatBuildDiagnostics, detectTemplate,
} from './chat-build-planner.js';
export type {
  BuildStep, BuildStepStatus, BuildPlan, BuildState,
} from './chat-build-planner.js';

// Balance analyzer — simulation-guided balancing
export {
  parseReplayData, extractMetrics,
  analyzeBalance, formatBalanceAnalysis,
  parseDesignIntent, compareIntent, formatIntentComparison,
  analyzeWindow, formatWindowAnalysis,
  suggestFixes, formatSuggestedFixes,
  compareScenarios, formatScenarioComparison,
  generateTuningPlan, createTuningState, nextPendingTuningStep,
  markTuningStepExecuted, markTuningStepFailed, isTuningComplete, finalizeTuning,
  formatTuningPlan, formatTuningStatus,
  detectTuningTemplate,
} from './chat-balance-analyzer.js';
export type {
  DesignIntent, DesiredOutcome, ScenarioMetrics, MetricCurve,
  BalanceFinding, FindingSeverity, FindingCategory, BalanceAnalysis,
  OutcomeStatus, OutcomeResult, IntentComparison,
  WindowAnalysis, SuggestedFix,
  DimensionChange, ScenarioComparison,
  TuningStep, TuningStepStatus, TuningPlan, TuningState,
  ReplayTick, ParsedReplay,
} from './chat-balance-analyzer.js';

// Tuning engine — operational tuning: bundles, patches, previews, impact predictions (v1.7.0)
export {
  generateConfigPatches, predictImpact,
  bundleFindings, buildPatchPreview,
  generateOperationalPlan, buildDesignImpact,
  previewTuningStep, generatePatchYaml,
  formatConfigPatch, formatPatchPreview,
  formatTuningBundles, formatReplayImpact,
  formatDesignImpact,
} from './chat-tuning-engine.js';
export type {
  ConfigPatch, ReplayImpactPrediction,
  TuningBundle, PatchPreview,
  DesignImpactSection, DesignImpactComparison,
} from './chat-tuning-engine.js';

// Experiment engine — deterministic experiment batches, sweeps, variance analysis (v1.8.0)
export {
  runExperiment, runExperimentAsync,
  runParameterSweep, runParameterSweepAsync,
  computeAggregate, detectVarianceFindings,
  compareExperiments, generateExperimentPlan,
  deriveSeeds, extractScenarioMetrics,
  generateSweepValues, parseAndValidateSweepArgs,
  isTunableParam, getTunableParams,
  formatProvenanceLine,
  formatExperimentSummary, formatExperimentComparison,
  formatParameterSweepResult, formatExperimentPlan,
  formatRunResults, MAX_EXPERIMENT_RUNS, MAX_RETAINED_CURVE_VALUES,
} from './chat-experiments.js';
export type {
  ExperimentSpec, ExperimentRunResult, ExperimentSummary,
  RunProvenanceSource, ExperimentProvenanceSource, RunProvenance, ExperimentProvenance,
  AggregateMetrics, VarianceFinding,
  ExperimentComparison, ParameterSweepSpec,
  SweepPoint, ParameterSweepResult, SweepArgsValidation,
  ExperimentPlanStep, ExperimentPlan,
  ReplayProducer, AsyncReplayProducer, AnyReplayProducer,
  ExperimentProgress, AsyncExperimentOptions,
  SweepProgress, AsyncSweepOptions,
} from './chat-experiments.js';
export {
  createDefaultReplayProducer,
  preloadDefaultReplayProducer,
  loadProjectPack,
  runSimulationPackBatch,
} from './replay-producer.js';
export type {
  DefaultReplayProducerOptions,
  EngineConstructor,
  EngineLike,
  SimulationMode,
  ReplayProvenanceSource,
  ReplayMetadata,
  ReplayEnvelope,
  SimulationPackBatchOptions,
} from './replay-producer.js';

// CLI entry
export { runCli } from './cli.js';

// v1.9.0 — Studio UX
export {
  setDisplayMode, getDisplayMode,
  buildStudioSnapshot, formatStudioDashboard,
  filterHistory, formatHistoryBrowser,
  filterIssues, formatIssueBrowser,
  gatherFindings, formatFindingBrowser,
  buildExperimentEntry, formatExperimentBrowser,
  resolveAlias, formatGroupedHelp,
  formatOnboarding,
  detectStateSummaryKind, buildStateSummary,
  formatHeading, formatSection, paginate, truncate,
  COMMAND_GROUPS, COMMAND_ALIASES, ONBOARDING_STEPS,
} from './chat-studio.js';
export type {
  DisplayMode, StudioSnapshot,
  HistoryFilter, IssueFilter, FindingFilter,
  CombinedFinding, ExperimentEntry,
  CommandGroup, OnboardingStep, StateSummaryKind,
} from './chat-studio.js';
