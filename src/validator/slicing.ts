// Slicing: the slices of an element across the profiles, and which slice an item is.

import { buildSliceMatch, isEmptyMatch } from '../converter/slice-match.js';
import type { FHIRSchema, FHIRSchemaElement, FHIRSchemaElementRef } from '../converter/types.js';
import { withSliceSchema } from './arrays.js';
import { bindingOf } from './bindings.js';
import { nodesOfProfileElement, placeOf } from './element-types.js';
import { FS } from './errors.js';
import { addSchemas, basesOfSchema, splitCanonical } from './profiles.js';
import { carriedTogether, targetAtHand } from './references.js';
import { bundlesAround, walkResource } from './resource.js';
import type { Ctx, SchemaNode } from './state.js';
import { addIssue, addressOf, noteNotChecked, resourceState } from './state.js';
import { trialState } from './type-profiles.js';
import { deepEqual, matchPattern } from './values.js';

// ─── parts a profile leaves to its base ──────────────────────────────────

// A profile states only what it changes: the strength of a binding without the value
// set, a slice without the discriminator of the element it slices. The translator keeps
// the piece as stated (it sees one definition); the missing part is taken here, from the
// nearest ancestor of `o`'s schema along `base` that states it at the same place.
// Every ancestor is a node of the set already: it is found there by its url.
export async function inheritedPart<T>(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  o: SchemaNode,
  part: (node: SchemaNode) => T | undefined,
): Promise<T | undefined> {
  if (!o.owner) return undefined;
  // The schema of `o` is the first of the chain: what it states is `o`, not an ancestor.
  for (const schema of (await basesOfSchema(ctx, o.owner)).chain.slice(1)) {
    for (const node of schemaSet) {
      if (node.declared !== schema.url || node.at !== o.at) continue;
      const value = part(node);
      if (value !== undefined) return value;
    }
  }
  return undefined;
}

// ─── slicing ─────────────────────────────────────────────────────────────

// Local copy of the slicing block shape from src/types.ts. We avoid importing
// the broader type to keep this file self-contained against schema-shape drift.
export type SliceDef = {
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

export type Slicing = {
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
export async function mergeSlicing(
  ctx: Ctx,
  schemaSet: SchemaNode[],
): Promise<Slicing | undefined> {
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
// neither derives from the other unless its `base` says so. A base that is not found ends the
// bases here, as it does for the walk, which has reported it (fs701).
async function derivesFrom(ctx: Ctx, o: SchemaNode, other: SchemaNode): Promise<boolean> {
  if (other.owner === undefined || o.owner === undefined) return false;
  return (await basesOfSchema(ctx, o.owner)).chain.includes(other.owner);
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

export function withSliceSchemas(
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
async function referencedAtHand(
  ctx: Ctx,
  value: unknown,
): Promise<Record<string, unknown> | null | undefined> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const ref = (value as { reference?: unknown }).reference;
  if (typeof ref !== 'string' || ref === '') return null;
  const target = await targetAtHand(ctx, ref);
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
      const target = await referencedAtHand(ctx, value);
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
export async function conformsTo(
  ctx: Ctx,
  resource: Record<string, unknown>,
  profile: FHIRSchema,
): Promise<boolean> {
  if (profile.type !== resource.resourceType) return false;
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
  // A resource contained here or carried beside this one has this one's carrier; one
  // found any other way (an entry of the Bundle) is not among what that carrier carries.
  const carrier = container || (await carriedTogether(ctx, resource)) ? ctx.carrier : undefined;
  let profiles = ctx.conformance.get(resource);
  if (!profiles) {
    profiles = new Map();
    ctx.conformance.set(resource, profiles);
  }
  // By the profile itself, not by its url: two versions of one url are two profiles, and
  // the verdict of one is not the verdict of the other.
  let asked = profiles.get(profile);
  if (!asked) {
    asked = new Map();
    profiles.set(profile, asked);
  }
  const known = asked.get(carrier);
  // Being answered further up: two resources that require each other's profile.
  if (known !== undefined) return known === 'asking' ? true : known;
  asked.set(carrier, 'asking');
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
    own: resourceState(),
    ...trialState(ctx),
    resource,
    rootResource: container ?? resource,
    container,
    carrier,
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
  asked.set(carrier, conforms);
  return conforms;
}

/**
 * Return slice names whose `match` pattern is satisfied by the item.
 * The `@default` slice is excluded — it's a fallback, not a match-by-pattern.
 */
export async function classifyItem(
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
export function isRecognisable(def: SliceDef, name: string, ofExtensions: boolean): boolean {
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
export function reportSliceWithoutUrl(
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
