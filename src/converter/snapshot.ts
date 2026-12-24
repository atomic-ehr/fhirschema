import { translate } from './index.js';
import { mergeFHIRSchema, mergeFHIRSchemaChain } from './merge.js';
import { toStructureDefinition } from './to-structure-definition.js';
import type {
  FHIRSchema,
  FHIRSchemaElement,
  StructureDefinition,
  StructureDefinitionElement,
} from './types.js';
import { coreUrl, versionOfDefinition } from './core-url.js';

type MaybePromise<T> = T | Promise<T>;

export interface ResolveInput {
  canonical: string;
  version?: string;
  resourceType?: string;
  /**
   * The definition the reference is written in: the one whose `baseDefinition` this is,
   * or — for the type of an element — the definition the snapshot is generated for. A
   * resolver that holds several versions picks by its package (docs/canonical-versions.md).
   */
  from?: StructureDefinition;
}

export interface ResolverObject {
  resolve: (
    canonical: string,
    options?: {
      version?: string;
      resourceType?: string;
      from?: StructureDefinition;
    },
  ) => MaybePromise<unknown>;
}

export type StructureDefinitionResolver =
  | ((input: ResolveInput) => MaybePromise<StructureDefinition | undefined>)
  | ((canonical: string) => MaybePromise<StructureDefinition | undefined>)
  | ResolverObject
  | Record<string, StructureDefinition>;

export interface SnapshotGenerationOptions {
  resolver: StructureDefinitionResolver;
  maxDepth?: number;
  // Opt-in field-faithful snapshot: carry inherited documentation/metadata through the
  // chain (via the `fhir` sidecar) and synthesize the structural snapshot fields
  // (id, base, isModifier:false). Off by default — the default snapshot stays lean.
  mode?: 'minimal' | 'all';
}

const SD_IMPLEMENTS_URL = 'http://hl7.org/fhir/StructureDefinition/structuredefinition-implements';
const SD_INTERFACE_URL = 'http://hl7.org/fhir/StructureDefinition/structuredefinition-interface';

const TYPE_TO_SUFFIX: Record<string, string> = {
  base64Binary: 'Base64Binary',
  boolean: 'Boolean',
  canonical: 'Canonical',
  code: 'Code',
  date: 'Date',
  dateTime: 'DateTime',
  decimal: 'Decimal',
  id: 'Id',
  instant: 'Instant',
  integer: 'Integer',
  integer64: 'Integer64',
  markdown: 'Markdown',
  oid: 'Oid',
  positiveInt: 'PositiveInt',
  string: 'String',
  time: 'Time',
  unsignedInt: 'UnsignedInt',
  uri: 'Uri',
  url: 'Url',
  uuid: 'Uuid',
};

function splitCanonicalVersion(value: string): { canonical: string; version?: string } {
  const [canonical, version] = value.split('|');
  return { canonical, ...(version ? { version } : {}) };
}

function isStructureDefinition(resource: unknown): resource is StructureDefinition {
  if (!resource || typeof resource !== 'object') {
    return false;
  }

  const candidate = resource as Record<string, unknown>;
  return (
    candidate.resourceType === 'StructureDefinition' &&
    typeof candidate.url === 'string' &&
    typeof candidate.type === 'string'
  );
}

async function lookupByCanonical(
  resolver: StructureDefinitionResolver,
  canonicalWithVersion: string,
  from?: StructureDefinition,
): Promise<StructureDefinition | undefined> {
  const { canonical, version } = splitCanonicalVersion(canonicalWithVersion);

  if (typeof resolver === 'function') {
    // Polymorphic function form: either resolve(input) or resolve(canonical)
    const asInput = (await (resolver as (input: ResolveInput) => MaybePromise<unknown>)({
      canonical,
      version,
      resourceType: 'StructureDefinition',
      from,
    })) as unknown;

    if (isStructureDefinition(asInput) || asInput === undefined) {
      return asInput;
    }

    const asCanonical = (await (resolver as (value: string) => MaybePromise<unknown>)(
      canonicalWithVersion,
    )) as unknown;
    return isStructureDefinition(asCanonical) ? asCanonical : undefined;
  }

  if ('resolve' in resolver && typeof resolver.resolve === 'function') {
    const resolved = await resolver.resolve(canonical, {
      version,
      resourceType: 'StructureDefinition',
      from,
    });
    return isStructureDefinition(resolved) ? resolved : undefined;
  }

  // Map fallback supports exact key and canonical-only key.
  const mapResolver = resolver as Record<string, StructureDefinition>;
  const direct = mapResolver[canonicalWithVersion] || mapResolver[canonical];
  return direct;
}

// A canonical may pin a version (`url|version`). Whatever form the resolver has, a
// definition of another version, or of none, is never used in its place.
async function resolveByCanonical(
  resolver: StructureDefinitionResolver,
  canonicalWithVersion: string,
  from?: StructureDefinition,
): Promise<StructureDefinition | undefined> {
  const found = await lookupByCanonical(resolver, canonicalWithVersion, from);
  const { version } = splitCanonicalVersion(canonicalWithVersion);
  if (found && version && versionOfDefinition(found) !== version) {
    const has = versionOfDefinition(found);
    throw new Error(
      `Unable to resolve ${canonicalWithVersion}: the resolver has ${has === undefined ? 'a definition that states no version' : `version ${has}`}`,
    );
  }
  return found;
}

