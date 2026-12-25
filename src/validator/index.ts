import { extensionSlicesAsSlicing } from '../converter/extension-slices.js';
import { buildSliceMatch, isEmptyMatch } from '../converter/slice-match.js';
import { fhirTypeOfSystemValue, isSystemType } from '../converter/system-types.js';
import type {
  FHIRSchema,
  FHIRSchemaElement,
  FHIRSchemaElementRef,
  FHIRSchemaElementReference,
} from '../converter/types.js';
import {
  type CompiledConfig,
  checkReplacementsFor,
  compileConfig,
  isSkipped,
  levelFor,
  type NotChecked,
  type Replaced,
  type RuleAddress,
  type RuleType,
  matchesUrl,
  replacementFor,
  ruleOfCode,
  type ValidatorConfig,
} from './config.js';
import {
  type CodeRequest,
  type Deferred,
  type DeferredCode,
  type DeferredEngines,
  type DeferredReference,
  settle,
} from './deferred.js';
import { base64Bytes, base64Size, packBase64, sha1, toBase64 } from './attachment.js';
import { FS, type FSCode } from './errors.js';
import {
  contextsAsUsed,
  contextText,
  hasVersionRange,
  inVersionRange,
  versionRangeText,
  withoutChoiceMark,
} from './extension-context.js';
import type { FHIRPathCall } from '@atomic-ehr/core/runtime';
import type { Context } from './context.js';
import { checkLimit, type LimitSide, limitKey } from './limits.js';
import {
  checkPrimitive,
  checkPrimitiveJsonType,
  isBase64,
  isPrimitiveType,
  PRIMITIVE_TYPES,
} from './primitives.js';
import type { SchemaPath, SchemaRootVia, SchemaStep } from './schema-path.js';
import { checkNarrative, type NarrativeReport, narrativeAnchors } from './xhtml.js';
import {
  type DefinitionResolver,
  type PackageRef,
  questionOf,
  refOfQuestion,
  type SchemaLookup,
} from './source.js';

