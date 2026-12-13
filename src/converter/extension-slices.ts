import type { FHIRSchemaElement } from './types.js';

// `extension` / `modifierExtension` write their slices in a form of their own (DESIGN.md
// §3.8): `slices` keyed by the slice name, each an element with `url`; `required` /
// `excluded` name the slices with min ≥ 1 / max 0; `rules` as stated. This turns that form
// back into ordinary slicing by `url` — what the reverse writes rows from and what the
// validator walks. The element keeps its own `min` / `max` / `array`.
export function extensionSlicesAsSlicing(element: FHIRSchemaElement): FHIRSchemaElement {
  const { slices, rules, required, excluded, ...rest } = element as FHIRSchemaElement & {
    slices: Record<string, FHIRSchemaElement & { url?: string }>;
    rules?: 'open' | 'closed' | 'openAtEnd';
  };
  const requiredSet = new Set(required ?? []);
  const excludedSet = new Set(excluded ?? []);
  const out: Record<string, unknown> = {};
  for (const [name, entry] of Object.entries(slices ?? {})) {
    const { url, min, max, ...schema } = entry as FHIRSchemaElement & { url?: string };
    // A slice that names its extension is an Extension; a slice restated by name only
    // (a profile over a profile) states nothing about its type, and neither does its row.
    const sliceSchema: FHIRSchemaElement =
      url !== undefined ? { type: 'Extension', ...schema } : { ...schema };
    const urlRow = schema.elements?.url as { fixed?: { value?: unknown } } | undefined;
    const statedAsRow = urlRow?.fixed?.value === url;
    // An absolute url is the extension definition, also when a row states it as well: the
    // slice names its profile, and the row (if any) stays a row.
    if (url !== undefined && isAbsolute(url)) {
      sliceSchema.url = url;
    } else if (url !== undefined && !statedAsRow) {
      // A nested extension: its url is the row `url` with `fixedUri`. That `url` is
      // required and single is said by the type Extension, not by the row.
      // The row `url` goes first: rows without `index` keep the order of the keys, and in
      // the source `url` precedes `value[x]`.
      const { url: stated, ...others } = schema.elements ?? {};
      sliceSchema.elements = {
        // What else the row stated (mustSupport) comes back with it.
        url: {
          type: 'uri',
          fixed: { type: 'uri', value: url },
          ...(stated ?? {}),
        } as FHIRSchemaElement,
        ...others,
      };
    }
    if (max !== undefined) sliceSchema.max = max;
    const node: Record<string, unknown> = { schema: sliceSchema };
    // Only what the slice states: min from `required` / `min`, max from `excluded` / `max`.
    // A slice with neither keeps the range of the array, as in FHIR.
    const sliceMin = min ?? (requiredSet.has(name) ? 1 : undefined);
    if (sliceMin !== undefined) node.min = sliceMin;
    if (excludedSet.has(name)) node.max = 0;
    else if (max !== undefined) node.max = max;
    out[name] = node;
  }
  // Names in `required` / `excluded` that are not slices stay where they were.
  const keepRequired = [...requiredSet].filter((n) => !(n in (slices ?? {})));
  const keepExcluded = [...excludedSet].filter((n) => !(n in (slices ?? {})));
  return {
    ...rest,
    ...(keepRequired.length > 0 && { required: keepRequired }),
    ...(keepExcluded.length > 0 && { excluded: keepExcluded }),
    slicing: {
      discriminator: [{ type: 'value', path: 'url' }],
      ...(rules !== undefined && { rules }),
      slices: out,
    },
  } as FHIRSchemaElement;
}

export function isAbsolute(url: string): boolean {
  return /^[a-z][a-z0-9+.-]*:/i.test(url);
}