function ensureDifferential(sd: StructureDefinition): StructureDefinition {
  if (sd.differential?.element && sd.differential.element.length > 0) {
    return sd;
  }
  // A definition that constrains nothing still has a snapshot: that of its base. Without
  // a base there is nothing to derive from (R4 ships four logical models as a snapshot
  // only).
  if (sd.baseDefinition) {
    return { ...sd, differential: { element: [] } };
  }

  throw new Error(`StructureDefinition ${sd.url || sd.name} has no differential.element`);
}

// `structuredefinition-implements` is followed only from an SD that is itself an
// interface (MetadataResource implements CanonicalResource: its snapshot lists the
// CanonicalResource elements). A concrete resource that implements an interface declares
// the elements it has in its own differential; merging the interface in would add the
// ones it deliberately leaves out (R5: 54 such rows, e.g. `topic` on 10 resources).
function getImplementedCanonicals(sd: StructureDefinition): string[] {
  const isInterface = (sd.extension || []).some(
    (ext) => ext.url === SD_INTERFACE_URL && ext.valueBoolean === true,
  );
  if (!isInterface) return [];
  const canonicalValues = (sd.extension || [])
    .filter((ext) => ext.url === SD_IMPLEMENTS_URL)
    .map((ext) => ext.valueCanonical || ext.valueUri)
    .filter((value): value is string => typeof value === 'string' && value.length > 0);

  return [...new Set(canonicalValues)];
}

function structureDefinitionKey(sd: StructureDefinition): string {
  return `${sd.url}|${sd.version || ''}`;
}

async function buildBaseDefinitionChain(
  leaf: StructureDefinition,
  resolver: StructureDefinitionResolver,
  maxDepth: number,
): Promise<StructureDefinition[]> {
  const chain: StructureDefinition[] = [];
  const visited = new Set<string>();

  let current: StructureDefinition | undefined = leaf;
  let depth = 0;

  while (current) {
    if (depth > maxDepth) {
      throw new Error(
        `Base chain depth exceeded maxDepth=${maxDepth} while resolving ${leaf.url || leaf.name}`,
      );
    }

    const key = current.url || current.name;
    if (visited.has(key)) {
      throw new Error(`Circular baseDefinition chain detected at ${key}`);
    }

    visited.add(key);
    chain.unshift(ensureDifferential(current));

    const baseCanonical = current.baseDefinition;
    if (!baseCanonical) {
      break;
    }

    const next = await resolveByCanonical(resolver, baseCanonical, current);
    if (!next) {
      throw new Error(`Unable to resolve baseDefinition: ${baseCanonical}`);
    }

    current = next;
    depth += 1;
  }

  return chain;
}

async function buildResolvedBaseChain(
  leaf: StructureDefinition,
  resolver: StructureDefinitionResolver,
  maxDepth: number,
): Promise<StructureDefinition[]> {
  const baseChain = await buildBaseDefinitionChain(leaf, resolver, maxDepth);
  const combined: StructureDefinition[] = [];
  const seen = new Set<string>();

  for (const sd of baseChain) {
    for (const canonical of getImplementedCanonicals(sd)) {
      const implemented = await resolveByCanonical(resolver, canonical, sd);
      if (!implemented) {
        throw new Error(`Unable to resolve implemented profile: ${canonical}`);
      }

      const implementedChain = await buildBaseDefinitionChain(implemented, resolver, maxDepth);
      for (const chainItem of implementedChain) {
        const key = structureDefinitionKey(chainItem);
        if (seen.has(key)) continue;
        combined.push(chainItem);
        seen.add(key);
      }
    }

    const sdKey = structureDefinitionKey(sd);
    if (seen.has(sdKey)) continue;
    combined.push(sd);
    seen.add(sdKey);
  }

  return combined;
}

function elementKey(element: { path: string; sliceName?: string }): string {
  return `${element.path}|${element.sliceName || ''}`;
}

function cloneInheritedElement(
  template: StructureDefinitionElement,
  targetPath: string,
): StructureDefinitionElement {
  const { path: _templatePath, id: _templateId, ...rest } = template;
  return {
    ...rest,
    path: targetPath,
  };
}

async function buildTypeElementTemplates(
  typeCode: string,
  resolver: StructureDefinitionResolver,
  maxDepth: number,
  cache: Map<string, StructureDefinitionElement[]>,
  from?: StructureDefinition,
): Promise<StructureDefinitionElement[]> {
  const cached = cache.get(typeCode);
  if (cached) return cached;

  const typeCanonical = coreUrl(typeCode);
  const typeDefinition = await resolveByCanonical(resolver, typeCanonical, from);
  if (!typeDefinition) {
    cache.set(typeCode, []);
    return [];
  }

  const typeChain = await buildBaseDefinitionChain(typeDefinition, resolver, maxDepth);
  const templatesBySuffix = new Map<string, StructureDefinitionElement>();

  for (const definition of typeChain) {
    const rootPath = definition.type;
    for (const element of definition.differential?.element || []) {
      if (!element.path.startsWith(`${rootPath}.`)) continue;
      const suffix = element.path.slice(rootPath.length + 1);
      if (!suffix) continue;
      templatesBySuffix.set(suffix, element);
    }
  }

  const templates = [...templatesBySuffix.values()];
  cache.set(typeCode, templates);
  return templates;
}

// Documentation/flag fields a constrained datatype child inherits from its type template
// (preserveSource) when the profile did not restate them. Structural fields (type, min,
// max, binding, slicing, …) are NOT here — the profile's values win.
const TEMPLATE_INHERITED_FIELDS = [
  'short',
  'definition',
  'comment',
  'requirements',
  'mapping',
  'alias',
  'isSummary',
  'example',
] as const;

