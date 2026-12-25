import { basesOfSync, MAX_BASES } from './bases.js';
import { versionOfDefinition } from './core-url.js';
import { extensionSlicesAsSlicing } from './extension-slices.js';
import { buildSliceMatch, isEmptyMatch } from './slice-match.js';
import type { FHIRSchema, FHIRSchemaElement, FHIRSchemaElementReference } from './types.js';

export interface FHIRSchemaMergeOptions {
  // `required` / `excluded` are unioned: a requirement or prohibition of the base holds
  // for everything derived from it (DESIGN §5.4), so a layer that does not restate it
  // must not drop it. Pass `false` to let the overlay's arrays replace the base's.
  unionArrays?: boolean;
  // Snapshot mode. A slice the overlay introduces gets the full content of the sliced
  // element as it is in `base` — i.e. before this layer — under its own schema, and a
  // slice both layers declare has its schema merged. This is how a FHIR snapshot builds
  // slice rows (measured on shipped snapshots: a new slice inherits from the base
  // profile's element, not from constraints the same profile puts on that element).
  // Off by default: a slice schema then holds only what the slice itself constrains.
  materializeSlices?: boolean;
}

const EXTENSION_SLOTS = new Set(['extension', 'modifierExtension']);

type FHIRSchemaNode = Pick<FHIRSchemaElement, 'elements' | 'slicing' | 'required' | 'excluded'> &
  Partial<Pick<FHIRSchema, 'name' | 'base' | 'url'>>;
// Nodes by name: the `elements` of a node, the `slices` of an `extension` element.
type Nodes = Record<string, FHIRSchemaNode | undefined> | undefined;

// Slices are merged by name. A slice the derived layer re-declares under an inherited
// name constrains that inherited slice (FHIR: same sliceName, with or without
// `sliceIsConstraining`), so the entry is merged field by field. `match` is computed by
// translate() from the layer's own rows and is `{}` when the layer does not restate the
// discriminator values: an empty match never replaces an inherited one.
function mergeSlices(
  base: Record<string, unknown> | undefined,
  overlay: Record<string, unknown> | undefined,
  options: FHIRSchemaMergeOptions,
  slicedElement?: FHIRSchemaNode,
  // The discriminator in effect for these slices, when a match can be computed from it.
  discriminator?: Array<{ type?: string; path: string }>,
  // The slices of an extension slot: a slice restated by a layer keeps what the base says
  // of it (its url, its profile) — the schemas of the two merge.
  mergeSchemas?: boolean,
): Record<string, unknown> | undefined {
  const names = [...new Set([...Object.keys(base ?? {}), ...Object.keys(overlay ?? {})])];
  if (names.length === 0) return undefined;
  const out: Record<string, unknown> = {};
  for (const name of names) {
    const a = base?.[name] as (FHIRSchemaNode & { match?: unknown }) | undefined;
    const b = overlay?.[name] as (FHIRSchemaNode & { match?: unknown }) | undefined;
    const merged = mergeNode(a, b, options, true) as
      | (FHIRSchemaNode & { match?: unknown; schema?: FHIRSchemaNode })
      | undefined;
    if (merged && b && slicedElement) {
      // New slice: start from the sliced element (array-ness, cardinality and the
      // slicing block describe the array, not one slice). Known slice: merge schemas.
      const own = (b as { schema?: FHIRSchemaNode }).schema ?? {};
      const inherited = a
        ? ((a as { schema?: FHIRSchemaNode }).schema ?? {})
        : inheritableFromSlicedElement(slicedElement);
      merged.schema = mergeNode(inherited, own, options, true);
    }
    if (merged && a && b && mergeSchemas && !slicedElement) {
      const inherited = (a as { schema?: FHIRSchemaNode }).schema;
      const own = (b as { schema?: FHIRSchemaNode }).schema;
      if (inherited && own) {
        const schema = mergeNode(inherited, own, options, true) as Record<string, unknown>;
        // Narrowed to one: not an array any more.
        if (schema.max === 1 || (b as { max?: unknown }).max === 1) delete schema.array;
        merged.schema = schema as FHIRSchemaNode;
      }
    }
    if (merged && a && b && isEmptyMatch(b.match) && !isEmptyMatch(a.match)) {
      merged.match = a.match;
    }
    // A slice added to an element a base layer slices: translate() could not compute its
    // match, the discriminator being in another definition. Here both are known.
    if (merged && discriminator && isEmptyMatch(merged.match)) {
      const match = buildSliceMatch(
        discriminator,
        (merged.schema ?? {}) as Record<string, unknown>,
      );
      if (!isEmptyMatch(match)) {
        out[name] = { ...merged, match };
        continue;
      }
    }
    out[name] = merged;
  }
  return out;
}

