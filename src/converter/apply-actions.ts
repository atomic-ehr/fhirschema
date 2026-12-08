import { buildSliceMatch } from './slice-match.js';
import type { Action, FHIRSchemaSlicing, FHIRValue } from './types.js';

// Type for stack elements and general processing objects
type ProcessingObject = Record<string, unknown>;

// Use the existing FHIR types instead of creating conflicting ones
type SlicingConfig = FHIRSchemaSlicing;

// Type for slice node structure - make it compatible with FHIRSchemaSlicing
interface SliceNode {
  match?: FHIRValue;
  schema?: ProcessingObject;
  min?: number;
  max?: number;
}

// Type for slice information in actions
interface SliceInfo {
  min?: number;
  max?: number;
}

// Type for pattern information
function popAndUpdate(
  stack: ProcessingObject[],
  updateFn: (parent: ProcessingObject, child: ProcessingObject) => ProcessingObject,
): ProcessingObject[] {
  const child = stack[stack.length - 1];
  const newStack = stack.slice(0, -1);
  const parent = newStack[newStack.length - 1];
  const updatedParent = updateFn(parent, child);

  return [...newStack.slice(0, -1), updatedParent];
}

function buildSliceNode(
  sliceSchema: ProcessingObject,
  match: FHIRValue,
  slice?: SliceInfo,
): SliceNode {
  const node: SliceNode = {
    match,
    schema: sliceSchema,
  };

  if (slice?.min !== undefined && slice.min !== 0) {
    node.min = slice.min;
  }

  if (slice?.max !== undefined) {
    node.max = slice.max;
  }

  return node;
}

function buildSlice(
  action: Action & { type: 'exit-slice' },
  parent: ProcessingObject,
  sliceSchema: ProcessingObject,
): ProcessingObject {
  const existingSlicing = parent.slicing as SlicingConfig | undefined;
  const slicingInfo: SlicingConfig =
    existingSlicing || (action.slicing as SlicingConfig) || ({} as SlicingConfig);
  const match = buildSliceMatch(slicingInfo.discriminator, sliceSchema);
  // `_required` / `_excluded` are internal hoisting marks for addElement (element ->
  // parent.required[] / parent.excluded[]). A slice is not hoisted — its bounds are
  // `slice.min` / `slice.max` — so the marks must not stay in the slice schema (from
  // where they were also copied into the `extensions` map).
  const { _required: _r, _excluded: _e, ...publicSliceSchema } = sliceSchema;
  const sliceNode = buildSliceNode(publicSliceSchema, match, action.slice as SliceInfo | undefined);

  const updatedParent = { ...parent };

  if (!updatedParent.slicing) {
    updatedParent.slicing = {} as SlicingConfig;
  }

  const currentSlicing = updatedParent.slicing as SlicingConfig;

  if (action.slicing) {
    updatedParent.slicing = { ...currentSlicing, ...(action.slicing as SlicingConfig) };
  }

  const finalSlicing = updatedParent.slicing as SlicingConfig;
  if (!finalSlicing.slices) {
    finalSlicing.slices = {};
  }

  if (finalSlicing.slices) {
    finalSlicing.slices[action.sliceName] = sliceNode;
  }

  return updatedParent;
}

function slicingToExtensions(slicingElement: ProcessingObject): Record<string, ProcessingObject> {
  const slicing = slicingElement.slicing as SlicingConfig | undefined;
  if (!slicing?.slices) {
    return {};
  }

  const extensions: Record<string, ProcessingObject> = {};

  for (const [sliceName, slice] of Object.entries(slicing.slices)) {
    const { match, schema, min: sliceMin, max: sliceMax } = slice;

    if (!schema) continue;

    // Clean up schema properties
    const { slicing: nestedSlicing, elements, type, min: schemaMin, ...cleanSchema } = schema;

    const extension: ProcessingObject = {};

    if (match && typeof match === 'object' && 'url' in match) {
      extension.url = match.url;
    }

    // Add slice properties (min, max) - skip min if 0
    if (sliceMin !== undefined && sliceMin !== 0) {
      extension.min = sliceMin;
    }
    if (sliceMax !== undefined) {
      extension.max = sliceMax;
    }

    // Add clean schema properties
    Object.assign(extension, cleanSchema);

    // Add min from schema if not 0 and not already added from sliceProps
    if (schemaMin !== undefined && schemaMin !== 0 && extension.min === undefined) {
      extension.min = schemaMin;
    }

    extensions[sliceName] = extension;
  }

  return extensions;
}