// base[x] for an element materialized from a type template: the template's own path is
// the type-relative base path (Identifier.system, Element.id), and its cardinality is the
// original (base) cardinality.
function templateBase(template: StructureDefinitionElement): {
  path: string;
  min: number;
  max: string;
} {
  return { path: template.path, min: template.min ?? 0, max: template.max ?? '1' };
}

async function expandInheritedTypeElements(
  generatedElements: StructureDefinitionElement[],
  resolver: StructureDefinitionResolver,
  maxDepth: number,
  preserveSource = false,
  from?: StructureDefinition,
): Promise<StructureDefinitionElement[]> {
  // Rows are identified by their slice-aware id (`component:systolic.code`), never by
  // path: the same path occurs once per slice. `ids` stays parallel to `result`.
  const result = [...generatedElements];
  const ids = sliceAwareIds(result);
  const rowById = new Map<string, StructureDefinitionElement>();
  result.forEach((el, i) => {
    if (!rowById.has(ids[i])) rowById.set(ids[i], el);
  });
  const templatesCache = new Map<string, StructureDefinitionElement[]>();
  const processedAnchors = new Set<string>();
  const processedCref = new Set<string>();

  // Self-contained expansion gate: expand a datatype element's children only when
  // the profile/base "reaches into" it — i.e. some merged element is a strict
  // descendant (of that element in that slice). Matches FHIR (an untouched inherited
  // datatype element is NOT expanded; touching any descendant materializes the type's
  // full one-level child set, which then recurses down the touched spine). Derived from
  // the merged element list, never from the input snapshot.
  const reachedParents = new Set<string>();
  for (const id of ids) {
    const parts = id.split('.');
    for (let i = 1; i < parts.length; i += 1) {
      reachedParents.add(parts.slice(0, i).join('.'));
    }
  }

  // A new child goes right after the rows already under its parent, so that the list
  // stays in tree order and the row keeps belonging to its parent's slice.
  const insertUnder = (
    parentIndex: number,
    child: StructureDefinitionElement,
    childId: string,
  ): void => {
    const prefix = `${ids[parentIndex]}.`;
    let at = parentIndex + 1;
    while (at < result.length && ids[at].startsWith(prefix)) at += 1;
    result.splice(at, 0, child);
    ids.splice(at, 0, childId);
    rowById.set(childId, child);
  };

  // Put the direct children of row `parentIndex` into the order their type defines them
  // (`names`: id, extension, …). Each child moves with everything under it and with its
  // slices; children the type does not name keep their relative order, after the named.
  const orderChildren = (parentIndex: number, names: string[]): void => {
    const prefix = `${ids[parentIndex]}.`;
    let end = parentIndex + 1;
    while (end < result.length && ids[end].startsWith(prefix)) end += 1;
    if (end - parentIndex < 3) return;
    const rank = (childName: string): number => {
      const exact = names.indexOf(childName);
      if (exact >= 0) return exact;
      // a typed choice variant (`valueQuantity`) sorts where `value[x]` is defined
      const choice = names.findIndex(
        (n) =>
          n.endsWith('[x]') &&
          childName.startsWith(n.slice(0, -3)) &&
          /^[A-Z]/.test(childName.slice(n.length - 3)),
      );
      return choice >= 0 ? choice : names.length;
    };
    // One group per child name: the child row, everything under it, and its slices.
    const groups = new Map<string, { rank: number; from: number; rows: number[] }>();
    for (let k = parentIndex + 1; k < end; k += 1) {
      const name = ids[k].slice(prefix.length).split('.')[0].split(':')[0];
      let group = groups.get(name);
      if (!group) {
        group = { rank: rank(name), from: k, rows: [] };
        groups.set(name, group);
      }
      group.rows.push(k);
    }
    const order = [...groups.values()]
      .sort((x, y) => x.rank - y.rank || x.from - y.from)
      .flatMap((group) => group.rows);
    if (order.every((k, i) => k === parentIndex + 1 + i)) return;
    const rows = order.map((k) => result[k]);
    const rowIds = order.map((k) => ids[k]);
    result.splice(parentIndex + 1, rows.length, ...rows);
    ids.splice(parentIndex + 1, rowIds.length, ...rowIds);
  };

  for (let index = 0; index < result.length; index += 1) {
    const element = result[index];
    const id = ids[index];
    if (!element.path.includes('.')) continue;

    // contentReference: a recursive backbone (e.g. Parameters.parameter.part →
    // #Parameters.parameter) defines its children elsewhere. Surface the
    // referenced node's direct children under this element, one level — only when
    // the profile reaches into this cref node. `reachedParents` bounds the
    // recursion structurally: a nested cref (part.part) expands only if it too is
    // reached into, so there is no need for a source oracle or a depth cap.
    // A slice of a contentReference element is described by the same referenced node,
    // though the slice row itself does not carry the reference (shipped snapshots: 0 of
    // 10 such rows do).
    const contentReference =
      element.contentReference ??
      (element.sliceName
        ? rowById.get(id.slice(0, id.lastIndexOf(':')))?.contentReference
        : undefined);
    if (contentReference && !processedCref.has(id)) {
      processedCref.add(id);
      const refPath = contentReference.split('#')[1];
      if (refPath && reachedParents.has(id)) {
        // Recursion copies the referenced node's own structure, not a profile's slices
        // of it: only rows outside any slice (id has no slice segment).
        const referenced = result.filter(
          (row, k) =>
            !ids[k].includes(':') &&
            row.path.startsWith(`${refPath}.`) &&
            !row.path.slice(refPath.length + 1).includes('.'),
        );
        for (const refChild of referenced) {
          const suffix = refChild.path.slice(refPath.length + 1);
          const childId = `${id}.${suffix}`;
          if (rowById.has(childId)) continue;
          const child = cloneInheritedElement(refChild, `${element.path}.${suffix}`);
          if (preserveSource) (child as Record<string, unknown>).base = templateBase(refChild);
          insertUnder(index, child, childId);
        }
        orderChildren(
          index,
          referenced.map((row) => row.path.slice(refPath.length + 1)),
        );
      }
    }

    if (!element.type) continue;
    if (!reachedParents.has(id)) continue;
    // A still-ambiguous choice ([x] kept with >1 type) cannot be expanded — which
    // datatype's children would apply is undecided. A narrowed [x] (one type) and
    // any ordinary element expand normally.
    if (element.path.includes('[x]') && element.type.length > 1) continue;
    const anchorKey = `${id}|${element.type.map((t) => t.code).join(',')}`;
    if (processedAnchors.has(anchorKey)) continue;
    processedAnchors.add(anchorKey);
    for (const typeRef of element.type) {
      const typeCode = typeRef.code;
      if (!typeCode) continue;

      const templates = await buildTypeElementTemplates(
        typeCode,
        resolver,
        maxDepth,
        templatesCache,
        from,
      );
      for (const template of templates) {
        const templatePath = template.path;
        const splitIndex = templatePath.indexOf('.');
        if (splitIndex === -1) continue;
        const suffix = templatePath.slice(splitIndex + 1);
        if (!suffix) continue;

        const childId = `${id}.${suffix}`;
        const child = cloneInheritedElement(template, `${element.path}.${suffix}`);
        if (preserveSource) (child as Record<string, unknown>).base = templateBase(template);
        const existing = rowById.get(childId) as Record<string, unknown> | undefined;
        if (existing) {
          // Constrained child already present (e.g. mustSupport-only). Fill in the
          // datatype-derived type, base, and (preserveSource) the template's
          // documentation/flags the constraint did not restate — otherwise a touched
          // datatype child loses the type's short/definition/isSummary/etc.
          if ((!existing.type || (existing.type as unknown[]).length === 0) && child.type) {
            existing.type = child.type;
          }
          // Slices of that child are the same element: they get the type too, so that
          // each of them is expanded in its turn (`code.coding:BMICode` -> Coding).
          const slicePrefix = `${childId}:`;
          for (let k = index + 1; k < result.length; k += 1) {
            const row = result[k];
            if (!row.sliceName || !ids[k].startsWith(slicePrefix)) continue;
            if (ids[k].slice(slicePrefix.length) !== row.sliceName) continue;
            if ((!row.type || row.type.length === 0) && child.type) row.type = child.type;
          }
          if (preserveSource) {
            if (existing.base === undefined) existing.base = templateBase(template);
            for (const field of TEMPLATE_INHERITED_FIELDS) {
              const v = (template as Record<string, unknown>)[field];
              if (v !== undefined && existing[field] === undefined) existing[field] = v;
            }
          }
          continue;
        }
        insertUnder(index, child, childId);
      }
      orderChildren(
        index,
        templates
          .map((template) => template.path.slice(template.path.indexOf('.') + 1))
          .filter((suffix) => !suffix.includes('.')),
      );
    }
  }

  return result;
}

