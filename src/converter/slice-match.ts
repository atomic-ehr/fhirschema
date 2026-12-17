import type { FHIRValue } from './types.js';

// The value a slice is recognised by — its `match` — computed from the discriminator of
// the sliced element and the fixed / pattern values the slice states at the discriminator
// paths.
//
// A slice and its discriminator need not be written in the same StructureDefinition: a
// profile adds a slice to an element its base already slices and does not repeat the
// `slicing` row. translate() sees one definition, so there it can compute the match only
// when the discriminator is in the same differential; whoever sees the base chain — the
// validator, the schema merge — calls this again with the inherited discriminator.

type ProcessingObject = Record<string, unknown>;
type Discriminator = { type?: string; path: string };
type PatternInfo = { type?: string; value?: unknown };

export const isEmptyMatch = (match: unknown): boolean =>
  match === undefined ||
  (typeof match === 'object' &&
    match !== null &&
    !Array.isArray(match) &&
    Object.keys(match).length === 0);

function setAtPath(target: Record<string, unknown>, path: string[], value: unknown): void {
  let cursor = target;
  for (let i = 0; i < path.length - 1; i++) {
    const part = path[i] as string;
    if (!cursor[part] || typeof cursor[part] !== 'object') cursor[part] = {};
    cursor = cursor[part] as Record<string, unknown>;
  }
  cursor[path[path.length - 1] as string] = value;
}

type SchemaNode = {
  elements?: Record<string, SchemaNode>;
  pattern?: PatternInfo;
  fixed?: PatternInfo;
  slicing?: { slices?: Record<string, { min?: number; schema?: SchemaNode }> };
};

// The fixed / pattern value at `path` below `node`, looking also into the slices of the
// elements on the way — but only when exactly one slice is required there (min >= 1):
// then every item has it, and the value is not a guess.
function valueThroughRequiredSlices(node: SchemaNode, path: string[]): unknown {
  const [head, ...rest] = path;
  if (head === undefined) return (node.pattern ?? node.fixed)?.value;
  const child = node.elements?.[head];
  if (!child) return undefined;
  const direct = valueThroughRequiredSlices(child, rest);
  if (direct !== undefined) return direct;
  const required = Object.values(child.slicing?.slices ?? {})
    .filter((slice) => (slice.min ?? 0) >= 1 && slice.schema)
    .map((slice) => slice.schema as SchemaNode);
  if (required.length !== 1) return undefined;
  return valueThroughRequiredSlices(required[0] as SchemaNode, rest);
}

// The value at `path` inside a fixed / pattern value the slice states as a whole
// (`fixedContactPoint: { use: 'home' }`, discriminator `use`), in the shape of a match:
// a list on the way is kept as a list. `undefined` when the value says nothing there, or
// when a list on the way has more than one item — which of them is meant is a guess.
function valueWithin(value: unknown, path: string[]): unknown {
  const [head, ...rest] = path;
  if (head === undefined) return value === null ? undefined : value;
  if (Array.isArray(value)) {
    if (value.length !== 1) return undefined;
    const inner = valueWithin(value[0], path);
    return inner === undefined ? undefined : [inner];
  }
  if (value === null || typeof value !== 'object') return undefined;
  const inner = valueWithin((value as Record<string, unknown>)[head], rest);
  return inner === undefined ? undefined : { [head]: inner };
}

// Deep merge of match fragments: two discriminators may lead into one object.
function mergeInto(target: Record<string, unknown>, source: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(source)) {
    const existing = target[key];
    if (
      existing !== null &&
      typeof existing === 'object' &&
      !Array.isArray(existing) &&
      value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value)
    ) {
      mergeInto(existing as Record<string, unknown>, value as Record<string, unknown>);
    } else if (
      Array.isArray(existing) &&
      Array.isArray(value) &&
      existing.length === 1 &&
      value.length === 1 &&
      typeof existing[0] === 'object' &&
      existing[0] !== null &&
      typeof value[0] === 'object' &&
      value[0] !== null
    ) {
      mergeInto(existing[0] as Record<string, unknown>, value[0] as Record<string, unknown>);
    } else {
      target[key] = value;
    }
  }
}

