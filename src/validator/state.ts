// The state of one validation: the context of a walk, issues, addresses of rules, schema nodes.

import type { FHIRSchema, FHIRSchemaElement } from '../converter/types.js';
import type { CompiledConfig, NotChecked, Replaced, RuleAddress, RuleType } from './config.js';
import { isSkipped, levelFor, ruleOfCode } from './config.js';
import type { ConstraintDef } from './constraints.js';
import type { Context } from './context.js';
import type { Deferred } from './deferred.js';
import { FS } from './errors.js';
import type { BundleIndex } from './references.js';
import type { LinkTargets } from './resource.js';
import type { ResolveIndex } from './run.js';
import type { SchemaPath, SchemaStep } from './schema-path.js';
import type { SchemaLookup } from './source.js';
import type {
  FHIRPathEvaluator,
  ValidateOptions,
  ValidateSettings,
  ValidationIssue,
} from './types.js';
import type { LimitRule } from './values.js';
import type { NarrativeReport } from './xhtml.js';

// Per-validation context threaded through every walk/check function (the
// "validateContext" / session of the three-context model). The `resolve` /
// `settings` half is the immutable system context (copied in from the public
// ValidateContext); the rest is mutable session state that accumulates as we
// descend. `opts` are the per-call options.
//
//   resource      — the resource currently being walked (%resource)
//   rootResource  — the resource that CONTAINS it (%rootResource): itself, unless it is
//                   in `contained`. An entry of a Bundle is its own root (§5.13).
// Where a resource is rooted when it is walked: the resource that contains it, and the one
// that carries it — whose other carried resources are beside it. Whoever finds a resource
// says its place: the object cannot tell, one object may be in several places.
export type Place = { container?: unknown; carrier?: object };