export type {
  ConstraintReplacement,
  NotChecked,
  Replaced,
  RuleAddress,
  RuleSelector,
  RuleType,
  SeverityLevel,
  BindingException,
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
export type {
  CodeRequest,
  Deferred,
  DeferredBinding,
  DeferredCode,
  DeferredEngines,
  DeferredReference,
} from './deferred.js';
export { FS } from './errors.js';
export type { SchemaPath, SchemaRootVia, SchemaStep } from './schema-path.js';
export { formatSchemaPath } from './schema-path.js';
import { coreUrl, isAbsoluteUri, isTypeName, versionOfDefinition } from '../converter/core-url.js';
export type { DefinitionResolver, PackageManager, ResolveOptions } from './source.js';

// ─── public surface ────────────────────────────────────────────────────────

export type SchemaRef = string;

export type { Context, CreateContextOptions } from './context.js';
export { createContext } from './context.js';

// `skip` and `severity` (which rules run, and how loud they are) come from
// ValidatorConfig — see config.ts and docs/validator-config.md.
export interface ValidateSettings extends ValidatorConfig {
  /**
   * Modifier-extension URLs this system understands. With
   * `errorOnUnknownModifierExtension` on, a `modifierExtension` whose `url`
   * is not listed emits fs1102 — the consumer cannot safely interpret the
   * resource. (Per review: resolving a URL ≠ understanding the modifier.)
   */
  understoodModifierExtensions?: string[];
  errorOnUnknownModifierExtension?: boolean;
  /**
   * An extension whose definition is not found is fs1101: a warning by default. `true`
   * makes it an error, as the Java validator does — except for the addresses it lets
   * through (`allowedExtensionDomains`, the example hosts, nema.org, the tools
   * extensions of HL7). DESIGN.md §5.18.
   */
  errorOnUnknownExtension?: boolean;
  /**
   * Prefixes of extension urls whose definitions need not be loaded: an unknown
   * extension under one of them stays a warning with `errorOnUnknownExtension`.
   * `'any'` lets every url through.
   */
  allowedExtensionDomains?: string[];
  /**
   * `true`: an extension on example.org or acme.com is let through by
   * `errorOnUnknownExtension`, as with `-allow-example-urls` of the Java validator.
   * Default `false`, as in its command line.
   */
  allowExampleExtensions?: boolean;
  /**
   * `false`: profiles the data claims in `meta.profile` are not applied. This
   * is a choice of input schemas, not a rule, so it is not part of `skip`.
   */
  metaProfiles?: boolean;
}

export interface ValidateOptions {
  /**
   * Profiles the resource is checked against besides what it says itself (`resourceType`,
   * `meta.profile`): canonical urls, `url|version` allowed. Each is asked of `ctx.fcm`; one
   * that is not found is fs701.
   */
  profiles?: string[];
  /**
   * If true, unresolved `data.resourceType` and `data.meta.profile[]`
   * entries emit `fs701` profile-not-found. Default `false` — matches
   * reference validators' permissive default; unknown profiles silently
   * fall back to validating against whatever else is in the SchemaSet.
   */
  strict?: boolean;
  /**
   * The moment the validation is made at; the default is the clock. A limit a profile
   * counts from now (`minValueDuration: 100 a` on a date — "not more than 100 years
   * ago") is counted from it. Give it to get the same result on another day.
   */
  now?: Date;
}

/** What `resolve()` could not find by itself. */
export interface ResolveReferenceRequest {
  /** `Reference.reference`, or the uri / canonical / url itself. */
  reference?: string;
  /** `Reference.identifier`, when the value is a Reference that has one. */
  identifier?: unknown;
  /** The value `resolve()` was called on: the Reference, or the string. */
  item: unknown;
  /**
   * `%resource` and `%rootResource` of the invariant: the resource the value is in, and
   * the resource that contains that one — the same resource unless it is in `contained`.
   * A Bundle around them is neither.
   */
  resource: unknown;
  rootResource: unknown;
}

/** Answers with the target resource; `undefined` / `null` — not found. May be async. */
export type ResolveReference = (request: ResolveReferenceRequest) => unknown | Promise<unknown>;

export type ReferenceVerdict = 'resolved' | 'unresolved' | 'unknown';

/**
 * What a resolver says about a reference: the bare verdict, or the verdict with the
 * profiles the target CLAIMS (`meta.profile`). With `profiles` the target is also held
 * to the profiles the element requires of it (`fs1007`); without, that is not checked.
 */
export type ReferenceAnswer = ReferenceVerdict | { verdict: ReferenceVerdict; profiles?: string[] };

export interface ReferenceResolver {
  resolve(
    reference: string,
    ctx: { from: (string | number)[] },
  ): ReferenceAnswer | Promise<ReferenceAnswer>;
  /**
   * Optional: every distinct reference at once — one query instead of one per
   * reference. Answers in the order of the references. Used instead of `resolve`.
   */
  resolveMany?(references: string[]): ReferenceAnswer[] | Promise<ReferenceAnswer[]>;
}

/**
 * Verdict from a terminology check.
 * - `'in'` — code/coding is in the value set, no issue
 * - `'not-in'` — not in the set, emit fs50x by strength
 * - `'unknown'` — engine can't decide (e.g. value set not loaded); silent
 */
export type TerminologyVerdict = 'in' | 'not-in' | 'unknown';

/**
 * Rich terminology check result. The engine may also return a bare
 * `TerminologyVerdict` string for simple yes/no/unknown answers — both
 * shapes are accepted by `validateCode`.
 *
 * `displayMismatch` is set when the code IS in the value set but the
 * provided `Coding.display` doesn't match any canonical display
 * recorded in the CodeSystem. The validator emits `fs504` for this.
 */
export type TerminologyResult =
  | TerminologyVerdict
  | {
      verdict: TerminologyVerdict;
      displayMismatch?: { provided: string; canonical: string };
      /** The system of a coding is the url of a value set, not of a code system. */
      valueSetAsSystem?: string;
      /** Why the answer is `unknown`: the status of a server, the error of an engine. */
      reason?: string;
    };

export interface TerminologyEvaluator {
  /**
   * @param valueSet  canonical URL of the bound value set; absent — the question is about
   *                  the code system of a Coding no binding judges (DESIGN.md §5.21)
   * @param value     the FHIR primitive value or composite (Coding / CodeableConcept)
   * @param ctx       binding context: type ('code', 'Coding', 'CodeableConcept') and strength
   */
  validateCode(
    valueSet: string | undefined,
    value: unknown,
    ctx: { type?: string; strength: string },
  ): TerminologyResult | Promise<TerminologyResult>;
  /**
   * Optional: every distinct question at once — one call to the terminology server
   * instead of one per code. Answers in the order of the requests. Used instead of
   * `validateCode`.
   */
  validateCodes?(requests: CodeRequest[]): TerminologyResult[] | Promise<TerminologyResult[]>;
}

/**
 * Minimal interface for a pluggable FHIRPath engine. `evaluate` returns the
 * FHIRPath result collection (an array), directly or as a Promise. Constraint
 * satisfaction is judged truthy when the array is non-empty AND its first
 * element is not `false`.
 */
export interface FHIRPathEvaluator {
  evaluate(
    expression: string,
    root: unknown,
    context?: Record<string, unknown>,
    /** What `root` is. Without it an engine cannot tell a date from a string. */
    node?: FHIRPathNode,
    /**
     * What belongs to this call, not to the engine (`FHIRPathCall` of
     * `@atomic-ehr/core/runtime`): where `resolve()` looks, and the schemas of the run.
     * `validate` gives both to an engine of the context; an engine may ignore them.
     */
    call?: FHIRPathCall,
  ): unknown[] | Promise<unknown[]>;
}

export type { FHIRPathCall };

/**
 * Where the `trace()` calls of an invariant go (`createContext({ onTrace })`): the name
 * given to `trace()`, its input collection and, when it has a projection, the projection
 * of each item. Without a sink the calls are dropped — the validator prints nothing.
 */
export type FHIRPathTrace = (event: {
  name?: string;
  values: unknown[];
  projection?: unknown[];
}) => void;

/**
 * The type of the value an invariant is evaluated on: a type name (`Period`,
 * `Patient`) and, for a nested element that has no type name of its own, the
 * path to it inside that type (`Bundle` + `entry.request`).
 */
export interface FHIRPathNode {
  type: string;
  path?: string;
}

export type IssueSeverity = 'error' | 'warning' | 'information';

export interface ValidationIssue {
  code: FSCode;
  /** Default 'error' when emitted without explicit severity. */
  severity?: IssueSeverity;
  path: (string | number)[];
  schema?: string;
  /**
   * The rule that was broken: its type and where it is written. The same
   * address goes into `settings.skip` / `settings.severity`. Always set on
   * the issues `validate` returns.
   */
  rule?: RuleAddress;
  /**
   * Why that rule applied here: every chain of schemas that leads from a schema
   * the validation started with to the node the rule is written on. Absent for
   * rules with no place in a schema. See docs/validator-schema-paths.md.
   */
  schemaPaths?: SchemaPath[];
  /** How many more paths there are than `schemaPaths` lists. */
  schemaPathsOmitted?: number;
  message?: string;
  expected?: unknown;
  got?: unknown;
}

export interface ValidationResult {
  valid: boolean;
  issues: ValidationIssue[];
  /**
   * The rules `settings.skip` kept from running, by address, with a count.
   * Absent when nothing was skipped for this resource. `valid` does not account
   * for it: it speaks only for the rules that ran.
   */
  notChecked?: NotChecked[];
  /**
   * The invariants evaluated with the expression `settings.replace` gives them instead
   * of the one in their schema, by address, with a count. Absent when there were none.
   */
  replaced?: Replaced[];
  /**
   * The checks that were not made because they need something outside the schemas and
   * the resource, and no engine was given for them: a coded value against its value set
   * (no `terminology`), a reference whose target may not exist (no `referenceResolver`).
   * `resolveDeferred` answers them later. `valid` does not account for them. Absent when
   * there are none.
   */
  deferred?: Deferred[];
}

// Per-validation context threaded through every walk/check function (the
// "validateContext" / session of the three-context model). The `resolve` /
// `settings` half is the immutable system context (copied in from the public
// ValidateContext); the rest is mutable session state that accumulates as we
// descend. `opts` are the per-call options.
//
//   resource      — the resource currently being walked (%resource)
//   rootResource  — the resource that CONTAINS it (%rootResource): itself, unless it is
//                   in `contained`. An entry of a Bundle is its own root (§5.13).
interface Ctx {
  // Version-aware (`versionAware` below): every lookup of a schema goes through it.
  // `from`: the schema the reference is written in (`SchemaNode.owner`).
  resolve: SchemaLookup;
  // The caller's registry, asked as written — for a value that is not a canonical.
  asWritten: SchemaLookup;
  settings: ValidateSettings;
  // `settings.skip` + `settings.severity`, compiled into lookup tables.
  config: CompiledConfig;
  opts: ValidateOptions;
  // The FHIRPath engine in effect for this call: the caller's, the default one,
  // or none (`fhirpath: false`).
  fhirpath?: FHIRPathEvaluator;
  // Invariants the engine could not evaluate, already reported (fs602) in this
  // call. That is a property of the engine and the expression, not of a node,
  // so it is reported once per validation — shared with inner-resource walks.
  notEvaluated: Set<string>;
  // Reference targets whose schema was not found, already reported (fs1006) in this
  // call. A missing schema is a fault of the registry, not of one reference: it is
  // reported once per target, at the first reference it left unjudged.
  targetsNotResolved: Set<string>;
  // Rows whose `elementReference.profile` (or element of a profile) leads nowhere, already reported (fs703) in this
  // call: a fault of the profile, reported once, like a missing target schema.
  elementProfilesNotResolved: Set<string>;
  // Rules the configuration skipped in this call. Like `notEvaluated`, shared
  // with inner-resource walks.
  notChecked: Map<string, NotChecked>;
  // Invariants evaluated with a replaced expression in this call. Shared like `notChecked`.
  replaced: Map<string, Replaced>;
  // Checks that need a terminology service or a store of resources: collected by the
  // walk, returned in the result and answered by `resolveDeferred`. Paths are relative to `resource`, like
  // those of `issues`, and are re-pathed the same way when an inner walk ends.
  deferred: Deferred[];
  // What a reference can point to inside the root Bundle — the entries by `fullUrl`:
  // built on first use. `root` is what `validate` was given.
  bundleTargets: { root: unknown };
  // The Bundles around the resource being walked, the nearest first, and the same list
  // for every resource walked inside another one: where `resolve()` of an invariant
  // looks for an entry (`resolveWithin`).
  bundles: object[];
  bundlesOf: WeakMap<object, object[]>;
  // The resource that CONTAINS the one being walked, when that one is in `contained`:
  // where its `#id` references point.
  container?: unknown;
  // The place the resource being walked sits in (`Patient.contained`, `Bundle.entry.resource`):
  // the schema nodes of that place, and the resource the place belongs to. An invariant
  // written ON the place is the outer resource's — its `%resource` and `%rootResource`
  // are the outer ones; `%context` is the resource in the place. DESIGN.md §5.13.
  slot?: { nodes: Set<SchemaNode>; resource: unknown; rootResource: unknown };
  // Does this resource conform to that profile? Answered once per validation; a question
  // that is being answered (a cycle of references) counts as yes.
  conformance: WeakMap<object, Map<FHIRSchema, boolean | 'asking'>>;
  // What the resource being walked says about itself. Each resource has its own: the
  // root, every contained one, every entry of a Bundle, every trial against a profile.
  own: ResourceState;
  // The internal references of each resource walked inside another one, by the resource.
  refsOf: WeakMap<object, Set<string>>;
  issues: ValidationIssue[];
  resource: unknown;
  rootResource: unknown;
  // resourceType of the resource currently being walked — drives the
  // per-resource corner-case dispatcher (e.g. Bundle).
  currentResourceType?: string;
  // The moment of this validation: what a limit counted from now is counted from.
  now: number;
  // The schema nodes each object was walked with, and — for the `_field` half of a
  // primitive element — the nodes of that element: what the element that carries an
  // extension is (`checkExtensionContext`). One for the whole validation.
  nodesOf: WeakMap<object, SchemaNode[]>;
  shadowOf: WeakMap<object, SchemaNode[]>;
  // Narratives already read in this call, by their text: a trial walk reads none twice.
  narratives: Map<string, NarrativeReport>;
  // What this validation found out about the data and about its own rules. Nothing of it
  // is kept by the module: the same resource validated again, or changed in between, is
  // read again. One for the whole validation — inner walks and trials share it.
  //   ruleNodes       — the schema node(s) an address was taken from (`addressOf`)
  //   boundValues     — the values a binding judges: a Coding, or a CodeableConcept
  //   bundleIndexes   — the entries of a Bundle by fullUrl and by type and id
  //   resolveIndexes  — the same, as `resolve()` of an invariant reads it
  //   linkTargets     — what a link inside a narrative can point to, by resource
  //   slicesWithoutUrl — extension slices without a url already reported, by issue list
  ruleNodes: WeakMap<RuleAddress, SchemaNode[]>;
  boundValues: WeakSet<object>;
  bundleIndexes: WeakMap<object, BundleIndex>;
  resolveIndexes: WeakMap<object, ResolveIndex>;
  linkTargets: WeakMap<object, LinkTargets>;
  slicesWithoutUrl: WeakMap<object, Set<string>>;
  // What is computed from a schema node and is the same for every validation of the
  // context: kept by the context (`ctx.cache`), taken once before the walk.
  derived: Derived;
}

// Parts of schema nodes the walk builds once and then meets by identity. Each is a
// function of its node alone; the nodes belong to the schemas the context answers, so the
// context keeps them (`derivedOf`), not the module.
type Derived = {
  // `id` / `extension` of a primitive element: what the walk of `_field` sees.
  shadowParts: WeakMap<object, FHIRSchemaElement | null>;
  // `extension` / `modifierExtension` with their slices as ordinary slicing by `url`.
  walkedExtensionSlots: WeakMap<object, FHIRSchemaElement>;
  // An element without its place (`array`, `min`, `max`); the same without slicing; an
  // element without the references that were followed.
  contentOfTarget: WeakMap<object, FHIRSchemaElement>;
  contentOfHeldTo: WeakMap<object, FHIRSchemaElement>;
  ownOfReferrer: WeakMap<object, FHIRSchemaElement>;
  // A profile's element without the children its type does not have.
  withoutChildren: WeakMap<object, Map<string, FHIRSchemaElement>>;
  // The value limits written on a node.
  limitRules: WeakMap<object, LimitRule[]>;
};

const DERIVED_NAMESPACE = 'fhirschema.derived';
const DERIVED_OPTIONS = { max: 1 } as const;

async function derivedOf(ctx: Context): Promise<Derived> {
  return ctx.cache.namespace<Derived>(DERIVED_NAMESPACE, DERIVED_OPTIONS).getOrSet(
    'schema-nodes',
    (): Derived => ({
      shadowParts: new WeakMap(),
      walkedExtensionSlots: new WeakMap(),
      contentOfTarget: new WeakMap(),
      contentOfHeldTo: new WeakMap(),
      ownOfReferrer: new WeakMap(),
      withoutChildren: new WeakMap(),
      limitRules: new WeakMap(),
    }),
  );
}

type ResourceState = {
  // Internal references (`#id`, `#`) found in the resource, outside the resources it
  // contains: the value of `Reference.reference`, of a uri / url / canonical / oid /
  // uuid, and `href` / `src` in the narrative.
  refs: Set<string>;
  // dom-3 as written for this resource, when the rule is on: it is checked in code
  // once the resource is walked (`checkContainedAreReferenced`).
  /** Invariants given to the check in code (`codeChecks`), each reported on its own. */
  containedReferenced?: Array<{
    node: SchemaNode;
    rule: RuleAddress;
    def: ConstraintDef;
    key: string;
  }>;
  // A value that was reported and not walked — one value where a list is expected. What
  // it refers to is not known, so `refs` is not all of them.
  partial?: true;
};

// Single issue-emission point — also the natural hook for logging.
//
// Every issue carries the address of the rule it broke (`issue.rule`); a site
// that does not give one gets the bare rule type of its code. `settings.skip`
// and `settings.severity` are applied here, so no site can forget them. Rules
// that cost real work (FHIRPath, terminology, the resolver, regexes, the Bundle
// pass) are also tested with `ruleOff` BEFORE the work is done.
function addIssue(ctx: Ctx, issue: ValidationIssue): void {
  const rule = issue.rule ?? { rule: ruleOfCode(issue.code) };
  issue.rule = rule;
  if (ruleOff(ctx, rule)) return;
  // fs602 says the engine failed, not the data: its level is not configurable.
  if (issue.code !== FS.INVARIANT_NOT_EVALUATED) {
    const level = levelFor(ctx.config, rule);
    if (level) issue.severity = level;
  }
  const nodes = ctx.ruleNodes.get(rule);
  if (nodes) attachSchemaPaths(issue, nodes);
  ctx.issues.push(issue);
}

// The schema node(s) an address was taken from (`ctx.ruleNodes`). An address is built
// right where a rule is checked, from the node the rule is written on; remembering that
// node lets addIssue report how the validation got there, without every emit site
// passing it along.

const MAX_SCHEMA_PATHS = 8;
// Deeper than any real schema graph; stops a malformed (cyclic) one.
const MAX_SCHEMA_PATH_STEPS = 64;

function attachSchemaPaths(
  issue: { schemaPaths?: SchemaPath[]; schemaPathsOmitted?: number },
  nodes: SchemaNode[],
): void {
  const paths: SchemaPath[] = [];
  let total = 0;
  const counts = new Map<SchemaNode, number>();
  for (const node of nodes) {
    total += countPaths(node, counts, 0);
    collectPaths(node, [], paths, 0);
  }
  if (paths.length === 0) return;
  issue.schemaPaths = paths;
  if (total > paths.length) issue.schemaPathsOmitted = total - paths.length;
}

// Paths are not stored: a node knows its parent node(s) and one step each, and
// a path is assembled by walking the parents — only when an issue is created.
function collectPaths(
  node: SchemaNode,
  tail: SchemaStep[],
  out: SchemaPath[],
  depth: number,
): void {
  if (depth > MAX_SCHEMA_PATH_STEPS) return;
  for (const origin of node.origins) {
    if (out.length >= MAX_SCHEMA_PATHS) return;
    const steps = [origin.step, ...tail];
    if (origin.parent) collectPaths(origin.parent, steps, out, depth + 1);
    else out.push(steps);
  }
}

function countPaths(node: SchemaNode, counts: Map<SchemaNode, number>, depth: number): number {
  if (depth > MAX_SCHEMA_PATH_STEPS) return 0;
  const known = counts.get(node);
  if (known !== undefined) return known;
  let total = 0;
  for (const origin of node.origins) {
    total += origin.parent ? countPaths(origin.parent, counts, depth + 1) : 1;
  }
  counts.set(node, total);
  return total;
}

// Is the rule at this address switched off? Recorded in `notChecked` when it is.
function ruleOff(ctx: Ctx, address: RuleAddress): boolean {
  if (!isSkipped(ctx.config, address)) return false;
  noteNotChecked(ctx, address);
  return true;
}

function noteNotChecked(ctx: Ctx, address: RuleAddress, reason?: string): void {
  count(ctx.notChecked, reason ? { ...address, reason } : address);
}

function count(
  into: Map<string, RuleAddress & { count: number; reason?: string }>,
  address: RuleAddress & { reason?: string },
): void {
  const id = `${address.rule}\u0000${address.schema ?? ''}\u0000${address.path ?? ''}\u0000${address.key ?? ''}\u0000${address.reason ?? ''}`;
  const entry = into.get(id);
  if (entry) entry.count++;
  else into.set(id, { ...address, count: 1 });
}

// The address of a rule written on schema node `o` — or, with `child`, on the
// child of that name (`required` / `excluded` / `choices` name their children).
function addressOf(
  ctx: Ctx,
  rule: RuleType,
  o: SchemaNode | undefined,
  child?: string,
  key?: string,
): RuleAddress {
  const address: RuleAddress = { rule };
  if (o?.declared !== undefined) {
    address.schema = o.declared;
    const path = child === undefined ? o.at : o.at ? `${o.at}.${child}` : child;
    if (path) address.path = path;
  }
  if (key !== undefined) address.key = key;
  if (o) ctx.ruleNodes.set(address, [o]);
  return address;
}

// One rule can be written in several schemas of the set (a profile and its
// base both require a field). It is reported for the first copy that is not
// skipped; `undefined` when every copy is skipped.
function activeAddress(
  ctx: Ctx,
  rule: RuleType,
  nodes: SchemaNode[],
  child?: string,
  key?: string,
): RuleAddress | undefined {
  let first: RuleAddress | undefined;
  let skipped: RuleAddress | undefined;
  const active: SchemaNode[] = [];
  for (const o of nodes.length > 0 ? nodes : [undefined]) {
    const address = addressOf(ctx, rule, o, child, key);
    if (isSkipped(ctx.config, address)) {
      skipped ??= address;
      continue;
    }
    first ??= address;
    if (o) active.push(o);
  }
  if (first) {
    // The issue is reported once, with the paths of every copy still in force.
    if (active.length > 0) ctx.ruleNodes.set(first, active);
    return first;
  }
  if (skipped) noteNotChecked(ctx, skipped);
  return undefined;
}

// The node that declares what this element is — where its `type` / `format` /
// `empty` rules are written.
function typeNode(schemaSet: SchemaNode[]): SchemaNode | undefined {
  return schemaSet.find((o) => o.el.type !== undefined) ?? schemaSet[0];
}

// ─── schema-set model ────────────────────────────────────────────────────────

// At each scope we carry a SchemaSet: one SchemaNode per schema currently active.
// At root: each node wraps a whole FHIRSchema. Below root: each node wraps a
// FHIRSchemaElement (the child def from the parent's `elements`).
type SchemaNode = {
  // The element/schema rules in effect at this scope.
  el: FHIRSchemaElement;
  // Identity of the definition these rules come from (the schema or element
  // object itself). Two nodes of one set with the same `def` are one node:
  // reaching a definition again adds an origin instead of a second copy, so
  // its rules run once.
  def: object;
  // How this node was reached: the node it was stepped from, and the step.
  // More than one when the definition was reached by several routes.
  origins: Origin[];
  // Which input schema this node traces back to (for issue.schema): the root
  // of the first route.
  source?: string;
  // The address of these rules: the schema they are written in and the place
  // inside it (`address.state`, `component:FlowRate.code`; '' for the schema
  // root). Unknown for the Element of a `_field` payload.
  declared?: string;
  at?: string;
  // The schema these rules are written in. A reference found here (`type`, `base`,
  // `profiles`, a target) is resolved from it: `await ctx.resolve(ref, owner)`.
  owner?: FHIRSchema;
};

type Origin = { parent?: SchemaNode; step: SchemaStep };

function sameStep(a: SchemaStep, b: SchemaStep): boolean {
  if (a.step !== b.step) return false;
  const x = a as Record<string, unknown>;
  const y = b as Record<string, unknown>;
  return x.schema === y.schema && x.name === y.name && x.via === y.via && x.path === y.path;
}

// Add `node` to `set` — or, when its definition is already there, add its
// origins to the node that is. The first occurrence keeps its place, so a set
// stays base-first.
function addNode(set: SchemaNode[], node: SchemaNode): SchemaNode {
  for (const existing of set) {
    if (existing.def !== node.def) continue;
    for (const origin of node.origins) {
      const known = existing.origins.some(
        (o) => o.parent === origin.parent && sameStep(o.step, origin.step),
      );
      // Replaced, never pushed to: item nodes share the array of their array node.
      if (!known) existing.origins = [...existing.origins, origin];
    }
    return existing;
  }
  set.push(node);
  return node;
}

// ─── entry point ───────────────────────────────────────────────────────────

export async function validate(
  ctx: Context,
  data: unknown,
  options?: ValidateOptions,
): Promise<ValidationResult> {
  refuseRemovedOptions(options);
  return validateOnce(ctx, data, options);
}

// The resolve of one validation: every definition is asked of `ctx.fhirschema` where the walk
// needs it, and the answer is kept for the rest of the call under the exact question — the
// reference as written, in the package it is written in (DESIGN.md §11.2). A question in
// flight is shared. Nothing outlives the call: the cache of `ctx.fhirschema` does that.
//
// One definition is one object for the whole call: the walk joins what it reaches by more
// than one route by identity (a base met through two profiles is one node). Two questions
// may be answered with two objects for one definition — the cache of the context evicted
// its translation between them, or the source answers with copies — so the answers of the
// call are joined here by the definition they are: package, url, version.
function callResolve(user: DefinitionResolver): SchemaLookup {
  const answers = new Map<string, Promise<FHIRSchema | undefined>>();
  const definitions = new Map<string, FHIRSchema>();
  const one = (schema: FHIRSchema | undefined): FHIRSchema | undefined => {
    if (!schema || typeof schema.url !== 'string') return schema;
    const id = JSON.stringify([
      schema.package_name ?? null,
      schema.package_version ?? null,
      schema.url,
      schema.version ?? null,
    ]);
    const known = definitions.get(id);
    if (known) return known;
    definitions.set(id, schema);
    return schema;
  };
  return (ref, from) => {
    if (typeof ref !== 'string') return Promise.resolve(undefined);
    const within = packageRefOf(from);
    // One question per url, version and package: `Patient` and the core url of Patient are
    // the same question.
    const { url, version } = refOfQuestion(ref);
    const key = JSON.stringify([
      url,
      version ?? null,
      within?.name ?? null,
      within?.version ?? null,
    ]);
    let answer = answers.get(key);
    if (!answer) {
      answer = user(url, {
        ...(version ? { version } : {}),
        ...(within ? { sourceContext: { package: within } } : {}),
      }).then(one);
      answers.set(key, answer);
    }
    return answer;
  };
}

function packageRefOf(from: FHIRSchema | undefined): PackageRef | undefined {
  return from?.package_name && from.package_version
    ? { name: from.package_name, version: from.package_version }
    : undefined;
}

async function validateOnce(
  ctx: Context,
  data: unknown,
  options: ValidateOptions | undefined,
): Promise<ValidationResult> {
  // Build the per-call session from the system context + options. The addresses of `skip`
  // and `severity` are checked here, through `resolve`; the addresses of `replace` when the
  // schema they name is answered (a replacement for US Core 3.1.0 does not make the
  // package manager install US Core 3.1.0).
  // Called as a method of the port: a `fhirschema` given by an application may be an object
  // that reads `this`.
  const asked = callResolve((url, asked) => ctx.fhirschema.resolve(url, asked));
  const config = await compileConfig(ctx.settings, (ref) => asked(ref));
  // The first error of `resolve` (or of a wrong `replace` entry met on an answer) is the
  // error of the validation — also when it is raised inside the FHIRPath engine, which
  // reports what fails in an expression as fs602 and goes on.
  let failure: { error: unknown } | undefined;
  // A schema is marked when its check has passed, not before: one that failed is not "done".
  const replacementsChecked = new WeakSet<object>();
  const answered: SchemaLookup = async (ref, from) => {
    try {
      const schema = await asked(ref, from);
      if (schema && !replacementsChecked.has(schema)) {
        await checkReplacementsFor(config, schema);
        replacementsChecked.add(schema);
      }
      return schema;
    } catch (error) {
      failure ??= { error };
      throw error;
    }
  };
  const resolve = answered;
  const session: Ctx = {
    resolve: versionAware(resolve, config.versions),
    asWritten: resolve,
    settings: ctx.settings ?? {},
    config,
    opts: options ?? {},
    fhirpath: undefined,
    notEvaluated: new Set(),
    targetsNotResolved: new Set(),
    elementProfilesNotResolved: new Set(),
    notChecked: new Map(),
    replaced: new Map(),
    deferred: [],
    bundleTargets: { root: data },
    bundles: [],
    bundlesOf: new WeakMap(),
    conformance: new WeakMap(),
    own: { refs: new Set() },
    refsOf: new WeakMap(),
    issues: [],
    resource: data,
    rootResource: data,
    currentResourceType: resourceTypeOf(data),
    now: (options?.now ?? new Date()).getTime(),
    nodesOf: new WeakMap(),
    shadowOf: new WeakMap(),
    narratives: new Map(),
    ruleNodes: new WeakMap(),
    boundValues: new WeakSet(),
    bundleIndexes: new WeakMap(),
    resolveIndexes: new WeakMap(),
    linkTargets: new WeakMap(),
    slicesWithoutUrl: new WeakMap(),
    derived: await derivedOf(ctx),
  };
  if (!Number.isFinite(session.now))
    throw new Error('fhirschema validator: options.now is not a date');
  session.fhirpath = await fhirpathFor(resolve, ctx, session);

  try {
    await runValidation(session, options?.profiles ?? [], data);
  } catch (error) {
    throw failure ? failure.error : error;
  }
  if (failure) throw failure.error;
  const deferred = session.deferred;

  // Normalize severity: default 'error' if not set by emit site.
  for (const i of session.issues) {
    if (i.severity === undefined) i.severity = 'error';
  }

  const result: ValidationResult = {
    valid: session.issues.every((i) => i.severity !== 'error'),
    issues: session.issues,
  };
  if (session.notChecked.size > 0) result.notChecked = [...session.notChecked.values()];
  if (session.replaced.size > 0) result.replaced = [...session.replaced.values()];
  if (deferred.length > 0) result.deferred = deferred;
  return result;
}

// `validate` asks no engine: what needs a terminology service or a store of resources is
// returned in `result.deferred` and answered by `resolveDeferred`. The options that used
// to take the engines are refused, not ignored — ignored, the bindings of a caller who
// still passes them would silently stop being checked.
// The engines live in the context now: an option that used to carry one is refused, not
// ignored — ignored, a caller who still passes it would silently lose the check.
const MOVED_TO_CONTEXT = [
  'terminology',
  'referenceResolver',
  'fhirpath',
  'resolveReference',
] as const;
function refuseRemovedOptions(options: ValidateOptions | undefined): void {
  for (const name of MOVED_TO_CONTEXT) {
    if (options && (options as Record<string, unknown>)[name] !== undefined) {
      throw new Error(
        `fhirschema validator: options.${name} was removed — give it to createContext({ ${name} })`,
      );
    }
  }
}

// `skip` and `severity` were applied when the check was collected; what is left of
// `addIssue` is why the rule applied here.
function withSchemaPaths(issue: ValidationIssue, item: Deferred): ValidationIssue {
  if (item.schemaPaths) {
    issue.schemaPaths = item.schemaPaths.map((path) => path.map((step) => ({ ...step })));
    if (item.schemaPathsOmitted !== undefined) issue.schemaPathsOmitted = item.schemaPathsOmitted;
  }
  return issue;
}

// A check is answered later, maybe by another process, from the result alone: why its
// rule applied is written on it when it is collected.
function defer(ctx: Ctx, item: Deferred): void {
  const nodes = ctx.ruleNodes.get(item.rule);
  if (nodes) attachSchemaPaths(item, nodes);
  ctx.deferred.push(item);
}

/**
 * Answers the deferred checks of a result — or of many results at once — with the
 * engines of the context (`ctx.terminology`, `ctx.referenceResolver`), and returns the result(s) with the findings added: `issues` grows,
 * `deferred` keeps only the checks no engine was given for, `valid` is counted again.
 * The input is not changed.
 *
 * With many results every distinct question is still asked once, and an engine that
 * takes a batch (`validateCodes`, `resolveMany`) is called once for all of them: validate
 * a thousand resources first, then ask the terminology server and the database once.
 */
export async function resolveDeferred(
  ctx: Context,
  result: ValidationResult,
): Promise<ValidationResult>;
export async function resolveDeferred(
  ctx: Context,
  results: ValidationResult[],
): Promise<ValidationResult[]>;
export async function resolveDeferred(
  ctx: Context,
  input: ValidationResult | ValidationResult[],
): Promise<ValidationResult | ValidationResult[]> {
  const engines: DeferredEngines = {
    ...(ctx.terminology ? { terminology: ctx.terminology } : {}),
    ...(ctx.referenceResolver ? { referenceResolver: ctx.referenceResolver } : {}),
    resolve: (url, asked) => ctx.fhirschema.resolve(url, asked),
  };
  const results = Array.isArray(input) ? input : [input];
  // One check may be in several results (the same result given twice): each owner gets
  // what the check found.
  const owners = new Map<Deferred, number[]>();
  results.forEach((result, i) => {
    for (const item of result.deferred ?? []) {
      const list = owners.get(item);
      if (!list) owners.set(item, [i]);
      else if (!list.includes(i)) list.push(i);
    }
  });
  const ownersOf = (item: Deferred) => owners.get(item) ?? [];
  const { found, left, unanswered } = await settle([...owners.keys()], engines);
  const out = results.map((result): ValidationResult => {
    const { deferred: _deferred, ...rest } = result;
    return { ...rest, issues: [...result.issues] };
  });
  // One finding per value: a coding two bindings judge (a profile and its base) gets one
  // wrong display, not two — as the Java validator reports it.
  const seen = out.map(() => new Set<string>());
  for (const { item, issues } of found) {
    for (const at of ownersOf(item)) {
      const target = out[at] as ValidationResult;
      for (const issue of issues) {
        if (issue.code === FS.INVALID_DISPLAY) {
          const key = issue.path.join('\u0001');
          if (seen[at]?.has(key)) continue;
          seen[at]?.add(key);
        }
        target.issues.push(withSchemaPaths(issue, item));
      }
    }
  }
  for (const item of left) {
    for (const at of ownersOf(item)) {
      const target = out[at] as ValidationResult;
      if (target.deferred) target.deferred.push(item);
      else target.deferred = [item];
    }
  }
  // Asked, and the engine could not tell: not checked, and why — never a silent pass.
  for (const { item, reason } of unanswered) {
    for (const at of ownersOf(item)) notCheckedAt(out[at] as ValidationResult, item, reason);
  }
  for (const result of out) result.valid = result.issues.every((i) => i.severity !== 'error');
  return Array.isArray(input) ? out : (out[0] as ValidationResult);
}

// A check asked and not answered: not checked, and why — the same rule and reason once,
// with a count.
function notCheckedAt(target: ValidationResult, item: Deferred, reason: string): void {
  const list = target.notChecked ? [...target.notChecked] : [];
  const same = list.findIndex(
    (n) =>
      n.rule === item.rule.rule &&
      n.schema === item.rule.schema &&
      n.path === item.rule.path &&
      n.key === item.rule.key &&
      n.reason === reason,
  );
  if (same >= 0) {
    const n = list[same] as NotChecked;
    list[same] = { ...n, count: n.count + 1 };
  } else list.push({ ...item.rule, count: 1, reason });
  target.notChecked = list;
}

// The default engine is built for each validation and kept nowhere: its type model asks the
// resolve of this validation, so a failure of that resolve is the failure of this validation
// and of no other. Building one costs about 15 µs (the package is imported once).
async function fhirpathFor(
  resolve: SchemaLookup,
  ctx: Context,
  session: Pick<Ctx, 'bundlesOf' | 'resolveIndexes'>,
): Promise<FHIRPathEvaluator | undefined> {
  if (ctx.fhirpath === false) return undefined;
  const resolveReference = resolveWithin(session, ctx.resolveReference);
  // An engine of the context is built once and serves every validation: what belongs to
  // this one — the Bundles `resolve()` looks in, the lookup that notes the first error of
  // this validation — is given to it with each call.
  if (ctx.fhirpath) {
    const given = ctx.fhirpath;
    const call: FHIRPathCall = {
      resolveReference,
      schemas: {
        resolve: (ref, asked) => {
          const { url, options } = questionOf(ref, asked);
          const within = options?.sourceContext?.package;
          return resolve(
            options?.version ? `${url}|${options.version}` : url,
            within
              ? ({ package_name: within.name, package_version: within.version } as FHIRSchema)
              : undefined,
          );
        },
      },
    };
    return {
      evaluate: (expression, root, variables, node) =>
        given.evaluate(expression, root, variables, node, call),
    };
  }
  const { createAtomicFhirpath } = await import('./fhirpath-atomic.js');
  return createAtomicFhirpath(resolve, {
    resolveReference,
    ...(ctx.onTrace ? { onTrace: ctx.onTrace } : {}),
  });
}

// What `resolve()` of an invariant finds beyond the resource itself. The engine looks in
// `%rootResource` — its `contained`, its entries when it is a Bundle — and asks this for
// the rest. An entry of a Bundle is its own `%rootResource`, so the Bundles around it are
// searched here, the nearest first; then the caller's `resolveReference`.
function resolveWithin(
  session: Pick<Ctx, 'bundlesOf' | 'resolveIndexes'>,
  external: ResolveReference | undefined,
): ResolveReference {
  const around = (resource: unknown): object[] | undefined =>
    resource !== null && typeof resource === 'object' ? session.bundlesOf.get(resource) : undefined;
  return (request) => {
    if (typeof request.reference === 'string') {
      for (const bundle of around(request.rootResource) ?? around(request.resource) ?? []) {
        const found = entryForResolve(session.resolveIndexes, bundle, request.reference);
        if (found) return found;
      }
    }
    return external?.(request);
  };
}

// The entry `resolve()` means, read the way the engine reads its own Bundle: the one
// entry with that `fullUrl`, else the one resource of that type and id — whatever the
// base of its `fullUrl`. (A reference VALIDATED against a list of targets is stricter:
// `bundleEntry`, §5.10. The Java validator has the same two readings.)
type ResolveIndex = { byFullUrl: Map<string, object | null>; byTypeId: Map<string, object | null> };
const TYPE_AND_ID = /^[A-Z][A-Za-z]+\/[A-Za-z0-9\-.]{1,64}$/;

function entryForResolve(
  resolveIndexes: WeakMap<object, ResolveIndex>,
  bundle: object,
  reference: string,
): object | undefined {
  let index = resolveIndexes.get(bundle);
  if (!index) {
    index = { byFullUrl: new Map(), byTypeId: new Map() };
    resolveIndexes.set(bundle, index);
    // Two entries under one key: the key means neither.
    const put = (map: Map<string, object | null>, key: string, resource: object) =>
      map.set(key, map.has(key) ? null : resource);
    const entries = (bundle as { entry?: unknown }).entry;
    for (const entry of Array.isArray(entries) ? entries : []) {
      const resource = entry !== null && typeof entry === 'object' ? entry.resource : undefined;
      if (resource === null || typeof resource !== 'object' || Array.isArray(resource)) continue;
      if (typeof entry.fullUrl === 'string') put(index.byFullUrl, entry.fullUrl, resource);
      if (typeof resource.resourceType === 'string' && typeof resource.id === 'string') {
        put(index.byTypeId, `${resource.resourceType}/${resource.id}`, resource);
      }
    }
  }
  const byFullUrl = index.byFullUrl.get(reference);
  if (byFullUrl) return byFullUrl;
  return TYPE_AND_ID.test(reference) ? (index.byTypeId.get(reference) ?? undefined) : undefined;
}

// Collect the SchemaSet and walk, into the given session. Reused for inner
// resources (Bundle.entry, contained) with a child session.
async function runValidation(ctx: Ctx, profiles: string[], data: unknown): Promise<void> {
  const schemaSet = await collectSchemaSet(ctx, profiles, data);
  if (schemaSet.length > 0) {
    await walkResource(ctx, schemaSet, data);
  }
}

// A resource, from its root: the walk, then what can only be said once all of it is seen.
async function walkResource(ctx: Ctx, schemaSet: SchemaNode[], data: unknown): Promise<void> {
  await walkObject(ctx, schemaSet, data, [], true);
  checkContainedAreReferenced(ctx, data);
}

const INTERNAL_REFERENCE_TYPES = new Set(['uri', 'url', 'canonical', 'oid', 'uuid']);
const NARRATIVE_LINK = /\b(?:href|src)\s*=\s*(["'])(#[^"']*)\1/g;

// An internal reference in the value of a primitive: a uri-like value that starts with
// `#`, a link or an image of the narrative that points into the resource.
function noteInternalReference(ctx: Ctx, type: string, value: unknown): void {
  if (typeof value !== 'string') return;
  if (type === 'xhtml') {
    for (const link of value.matchAll(NARRATIVE_LINK)) ctx.own.refs.add(link[2] as string);
  } else if (value.startsWith('#') && INTERNAL_REFERENCE_TYPES.has(type)) {
    ctx.own.refs.add(value);
  }
}

// The narrative: the text is read as XHTML and held to what FHIR allows in it
// (`checkNarrative`), and its links into the resource have to lead somewhere.
// DESIGN.md §5.19.
const NARRATIVE_CODE = {
  syntax: FS.INVALID_XHTML,
  content: FS.NARRATIVE_CONTENT,
  url: FS.NARRATIVE_URL,
  empty: FS.NARRATIVE_EMPTY,
} as const;

function checkNarrativeText(ctx: Ctx, text: string, path: (string | number)[]): void {
  // Skipped as a whole: the text is not read.
  if (ruleOff(ctx, { rule: 'narrative' })) return;
  let report = ctx.narratives.get(text);
  if (!report) {
    report = checkNarrative(text);
    ctx.narratives.set(text, report);
  }
  for (const finding of report.findings) {
    addIssue(ctx, {
      code: NARRATIVE_CODE[finding.key],
      path,
      rule: { rule: 'narrative', key: finding.key },
      message: finding.message,
      ...(finding.got !== undefined && { got: finding.got }),
    });
  }
  const missing = new Set<string>();
  for (const link of report.links) {
    if (missing.has(link.raw) || narrativeLinkResolves(ctx, link.raw.slice(1), link.image))
      continue;
    missing.add(link.raw);
    addIssue(ctx, {
      code: FS.NARRATIVE_LINK,
      path,
      rule: { rule: 'narrative', key: 'link' },
      message: `${link.image ? 'the image' : 'the link'} ${link.raw} leads to nothing in the resource`,
      expected: 'the id of an element of the resource, or an id in its narrative',
      got: link.raw,
    });
  }
}

// What `#x` in a narrative can point to: the `id` of any element of the resource — its
// own, an element's, a contained resource's — and, in any narrative of it, the `id` of an
// element or the `name` of an `<a>`.
type LinkTargets = { ids: Set<string>; names: Set<string> };

function linkTargetsOf(ctx: Ctx, resource: object): LinkTargets {
  let targets = ctx.linkTargets.get(resource);
  if (targets) return targets;
  targets = { ids: new Set(), names: new Set() };
  ctx.linkTargets.set(resource, targets);
  const todo: unknown[] = [resource];
  while (todo.length > 0) {
    const value = todo.pop();
    if (value === null || typeof value !== 'object') continue;
    if (Array.isArray(value)) {
      for (const item of value) todo.push(item);
      continue;
    }
    for (const [key, child] of Object.entries(value)) {
      if (typeof child === 'string') {
        if (key === 'id') targets.ids.add(child);
        else if (key === 'div') {
          const anchors = narrativeAnchors(child);
          for (const id of anchors.ids) targets.ids.add(id);
          for (const name of anchors.names) targets.names.add(name);
        }
      } else if (child !== null && typeof child === 'object') {
        todo.push(child);
      }
    }
  }
  return targets;
}

// The name is looked up as written, then percent-decoded. An image is found by an id
// only: the name of an anchor is a place in the text, not something to show. A link
// that leads nowhere in its resource may lead into a Bundle around it.
function narrativeLinkResolves(ctx: Ctx, name: string, image: boolean): boolean {
  const names = [name];
  try {
    const decoded = decodeURIComponent(name);
    if (decoded !== name) names.push(decoded);
  } catch {
    // not percent-encoding: the name as written is all there is
  }
  const within = (holder: unknown): boolean => {
    if (holder === null || typeof holder !== 'object') return false;
    const targets = linkTargetsOf(ctx, holder);
    return names.some((n) => targets.ids.has(n) || (!image && targets.names.has(n)));
  };
  if (within(ctx.resource) || within(ctx.container)) return true;
  return !image && bundlesAround(ctx).some(within);
}

// dom-3: a contained resource is referred to from elsewhere in the resource, or itself
// refers to the resource that contains it. Checked in code, not through FHIRPath: the
// published expression looks at `reference` and at uri-like values only where the engine
// can tell their type, and misses a link from the narrative, a canonical of a contained
// resource, a value in the extension of a primitive. (The reference validator does not
// evaluate the expression either.)
//
// "Elsewhere" is anywhere in the container outside the contained resource itself — the
// container's own elements or another contained resource. A resource without an `id`
// cannot be referred to.
function checkContainedAreReferenced(ctx: Ctx, data: unknown): void {
  const checks = ctx.own.containedReferenced;
  if (!checks || checks.length === 0 || ctx.own.partial) return;
  if (data === null || typeof data !== 'object') return;
  const contained = (data as { contained?: unknown }).contained;
  if (!Array.isArray(contained) || contained.length === 0) return;
  const refs: Array<Set<string>> = [];
  for (const item of contained) {
    const own = item !== null && typeof item === 'object' ? ctx.refsOf.get(item) : undefined;
    // Not walked as a resource (its type is not known): what it refers to is not known,
    // so nothing can be said about the others either.
    if (!own) return;
    refs.push(own);
  }
  const orphans: number[] = [];
  contained.forEach((item, i) => {
    if (refs[i]?.has('#')) return;
    const id = (item as { id?: unknown }).id;
    if (typeof id === 'string') {
      const ref = `#${id}`;
      if (ctx.own.refs.has(ref) || refs.some((other, j) => j !== i && other.has(ref))) return;
    }
    orphans.push(i);
  });
  // Every invariant given to the check is reported on its own, at its own level.
  for (const check of checks) {
    const severity: IssueSeverity =
      check.def.severity === 'warning' || check.def.severity === 'information'
        ? check.def.severity
        : 'error';
    for (const i of orphans) {
      addIssue(ctx, {
        code: FS.INVARIANT_VIOLATED,
        severity,
        path: ['contained', i],
        schema: check.node.source,
        rule: check.rule,
        expected: check.key,
        message: check.def.human,
      });
    }
  }
}

// Re-validate a nested object that fills a Resource-typed slot and carries its
// own `resourceType`, as if it were a root. Returns true when it handled the
// scope (the caller then stops). Gated on the scope's *element type being a
// Resource* — not the bare presence of a `resourceType` key — so a plain field
// named `resourceType` on a non-resource type stays an ordinary element.
//
// The outer schemaSet are inherited into the inner walk, so a constraint a
// Bundle/profile imposes on this resource slot still applies to the inner
// resource (then re-pathed under the current scope).
async function tryInnerResource(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  obj: Record<string, unknown>,
  path: (string | number)[],
): Promise<boolean> {
  if (typeof obj.resourceType !== 'string') return false;
  const type = pickType(schemaSet);
  const owner = schemaSet.find((o) => o.el.type)?.owner;
  if (!type || !(await isResourceType(ctx, type, owner))) return false;
  if (!(await ctx.resolve(obj.resourceType))) return false;

  // A contained resource is rooted in its container — the resource it is directly in,
  // also when that one is contained itself (dom-2 forbids that; the Java validator roots
  // it the same way). A resource carried any other way (an entry of a Bundle, a
  // parameter) is its own root.
  const container = path[0] === 'contained' ? ctx.resource : undefined;
  const innerCtx: Ctx = {
    ...ctx,
    issues: [],
    deferred: [],
    own: { refs: new Set() },
    resource: obj,
    rootResource: container ?? obj,
    currentResourceType: obj.resourceType,
    container,
    bundles: bundlesAround(ctx),
    slot: { nodes: new Set(schemaSet), resource: ctx.resource, rootResource: ctx.rootResource },
  };
  ctx.refsOf.set(obj, innerCtx.own.refs);
  ctx.bundlesOf.set(obj, innerCtx.bundles);
  const innerOverlays = await collectSchemaSet(innerCtx, [], obj);
  await walkResource(innerCtx, [...schemaSet, ...innerOverlays], obj);
  // Pushed directly, not through addIssue: skip / severity were already
  // applied inside the inner resource.
  for (const i of innerCtx.issues) {
    ctx.issues.push({ ...i, path: [...path, ...i.path] });
  }
  for (const d of innerCtx.deferred) {
    ctx.deferred.push({ ...d, path: [...path, ...d.path] });
  }
  return true;
}

// The Bundles around a resource carried by the one being walked.
function bundlesAround(ctx: Ctx): object[] {
  const holder = ctx.resource as { resourceType?: unknown } | null;
  return holder !== null && typeof holder === 'object' && holder.resourceType === 'Bundle'
    ? [holder, ...ctx.bundles]
    : ctx.bundles;
}

// Whether `type` is the type of a resource: its definition, or one it is based on, says so.
async function isResourceType(ctx: Ctx, type: string, from?: FHIRSchema): Promise<boolean> {
  let cur: FHIRSchema | undefined = await ctx.resolve(type, from);
  // By the definition itself: two versions of one url are two definitions.
  const seen = new Set<FHIRSchema>();
  while (cur) {
    if (cur.kind === 'resource') return true;
    if (seen.has(cur)) break;
    seen.add(cur);
    cur = cur.base ? await ctx.resolve(cur.base, cur) : undefined;
  }
  return false;
}

// ─── canonical references ─────────────────────────────────────────────────────

// A canonical may pin a version: `url|version`. An empty version pins nothing.
function splitCanonical(ref: string): { url: string; version?: string } {
  const bar = ref.indexOf('|');
  if (bar < 0) return { url: ref };
  const version = ref.slice(bar + 1);
  return version ? { url: ref.slice(0, bar), version } : { url: ref.slice(0, bar) };
}

// The reference with the version the manifest (`settings.versions`) gives it. A reference
// that states a version keeps it. A type name (`Quantity`) is the name of
// `http://hl7.org/fhir/StructureDefinition/Quantity` and is pinned through that url.
function pinned(pins: Map<string, string>, ref: string): string {
  if (pins.size === 0) return ref;
  const { url, version } = splitCanonical(ref);
  if (version !== undefined) return ref;
  const own = pins.get(url);
  if (own !== undefined) return `${url}|${own}`;
  if (isTypeName(url)) {
    const core = pins.get(coreUrl(url));
    if (core !== undefined) return `${coreUrl(url)}|${core}`;
  }
  return ref;
}

// One question, as the reference is written (with the version the manifest gives it): the
// source answers `url|version` exactly. It is never asked again for the url alone — what
// the url alone answers is another definition, and checking by it under the name of the
// version asked for is a lie. What came back is checked too: a definition of another
// version, or of none, is not the one that was asked for, whoever answered with it.
function versionAware(resolve: SchemaLookup, pins: Map<string, string>): SchemaLookup {
  return async (ref, from) => {
    if (typeof ref !== 'string') return resolve(ref, from);
    const target = pinned(pins, ref);
    const found = await resolve(target, from);
    if (!found) return found;
    const { version } = splitCanonical(target);
    return version === undefined || versionOfDefinition(found) === version ? found : undefined;
  };
}

// What to say about a schema that was not found: the reference (with the version the
// manifest gave it), and — when the source has the url, in another version or without
// one — what it has. The url alone is asked for this message only: its answer is never
// used in place of what was asked for. `got` set means "the pinned version is not
// loaded": an error wherever it happens, `strict` or not. `got` is the url with the
// version the definition is of (its own, else its package's) — the reference that would
// have found it; a definition of no version is named by its url alone.
async function notFound(
  ctx: Ctx,
  ref: string,
  from?: FHIRSchema,
): Promise<{ expected: string; got?: string }> {
  const target = pinned(ctx.config.versions, ref);
  const { url, version } = splitCanonical(target);
  if (version === undefined) return { expected: target };
  const other = await ctx.asWritten(url, from);
  if (!other) return { expected: target };
  const has = versionOfDefinition(other);
  return { expected: target, got: has === undefined ? url : `${url}|${has}` };
}

// ─── schema-set collection ────────────────────────────────────────────────────

// Build the SchemaSet for a validation in one place: the explicit input schemas
// (the profiles of the options), then data-driven discovery from the resource
// itself (`data.resourceType` → base schema, `data.meta.profile[]` → profiles).
// Each entry brings its full inheritance chain.
async function collectSchemaSet(
  ctx: Ctx,
  profiles: string[],
  data: unknown,
): Promise<SchemaNode[]> {
  const schemaSet: SchemaNode[] = [];
  const strict = ctx.opts.strict === true;

  // The profiles the caller names: asked like any other definition; one not found is fs701.
  for (const ref of profiles) {
    await addResolvedProfile(ctx, ref, schemaSet, 'argument', { reportMissing: true, path: [] });
  }

  for (const declared of findDeclaredProfiles(data)) {
    if (declared.fromMeta && ctx.settings.metaProfiles === false) {
      noteNotChecked(ctx, { rule: 'profile', key: declared.ref });
      continue;
    }
    await addResolvedProfile(
      ctx,
      declared.ref,
      schemaSet,
      declared.fromMeta ? 'meta.profile' : 'resourceType',
      { reportMissing: strict, path: declared.path },
    );
  }

  return schemaSet;
}

// Add a schema the validation starts from, with its whole `base` chain.
async function addSchemas(
  ctx: Ctx,
  schema: FHIRSchema,
  source: string | undefined,
  out: SchemaNode[],
  via: SchemaRootVia,
): Promise<void> {
  const step: SchemaStep = { step: 'root', schema: schema.url ?? schema.name ?? '', via };
  await collectChain(ctx, schema, source, out, new Set(), { step });
}

async function addResolvedProfile(
  ctx: Ctx,
  ref: string,
  out: SchemaNode[],
  via: SchemaRootVia,
  missing: { reportMissing: boolean; path: (string | number)[]; schema?: string },
): Promise<void> {
  const resolved = await ctx.resolve(ref);
  if (resolved) {
    await addSchemas(ctx, resolved, resolved.url, out, via);
    return;
  }
  const what = await notFound(ctx, ref);
  if (!missing.reportMissing && what.got === undefined) return;
  addIssue(ctx, {
    code: FS.PROFILE_NOT_FOUND,
    path: missing.path,
    schema: missing.schema,
    rule: { rule: 'profile', key: ref },
    ...what,
  });
}

type DeclaredProfile = { ref: string; path: (string | number)[]; fromMeta?: true };

function findDeclaredProfiles(data: unknown): DeclaredProfile[] {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return [];

  const obj = data as { resourceType?: unknown; meta?: { profile?: unknown } };
  const out: DeclaredProfile[] = [];
  if (typeof obj.resourceType === 'string') {
    out.push({ ref: obj.resourceType, path: [] });
  }

  if (Array.isArray(obj.meta?.profile)) {
    for (const canonical of obj.meta.profile) {
      if (typeof canonical === 'string') {
        out.push({ ref: canonical, path: ['meta', 'profile'], fromMeta: true });
      }
    }
  }

  return out;
}

// Add `schema` and, before it, its `base` chain (base-first order). A schema
// already in the set only gains an origin: its bases hang off it already.
async function collectChain(
  ctx: Ctx,
  schema: FHIRSchema,
  source: string | undefined,
  out: SchemaNode[],
  visited: Set<FHIRSchema>,
  origin: Origin,
): Promise<void> {
  const existing = out.find((o) => o.def === schema);
  if (existing) {
    addNode(out, { ...existing, origins: [origin] });
    return;
  }
  // By the definition itself, not by its url: a profile whose base is another version of
  // its own url (`P|2.0.0` over `P|1.0.0`) has a base, and that base is applied. A loop
  // comes back to the same definition — one object for a whole validation (callResolve).
  if (visited.has(schema)) return;
  visited.add(schema);

  // A FHIRSchema's top-level `elements`/`required` act as an element-def at root.
  const node: SchemaNode = {
    el: {
      elements: schema.elements,
      required: schema.required,
      excluded: schema.excluded,
      constraint: schema.constraint,
    } as FHIRSchemaElement,
    def: schema,
    origins: [origin],
    source,
    declared: schema.url,
    at: '',
    owner: schema,
  };

  if (schema.base) {
    const parent = await ctx.resolve(schema.base, schema);
    if (!parent) {
      const rule: RuleAddress = { rule: 'profile', key: schema.base };
      ctx.ruleNodes.set(rule, [node]);
      addIssue(ctx, {
        code: FS.PROFILE_NOT_FOUND,
        path: [],
        schema: source,
        rule,
        ...(await notFound(ctx, schema.base, schema)),
      });
    } else {
      const step: SchemaStep = { step: 'base', schema: parent.url ?? schema.base };
      await collectChain(ctx, parent, source, out, visited, { parent: node, step });
    }
  }

  out.push(node);
}

// ─── core walker ───────────────────────────────────────────────────────────

async function walk(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  input: unknown,
  path: (string | number)[],
): Promise<void> {
  if (schemaSet.length === 0) return;

  // An element may take its content from another element (`elementReference`) and be
  // held to an element of a profile as well (`elementReference.profile`): DESIGN.md §5.15.
  // Cyclic references work because resolution happens fresh on each walk-in.
  const resolvedSchemas = await resolveElementReferences(
    ctx,
    schemaSet,
    Array.isArray(input) ? [...path, 0] : path,
  );

  const declaredArray = resolvedSchemas.some((o) => o.el.array === true);
  const self = typeNode(resolvedSchemas);

  // An element of a primitive type comes as a pair: the value and the `_field` half
  // (DESIGN.md §7). The `_field` half is walked here, the value below, like any value.
  const pair = input instanceof PrimitivePair ? input : undefined;
  const value = pair ? (pair.hasValue ? pair.value : undefined) : input;
  if (pair) {
    const rule = addressOf(ctx, 'primitive-extension', self);
    noteRulesUnderValue(ctx, resolvedSchemas, pair);
    if (pair.hasShadow) await walkShadow(ctx, pair, rule, resolvedSchemas);
    else if (pair.hasValue) {
      checkShadowRequired(ctx, resolvedSchemas, pair.shadowPath);
      await checkAbsentSlices(
        ctx,
        shadowSchemas(ctx.derived, [], resolvedSchemas),
        {},
        pair.shadowPath,
      );
    }
    if (!pair.hasValue) {
      if (pair.hasShadow) {
        await checkExtensionOnly(ctx, resolvedSchemas, path, pair.shadow);
        checkValueDemanded(ctx, resolvedSchemas, path, pair.shadow);
      } else {
        // `null` on both sides (or one array shorter than the other, and `null` here):
        // an element with nothing in it.
        addIssue(ctx, {
          code: FS.EMPTY_PRIMITIVE_ELEMENT,
          path,
          rule,
          expected: 'a value or an extension',
          got: 'null',
        });
      }
      return;
    }
    if (value === null) {
      // `"birthDate": null`: `null` is only a placeholder inside the two arrays of a
      // repeating primitive. An element without a value is written as `_field` alone.
      addIssue(ctx, {
        code: FS.UNEXPECTED_NULL,
        path,
        rule: addressOf(ctx, 'empty', self),
        expected: 'a value, or no property',
        got: 'null',
      });
      return;
    }
  }

  if (Array.isArray(value)) {
    if (!declaredArray) {
      addIssue(ctx, {
        code: FS.EXPECTED_ARRAY,
        path,
        rule: addressOf(ctx, 'type', self),
        expected: 'scalar',
        got: 'array',
      });
      return;
    }
    // FHIR rule: empty arrays are not allowed in JSON. If a collection is
    // empty the field must be omitted. (aidbox: type "empty-value")
    if (value.length === 0) {
      addIssue(ctx, {
        code: FS.UNEXPECTED_EMPTY_ARRAY,
        path,
        rule: addressOf(ctx, 'empty', self),
        expected: 'non-empty array',
        got: 0,
      });
      return;
    }
    checkArrayCardinality(ctx, resolvedSchemas, value, path);
    await walkArrayItems(ctx, resolvedSchemas, value, path);
    return;
  }

  if (declaredArray) {
    addIssue(ctx, {
      code: FS.EXPECTED_ARRAY,
      path,
      rule: addressOf(ctx, 'type', self),
      expected: 'array',
      got: jsTypeOf(value),
    });
    // The value is not walked: the references it may hold stay unknown (dom-3).
    ctx.own.partial = true;
    return;
  }

  // pattern[X] check (deep-partial) and fixed[X] check (strict equality).
  // Both run before the primitive/object branches so type checks still emit
  // their own issues independently.
  checkPatterns(ctx, resolvedSchemas, value, path);
  checkFixed(ctx, resolvedSchemas, value, path);
  checkValueConstraints(ctx, resolvedSchemas, value, path);

  // Terminology bindings (fs5xx): collected here, answered after the walk.
  await deferBindings(ctx, resolvedSchemas, value, path);
  if (checkCodeSystemAddress(ctx, resolvedSchemas, value, path)) {
    deferCode(ctx, resolvedSchemas, value, path);
  }

  // primitive / null / object
  const type = pickType(resolvedSchemas);

  if (type && isPrimitiveType(type)) {
    await notePrimitiveTypeProfiles(ctx, resolvedSchemas, type);
    if (value === null) return; // primitive extension placeholder
    if (typeof value === 'object') {
      // object/array where a primitive value was expected
      addIssue(ctx, {
        code: FS.EXPECTED_PRIMITIVE,
        path,
        rule: addressOf(ctx, 'type', self),
        expected: type,
        got: jsTypeOf(value),
      });
      return;
    }
    noteInternalReference(ctx, type, value);
    // With the `format` rule skipped only the JSON type is checked.
    const formatOff = ruleOff(ctx, addressOf(ctx, 'format', self));
    const format = formatOf(ctx, type, resolvedSchemas);
    const check = formatOff ? checkPrimitiveJsonType(type, value) : checkPrimitive(format, value);
    if (!check.ok && check.code) {
      addIssue(ctx, {
        code: check.code,
        path,
        rule: addressOf(ctx, ruleOfCode(check.code), self),
        expected: check.expected ?? type,
        got: jsTypeOf(value),
      });
      return;
    }
    // Invariants written on the element itself (us-core-1 on `effectiveDateTime`),
    // on a well-formed value. The type's own schema is not in the set — a primitive
    // is checked in code — so only what the element states runs here.
    if (ctx.fhirpath) {
      await checkConstraints(ctx, resolvedSchemas, value, path, { type });
    }
    if (type === 'xhtml' && typeof value === 'string') checkNarrativeText(ctx, value, path);
    return;
  }

  if (value === null) {
    // JSON properties never have null values; the one exception is the pair of arrays
    // of a repeating primitive, handled above.
    addIssue(ctx, {
      code: FS.UNEXPECTED_NULL,
      path,
      rule: addressOf(ctx, 'empty', self),
      expected: 'an object, or no property',
      got: 'null',
    });
    return;
  }
  if (typeof value !== 'object') {
    // primitive value where complex type was expected
    addIssue(ctx, {
      code: FS.EXPECTED_OBJECT,
      path,
      rule: addressOf(ctx, 'type', self),
      expected: type ?? 'object',
      got: jsTypeOf(value),
    });
    return;
  }

  await walkObject(ctx, resolvedSchemas, value as Record<string, unknown>, path, false);
}

async function walkObject(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  data: unknown,
  path: (string | number)[],
  atRoot: boolean,
  // Which of several profiles of the type to apply, when that is already decided: the
  // trial walks of `chooseTypeProfiles`.
  decided?: ProfileChoice,
): Promise<void> {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    // A non-object always fails here — including at root. (Previously root
    // returned silently, letting an array/scalar resource pass unvalidated.)
    addIssue(ctx, {
      code: FS.EXPECTED_OBJECT,
      path,
      rule: addressOf(ctx, 'type', typeNode(schemaSet)),
      expected: 'object',
      got: jsTypeOf(data),
    });
    return;
  }
  const obj = data as Record<string, unknown>;

  // Inner-resource walk (Bundle.entry.resource, contained[], Parameters
  // .parameter.resource). Handled before the rest of the scope.
  if (!atRoot && (await tryInnerResource(ctx, schemaSet, obj, path))) return;

  // Corner-case dispatch by current resource type (e.g. Bundle integrity +
  // entry.fullUrl), at the resource root. Keeps walkObject generic.
  // Awaited: a handler asks for definitions (the Bundle one does), and what it finds — or
  // the error of the source — belongs to this validation, not to a moment after it returned.
  if (atRoot && ctx.currentResourceType) {
    await RESOURCE_HANDLERS[ctx.currentResourceType]?.(ctx, obj, path);
  }

  // Expand schemaSet through `type` references: e.g. element typed `HumanName`
  // pulls in HumanName's elements as additional schemaSet at this scope.
  const choice = decided ?? (await chooseTypeProfiles(ctx, schemaSet, obj, path, atRoot));
  let expanded = await expandTypeSchemas(ctx, schemaSet, path, choice);
  ctx.nodesOf.set(obj, expanded);

  // Corner-case dispatch by current data type (e.g. Extension URL deref).
  for (const t of dataTypesOf(expanded)) {
    const handler = DATATYPE_HANDLERS[t];
    if (handler) expanded = await handler(ctx, expanded, obj, path);
  }

  // A profile cannot add an element: what only profiles name here is not one.
  expanded = withoutUndefinedChildren(ctx, expanded);

  // Reference target type check (fs1001) + resolver (fs1002). Operates on
  // schemaSet before expansion — `refers` lives on the parent element-def,
  // not on Reference's own elements.
  await checkReferenceTarget(ctx, schemaSet, obj, path);
  if (
    typeof obj.reference === 'string' &&
    obj.reference.startsWith('#') &&
    dataTypesOf(schemaSet).has('Reference')
  ) {
    ctx.own.refs.add(obj.reference);
  }

  // FHIRPath constraints (fs601). Skipped with `fhirpath: false`.
  if (ctx.fhirpath) {
    await checkConstraints(ctx, expanded, obj, path, await fhirpathNodeOf(ctx, schemaSet));
  }

  // Empty composite check (only at non-root). Continue afterwards — a
  // required-key check on an empty object still wants to report what's
  // missing, matching Graham java validator's output ("Object must have
  // some content" + "minimum required = 1, but only found 0").
  // An object with any key (incl. a lone `resourceType`, or a `_field` shadow
  // carrying id/extension) is NOT empty — only a truly `{}` object is.
  if (Object.keys(obj).length === 0 && !atRoot) {
    addIssue(ctx, {
      code: FS.UNEXPECTED_EMPTY_OBJECT,
      path,
      rule: addressOf(ctx, 'empty', typeNode(schemaSet)),
      expected: 'non-empty object',
    });
  }

  // Choice groups (value[x]): map parent → intersection of allowed variants.
  // Profile narrowing intersects; base widening is not allowed.
  const choiceGroups = collectChoiceGroups(ctx, expanded);
  // A resource slot a profile narrowed to several types is not a choice (below).
  const narrowedSlots = await takeNarrowedResourceSlots(ctx, expanded, choiceGroups);

  // Excluded keys union across the SchemaSet — any node forbidding the key
  // makes it forbidden globally.
  const excluded = collectStrings(expanded, (o) => o.el.excluded);

  // Required keys union across schemaSet.
  // A choice parent (key in `choiceGroups`) is satisfied by ANY variant.
  const required = collectStrings(expanded, (o) => o.el.required);
  for (const r of required) {
    // The rule is written wherever a schema lists `r` as required; it runs
    // unless every one of those copies is skipped.
    const rule = activeAddress(
      ctx,
      'required',
      expanded.filter((o) => o.el.required?.includes(r)),
      r,
    );
    if (!rule) continue;
    if (choiceGroups.has(r)) {
      // For a required choice parent, ANY declared variant present
      // satisfies the slot — even a narrowed-away one. Variant-not-allowed
      // is handled by checkChoiceGroups (fs801); we don't double-fire.
      const allVariants = collectChoiceVariants(expanded, r);
      const present = allVariants.some((v) => v in obj || `_${v}` in obj);
      if (!present) {
        addIssue(ctx, { code: FS.REQUIRED, path: [...path, r], rule, expected: r });
      }
      continue;
    }
    if (!(r in obj) && !(`_${r}` in obj)) {
      addIssue(ctx, { code: FS.REQUIRED, path: [...path, r], rule, expected: r });
    }
  }

  // Choice enforcement: at most one variant present (per parent), narrowed
  // choices respected.
  checkChoiceGroups(ctx, expanded, choiceGroups, obj, path);
  checkNarrowedResourceSlots(ctx, narrowedSlots, obj, path);

  // Slices that need an item, on elements that are not in the data.
  await checkAbsentSlices(ctx, expanded, obj, path);

  // Iterate over data keys (data-driven traversal).
  for (const key of Object.keys(obj)) {
    if (atRoot && key === 'resourceType') continue;

    const isShadow = key.startsWith('_') && key.length > 1;
    const baseKey = isShadow ? key.slice(1) : key;

    // Excluded keys: emit fs207 but otherwise stop (don't descend further).
    if (excluded.has(baseKey)) {
      const rule = activeAddress(
        ctx,
        'excluded',
        expanded.filter((o) => o.el.excluded?.includes(baseKey)),
        baseKey,
      );
      // With the rule skipped the key is an ordinary element again.
      if (rule) {
        addIssue(ctx, { code: FS.EXCLUDED_ELEMENT, path: [...path, key], rule, got: key });
        continue;
      }
    }

    const childSchemas = await findChildSchemas(ctx, expanded, baseKey);

    if (childSchemas.length === 0) {
      addIssue(ctx, { code: FS.UNKNOWN_ELEMENT, path: [...path, key], got: key });
      continue;
    }

    // modifierExtension must-understand: a system MUST understand every
    // modifier extension. "Understanding" is declarative — the URL is listed in
    // settings.understoodModifierExtensions — NOT "the URL resolves" (resolving
    // a definition ≠ implementing its meaning). Opt-in via
    // settings.errorOnUnknownModifierExtension (off by default).
    if (
      baseKey === 'modifierExtension' &&
      ctx.settings.errorOnUnknownModifierExtension &&
      Array.isArray(obj[key])
    ) {
      const understood = new Set(ctx.settings.understoodModifierExtensions ?? []);
      const items = obj[key] as unknown[];
      for (let i = 0; i < items.length; i++) {
        const url = (items[i] as { url?: unknown } | null)?.url;
        if (typeof url !== 'string') continue;
        if (!understood.has(url)) {
          addIssue(ctx, {
            code: FS.MODIFIER_EXTENSION_NOT_UNDERSTOOD,
            severity: 'error',
            path: [...path, key, i],
            rule: { rule: 'extension', key: url },
            expected: url,
          });
        }
      }
    }

    // A primitive is two JSON properties: the value in `field`, its id and extensions
    // in `_field`. Both lead to ONE element, walked once (DESIGN.md §7).
    const type = pickType(childSchemas);
    const primitive = type !== undefined && isPrimitiveType(type);
    if (isShadow && !primitive) {
      // `_field` is only valid for primitive-typed fields.
      addIssue(ctx, {
        code: FS.INVALID_PRIMITIVE_EXTENSION,
        path: [...path, key],
        rule: addressOf(ctx, 'primitive-extension', typeNode(childSchemas)),
        expected: 'primitive field',
        got: type,
      });
      continue;
    }
    if (primitive) {
      if (isShadow) {
        // A value of a system type is bare: it has no `id` and no `extension`, so there
        // is nothing a `_field` could hold. Skipped by default (DEFAULT_CONFIG) — real
        // systems do put extensions on `Resource.id`; docs/system-types.md.
        const bare = childSchemas.find((o) => isSystemType(o.el.type));
        if (bare) {
          addIssue(ctx, {
            code: FS.EXTENSION_ON_SYSTEM_VALUE,
            severity: 'warning',
            path: [...path, key],
            rule: addressOf(ctx, 'system-value', bare),
            expected: 'no id or extension on a value of a system type',
            got: bare.el.type,
          });
        }
        // The element is walked at `field` when the value is there too.
        if (baseKey in obj) continue;
      }
      await walkPrimitiveField(ctx, childSchemas, obj, baseKey, path);
      continue;
    }

    await walk(ctx, childSchemas, obj[key], [...path, key]);
  }
}

// ─── corner-case dispatchers ────────────────────────────────────────────────
//
// Resource-type and data-type specific rules live here, out of the generic
// walkObject flow. Add an entry to register a new corner case.

const RESOURCE_HANDLERS: Record<
  string,
  (ctx: Ctx, obj: Record<string, unknown>, path: (string | number)[]) => Promise<void>
> = {
  Bundle: handleBundle,
};

const DATATYPE_HANDLERS: Record<
  string,
  (
    ctx: Ctx,
    expanded: SchemaNode[],
    obj: Record<string, unknown>,
    path: (string | number)[],
  ) => SchemaNode[] | Promise<SchemaNode[]>
> = {
  Attachment: handleAttachment,
  Extension: handleExtension,
};

// `Attachment.size` is the number of bytes of the content and `Attachment.hash` its
// SHA-1. With the content at hand — `data` — both are compared with it. Content behind
// `url` is not fetched. DESIGN.md §5.17.
//
//  - fs215 at `size`: not the size of `data`; or below zero, with or without `data`
//    (`integer64` from R5 on — an `unsignedInt` below zero is fs119 already).
//  - fs216 at `hash`: not the SHA-1 of `data`.
//
// A value that is not well-formed (`data` or `hash` not base64, `size` not a number) is
// reported as that and compared with nothing.
async function handleAttachment(
  ctx: Ctx,
  expanded: SchemaNode[],
  obj: Record<string, unknown>,
  path: (string | number)[],
): Promise<SchemaNode[]> {
  const { data, size, hash } = obj;
  if (size === undefined && hash === undefined) return expanded;

  // `size` is a number up to R4B and a string (integer64) from R5 on.
  const asText = pickType(await findChildSchemas(ctx, expanded, 'size')) === 'integer64';
  let stated: string | undefined;
  if (asText) {
    if (typeof size === 'string' && checkPrimitive('integer64', size).ok) stated = size;
  } else if (typeof size === 'number' && Number.isInteger(size) && size >= 0) {
    stated = String(size);
  }
  const content = typeof data === 'string' && isBase64(data) ? packBase64(data) : undefined;
  const digest = typeof hash === 'string' && isBase64(hash) ? packBase64(hash) : undefined;
  const negative = stated?.startsWith('-') === true;
  if (!negative && (content === undefined || (stated === undefined && digest === undefined))) {
    return expanded;
  }
  // Skipped: the content is not measured and not hashed.
  if (ruleOff(ctx, { rule: 'attachment' })) return expanded;

  if (negative) {
    addIssue(ctx, {
      code: FS.ATTACHMENT_SIZE_MISMATCH,
      path: [...path, 'size'],
      expected: 'a size of 0 or more',
      got: size,
    });
  } else if (stated !== undefined && content !== undefined) {
    const actual = base64Size(content);
    if (stated !== String(actual)) {
      addIssue(ctx, {
        code: FS.ATTACHMENT_SIZE_MISMATCH,
        path: [...path, 'size'],
        expected: actual,
        got: size,
      });
    }
  }
  if (digest !== undefined && content !== undefined) {
    const actual = toBase64(sha1(base64Bytes(content)));
    // Compared as bytes: the stated hash may be folded, or end in bits base64 ignores.
    if (toBase64(base64Bytes(digest)) !== actual) {
      addIssue(ctx, {
        code: FS.ATTACHMENT_HASH_MISMATCH,
        path: [...path, 'hash'],
        expected: actual,
        got: hash,
      });
    }
  }
  return expanded;
}

function resourceTypeOf(data: unknown): string | undefined {
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const rt = (data as { resourceType?: unknown }).resourceType;
    if (typeof rt === 'string') return rt;
  }
  return undefined;
}

function dataTypesOf(schemaSet: SchemaNode[]): Set<string> {
  const out = new Set<string>();
  for (const o of schemaSet) {
    const t = (o.el as { type?: string }).type;
    if (t) out.add(t);
  }
  return out;
}

// Bundle integrity + every entry's `fullUrl` must be an absolute URI. Runs once at the
// Bundle root. An empty `fullUrl` is a wrong uri already (fs120): not reported twice.
async function handleBundle(
  ctx: Ctx,
  obj: Record<string, unknown>,
  path: (string | number)[],
): Promise<void> {
  if (ruleOff(ctx, { rule: 'bundle' })) return;
  checkBundleIntegrity(ctx, obj, path);

  const entries = Array.isArray(obj.entry) ? obj.entry : [];
  for (let i = 0; i < entries.length; i++) {
    const fullUrl = (entries[i] as { fullUrl?: unknown } | null)?.fullUrl;
    if (typeof fullUrl !== 'string' || fullUrl === '') continue;
    if (!isAbsoluteUri(fullUrl)) {
      addIssue(ctx, {
        code: FS.FULLURL_NOT_ABSOLUTE,
        path: [...path, 'entry', i, 'fullUrl'],
        got: fullUrl,
      });
    }
    await checkRestFullUrl(ctx, entries[i], fullUrl, [...path, 'entry', i, 'fullUrl']);
  }
}

// A `fullUrl` that reads as the address of a resource on a REST server —
// `http(s)://…/<resource type>/<id>`, with or without `/_history/<version>` — has to be
// the address of the resource in the entry: it ends with that resource's type and id.
// The shape is the one the reference validator tests (`BaseValidator.URI_REGEX_XVER`):
// the whole value has to fit, so a query, a trailing slash, an id with `_` or longer
// than 64 characters make it some other address, about which nothing is said.
// DESIGN.md §5.14.
const REST_FULL_URL =
  /^https?:\/\/(?:[A-Za-z0-9\\.:%$_-]*\/)*([A-Za-z0-9]+)\/[A-Za-z0-9.-]{1,64}(?:\/_history\/[A-Za-z0-9.-]{1,64})?$/;

async function checkRestFullUrl(
  ctx: Ctx,
  entry: unknown,
  fullUrl: string,
  path: (string | number)[],
): Promise<void> {
  const resource = (entry as { resource?: unknown } | null)?.resource;
  const type = resourceTypeOf(resource);
  if (type === undefined) return;
  const named = REST_FULL_URL.exec(fullUrl)?.[1];
  if (named === undefined || !(await isNameOfResource(ctx, named))) return;
  const id = (resource as { id?: unknown }).id;
  // An id that is not a string is reported as that; an empty one is no id (fs120).
  if (id !== undefined && typeof id !== 'string') return;
  if (id === undefined || id === '') {
    addIssue(ctx, {
      code: FS.FULLURL_NOT_OF_RESOURCE,
      path,
      expected: `${type}/<id>`,
      got: fullUrl,
      message: `fullUrl is the address of a resource on a server, but the ${type} in the entry has no id`,
    });
    return;
  }
  const end = `/${type}/${id}`;
  if (fullUrl.endsWith(end)) return;
  addIssue(ctx, {
    code: FS.FULLURL_NOT_OF_RESOURCE,
    path,
    expected: end.slice(1),
    got: fullUrl,
    message: `fullUrl is the address of a resource on a server, so it has to end with ${end}`,
  });
}

// The name of a resource type, as a server uses it in an address: the registry knows a
// resource of this type by this name (a profile has a name of its own, and its type is
// another). `Resource` is one only where it has a base — from R5 on — as in the
// reference validator.
async function isNameOfResource(ctx: Ctx, name: string): Promise<boolean> {
  const schema = await ctx.resolve(name);
  return (
    schema !== undefined &&
    schema.kind === 'resource' &&
    schema.type === name &&
    schema.base !== undefined
  );
}

// An extension whose definition is not loaded, and that is let through all the same: a
// domain the caller allows, an example url with allowExampleExtensions, an url of
// extensionsWithoutDefinition. The lists are configuration (DEFAULT_CONFIG), not code.
function unknownExtensionAllowed(ctx: Ctx, url: string): boolean {
  const domains = ctx.settings.allowedExtensionDomains ?? [];
  if (domains.includes('any')) return true;
  if (domains.some((domain) => url.startsWith(domain))) return true;
  if (ctx.settings.allowExampleExtensions === true) {
    if (matchesUrl(ctx.config.exampleExtensionUrls, url)) return true;
  }
  return matchesUrl(ctx.config.extensionsWithoutDefinition, url);
}

// Extension URL dereferencing: when this scope is an Extension carrying an
// absolute `url` (any scheme — `http://…`, `urn:uuid:…`, `urn:oid:…`; isAbsoluteUri), pull its definition by URL and apply as extra schemaSet
// (so e.g. us-core-race sub-extensions validate). Short bare URLs (sub-extension
// names like "species") are NOT resolved — they collide with the resolver's
// `name` index and would deref to unrelated canonicals.
async function handleExtension(
  ctx: Ctx,
  expanded: SchemaNode[],
  obj: Record<string, unknown>,
  path: (string | number)[],
): Promise<SchemaNode[]> {
  if (typeof obj.url !== 'string' || !isAbsoluteUri(obj.url)) return expanded;
  // The `extension` rule is addressed by the extension's url. Skipped: the
  // definition is not looked up and only the base Extension shape is checked.
  const rule: RuleAddress = { rule: 'extension', key: obj.url };
  if (ruleOff(ctx, rule)) return expanded;
  // `Extension.url` is a uri, not a canonical: the data does not say which version of the
  // definition it means. The profiles may: a slice the item is in names the extension as
  // `url|version` (`type.profile`), and then that version is asked for — nothing else is put
  // in its place. Every version so named is asked for and applied: two profiles that pin
  // two versions both hold, whatever their order. Without a pin the manifest
  // (`settings.versions`) may say. Asked through `ctx.resolve` either way: what comes back
  // is checked against what was asked.
  const manifest = ctx.config.versions.get(obj.url);
  const pins = versionsOfSlices(expanded, obj.url);
  const asked = pins.length
    ? pins
    : [manifest === undefined ? obj.url : `${obj.url}|${manifest}`];
  const definitions: FHIRSchema[] = [];
  let unknown = false;
  for (const ref of asked) {
    const extSchema = await ctx.resolve(ref);
    if (extSchema) {
      definitions.push(extSchema);
      continue;
    }
    if (ref !== obj.url) {
      const what = await notFound(ctx, ref);
      if (what.got !== undefined) {
        addIssue(ctx, {
          code: FS.PROFILE_NOT_FOUND,
          path,
          rule: { rule: 'profile', key: obj.url },
          ...what,
        });
        continue;
      }
    }
    unknown = true;
  }
  if (unknown) {
    // Opportunistic: definition not available → warn (not error) and leave the
    // content unvalidated. (Bare sub-extension names are excluded above.)
    const severity =
      ctx.settings.errorOnUnknownExtension === true && !unknownExtensionAllowed(ctx, obj.url)
        ? 'error'
        : 'warning';
    addIssue(ctx, { code: FS.UNKNOWN_EXTENSION, severity, path, rule, got: obj.url });
  }
  if (definitions.length === 0) return expanded;
  const out = [...expanded];
  // Every version is judged. Two versions that say the same of this place (the same
  // contexts, the same slot) find the same thing: it is said once. What differs — another
  // list of contexts — is another finding and stays.
  const before = ctx.issues.length;
  for (const extSchema of definitions) {
    await checkExtensionModifier(ctx, extSchema, obj.url, path, rule);
    await checkExtensionContext(ctx, extSchema, obj, path, rule);
    await addSchemas(ctx, extSchema, extSchema.url, out, 'extension');
  }
  if (definitions.length > 1) {
    const said = new Set<string>();
    const found = ctx.issues.splice(before).filter((issue) => {
      const text = JSON.stringify(issue);
      if (said.has(text)) return false;
      said.add(text);
      return true;
    });
    ctx.issues.push(...found);
  }
  return out;
}

// The extension as the slices the item is in name it, where they pin a version: every
// distinct `url|version` stated, in the order of the statements.
function versionsOfSlices(nodes: SchemaNode[], url: string): string[] {
  const pins: string[] = [];
  for (const node of nodes) {
    const stated = (node.el as { url?: unknown }).url;
    if (typeof stated !== 'string') continue;
    const named = splitCanonical(stated);
    if (named.url === url && named.version !== undefined && !pins.includes(stated)) {
      pins.push(stated);
    }
  }
  return pins;
}

// A modifier extension stands in `modifierExtension`, any other in `extension` (fs1108, as
// Java EXTENSION_EXT_MODIFIER_Y / _N): the definition says which it is — `isModifier` of its
// root element, or of the nearest base that states it (a profile of an extension need not
// restate it). Every extension with a definition is judged, a nested one with an absolute
// url too (`extension.0.extension.0`, DESIGN.md §5.18 "Modifier slot"); a bare sub-extension
// name has no definition and does not get here.
async function checkExtensionModifier(
  ctx: Ctx,
  definition: FHIRSchema,
  url: string,
  path: (string | number)[],
  rule: RuleAddress,
): Promise<void> {
  const slot = path[path.length - 2];
  if (slot !== 'extension' && slot !== 'modifierExtension') return;
  const inModifierSlot = slot === 'modifierExtension';
  const modifier = await isModifierExtension(ctx, definition);
  // The base chain is broken or loops (an issue of its own says so): whether it is a
  // modifier is not known, and the reason says which.
  if (typeof modifier === 'string') return noteNotChecked(ctx, rule, modifier);
  if (modifier === inModifierSlot) return;
  addIssue(ctx, {
    code: FS.EXTENSION_MODIFIER_MISMATCH,
    path,
    rule,
    expected: inModifierSlot ? 'extension' : 'modifierExtension',
    got: slot,
    message: inModifierSlot
      ? `the extension ${url} is not a modifier: it stands in extension, not modifierExtension`
      : `the extension ${url} is a modifier: it stands in modifierExtension, not extension`,
  });
}

// `isModifier` of an extension definition: its own, or of the nearest base that states it.
// `false` only when the chain of bases ends normally without stating it; a string (the
// reason) when a base is not found or the chain loops — then it is not known.
async function isModifierExtension(ctx: Ctx, definition: FHIRSchema): Promise<boolean | string> {
  const seen = new Set<FHIRSchema>();
  let cur: FHIRSchema = definition;
  for (;;) {
    if (seen.has(cur)) return 'the base chain of the extension loops';
    if (cur.isModifier !== undefined) return cur.isModifier === true;
    seen.add(cur);
    if (!cur.base) return false;
    const next = await ctx.resolve(cur.base, cur);
    if (!next) return 'the base of the extension is not found';
    cur = next;
  }
}

// ─── where an extension may be used ──────────────────────────────────────────

// The definition of an extension says where it may stand (`context`), under which
// condition (`contextInvariant`) and, sometimes, for which versions of FHIR. Checked for
// every extension whose definition is found. DESIGN.md §5.18.
//
//  - fs1105: the definition is for other versions of FHIR than the one of the resource;
//  - fs1103: no context allows the element the extension stands on;
//  - fs1104: a context does, but a `contextInvariant` is not true there.
//
// All three are at the extension, rule `extension`, key — its url; warnings for a
// cross-version extension. What cannot be judged is not an error: the rule is listed as
// not checked (`unjudged` below says when).
async function checkExtensionContext(
  ctx: Ctx,
  definition: FHIRSchema,
  extension: Record<string, unknown>,
  path: (string | number)[],
  rule: RuleAddress,
): Promise<void> {
  const stated = definition.context;
  if (!stated || stated.length === 0) return;
  const slot = path[path.length - 2];
  if (slot !== 'extension' && slot !== 'modifierExtension') return;
  const hostPath = path.slice(0, -2);
  const host = valueAt(ctx.resource, hostPath);
  if (host === null || typeof host !== 'object') return;
  const lastKey = [...hostPath].reverse().find((segment) => typeof segment === 'string');
  const inShadow = typeof lastKey === 'string' && lastKey.startsWith('_');
  const nodes = (inShadow ? ctx.shadowOf : ctx.nodesOf).get(host);
  // The element was not walked with a schema: what it is is not known.
  if (!nodes) return noteNotChecked(ctx, rule);

  const url = extension.url as string;
  const severity: IssueSeverity | undefined = matchesUrl(ctx.config.crossVersionExtensions, url)
    ? 'warning'
    : undefined;
  const places = placesOf(ctx, hostPath, nodes);
  if ([...places].some((place) => ctx.config.freeExtensionPlaces.has(place))) return;

  const version = await fhirVersionOf(ctx);
  let unjudged = false;
  if (hasVersionRange(definition)) {
    // Which version this is is not known: the range is not judged, wherever the
    // extension stands.
    if (version === undefined) noteNotChecked(ctx, rule);
    else if (!inVersionRange(version, definition)) {
      addIssue(ctx, {
        code: FS.EXTENSION_FHIR_VERSION,
        ...(severity && { severity }),
        path,
        rule,
        expected: versionRangeText(definition),
        got: version,
        message: `the extension is defined for FHIR ${versionRangeText(definition)}, the resource is FHIR ${version}`,
      });
    }
  }

  let allowed = false;
  const inForce: string[] = [];
  for (const context of contextsAsUsed(url, stated, version, ctx.config.extensionContexts)) {
    if (hasVersionRange(context)) {
      // Which version this is is not known: the context may or may not be in force.
      if (version === undefined) {
        unjudged = true;
        continue;
      }
      if (!inVersionRange(version, context)) continue;
    }
    inForce.push(contextText(context));
    const verdict = await contextAllows(ctx, context, host, hostPath, places, inShadow, rule);
    if (verdict === true) {
      allowed = true;
      break;
    }
    if (verdict === undefined) unjudged = true;
  }

  if (!allowed) {
    if (unjudged) return noteNotChecked(ctx, rule);
    addIssue(ctx, {
      code: FS.EXTENSION_NOT_ALLOWED_HERE,
      ...(severity && { severity }),
      path,
      rule,
      expected: inForce,
      got: [...places].sort(),
    });
    return;
  }

  for (const expression of definition.contextInvariant ?? []) {
    // The engine is given the element as the focus: a primitive element has no object
    // to give — that is not judged. `%extension` is the extension itself (FHIR: the
    // variable of a contextInvariant), given to the engine as a variable.
    if (!ctx.fhirpath || inShadow) {
      noteNotChecked(ctx, rule);
      continue;
    }
    let result: unknown[];
    try {
      result = await ctx.fhirpath.evaluate(
        expression,
        host,
        {
          resource: ctx.resource,
          rootResource: ctx.rootResource ?? ctx.resource,
          context: host,
          extension,
        },
        await fhirpathNodeOf(ctx, nodes),
      );
    } catch (e) {
      // The engine failed, not the data: said so, with why.
      reportNotEvaluated(ctx, rule, path, expression, e);
      continue;
    }
    if (isFHIRPathTruthy(result)) continue;
    addIssue(ctx, {
      code: FS.EXTENSION_CONTEXT_INVARIANT,
      ...(severity && { severity }),
      path,
      rule,
      expected: expression,
    });
    return;
  }
}

// An expression of an extension's definition the engine could not evaluate: fs602 (the
// engine failed, not the data), once per place and expression, with the engine's reason.
function reportNotEvaluated(
  ctx: Ctx,
  rule: RuleAddress,
  path: (string | number)[],
  expression: string,
  error: unknown,
): void {
  const seen = `${path.join('.')}\u0000${expression}`;
  if (ctx.notEvaluated.has(seen)) return;
  ctx.notEvaluated.add(seen);
  addIssue(ctx, {
    code: FS.INVARIANT_NOT_EVALUATED,
    severity: 'warning',
    path,
    rule,
    expected: expression,
    message: `${expression} was not evaluated: ${error instanceof Error ? error.message : String(error)}`,
  });
}

// Does this context allow the element? `undefined` — it cannot be told.
async function contextAllows(
  ctx: Ctx,
  context: { type: string; expression: string },
  host: object,
  hostPath: (string | number)[],
  places: Set<string>,
  inShadow: boolean,
  rule: RuleAddress,
): Promise<boolean | undefined> {
  if (context.type === 'extension') {
    // On the extension with that url, or on the value of one.
    const key = hostPath[hostPath.length - 1];
    const ofValue = typeof key === 'string' && /^_?value[A-Z]/.test(key);
    const holder = ofValue ? valueAt(ctx.resource, hostPath.slice(0, -1)) : host;
    return (holder as { url?: unknown } | null)?.url === context.expression;
  }

  if (context.type === 'fhirpath') {
    // The elements the expression selects in the resource; the element has to be one of
    // them.
    if (!ctx.fhirpath) return undefined;
    let selected: unknown[];
    try {
      selected = await ctx.fhirpath.evaluate(
        context.expression,
        ctx.resource,
        {
          resource: ctx.resource,
          rootResource: ctx.rootResource ?? ctx.resource,
          context: ctx.resource,
        },
        typeof ctx.currentResourceType === 'string' ? { type: ctx.currentResourceType } : undefined,
      );
    } catch (e) {
      // The engine failed, not the data: said so, with why; the context is not judged.
      reportNotEvaluated(ctx, rule, hostPath, context.expression, e);
      return undefined;
    }
    const objects = selected.filter((v) => v !== null && typeof v === 'object');
    // A primitive element comes back as its bare value: it cannot be told from another
    // element with the same value. Among objects only, it is not there.
    if (inShadow) return objects.length === selected.length ? false : undefined;
    if (objects.includes(host)) return true;
    // An expression that selects values, not elements (`type = 'composed-of'`), is a
    // condition: it does not say where.
    return objects.length === selected.length ? false : undefined;
  }

  if (context.type !== 'element') return undefined;
  let expression = context.expression;
  const hash = expression.indexOf('#');
  if (hash >= 0) {
    // `profile#Path`: only where the resource conforms to the profile — not judged,
    // unless the "profile" is the definition of the resource type itself.
    const profile = expression.slice(0, hash);
    if (profile !== coreUrl(ctx.currentResourceType ?? '')) return undefined;
    expression = expression.slice(hash + 1);
  }
  if (expression === 'Element' || expression === 'Any' || expression === 'Base') return true;
  if (expression === 'Resource' && host === ctx.resource) return true;
  if (places.has(withoutChoiceMark(expression))) return true;
  const first = expression.split('.')[0] as string;
  // Is the resource one of an interface, is a type the registry does not have this type:
  // neither can be told. A primitive type is known without a schema.
  if (ctx.config.interfaces.has(first)) return undefined;
  if (!isPrimitiveType(first) && !(await ctx.resolve(first))) return undefined;
  return false;
}

// What the element at `hostPath` is, in the words a context uses: its path from the
// resource type (`Patient.name.family`), its place in every schema it was walked with
// (`HumanName.family`, `DomainResource.text`) and its types (`string`, `HumanName`). A
// variant of a choice is there under both names: `Observation.valueQuantity` and
// `Observation.value`.
function placesOf(ctx: Ctx, hostPath: (string | number)[], nodes: SchemaNode[]): Set<string> {
  const places = new Set<string>();
  const strip = (at: string): string =>
    at
      .split('.')
      .map((segment) => segment.split(':')[0] as string)
      .join('.');
  for (const o of nodes) {
    const type = fhirTypeOf(o.el);
    if (typeof type === 'string') places.add(type);
    const of = o.owner?.type;
    if (typeof of !== 'string' || o.at === undefined) continue;
    const at = strip(o.at);
    places.add(at ? `${of}.${at}` : of);
    const choice = o.el.choiceOf;
    if (at && typeof choice === 'string') {
      const parent = at.includes('.') ? `${at.slice(0, at.lastIndexOf('.'))}.` : '';
      places.add(`${of}.${parent}${choice}`);
    }
  }

  // The path in the data, from the type of the resource.
  const type = ctx.currentResourceType;
  if (typeof type !== 'string') return places;
  let written = type;
  let named = type;
  let holder: unknown = ctx.resource;
  for (const segment of hostPath) {
    if (holder === null || typeof holder !== 'object') return places;
    if (typeof segment === 'string') {
      const key = segment.startsWith('_') ? segment.slice(1) : segment;
      let choice: string | undefined;
      for (const o of ctx.nodesOf.get(holder) ?? []) {
        const of = o.el.elements?.[key]?.choiceOf;
        if (typeof of === 'string') choice = of;
      }
      written += `.${key}`;
      named += `.${choice ?? key}`;
    }
    holder = (holder as Record<string | number, unknown>)[segment];
  }
  places.add(written);
  places.add(named);
  return places;
}

// The version of FHIR the resource is written in: the version of the definition of its
// type, when that is a definition of the core.
async function fhirVersionOf(ctx: Ctx): Promise<string | undefined> {
  const type = ctx.currentResourceType;
  if (typeof type !== 'string') return undefined;
  const version = (await ctx.resolve(coreUrl(type)))?.version;
  return typeof version === 'string' && /^\d+\.\d+/.test(version) ? version : undefined;
}

function valueAt(root: unknown, path: (string | number)[]): unknown {
  let value = root;
  for (const segment of path) {
    if (value === null || typeof value !== 'object') return undefined;
    value = (value as Record<string | number, unknown>)[segment];
  }
  return value;
}

// A `_field` payload is an Element (`id`, `extension[]`): its definition is asked for like
// any type, from the schema the primitive element is written in (`owner`), so its version
// is that of the package. Without a definition only the shape of the payload is checked,
// and the result says so — a notChecked with the reason, at the address of `rule`.
// A node belongs to one schema set (addNode may add origins to it), so each use gets its
// own nodes.
async function elementNodes(
  ctx: Ctx,
  owner: FHIRSchema | undefined,
  rule: RuleAddress,
): Promise<SchemaNode[] | undefined> {
  const element = await ctx.resolve('Element', owner);
  if (!element) {
    noteNotChecked(
      ctx,
      rule,
      'Element is not defined: only the shape of the `_field` payload is checked',
    );
    return undefined;
  }
  const out: SchemaNode[] = [];
  const step: SchemaStep = { step: 'root', schema: element.url ?? 'Element', via: '_field' };
  await collectChain(ctx, element, undefined, out, new Set(), { step });
  return out;
}

// One element of a primitive type as the walk sees it: the value from `field` and the
// id / extensions from `_field`, whichever of the two the JSON has. For a repeating
// element — one pair per position of the two arrays.
class PrimitivePair {
  constructor(
    readonly value: unknown,
    readonly shadow: unknown,
    readonly hasValue: boolean,
    readonly hasShadow: boolean,
    readonly shadowPath: (string | number)[],
    readonly inArray: boolean,
  ) {}
}

// What an item of an array is matched against a slice by: the value.
function valueOfItem(item: unknown): unknown {
  return item instanceof PrimitivePair ? (item.hasValue ? item.value : null) : item;
}

// `field` and `_field` of a primitive element, turned into pairs and walked as one
// element (one array of elements when it repeats). Paths stay those of the JSON: a
// value issue is at `field[.i]`, an issue inside the extensions at `_field[.i]…`.
async function walkPrimitiveField(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  obj: Record<string, unknown>,
  key: string,
  path: (string | number)[],
): Promise<void> {
  const shadowKey = `_${key}`;
  const hasValue = key in obj;
  const hasShadow = shadowKey in obj;
  const value = obj[key];
  const shadow = obj[shadowKey];
  const valuePath = [...path, key];
  const shadowPath = [...path, shadowKey];

  if (!schemaSet.some((o) => o.el.array === true)) {
    const pair = new PrimitivePair(value, shadow, hasValue, hasShadow, shadowPath, false);
    await walk(ctx, schemaSet, pair, valuePath);
    return;
  }

  // A repeating element is two arrays. A property that is not an array gets its own
  // shape error and takes no part in the pairs.
  const self = typeNode(schemaSet);
  const rule = addressOf(ctx, 'primitive-extension', self);
  if (hasValue && !Array.isArray(value)) {
    await walk(ctx, schemaSet, value, valuePath);
    if (hasShadow) await validateShadowPayload(ctx, shadow, shadowPath, rule, self?.owner);
    return;
  }
  const values = hasValue ? (value as unknown[]) : [];
  let shadows: unknown[] = [];
  if (hasShadow) {
    if (Array.isArray(shadow)) shadows = shadow;
    else await validateShadowPayload(ctx, shadow, shadowPath, rule, self?.owner);
  }
  // `[]` is never written: one issue for the element, at the property that is empty
  // (the Java validator reports one too).
  const emptyAt =
    hasValue && values.length === 0
      ? valuePath
      : hasShadow && Array.isArray(shadow) && shadows.length === 0
        ? shadowPath
        : undefined;
  if (emptyAt) {
    addIssue(ctx, {
      code: FS.UNEXPECTED_EMPTY_ARRAY,
      path: emptyAt,
      rule: addressOf(ctx, 'empty', self),
      expected: 'non-empty array',
      got: 0,
    });
  }
  // The number of elements is the number of positions: the longer array counts.
  const count = Math.max(values.length, shadows.length);
  if (count === 0) return;
  const pairs: PrimitivePair[] = [];
  for (let i = 0; i < count; i++) {
    const v = values[i];
    const sh = shadows[i];
    pairs.push(new PrimitivePair(v, sh, v != null, sh != null, [...shadowPath, i], true));
  }
  await walk(ctx, schemaSet, pairs, valuePath);
}

// What a profile says about the `id` and the extensions of a primitive element
// (`Patient.birthDate.extension:style` with max 1, `Patient.birthDate.id` with max 0) is
// written on the element, next to the rules for its value. In JSON those live in `_field`,
// so for the walk of `_field` the element's nodes are reduced to that part: the children
// `id` and `extension`, and whether they are required or prohibited. The rules for the
// value — type, pattern, binding, invariants — stay with the value.
const SHADOW_CHILDREN = ['id', 'extension'] as const;

function shadowPartOf(derived: Derived, el: FHIRSchemaElement): FHIRSchemaElement | null {
  const known = derived.shadowParts.get(el);
  if (known !== undefined) return known;
  const part: FHIRSchemaElement = {};
  for (const name of SHADOW_CHILDREN) {
    const child = el.elements?.[name];
    if (child) part.elements = { ...part.elements, [name]: child };
  }
  const required = el.required?.filter((name) => isShadowChild(name));
  if (required?.length) part.required = required;
  const excluded = el.excluded?.filter((name) => isShadowChild(name));
  if (excluded?.length) part.excluded = excluded;
  const result = part.elements || part.required || part.excluded ? part : null;
  derived.shadowParts.set(el, result);
  return result;
}

function isShadowChild(name: string): boolean {
  return (SHADOW_CHILDREN as readonly string[]).includes(name);
}

// The nodes a `_field` payload is walked with: the Element (`element`) and the `id` /
// `extension` part of every element of the set.
function shadowSchemas(
  derived: Derived,
  element: SchemaNode[],
  schemaSet: SchemaNode[],
): SchemaNode[] {
  const out: SchemaNode[] = [...element];
  for (const o of schemaSet) {
    const part = shadowPartOf(derived, o.el);
    // The same element, so the same place in the schema: the address of a rule and the
    // path to it are those of the element.
    if (part) addNode(out, { ...o, el: part, def: part });
  }
  return out;
}

// A profile may write rules one level deeper, under the `value` of a primitive element:
// `Questionnaire.item.required.value.extension:requiredExpression` with max 1 (SDC). The
// snapshot does have such a place — the primitive type has `id`, `extension`, `value` —
// but JSON does not: the value is a bare JSON value, and the extensions of the element
// are in `_field`, where the rules written on the element itself apply. Which of the two
// the author meant cannot be told, and the HL7 Java validator applies no such rule (two
// such extensions in `_required` pass). So it is not applied here either, and the result
// lists it as not checked: a slice when the element has a `_field` (or the slice is
// required), `required` / `excluded` always.
function noteRulesUnderValue(ctx: Ctx, schemaSet: SchemaNode[], pair: PrimitivePair): void {
  for (const o of schemaSet) {
    const value = o.el.elements?.value;
    if (!value) continue;
    for (const name of SHADOW_CHILDREN) {
      const slices = (
        asWalked(ctx.derived, name, value.elements?.[name]) as { slicing?: Slicing } | undefined
      )?.slicing?.slices as Record<string, SliceDef> | undefined;
      for (const [slice, def] of Object.entries(slices ?? {})) {
        if (slice === '@default') continue;
        if (pair.hasShadow || (def.min ?? 0) > 0) {
          noteNotChecked(ctx, addressOf(ctx, 'slicing', o, `value.${name}`, slice));
        }
      }
      if (value.required?.includes(name)) {
        noteNotChecked(ctx, addressOf(ctx, 'required', o, `value.${name}`));
      }
      if (value.excluded?.includes(name)) {
        noteNotChecked(ctx, addressOf(ctx, 'excluded', o, `value.${name}`));
      }
    }
  }
}

// No `_field` at all: nothing to walk, but a required `extension` (or `id`) is missing.
function checkShadowRequired(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  shadowPath: (string | number)[],
): void {
  for (const name of SHADOW_CHILDREN) {
    const nodes = schemaSet.filter((o) => o.el.required?.includes(name));
    if (nodes.length === 0) continue;
    const rule = activeAddress(ctx, 'required', nodes, name);
    if (rule)
      addIssue(ctx, { code: FS.REQUIRED, path: [...shadowPath, name], rule, expected: name });
  }
}

// The `_field` half of an element: an Element — `id` and `extension[]`.
async function walkShadow(
  ctx: Ctx,
  pair: PrimitivePair,
  rule: RuleAddress,
  schemaSet: SchemaNode[],
): Promise<void> {
  const payload = pair.shadow;
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    addIssue(ctx, {
      code: FS.INVALID_PRIMITIVE_EXTENSION,
      path: pair.shadowPath,
      rule,
      expected: pair.inArray ? 'Element object or null' : 'Element object',
      got: jsTypeOf(payload),
    });
    return;
  }
  ctx.shadowOf.set(payload, schemaSet);
  const element = await elementNodes(ctx, typeNode(schemaSet)?.owner, rule);
  if (element) {
    await walkObject(
      ctx,
      shadowSchemas(ctx.derived, element, schemaSet),
      payload,
      pair.shadowPath,
      false,
    );
    return;
  }
  await walkOwnShadowRules(ctx, schemaSet, payload as Record<string, unknown>, pair.shadowPath);
}

