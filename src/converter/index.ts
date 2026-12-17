import { calculateActions } from './action-calculator.js';
import { applyActions, mergeElementRows } from './apply-actions.js';
import { bindingToSchema } from './binding.js';
import {
  collapseChoiceTypeSlicing,
  expandChoiceElement,
  isChoiceElement,
} from './choice-handler.js';
import { transformElement } from './element-transformer.js';
import { contextToSchema } from './extension-context.js';
import { withCurrentShapes } from './legacy-shapes.js';
import { enrichPath, parsePath } from './path-parser.js';
import type {
  ConversionContext,
  FHIRSchema,
  FHIRSchemaElement,
  PathComponent,
  StructureDefinition,
  StructureDefinitionElement,
} from './types.js';

// Type for the resource header being built
interface SchemaHeader extends Record<string, unknown> {
  name: string;
  type: string;
  url?: string;
  version?: string;
  description?: string;
  package_name?: string;
  package_version?: string;
  package_id?: string;
  kind: string;
  derivation?: string;
  base?: string;
  abstract?: boolean;
  class: string;
  package_meta?: Record<string, unknown>;
}

function buildSchemaHeader(
  structureDefinition: StructureDefinition,
  context?: ConversionContext,
): SchemaHeader {
  // Build header following Clojure's select-keys order
  // From Clojure: (select-keys structure-definition [:name :type :url :version :description :package_name :package_version :package_id :kind :derivation])
  const header: SchemaHeader = {
    name: structureDefinition.name,
    type: structureDefinition.type,
    kind: structureDefinition.kind,
    class: computeSchemaClass(structureDefinition), // Will be set below
  };

  if (structureDefinition.url) header.url = structureDefinition.url;
  if (structureDefinition.version) header.version = structureDefinition.version;
  if (structureDefinition.description) header.description = structureDefinition.description;
  if (structureDefinition.package_name) header.package_name = structureDefinition.package_name;
  if (structureDefinition.package_version)
    header.package_version = structureDefinition.package_version;
  if (structureDefinition.package_id) header.package_id = structureDefinition.package_id;
  if (structureDefinition.derivation) header.derivation = structureDefinition.derivation;

  // Then add base if present (and not Element itself)
  if (structureDefinition.baseDefinition && structureDefinition.type !== 'Element') {
    header.base = structureDefinition.baseDefinition;
  }

  // Then abstract if true
  if (structureDefinition.abstract) header.abstract = structureDefinition.abstract;

  // An extension definition: where the extension may be used.
  Object.assign(header, contextToSchema(structureDefinition));

  // Set class (computed field)
  header.class = computeSchemaClass(structureDefinition);

  // Package metadata
  if (context?.package_meta) header.package_meta = context.package_meta;

  // Opt-in: stash dropped SD-level publishing/documentation metadata under `fhir`.
  if (context?.mode === 'all') {
    const sd = structureDefinition as unknown as Record<string, unknown>;
    const sidecar: Record<string, unknown> = {};
    for (const key of SD_SIDECAR_FIELDS) {
      if (sd[key] !== undefined) sidecar[key] = sd[key];
    }
    if (Object.keys(sidecar).length > 0) header.fhir = sidecar;
  }

  return header;
}

// SD-level fields with no normalized home in the FHIRSchema header.
const SD_SIDECAR_FIELDS = [
  'id',
  'title',
  'status',
  'experimental',
  'date',
  'publisher',
  'contact',
  'useContext',
  'jurisdiction',
  'purpose',
  'copyright',
  'keyword',
  'fhirVersion',
  'mapping',
  'identifier',
] as const;

function computeSchemaClass(structureDefinition: StructureDefinition): string {
  if (structureDefinition.kind === 'resource' && structureDefinition.derivation === 'constraint') {
    return 'profile';
  }
  if (structureDefinition.type === 'Extension') {
    return 'extension';
  }
  return structureDefinition.kind || 'unknown';
}

function _getRootElement(
  structureDefinition: StructureDefinition,
): StructureDefinitionElement | undefined {
  const elements = structureDefinition.differential?.element || [];
  return elements.find((e) => !e.path.includes('.'));
}

