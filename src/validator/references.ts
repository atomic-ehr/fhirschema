// A Reference and a canonical: the type and the profiles of what they point at.

import { isAbsoluteUri } from '../converter/core-url.js';
import type { FHIRSchema } from '../converter/types.js';
import { levelFor } from './config.js';
import type { DeferredReference } from './deferred.js';
import { findChildSchemas, resolveElementReferences } from './element-types.js';
import { FS } from './errors.js';
import { TYPE_AND_ID } from './primitives.js';
import { basesOfSchema } from './profiles.js';
import { isResourceInPlace } from './resource.js';
import { defer } from './run.js';
import { conformsTo } from './slicing.js';
import type { Ctx, Place, SchemaNode } from './state.js';
import { addIssue, addressOf, ruleOff } from './state.js';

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
export async function checkReferenceTarget(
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
  const target = await targetAtHand(ctx, ref);
  const targetType = target ? (target.resource.resourceType as string) : parseReferenceType(ref);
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
  // asked for a fragment or a URN, nor for a resource carried beside this one or an entry
  // of the same Bundle — that one is here.
  if (ref.startsWith('#') || ref.startsWith('urn:') || (await carriedHere(ctx, ref))) return;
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
export type BundleEntry = {
  index: number;
  resource: Record<string, unknown> | null;
  versionId?: string;
};

export type BundleIndex = {
  byFullUrl: Map<string, BundleEntry[]>;
  byTypeAndId: Map<string, BundleEntry[]>;
  fullUrlOf: WeakMap<object, string>;
};

export function indexOfBundle(ctx: Ctx, bundle: unknown): BundleIndex {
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
export function resolveInBundle(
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

// The resources a resource carries without containing them — the parameters of a
// `Parameters` — by `Type/id`; `null` where several of them have that type and id. Found as
// the walk finds them: under the elements the carrier's definition names, where the element
// is of a resource type. A resource under a property no definition names is not carried, and
// neither is what `contained` holds; what a carried resource carries is its own. Only
// elements written in place are followed (a backbone element, and one that refers to it) —
// no data type carries a resource.
function carriedBy(
  ctx: Ctx,
  carrier: object,
): Promise<Map<string, Record<string, unknown> | null>> {
  let known = ctx.carriedIndexes.get(carrier);
  if (!known) {
    known = indexOfCarried(ctx, carrier as Record<string, unknown>);
    ctx.carriedIndexes.set(carrier, known);
  }
  return known;
}

async function indexOfCarried(
  ctx: Ctx,
  carrier: Record<string, unknown>,
): Promise<Map<string, Record<string, unknown> | null>> {
  const index = new Map<string, Record<string, unknown> | null>();
  const inside = async (
    object: Record<string, unknown>,
    nodes: SchemaNode[],
    contained: boolean,
  ): Promise<void> => {
    for (const [name, value] of Object.entries(object)) {
      if (value === null || typeof value !== 'object' || (!contained && name === 'contained')) {
        continue;
      }
      // No definition names the property: nothing below it is an element, so nothing is found.
      const children = await resolveElementReferences(
        ctx,
        await findChildSchemas(ctx, nodes, name),
      );
      // A list where one value is declared, or one value where a list is: the walk reports
      // the shape (fs203) and does not go in — nor is anything found there.
      if (Array.isArray(value) !== children.some((o) => o.el.array === true)) continue;
      for (const item of Array.isArray(value) ? value : [value]) {
        if (item === null || typeof item !== 'object' || Array.isArray(item)) continue;
        const element = item as Record<string, unknown>;
        if (!(await isResourceInPlace(ctx, children, element))) {
          await inside(element, children, true);
        } else if (typeof element.id === 'string') {
          const key = `${element.resourceType}/${element.id}`;
          const other = index.get(key);
          index.set(key, other === undefined || other === element ? element : null);
        }
      }
    }
  };
  await inside(carrier, ctx.nodesOf.get(carrier) ?? [], false);
  return index;
}

// The resource carried beside the one the reference is written in, when the reference is
// its `Type/id` as written (FHIR, Parameters: "references … may be resolved between
// parameters"; the Java validator looks there first too). `null`: several are; `undefined`:
// none is, or the carrier is a Bundle — that one finds its entries by `fullUrl` (above).
async function carriedBeside(
  ctx: Ctx,
  ref: string,
): Promise<Record<string, unknown> | null | undefined> {
  const carrier = carrierByTypeAndId(ctx);
  return carrier ? (await carriedBy(ctx, carrier)).get(ref) : undefined;
}

// The carrier of the resource being walked, when what it carries is found by type and id:
// any but a Bundle.
function carrierByTypeAndId(ctx: Ctx): object | undefined {
  const carrier = ctx.carrier;
  return carrier && !ctx.bundles.includes(carrier) ? carrier : undefined;
}

// Is the reference to a resource that is part of what is being validated — carried beside
// the one it is written in, or by the Bundle being validated?
async function carriedHere(ctx: Ctx, ref: string): Promise<boolean> {
  return (await carriedBeside(ctx, ref)) !== undefined || bundleEntry(ctx, ref) !== undefined;
}

// A resource at hand, with the place it was found in.
export type Target = Place & { resource: Record<string, unknown> };

// The referenced resource, when it is part of what is being validated: a contained
// resource (`#id`), a resource carried beside this one, or an entry of the root Bundle —
// and its place: a contained one is in its container and has that one's carrier, one
// carried beside has the same carrier, an entry of the Bundle has none of the two.
export async function targetAtHand(ctx: Ctx, ref: string): Promise<Target | undefined> {
  if (!ref.startsWith('#')) {
    const beside = await carriedBeside(ctx, ref);
    if (beside) return { resource: beside, carrier: ctx.carrier };
    const entry = bundleEntry(ctx, ref);
    return entry ? { resource: entry } : undefined;
  }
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
      return {
        resource: contained as Record<string, unknown>,
        container: holder,
        carrier: ctx.carrier,
      };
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
  const resource = await ctx.resolve(resourceType, target);
  if (!resource) return undefined;
  const { chain, end } = await basesOfSchema(ctx, resource);
  if (chain.some((s) => s.type === type)) return true;
  return end === 'root' ? false : undefined;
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
  target: Target,
  through: ThroughProfiles,
  ref: string,
  path: (string | number)[],
): Promise<void> {
  for (const profile of through.profiles) {
    if (await conformsTo(ctx, target.resource, target, profile)) return;
  }
  // It may conform to the one whose schema is not found.
  if (through.unresolved.length > 0) {
    reportTargetsNotResolved(
      ctx,
      o,
      through.unresolved,
      target.resource.resourceType as string,
      path,
    );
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