// Two rows of a differential for one element: a choice with its types
// (`Observation.value[x]`, type Quantity) is expanded into a row per variant, and the
// profile may write the variant as a row of its own as well (`Observation.valueQuantity`
// with `minValueQuantity`). Both describe the element; neither replaces the other.
// What the variant row states wins over what the expansion copied from the declaration.
// The element keeps the place of its first row.
export function mergeElementRows(
  first: ProcessingObject,
  second: ProcessingObject,
): ProcessingObject {
  const secondIsExpansion = second.choiceOf !== undefined && first.choiceOf === undefined;
  const [base, over] = secondIsExpansion ? [second, first] : [first, second];
  const merged: ProcessingObject = { ...base, ...over };
  if (first.index !== undefined) merged.index = first.index;
  const baseElements = base.elements as Record<string, ProcessingObject> | undefined;
  const overElements = over.elements as Record<string, ProcessingObject> | undefined;
  if (baseElements && overElements) {
    const elements: Record<string, ProcessingObject> = { ...baseElements };
    for (const [name, element] of Object.entries(overElements)) {
      const existing = elements[name];
      elements[name] = existing ? mergeElementRows(existing, element) : element;
    }
    merged.elements = elements;
  }
  for (const list of ['required', 'excluded'] as const) {
    const a = base[list] as string[] | undefined;
    const b = over[list] as string[] | undefined;
    if (a && b) merged[list] = [...a, ...b.filter((name) => !a.includes(name))];
  }
  return merged;
}

function addElement(
  elementName: string,
  parent: ProcessingObject,
  child: ProcessingObject,
): ProcessingObject {
  const updated = { ...parent };

  // Special handling for extension elements
  if (elementName === 'extension') {
    updated.extensions = slicingToExtensions(child);
  }

  // Initialize elements if needed
  if (!updated.elements) {
    updated.elements = {};
  }

  const elements = updated.elements as Record<string, ProcessingObject>;

  // Determine actual element name (handle choiceOf)
  const choiceOf = child.choiceOf as string | undefined;
  const actualElementName = choiceOf || elementName;

  // Remove internal _required and _excluded flags before adding
  const { _required, _excluded, ...cleanChild } = child as ProcessingObject & {
    _required?: boolean;
    _excluded?: boolean;
  };

  // max="0" → hoist name into parent.excluded[] and DROP the element from
  // `elements` map (excluded fields shouldn't appear in the schema body).
  if (_excluded) {
    if (!updated.excluded) {
      updated.excluded = [];
    }
    const excluded = updated.excluded as string[];
    if (!excluded.includes(actualElementName)) {
      excluded.push(actualElementName);
    }
    return updated;
  }

  const existing = elements[elementName];
  elements[elementName] = existing ? mergeElementRows(existing, cleanChild) : cleanChild;

  // Add to required array if needed
  if (_required) {
    if (!updated.required) {
      updated.required = [];
    }
    const required = updated.required as string[];
    if (!required.includes(actualElementName)) {
      required.push(actualElementName);
    }
  }

  return updated;
}

export function applyActions(
  stack: ProcessingObject[],
  actions: Action[],
  value: ProcessingObject,
): ProcessingObject[] {
  let currentStack = [...stack];

  for (let i = 0; i < actions.length; i++) {
    const action = actions[i];
    const nextAction = actions[i + 1];

    // The row belongs to the innermost thing these actions open. An element that is only
    // passed through gets an empty object. So does the element a slice row opens when the
    // differential has no row for the element itself (`Patient.extension:race` with no
    // `Patient.extension` row): what the row states — cardinality, type, url, pattern,
    // flags — is about the slice, not about every item of the array. The element keeps
    // only its place among the rows, and the `required` mark a slice row with min 1
    // gives its array.
    // Not for a row of a choice (`born[x]:BornAge` expands into a declaration and typed
    // variants that all carry the slice name): `choices` / `choiceOf` are what makes the
    // element a choice, and they have to stay on it.
    const isChoiceRow = value.choices !== undefined || value.choiceOf !== undefined;
    const valueToUse =
      nextAction?.type === 'enter'
        ? {}
        : nextAction?.type === 'enter-slice' && !isChoiceRow
          ? {
              ...(value.index !== undefined && { index: value.index }),
              ...(value._required === true && { _required: true }),
            }
          : value;

    switch (action.type) {
      case 'enter':
        currentStack.push(valueToUse);
        break;

      case 'enter-slice':
        currentStack.push(valueToUse);
        break;

      case 'exit':
        currentStack = popAndUpdate(currentStack, (parent, child) =>
          addElement(action.el, parent, child),
        );
        break;

      case 'exit-slice':
        currentStack = popAndUpdate(currentStack, (parent, child) =>
          buildSlice(action as Action & { type: 'exit-slice' }, parent, child),
        );
        break;
    }
  }

  return currentStack;
}