// What a new slice takes from the sliced element. Array-ness, cardinality and the
// slicing block describe the array, not one slice. `elementReference` is not taken
// either: in the shipped snapshots no slice row of a contentReference element carries
// the reference (10 of 10 such rows in the measured packages).
function inheritableFromSlicedElement(element: FHIRSchemaNode): FHIRSchemaNode {
  const {
    slicing: _slicing,
    array: _array,
    min: _min,
    max: _max,
    index: _index,
    elementReference: _elementReference,
    ...rest
  } = element as FHIRSchemaNode & Record<string, unknown>;
  return rest as FHIRSchemaNode;
}

type Binding = NonNullable<FHIRSchemaElement['binding']>;
type AdditionalBinding = NonNullable<Binding['additional']>[number];

// Additional bindings are inherited: a derived layer cannot withdraw one. It can
// - override one, by stating an entry with the same `key` (R6 `binding.additional.key`:
//   "allows additional bindings to be matched across profiles");
// - restate one that has no key — same purpose and value set — which replaces it, so
//   that the entry is not listed twice;
// - add one: every other entry is appended, and all of them apply.
function mergeAdditionalBindings(
  base: AdditionalBinding[] | undefined,
  overlay: AdditionalBinding[] | undefined,
): AdditionalBinding[] | undefined {
  if (!base || base.length === 0) return overlay;
  if (!overlay || overlay.length === 0) return base;
  const out = [...base];
  for (const entry of overlay) {
    const at = out.findIndex((inherited) =>
      entry.key !== undefined
        ? inherited.key === entry.key
        : inherited.key === undefined &&
          inherited.purpose === entry.purpose &&
          inherited.valueSet === entry.valueSet,
    );
    if (at >= 0) out[at] = entry;
    else out.push(entry);
  }
  return out;
}