// Without a definition of Element, what the elements of the set write on `id` / `extension`
// themselves (required, excluded, slices, the type of each) is still checked: on the keys
// of the payload they name. The keys only Element would describe are left as they are —
// elementNodes has said so in notChecked.
async function walkOwnShadowRules(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  payload: Record<string, unknown>,
  path: (string | number)[],
): Promise<void> {
  const parts = shadowSchemas(ctx.derived, [], schemaSet);
  if (parts.length === 0) return;
  const named = new Set<string>();
  for (const o of parts) {
    for (const name of Object.keys(o.el.elements ?? {})) named.add(name);
    for (const name of [...(o.el.required ?? []), ...(o.el.excluded ?? [])]) named.add(name);
  }
  const own = Object.fromEntries(Object.entries(payload).filter(([key]) => named.has(key)));
  if (Object.keys(own).length > 0) {
    await walkObject(ctx, parts, own, path, false);
    return;
  }
  checkShadowRequired(ctx, schemaSet, path);
  await checkAbsentSlices(ctx, parts, {}, path);
}

// Spec-strict rule: a primitive with `binding.strength=required` cannot be
// extension-only. The `_field` may carry id/extension but a code MUST also be
// present. Per chat.fhir.org consensus (Grahame Grieve, Elliot Silver, Lloyd McKenzie):
//   "not if there's a required binding" — Grahame
//   "For a code-type element with a required binding... must be
//    present with one of the specified values" — Elliot
// Reference Java validator emits this even without a tx server.
//
// One case is only a warning, there and here: the element carries a cross-version
// extension (`http://hl7.org/fhir/5.0/StructureDefinition/extension-…`). That is how a
// code of another FHIR version is written where this version has no code for it — the
// code is there, in the extension. Like the Java validator, only the url is looked at.
async function checkExtensionOnly(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  path: (string | number)[],
  shadow: unknown,
): Promise<void> {
  for (const o of schemaSet) {
    const b = await effectiveBinding(ctx, schemaSet, o);
    if (b?.strength !== 'required' || !b.valueSet) continue;
    const rule = addressOf(ctx, 'binding', o);
    if (ruleOff(ctx, rule)) continue;
    const crossVersion = crossVersionExtensionOf(ctx, shadow);
    addIssue(ctx, {
      code: FS.INVALID_CODE_FOR_BINDING,
      ...(crossVersion === undefined ? {} : { severity: 'warning' as const }),
      path,
      schema: o.source,
      rule,
      expected: b.valueSet,
      got:
        crossVersion === undefined ? 'extension-only' : `cross-version extension ${crossVersion}`,
    });
    return;
  }
}