function toChoiceSuffix(typeCode: string): string {
  return TYPE_TO_SUFFIX[typeCode] || `${typeCode[0].toUpperCase()}${typeCode.slice(1)}`;
}

function buildChoiceTypedPrefixMappings(
  generatedElements: StructureDefinitionElement[],
): Array<{ typedPrefix: string; choicePrefix: string; typeCode: string }> {
  const mappings: Array<{ typedPrefix: string; choicePrefix: string; typeCode: string }> = [];

  for (const element of generatedElements) {
    if (!element.path.includes('[x]') || !element.type) continue;
    const choicePrefix = element.path.replace('[x]', '');
    for (const typeRef of element.type) {
      const typeCode = typeRef.code;
      if (!typeCode) continue;
      mappings.push({
        typedPrefix: `${choicePrefix}${toChoiceSuffix(typeCode)}`,
        choicePrefix: element.path,
        typeCode,
      });
    }
  }

  return mappings;
}

// A typed choice-variant row may omit its type (the differential leaves it implied
// by the name, e.g. `component.valueQuantity` with no `type`). Infer the type from
// the variant name so datatype expansion can materialize the variant's children.
function fillChoiceVariantTypes(
  elements: StructureDefinitionElement[],
): StructureDefinitionElement[] {
  const byTypedPrefix = new Map(
    buildChoiceTypedPrefixMappings(elements).map((m) => [m.typedPrefix, m.typeCode]),
  );
  if (byTypedPrefix.size === 0) return elements;

  return elements.map((element) => {
    if (element.type && element.type.length > 0) return element;
    const typeCode = byTypedPrefix.get(element.path);
    return typeCode ? { ...element, type: [{ code: typeCode }] } : element;
  });
}

