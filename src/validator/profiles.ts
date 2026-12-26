// Which schemas a resource is validated against: canonicals, versions, declared profiles.

import type { Bases } from '../converter/bases.js';
import { basesOf } from '../converter/bases.js';
import { coreUrl, isTypeName, versionOfDefinition } from '../converter/core-url.js';
import type { FHIRSchema, FHIRSchemaElement } from '../converter/types.js';
import type { RuleAddress } from './config.js';
import { FS } from './errors.js';
import type { SchemaRootVia, SchemaStep } from './schema-path.js';
import type { SchemaLookup } from './source.js';
import type { Ctx, Origin, SchemaNode } from './state.js';
import { addIssue, addNode, noteNotChecked } from './state.js';

// Whether `type` is the type of a resource: its definition says so (`kind`).
export async function isResourceType(ctx: Ctx, type: string, from?: FHIRSchema): Promise<boolean> {
  return (await ctx.resolve(type, from))?.kind === 'resource';
}

// A schema and the schemas it is based on, the nearest first, and how the walk ended
// (src/converter/bases.ts). A base is asked from the schema that names it.
export const basesOfSchema = (ctx: Ctx, schema: FHIRSchema): Promise<Bases<FHIRSchema>> =>
  basesOf(schema, { baseOf: (s) => s.base, resolve: (base, from) => ctx.resolve(base, from) });

// ─── canonical references ─────────────────────────────────────────────────────

// A canonical may pin a version: `url|version`. An empty version pins nothing.
export function splitCanonical(ref: string): { url: string; version?: string } {
  const bar = ref.indexOf('|');
  if (bar < 0) return { url: ref };
  const version = ref.slice(bar + 1);
  return version ? { url: ref.slice(0, bar), version } : { url: ref.slice(0, bar) };
}

// The reference with the version the manifest (`settings.versions`) gives it. A reference
// that states a version keeps it. A type name (`Quantity`) is the name of
// `http://hl7.org/fhir/StructureDefinition/Quantity` and is pinned through that url.
export function pinned(pins: Map<string, string>, ref: string): string {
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
export function versionAware(resolve: SchemaLookup, pins: Map<string, string>): SchemaLookup {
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
export async function notFound(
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
export async function collectSchemaSet(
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
export async function addSchemas(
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
export async function collectChain(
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