// What a definition asks of a primitive element that has no value (DESIGN.md §7):
//
//  - `mustHaveValue`: extensions are not enough — fs404, once, whoever states it;
//  - `valueAlternatives`: one of the listed extensions has to be there — fs405, for each
//    list that is not met (two schemas of the set may list different ones).
function checkValueDemanded(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  path: (string | number)[],
  shadow: unknown,
): void {
  const demanding = schemaSet.filter((o) => o.el.mustHaveValue === true);
  if (demanding.length > 0) {
    const rule = activeAddress(ctx, 'primitive-extension', demanding);
    if (rule) {
      addIssue(ctx, {
        code: FS.VALUE_REQUIRED,
        path,
        schema: demanding[0]?.source,
        rule,
        expected: 'a value',
        got: 'extension-only',
      });
    }
  }
  const extensions = (shadow as { extension?: unknown } | null)?.extension;
  const present = new Set<unknown>(
    Array.isArray(extensions) ? extensions.map((e) => (e as { url?: unknown } | null)?.url) : [],
  );
  for (const o of schemaSet) {
    const alternatives = o.el.valueAlternatives;
    if (!Array.isArray(alternatives) || alternatives.length === 0) continue;
    if (alternatives.some((url) => present.has(url))) continue;
    addIssue(ctx, {
      code: FS.VALUE_ALTERNATIVE_MISSING,
      path,
      schema: o.source,
      rule: addressOf(ctx, 'primitive-extension', o),
      expected: alternatives,
      got: [...present].filter((url): url is string => typeof url === 'string'),
    });
  }
}

// An element of another FHIR version, carried as an extension: an url of
// settings.crossVersionExtensions (as Java, only the url is looked at).
function crossVersionExtensionOf(ctx: Ctx, shadow: unknown): string | undefined {
  const extensions = (shadow as { extension?: unknown } | null)?.extension;
  if (!Array.isArray(extensions)) return undefined;
  for (const extension of extensions) {
    const url = (extension as { url?: unknown } | null)?.url;
    if (typeof url === 'string' && matchesUrl(ctx.config.crossVersionExtensions, url)) return url;
  }
  return undefined;
}

// The `_field` of a repeating primitive that could not be paired with `field` (one of the
// two properties is not an array): its shape, and the Element in each item.
async function validateShadowPayload(
  ctx: Ctx,
  payload: unknown,
  path: (string | number)[],
  rule: RuleAddress,
  owner: FHIRSchema | undefined,
): Promise<void> {
  if (!Array.isArray(payload)) {
    addIssue(ctx, {
      code: FS.INVALID_PRIMITIVE_EXTENSION,
      path,
      rule,
      expected: 'array of Element|null',
      got: jsTypeOf(payload),
    });
    return;
  }
  for (let i = 0; i < payload.length; i++) {
    const item = payload[i];
    if (item === null) continue;
    if (typeof item !== 'object' || Array.isArray(item)) {
      addIssue(ctx, {
        code: FS.INVALID_PRIMITIVE_EXTENSION,
        path: [...path, i],
        rule,
        expected: 'Element object or null',
        got: jsTypeOf(item),
      });
      continue;
    }
    const element = await elementNodes(ctx, owner, rule);
    if (element) await walkObject(ctx, element, item, [...path, i], false);
  }
}

// ─── schema-set helpers ───────────────────────────────────────────────────────