export function buildSliceMatch(
  discriminator: Discriminator[] | undefined,
  sliceSchema: ProcessingObject,
): FHIRValue {
  if (!discriminator || discriminator.length === 0) {
    return {};
  }

  const match: Record<string, unknown> = {};

  for (const entry of discriminator) {
    if (!entry.type || !['pattern', 'value', undefined].includes(entry.type)) {
      continue;
    }

    const path = entry.path.trim();

    if (path === '$this') {
      // Merge pattern or fixed value from slice schema
      const patternOrFixed =
        (sliceSchema.pattern as PatternInfo | undefined) ??
        (sliceSchema.fixed as PatternInfo | undefined);
      // `false` and `0` are values too: only an absent value says nothing.
      if (patternOrFixed && patternOrFixed.value !== undefined && patternOrFixed.value !== null) {
        if (
          typeof patternOrFixed.value === 'object' &&
          patternOrFixed.value !== null &&
          !Array.isArray(patternOrFixed.value)
        ) {
          Object.assign(match, patternOrFixed.value);
        } else if (discriminator.length === 1) {
          // A slice of primitives (`code`, `string` …) by `$this`: an item is in the slice
          // when it IS that value — the match is the value itself, as written.
          return patternOrFixed.value as FHIRValue;
        } else {
          // Next to other discriminators a primitive value has no key to sit under.
          Object.assign(match, { value: patternOrFixed.value });
        }
      }
    } else {
      // Build path to pattern in nested elements
      const pathParts = path.split('.').filter((p: string) => p.trim() !== '');

      // Look for pattern or fixed fields in slice schema
      const patternOrFixedKeys = Object.keys(sliceSchema).filter(
        (k) => k.startsWith('pattern') || k.startsWith('fixed'),
      );
      for (const key of patternOrFixedKeys) {
        const fieldName = key.replace(/^(?:pattern|fixed)/, '').toLowerCase();
        if (pathParts.length === 1 && pathParts[0] === fieldName) {
          match[fieldName] = sliceSchema[key];
        }
      }

      // Also check nested elements for pattern or fixed values
      const basePath: string[] = ['elements'];

      for (const part of pathParts) {
        basePath.push(part);
        if (pathParts.indexOf(part) < pathParts.length - 1) {
          basePath.push('elements');
        }
      }

      // Try both 'pattern' and 'fixed' suffixes
      let found = false;
      for (const suffix of ['pattern', 'fixed']) {
        const currentPath = [...basePath, suffix];

        // Get value from slice schema
        let value: unknown = sliceSchema;
        for (const segment of currentPath) {
          if (value && typeof value === 'object' && !Array.isArray(value)) {
            value = (value as Record<string, unknown>)[segment];
          } else {
            value = undefined;
            break;
          }
        }

        if (value && typeof value === 'object' && 'value' in value) {
          const matchValue = (value as { value?: unknown }).value;
          if (matchValue !== undefined) {
            setAtPath(match, pathParts, matchValue);
            found = true;
            break; // Found a match, no need to check the other suffix
          }
        }
      }

      // The slice may state the value as a whole, on itself: `fixedContactPoint:
      // { use: 'home' }` with the discriminator `use`. What that value holds at the path
      // is what the slice is recognised by.
      if (!found) {
        const whole =
          (sliceSchema.pattern as PatternInfo | undefined) ??
          (sliceSchema.fixed as PatternInfo | undefined);
        const within = valueWithin(whole?.value, pathParts);
        if (within !== undefined) {
          mergeInto(match, within as Record<string, unknown>);
          found = true;
        }
      }

      // The value may sit one level further in: under a required slice of an element on
      // the path. R4 `bp` slices `component` by `code.coding.code`, and states the code
      // as a fixedCode of the slice `coding:SBPCode` (1..1). Every item of the outer
      // slice must have that inner slice, so its value tells the outer slice apart.
      if (!found) {
        const nested = valueThroughRequiredSlices(sliceSchema, pathParts);
        if (nested !== undefined) setAtPath(match, pathParts, nested);
      }
    }
  }

  wrapArrayElements(match, sliceSchema);
  return match as FHIRValue;
}

/**
 * Walk the match object and wrap values in arrays where the corresponding
 * element in sliceSchema has `array: true`.
 *
 * Example: discriminator paths `coding.code` and `coding.system` produce
 * `{ coding: { code: "x", system: "y" } }` but `coding` is an array element,
 * so we need `{ coding: [{ code: "x", system: "y" }] }`.
 */
function wrapArrayElements(match: Record<string, unknown>, schema: ProcessingObject): void {
  const elements = schema.elements as Record<string, ProcessingObject> | undefined;
  if (!elements) return;

  for (const key of Object.keys(match)) {
    const value = match[key];
    const elementDef = elements[key];
    if (!elementDef || !value || typeof value !== 'object' || Array.isArray(value)) continue;

    // Recurse first so nested array elements are wrapped bottom-up
    wrapArrayElements(value as Record<string, unknown>, elementDef);

    if (elementDef.array) {
      match[key] = [value];
    }
  }
}