// FHIR snapshots represent a type-narrowed choice as a SLICE of the [x] element,
// with [x]-style children — not as typed-variant paths. A differential authored as
// `Observation.valueQuantity[.value]` becomes, in the snapshot:
//   Observation.value[x]                             (base, kept as-is)
//   Observation.value[x]  sliceName=valueQuantity    (the typed-variant slice)
//   Observation.value[x].value, .comparator, …       ([x]-style children)
// So map every typed-variant row back: the variant root becomes a `value[x]` slice
// row, its children become `value[x].*`. The mapping is derived from the `value[x]`
// base row the reverse converter keeps (all of its declared types), so no input
// snapshot is needed. Run this AFTER expansion: the typed variant is single-typed,
// so it expands cleanly first, then is renamed. Duplicate keys are merged by
// dedupeElements.
// `narrowed` collects the rows that were a typed variant (`component:systolic.valueQuantity`)
// and now sit on the `value[x]` row of their slice. Such a row narrows the choice: where it
// and the generic `value[x]` row both state a field (type above all), the variant's value is
// the one (dedupeElements). The set belongs to one snapshot: nothing is kept by the module.
type NarrowedChoiceRows = Set<StructureDefinitionElement>;

function normalizeChoicePathsToXStyle(
  elements: StructureDefinitionElement[],
  narrowed: NarrowedChoiceRows,
): StructureDefinitionElement[] {
  const choiceMappings = buildChoiceTypedPrefixMappings(elements);
  if (choiceMappings.length === 0) return elements;
  // Paths that are themselves sliced (a slice row carries that path + a sliceName).
  // A choice narrowed INSIDE a sliced parent (component:systolic → component.valueQuantity)
  // does not get its own value[x] slice — its children just become value[x].* — whereas a
  // choice narrowed at an unsliced position (Observation.valueQuantity) becomes value[x]:valueQuantity.
  const slicedPaths = new Set(elements.filter((e) => e.sliceName).map((e) => e.path));

  return elements.map((element) => {
    for (const mapping of choiceMappings) {
      const isExact = element.path === mapping.typedPrefix;
      if (!isExact && !element.path.startsWith(`${mapping.typedPrefix}.`)) continue;

      if (isExact) {
        const parentPath = mapping.choicePrefix.slice(0, mapping.choicePrefix.lastIndexOf('.'));
        if (slicedPaths.has(parentPath)) {
          const row = { ...element, path: mapping.choicePrefix };
          narrowed.add(row);
          return row;
        }
        const sliceName = mapping.typedPrefix.slice(mapping.typedPrefix.lastIndexOf('.') + 1);
        return { ...element, path: mapping.choicePrefix, sliceName };
      }
      return {
        ...element,
        path: `${mapping.choicePrefix}${element.path.slice(mapping.typedPrefix.length)}`,
      };
    }
    return element;
  });
}

// Choice slices (value[x]:valueString …) are author-declared in a differential —
// the leaf's or an ancestor's in the resolved chain — never invented by
// snapshotting. The translate→merge→reverse round-trip can drop the marker row, so
// re-add it from the chain differentials (self-contained; CLAUDE.md: differential is
// the source of truth).
function rehydrateChoiceSliceMarkers(
  chainDifferentialElements: StructureDefinitionElement[],
  generatedElements: StructureDefinitionElement[],
): StructureDefinitionElement[] {
  const target = [...generatedElements];
  const seen = new Set(target.map((el) => elementKey(el)));
  const choiceMappings = buildChoiceTypedPrefixMappings(generatedElements);
  const slicedPaths = new Set(generatedElements.filter((e) => e.sliceName).map((e) => e.path));

  const addMarker = (
    path: string,
    sliceName: string,
    src: StructureDefinitionElement,
    typeCode?: string,
  ): void => {
    const key = `${path}|${sliceName}`;
    if (seen.has(key)) return;
    // A typed variant row (`valueCoding`) implies its type by its name: the row takes
    // the entry of that type from the `value[x]` row, as it is stated there (with its
    // target profiles and its type-must-support mark).
    const declared = typeCode
      ? generatedElements
          .find((el) => el.path === path && !el.sliceName)
          ?.type?.find((entry) => entry.code === typeCode)
      : undefined;
    const type = src.type ?? (typeCode ? [declared ?? { code: typeCode }] : undefined);
    target.push({
      path,
      sliceName,
      ...(type ? { type } : {}),
      ...(src.min !== undefined ? { min: src.min } : {}),
      ...(src.max !== undefined ? { max: src.max } : {}),
      ...(src.mustSupport !== undefined ? { mustSupport: src.mustSupport } : {}),
    });
    seen.add(key);
  };

  for (const src of chainDifferentialElements) {
    // Already [x]-style slice rows declared in a differential.
    if (src.path.includes('[x]') && src.sliceName) {
      addMarker(src.path, src.sliceName, src);
      continue;
    }
    // A typed choice-variant base row (Observation.valueCodeableConcept) declares a
    // value[x]:variant slice. A childless variant is dropped by the reverse converter,
    // so re-add the marker here. Suppress when narrowed inside a sliced parent (the
    // per-slice narrowing does not get its own value[x] slice — see
    // normalizeChoicePathsToXStyle).
    const mapping = choiceMappings.find((m) => m.typedPrefix === src.path);
    if (mapping) {
      const parentPath = mapping.choicePrefix.slice(0, mapping.choicePrefix.lastIndexOf('.'));
      if (slicedPaths.has(parentPath)) continue;
      const sliceName = mapping.typedPrefix.slice(mapping.typedPrefix.lastIndexOf('.') + 1);
      addMarker(mapping.choicePrefix, sliceName, src, mapping.typeCode);
    }
  }

  return target;
}