// The FHIR type of the value a node describes. A FHIRPath system type (`System.String`)
// names a bare value — no `id`, no `extension`; what it holds is the FHIR type stated
// next to it (`Extension.url`: `uri`), or the obvious one. docs/system-types.md.
function fhirTypeOf(el: FHIRSchemaElement): string | undefined {
  return isSystemType(el.type) ? fhirTypeOfSystemValue(el.type, el.fhirType) : el.type;
}

// The format a value is checked by: the type its definition states, unless an entry of
// `formatOverrides` names the element (DEFAULT_CONFIG — `Resource.id` of R4,
// `ElementDefinition.id`).
function formatOf(ctx: Ctx, type: string, schemaSet: SchemaNode[]): string {
  for (const entry of ctx.config.formatOverrides) {
    if (entry.declared !== type) continue;
    if (schemaSet.some((o) => o.at === entry.path && isElementOf(o, entry.type))) {
      return entry.format;
    }
  }
  return type;
}

// The element is the one `type` declares, or one `type` inherits: from the schema that
// declares it down the `base` steps to `type`.
function isElementOf(o: SchemaNode, type: string): boolean {
  if (o.declared === type) return true;
  for (const origin of o.origins) {
    let node = origin.step.step === 'element' ? origin.parent : undefined;
    for (let depth = 0; node && depth < MAX_SCHEMA_PATH_STEPS; depth++) {
      if (node.declared === type && node.at === '') return true;
      node = node.origins.find((up) => up.step.step === 'base')?.parent;
    }
  }
  return false;
}

function pickType(schemaSet: SchemaNode[]): string | undefined {
  for (const o of schemaSet) {
    if (o.el.type) return fhirTypeOf(o.el);
  }
  return undefined;
}

function collectStrings(
  schemaSet: SchemaNode[],
  getValues: (o: SchemaNode) => string[] | undefined,
): Set<string> {
  const out = new Set<string>();
  for (const o of schemaSet) {
    for (const value of getValues(o) ?? []) out.add(value);
  }
  return out;
}

// `extension` / `modifierExtension` write their slices by name with `url` as a field
// (DESIGN.md §3.8); the walk sees them as ordinary slicing by `url`. Converted once per
// element, so the node keeps one identity however often it is reached.
function asWalked(
  derived: Derived,
  key: string,
  child: FHIRSchemaElement | undefined,
): FHIRSchemaElement | undefined {
  if (!child || (key !== 'extension' && key !== 'modifierExtension')) return child;
  if ((child as { slices?: unknown }).slices === undefined) return child;
  let walked = derived.walkedExtensionSlots.get(child);
  if (!walked) {
    walked = extensionSlicesAsSlicing(child);
    derived.walkedExtensionSlots.set(child, walked);
  }
  return walked;
}

async function findChildSchemas(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  key: string,
): Promise<SchemaNode[]> {
  const out: SchemaNode[] = [];
  // `value[x]` is how a schema keys the rules shared by the variants of a choice (below).
  // It is never the name of a JSON property.
  if (key.endsWith('[x]')) return out;
  let choice: string | undefined;
  const add = (o: SchemaNode, name: string, child: FHIRSchemaElement) =>
    addNode(out, {
      el: child,
      def: child,
      origins: [{ parent: o, step: { step: 'element', name } }],
      source: o.source,
      declared: o.declared,
      at: o.at ? `${o.at}.${name}` : name,
      owner: o.owner,
    });
  for (const o of schemaSet) {
    const child = asWalked(ctx.derived, key, o.el.elements?.[key]);
    if (!child) continue;
    // Skip virtual choice parents (e.g. `deceased`, `value`): they exist in
    // the IR only to organize `value[x]` variants, but the literal key is
    // not a valid FHIR JSON field. Variants like `deceasedBoolean` carry
    // `choiceOf` and are real; the virtual parent has `choices` instead.
    if (Array.isArray(child.choices)) continue;
    if (typeof child.choiceOf === 'string') {
      // `resourcePractitioner` of a narrowed resource slot is how the schema states a
      // type, not a JSON property.
      if (await resourceSlotOf(ctx, schemaSet, child.choiceOf)) continue;
      choice = child.choiceOf;
    }
    add(o, key, child);
  }
  if (choice !== undefined) addSharedChoiceRules(ctx, schemaSet, choice, key, add);
  return out;
}

// A profile may constrain what is INSIDE the value of a choice without naming a variant:
// `Observation.value[x].system`. translate() keeps such rows under the key `value[x]`.
// They say which type they are about only when the choice is narrowed to ONE type — then
// they are rules of that variant. With several types allowed the rows are ambiguous (a
// `comparator` is required of a Quantity, not of a CodeableConcept; FHIR wants a type
// slice there): they are not applied, and the result says so. DESIGN.md §9.4.
function addSharedChoiceRules(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  choice: string,
  variant: string,
  add: (o: SchemaNode, name: string, child: FHIRSchemaElement) => unknown,
): void {
  const shared = `${choice}[x]`;
  const holders = schemaSet.filter((o) => o.el.elements?.[shared] !== undefined);
  if (holders.length === 0) return;
  let allowed: string[] | undefined;
  for (const o of schemaSet) {
    const choices = o.el.elements?.[choice]?.choices;
    if (!Array.isArray(choices)) continue;
    allowed = allowed === undefined ? [...choices] : allowed.filter((v) => choices.includes(v));
  }
  const single = allowed?.length === 1 && allowed[0] === variant;
  for (const o of holders) {
    const child = o.el.elements?.[shared] as FHIRSchemaElement;
    if (single) add(o, shared, child);
    else noteNotChecked(ctx, addressOf(ctx, 'choice', o, shared));
  }
}

// An element with `elementReference` (FHIR `contentReference`) has the CONTENT of another
// element and its own place: `Consent.provision.provision` is a list of what
// `Consent.provision` is one of. So the node becomes two (DESIGN.md §5.15):
//
//   - the content of the target — its type, children and invariants, at the target's
//     address — without the target's cardinality, which is about the target's own place;
//   - what the element states itself — `array`, `min`, `max`, its own invariants — at
//     its own address.
//
// The content comes first: it is the node the type of the value is read from.

type Referring = FHIRSchemaElement & { elementReference?: FHIRSchemaElementReference };

function refersElsewhere(el: FHIRSchemaElement): boolean {
  const ref = (el as Referring).elementReference;
  return ref !== undefined && (ref.schema !== undefined || ref.profile !== undefined);
}

// How a reference to a node of a schema is named where one string is needed — the key of
// a rule \`profile\`, an \`expected\`: \`<schema>#<path>\`, or the schema alone.
function refKey(ref: FHIRSchemaElementRef): string {
  return ref.path ? `${ref.schema}#${ref.path}` : ref.schema;
}

// The place a path names inside its schema: \`section:codeA.code\` → ['section:codeA', 'code'].
// Empty — the root: the schema as a whole. \`undefined\` — through a choice (\`value[x]\`),
// which a schema does not address this way.
function placeOf(path: string | undefined): string[] | undefined {
  if (path === undefined || path === '') return [];
  const segments = path.split('.');
  return segments.some((segment) => segment.includes('[x]')) ? undefined : segments;
}

// What an element holds, without its place: no `array`, `min`, `max`.
function contentOf(derived: Derived, target: object): FHIRSchemaElement {
  let content = derived.contentOfTarget.get(target);
  if (!content) {
    const { array: _array, min: _min, max: _max, ...rest } = target as FHIRSchemaElement;
    content = rest as FHIRSchemaElement;
    derived.contentOfTarget.set(target, content);
  }
  return content;
}

// The same of an element of a profile a value is held to. Its slicing stays behind too:
// slices divide the list at the element's own place, and the value is one item of
// another list. (A reference that names a slice — `…#X.y:slice` — gets that slice.)
function contentWithoutSlicing(derived: Derived, target: object): FHIRSchemaElement {
  let content = derived.contentOfHeldTo.get(target);
  if (!content) {
    content = stripArrayAndSlicing(contentOf(derived, target));
    derived.contentOfHeldTo.set(target, content);
  }
  return content;
}

// What an element states itself, without the references that were followed.
function ownOf(derived: Derived, el: FHIRSchemaElement): FHIRSchemaElement {
  let own = derived.ownOfReferrer.get(el);
  if (!own) {
    const { elementReference: _reference, ...rest } = el as Referring;
    own = rest as FHIRSchemaElement;
    derived.ownOfReferrer.set(el, own);
  }
  return own;
}

// The set with every reference followed. For each node that refers elsewhere, in this
// order: the content of the element it refers to, what it states itself, the content of
// the element of a profile it is held to — and whatever those refer to in turn. A
// definition is taken once, which is also what ends a cycle of references. `path`: the
// value being validated, for a reference that cannot be followed; absent — say nothing.
async function resolveElementReferences(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  path?: (string | number)[],
): Promise<SchemaNode[]> {
  if (!schemaSet.some((o) => refersElsewhere(o.el))) return schemaSet;
  const out: SchemaNode[] = [];
  // A node of the set keeps its place: it is never added as the mere content of itself.
  const given = new Set(schemaSet.map((o) => o.def));
  const followed = new Set<object>();
  const add = async (o: SchemaNode): Promise<void> => {
    if (!refersElsewhere(o.el)) {
      addNode(out, o);
      return;
    }
    const own = { ...o, el: ownOf(ctx.derived, o.el) };
    if (followed.has(o.def)) {
      addNode(out, own);
      return;
    }
    followed.add(o.def);
    const target = await elementReferenceTarget(ctx, o);
    if (target && !given.has(target.def)) await add(target);
    addNode(out, own);
    for (const node of await elementProfileTargets(ctx, o, path)) {
      if (!given.has(node.def)) await add(node);
    }
  };
  for (const o of schemaSet) await add(o);
  return out;
}

// `elementReference: { schema, path: item }` — the element \`item\` of that schema.
async function elementReferenceTarget(ctx: Ctx, o: SchemaNode): Promise<SchemaNode | undefined> {
  const ref = (o.el as Referring).elementReference;
  if (ref?.schema === undefined) return undefined;
  const segments = placeOf(ref.path);
  if (!segments || segments.length === 0) return undefined;
  const schema = await ctx.resolve(ref.schema, o.owner);
  if (!schema) return undefined;
  const target = elementById(ctx.derived, schema, segments);
  if (!target) return undefined;
  const at = segments.join('.');
  return {
    el: contentOf(ctx.derived, target),
    def: target,
    origins: [
      {
        parent: o,
        step: { step: 'elementReference', schema: schema.url ?? ref.schema, path: at },
      },
    ],
    source: o.source,
    declared: schema.url,
    at,
    owner: schema,
  };
}

// The element at this place (`section.section`, `component:Flow.code`) in one schema: `undefined` when the schema says nothing about it.
function elementById(derived: Derived, schema: FHIRSchema, segments: string[]): object | undefined {
  let cursor: FHIRSchemaElement | undefined = schema as unknown as FHIRSchemaElement;
  for (const segment of segments) {
    const colon = segment.indexOf(':');
    const name = colon < 0 ? segment : segment.slice(0, colon);
    const child: FHIRSchemaElement | undefined = asWalked(derived, name, cursor.elements?.[name]);
    if (!child || typeof child !== 'object') return undefined;
    cursor = child;
    if (colon >= 0) {
      const sliced = child as { slicing?: { slices?: Record<string, SliceDef> } };
      const slice: FHIRSchemaElement | undefined =
        sliced.slicing?.slices?.[segment.slice(colon + 1)]?.schema;
      if (!slice || typeof slice !== 'object') return undefined;
      cursor = slice;
    }
  }
  return cursor;
}

// \`elementReference.profile: { schema, path }\` (the FHIR extension
// \`contentReferenceProfile\`): the value is validated against that element of that profile
// as well — its content, as the profile and every schema it is based on state it. This is
// how a profile carries a rule to every depth of a nested element (DESIGN.md §5.15).
//
// A profile that leads nowhere is a fault of the profile, reported on the data it left
// unjudged: fs703, once per validation for each such row.
async function elementProfileTargets(
  ctx: Ctx,
  o: SchemaNode,
  path: (string | number)[] | undefined,
): Promise<SchemaNode[]> {
  const ref = (o.el as Referring).elementReference?.profile;
  if (ref === undefined) return [];
  const key = refKey(ref);
  // Addressed like every rule \`profile\`: by key — \`<schema>#<path>\`.
  const rule: RuleAddress = { rule: 'profile', key };
  ctx.ruleNodes.set(rule, [o]);
  if (isSkipped(ctx.config, rule)) {
    if (path) noteNotChecked(ctx, rule);
    return [];
  }
  const fail = (message: string): SchemaNode[] => {
    const seen = `${o.declared ?? ''}\u0000${o.at ?? ''}\u0000${key}`;
    if (!path || ctx.elementProfilesNotResolved.has(seen)) return [];
    ctx.elementProfilesNotResolved.add(seen);
    addIssue(ctx, {
      code: FS.ELEMENT_PROFILE_NOT_RESOLVED,
      path,
      schema: o.source,
      rule,
      expected: key,
      message,
    });
    return [];
  };

  const url = ref.schema;
  const profile =
    o.owner && (url === o.owner.url || url === `${o.owner.url}|${o.owner.version}`)
      ? o.owner
      : await ctx.resolve(url, o.owner);
  // A value the converter could not read as \`<profile>#<element id>\` is kept as written,
  // as the schema: no schema has that address.
  if (!profile) return fail(`the profile ${url} is not found`);

  const segments = placeOf(ref.path);
  if (segments === undefined || segments.length === 0) {
    // The root of a profile, or an element of a choice: not an element a schema
    // addresses this way. Nothing is applied, and the result says so.
    if (path) noteNotChecked(ctx, rule);
    return [];
  }
  const nodes = await nodesOfProfileElement(ctx, o, profile, segments, 'elementReferenceProfile');
  if (nodes.length === 0) {
    return fail(`the profile ${profile.url ?? url} has no element ${ref.path}`);
  }
  return nodes;
}

// One element of a profile, as the profile and every schema it is based on state it, the
// base first: what the element holds, without its place and its slicing. Empty when none
// of them says anything about it.
async function nodesOfProfileElement(
  ctx: Ctx,
  o: SchemaNode,
  profile: FHIRSchema,
  segments: string[],
  step: 'elementReferenceProfile' | 'typeProfile',
): Promise<SchemaNode[]> {
  const chain: FHIRSchema[] = [];
  for (let sch: FHIRSchema | undefined = profile; sch && !chain.includes(sch); ) {
    chain.unshift(sch);
    sch = sch.base ? await ctx.resolve(sch.base, sch) : undefined;
  }
  const at = segments.join('.');
  const nodes: SchemaNode[] = [];
  for (const schema of chain) {
    const target = elementById(ctx.derived, schema, segments);
    if (!target) continue;
    nodes.push({
      el: contentWithoutSlicing(ctx.derived, target),
      def: target,
      origins: [{ parent: o, step: { step, schema: schema.url ?? profile.url ?? '', path: at } }],
      source: o.source,
      declared: schema.url,
      at,
      owner: schema,
    });
  }
  return nodes;
}

async function expandTypeSchemas(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  path: (string | number)[],
  choice?: ProfileChoice,
): Promise<SchemaNode[]> {
  const out: SchemaNode[] = [...schemaSet];
  for (const o of schemaSet) {
    const type = fhirTypeOf(o.el);
    if (!type || isPrimitiveType(type) || PRIMITIVE_TYPES.has(type)) continue;
    // SchemaLookup named complex type into its element-def.
    const sch = await ctx.resolve(type, o.owner);
    if (!sch) {
      const rule: RuleAddress = { rule: 'profile', key: type };
      ctx.ruleNodes.set(rule, [o]);
      addIssue(ctx, {
        code: FS.PROFILE_NOT_FOUND,
        path,
        schema: o.source,
        rule,
        ...(await notFound(ctx, type, o.owner)),
      });
      continue;
    }
    // The type's chain too. A type already in the set (two elements of the
    // same type, or a resource reached both by its type and by `resourceType`)
    // is not added again.
    const step: SchemaStep = { step: 'type', schema: sch.url ?? type };
    await collectChain(ctx, sch, o.source, out, new Set(), { parent: o, step });
  }
  await addTypeProfiles(ctx, schemaSet, out, path, choice);
  return out;
}

// ─── children only a profile names ───────────────────────────────────────────

// A profile constrains the elements its type has; it cannot add one. A row that names a
// child the type does not have (`Patient.dateOfBirth`, `Patient.contact.nickname`) is a
// mistake of the profile, and says nothing about the data: the Java validator does not
// apply it — the child is not required, and a value under that name is an unknown
// property. So where the definition of the type is at hand, a child that only profiles
// name is taken out of them. DESIGN.md §5.16.
//
// Left as they are: a logical model (it may be written as a constraint on `Element` and
// still define its elements), the key of the rows shared by a choice (`value[x]`), and a
// variant under a parent the type does have — that is how a profile states the types of
// a choice or of a resource slot.

const narrows = (o: SchemaNode): boolean =>
  o.owner?.derivation === 'constraint' && o.owner.kind !== 'logical';

function withoutUndefinedChildren(ctx: Ctx, schemaSet: SchemaNode[]): SchemaNode[] {
  let defining: SchemaNode[] | undefined;
  let out: SchemaNode[] | undefined;
  for (let i = 0; i < schemaSet.length; i++) {
    const o = schemaSet[i] as SchemaNode;
    if (!narrows(o)) continue;
    const elements = o.el.elements;
    const required = o.el.required;
    if (!elements && !required?.length) continue;
    defining ??= schemaSet.filter((n) => !narrows(n) && n.el.elements !== undefined);
    // The type is not known here (its schema was not found): nothing to compare with.
    if (defining.length === 0) return schemaSet;
    const defined = (name: string) =>
      (defining as SchemaNode[]).some((n) => name in (n.el.elements as object));

    let unknown: string[] | undefined;
    for (const name of new Set([...Object.keys(elements ?? {}), ...(required ?? [])])) {
      if (name.endsWith('[x]') || defined(name)) continue;
      const parent = elements?.[name]?.choiceOf;
      if (typeof parent === 'string' && defined(parent)) continue;
      unknown ??= [];
      unknown.push(name);
    }
    if (!unknown) continue;

    // The row is not applied, and the result says so for the rule that would have
    // spoken about data without the child.
    for (const name of unknown) {
      if (required?.includes(name)) noteNotChecked(ctx, addressOf(ctx, 'required', o, name));
    }
    const key = unknown.join('\u0000');
    let known = ctx.derived.withoutChildren.get(o.el);
    if (!known) {
      known = new Map();
      ctx.derived.withoutChildren.set(o.el, known);
    }
    let el = known.get(key);
    if (!el) {
      const gone = new Set(unknown);
      el = { ...o.el };
      if (elements) {
        el.elements = Object.fromEntries(Object.entries(elements).filter(([n]) => !gone.has(n)));
      }
      if (required) el.required = required.filter((n) => !gone.has(n));
      known.set(key, el);
    }
    out ??= [...schemaSet];
    const node = { ...o, el };
    out[i] = node;
    // Still a node of the place the resource sits in (DESIGN.md §5.13).
    if (ctx.slot?.nodes.has(o)) ctx.slot.nodes.add(node);
  }
  return out ?? schemaSet;
}

// ─── one of several profiles of a type ───────────────────────────────────────

// An element may allow several profiles of its type (`profiles` with more than one
// entry, from several `ElementDefinition.type.profile`): the value has to conform to at
// least one of them. Which ones it conforms to is found by walking the value on the
// side — once without any of them, once with each — and comparing: a candidate the
// value conforms to brings no error of its own. Those candidates are then applied in
// the walk like a single profile. When there is none, that is fs704 at the value,
// followed by what each candidate found. DESIGN.md §5.3.
//
// By the definition of the element that lists the profiles → the schemas to apply.
type ProfileChoice = Map<object, FHIRSchemaElementRef[]>;

// What makes two findings the same one: the place, the rule and the code. The code is
// there to err on the side of counting a finding as the candidate's own.
const issueKey = (issue: ValidationIssue): string =>
  [
    issue.code,
    issue.path.join('\u0001'),
    issue.rule?.rule ?? '',
    issue.rule?.schema ?? '',
    issue.rule?.path ?? '',
    issue.rule?.key ?? '',
  ].join('\u0000');

// What a trial walk learns about the values it walks is its own. It reads what the walk
// around it has written — the nodes of an ancestor of where it starts — and writes over it
// without changing it: a candidate that does not fit leaves nothing behind.
class Over<K extends object, V> extends WeakMap<K, V> {
  private readonly under: WeakMap<K, V>;
  constructor(under: WeakMap<K, V>) {
    super();
    this.under = under;
  }
  override get(key: K): V | undefined {
    return super.has(key) ? super.get(key) : this.under.get(key);
  }
  override has(key: K): boolean {
    return super.has(key) || this.under.has(key);
  }
}

// The state a trial does not share with the walk around it. A value a binding of the trial
// judged is not judged for the walk: what the trial deferred is dropped, so the walk would
// leave the code unasked.
const trialState = (ctx: Ctx) => ({
  boundValues: new WeakSet<object>(),
  nodesOf: new Over(ctx.nodesOf),
  shadowOf: new Over(ctx.shadowOf),
});

async function trialErrors(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  obj: Record<string, unknown>,
  path: (string | number)[],
  atRoot: boolean,
  decided: ProfileChoice,
): Promise<ValidationIssue[]> {
  const trial: Ctx = {
    ...ctx,
    issues: [],
    deferred: [],
    notChecked: new Map(),
    replaced: new Map(),
    notEvaluated: new Set(),
    targetsNotResolved: new Set(),
    elementProfilesNotResolved: new Set(),
    own: { refs: new Set() },
    ...trialState(ctx),
  };
  await walkObject(trial, schemaSet, obj, path, atRoot, decided);
  // What the trial deferred (bindings, targets elsewhere) is not part of the verdict:
  // the walk asks no engine, and the choice has to be made now.
  return trial.issues.filter((issue) => (issue.severity ?? 'error') === 'error');
}

async function chooseTypeProfiles(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  obj: Record<string, unknown>,
  path: (string | number)[],
  atRoot: boolean,
): Promise<ProfileChoice | undefined> {
  const lists = schemaSet.filter((o) => o.el.profiles !== undefined && o.el.profiles.length > 1);
  if (lists.length === 0) return undefined;

  const choice: ProfileChoice = new Map();
  // A list without an entry is not applied: the walk with no candidate at all.
  const none: ProfileChoice = new Map();
  let without: Set<string> | undefined;

  for (const o of lists) {
    const rule = addressOf(ctx, 'profile', o);
    // Skipped: no candidate is applied, and addTypeProfiles lists them as not checked.
    if (isSkipped(ctx.config, rule)) continue;

    const entries = o.el.profiles ?? [];
    const candidates: Array<{ entry: FHIRSchemaElementRef; sch: FHIRSchema; whole: boolean }> = [];
    let unresolved = false;
    for (const entry of entries) {
      const url = entry.schema;
      // A candidate skipped by its entry is not tried: the value may conform to it.
      if (ruleOff(ctx, { rule: 'profile', key: refKey(entry) })) {
        unresolved = true;
        continue;
      }
      // What is not found is the profile.
      const missing: RuleAddress = { rule: 'profile', key: url };
      const sch = await ctx.resolve(url, o.owner);
      if (sch) {
        candidates.push({ entry, sch, whole: entry.path === undefined });
        continue;
      }
      // Like a single profile that is not found: a missing part of the schemas.
      unresolved = true;
      ctx.ruleNodes.set(missing, [o]);
      const what = await notFound(ctx, url, o.owner);
      addIssue(ctx, {
        code: FS.PROFILE_NOT_FOUND,
        severity: ctx.opts.strict === true || what.got !== undefined ? 'error' : 'warning',
        path,
        schema: o.source,
        rule: missing,
        ...what,
      });
    }

    if (candidates.length > 0 && without === undefined) {
      without = new Set((await trialErrors(ctx, schemaSet, obj, path, atRoot, none)).map(issueKey));
    }
    const conforming: FHIRSchemaElementRef[] = [];
    // By issueKey: one rule broken at one place is one finding, whichever candidates
    // led to it — it is kept once, with the schema paths of each.
    const found = new Map<string, ValidationIssue>();
    for (const { entry, sch, whole } of candidates) {
      // A profile of another resource type says nothing about this resource.
      if (whole && typeof obj.resourceType === 'string' && sch.type !== obj.resourceType) continue;
      const decided: ProfileChoice = new Map(none);
      decided.set(o.def, [entry]);
      const own = (await trialErrors(ctx, schemaSet, obj, path, atRoot, decided)).filter(
        (issue) => !without?.has(issueKey(issue)),
      );
      if (own.length === 0) {
        conforming.push(entry);
        continue;
      }
      for (const issue of own) {
        const key = issueKey(issue);
        const known = found.get(key);
        if (!known) {
          found.set(key, issue);
          continue;
        }
        // The routes of two candidates never coincide: each goes through its own profile.
        known.schemaPaths = [...(known.schemaPaths ?? []), ...(issue.schemaPaths ?? [])];
      }
    }
    choice.set(o.def, conforming);
    // It may conform to the one whose schema is not found.
    if (conforming.length > 0 || unresolved) continue;

    const before = ctx.issues.length;
    addIssue(ctx, {
      code: FS.NO_PROFILE_MATCHED,
      path,
      schema: o.source,
      rule,
      expected: entries.map(refKey),
    });
    // Why: what each candidate found, once. Pushed directly — skip and severity were
    // applied in the trial. Left out when fs704 itself is not an error any more.
    const reported = ctx.issues[before];
    if (reported && (reported.severity ?? 'error') === 'error') ctx.issues.push(...found.values());
  }
  return choice;
}

// A primitive value is validated in code, without a node set, so a profile of a primitive
// type is not applied. The result says so — unless the "profile" is the type's own
// definition (logical models write `code` with profile `…/StructureDefinition/code`).
async function notePrimitiveTypeProfiles(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  type: string,
): Promise<void> {
  for (const o of schemaSet) {
    for (const entry of o.el.profiles ?? []) {
      const sch = entry.path === undefined ? await ctx.resolve(entry.schema, o.owner) : undefined;
      if (sch && sch.type === type && sch.derivation !== 'constraint') continue;
      noteNotChecked(ctx, { rule: 'profile', key: refKey(entry) });
    }
  }
}

// `profiles`: profiles of the element's type (`Quantity` that must be a SimpleQuantity).
// The profile's schema joins the set like any other; through `base` it leads to the
// type, which is in the set once however it was reached.
async function addTypeProfiles(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  out: SchemaNode[],
  path: (string | number)[],
  choice?: ProfileChoice,
): Promise<void> {
  for (const o of schemaSet) {
    const profiles = o.el.profiles;
    if (!profiles || profiles.length === 0) continue;
    if (profiles.length > 1) {
      // Several profiles mean "at least one of them" (`chooseTypeProfiles`): the ones
      // the value conforms to are applied. Where no choice was made — the rule is
      // skipped — none is, and the result says so.
      const taken = choice?.get(o.def);
      if (!taken) {
        for (const entry of profiles) noteNotChecked(ctx, { rule: 'profile', key: refKey(entry) });
        continue;
      }
      for (const entry of taken) await addTypeProfile(ctx, o, entry, out, path);
      continue;
    }
    await addTypeProfile(ctx, o, profiles[0] as FHIRSchemaElementRef, out, path);
  }
}

// One entry of `profiles`, applied. `{ schema: …/SimpleQuantity }` — the profile joins the
// set. `{ schema: …/library, path: section:codeA }` — the element of that profile does: what the
// profile and its bases say the element holds (DESIGN.md §5.3). The value is not a
// resource of that profile, so nothing else of the profile applies.
async function addTypeProfile(
  ctx: Ctx,
  o: SchemaNode,
  entry: FHIRSchemaElementRef,
  out: SchemaNode[],
  path: (string | number)[],
): Promise<void> {
  const url = entry.schema;
  const key = refKey(entry);
  const sch = await ctx.resolve(url, o.owner);
  if (!sch) {
    // The node is still validated against its type. A missing profile is a missing
    // part of the schemas, not a fault of the data: a warning unless `strict`.
    const rule: RuleAddress = { rule: 'profile', key: url };
    ctx.ruleNodes.set(rule, [o]);
    const what = await notFound(ctx, url, o.owner);
    addIssue(ctx, {
      code: FS.PROFILE_NOT_FOUND,
      severity: ctx.opts.strict === true || what.got !== undefined ? 'error' : 'warning',
      path,
      schema: o.source,
      rule,
      ...what,
    });
    return;
  }
  const segments = placeOf(entry.path);
  if (segments === undefined) {
    noteNotChecked(ctx, { rule: 'profile', key });
    return;
  }
  if (segments.length === 0) {
    // A profile of a resource says nothing about an element inside one: without the
    // element it means, it is not applied (the reference validator refuses such a profile).
    const type = fhirTypeOf(o.el);
    if ((type === 'BackboneElement' || type === 'Element') && sch.kind === 'resource') {
      noteNotChecked(ctx, { rule: 'profile', key });
      return;
    }
    const step: SchemaStep = { step: 'typeProfile', schema: sch.url ?? url };
    await collectChain(ctx, sch, o.source, out, new Set(), { parent: o, step });
    return;
  }
  const nodes = await nodesOfProfileElement(ctx, o, sch, segments, 'typeProfile');
  if (nodes.length === 0) {
    // A fault of the schema that names the element, reported on the data it left
    // unjudged — once per validation for each such row, like `elementReference.profile`.
    const seen = `${o.declared ?? ''}\u0000${o.at ?? ''}\u0000${key}`;
    if (ctx.elementProfilesNotResolved.has(seen)) return;
    ctx.elementProfilesNotResolved.add(seen);
    const rule: RuleAddress = { rule: 'profile', key };
    ctx.ruleNodes.set(rule, [o]);
    addIssue(ctx, {
      code: FS.ELEMENT_PROFILE_NOT_RESOLVED,
      path,
      schema: o.source,
      rule,
      expected: key,
      message: `the profile ${sch.url ?? url} has no element ${entry.path}`,
    });
    return;
  }
  // The element may itself be defined through another one.
  for (const node of await resolveElementReferences(ctx, nodes, path)) addNode(out, node);
}

