import { isAbsoluteUri } from './core-url.js';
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
  // where `extension` slices are taken from: §3.8).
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

// `extension` / `modifierExtension` are sliced by `url` and nothing else, so their slices
// are written in a form of their own (DESIGN.md §3.8): `slices` keyed by the slice name,
// each an ordinary element with `url` as a field; `required` / `excluded` name the
// slices with min ≥ 1 / max 0; `rules` only when not open. Slicing on anything but
// `url` (a reslice, another discriminator, ordered) stays ordinary slicing.
function isSlicedByUrl(slicing: SlicingConfig): boolean {
  if ((slicing as { ordered?: boolean }).ordered === true) return false;
  const discriminator = slicing.discriminator ?? [];
  return discriminator.every((d) => d.type === 'value' && d.path === 'url');
}

export function extensionSlices(element: ProcessingObject): ProcessingObject {
  const slicing = element.slicing as (SlicingConfig & { min?: number }) | undefined;
  if (!slicing || !isSlicedByUrl(slicing)) return element;
  const { slicing: _slicing, ...rest } = element;
  const out: ProcessingObject = { ...rest };
  if (slicing.min !== undefined && slicing.min !== 0 && out.min === undefined)
    out.min = slicing.min;
  // `open` is the default; a stated one is kept so that the reverse can write it back.
  if (slicing.rules) out.rules = slicing.rules;
  const slices: Record<string, ProcessingObject> = {};
  const required: string[] = [...((out.required as string[] | undefined) ?? [])];
  const excluded: string[] = [...((out.excluded as string[] | undefined) ?? [])];
  for (const [name, slice] of Object.entries(slicing.slices ?? {})) {
    const node = slice as SliceNode;
    const schema = { ...(node.schema ?? {}) };
    const min = node.min ?? (schema.min as number | undefined);
    const max = node.max ?? (schema.max as number | undefined);
    delete schema.min;
    delete schema.max;
    if (schema.type === 'Extension') delete schema.type;
    if (schema.mustSupport === false) delete schema.mustSupport;
    const fromMatch =
      node.match && typeof node.match === 'object' && 'url' in node.match
        ? String((node.match as { url: unknown }).url)
        : undefined;
    // A nested extension states its url as a row `url` with `fixedUri`: it is the field.
    const elements = schema.elements as Record<string, ProcessingObject> | undefined;
    const urlRow = elements?.url as
      | { fixed?: { value?: unknown }; pattern?: { value?: unknown } }
      | undefined;
    const fixedUrl = typeof urlRow?.fixed?.value === 'string' ? urlRow.fixed.value : undefined;
    const patternUrl =
      typeof urlRow?.pattern?.value === 'string' ? urlRow.pattern.value : undefined;
    // The url of the slice: the extension definition it names (type.profile), or the short
    // url of a nested extension. An absolute `fixedUri` without a profile is a row, not a
    // definition: the slice states no url, the row stays (and matches the data, §10.2).
    const shortUrl = fixedUrl !== undefined && !isAbsoluteUri(fixedUrl) ? fixedUrl : undefined;
    // With the discriminator stated on the slicing, `match` is computed from that same row:
    // an absolute `fixedUri` there is still a row, not the definition the slice names.
    // A `patternUri` on the row is a row too, whatever the url: it stays as stated, and the
    // validator matches by it (§10.2).
    const matchUrl =
      fromMatch !== undefined && fromMatch === fixedUrl
        ? shortUrl
        : fromMatch !== undefined && fromMatch === patternUrl
          ? undefined
          : fromMatch;
    const url = (schema.url as string | undefined) ?? matchUrl ?? shortUrl;
    delete schema.url;
    // The row is lifted into the field only when it says nothing else, and only for a short
    // (relative) url: an absolute `fixedUri` is a constraint of its own, not the url of an
    // extension definition, and stays a row (the reverse writes it back as a row).
    const {
      fixed: _fixed,
      type: _type,
      index: _index,
      ...restOfRow
    } = (urlRow ?? {}) as Record<string, unknown>;
    const liftRow =
      elements && urlRow && fixedUrl !== undefined && fixedUrl === url && !isAbsoluteUri(fixedUrl);
    if (liftRow && elements) {
      const { url: _url, ...others } = elements;
      // What else the row states (mustSupport) stays on it.
      if (Object.keys(restOfRow).length > 0) others.url = restOfRow as ProcessingObject;
      if (Object.keys(others).length > 0) schema.elements = others;
      else delete schema.elements;
      const req = schema.required as string[] | undefined;
      if (req) {
        const left = req.filter((r) => r !== 'url');
        if (left.length > 0) schema.required = left;
        else delete schema.required;
      }
    }
    const entry: ProcessingObject = {};
    if (url !== undefined) entry.url = url;
    if (max === 0) {
      if (!excluded.includes(name)) excluded.push(name);
    }
    if (min !== undefined && min >= 1 && !required.includes(name)) required.push(name);
    if (min !== undefined && min >= 2) entry.min = min;
    // max 1 is stated (a slice of an array is open-ended unless it says so); max * is
    // `array` with no max; 2..n is both.
    if (max !== undefined && max !== 0 && max >= 1) entry.max = max;
    Object.assign(entry, schema);
    slices[name] = entry;
  }
  if (required.length > 0) out.required = required;
  if (excluded.length > 0) out.excluded = excluded;
  out.slices = slices;
  return out;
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
  sourceChild: ProcessingObject,
): ProcessingObject {
  let child = sourceChild;
  const updated = { ...parent };

  if (elementName === 'extension' || elementName === 'modifierExtension') {
    child = extensionSlices(child);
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