// A snapshot row states its full cardinality. A slice row that states none of its own is
// optional and may repeat as often as the element it slices: the type slice
// `value[x]:valueQuantity` takes the maximum of the `value[x]` row, `coding:loinc` that
// of `coding`. (The reverse converter cannot fill this in: where the sliced element comes
// from a data type, the merged schema holds it by reference and does not know its max.)
function completeSliceCardinality(
  elements: StructureDefinitionElement[],
): StructureDefinitionElement[] {
  const sliced = new Map<string, StructureDefinitionElement>();
  return elements.map((element) => {
    if (!element.sliceName) {
      sliced.set(element.path, element);
      return element;
    }
    if (element.min !== undefined && element.max !== undefined) return element;
    const max = element.max ?? sliced.get(element.path)?.max;
    return { ...element, min: element.min ?? 0, ...(max !== undefined ? { max } : {}) };
  });
}

// Slice-aware id of every row (`Observation.component:systolic.code`), read off the row
// order the way any consumer of an element list reads it: a row with a sliceName opens
// that slice at its path, and the rows under that path belong to it until a sibling row
// at the same path replaces it.
function sliceAwareIds(elements: StructureDefinitionElement[]): string[] {
  const stack: Array<{ path: string; sliceName?: string }> = [];
  return elements.map((element) => {
    while (stack.length > 0 && !element.path.startsWith(`${stack[stack.length - 1].path}.`)) {
      stack.pop();
    }
    stack.push({ path: element.path, sliceName: element.sliceName });
    const segments = element.path.split('.');
    return segments
      .map((segment, i) => {
        const prefix = segments.slice(0, i + 1).join('.');
        const entry = stack.find((s) => s.path === prefix);
        return entry?.sliceName ? `${segment}:${entry.sliceName}` : segment;
      })
      .join('.');
  });
}

// A FHIR snapshot must not contain two elements with the same id. Choice narrowing can
// yield both the `value[x]` base row and a rewritten variant row for the same element;
// collapse them, keeping the first (richer) row and filling any fields it is missing
// from later duplicates. Rows are identified by their slice-aware id, not by
// (path, sliceName): `component:systolic.code` and `component:diastolic.code` share the
// latter and are different elements.
function dedupeElements(
  elements: StructureDefinitionElement[],
  narrowed: NarrowedChoiceRows,
): StructureDefinitionElement[] {
  const byKey = new Map<string, StructureDefinitionElement>();
  const order: string[] = [];
  const ids = sliceAwareIds(elements);

  for (const [index, element] of elements.entries()) {
    const key = ids[index];
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, element);
      order.push(key);
      continue;
    }
    const narrows = narrowed.has(element) && !narrowed.has(existing);
    for (const [field, value] of Object.entries(element)) {
      if (value === undefined) continue;
      if (narrows || (existing as Record<string, unknown>)[field] === undefined) {
        (existing as Record<string, unknown>)[field] = value;
      }
    }
  }

  return order.map((key) => byKey.get(key) as StructureDefinitionElement);
}

// A typed choice variant that a slice declares itself (`component:industry.valueCodeableConcept`)
// has no `choiceOf` in translate() output: the slice's differential rows never mention
// `value[x]`. Materializing the slice would let it inherit `choiceOf` from the sliced
// element, and the reverse converter (strict mode) would then hide it like any variant
// the base definition merely lists. An explicit `choiceOf: undefined` stops that one
// inheritance, so "declared by the slice" stays visible as a row of its own.
// (Which variants a profile declared is not otherwise in the schema:
// docs/converter-status.md, open question Q4.)
export function keepSliceDeclaredVariants(schema: FHIRSchema): FHIRSchema {
  type Node = Record<string, unknown> & {
    elements?: Record<string, Node>;
    slicing?: { slices?: Record<string, { schema?: Node }> };
    // The slices of `extension` / `modifierExtension`: each entry is the element itself.
    slices?: Record<string, Node>;
  };
  const visit = (node: Node, insideSlice: boolean): void => {
    for (const child of Object.values(node.elements ?? {})) {
      if (insideSlice && !('choiceOf' in child)) child.choiceOf = undefined;
      visit(child, insideSlice);
    }
    for (const slice of Object.values(node.slicing?.slices ?? {})) {
      if (slice.schema) visit(slice.schema, true);
    }
    for (const slice of Object.values(node.slices ?? {})) visit(slice, true);
  };
  visit(schema as unknown as Node, false);
  return schema;
}