/**
 * Find `value[x]` choice groups across schemaSet. Returns parent-name → list
 * of allowed variant names (intersection — a profile narrows but never widens).
 * Empty intersection still emits a group; a present variant will then fail
 * fs801.
 */
/** Union of variants for one choice parent across schemaSet. */
function collectChoiceVariants(schemaSet: SchemaNode[], parent: string): string[] {
  const out = new Set<string>();
  for (const o of schemaSet) {
    for (const [n, el] of Object.entries(o.el.elements ?? {})) {
      if (el.choiceOf === parent) out.add(n);
    }
    const pEl = o.el.elements?.[parent];
    if (Array.isArray(pEl?.choices)) {
      for (const v of pEl.choices) out.add(v);
    }
  }
  return [...out];
}

function collectChoiceGroups(ctx: Ctx, schemaSet: SchemaNode[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const known = new Set<string>();
  for (const o of schemaSet) {
    for (const [name, el] of Object.entries(o.el.elements ?? {})) {
      if (Array.isArray(el.choices)) {
        known.add(name);
        // A skipped `choice` rule does not narrow the allowed variants.
        if (ruleOff(ctx, addressOf(ctx, 'choice', o, name))) continue;
        const cur = out.get(name);
        if (cur === undefined) {
          out.set(name, [...el.choices]);
        } else {
          out.set(
            name,
            cur.filter((v) => (el.choices as string[]).includes(v)),
          );
        }
      }
    }
  }
  // The group itself must survive a skip: it is what tells the walk that
  // `value` is a choice parent and not a literal key.
  for (const name of known) {
    if (!out.has(name)) out.set(name, collectChoiceVariants(schemaSet, name));
  }
  return out;
}

// ─── a resource slot narrowed to several types ───────────────────────────

// A profile may narrow a slot that holds a resource — `Parameters.parameter.resource`,
// `contained` — to several resource types. It writes the element with those types, and
// translate(), which sees one definition and no base, keeps an element with several types
// as a choice: `resource: { choices: [resourcePractitioner, …] }` plus one variant per
// type. The base tells the two apart: there the element is one property of an (abstract)
// resource type, so the property keeps its name, satisfies `required` by itself, and the
// variants say which types its value may be. DESIGN.md §9.5.
type NarrowedSlot = {
  types: string[];
  nodes: SchemaNode[];
  // Variants that say more than a type (a profile of that type, rules inside it).
  more: Array<{ node: SchemaNode; variant: string; type: string }>;
};

const VARIANT_OWN_KEYS = new Set(['type', 'choiceOf', 'index', 'array']);

// The node that states `name` as a property holding a resource, if any.
async function resourceSlotOf(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  name: string,
): Promise<SchemaNode | undefined> {
  for (const o of schemaSet) {
    const el = o.el.elements?.[name];
    if (typeof el?.type === 'string' && (await isResourceType(ctx, el.type, o.owner))) return o;
  }
  return undefined;
}

// Takes such slots out of the choice groups; what is left there are choices.
async function takeNarrowedResourceSlots(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  groups: Map<string, string[]>,
): Promise<Map<string, NarrowedSlot>> {
  const out = new Map<string, NarrowedSlot>();
  for (const name of [...groups.keys()]) {
    if (!(await resourceSlotOf(ctx, schemaSet, name))) continue;
    groups.delete(name);
    let types: string[] | undefined;
    const nodes: SchemaNode[] = [];
    const more: NarrowedSlot['more'] = [];
    for (const o of schemaSet) {
      const variants = o.el.elements?.[name]?.choices;
      if (!Array.isArray(variants)) continue;
      const stated: string[] = [];
      const saysMore: NarrowedSlot['more'] = [];
      for (const variant of variants) {
        const el = o.el.elements?.[variant];
        const schema =
          typeof el?.type === 'string' ? await ctx.resolve(el.type, o.owner) : undefined;
        // A type that is not a concrete resource type tells nothing about `resourceType`.
        if (!el || schema?.kind !== 'resource' || schema.abstract === true) {
          stated.length = 0;
          break;
        }
        const type = schema.type ?? (el.type as string);
        stated.push(type);
        if (Object.keys(el).some((k) => !VARIANT_OWN_KEYS.has(k))) {
          saysMore.push({ node: o, variant, type });
        }
      }
      if (stated.length === 0) continue;
      nodes.push(o);
      more.push(...saysMore);
      types = types === undefined ? stated : types.filter((t) => stated.includes(t));
    }
    if (types !== undefined) out.set(name, { types, nodes, more });
  }
  return out;
}

function checkNarrowedResourceSlots(
  ctx: Ctx,
  slots: Map<string, NarrowedSlot>,
  obj: Record<string, unknown>,
  path: (string | number)[],
): void {
  for (const [name, { types, nodes, more }] of slots) {
    const value = obj[name];
    if (value === undefined || value === null) continue;
    const rule = activeAddress(ctx, 'choice', nodes, name);
    const items = Array.isArray(value) ? value : [value];
    items.forEach((item, index) => {
      const got = (item as { resourceType?: unknown } | null)?.resourceType;
      if (typeof got !== 'string') return;
      // What a variant says beyond the type (a profile for that type) is not applied.
      for (const m of more) {
        if (m.type === got) noteNotChecked(ctx, addressOf(ctx, 'choice', m.node, m.variant));
      }
      if (!rule || types.includes(got)) return;
      addIssue(ctx, {
        code: FS.INVALID_CHOICE_TYPE,
        path: Array.isArray(value) ? [...path, name, index] : [...path, name],
        rule,
        expected: types,
        got,
      });
    });
  }
}

function checkChoiceGroups(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  groups: Map<string, string[]>,
  obj: Record<string, unknown>,
  path: (string | number)[],
): void {
  for (const [parent, allowed] of groups) {
    // All known variant names for this parent: anything declared `choiceOf: parent`
    // anywhere, plus the union of all `choices` lists across schemaSet.
    const present = collectChoiceVariants(schemaSet, parent).filter(
      (v) => v in obj || `_${v}` in obj,
    );

    // Variants present but narrowed away by some node's choices list.
    for (const v of present) {
      if (!allowed.includes(v)) {
        // Reported for the schema whose `choices` list leaves the variant out.
        const narrowing = schemaSet.filter((o) => {
          const choices = o.el.elements?.[parent]?.choices;
          return Array.isArray(choices) && !choices.includes(v);
        });
        const rule = activeAddress(ctx, 'choice', narrowing, parent);
        if (!rule) continue;
        addIssue(ctx, {
          code: FS.INVALID_CHOICE_TYPE,
          path: [...path, v],
          rule,
          expected: allowed,
          got: v,
        });
      }
    }

    // Multiple allowed variants simultaneously present.
    const allowedPresent = present.filter((v) => allowed.includes(v));
    if (allowedPresent.length > 1) {
      const declaring = schemaSet.filter((o) => Array.isArray(o.el.elements?.[parent]?.choices));
      const rule = activeAddress(ctx, 'choice', declaring, parent);
      if (!rule) continue;
      addIssue(ctx, {
        code: FS.MULTIPLE_CHOICE_VALUES,
        path,
        rule,
        expected: parent,
        got: allowedPresent,
      });
    }
  }
}

// ─── parts a profile leaves to its base ──────────────────────────────────

// A profile states only what it changes: the strength of a binding without the value
// set, a slice without the discriminator of the element it slices. The translator keeps
// the piece as stated (it sees one definition); the missing part is taken here, from the
// nearest ancestor of `o`'s schema along `base` that states it at the same place.
// Every ancestor is a node of the set already, so this is a walk over canonicals.
async function inheritedPart<T>(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  o: SchemaNode,
  part: (node: SchemaNode) => T | undefined,
): Promise<T | undefined> {
  let from = o.owner;
  let url = from?.base;
  for (let depth = 0; url !== undefined && depth < MAX_SCHEMA_PATH_STEPS; depth++) {
    const schema = await ctx.resolve(url, from);
    const canonical = schema?.url ?? url;
    for (const node of schemaSet) {
      if (node.declared !== canonical || node.at !== o.at) continue;
      const value = part(node);
      if (value !== undefined) return value;
    }
    from = schema;
    url = schema?.base;
  }
  return undefined;
}

// ─── slicing ─────────────────────────────────────────────────────────────

// Local copy of the slicing block shape from src/types.ts. We avoid importing
// the broader type to keep this file self-contained against schema-shape drift.
type SliceDef = {
  match?: unknown;
  schema?: FHIRSchemaElement;
  min?: number;
  max?: number;
  /**
   * FHIR `sliceIsConstraining`: when set on a slice in a child profile,
   * signals that it constrains the SAME slice in the parent (i.e. shares
   * the slice name) rather than introducing a new one. Effect at merge
   * time: shallow-merge child fields onto the parent slice instead of
   * replacing the whole def.
   */
  sliceIsConstraining?: boolean;
  // Never stated in a schema: computed by `addResourceMatches` for a slice of a slot
  // that holds a resource. The item belongs to the slice when one alternative holds.
  resources?: ResourceAlternative[];
  // Never stated in a schema: computed by `withComputedMatch`. Whether an item belongs
  // to the slice depends on a value set (`toldApartByBinding`): `match` does not decide.
  byBinding?: boolean;
  // Never stated in a schema: computed by `mergeSlicing`. Every statement of the slice
  // along the chain, the base first — a profile that re-declares a slice constrains it,
  // so the rules of all of them apply to an item of the slice.
  layers?: SliceLayer[];
  // Never stated in a schema: the `match` of earlier layers, where a later layer states
  // another one. An item is in the slice when it matches all of them.
  alsoMatch?: unknown[];
  // Never stated in a schema: the nodes whose `min` / `max` are in effect — the address
  // of the cardinality rule.
  minBy?: SchemaNode;
  maxBy?: SchemaNode;
};
type SliceLayer = { stated: SliceDef; schema?: FHIRSchemaElement; origin: SchemaNode };
type Slicing = {
  rules?: string;
  ordered?: boolean;
  slices?: Record<string, SliceDef>;
  // Merged view only: the schema node each slice (and the block itself) was
  // taken from — the address of its rules.
  origins?: Map<string, SchemaNode>;
  declaredBy?: SchemaNode;
};

/**
 * Merge slicing blocks across schemaSet on the same array element.
 * - `slices`: by name. A slice stated again under the same name is the same slice,
 *   constrained further (`foldSlice`): what it is recognised by, its cardinality and
 *   the rules of its schema add up along the chain.
 * - `rules`: take the tightest (closed > openAtEnd > open).
 * - `ordered`: any node claiming `true`.
 * Returns undefined if no node declared slicing.
 */
async function mergeSlicing(ctx: Ctx, schemaSet: SchemaNode[]): Promise<Slicing | undefined> {
  let merged: Slicing | undefined;
  const tightness: Record<string, number> = { open: 0, openAtEnd: 1, closed: 2 };
  for (const o of schemaSet) {
    const s = (o.el as unknown as { slicing?: Slicing }).slicing;
    if (!s) continue;
    if (!merged) merged = { slices: {}, origins: new Map(), declaredBy: o };
    const target = merged.slices as Record<string, SliceDef>;
    for (const [name, stated] of Object.entries(s.slices ?? {})) {
      const existing = target[name];
      const def = await withComputedMatch(ctx, schemaSet, o, name, stated);
      const layer: SliceLayer = { stated, schema: def.schema, origin: o };
      if (!existing) {
        target[name] = { ...def, layers: [layer], minBy: o, maxBy: o };
      } else if (await sameSlice(ctx, existing, def, o)) {
        target[name] = await foldSlice(ctx, schemaSet, o, existing, def, layer);
      } else {
        // Two slices that only share a name: profiles that are not related, each telling
        // its slice apart by something else. One table of slices holds one of them; the
        // other is listed as not checked.
        noteNotChecked(ctx, addressOf(ctx, 'slicing', merged.origins?.get(name), undefined, name));
        target[name] = { ...def, layers: [layer], minBy: o, maxBy: o };
      }
      merged.origins?.set(name, o);
    }
    if (s.rules !== undefined) {
      if (
        merged.rules === undefined ||
        (tightness[s.rules] ?? 0) > (tightness[merged.rules] ?? 0)
      ) {
        merged.rules = s.rules;
      }
    }
    if (s.ordered === true) merged.ordered = true;
  }
  if (merged) await addResourceMatches(ctx, schemaSet, merged);
  return merged;
}

// Is `def`, stated by node `o`, a further statement of the slice already in the table?
// Yes when the profile says so (`sliceIsConstraining`), when it is stated by a schema
// that derives from one that stated the slice before, or when the two are recognised by
// the same thing — one `match` is empty or contains the other (a profile constraining a
// part of an extension its definition slices: the two schemas are not related by `base`).
async function sameSlice(
  ctx: Ctx,
  existing: SliceDef,
  def: SliceDef,
  o: SchemaNode,
): Promise<boolean> {
  if (def.sliceIsConstraining === true) return true;
  if (isEmptyMatch(def.match) || isEmptyMatch(existing.match)) return true;
  if (matchPattern(existing.match, def.match) || matchPattern(def.match, existing.match)) {
    return true;
  }
  for (const layer of existing.layers ?? []) {
    if (await derivesFrom(ctx, o, layer.origin)) return true;
  }
  return false;
}

// Is the rule at node `o` written in the schema of `other`, or in one that derives from it?
// By the schemas themselves, not by their url: two versions of one url are two schemas, and
// neither derives from the other unless its `base` says so.
async function derivesFrom(ctx: Ctx, o: SchemaNode, other: SchemaNode): Promise<boolean> {
  const target = other.owner;
  if (target === undefined) return false;
  if (o.owner === target) return true;
  let from = o.owner;
  let url = from?.base;
  for (let depth = 0; url !== undefined && depth < MAX_SCHEMA_PATH_STEPS; depth++) {
    const schema = await ctx.resolve(url, from);
    if (schema === undefined) return false;
    if (schema === target) return true;
    from = schema;
    url = schema.base;
  }
  return false;
}

// A slice stated again constrains the slice that is there:
// - cardinality: the tightest of what is stated — the highest `min`, the lowest `max`.
//   A profile can only tighten, so along `base` that is the derived value; and it does
//   not depend on the order of two schemas that are not related (a profile constraining
//   a part of an extension, and the definition of that extension);
// - `match`: an item has to match what every statement says (`alsoMatch`). A statement
//   that says nothing (a differential that does not repeat the pattern) changes nothing;
// - the rules of the slice's schema: all of them apply — one layer per statement, each
//   keeping the address of the schema it is written in.
async function foldSlice(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  o: SchemaNode,
  existing: SliceDef,
  def: SliceDef,
  layer: SliceLayer,
): Promise<SliceDef> {
  const layers = [...(existing.layers ?? []), layer];
  const alsoMatch = [...(existing.alsoMatch ?? [])];
  const restated = !isEmptyMatch(def.match);
  if (restated && !isEmptyMatch(existing.match) && !deepEqual(existing.match, def.match)) {
    alsoMatch.push(existing.match);
  }
  const { byBinding: _a, alsoMatch: _b, min: _c, max: _d, ...rest } = { ...existing, ...def };
  const folded: SliceDef = {
    ...rest,
    match: restated ? def.match : existing.match,
    schema: def.schema ?? existing.schema,
    layers,
  };
  if (alsoMatch.length > 0) folded.alsoMatch = alsoMatch;
  // Stated again with the same value: the rule is the later statement's, as its address.
  const tighterMin = typeof def.min === 'number' && def.min >= (existing.min ?? -1);
  const min = tighterMin ? def.min : existing.min;
  if (min !== undefined) folded.min = min;
  folded.minBy = tighterMin ? o : existing.minBy;
  const tighterMax =
    typeof def.max === 'number' && def.max <= (existing.max ?? Number.POSITIVE_INFINITY);
  const max = tighterMax ? def.max : existing.max;
  if (max !== undefined) folded.max = max;
  folded.maxBy = tighterMax ? o : existing.maxBy;
  // Told apart by a value set: judged over all the layers — a later one may state the
  // value an earlier one left to a binding.
  const discriminator =
    discriminatorOf(o) ?? (await inheritedPart(ctx, schemaSet, o, discriminatorOf));
  const schemas = layers.flatMap((l) => (l.schema ? [l.schema] : []));
  const byBinding = discriminator
    ? toldApartByBinding(discriminator, schemas)
    : existing.byBinding === true || def.byBinding === true;
  if (byBinding) folded.byBinding = true;
  return folded;
}

// The schemas of a slice, the base first, each with the node that states it.
function sliceLayers(
  def: SliceDef,
  origin: SchemaNode | undefined,
): Array<{ schema?: FHIRSchemaElement; origin: SchemaNode | undefined }> {
  return def.layers ?? [{ schema: def.schema, origin }];
}

function withSliceSchemas(
  schemaSet: SchemaNode[],
  def: SliceDef,
  origin: SchemaNode | undefined,
  name: string,
): SchemaNode[] {
  let out = schemaSet;
  for (const layer of sliceLayers(def, origin)) {
    out = withSliceSchema(out, layer.schema, layer.origin, name);
  }
  return out;
}

type Discriminator = Array<{ type?: string; path: string }>;
const discriminatorOf = (node: SchemaNode): Discriminator | undefined =>
  (node.el as unknown as { slicing?: { discriminator?: Discriminator } }).slicing?.discriminator;

// A slice whose `match` is empty: the translator could not compute it, because the
// discriminator of the sliced element is stated in a base of the profile that adds the
// slice. Compute it here, from the discriminator in effect for the node that states the
// slice and the fixed / pattern values the slice states. Done per node, before the slices
// of the chain are folded: a profile further down may re-declare the slice without
// repeating those values, and then keeps this match.
async function withComputedMatch(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  o: SchemaNode,
  name: string,
  def: SliceDef,
): Promise<SliceDef> {
  if (name === '@default' || !def.schema) return def;
  const discriminator =
    discriminatorOf(o) ?? (await inheritedPart(ctx, schemaSet, o, discriminatorOf));
  if (!discriminator) return def;
  let out = def;
  if (isEmptyMatch(def.match)) {
    const match = buildSliceMatch(discriminator, def.schema as Record<string, unknown>);
    if (!isEmptyMatch(match)) out = { ...def, match };
  }
  if (isEmptyMatch(out.match)) {
    const match = await matchOfNamedElement(ctx, o, def.schema, discriminator);
    if (match !== undefined) out = { ...out, match };
  }
  return toldApartByBinding(discriminator, [def.schema]) ? { ...out, byBinding: true } : out;
}

// A slice that is built like an element of another profile (`profiles:
// ['…/library#Composition.section:codeA']`) states nothing itself: the values that tell it
// apart are written on that element. The latest statement of the element that has them
// decides.
async function matchOfNamedElement(
  ctx: Ctx,
  o: SchemaNode,
  schema: FHIRSchemaElement,
  discriminator: Discriminator,
): Promise<unknown> {
  if (schema.profiles?.length !== 1) return undefined;
  const entry = schema.profiles[0] as FHIRSchemaElementRef;
  const segments = placeOf(entry.path);
  if (!segments || segments.length === 0) return undefined;
  const profile = await ctx.resolve(entry.schema, o.owner);
  if (!profile) return undefined;
  const nodes = await nodesOfProfileElement(ctx, o, profile, segments, 'typeProfile');
  for (const node of nodes.reverse()) {
    const match = buildSliceMatch(discriminator, node.el as Record<string, unknown>);
    if (!isEmptyMatch(match)) return match;
  }
  return undefined;
}

// One of the discriminators points at an element for which the slice states no fixed or
// pattern value, only a required binding: the item belongs to the slice when its code is
// in that value set. That is a question for a terminology server, so the values of the
// other discriminators do not decide it — an item that has them may still be outside.
// `schemas`: every statement of the slice (one, or the layers of a re-declared slice).
function toldApartByBinding(discriminator: Discriminator, schemas: FHIRSchemaElement[]): boolean {
  for (const entry of discriminator) {
    if (entry.type !== 'value' && entry.type !== 'pattern') continue;
    const parts = entry.path
      .split('.')
      .map((part) => part.trim())
      .filter((part) => part !== '' && part !== '$this');
    if (parts.some((part) => part.includes('('))) continue;
    const valued = schemas.some(
      (schema) => !isEmptyMatch(buildSliceMatch([entry], schema as Record<string, unknown>)),
    );
    if (valued) continue;
    for (const schema of schemas) {
      let node: FHIRSchemaElement | undefined = schema;
      for (const part of parts) node = node?.elements?.[part];
      const binding = node === undefined ? undefined : bindingOf({ el: node } as SchemaNode);
      if (binding?.strength === 'required' && binding.valueSet) return true;
    }
  }
  return false;
}

// A slot that holds a resource (`Bundle.entry` sliced by `resource`, `contained` sliced by
// `$this`), with a single discriminator of type `type` or `profile`: the slice is the one
// whose schema names the resource type — or the profile — of the item. An item shows its
// type in `resourceType`; whether it conforms to a profile takes a validation of its own
// (`conformsTo`).
//
// A slice may name several types (`resource` of type Practitioner | PractitionerRole): the
// item belongs to it when it is one of them.
//
// By `type`, done only where the type alone tells the slices apart: no two slices name the
// same type. (hl7.fhir.uv.cgm slices `Bundle.entry` by type AND by
// `resource.ofType(Observation).code`, with ten slices of type Observation: matching
// those by type would put one item into all ten.)
async function addResourceMatches(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  slicing: Slicing,
): Promise<void> {
  let discriminator: Discriminator | undefined;
  let owner: FHIRSchema | undefined;
  for (const o of schemaSet) {
    const own = discriminatorOf(o);
    if (!own) continue;
    discriminator = own;
    owner = o.owner;
  }
  const by = discriminator?.length === 1 ? discriminator[0]?.type : undefined;
  if (by !== 'type' && by !== 'profile' && by !== 'value' && by !== 'pattern') return;
  const parts = (discriminator?.[0]?.path ?? '')
    .split('.')
    .map((part) => part.trim())
    .filter((part) => part !== '' && part !== '$this');
  // `item.resolve()`, `item.resolve().code`: the slice is told apart by the resource the
  // reference at `item` leads to (`referenceAlternatives`).
  const hop = parts.indexOf('resolve()');
  const at = hop === -1 ? parts : parts.slice(0, hop);
  const beyond = hop === -1 ? [] : parts.slice(hop + 1);
  if (at.some((part) => part.includes('('))) return; // ofType(), …
  const byValue = by === 'value' || by === 'pattern';
  // By value only through a reference — a value inside the target (a path that finds none
  // leaves the slice unrecognised, `referenceAlternatives`); by type or profile the path
  // ends at the resource.
  if (byValue ? hop === -1 : beyond.length > 0) return;

  const slices = slicing.slices as Record<string, SliceDef>;
  const found = new Map<string, ResourceAlternative[]>();
  for (const [name, def] of Object.entries(slices)) {
    if (name === '@default' || !isEmptyMatch(def.match)) continue;
    // The latest statement that names a type or a profile decides.
    const schemas = sliceLayers(def, undefined).map((layer) => layer.schema);
    for (const schema of schemas.reverse()) {
      const alternatives =
        hop === -1
          ? await resourceAlternatives(ctx, schema, at, owner, by === 'profile')
          : await referenceAlternatives(ctx, schema, at, owner, by, beyond);
      if (!alternatives) continue;
      found.set(name, alternatives);
      break;
    }
  }
  const named = new Map<string, number>();
  for (const alternatives of found.values()) {
    for (const { type } of alternatives) named.set(type ?? '', (named.get(type ?? '') ?? 0) + 1);
  }
  for (const [name, alternatives] of found) {
    if (by === 'type' && alternatives.some(({ type }) => named.get(type ?? '') !== 1)) continue;
    slices[name] = { ...(slices[name] as SliceDef), resources: alternatives };
  }
}

// One way an item can belong to a slice of a resource slot: the resource at `at` is of
// `type` (any type when absent) and, when `profiles` are named, conforms to one of them.
//
// `reference`: what is at `at` is a Reference, and the resource is the one it leads to.
// `match`: the value the resource has to hold (a discriminator that goes on beyond
// `resolve()`).
type ResourceAlternative = {
  at: string[];
  type?: string;
  profiles: FHIRSchema[];
  reference?: true;
  match?: unknown;
};

// What a slice says about the resource a reference leads to: one alternative per target
// the slice allows at `at` (`refers`).
//
//  - by `type`: the type of the target;
//  - by `profile`: the target's profile — or its type, when the slice names a resource
//    type and no profile;
//  - by `value` / `pattern` with a path beyond `resolve()` (`item.resolve().code`): the
//    value the target profile fixes there. The profile is where the slice says what the
//    value is; the item is in the slice when the resource holds it.
//
// Undefined when the slice names no target, a target that is not loaded or not a
// resource, or a profile that fixes no value at the path: the slice is not recognisable.
async function referenceAlternatives(
  ctx: Ctx,
  sliceSchema: FHIRSchemaElement | undefined,
  at: string[],
  owner: FHIRSchema | undefined,
  by: string,
  beyond: string[],
): Promise<ResourceAlternative[] | undefined> {
  let node: FHIRSchemaElement | undefined = sliceSchema;
  for (const part of at) node = node?.elements?.[part];
  const targets = node?.refers ?? [];
  const out: ResourceAlternative[] = [];
  for (const { profile: canonical } of targets) {
    const schema = await ctx.resolve(canonical, owner);
    if (schema?.kind !== 'resource') return undefined;
    const isProfile = schema.derivation === 'constraint';
    // `Reference(Resource)` tells nothing apart.
    if (schema.abstract === true && !isProfile) return undefined;
    const type = schema.type;
    if (by === 'type') out.push({ at, reference: true, type, profiles: [] });
    else if (by === 'profile') {
      out.push({ at, reference: true, type, profiles: isProfile ? [schema] : [] });
    } else {
      const match = buildSliceMatch(
        [{ type: by, path: beyond.join('.') }],
        schema as unknown as Record<string, unknown>,
      );
      if (isEmptyMatch(match)) return undefined;
      out.push({ at, reference: true, profiles: [], match });
    }
  }
  return out.length > 0 ? out : undefined;
}

// The resource a Reference leads to, when it is part of what is being validated — a
// contained resource, an entry of the root Bundle. `null`: it leads to nothing (no
// `reference`, or `#id` of no contained resource). `undefined`: to something elsewhere,
// which the walk cannot look at.
function referencedAtHand(ctx: Ctx, value: unknown): Record<string, unknown> | null | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const ref = (value as { reference?: unknown }).reference;
  if (typeof ref !== 'string' || ref === '') return null;
  const target = targetAtHand(ctx, ref);
  if (target) return target;
  return ref.startsWith('#') ? null : undefined;
}

// What a slice says about the resource at the discriminator path: one alternative per
// type it names. Undefined when it names none, or names something that is not a resource
// type or a profile that is not loaded — the slice is then not recognisable.
async function resourceAlternatives(
  ctx: Ctx,
  sliceSchema: FHIRSchemaElement | undefined,
  at: string[],
  owner: FHIRSchema | undefined,
  byProfile: boolean,
): Promise<ResourceAlternative[] | undefined> {
  let holder: FHIRSchemaElement | undefined = sliceSchema;
  for (const part of at.slice(0, -1)) holder = holder?.elements?.[part];
  const last = at[at.length - 1];
  const node = last === undefined ? holder : holder?.elements?.[last];
  if (!node) return undefined;
  // An element with several types is kept as a choice: `resource` lists the variants,
  // `resourcePractitioner` states the type.
  const stated = Array.isArray(node.choices)
    ? node.choices.map((variant) => holder?.elements?.[variant])
    : [node];

  const out: ResourceAlternative[] = [];
  for (const el of stated) {
    const schema = el?.type ? await ctx.resolve(el.type, owner) : undefined;
    if (schema?.kind !== 'resource' || schema.derivation === 'constraint') return undefined;
    const profiles: FHIRSchema[] = [];
    for (const entry of byProfile ? (el?.profiles ?? []) : []) {
      // An element of a profile says nothing about which resource a target is.
      if (entry.path !== undefined) return undefined;
      const profile = await ctx.resolve(entry.schema, owner);
      if (!profile) return undefined;
      profiles.push(profile);
    }
    // An abstract type (`Resource`) tells nothing apart by itself.
    if (schema.abstract === true && profiles.length === 0) return undefined;
    const type = schema.abstract === true ? undefined : (schema.type ?? el?.type);
    out.push({ at, ...(type ? { type } : {}), profiles });
  }
  return out.length > 0 ? out : undefined;
}

