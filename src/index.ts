// SD -> FHIRSchema translator (stateless)
export { translate } from './converter/index.js';
// FHIRSchema overlay merge, and the "snapshot schema": a schema merged with its base chain
export type { FHIRSchemaMergeOptions, SnapshotSchemaContext } from './converter/merge.js';
export {
  mergeFHIRSchema,
  mergeFHIRSchemaChain,
  resolveFHIRSchemaChain,
  snapshotSchema,
} from './converter/merge.js';
export type {
  SnapshotGenerationOptions,
  StructureDefinitionResolver,
} from './converter/snapshot.js';
export { generateSnapshot } from './converter/snapshot.js';
// FHIRSchema -> SD reverse converter + differential-based snapshot generation
export { toStructureDefinition } from './converter/to-structure-definition.js';
export type {
  Action,
  ConversionContext,
  FHIRAddress,
  FHIRAge,
  FHIRAnnotation,
  FHIRAttachment,
  FHIRCodeableConcept,
  FHIRCoding,
  FHIRContactPoint,
  FHIRCount,
  FHIRDistance,
  FHIRDuration,
  FHIRHumanName,
  FHIRIdentifier,
  FHIRMoney,
  FHIRPeriod,
  FHIRQuantity,
  FHIRRange,
  FHIRRatio,
  FHIRReference,
  FHIRSchema,
  FHIRSchemaElement,
  FHIRSignature,
  FHIRTiming,
  // FHIR datatype interfaces (canonical source — was duplicated in src/types.ts)
  FHIRValue,
  OperationOutcome,
  OperationOutcomeIssue,
  PathComponent,
  Resource,
  StructureDefinition,
  StructureDefinitionElement,
} from './converter/types.js';
// The order of versions the R6 rule "the latest" uses (docs/canonical-versions.md).
export { compareVersions } from './validator/registry.js';
// What ctx.fcm must answer (fcm's CanonicalManager does): the package of an entry, the resource.
export type {
  PackageEntry,
  PackageManager,
  PackageRef,
  ResolveOptions,
} from './validator/source.js';
export { DefinitionError, dropTranslations } from './validator/source.js';
// The default FHIRPath engine, for callers that want to build or share one themselves.
export type { AtomicFhirpath } from './validator/fhirpath-atomic.js';
export { createAtomicFhirpath } from './validator/fhirpath-atomic.js';
export {
  type CachedAnswer,
  createTerminology,
  TERMINOLOGY_ANSWERS_KEPT,
  TERMINOLOGY_FILE_LOCK_WAIT_MS,
  DEFAULT_TERMINOLOGY_MESSAGE_IDS,
  DEFAULT_TERMINOLOGY_SERVER,
  DEFAULT_TERMINOLOGY_TIMEOUT_MS,
  fileTerminologyCache,
  jsonTerminologyCache,
  readValidateCode,
  type TerminologyCache,
  type TerminologyMessageIds,
  type TerminologyOptions,
  type TerminologyServer,
  TX_ISSUE_TYPE_SYSTEM,
  terminologyKey,
  validateCodeParameters,
} from './validator/terminology.js';
export type {
  FHIRPathEvaluator,
  FHIRPathNode,
  FHIRPathTrace,
  ConstraintReplacement,
  NotChecked,
  Replaced,
  ReferenceResolver,
  ReferenceAnswer,
  ReferenceVerdict,
  ResolveReference,
  ResolveReferenceRequest,
  RuleAddress,
  RuleSelector,
  RuleType,
  SchemaPath,
  SchemaRootVia,
  SchemaStep,
  SeverityLevel,
  SeverityOverride,
  BindingException,
  UrlMatch,
  TerminologyEvaluator,
  TerminologyResult,
  TerminologyVerdict,
  ValidateOptions,
  ValidateSettings,
  ValidationIssue,
  ValidationResult,
  ValidatorConfig,
} from './validator/index.js';
// Checks that need a terminology service or a store of resources are collected by the
// walk (`ValidationResult.deferred`) and answered afterwards: docs/deferred-checks.md.
export type {
  CodeRequest,
  Deferred,
  DeferredBinding,
  DeferredEngines,
  DeferredReference,
} from './validator/deferred.js';
// The context every function takes first (DESIGN.md §5.1): fcm, the translations, engines.
export type { Context, CreateContextOptions } from './validator/context.js';
export { createContext } from './validator/context.js';
// The cache of a context (`ctx.cache`): for a context made by hand.
export type { Cache } from '@atomic-ehr/core/runtime';
export { createCache } from '@atomic-ehr/core/runtime';
// One context for several libraries: the steps of fhirschema for `system()` of the core.
export type { SchemasPort, ValidatorPort } from './validator/system.js';
export {
  provideFhirpath,
  provideSchemas,
  provideTerminology,
  provideValidator,
} from './validator/system.js';
export { derive, system } from '@atomic-ehr/core/runtime';
// Validator (single-pass, data-driven, snapshot-less)
export {
  crossVersionPackageOf,
  DEFAULT_CONFIG,
  defaultPackagesFor,
  formatSchemaPath,
  matchesUrl,
  RULE_TYPES,
  resolveDeferred,
  validate,
  versionsFromParameters,
} from './validator/index.js';
export type { OperationOutcomeOptions } from './validator/operation-outcome.js';
// FHIR OperationOutcome adapter for ValidationIssue[] (FHIR-facing APIs)
export { FS_CODE_SYSTEM, toOperationOutcome } from './validator/operation-outcome.js';