export async function generateSnapshot(
  structureDefinition: StructureDefinition,
  options: SnapshotGenerationOptions,
): Promise<StructureDefinition> {
  const maxDepth = options.maxDepth ?? 32;
  const typeSchemas = new Map<string, FHIRSchemaElement | undefined>();
  const chain = await buildResolvedBaseChain(structureDefinition, options.resolver, maxDepth);
  const schemas = chain.map((sd) =>
    keepSliceDeclaredVariants(translate(sd, { explicitMaxCardinality: true, mode: options.mode })),
  );
  const chainMerged = mergeFHIRSchemaChain(schemas, { materializeSlices: true });
  const merged = await mergeTypesIntoReachedElements(chainMerged, maxDepth, (typeCode) =>
    typeAsSchema(typeCode, options, maxDepth, typeSchemas, structureDefinition),
  );
  const asStructureDefinition = toStructureDefinition(merged, {
    status: structureDefinition.status,
    emitChoiceVariants: 'strict',
    completeCardinality: true,
    fhirVersion: (structureDefinition as { fhirVersion?: string }).fhirVersion,
  });
  const generatedElements = asStructureDefinition.differential?.element || [
    { path: structureDefinition.type },
  ];
  // Expand FIRST (a typed choice variant like `valueQuantity` is single-typed, so it
  // expands its datatype children cleanly), THEN normalize the typed-variant rows to
  // [x]-style slices. Doing it in this order keeps the multi-typed `value[x]` base
  // unexpanded while the chosen variant's children are materialized.
  const typedElements = fillChoiceVariantTypes(generatedElements);
  const expandedElements = await expandInheritedTypeElements(
    typedElements,
    options.resolver,
    maxDepth,
    options.mode === 'all',
    structureDefinition,
  );
  const narrowed: NarrowedChoiceRows = new Set();
  const styledElements = normalizeChoicePathsToXStyle(expandedElements, narrowed);
  const chainDifferentialElements = chain.flatMap((sd) => sd.differential?.element || []);
  const snapshotElements = rehydrateChoiceSliceMarkers(chainDifferentialElements, styledElements);
  const finalElements = completeSliceCardinality(dedupeElements(snapshotElements, narrowed));

  if (options.mode === 'all') {
    synthesizeSnapshotFields(finalElements, buildBaseMap(chain), structureDefinition.type);
  }

  return {
    ...structureDefinition,
    snapshot: {
      element: finalElements,
    },
  };
}

// A data type as a schema node: its own base chain (HumanName -> Element) merged, the
// header dropped. What is left — `elements`, `required`, `excluded` — is what the type
// says about the children of any element of that type.
async function typeAsSchema(
  typeCode: string,
  options: SnapshotGenerationOptions,
  maxDepth: number,
  cache: Map<string, FHIRSchemaElement | undefined>,
  from: StructureDefinition,
): Promise<FHIRSchemaElement | undefined> {
  if (cache.has(typeCode)) return cache.get(typeCode);
  cache.set(typeCode, undefined);
  const definition = await resolveByCanonical(options.resolver, coreUrl(typeCode), from);
  if (!definition) return undefined;
  const chain = await buildBaseDefinitionChain(definition, options.resolver, maxDepth);
  const merged = mergeFHIRSchemaChain(
    chain.map((sd) =>
      keepSliceDeclaredVariants(
        translate(sd, { explicitMaxCardinality: true, mode: options.mode }),
      ),
    ),
    { materializeSlices: true },
  );
  const node: FHIRSchemaElement = {
    ...(merged.elements && { elements: merged.elements }),
    ...(merged.required && { required: merged.required }),
    ...(merged.excluded && { excluded: merged.excluded }),
  };
  cache.set(typeCode, node);
  return node;
}

// The part of a type the profile names: the children it names, and below each of them
// (a backbone inside the type, `Dosage.doseAndRate`) again only what it names.
function onlyNamed(type: FHIRSchemaElement, own: FHIRSchemaElement): FHIRSchemaElement {
  const names = Object.keys(own.elements ?? {});
  const elements: Record<string, FHIRSchemaElement> = {};
  for (const name of names) {
    const child = type.elements?.[name];
    if (!child) continue;
    // The `type` of a child is not taken: a row the profile leaves untyped gets the
    // type entry of the type's own row later, as it is written there (`Extension.url` is
    // `System.String` with a fhir-type extension — a schema keeps only `uri`).
    const {
      elements: _elements,
      required: _required,
      excluded: _excluded,
      type: _type,
      profiles: _profiles,
      refers: _refers,
      ...rest
    } = child as FHIRSchemaElement & { profiles?: unknown; refers?: unknown };
    const ownChild = own.elements?.[name] as FHIRSchemaElement;
    elements[name] = ownChild.elements ? { ...rest, ...onlyNamed(child, ownChild) } : rest;
  }
  const required = type.required?.filter((name) => names.includes(name));
  const excluded = type.excluded?.filter((name) => names.includes(name));
  return {
    ...(Object.keys(elements).length > 0 && { elements }),
    ...(required?.length && { required }),
    ...(excluded?.length && { excluded }),
  };
}