// What the root row says about the type itself is at the top of the schema — the top of
// a schema is its root node. Only what the row states is written; nothing is filled in.
// `short` always, like on any element; `definition` and `comment` in mode `all`.
// The cardinality goes by its meaning (types.ts, `repeats` / `mandatory`): a bound on
// every use of the type, not a count of the type itself.
function addRootRowFields(
  header: object,
  rootElement: StructureDefinitionElement | undefined,
  context?: ConversionContext,
): void {
  if (!rootElement) return;
  const top = header as Record<string, unknown>;
  if (rootElement.short !== undefined) top.short = rootElement.short;
  if (context?.mode === 'all') {
    if (rootElement.definition !== undefined) top.definition = rootElement.definition;
    if (rootElement.comment !== undefined) top.comment = rootElement.comment;
  }
  if (rootElement.max !== undefined)
    top.repeats = rootElement.max !== '1' && rootElement.max !== '0';
  if (rootElement.min !== undefined) top.mandatory = rootElement.min >= 1;
  if (rootElement.isModifier !== undefined) top.isModifier = rootElement.isModifier;
  if (rootElement.isModifierReason !== undefined) {
    top.isModifierReason = rootElement.isModifierReason;
  }
  if (rootElement.mustSupport !== undefined) top.mustSupport = rootElement.mustSupport;
  if (rootElement.binding?.valueSet || rootElement.binding?.strength) {
    top.binding = bindingToSchema(rootElement.binding);
  }
}

function getDifferential(structureDefinition: StructureDefinition): StructureDefinitionElement[] {
  const elements = structureDefinition.differential?.element || [];
  // Filter out root element (doesn't contain '.')
  return elements.filter((e) => e.path.includes('.'));
}

// Type for elements that can be sorted by index
interface IndexableElement extends Record<string, unknown> {
  index?: number;
  elements?: Record<string, IndexableElement>;
}

function sortElementsByIndex(
  elements: Record<string, IndexableElement>,
): Record<string, IndexableElement> {
  // Get all entries and sort by index. An element that has no row of its own (a profile
  // constrains `target.reference` without a `target` row) has no index: it takes the
  // place of its first descendant, not the end of the list.
  const place = (element: IndexableElement): number => {
    if (element.index !== undefined) return element.index;
    let first = Number.POSITIVE_INFINITY;
    for (const child of Object.values(element.elements ?? {})) {
      first = Math.min(first, place(child));
    }
    return first;
  };
  const entries = Object.entries(elements);
  const sorted = entries.sort((a, b) => place(a[1]) - place(b[1]));

  // Rebuild object in sorted order
  const result: Record<string, IndexableElement> = {};
  for (const [key, value] of sorted) {
    // Recursively sort nested elements
    if (value.elements) {
      result[key] = {
        ...value,
        elements: sortElementsByIndex(value.elements),
      };
    } else {
      result[key] = value;
    }
  }

  return result;
}

function normalizeSchema(schema: unknown, visited = new WeakSet<object>()): unknown {
  if (Array.isArray(schema)) {
    // Don't sort arrays - preserve their original order
    return schema.map((item) => normalizeSchema(item, visited));
  }

  if (schema && typeof schema === 'object') {
    // Cut only TRUE cycles (an object that is its own ancestor). `visited` tracks
    // the current ancestor chain — we add on the way down and delete on the way back
    // up — so a shared/DAG reference (e.g. a slice's pattern value, which is also
    // referenced by the generated `match`) is preserved, not corrupted into a string.
    if (visited.has(schema)) {
      return '[Circular Reference]';
    }
    visited.add(schema);

    const normalized: Record<string, unknown> = {};
    // Preserve original key order instead of sorting
    const keys = Object.keys(schema);

    for (const key of keys) {
      const value = (schema as Record<string, unknown>)[key];
      if (key === 'elements' && value && typeof value === 'object' && !Array.isArray(value)) {
        // Sort elements by index
        const normalizedValue = normalizeSchema(value, visited);
        if (
          normalizedValue &&
          typeof normalizedValue === 'object' &&
          !Array.isArray(normalizedValue)
        ) {
          normalized[key] = sortElementsByIndex(
            normalizedValue as Record<string, IndexableElement>,
          );
        } else {
          normalized[key] = normalizedValue;
        }
      } else if (key === 'required' && Array.isArray(value)) {
        // Sort required array (Clojure uses sets which get sorted when converted)
        const stringArray = value.filter((item): item is string => typeof item === 'string');
        normalized[key] = [...stringArray].sort();
      } else {
        normalized[key] = normalizeSchema(value, visited);
      }
    }

    visited.delete(schema);
    return normalized;
  }

  return schema;
}

