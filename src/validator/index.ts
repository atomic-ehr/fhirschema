// The validator: what the package gives of it. The code is in the files beside this one —
//   types.ts             the types of the public surface: options, engines, issues, the result
//   state.ts             the state of one validation: the context of a walk, issues, addresses of rules, schema nodes
//   run.ts               validate() and resolveDeferred(): a validation from its options to its result
//   resource.ts          a resource as a whole: narrative, contained resources, a resource inside another
//   profiles.ts          which schemas a resource is validated against: canonicals, versions, declared profiles
//   walk.ts              the walk over the data: a value against its schema nodes, an object by its elements
//   handlers.ts          checks by resource type and by data type: Attachment, Bundle.entry.fullUrl
//   extensions.ts        extensions: the definition of one, modifier or not, where it may stand
//   primitive-fields.ts  a primitive and its `_field`: the value, the id and the extensions beside it
//   element-types.ts     the type of an element: its schemas, contentReference, the profiles a type names
//   type-profiles.ts     which of the profiles of a type a value conforms to
//   choices.ts           choice elements (value[x]) and the slots a profile narrows a resource to
//   slicing.ts           slicing: the slices of an element across the profiles, and which slice an item is
//   arrays.ts            the items of an array: each against its slice, and the slices that are absent
//   bundle.ts            a Bundle as a whole: its references among its entries
//   constraints.ts       invariants: FHIRPath constraints of the schemas
//   references.ts        a Reference and a canonical: the type and the profiles of what they point at
//   bindings.ts          bindings: which coded values are asked of terminology
//   values.ts            the value itself: limits, fixed and pattern, cardinality
// — and in those that were files already (config, context, deferred, source, terminology, …).

export type { FHIRPathCall } from '@atomic-ehr/core/runtime';
export type {
  BindingException,
  ConstraintReplacement,
  NotChecked,
  Replaced,
  RuleAddress,
  RuleSelector,
  RuleType,
  SeverityLevel,
  SeverityOverride,
  UrlMatch,
  ValidatorConfig,
} from './config.js';
export {
  crossVersionPackageOf,
  DEFAULT_CONFIG,
  defaultPackagesFor,
  matchesUrl,
  RULE_TYPES,
  versionsFromParameters,
} from './config.js';
export type { Context, CreateContextOptions } from './context.js';
export { createContext } from './context.js';
export type {
  CodeRequest,
  Deferred,
  DeferredBinding,
  DeferredCode,
  DeferredEngines,
  DeferredReference,
} from './deferred.js';
export { FS } from './errors.js';
export { resolveDeferred, validate } from './run.js';
export type { SchemaPath, SchemaRootVia, SchemaStep } from './schema-path.js';
export { formatSchemaPath } from './schema-path.js';
export type { DefinitionResolver, PackageManager, ResolveOptions } from './source.js';
export type {
  FHIRPathEvaluator,
  FHIRPathNode,
  FHIRPathTrace,
  IssueSeverity,
  ReferenceAnswer,
  ReferenceResolver,
  ReferenceVerdict,
  ResolveReference,
  ResolveReferenceRequest,
  SchemaRef,
  TerminologyEvaluator,
  TerminologyResult,
  TerminologyVerdict,
  ValidateOptions,
  ValidateSettings,
  ValidationIssue,
  ValidationResult,
} from './types.js';