// `undefined`: it cannot be told — the item refers to a resource that is not at hand.
async function isResourceOf(
  ctx: Ctx,
  item: unknown,
  alternatives: ResourceAlternative[],
): Promise<boolean | undefined> {
  let elsewhere = false;
  for (const { at, type, profiles, reference, match } of alternatives) {
    let value: unknown = item;
    for (const part of at) value = (value as Record<string, unknown> | null | undefined)?.[part];
    if (reference) {
      const target = referencedAtHand(ctx, value);
      if (target === undefined) elsewhere = true;
      value = target;
    }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) continue;
    const resource = value as Record<string, unknown>;
    if (typeof resource.resourceType !== 'string') continue;
    if (type !== undefined && resource.resourceType !== type) continue;
    if (match !== undefined && !matchPattern(match, resource)) continue;
    if (profiles.length === 0) return true;
    for (const profile of profiles) {
      if (await conformsTo(ctx, resource, profile)) return true;
    }
  }
  return elsewhere ? undefined : false;
}

// Does the resource conform to the profile? A validation of its own: nothing it finds
// is reported, and what it leaves unchecked is not listed. The resource conforms when
// that validation has no error — under the settings in effect, so a rule that is
// skipped or lowered to a warning does not keep a resource out of a slice.
async function conformsTo(
  ctx: Ctx,
  resource: Record<string, unknown>,
  profile: FHIRSchema,
): Promise<boolean> {
  if (profile.type !== resource.resourceType) return false;
  let asked = ctx.conformance.get(resource);
  if (!asked) {
    asked = new Map();
    ctx.conformance.set(resource, asked);
  }
  // By the profile itself, not by its url: two versions of one url are two profiles, and
  // the verdict of one is not the verdict of the other.
  const known = asked.get(profile);
  // Being answered further up: two resources that require each other's profile.
  if (known !== undefined) return known === 'asking' ? true : known;
  asked.set(profile, 'asking');
  // Rooted like the same resource in the walk: in its container when it is one of the
  // contained resources at hand, in itself otherwise.
  const holder = (ctx.container ?? ctx.resource) as { contained?: unknown } | null;
  const container =
    holder !== null &&
    typeof holder === 'object' &&
    Array.isArray(holder.contained) &&
    holder.contained.includes(resource)
      ? holder
      : undefined;
  let bundles = ctx.bundlesOf.get(resource);
  if (!bundles) {
    bundles = container ? ctx.bundles : bundlesAround(ctx);
    ctx.bundlesOf.set(resource, bundles);
  }
  const trial: Ctx = {
    ...ctx,
    issues: [],
    deferred: [],
    notChecked: new Map(),
    replaced: new Map(),
    notEvaluated: new Set(),
    targetsNotResolved: new Set(),
    elementProfilesNotResolved: new Set(),
    own: { refs: new Set() },
    ...trialState(ctx),
    resource,
    rootResource: container ?? resource,
    container,
    bundles,
    slot: undefined,
    currentResourceType: resource.resourceType as string,
  };
  const schemaSet: SchemaNode[] = [];
  await addSchemas(trial, profile, profile.url, schemaSet, 'argument');
  await walkResource(trial, schemaSet, resource);
  // What the trial deferred (bindings, targets elsewhere) is not part of the verdict: the
  // walk asks no engine, and "conforms" has to be known now, to place the item.
  const conforms = trial.issues.every((issue) => (issue.severity ?? 'error') !== 'error');
  asked.set(profile, conforms);
  return conforms;
}

/**
 * Return slice names whose `match` pattern is satisfied by the item.
 * The `@default` slice is excluded — it's a fallback, not a match-by-pattern.
 */
async function classifyItem(
  ctx: Ctx,
  item: unknown,
  slicing: Slicing,
  ofExtensions: boolean,
  // Slices the item may belong to, which cannot be told: it refers to a resource elsewhere.
  undecided?: Set<string>,
): Promise<string[]> {
  const out: string[] = [];
  for (const [name, def] of Object.entries(slicing.slices ?? {})) {
    if (name === '@default') continue;
    if (def.resources) {
      const is = await isResourceOf(ctx, item, def.resources);
      if (is) out.push(name);
      else if (is === undefined) undecided?.add(name);
      continue;
    }
    const effective = effectiveMatch(def, name, ofExtensions);
    if (effective === undefined) continue;
    if (!matchPattern(effective, item) && !sameExtensionUrl(effective, item, ofExtensions)) {
      continue;
    }
    if ((def.alsoMatch ?? []).every((match) => matchPattern(match, item))) out.push(name);
  }
  return out;
}

// The slice of an extension names a canonical, which may carry a version (`…|1.0`); the
// extension in the data names the url. They are the same extension: the version is left
// out on both sides when they are compared (DESIGN.md §3.8).
function sameExtensionUrl(effective: unknown, item: unknown, ofExtensions: boolean): boolean {
  if (!ofExtensions) return false;
  const want = (effective as { url?: unknown } | undefined)?.url;
  const have = (item as { url?: unknown } | undefined)?.url;
  if (typeof want !== 'string' || typeof have !== 'string') return false;
  if (Object.keys(effective as object).length !== 1) return false;
  return splitCanonical(want).url === splitCanonical(have).url;
}

// Can the validator tell which items belong to the slice?
function isRecognisable(def: SliceDef, name: string, ofExtensions: boolean): boolean {
  return def.resources !== undefined || effectiveMatch(def, name, ofExtensions) !== undefined;
}

/**
 * The slice's effective discriminator pattern, with two FHIR-extension
 * conventions baked in:
 *
 * 1. If translator left `match: {}` empty because the URL lives in the
 *    slice's element schema, use `{url: schema.url}`.
 * 2. For sub-extensions inside a composite Extension, slice schemas often
 *    have no `url` (it'd be redundant — sub-extension URLs are short
 *    names). In that case, the slice name conventionally equals the
 *    sub-extension's `url` value, so fall back to `{url: <sliceName>}`.
 */
// The url a layer of an extension slice names: the field `url` of the form, or — for an
// extension whose definition fixes an absolute url without a profile — the row `url` with
// `fixed` that the form keeps as an element (DESIGN.md §3.8).
function sliceUrlOf(schema: FHIRSchemaElement | undefined): string | undefined {
  const url = (schema as { url?: unknown } | undefined)?.url;
  if (typeof url === 'string') return url;
  const fixed = (schema?.elements?.url as { fixed?: { value?: unknown } } | undefined)?.fixed
    ?.value;
  return typeof fixed === 'string' ? fixed : undefined;
}

function effectiveMatch(
  def: SliceDef,
  sliceName: string | undefined,
  ofExtensions: boolean,
): unknown | undefined {
  if (def.byBinding) return undefined;
  if (!isEmptyMatch(def.match)) return def.match;
  // The url conventions hold for extensions only. Any other slice with no match is one
  // the validator cannot tell apart from the other items (see `unrecognisable` below).
  if (!ofExtensions) return undefined;
  // A profile may re-declare the slice without the url: the nearest statement that has it.
  for (const layer of sliceLayers(def, undefined).reverse()) {
    const url = sliceUrlOf(layer.schema);
    if (url !== undefined) return { url };
  }
  if (sliceName) return { url: sliceName };
  return undefined;
}

// A slice of `extension` that has no `url` in any layer of the chain: the profile does not
// say which extension it is. The slice is still matched by its name (the old convention),
// and the fault of the profile is reported once per slice and validation: fs1106, rule
// `extension-slice`, skipped by default. DESIGN.md §3.8.
function reportSliceWithoutUrl(
  ctx: Ctx,
  def: SliceDef,
  name: string,
  slicing: Slicing,
  path: (string | number)[],
): void {
  if (!isEmptyMatch(def.match)) return;
  for (const layer of sliceLayers(def, undefined)) {
    if (sliceUrlOf(layer.schema) !== undefined) return;
  }
  const origin = slicing.origins?.get(name);
  const seen = ctx.slicesWithoutUrl.get(ctx.issues) ?? new Set<string>();
  ctx.slicesWithoutUrl.set(ctx.issues, seen);
  const rule = addressOf(ctx, 'extension-slice', origin, undefined, name);
  const id = `${rule.schema ?? ''}\u0000${rule.path ?? ''}\u0000${name}`;
  if (seen.has(id)) return;
  seen.add(id);
  addIssue(ctx, {
    code: FS.EXTENSION_SLICE_WITHOUT_URL,
    path,
    rule,
    expected: 'a url for the slice',
    got: name,
    message: `The slice ${name} of ${rule.path ?? 'extension'} names no extension (no url in the profile or its base)`,
  });
}

async function walkArrayItems(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  arr: unknown[],
  path: (string | number)[],
): Promise<void> {
  // Item-level schemaSet: strip `array` and the slicing block (slicing applies
  // at the array level, not per item).
  const itemSchemas = schemaSet.map((o) => ({
    ...o,
    el: stripArrayAndSlicing(o.el),
  }));

  const slicing = await mergeSlicing(ctx, schemaSet);
  const lastKey = [...path].reverse().find((segment) => typeof segment === 'string');
  const ofExtensions =
    lastKey === 'extension' ||
    lastKey === 'modifierExtension' ||
    schemaSet.some((o) => o.el.type === 'Extension');

  if (!slicing) {
    for (let i = 0; i < arr.length; i++) {
      await walk(ctx, itemSchemas, arr[i], [...path, i]);
    }
    return;
  }

  const counts = new Map<string, number>();
  const sliceOrder = Object.keys(slicing.slices ?? {});
  for (const name of sliceOrder) counts.set(name, 0);
  let maxIdx = -1; // highest slice-declaration index seen so far (for ordered)
  let sawUnmatched = false; // for openAtEnd: matched-after-unmatched → fs904
  const defaultSlice = (slicing.slices as Record<string, SliceDef> | undefined)?.['@default'];

  // Slices the validator cannot tell apart: no match could be computed (the discriminator
  // is of type `exists`, of type `profile` on anything but a resource, goes through
  // `resolve()`, or is not stated anywhere in the chain), or the slice is told apart by
  // a value set (`toldApartByBinding`). No item is ever counted for such a slice, so its cardinality is not
  // checked — reporting "found 0" for it would blame correct data. The result lists it as
  // not checked. With such a slice around, an item that matched nothing may belong to it:
  // the closed-slicing error is not raised either.
  const unrecognisable = new Set<string>();
  for (const [name, def] of Object.entries(slicing.slices ?? {})) {
    if (name !== '@default' && !isRecognisable(def, name, ofExtensions)) {
      unrecognisable.add(name);
      noteNotChecked(ctx, addressOf(ctx, 'slicing', slicing.origins?.get(name), undefined, name));
    }
    if (ofExtensions && name !== '@default') reportSliceWithoutUrl(ctx, def, name, slicing, path);
  }
  // The url of the extension this array is in, when it has a definition: a nested
  // extension with a relative url must be one of its slices (fs1107).
  // Only an Extension is "around": a resource or a datatype with a field `url` (ValueSet.url)
  // defines no sub-extensions.
  const around = ofExtensions ? valueAt(ctx.resource, path.slice(0, -1)) : undefined;
  const aroundIsExtension =
    around !== null &&
    typeof around === 'object' &&
    (ctx.nodesOf.get(around as object) ?? []).some(
      (o) => o.el.type === 'Extension' || (o.owner?.type === 'Extension' && !o.at),
    );
  const aroundUrl =
    aroundIsExtension && typeof (around as { url?: unknown }).url === 'string'
      ? ((around as { url: string }).url as string)
      : undefined;

  // Slices some item may belong to without the validator being able to tell: the item
  // refers to a resource that is not at hand (`isResourceOf`).
  const undecided = new Set<string>();

  for (let i = 0; i < arr.length; i++) {
    const item = arr[i];
    const maybe = new Set<string>();
    const matched = await classifyItem(ctx, valueOfItem(item), slicing, ofExtensions, maybe);
    // The item refers to a resource elsewhere: it may belong to these slices. Nothing is
    // said about it, and the minimum of those slices is not checked (below).
    for (const name of maybe) {
      if (!undecided.has(name)) {
        noteNotChecked(ctx, addressOf(ctx, 'slicing', slicing.origins?.get(name), undefined, name));
      }
      undecided.add(name);
    }

    if (matched.length > 1) {
      addIssue(ctx, {
        code: FS.SLICE_NOT_MATCHED,
        path: [...path, i],
        rule: addressOf(ctx, 'slicing', slicing.declaredBy),
        expected: 'one matching slice',
        got: matched,
      });
      await walk(ctx, itemSchemas, item, [...path, i]);
      continue;
    }

    if (matched.length === 0) {
      // `@default` slice (if present) is the fallback schema for items
      // that match no other slice. Its presence also suppresses the
      // closed-rule fs901 error.
      if (defaultSlice) {
        counts.set('@default', (counts.get('@default') ?? 0) + 1);
        await walk(
          ctx,
          withSliceSchemas(itemSchemas, defaultSlice, slicing.origins?.get('@default'), '@default'),
          item,
          [...path, i],
        );
        continue;
      }
      // A nested extension with a relative url no slice names: not defined by the extension
      // around it, whatever the rules say — as Java. Reported instead of fs901.
      const itemUrl = (valueOfItem(item) as { url?: unknown } | null)?.url;
      if (
        aroundUrl !== undefined &&
        isAbsoluteUri(aroundUrl) &&
        typeof itemUrl === 'string' &&
        !isAbsoluteUri(itemUrl) &&
        unrecognisable.size === 0 &&
        maybe.size === 0
      ) {
        addIssue(ctx, {
          code: FS.SUB_EXTENSION_NOT_DEFINED,
          path: [...path, i],
          rule: { rule: 'extension', key: aroundUrl },
          expected: Object.keys(slicing.slices ?? {}).filter((n) => n !== '@default'),
          got: itemUrl,
          message: `Sub-extension url '${itemUrl}' is not defined by the extension ${aroundUrl}`,
        });
        sawUnmatched = true;
        await walk(ctx, itemSchemas, item, [...path, i]);
        continue;
      }
      if (slicing.rules === 'closed' && unrecognisable.size === 0 && maybe.size === 0) {
        addIssue(ctx, {
          code: FS.SLICE_NOT_MATCHED,
          path: [...path, i],
          rule: addressOf(ctx, 'slicing', slicing.declaredBy),
          expected: Object.keys(slicing.slices ?? {}),
        });
      }
      // open / openAtEnd without @default: validate against base element only.
      sawUnmatched = true;
      await walk(ctx, itemSchemas, item, [...path, i]);
      continue;
    }

    // Exactly one slice — validate item with the slice schema on top.
    const name = matched[0] as string;
    counts.set(name, (counts.get(name) ?? 0) + 1);
    const slice = (slicing.slices as Record<string, SliceDef>)[name];
    const origin = slicing.origins?.get(name);
    const sliceRule = addressOf(ctx, 'slicing', origin, undefined, name);

    // openAtEnd: a matched item appearing AFTER any unmatched one → fs904.
    if (slicing.rules === 'openAtEnd' && sawUnmatched) {
      addIssue(ctx, {
        code: FS.UNMATCHED_NOT_AT_END,
        path: [...path, i],
        rule: sliceRule,
        expected: 'matched items before unmatched',
      });
    }

    // Ordered slicing (fs903): slice index must be non-decreasing across
    // matched items. Slices A,B,C declared in that order → data may run
    // [A, A, B, C] but not [B, A].
    if (slicing.ordered === true) {
      const idx = sliceOrder.indexOf(name);
      if (idx < maxIdx) {
        addIssue(ctx, {
          code: FS.SLICE_OUT_OF_ORDER,
          path: [...path, i],
          rule: sliceRule,
          expected: { sliceOrder, after: sliceOrder[maxIdx] },
          got: name,
        });
      } else {
        maxIdx = idx;
      }
    }

    await walk(ctx, withSliceSchemas(itemSchemas, slice, origin, name), item, [...path, i]);
  }

  // Per-slice cardinality
  for (const [name, slice] of Object.entries(slicing.slices ?? {})) {
    if (unrecognisable.has(name)) continue;
    const count = counts.get(name) ?? 0;
    const origin = slicing.origins?.get(name);
    // An item that could not be placed may be the one that is missing; the items that
    // were placed still count against the maximum.
    if (typeof slice.min === 'number' && count < slice.min && !undecided.has(name)) {
      addIssue(ctx, {
        code: FS.SLICE_CARDINALITY,
        path,
        rule: addressOf(ctx, 'slicing', slice.minBy ?? origin, undefined, name),
        expected: { slice: name, min: slice.min },
        got: count,
      });
    }
    if (typeof slice.max === 'number' && count > slice.max) {
      addIssue(ctx, {
        code: FS.SLICE_CARDINALITY,
        path,
        rule: addressOf(ctx, 'slicing', slice.maxBy ?? origin, undefined, name),
        expected: { slice: name, max: slice.max },
        got: count,
      });
    }
  }
}

// A slice that needs at least one item, on an element that is not in the data at all.
// With the array present the items are counted in walkArrayItems; with no array there is
// nothing to count and nothing to recognise — every such slice is short of its minimum,
// whatever it is told apart by. The element itself may be optional: the slice is required
// of the object that is there (`Observation.code.coding:loinc` of a `code` that is present),
// not of a parent that is absent. Reported where the array would be, like the count.
async function checkAbsentSlices(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  obj: Record<string, unknown>,
  path: (string | number)[],
): Promise<void> {
  const done = new Set<string>();
  let excluded: Set<string> | undefined;
  for (const o of schemaSet) {
    for (const [key, child] of Object.entries(o.el.elements ?? {})) {
      if (done.has(key) || key in obj || `_${key}` in obj) continue;
      // `extension` / `modifierExtension` write their slices as `slices` (DESIGN.md §3.8).
      if (!(asWalked(ctx.derived, key, child) as { slicing?: unknown } | undefined)?.slicing)
        continue;
      // A variant of a choice is absent whenever another variant is chosen.
      if (typeof child.choiceOf === 'string') continue;
      done.add(key);
      // An element a profile forbids has no slices to fill.
      excluded ??= collectStrings(schemaSet, (node) => node.el.excluded);
      if (excluded.has(key)) continue;
      const nodes = await resolveElementReferences(
        ctx,
        await findChildSchemas(ctx, schemaSet, key),
      );
      const slicing = await mergeSlicing(ctx, nodes);
      // A slice that names no extension is a fault of the profile, data or no data (fs1106).
      if (slicing && (key === 'extension' || key === 'modifierExtension')) {
        for (const [name, slice] of Object.entries(slicing.slices ?? {})) {
          if (name !== '@default') reportSliceWithoutUrl(ctx, slice, name, slicing, [...path, key]);
        }
      }
      for (const [name, slice] of Object.entries(slicing?.slices ?? {})) {
        if (name === '@default' || typeof slice.min !== 'number' || slice.min < 1) continue;
        addIssue(ctx, {
          code: FS.SLICE_CARDINALITY,
          path: [...path, key],
          rule: addressOf(
            ctx,
            'slicing',
            slice.minBy ?? slicing?.origins?.get(name),
            undefined,
            name,
          ),
          expected: { slice: name, min: slice.min },
          got: 0,
        });
      }
    }
  }
}

function withSliceSchema(
  schemaSet: SchemaNode[],
  schema: FHIRSchemaElement | undefined,
  origin: SchemaNode | undefined,
  name: string,
): SchemaNode[] {
  if (!schema) return schemaSet;
  return [
    ...schemaSet,
    {
      el: stripArrayAndSlicing(schema),
      def: schema,
      origins: [{ parent: origin, step: { step: 'slice', name } }],
      owner: origin?.owner,
      source: origin?.source,
      // Rules inside a slice are addressed `<element>:<slice>…`.
      declared: origin?.declared,
      at: origin?.declared === undefined ? undefined : `${origin.at ?? ''}:${name}`,
    },
  ];
}

function stripArrayAndSlicing(el: FHIRSchemaElement): FHIRSchemaElement {
  if (!el.array && !(el as unknown as { slicing?: unknown }).slicing) return el;
  const { array: _a, ...rest } = el;
  delete (rest as { slicing?: unknown }).slicing;
  return rest as FHIRSchemaElement;
}

// ─── pattern ─────────────────────────────────────────────────────────────

// ─── constraints (FHIRPath) ──────────────────────────────────────────────

/**
 * Evaluate `constraint` expressions via the pluggable FHIRPath engine.
 * One issue per failed constraint per node (union semantics — every
 * node's constraints apply).
 */
// ─── bundle integrity ────────────────────────────────────────────────────

// Checks of a Bundle as a whole. Run once for each Bundle, after its structure.
//
//  - fs1202: a `document` starts with a Composition, a `message` with a MessageHeader.
//  - fs1004, an error: a reference resolves — by the rules of the Bundle,
//    `resolveInBundle` — to more than one entry: several entries under one `fullUrl`,
//    and the reference names the version of none.
//  - fs1005, a warning: a relative reference resolves to no entry, yet there are entries
//    with that type and id — under a `fullUrl` the reference does not reach.
//
// Two entries with one `Type/id` under different `fullUrl`s are two resources of two
// servers: nothing to report by itself. DESIGN.md §5.14.
function checkBundleIntegrity(
  ctx: Ctx,
  obj: Record<string, unknown>,
  path: (string | number)[],
): void {
  const entries = Array.isArray(obj.entry) ? (obj.entry as unknown[]) : [];
  if (entries.length === 0) return;
  const resourceIn = (entry: unknown): Record<string, unknown> | undefined => {
    const resource = (entry as { resource?: unknown } | null)?.resource;
    return resource && typeof resource === 'object' && !Array.isArray(resource)
      ? (resource as Record<string, unknown>)
      : undefined;
  };

  const expected =
    obj.type === 'document' ? 'Composition' : obj.type === 'message' ? 'MessageHeader' : undefined;
  const first = entries[0];
  if (expected !== undefined && first !== null && typeof first === 'object') {
    const type = resourceIn(first)?.resourceType;
    if (type !== expected) {
      addIssue(ctx, {
        code: FS.BUNDLE_TYPE_STRUCTURE,
        path: [...path, 'entry', 0, 'resource'],
        expected,
        got: typeof type === 'string' ? type : '<missing>',
      });
    }
  }

  const index = indexOfBundle(ctx, obj);
  const numbers = (list: BundleEntry[]) => list.map((e) => e.index).join(', ');
  for (let i = 0; i < entries.length; i++) {
    const resource = resourceIn(entries[i]);
    if (!resource) continue;
    const fullUrl = (entries[i] as { fullUrl?: unknown }).fullUrl;
    const holder = typeof fullUrl === 'string' ? fullUrl : undefined;
    forEachReference(resource, [...path, 'entry', i, 'resource'], (ref, refPath) => {
      const found = resolveInBundle(index, ref, holder);
      if (found.entries.length > 1) {
        addIssue(ctx, {
          code: FS.BUNDLE_REFERENCE_AMBIGUOUS,
          path: refPath,
          expected: found.target,
          got: ref,
          message: `entries ${numbers(found.entries)} all answer to ${ref}`,
        });
        return;
      }
      // Resolved, or to nothing in the Bundle at all: an absolute reference that is the
      // `fullUrl` of no entry points outside it.
      if (found.alike.length === 0) return;
      addIssue(ctx, {
        code: FS.BUNDLE_REFERENCE_FULLURL_MISMATCH,
        severity: 'warning',
        path: refPath,
        expected: found.target,
        got: ref,
        message:
          `${ref} resolves to no entry` +
          (found.target === undefined ? '' : ` (${found.target})`) +
          `, but entries ${numbers(found.alike)} have this type and id`,
      });
    });
  }
}

// Every string `reference` in a resource. A Bundle inside is left to its own check: its
// references are resolved among its own entries.
function forEachReference(
  node: unknown,
  path: (string | number)[],
  cb: (ref: string, path: (string | number)[]) => void,
): void {
  if (node === null || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) forEachReference(node[i], [...path, i], cb);
    return;
  }
  if ((node as { resourceType?: unknown }).resourceType === 'Bundle') return;
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (k === 'reference' && typeof v === 'string') {
      cb(v, [...path, k]);
    } else {
      forEachReference(v, [...path, k], cb);
    }
  }
}

async function checkConstraints(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  // An object, or the value of a primitive element.
  obj: unknown,
  path: (string | number)[],
  node: FHIRPathNode | undefined,
): Promise<void> {
  const engine = ctx.fhirpath;
  if (!engine) return;

  // R5 constraint.suppress: a suppression on any schema-set node silences that key
  // everywhere (so a derived profile can suppress an inherited invariant).
  const suppressed = new Set<string>();
  for (const o of schemaSet) {
    const constraints = (o.el as { constraint?: Record<string, ConstraintDef> }).constraint;
    if (!constraints) continue;
    for (const [key, c] of Object.entries(constraints)) {
      if (c?.suppress) suppressed.add(key);
    }
  }

  for (const o of schemaSet) {
    const constraints = (o.el as { constraint?: Record<string, ConstraintDef> }).constraint;
    if (!constraints) continue;
    for (const [key, c] of Object.entries(constraints)) {
      if (suppressed.has(key)) continue;
      if (!c?.expression) continue;
      // `ele-1` / `txt-1` / `txt-2` are skipped by DEFAULT_CONFIG (config.ts).
      const rule = addressOf(ctx, 'constraint', o, undefined, key);
      if (ruleOff(ctx, rule)) continue;
      // `settings.replace`: another expression for this invariant of this version of
      // the schema it is written in — or, for an entry that names a text, of this text.
      const replacement = replacementFor(ctx.config, rule, o.owner?.version, c.expression);
      // An invariant the configuration gives to a named check (dom-3 → contained-referenced,
      // `codeChecks`) is checked in code, once the whole resource is walked.
      if (
        replacement === undefined &&
        obj === ctx.resource &&
        ctx.config.codeChecks.some(
          (entry) =>
            entry.check === 'contained-referenced' &&
            entry.key === key &&
            entry.schema === o.declared,
        )
      ) {
        if (!ctx.own.containedReferenced) ctx.own.containedReferenced = [];
        const checks = ctx.own.containedReferenced;
        // The same invariant reached by more than one route is one check.
        const id = JSON.stringify(rule);
        if (!checks.some((check) => JSON.stringify(check.rule) === id)) {
          checks.push({ node: o, rule, def: c, key });
        }
        continue;
      }
      const expression = replacement ?? c.expression;
      if (replacement !== undefined) count(ctx.replaced, rule);
      let result: unknown[];
      try {
        // %resource — the resource the value is in; %rootResource — the resource that
        // contains that one (itself, unless it is in `contained`); %context — the value.
        // An invariant written on the PLACE of a resource belongs to the resource around.
        const outer = ctx.slot?.nodes.has(o) ? ctx.slot : undefined;
        const resource = outer ? outer.resource : (ctx.resource ?? obj);
        const rootResource = outer
          ? (outer.rootResource ?? outer.resource)
          : (ctx.rootResource ?? ctx.resource ?? obj);
        result = await engine.evaluate(
          expression,
          obj,
          { resource, rootResource, context: obj },
          node,
        );
      } catch (e) {
        // The engine could not evaluate the expression. That says nothing about
        // the data, so it is not reported as a violation: surface it as a
        // warning (fs602), once per invariant, and move on.
        const seen = `${key}\u0000${expression}`;
        if (ctx.notEvaluated.has(seen)) continue;
        ctx.notEvaluated.add(seen);
        addIssue(ctx, {
          code: FS.INVARIANT_NOT_EVALUATED,
          severity: 'warning',
          path,
          schema: o.source,
          rule,
          expected: key,
          message: `${key} was not evaluated: ${e instanceof Error ? e.message : String(e)}`,
        });
        continue;
      }
      if (!isFHIRPathTruthy(result)) {
        const sev: IssueSeverity =
          c.severity === 'warning' || c.severity === 'information' ? c.severity : 'error';
        addIssue(ctx, {
          code: FS.INVARIANT_VIOLATED,
          severity: sev,
          path,
          schema: o.source,
          rule,
          expected: key,
          message: c.human,
        });
      }
    }
  }
}