// Some differentials repeat the name of the slice on its child rows
// (`path: Patient.telecom.system, sliceName: phone` under `Patient.telecom:phone`). That
// is not a slice of `system`: the row is a plain child of the slice it sits in. Told
// apart from a real nested slice of the same name (`extension:x.extension:x`) by the
// element id, when there is one: a slice row's id ends in `:<sliceName>`.
function withoutRepeatedSliceName(
  element: StructureDefinitionElement,
  path: PathComponent[],
): PathComponent[] {
  const last = path[path.length - 1];
  if (!last?.sliceName) return path;
  const enclosing = path
    .slice(0, -1)
    .reverse()
    .find((component) => component.sliceName !== undefined);
  if (enclosing?.sliceName !== last.sliceName) return path;
  const id = (element as { id?: string }).id;
  if (id?.slice(id.lastIndexOf('.') + 1).includes(':')) return path;
  const { sliceName: _sliceName, slice: _slice, ...plain } = last;
  return [...path.slice(0, -1), plain as PathComponent];
}

/**
 * Version of translate()'s output. Bump it BY HAND whenever a change to the
 * converter alters the FHIRSchema that translate() produces. Whatever is cached
 * from that output — the test fixtures under test/fixtures — records the version
 * it was built with and is rebuilt when this number changes.
 */
export const CONVERTER_VERSION = 30;

export function translate(
  structureDefinition: StructureDefinition,
  context?: ConversionContext,
): FHIRSchema {
  // STU3 shapes (`type.profile` as one uri, `binding.valueSetReference`) are read as the
  // current ones: legacy-shapes.ts.
  return translateCurrent(withCurrentShapes(structureDefinition), context);
}