// Overlay-merge two FHIRSchema nodes: a `base` and an `overlay` that constrains it.
// This is the "smart merge" at the heart of snapshot generation — folding a
// base→leaf profile chain into one effective schema. Overlay scalar fields win;
// `elements` and `slicing.slices` merge recursively, `constraint` merges by key.
const mergeNode = (
  baseNode: FHIRSchemaNode | undefined,
  overlayNode: FHIRSchemaNode | undefined,
  options: FHIRSchemaMergeOptions,
  nested: boolean,
  name?: string,
): FHIRSchemaNode | undefined => {
  if (baseNode === undefined) return overlayNode;
  if (overlayNode === undefined) return baseNode;
  let base = baseNode;
  let overlay = overlayNode;

  // One side of an extension slot in the form of its own (`slices`), the other in ordinary
  // slicing (ordered, or sliced on more than `url`): both become slicing, so that nothing
  // the ordinary side states (ordered, rules, the profile of a slice) is lost.
  if (name && EXTENSION_SLOTS.has(name)) {
    const hasSlices = (n: FHIRSchemaNode) => (n as { slices?: unknown }).slices !== undefined;
    if (base.slicing && hasSlices(overlay)) {
      overlay = extensionSlicesAsSlicing(overlay as FHIRSchemaElement) as FHIRSchemaNode;
    } else if (overlay.slicing && hasSlices(base)) {
      base = extensionSlicesAsSlicing(base as FHIRSchemaElement) as FHIRSchemaNode;
    }
  }

  const deepMerge = (obj1: Nodes, obj2: Nodes) => {
    const keys = [...new Set(Object.keys(obj1 || {}).concat(Object.keys(obj2 || {})))];

    return keys.length === 0
      ? undefined
      : keys.reduce(
          (acc, k) => ({
            ...acc,
            [k]: mergeNode(obj1?.[k], obj2?.[k], options, true, k),
          }),
          {},
        );
  };

  const elements = deepMerge(base.elements, overlay.elements);
  // `extension` / `modifierExtension` slices (DESIGN.md §3.8) merge by the slice name, like
  // `elements`: a profile that restates a slice by name gets its url from the base.
  const extensionSlices = deepMerge(
    (base as { slices?: Nodes }).slices,
    (overlay as { slices?: Nodes }).slices,
  ) as Record<string, Record<string, unknown>> | undefined;
  // A layer that narrows a slice to one (`max: 1`) takes away `array` of the base.
  for (const entry of Object.values(extensionSlices ?? {})) {
    if (entry && typeof entry === 'object' && entry.max === 1) delete entry.array;
  }
  // `rules` can only close: closed wins over openAtEnd, openAtEnd over open.
  const RULES_ORDER = ['open', 'openAtEnd', 'closed'];
  const baseRules = (base as { rules?: string }).rules;
  const overlayRules = (overlay as { rules?: string }).rules;
  const rules =
    baseRules && overlayRules
      ? RULES_ORDER.indexOf(overlayRules) >= RULES_ORDER.indexOf(baseRules)
        ? overlayRules
        : baseRules
      : undefined;
  const slices = mergeSlices(
    base.slicing?.slices,
    overlay.slicing?.slices,
    options,
    // An extension slot's slices are independent extensions: they inherit nothing.
    options.materializeSlices && !(name && EXTENSION_SLOTS.has(name)) ? base : undefined,
    // … and are recognised by their url, not by a computed match.
    name && EXTENSION_SLOTS.has(name)
      ? undefined
      : (overlay.slicing?.discriminator ?? base.slicing?.discriminator),
    Boolean(name && EXTENSION_SLOTS.has(name)),
  );

  // Constraints are keyed invariants: a derived layer adds or overrides single keys, it
  // does not withdraw the ones it inherits (Consent keeps DomainResource's dom-2 … dom-6).
  const baseConstraint = (base as { constraint?: Record<string, unknown> }).constraint;
  const overlayConstraint = (overlay as { constraint?: Record<string, unknown> }).constraint;
  const constraint =
    baseConstraint && overlayConstraint ? { ...baseConstraint, ...overlayConstraint } : undefined;

  // The header is the overlay's own. So is the description of a new type: a
  // specialization does not take `short` / `definition` / `comment` of the type it is
  // derived from (`code` has no comment in its published snapshot, `string` has one). A
  // profile describes the same type and inherits them.
  const cleanFields = ({ url, name, base, ...rest }: FHIRSchemaNode) => {
    if ((overlay as { derivation?: string }).derivation !== 'specialization') return rest;
    const {
      short: _short,
      definition: _definition,
      comment: _comment,
      ...structure
    } = rest as FHIRSchemaNode & { short?: string; definition?: string; comment?: string };
    return structure;
  };
  const result = Object.assign(
    // Only the schema header is the overlay's own. Below the root, `url` is the
    // extension url of an element / an `extension` slice and is inherited like any field.
    nested ? { ...base } : cleanFields(base),
    overlay,
    elements && { elements: elements },
    extensionSlices && { slices: extensionSlices },
    rules && { rules },
    constraint && { constraint: constraint },
    // A re-declared slicing block restates only what changes (often just new slices):
    // the inherited discriminator / rules / ordered stay unless the overlay sets them.
    overlay.slicing && {
      slicing: {
        ...base.slicing,
        ...overlay.slicing,
        // As for `rules` above: a layer may close the slicing, never open it.
        ...(base.slicing?.rules &&
          overlay.slicing.rules && {
            rules:
              RULES_ORDER.indexOf(overlay.slicing.rules) >= RULES_ORDER.indexOf(base.slicing.rules)
                ? overlay.slicing.rules
                : base.slicing.rules,
          }),
        slices: slices,
      },
    },
  );

  // The preserveSource `fhir` sidecar is documentation: shallow-merge it key-wise so a
  // base's inherited docs (definition/comment/…) survive when the overlay restates only
  // some of them, instead of the overlay's sidecar replacing the base's wholesale.
  const baseFhir = (base as { fhir?: Record<string, unknown> }).fhir;
  const overlayFhir = (overlay as { fhir?: Record<string, unknown> }).fhir;
  if (baseFhir || overlayFhir) {
    (result as Record<string, unknown>).fhir = { ...baseFhir, ...overlayFhir };
  }

  // A binding the overlay states replaces the inherited one, except for two things:
  // - a binding that restates only the strength keeps the value set it inherits;
  // - the additional bindings of the base continue to apply (mergeAdditionalBindings).
  // The name, the description and `isCommonBinding` are not inherited (as in published
  // snapshots).
  const baseBinding = (base as { binding?: Binding }).binding;
  const overlayBinding = (overlay as { binding?: Binding }).binding;
  if (overlayBinding && baseBinding) {
    const binding: Binding = { ...overlayBinding };
    if (!overlayBinding.valueSet && baseBinding.valueSet) binding.valueSet = baseBinding.valueSet;
    const additional = mergeAdditionalBindings(baseBinding.additional, overlayBinding.additional);
    if (additional) binding.additional = additional;
    (result as Record<string, unknown>).binding = binding;
  }

  // `elementReference` is written in parts by different layers: the type gives what the
  // element is made like (`schema`, `path`), a profile adds what it is held to (`profile`).
  // They are put together key by key; a layer that states `schema` / `path` replaces both.
  const baseRef = (base as { elementReference?: FHIRSchemaElementReference }).elementReference;
  const overlayRef = (overlay as { elementReference?: FHIRSchemaElementReference })
    .elementReference;
  if (baseRef && overlayRef) {
    const made =
      overlayRef.schema !== undefined || overlayRef.path !== undefined ? overlayRef : baseRef;
    const reference: FHIRSchemaElementReference = {};
    if (made.schema !== undefined) reference.schema = made.schema;
    if (made.path !== undefined) reference.path = made.path;
    const profile = overlayRef.profile ?? baseRef.profile;
    if (profile) reference.profile = profile;
    (result as Record<string, unknown>).elementReference = reference;
  }

  // The profiles belong to the type. A layer that restates the type states them too:
  // restating it without profiles drops the inherited ones (us-core-medicationdispense
  // re-types `quantity` as a plain Quantity, and its shipped snapshot has no
  // SimpleQuantity). A layer that does not restate the type inherits both.
  const overlayType = overlay as { type?: unknown; profiles?: unknown };
  if (overlayType.type !== undefined && overlayType.profiles === undefined) {
    delete (result as Record<string, unknown>).profiles;
  }

  if (options.unionArrays !== false) {
    const unionArr = (a?: string[], b?: string[]): string[] | undefined =>
      a || b ? [...new Set([...(a || []), ...(b || [])])] : undefined;
    const required = unionArr(base.required, overlay.required);
    const excluded = unionArr(base.excluded, overlay.excluded);
    if (required) result.required = required;
    if (excluded) result.excluded = excluded;
  }

  return result;
};