// What the value at this scope is, for the FHIRPath engine. An element of a named
// type is that type; a nested element without one (`Bundle.entry`, a slice of
// `Observation.component`) is addressed from the type its schema describes. A
// profile describes the type it constrains, and a slice is the element it slices.
async function fhirpathNodeOf(
  ctx: Ctx,
  schemaSet: SchemaNode[],
): Promise<FHIRPathNode | undefined> {
  const type = pickType(schemaSet);
  if (type && type !== 'BackboneElement' && type !== 'Element') return { type };
  for (const o of schemaSet) {
    if (o.declared === undefined || o.at === undefined) continue;
    const of = (o.owner ?? (await ctx.resolve(o.declared)))?.type;
    if (!of) continue;
    const path = o.at
      .split('.')
      .map((segment) => segment.split(':')[0])
      .filter(Boolean)
      .join('.');
    return path ? { type: of, path } : { type: of };
  }
  return undefined;
}

type ConstraintDef = {
  expression?: string;
  human?: string;
  severity?: string;
  suppress?: boolean;
};

/** FHIRPath truthy: non-empty collection whose first element is not `false`. */
function isFHIRPathTruthy(result: unknown[]): boolean {
  if (!Array.isArray(result) || result.length === 0) return false;
  return result[0] !== false;
}

// ─── references ──────────────────────────────────────────────────────────

/**
 * `Reference.reference` against the `refers` of the element that holds it.
 *
 * The TYPE of the target against every list of targets: `fs1001` when no target of a
 * list allows it, `fs1006` when that cannot be told because the schema of a target is
 * not found. The type is the one of the target itself when the target is at hand — a
 * contained resource, an entry of the Bundle being validated — and otherwise the one
 * written in the reference (`Patient/1`).
 *
 * The PROFILE of the target, when a list allows the type only through profiles
 * (`us-core-patient`, not `Patient`): a target at hand is validated against them —
 * `fs1007` when it conforms to none. A target that is somewhere else is deferred
 * (DESIGN §12) with the profiles required of it, as is the question whether it EXISTS
 * (`fs1002`): only a store of resources can tell.
 */
async function checkReferenceTarget(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  obj: Record<string, unknown>,
  path: (string | number)[],
): Promise<void> {
  const ref = obj.reference;
  if (typeof ref !== 'string') return;

  // The rule is written on the element that holds the Reference (its `refers`).
  // A skipped copy takes no part; with every copy skipped the resolver is not
  // asked either.
  const declaring = schemaSet.filter((o) => (o.el.refers ?? []).length > 0);
  const active = declaring.filter((o) => !ruleOff(ctx, addressOf(ctx, 'reference', o)));
  if (declaring.length > 0 && active.length === 0) return;
  const rule = addressOf(ctx, 'reference', active[0]);
  if (active.length > 1) ctx.ruleNodes.set(rule, active);
  if (active.length === 0 && ruleOff(ctx, rule)) return;

  const refPath = [...path, 'reference'];
  const target = targetAtHand(ctx, ref);
  const targetType = target ? (target.resourceType as string) : parseReferenceType(ref);
  // A list is a rule of its own: a profile narrows the list of its base, and the
  // reference must pass both. The lists are not united.
  const required: string[][] = [];
  if (targetType) {
    for (const o of active) {
      const through = await checkTargetList(ctx, o, targetType, refPath);
      if (!through) continue;
      if (target) await checkTargetProfiles(ctx, o, target, through, ref, refPath);
      // With a target whose schema is not found the list cannot be judged from outside.
      else if (through.unresolved.length === 0) required.push(through.canonicals);
    }
  }

  // Deferred: does the target exist, and does it have the profiles required of it? Not
  // asked for a fragment or a URN, nor for an entry of the same Bundle — that one is here.
  if (ref.startsWith('#') || ref.startsWith('urn:') || inRootBundle(ctx, ref)) return;
  const item: DeferredReference = { type: 'reference', path: refPath, reference: ref, rule };
  if (required.length > 0) item.targetProfiles = required;
  const level = levelFor(ctx.config, rule);
  if (level) item.severity = level;
  defer(ctx, item);
}

// The entries of a Bundle, and which of them a reference means. An entry is found by its
// `fullUrl`, and only by it (FHIR, "Resolving references in Bundles"; what the Java
// validator does):
//  - an absolute reference is the `fullUrl` of the entry it means;
//  - a relative one (`Patient/1`) is made absolute with the base of the `fullUrl` of the
//    entry it is written in (`http://e.org/fhir/Observation/7` -> `http://e.org/fhir/`).
//    Written in an entry whose `fullUrl` is not such a URL (`urn:uuid:…`, none), it means
//    nothing inside the Bundle;
//  - `…/_history/2` means the entry under that `fullUrl` whose `meta.versionId` is `2`.
// Several entries may share a `fullUrl` (the versions of one resource): a reference that
// names no version then means all of them.
type BundleEntry = {
  index: number;
  resource: Record<string, unknown> | null;
  versionId?: string;
};
type BundleIndex = {
  byFullUrl: Map<string, BundleEntry[]>;
  byTypeAndId: Map<string, BundleEntry[]>;
  fullUrlOf: WeakMap<object, string>;
};

function indexOfBundle(ctx: Ctx, bundle: unknown): BundleIndex {
  const root = bundle as { resourceType?: unknown; entry?: unknown } | null;
  const known = root !== null && typeof root === 'object' ? ctx.bundleIndexes.get(root) : undefined;
  if (known) return known;
  const index: BundleIndex = {
    byFullUrl: new Map(),
    byTypeAndId: new Map(),
    fullUrlOf: new WeakMap(),
  };
  if (root === null || typeof root !== 'object' || root.resourceType !== 'Bundle') return index;
  ctx.bundleIndexes.set(root, index);
  const put = (map: Map<string, BundleEntry[]>, key: string, entry: BundleEntry) => {
    const list = map.get(key);
    if (list) list.push(entry);
    else map.set(key, [entry]);
  };
  const entries = Array.isArray(root.entry) ? root.entry : [];
  for (let i = 0; i < entries.length; i++) {
    const raw = entries[i];
    if (raw === null || typeof raw !== 'object') continue;
    const inner = raw.resource;
    const resource =
      inner && typeof inner === 'object' && typeof inner.resourceType === 'string'
        ? (inner as Record<string, unknown>)
        : null;
    const entry: BundleEntry = { index: i, resource };
    const versionId = (resource?.meta as { versionId?: unknown } | undefined)?.versionId;
    if (typeof versionId === 'string') entry.versionId = versionId;
    if (resource && typeof resource.id === 'string') {
      put(index.byTypeAndId, `${resource.resourceType}/${resource.id}`, entry);
    }
    if (typeof raw.fullUrl !== 'string') continue;
    put(index.byFullUrl, raw.fullUrl, entry);
    if (resource) index.fullUrlOf.set(resource, raw.fullUrl);
  }
  return index;
}

// What the Bundle being validated carries.
function bundleIndex(ctx: Ctx): BundleIndex {
  return indexOfBundle(ctx, ctx.bundleTargets.root);
}

// `http://e.org/fhir/Observation/7` -> `http://e.org/fhir/`. A `fullUrl` that is itself
// relative (`Observation/7`: not valid, fs1003, yet published) has the empty base — a
// relative reference written under it is then the `fullUrl` of another such entry.
const REST_BASE = /^(.*\/)?[A-Za-z]+\/[^/]+$/;
// `Patient/1/_history/2` -> `Patient/1`, `2`
const VERSIONED = /^(.+)\/_history\/([^/]+)$/;

// The entries a reference means (see above). `holder`: the `fullUrl` of the entry the
// reference is written in. `target`: the `fullUrl` it asks for, when that can be told.
// `alike`: for a relative reference that found nothing — the entries with its type and id.
function resolveInBundle(
  index: BundleIndex,
  ref: string,
  holder: string | undefined,
): { target?: string; entries: BundleEntry[]; alike: BundleEntry[] } {
  const versioned = VERSIONED.exec(ref);
  const plain = versioned?.[1] ?? ref;
  const version = versioned?.[2];
  const relative = !isAbsoluteUri(plain);
  const rest = relative && holder !== undefined ? REST_BASE.exec(holder) : null;
  const base = rest ? (rest[1] ?? '') : undefined;
  const absolute = (path: string) =>
    relative ? (base === undefined ? undefined : base + path) : path;
  const target = absolute(plain);
  // A `fullUrl` that itself names a version (bdl-8 forbids it) is found as it is written.
  const asWritten = version === undefined ? undefined : absolute(ref);
  const exact = asWritten === undefined ? undefined : index.byFullUrl.get(asWritten);
  const under = (target === undefined ? undefined : index.byFullUrl.get(target)) ?? [];
  const entries =
    exact ?? (version === undefined ? under : under.filter((e) => e.versionId === version));
  const alike =
    relative && entries.length === 0 && TYPE_AND_ID.test(plain)
      ? (index.byTypeAndId.get(plain) ?? [])
      : [];
  return target === undefined ? { entries, alike } : { target, entries, alike };
}

// The entry of the Bundle being validated a reference means: its resource; `null` when the
// entry carries none, or when several entries answer (fs1004) — in the Bundle, but there is
// no one target at hand; `undefined` when the reference is to nothing in the Bundle.
// A fragment (`#id`) is the `fullUrl` of no entry.
function bundleEntry(ctx: Ctx, ref: string): Record<string, unknown> | null | undefined {
  const index = bundleIndex(ctx);
  if (index.byFullUrl.size === 0) return undefined;
  // The entry the reference is written in: the resource, or the one that contains it.
  const holder = ctx.container ?? ctx.resource;
  const fullUrl = holder && typeof holder === 'object' ? index.fullUrlOf.get(holder) : undefined;
  const { entries } = resolveInBundle(index, ref, fullUrl);
  if (entries.length === 0) return undefined;
  return entries.length === 1 ? (entries[0] as BundleEntry).resource : null;
}

// Is the reference to a resource carried by the Bundle being validated?
function inRootBundle(ctx: Ctx, ref: string): boolean {
  return bundleEntry(ctx, ref) !== undefined;
}

// The referenced resource, when it is part of what is being validated: a contained
// resource (`#id`) or an entry of the root Bundle.
function targetAtHand(ctx: Ctx, ref: string): Record<string, unknown> | undefined {
  if (!ref.startsWith('#')) return bundleEntry(ctx, ref) ?? undefined;
  const id = ref.slice(1);
  const holder = (ctx.container ?? ctx.resource) as { contained?: unknown } | null;
  if (id === '' || holder === null || typeof holder !== 'object') return undefined;
  for (const contained of Array.isArray(holder.contained) ? holder.contained : []) {
    if (
      contained !== null &&
      typeof contained === 'object' &&
      contained.id === id &&
      typeof contained.resourceType === 'string'
    ) {
      return contained as Record<string, unknown>;
    }
  }
  return undefined;
}

// The type is allowed by this list only through profiles: the target has to conform to
// one of them. `unresolved` — targets of the list whose schema is not found.
// `canonicals` — the same profiles as the list writes them (`…/us-core-patient|7.0.0`).
type ThroughProfiles = { profiles: FHIRSchema[]; canonicals: string[]; unresolved: string[] };

// One list of targets (`refers` of one schema node) against the type of the referenced
// resource. A target is the canonical of a resource definition or of a profile: the
// type it allows is the `type` of its schema (`…/us-core-patient` -> `Patient`).
// Answers with the profiles when it is only they that allow the type; reports when
// nothing does.
async function checkTargetList(
  ctx: Ctx,
  o: SchemaNode,
  targetType: string,
  path: (string | number)[],
): Promise<ThroughProfiles | undefined> {
  const allowed = new Set<string>();
  const unresolved: string[] = [];
  const profiles: FHIRSchema[] = [];
  const canonicals: string[] = [];
  for (const target of o.el.refers ?? []) {
    // Schemas of CONVERTER_VERSION 16 and older hold plain strings here.
    if (typeof target?.profile !== 'string') {
      throw new Error(
        'fhirschema: `refers` is a list of { profile, mustSupport? } — regenerate the schema',
      );
    }
    const schema = await targetSchema(ctx, target.profile, o.owner);
    const type = schema?.type;
    if (!schema || !type) {
      unresolved.push(target.profile);
      continue;
    }
    if (type !== targetType) {
      // An abstract type (`Resource`, `DomainResource`) allows what is based on it; an
      // interface, and a type whose bases are not all here, cannot be told.
      if ((await basedOn(ctx, targetType, type, schema)) !== false) return undefined;
      allowed.add(type);
      continue;
    }
    // The definition of the type itself: any resource of the type will do.
    if (schema.derivation !== 'constraint') return undefined;
    profiles.push(schema);
    canonicals.push(target.profile);
  }
  if (profiles.length > 0) return { profiles, canonicals, unresolved };

  // The type is none of the known ones. With a target whose schema is not found the
  // list cannot be judged: that is said (fs1006), not guessed.
  if (unresolved.length > 0) {
    reportTargetsNotResolved(ctx, o, unresolved, targetType, path);
    return undefined;
  }
  addIssue(ctx, {
    code: FS.INVALID_REFERENCE_TYPE,
    path,
    rule: addressOf(ctx, 'reference', o),
    expected: [...allowed],
    got: targetType,
  });
  return undefined;
}

// Is the resource type based on the abstract type a target names? `false` when it is told
// that it is not: the type of the target is not abstract (nothing is based on `Patient`), or
// the bases of the resource type were walked to the one that has no base and the type is not
// among them. `undefined` when it cannot be told: an interface (`settings.interfaces`) is no
// base of anything, the resource type has no definition, a base of it is not found, or its
// bases go in a circle.
async function basedOn(
  ctx: Ctx,
  resourceType: string,
  type: string,
  target: FHIRSchema,
): Promise<boolean | undefined> {
  // A profile whose type has no definition: abstract or not is not known, the bases still tell.
  const definition = target.derivation === 'constraint' ? await ctx.resolve(type, target) : target;
  if (definition && definition.abstract !== true) return false;
  if (ctx.config.interfaces.has(type)) return undefined;
  let cur: FHIRSchema | undefined = await ctx.resolve(resourceType, target);
  // By the definition itself: two versions of one url are two definitions.
  const seen = new Set<FHIRSchema>();
  while (cur && !seen.has(cur)) {
    if (cur.type === type) return true;
    if (!cur.base) return false;
    seen.add(cur);
    cur = await ctx.resolve(cur.base, cur);
  }
  return undefined;
}

// Once per target and validation. A skipped rule reports nothing, so it must not use up
// the one report either.
function reportTargetsNotResolved(
  ctx: Ctx,
  o: SchemaNode,
  unresolved: string[],
  targetType: string,
  path: (string | number)[],
): void {
  const rule = addressOf(ctx, 'reference-target', o);
  if (ruleOff(ctx, rule)) return;
  const unreported = unresolved.filter((target) => !ctx.targetsNotResolved.has(target));
  if (unreported.length === 0) return;
  for (const target of unreported) ctx.targetsNotResolved.add(target);
  addIssue(ctx, {
    code: FS.REFERENCE_TARGET_NOT_RESOLVED,
    path,
    rule,
    expected: unreported,
    got: targetType,
  });
}

// The target is here, so it is validated: it has to conform to one of the profiles the
// list allows its type through. What it claims in `meta.profile` is not asked.
async function checkTargetProfiles(
  ctx: Ctx,
  o: SchemaNode,
  target: Record<string, unknown>,
  through: ThroughProfiles,
  ref: string,
  path: (string | number)[],
): Promise<void> {
  for (const profile of through.profiles) {
    if (await conformsTo(ctx, target, profile)) return;
  }
  // It may conform to the one whose schema is not found.
  if (through.unresolved.length > 0) {
    reportTargetsNotResolved(ctx, o, through.unresolved, target.resourceType as string, path);
    return;
  }
  addIssue(ctx, {
    code: FS.REFERENCE_TARGET_PROFILE,
    path,
    rule: addressOf(ctx, 'reference', o),
    expected: through.canonicals,
    got: ref,
  });
}

// A target may name a version of the profile (`…/us-core-practitioner|7.0.0`). A version
// that is not loaded is a target whose schema is not found, like any other.
async function targetSchema(
  ctx: Ctx,
  canonical: string,
  from?: FHIRSchema,
): Promise<FHIRSchema | undefined> {
  return await ctx.resolve(canonical, from);
}

const REF_TYPE_RX = /(?:^|\/)([A-Z][A-Za-z]+)\/[^/]+(?:\/_history\/.+)?$/;

function parseReferenceType(ref: string): string | undefined {
  if (ref.startsWith('#')) return undefined;
  if (ref.startsWith('urn:')) return undefined;
  return REF_TYPE_RX.exec(ref)?.[1];
}

// ─── pattern ─────────────────────────────────────────────────────────────

// ─── terminology bindings ────────────────────────────────────────────────

type Binding = { strength?: string; valueSet?: string };
const bindingOf = (node: SchemaNode): Binding | undefined =>
  (node.el as { binding?: Binding }).binding;

// The binding a node states, completed along the base chain: a profile may restate only
// the strength of a binding (`extensible` over the base's `example`) and leave the value
// set to its base. The rule is the profile's — its strength, its address — with the
// inherited value set.
async function effectiveBinding(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  o: SchemaNode,
): Promise<Binding | undefined> {
  const own = bindingOf(o);
  if (!own || own.valueSet) return own;
  const valueSet = await inheritedPart(ctx, schemaSet, o, (node) => bindingOf(node)?.valueSet);
  return valueSet === undefined ? own : { ...own, valueSet };
}

async function deferBindings(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  value: unknown,
  path: (string | number)[],
): Promise<void> {
  for (const o of schemaSet) {
    const b = await effectiveBinding(ctx, schemaSet, o);
    if (!b?.valueSet || !b.strength) continue;
    // Examples are never validated; a strength that is none of the four says nothing.
    if (b.strength !== 'required' && b.strength !== 'extensible' && b.strength !== 'preferred') {
      continue;
    }
    const rule = addressOf(ctx, 'binding', o);
    if (ruleOff(ctx, rule)) continue;
    if (await bindingExcepted(ctx, o, b.valueSet, value)) continue;
    const item: Deferred = {
      type: 'terminology',
      path,
      value,
      // The manifest (`settings.versions`) may say which version of the value set is meant.
      valueSet: pinned(ctx.config.versions, b.valueSet),
      strength: b.strength,
      rule,
    };
    const valueType = fhirTypeOf(o.el) ?? pickType(schemaSet);
    if (valueType) item.valueType = valueType;
    if (o.source) item.schema = o.source;
    const level = levelFor(ctx.config, rule);
    if (level) item.severity = level;
    defer(ctx, item);
    if (value && typeof value === 'object') ctx.boundValues.add(value);
  }
}

// A Coding no binding judges — none, or an example one — is checked against its own code
// system: the code is there, the display is one the system has for it. As the Java
// validator does (checkCodedElement): a CodeableConcept is judged through its codings.
// Coding.system has to be an absolute reference: http:, https: or urn:, as the Java
// validator has it (TERMINOLOGY_TX_SYSTEM_RELATIVE). Checked in the walk, bound or not; a
// coding with a relative system is not asked about. DESIGN.md §5.21.
function checkCodeSystemAddress(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  value: unknown,
  path: (string | number)[],
): boolean {
  if (pickType(schemaSet) !== 'Coding' || !value || typeof value !== 'object') return true;
  const { system, code } = value as { system?: unknown; code?: unknown };
  // Without a code there is nothing to look up, and Java says nothing either.
  if (typeof system !== 'string' || typeof code !== 'string') return true;
  if (/^(https?|urn):/.test(system)) return true;
  addIssue(ctx, {
    code: FS.RELATIVE_CODE_SYSTEM,
    path: [...path, 'system'],
    rule: { rule: 'code' },
    expected: 'an absolute reference (http:, https:, urn:)',
    got: system,
  });
  return false;
}

function deferCode(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  value: unknown,
  path: (string | number)[],
): void {
  if (pickType(schemaSet) !== 'Coding' || !value || typeof value !== 'object') return;
  const coding = value as {
    system?: unknown;
    code?: unknown;
    version?: unknown;
    display?: unknown;
  };
  if (typeof coding.system !== 'string' || typeof coding.code !== 'string') return;
  if (ctx.boundValues.has(value)) return;
  // A coding of a CodeableConcept a binding judges.
  if (path.length >= 2 && path[path.length - 2] === 'coding') {
    const concept = valueAt(ctx.resource, path.slice(0, -2));
    if (concept && typeof concept === 'object' && ctx.boundValues.has(concept)) return;
  }
  const rule: RuleAddress = { rule: 'code' };
  if (ruleOff(ctx, rule)) return;
  const asked: DeferredCode['value'] = { system: coding.system, code: coding.code };
  if (typeof coding.version === 'string') asked.version = coding.version;
  if (typeof coding.display === 'string') asked.display = coding.display;
  const item: DeferredCode = { type: 'code', path, value: asked, rule };
  const level = levelFor(ctx.config, rule);
  if (level) item.severity = level;
  defer(ctx, item);
}

// A value an entry of bindingExceptions (DEFAULT_CONFIG) says is not asked of this value
// set under this element: by default xml | json | ttl in CapabilityStatement.format before
// R6. Any other binding of the element still applies.
async function bindingExcepted(
  ctx: Ctx,
  o: SchemaNode,
  valueSet: string,
  value: unknown,
): Promise<boolean> {
  if (typeof value !== 'string') return false;
  const url = valueSet.split('|')[0];
  for (const e of ctx.config.bindingExceptions) {
    if (e.valueSet !== url || o.at !== e.path || o.owner?.type !== e.type) continue;
    if (!e.values.includes(value)) continue;
    if (e.beforeFhirVersion !== undefined) {
      const version = await fhirVersionOf(ctx);
      if (version !== undefined && Number.parseInt(version, 10) >= Number(e.beforeFhirVersion)) {
        continue;
      }
    }
    return true;
  }
  return false;
}

// ─── value constraints: maxLength, minLength + minValue[x] / maxValue[x] ───

type LimitRule = { key: string; side: LimitSide; type: string };

// The limits written on a schema node. Most nodes have none: looked up once per node.
const NO_LIMITS: LimitRule[] = [];

function limitsOf(derived: Derived, el: object): LimitRule[] {
  let rules = derived.limitRules.get(el);
  if (rules) return rules;
  rules = NO_LIMITS;
  for (const key of Object.keys(el)) {
    const limit = limitKey(key);
    if (!limit) continue;
    if (rules === NO_LIMITS) rules = [];
    rules.push({ key, ...limit });
  }
  derived.limitRules.set(el, rules);
  return rules;
}

function checkValueConstraints(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  value: unknown,
  path: (string | number)[],
): void {
  for (const o of schemaSet) {
    const el = o.el as Record<string, unknown>;

    if (
      typeof el.maxLength === 'number' &&
      typeof value === 'string' &&
      value.length > el.maxLength
    ) {
      addIssue(ctx, {
        code: FS.STRING_TOO_LONG,
        path,
        schema: o.source,
        rule: addressOf(ctx, 'value-limit', o),
        expected: el.maxLength,
        got: value.length,
      });
    }

    // `minLength`: the least number of characters of a primitive value, as written. A
    // string, a boolean and an integer are written one way; a decimal is not (`1.50` is
    // 1.5 once JSON is read), so there the rule is not applied, and the result says so.
    if (typeof el.minLength === 'number' && value !== null && value !== undefined) {
      const rule = addressOf(ctx, 'value-limit', o);
      const written =
        typeof value === 'string'
          ? value
          : typeof value === 'boolean' ||
              (typeof value === 'number' && pickType(schemaSet) !== 'decimal')
            ? String(value)
            : undefined;
      if (written === undefined) {
        if (typeof value === 'number' && !ruleOff(ctx, rule)) noteNotChecked(ctx, rule);
      } else if (written.length < el.minLength) {
        addIssue(ctx, {
          code: FS.VALUE_TOO_SHORT,
          path,
          schema: o.source,
          rule,
          expected: el.minLength,
          got: written.length,
        });
      }
    }

    if (value === null || value === undefined) continue;
    for (const limit of limitsOf(ctx.derived, el)) {
      const result = checkLimit(limit.side, limit.type, el[limit.key], value, ctx.now);
      if (result.outcome === 'broken') {
        addIssue(ctx, {
          code: limit.side === 'min' ? FS.VALUE_BELOW_MINIMUM : FS.VALUE_ABOVE_MAXIMUM,
          path,
          schema: o.source,
          rule: addressOf(ctx, 'value-limit', o),
          expected: result.expected,
          got: result.got,
        });
      } else if (result.outcome === 'unknown') {
        // The limit is there and nothing can be said: a year against a day of that
        // year, a unit that cannot be converted.
        noteNotChecked(ctx, addressOf(ctx, 'value-limit', o));
      }
    }
  }
}

// ─── fixed[X] strict equality ─────────────────────────────────────────────

function checkFixed(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  value: unknown,
  path: (string | number)[],
): void {
  for (const o of schemaSet) {
    const f = (o.el as { fixed?: { type: string; value: unknown } }).fixed;
    if (!f) continue;
    const rule = addressOf(ctx, 'fixed', o);
    if (ruleOff(ctx, rule)) continue;
    if (!deepEqual(f.value, value)) {
      addIssue(ctx, {
        code: FS.FIXED_MISMATCH,
        path,
        schema: o.source,
        rule,
        expected: f.value,
        got: value,
      });
    }
  }
}

/** Strict structural equality (FHIR `fixed[X]` semantics). */
function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!deepEqual(a[i], b[i])) return false;
    return true;
  }
  if (a !== null && typeof a === 'object' && b !== null && typeof b === 'object') {
    const ao = a as Record<string, unknown>;
    const bo = b as Record<string, unknown>;
    const aKeys = Object.keys(ao);
    const bKeys = Object.keys(bo);
    if (aKeys.length !== bKeys.length) return false;
    for (const k of aKeys) if (!deepEqual(ao[k], bo[k])) return false;
    return true;
  }
  return false;
}

// ─── pattern ─────────────────────────────────────────────────────────────

function checkPatterns(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  value: unknown,
  path: (string | number)[],
): void {
  for (const o of schemaSet) {
    const p = o.el.pattern;
    if (!p) continue;
    const rule = addressOf(ctx, 'pattern', o);
    if (ruleOff(ctx, rule)) continue;
    if (!matchPattern(p.value, value)) {
      addIssue(ctx, {
        code: FS.PATTERN_MISMATCH,
        path,
        schema: o.source,
        rule,
        expected: p.value,
        got: value,
      });
    }
  }
}

/**
 * Deep-partial match used by `pattern[X]` (and reused for slice classification).
 * - Object: every key in pattern must deep-match in value; extras in value allowed.
 * - Array: every pattern item must be matched by some value item (subset, order-insensitive).
 * - Primitive: strict equality.
 *
 * Cross-cardinality leniency: if pattern is an object/primitive but value is
 * an array, we check whether *any* item in the array matches the pattern.
 * This mirrors FHIRPath's implicit "any item" semantics on array fields and
 * is what slicing discriminators expect (e.g. `coding.code` against a
 * `coding[]` array).
 */
function matchPattern(pattern: unknown, value: unknown): boolean {
  if (Array.isArray(pattern)) {
    if (!Array.isArray(value)) return false;
    return pattern.every((p) => value.some((v) => matchPattern(p, v)));
  }
  // Non-array pattern vs array value → "any item matches"
  if (!Array.isArray(pattern) && Array.isArray(value)) {
    return value.some((v) => matchPattern(pattern, v));
  }
  if (pattern !== null && typeof pattern === 'object') {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
    const po = pattern as Record<string, unknown>;
    const vo = value as Record<string, unknown>;
    for (const k of Object.keys(po)) {
      if (!matchPattern(po[k], vo[k])) return false;
    }
    return true;
  }
  return pattern === value;
}

function checkArrayCardinality(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  arr: unknown[],
  path: (string | number)[],
): void {
  // Take the tightest bounds across schemaSet.
  let min = 0;
  let max = Number.POSITIVE_INFINITY;
  let minBy: SchemaNode | undefined;
  let maxBy: SchemaNode | undefined;
  for (const o of schemaSet) {
    const hasMin = typeof o.el.min === 'number';
    const hasMax = typeof o.el.max === 'number';
    if (!hasMin && !hasMax) continue;
    // A skipped bound does not take part in "tightest".
    if (ruleOff(ctx, addressOf(ctx, 'cardinality', o))) continue;
    if (hasMin && (o.el.min as number) > min) {
      min = o.el.min as number;
      minBy = o;
    }
    if (hasMax && (o.el.max as number) < max) {
      max = o.el.max as number;
      maxBy = o;
    }
  }
  if (arr.length < min) {
    addIssue(ctx, {
      code: FS.TOO_FEW,
      path,
      rule: addressOf(ctx, 'cardinality', minBy),
      expected: min,
      got: arr.length,
    });
  }
  if (arr.length > max) {
    addIssue(ctx, {
      code: FS.TOO_MANY,
      path,
      rule: addressOf(ctx, 'cardinality', maxBy),
      expected: max,
      got: arr.length,
    });
  }
}

function jsTypeOf(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}