function translateCurrent(
  structureDefinition: StructureDefinition,
  context?: ConversionContext,
): FHIRSchema {
  // Handle primitive types - they don't have differential elements
  if (structureDefinition.kind === 'primitive-type') {
    const header = buildSchemaHeader(structureDefinition, context);
    addRootRowFields(header, _getRootElement(structureDefinition), context);
    // The one row of a primitive type: its `value`. It is not an element of the schema
    // (a primitive has no children to walk, DESIGN.md §3.5) but it is kept, under
    // `value`: the system type, the regex, the limits.
    const valueRow = (structureDefinition.differential?.element ?? []).find(
      (element) => element.path === `${structureDefinition.type}.value`,
    );
    if (valueRow) {
      const { _required, ...value } = transformElement(valueRow, structureDefinition, {
        explicitMaxCardinality: context?.explicitMaxCardinality,
        mode: context?.mode,
      }) as FHIRSchemaElement & { _required?: boolean };
      (header as Record<string, unknown>).value = _required ? { ...value, min: 1 } : value;
    }
    const normalized = normalizeSchema(header);
    return normalized as FHIRSchema;
  }

  const header = buildSchemaHeader(structureDefinition, context);
  const elements = collapseChoiceTypeSlicing(getDifferential(structureDefinition));

  // Root element constraints — captured into FHIRSchema.constraint at top level.
  // Root element is the differential entry whose path has no dot (e.g. "Patient",
  // not "Patient.name").
  const rootElement = (structureDefinition.differential?.element ?? []).find(
    (e) => !e.path.includes('.'),
  );
  if (Array.isArray(rootElement?.constraint) && rootElement.constraint.length > 0) {
    const rootConstraints: Record<
      string,
      { expression: string; human: string; severity: string; suppress?: boolean }
    > = {};
    for (const c of rootElement.constraint) {
      rootConstraints[c.key] = {
        expression: c.expression,
        human: c.human,
        severity: c.severity,
        ...((c as { suppress?: boolean }).suppress !== undefined
          ? { suppress: (c as { suppress?: boolean }).suppress }
          : {}),
      };
    }
    (header as Record<string, unknown>).constraint = rootConstraints;
  }
  addRootRowFields(header, rootElement, context);

  // Initialize stack with header
  let stack: Record<string, unknown>[] = [header];
  let prevPath: PathComponent[] = [];
  const elementQueue = [...elements];
  let index = 0;

  while (elementQueue.length > 0) {
    const element = elementQueue.shift();
    if (element === undefined) {
      continue;
    }

    // Handle choice elements
    if (isChoiceElement(element)) {
      const expanded = expandChoiceElement(element);
      elementQueue.unshift(...expanded);
      index++; // Increment index for the original choice element
      continue;
    }

    // Parse and enrich path
    const parsedPath = parsePath(element);
    const enrichedPath = withoutRepeatedSliceName(element, enrichPath(prevPath, parsedPath));

    // Calculate actions
    const actions = calculateActions(prevPath, enrichedPath);

    // Transform element
    const transformedElement = transformElement(element, structureDefinition, {
      explicitMaxCardinality: context?.explicitMaxCardinality,
      mode: context?.mode,
    }) as Record<string, unknown>;
    // Slicing metadata from collapsed choice type slicing becomes plain slicing
    // on the choice declaration (rules/discriminator, no slices)
    const { _choiceSlicing, ...transformedRest } = transformedElement;
    const elementWithIndex: Record<string, unknown> = _choiceSlicing
      ? { ...transformedRest, slicing: _choiceSlicing, index: index++ }
      : { ...transformedRest, index: index++ };

    // A row that declares slicing keeps the block even when no slice follows in this
    // differential: the slices may be added by a profile of this one, which then relies
    // on the discriminator stated here. (With slices, exit-slice writes the same block.)
    // Not for an extension slot: its slices are recognised by their url whatever the
    // block says, and `DomainResource.extension` / `Element.extension` would hand a
    // slicing block down to every extension slot there is.
    const lastComponent = enrichedPath[enrichedPath.length - 1];
    if (
      element.slicing &&
      !element.sliceName &&
      lastComponent?.slicing &&
      lastComponent.el !== 'extension' &&
      lastComponent.el !== 'modifierExtension'
    ) {
      elementWithIndex.slicing = { ...lastComponent.slicing };
    }

    // A second row for the element that is open (no step to take): `value[x]` with one
    // type expands into `valueQuantity`, and the profile's own `valueQuantity` row comes
    // right after it. It is the same element, so the row is merged into it.
    if (actions.length === 0 && stack.length > 1) {
      const top = stack[stack.length - 1] as Record<string, unknown>;
      stack = [...stack.slice(0, -1), mergeElementRows(top, elementWithIndex)];
      prevPath = enrichedPath;
      continue;
    }

    // Apply actions
    stack = applyActions(stack, actions, elementWithIndex);

    prevPath = enrichedPath;
  }

  // Final cleanup - process remaining exits back to root
  const finalActions = calculateActions(prevPath, []);
  const finalElement: Record<string, unknown> = { index };
  stack = applyActions(stack, finalActions, finalElement);

  // Should have exactly one element on stack - the completed schema
  if (stack.length !== 1) {
    throw new Error(`Invalid stack state: expected 1 element, got ${stack.length}`);
  }

  const normalized = normalizeSchema(stack[0]);
  return normalized as FHIRSchema;
}

export { calculateActions } from './action-calculator.js';
export { applyActions } from './apply-actions.js';
export { expandChoiceElement, isChoiceElement } from './choice-handler.js';
export { transformElement } from './element-transformer.js';
// Export all modules for testing
export { enrichPath, getCommonPath, parsePath } from './path-parser.js';
export { toStructureDefinition } from './to-structure-definition.js';