// An element the profile reaches into (it has `elements` of its own) is constrained by
// two things: the base chain, already merged, and its data type. The type is one more
// base of that element, and it is merged the same way — `merge(type, element)`. So a
// child the profile only marks (`Patient.name.given: mustSupport`) keeps what the type
// says about it: cardinality, binding, flags, invariants.
// Only the children the profile names are merged. The other children of the type are
// added later as rows copied from the type's definition (expandInheritedTypeElements):
// a schema does not carry everything a row has (documentation, the exact `type` entry).
// An element nobody reaches into is left alone: its type stays a reference. So is a
// choice with several types: such a node has `choices` and no `type` (measured: 0 of
// 1269 choice nodes in the six packages have one), so which type applies is undecided.
async function mergeTypesIntoReachedElements(
  schema: FHIRSchema,
  maxDepth: number,
  typeOf: (typeCode: string) => Promise<FHIRSchemaElement | undefined>,
): Promise<FHIRSchema> {
  // `typeHint`: the type of a node that does not state one — a slice (the type is on the
  // sliced element) or a child merged from a type (see onlyNamed). `template`: the node
  // of the type this node was merged from, to find the hints for its children.
  const visit = async (
    node: FHIRSchemaElement,
    depth: number,
    typeHint?: string,
    template?: FHIRSchemaElement,
  ): Promise<FHIRSchemaElement> => {
    let current = node;
    const typeCode = node.type ?? typeHint;
    let type: FHIRSchemaElement | undefined;
    if (depth > 0 && depth <= maxDepth && node.elements && typeCode) {
      type = await typeOf(typeCode);
      if (type) {
        const own: FHIRSchemaElement = {
          elements: node.elements,
          ...(node.required && { required: node.required }),
          ...(node.excluded && { excluded: node.excluded }),
        };
        const merged =
          mergeFHIRSchema(onlyNamed(type, own), own, { materializeSlices: true }) ?? own;
        current = {
          ...node,
          ...(merged.elements && { elements: merged.elements }),
          ...(merged.required && { required: merged.required }),
          ...(merged.excluded && { excluded: merged.excluded }),
        } as FHIRSchemaElement;
      }
    }

    let elements = current.elements;
    if (elements) {
      const visited: Record<string, FHIRSchemaElement> = {};
      for (const [name, child] of Object.entries(elements)) {
        const childTemplate = type?.elements?.[name] ?? template?.elements?.[name];
        visited[name] = await visit(child, depth + 1, childTemplate?.type, childTemplate);
      }
      elements = visited;
    }
    let slicing = current.slicing;
    if (slicing?.slices) {
      const slices: Record<string, unknown> = {};
      for (const [name, slice] of Object.entries(slicing.slices)) {
        const sliceSchema = (slice as { schema?: FHIRSchemaElement }).schema;
        slices[name] = sliceSchema
          ? { ...slice, schema: await visit(sliceSchema, depth + 1, typeCode, template) }
          : slice;
      }
      slicing = { ...slicing, slices } as typeof slicing;
    }
    // The slices of `extension` / `modifierExtension` are elements of their own form.
    const ownSlices = (current as { slices?: Record<string, FHIRSchemaElement> }).slices;
    let extensionSlices = ownSlices;
    if (ownSlices) {
      extensionSlices = {};
      for (const [name, slice] of Object.entries(ownSlices)) {
        extensionSlices[name] = await visit(slice, depth + 1, 'Extension', undefined);
      }
    }
    if (
      elements === current.elements &&
      slicing === current.slicing &&
      extensionSlices === ownSlices
    ) {
      return current;
    }
    return {
      ...current,
      ...(elements && { elements }),
      ...(slicing && { slicing }),
      ...(extensionSlices && { slices: extensionSlices }),
    } as FHIRSchemaElement;
  };
  return (await visit(schema as unknown as FHIRSchemaElement, 0)) as unknown as FHIRSchema;
}

// Field-faithful snapshot metadata that FHIR's generator fills from the base
// definitions (not present in any differential): a path-based `id` on every row, and
// `isModifier: false` on every non-root element that did not declare it. (`base` —
// the originating type's path + cardinality — needs originating-definition tracking and
// is handled separately.)
function synthesizeSnapshotFields(
  elements: StructureDefinitionElement[],
  baseMap: Map<string, { path: string; min: number; max: string }>,
  rootType: string,
): void {
  // Snapshot rows of a slice (e.g. component:systolic) inherit their non-slice sibling's
  // base + summary/modifier flags, captured here before any defaulting below.
  const siblingByPath = new Map<
    string,
    { base?: unknown; isSummary?: unknown; isModifier?: unknown }
  >();
  for (const el of elements) {
    if (el.sliceName) continue;
    const e = el as Record<string, unknown>;
    siblingByPath.set(el.path, { base: e.base, isSummary: e.isSummary, isModifier: e.isModifier });
  }

  const ids = sliceAwareIds(elements);
  for (const [index, el] of elements.entries()) {
    const e = el as Record<string, unknown>;
    // A snapshot row's id is its slice-aware id; an id carried over from a differential
    // or a type template names another element (`Identifier.system`).
    e.id = ids[index];
    const sib = el.sliceName ? siblingByPath.get(el.path) : undefined;
    // isModifier / isSummary on every non-root element: inherit the base element's value
    // (slices), else default false (FHIR fills these; `true` already rode in from the
    // differential / type template).
    if (el.path.includes('.')) {
      if (e.isModifier === undefined) e.isModifier = sib?.isModifier ?? false;
      if (e.isSummary === undefined) e.isSummary = sib?.isSummary ?? false;
    } else if (e.isModifier === undefined) {
      // The root row of a published snapshot always states isModifier (3166 of 3166 in
      // the cached packages); isSummary only sometimes, so it is not filled in.
      e.isModifier = false;
    }
    if (e.base === undefined) {
      if (!el.path.includes('.')) {
        e.base = { path: rootType, min: 0, max: '*' }; // root element
      } else if (sib?.base !== undefined) {
        e.base = sib.base; // slice inherits the base element's (derived) base
      } else {
        const b = baseMap.get(el.path.slice(el.path.indexOf('.') + 1));
        if (b) e.base = { path: b.path, min: b.min, max: b.max };
      }
    }
  }
}

// For each element suffix (path minus its type prefix), the path + ORIGINAL cardinality
// from the rootmost base-chain link that introduces it — i.e. its FHIR `base`.
function buildBaseMap(
  chain: StructureDefinition[],
): Map<string, { path: string; min: number; max: string }> {
  const map = new Map<string, { path: string; min: number; max: string }>();
  for (const sd of chain) {
    for (const el of sd.differential?.element || []) {
      const dot = el.path.indexOf('.');
      if (dot === -1) continue; // root element
      const suffix = el.path.slice(dot + 1);
      if (map.has(suffix)) continue; // rootmost (first) definition wins
      map.set(suffix, { path: el.path, min: el.min ?? 0, max: el.max ?? '1' });
    }
  }
  return map;
}