// Merge two schemas (or two schema nodes): `overlay` constrains `base`. The result has
// the overlay's header (`url`, `name`, `base` of the base schema are not carried over).
export const mergeFHIRSchema = (
  base?: FHIRSchemaNode,
  overlay?: FHIRSchemaNode,
  options: FHIRSchemaMergeOptions = {},
): FHIRSchemaNode | undefined => mergeNode(base, overlay, options, false);

// Fold a base→leaf list of schemas into one. The header (url, name, base, derivation, …)
// is the leaf's.
export function mergeFHIRSchemaChain(
  baseToLeaf: FHIRSchema[],
  options: FHIRSchemaMergeOptions = {},
): FHIRSchema {
  if (baseToLeaf.length === 0) {
    throw new Error('Cannot merge empty schema chain');
  }
  return baseToLeaf.reduce((acc, schema) => mergeFHIRSchema(acc, schema, options) as FHIRSchema);
}

export interface SnapshotSchemaContext {
  // Same shape as the validator's `ctx.resolve`: canonical url -> schema. `from` is the
  // schema whose `base` is being resolved (`createRegistry` picks the version by it).
  resolve: (ref: string, from?: FHIRSchema) => FHIRSchema | undefined;
  maxDepth?: number;
}

// `base` may pin a version (`url|version`). The resolver is asked for it as written, then
// for the url (a resolver of the converter may be keyed by the url alone); whatever it
// answers is checked: a schema of another version, or of none, is never used in its place.
function resolvePinned(
  context: SnapshotSchemaContext,
  ref: string,
  from: FHIRSchema,
): FHIRSchema | undefined {
  const bar = ref.indexOf('|');
  const url = bar < 0 ? ref : ref.slice(0, bar);
  const version = bar < 0 ? '' : ref.slice(bar + 1);
  const found =
    context.resolve(ref, from) ?? (url === ref ? undefined : context.resolve(url, from));
  if (found && version && versionOfDefinition(found) !== version) {
    const has = versionOfDefinition(found);
    throw new Error(
      `Unable to resolve base: ${ref} (the resolver has ${has === undefined ? 'a schema that states no version' : `version ${has}`})`,
    );
  }
  return found;
}

// The `base` chain of a schema, root first, the schema itself last.
export function resolveFHIRSchemaChain(
  schema: FHIRSchema,
  context: SnapshotSchemaContext,
): FHIRSchema[] {
  const maxDepth = context.maxDepth ?? MAX_BASES;
  const { chain, end, missing, again } = basesOfSync(schema, {
    baseOf: (s) => s.base,
    resolve: (base, from) => resolvePinned(context, base, from),
    limit: maxDepth,
    // A resolver of the converter may answer with a new object every time: by the url.
    key: (s) => s.url,
  });
  if (end === 'missing') throw new Error(`Unable to resolve base: ${missing}`);
  if (end === 'loop') throw new Error(`Circular base chain detected at ${again?.url}`);
  if (end === 'long') {
    throw new Error(`Base chain depth exceeded maxDepth=${maxDepth} while resolving ${schema.url}`);
  }
  return chain.reverse();
}

// The "snapshot schema": a schema merged with everything it inherits through `base`.
// Pure merge — no expansion of datatypes: `type` stays a reference, exactly as in any
// FHIRSchema. `schema` and the resolved schemas are not modified.
export function snapshotSchema(schema: FHIRSchema, context: SnapshotSchemaContext): FHIRSchema {
  return mergeFHIRSchemaChain(resolveFHIRSchemaChain(schema, context));
}