export interface Ctx {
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
  // The nearest resource that CARRIES the one being walked without containing it — a
  // `Parameters` around its parameters, a Bundle around its entries. A contained resource
  // has the carrier of its container. Where a `Type/id` reference of a carried resource
  // finds the resource carried beside it (`carriedBeside`).
  carrier?: object;
  // The place the resource being walked sits in (`Patient.contained`, `Bundle.entry.resource`):
  // the schema nodes of that place, and the resource the place belongs to. An invariant
  // written ON the place is the outer resource's — its `%resource` and `%rootResource`
  // are the outer ones; `%context` is the resource in the place. DESIGN.md §5.13.
  slot?: { nodes: Set<SchemaNode>; resource: unknown; rootResource: unknown };
  // Does this resource conform to that profile, in that place? Answered once per
  // validation; a question that is being answered (a cycle of references) counts as yes.
  // By the place too: one object carried by two resources has other resources beside it
  // in each, and its references lead to those.
  conformance: WeakMap<object, Map<FHIRSchema, (Place & { verdict: boolean | 'asking' })[]>>;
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
  //   bundleIndexes   — the entries of a Bundle by fullUrl and by type and id
  //   carriedIndexes  — the resources a resource carries, by type and id (`null`: several)
  //   resolveIndexes  — the same, as `resolve()` of an invariant reads it
  //   linkTargets     — what a link inside a narrative can point to, by resource
  //   slicesWithoutUrl — extension slices without a url already reported, by issue list
  ruleNodes: WeakMap<RuleAddress, SchemaNode[]>;
  bundleIndexes: WeakMap<object, BundleIndex>;
  carriedIndexes: WeakMap<object, Promise<Map<string, Record<string, unknown> | null>>>;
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
export type Derived = {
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

export async function derivedOf(ctx: Context): Promise<Derived> {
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

// The id of an element, where the walk found it. `scope` is the element whose content has
// ids of its own (`idScopes`), when the element is inside one.
export type ElementId = { id: string; path: (string | number)[]; scope?: (string | number)[] };

type ResourceState = {
  // The ids of the elements of the resource, by the place of each: noted when the walk
  // takes an object for an element, so a place is counted once however often it is walked,
  // and an object the walk does not reach — under a property no schema names — is not
  // counted (`checkIdsAreUnique`).
  ids: Map<string, ElementId>;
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
  // The places of the values a binding judges — a Coding, a Quantity, a CodeableConcept —
  // as `JSON.stringify(path)`. A place, not the object: the same object written at two
  // places of a resource is bound only where a binding is.
  bound: Set<string>;
  // A value that was reported and not walked — one value where a list is expected. What
  // it refers to is not known, so `refs` is not all of them.
  partial?: true;
};

// The state of a resource whose walk begins: the root, a resource it carries or contains,
// and a resource walked on trial.
export const resourceState = (): ResourceState => ({
  refs: new Set(),
  ids: new Map(),
  bound: new Set(),
});

// Single issue-emission point — also the natural hook for logging.
//
// Every issue carries the address of the rule it broke (`issue.rule`); a site
// that does not give one gets the bare rule type of its code. `settings.skip`
// and `settings.severity` are applied here, so no site can forget them. Rules
// that cost real work (FHIRPath, terminology, the resolver, regexes, the Bundle
// pass) are also tested with `ruleOff` BEFORE the work is done.
// Notes the id of the element at `path` of the resource being walked. What `_field` says
// of a primitive is said of the element at `field`. An element under a place of `idScopes`
// belongs to the nearest such element above it; a place names an element, so the type of
// the resource alone is none.
export function noteElementId(ctx: Ctx, element: object, path: (string | number)[]): void {
  const id = (element as { id?: unknown }).id;
  if (typeof id !== 'string') return;
  const at = path.map((s) => (typeof s === 'string' && s.startsWith('_') ? s.slice(1) : s));
  let scope: (string | number)[] | undefined;
  let place = ctx.currentResourceType ?? '';
  for (let k = 0; k < at.length; k++) {
    // The elements above this one: a list is not one, each of its items is.
    if (k > 0 && typeof at[k] !== 'number' && ctx.config.idScopes.has(place)) {
      scope = at.slice(0, k);
    }
    if (typeof at[k] === 'string') place += `.${at[k]}`;
  }
  ctx.own.ids.set(JSON.stringify(at), { id, path: at, ...(scope ? { scope } : {}) });
}

export function addIssue(ctx: Ctx, issue: ValidationIssue): void {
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
export const MAX_SCHEMA_PATH_STEPS = 64;

export function attachSchemaPaths(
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
export function ruleOff(ctx: Ctx, address: RuleAddress): boolean {
  if (!isSkipped(ctx.config, address)) return false;
  noteNotChecked(ctx, address);
  return true;
}

export function noteNotChecked(ctx: Ctx, address: RuleAddress, reason?: string): void {
  count(ctx.notChecked, reason ? { ...address, reason } : address);
}

export function count(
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
export function addressOf(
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
export function activeAddress(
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
export function typeNode(schemaSet: SchemaNode[]): SchemaNode | undefined {
  return schemaSet.find((o) => o.el.type !== undefined) ?? schemaSet[0];
}

// ─── schema-set model ────────────────────────────────────────────────────────

// At each scope we carry a SchemaSet: one SchemaNode per schema currently active.
// At root: each node wraps a whole FHIRSchema. Below root: each node wraps a
// FHIRSchemaElement (the child def from the parent's `elements`).
export type SchemaNode = {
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

export type Origin = { parent?: SchemaNode; step: SchemaStep };

function sameStep(a: SchemaStep, b: SchemaStep): boolean {
  if (a.step !== b.step) return false;
  const x = a as Record<string, unknown>;
  const y = b as Record<string, unknown>;
  return x.schema === y.schema && x.name === y.name && x.via === y.via && x.path === y.path;
}

// Add `node` to `set` — or, when its definition is already there, add its
// origins to the node that is. The first occurrence keeps its place, so a set
// stays base-first.
export function addNode(set: SchemaNode[], node: SchemaNode): SchemaNode {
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
