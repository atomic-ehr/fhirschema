// A resource as a whole: narrative, contained resources, a resource inside another.

import { pickType } from './element-types.js';
import { FS } from './errors.js';
import { collectSchemaSet, isResourceType } from './profiles.js';
import type { Ctx, Place, SchemaNode } from './state.js';
import { addIssue, resourceState, ruleOff } from './state.js';
import type { IssueSeverity } from './types.js';
import { walkObject } from './walk.js';
import { checkNarrative, narrativeAnchors } from './xhtml.js';

// A resource, from its root: the walk, then what can only be said once all of it is seen.
export async function walkResource(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  data: unknown,
): Promise<void> {
  await walkObject(ctx, schemaSet, data, [], true);
  checkContainedAreReferenced(ctx, data);
  checkIdsAreUnique(ctx);
}

const INTERNAL_REFERENCE_TYPES = new Set(['uri', 'url', 'canonical', 'oid', 'uuid']);

const NARRATIVE_LINK = /\b(?:href|src)\s*=\s*(["'])(#[^"']*)\1/g;

// An internal reference in the value of a primitive: a uri-like value that starts with
// `#`, a link or an image of the narrative that points into the resource.
export function noteInternalReference(ctx: Ctx, type: string, value: unknown): void {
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

export function checkNarrativeText(ctx: Ctx, text: string, path: (string | number)[]): void {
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
export type LinkTargets = { ids: Set<string>; names: Set<string> };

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

// The `id` of an element is unique within its resource, and the resources it contains are
// inside that boundary: a contained resource cannot have the `id` of an element of its
// container or of another contained resource (FHIR, "Internal Id Scope"). A resource
// carried another way — an entry of a Bundle, a parameter — is a boundary of its own, and
// so is checked when it is walked. The `id` of the resource itself is its logical id, not
// the id of an element. What is under a place of `idScopes` has ids of its own
// (DEFAULT_CONFIG: the snapshot of a StructureDefinition repeats those of its differential).
//
// The ids are those the walk noted, by place (`noteElementId`): an object under a property
// no schema names is not walked, so it is not an element here either — also when the same
// JavaScript object is an element somewhere else in the resource.
function checkIdsAreUnique(ctx: Ctx): void {
  // A contained resource is inside the boundary of its container, which is given its ids.
  if (ctx.container) return;
  const scopes = new Map<string, Map<string, (string | number)[]>>();
  for (const { id, path, scope } of ctx.own.ids.values()) {
    const key = scope ? JSON.stringify(scope) : '';
    const seen = scopes.get(key) ?? new Map<string, (string | number)[]>();
    scopes.set(key, seen);
    const before = seen.get(id);
    if (!before) {
      seen.set(id, path);
      continue;
    }
    addIssue(ctx, {
      code: FS.DUPLICATE_ID,
      path,
      rule: { rule: 'unique-id' },
      got: id,
      message: `The id '${id}' is the id of ${before.join('.')} too`,
    });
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
// Is the object a resource in the place of one: the element is of a resource type, and the
// type the object names has a definition?
export async function isResourceInPlace(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  obj: Record<string, unknown>,
): Promise<boolean> {
  if (typeof obj.resourceType !== 'string') return false;
  const type = pickType(schemaSet);
  const owner = schemaSet.find((o) => o.el.type)?.owner;
  if (!type || !(await isResourceType(ctx, type, owner))) return false;
  return (await ctx.resolve(obj.resourceType)) !== undefined;
}

// The place of a resource written at this path of the resource being walked: contained in
// it, with its carrier — or carried by it.
export function placeAt(ctx: Ctx, path: (string | number)[]): Place {
  return path[0] === 'contained'
    ? { container: ctx.resource, carrier: ctx.carrier }
    : { carrier: ctx.resource as object };
}

export async function tryInnerResource(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  obj: Record<string, unknown>,
  path: (string | number)[],
): Promise<boolean> {
  if (!(await isResourceInPlace(ctx, schemaSet, obj))) return false;

  // A contained resource is rooted in its container — the resource it is directly in,
  // also when that one is contained itself (dom-2 forbids that; the Java validator roots
  // it the same way). A resource carried any other way (an entry of a Bundle, a
  // parameter) is its own root.
  const { container, carrier } = placeAt(ctx, path);
  const innerCtx: Ctx = {
    ...ctx,
    issues: [],
    deferred: [],
    own: resourceState(),
    resource: obj,
    rootResource: container ?? obj,
    currentResourceType: obj.resourceType as string,
    container,
    carrier,
    bundles: bundlesAround(ctx),
    slot: { nodes: new Set(schemaSet), resource: ctx.resource, rootResource: ctx.rootResource },
  };
  ctx.refsOf.set(obj, innerCtx.own.refs);
  ctx.bundlesOf.set(obj, innerCtx.bundles);
  const innerOverlays = await collectSchemaSet(innerCtx, [], obj);
  await walkResource(innerCtx, [...schemaSet, ...innerOverlays], obj);
  // The ids of a contained resource — its own, and those of its elements — are ids of its
  // container.
  if (container) {
    if (typeof obj.id === 'string') {
      ctx.own.ids.set(JSON.stringify(path), { id: obj.id, path });
    }
    for (const { id, path: at, scope } of innerCtx.own.ids.values()) {
      const inside = [...path, ...at];
      ctx.own.ids.set(JSON.stringify(inside), {
        id,
        path: inside,
        ...(scope ? { scope: [...path, ...scope] } : {}),
      });
    }
  }
  // Pushed directly, not through addIssue: skip / severity were already
  // applied inside the inner resource.
  for (const i of innerCtx.issues) {
    ctx.issues.push({ ...i, path: [...path, ...i.path] });
  }
  // Every place a check names moves with it: its own, and the concept its coding waits for.
  for (const d of innerCtx.deferred) {
    const moved = { ...d, path: [...path, ...d.path] };
    if (moved.type === 'code' && moved.within) moved.within = [...path, ...moved.within];
    ctx.deferred.push(moved);
  }
  return true;
}

// The Bundles around a resource carried by the one being walked.
export function bundlesAround(ctx: Ctx): object[] {
  const holder = ctx.resource as { resourceType?: unknown } | null;
  return holder !== null && typeof holder === 'object' && holder.resourceType === 'Bundle'
    ? [holder, ...ctx.bundles]
    : ctx.bundles;
}
