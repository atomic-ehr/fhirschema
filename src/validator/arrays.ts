// The items of an array: each against its slice, and the slices that are absent.

import { isAbsoluteUri } from '../converter/core-url.js';
import type { FHIRSchemaElement } from '../converter/types.js';
import {
  asWalked,
  collectStrings,
  findChildSchemas,
  resolveElementReferences,
} from './element-types.js';
import { FS } from './errors.js';
import { valueAt, valueOfItem } from './primitive-fields.js';
import type { SliceDef } from './slicing.js';
import {
  classifyItem,
  isRecognisable,
  mergeSlicing,
  reportSliceWithoutUrl,
  withSliceSchemas,
} from './slicing.js';
import type { Ctx, SchemaNode } from './state.js';
import { addIssue, addressOf, noteNotChecked } from './state.js';
import { walk } from './walk.js';

export async function walkArrayItems(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  arr: unknown[],
  path: (string | number)[],
): Promise<void> {
  // Item-level schemaSet: strip `array` and the slicing block (slicing applies
  // at the array level, not per item).
  const itemSchemas = schemaSet.map((o) => ({
    ...o,
    el: stripArrayAndSlicing(o.el),
  }));

  const slicing = await mergeSlicing(ctx, schemaSet);
  const lastKey = [...path].reverse().find((segment) => typeof segment === 'string');
  const ofExtensions =
    lastKey === 'extension' ||
    lastKey === 'modifierExtension' ||
    schemaSet.some((o) => o.el.type === 'Extension');

  if (!slicing) {
    for (let i = 0; i < arr.length; i++) {
      await walk(ctx, itemSchemas, arr[i], [...path, i]);
    }
    return;
  }

  const counts = new Map<string, number>();
  const sliceOrder = Object.keys(slicing.slices ?? {});
  for (const name of sliceOrder) counts.set(name, 0);
  let maxIdx = -1; // highest slice-declaration index seen so far (for ordered)
  let sawUnmatched = false; // for openAtEnd: matched-after-unmatched → fs904
  const defaultSlice = (slicing.slices as Record<string, SliceDef> | undefined)?.['@default'];

  // Slices the validator cannot tell apart: no match could be computed (the discriminator
  // is of type `exists`, of type `profile` on anything but a resource, goes through
  // `resolve()`, or is not stated anywhere in the chain), or the slice is told apart by
  // a value set (`toldApartByBinding`). No item is ever counted for such a slice, so its cardinality is not
  // checked — reporting "found 0" for it would blame correct data. The result lists it as
  // not checked. With such a slice around, an item that matched nothing may belong to it:
  // the closed-slicing error is not raised either.
  const unrecognisable = new Set<string>();
  for (const [name, def] of Object.entries(slicing.slices ?? {})) {
    if (name !== '@default' && !isRecognisable(def, name, ofExtensions)) {
      unrecognisable.add(name);
      noteNotChecked(ctx, addressOf(ctx, 'slicing', slicing.origins?.get(name), undefined, name));
    }
    if (ofExtensions && name !== '@default') reportSliceWithoutUrl(ctx, def, name, slicing, path);
  }
  // The url of the extension this array is in, when it has a definition: a nested
  // extension with a relative url must be one of its slices (fs1107).
  // Only an Extension is "around": a resource or a datatype with a field `url` (ValueSet.url)
  // defines no sub-extensions.
  const around = ofExtensions ? valueAt(ctx.resource, path.slice(0, -1)) : undefined;
  const aroundIsExtension =
    around !== null &&
    typeof around === 'object' &&
    (ctx.nodesOf.get(around as object) ?? []).some(
      (o) => o.el.type === 'Extension' || (o.owner?.type === 'Extension' && !o.at),
    );
  const aroundUrl =
    aroundIsExtension && typeof (around as { url?: unknown }).url === 'string'
      ? ((around as { url: string }).url as string)
      : undefined;

  // Slices some item may belong to without the validator being able to tell: the item
  // refers to a resource that is not at hand (`isResourceOf`).
  const undecided = new Set<string>();

  for (let i = 0; i < arr.length; i++) {
    const item = arr[i];
    const maybe = new Set<string>();
    const matched = await classifyItem(ctx, valueOfItem(item), slicing, ofExtensions, path, maybe);
    // The item refers to a resource elsewhere: it may belong to these slices. Nothing is
    // said about it, and the minimum of those slices is not checked (below).
    for (const name of maybe) {
      if (!undecided.has(name)) {
        noteNotChecked(ctx, addressOf(ctx, 'slicing', slicing.origins?.get(name), undefined, name));
      }
      undecided.add(name);
    }

    if (matched.length > 1) {
      addIssue(ctx, {
        code: FS.SLICE_NOT_MATCHED,
        path: [...path, i],
        rule: addressOf(ctx, 'slicing', slicing.declaredBy),
        expected: 'one matching slice',
        got: matched,
      });
      await walk(ctx, itemSchemas, item, [...path, i]);
      continue;
    }

    if (matched.length === 0) {
      // `@default` slice (if present) is the fallback schema for items
      // that match no other slice. Its presence also suppresses the
      // closed-rule fs901 error.
      if (defaultSlice) {
        counts.set('@default', (counts.get('@default') ?? 0) + 1);
        await walk(
          ctx,
          withSliceSchemas(itemSchemas, defaultSlice, slicing.origins?.get('@default'), '@default'),
          item,
          [...path, i],
        );
        continue;
      }
      // A nested extension with a relative url no slice names: not defined by the extension
      // around it, whatever the rules say — as Java. Reported instead of fs901.
      const itemUrl = (valueOfItem(item) as { url?: unknown } | null)?.url;
      if (
        aroundUrl !== undefined &&
        isAbsoluteUri(aroundUrl) &&
        typeof itemUrl === 'string' &&
        !isAbsoluteUri(itemUrl) &&
        unrecognisable.size === 0 &&
        maybe.size === 0
      ) {
        addIssue(ctx, {
          code: FS.SUB_EXTENSION_NOT_DEFINED,
          path: [...path, i],
          rule: { rule: 'extension', key: aroundUrl },
          expected: Object.keys(slicing.slices ?? {}).filter((n) => n !== '@default'),
          got: itemUrl,
          message: `Sub-extension url '${itemUrl}' is not defined by the extension ${aroundUrl}`,
        });
        sawUnmatched = true;
        await walk(ctx, itemSchemas, item, [...path, i]);
        continue;
      }
      if (slicing.rules === 'closed' && unrecognisable.size === 0 && maybe.size === 0) {
        addIssue(ctx, {
          code: FS.SLICE_NOT_MATCHED,
          path: [...path, i],
          rule: addressOf(ctx, 'slicing', slicing.declaredBy),
          expected: Object.keys(slicing.slices ?? {}),
        });
      }
      // open / openAtEnd without @default: validate against base element only.
      sawUnmatched = true;
      await walk(ctx, itemSchemas, item, [...path, i]);
      continue;
    }

    // Exactly one slice — validate item with the slice schema on top.
    const name = matched[0] as string;
    counts.set(name, (counts.get(name) ?? 0) + 1);
    const slice = (slicing.slices as Record<string, SliceDef>)[name];
    const origin = slicing.origins?.get(name);
    const sliceRule = addressOf(ctx, 'slicing', origin, undefined, name);

    // openAtEnd: a matched item appearing AFTER any unmatched one → fs904.
    if (slicing.rules === 'openAtEnd' && sawUnmatched) {
      addIssue(ctx, {
        code: FS.UNMATCHED_NOT_AT_END,
        path: [...path, i],
        rule: sliceRule,
        expected: 'matched items before unmatched',
      });
    }

    // Ordered slicing (fs903): slice index must be non-decreasing across
    // matched items. Slices A,B,C declared in that order → data may run
    // [A, A, B, C] but not [B, A].
    if (slicing.ordered === true) {
      const idx = sliceOrder.indexOf(name);
      if (idx < maxIdx) {
        addIssue(ctx, {
          code: FS.SLICE_OUT_OF_ORDER,
          path: [...path, i],
          rule: sliceRule,
          expected: { sliceOrder, after: sliceOrder[maxIdx] },
          got: name,
        });
      } else {
        maxIdx = idx;
      }
    }

    await walk(ctx, withSliceSchemas(itemSchemas, slice, origin, name), item, [...path, i]);
  }

  // Per-slice cardinality
  for (const [name, slice] of Object.entries(slicing.slices ?? {})) {
    if (unrecognisable.has(name)) continue;
    const count = counts.get(name) ?? 0;
    const origin = slicing.origins?.get(name);
    // An item that could not be placed may be the one that is missing; the items that
    // were placed still count against the maximum.
    if (typeof slice.min === 'number' && count < slice.min && !undecided.has(name)) {
      addIssue(ctx, {
        code: FS.SLICE_CARDINALITY,
        path,
        rule: addressOf(ctx, 'slicing', slice.minBy ?? origin, undefined, name),
        expected: { slice: name, min: slice.min },
        got: count,
      });
    }
    if (typeof slice.max === 'number' && count > slice.max) {
      addIssue(ctx, {
        code: FS.SLICE_CARDINALITY,
        path,
        rule: addressOf(ctx, 'slicing', slice.maxBy ?? origin, undefined, name),
        expected: { slice: name, max: slice.max },
        got: count,
      });
    }
  }
}

// A slice that needs at least one item, on an element that is not in the data at all.
// With the array present the items are counted in walkArrayItems; with no array there is
// nothing to count and nothing to recognise — every such slice is short of its minimum,
// whatever it is told apart by. The element itself may be optional: the slice is required
// of the object that is there (`Observation.code.coding:loinc` of a `code` that is present),
// not of a parent that is absent. Reported where the array would be, like the count.
export async function checkAbsentSlices(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  obj: Record<string, unknown>,
  path: (string | number)[],
): Promise<void> {
  const done = new Set<string>();
  let excluded: Set<string> | undefined;
  for (const o of schemaSet) {
    for (const [key, child] of Object.entries(o.el.elements ?? {})) {
      if (done.has(key) || key in obj || `_${key}` in obj) continue;
      // `extension` / `modifierExtension` write their slices as `slices` (DESIGN.md §3.8).
      if (!(asWalked(ctx.derived, key, child) as { slicing?: unknown } | undefined)?.slicing)
        continue;
      // A variant of a choice is absent whenever another variant is chosen.
      if (typeof child.choiceOf === 'string') continue;
      done.add(key);
      // An element a profile forbids has no slices to fill.
      excluded ??= collectStrings(schemaSet, (node) => node.el.excluded);
      if (excluded.has(key)) continue;
      const nodes = await resolveElementReferences(
        ctx,
        await findChildSchemas(ctx, schemaSet, key),
      );
      const slicing = await mergeSlicing(ctx, nodes);
      // A slice that names no extension is a fault of the profile, data or no data (fs1106).
      if (slicing && (key === 'extension' || key === 'modifierExtension')) {
        for (const [name, slice] of Object.entries(slicing.slices ?? {})) {
          if (name !== '@default') reportSliceWithoutUrl(ctx, slice, name, slicing, [...path, key]);
        }
      }
      for (const [name, slice] of Object.entries(slicing?.slices ?? {})) {
        if (name === '@default' || typeof slice.min !== 'number' || slice.min < 1) continue;
        addIssue(ctx, {
          code: FS.SLICE_CARDINALITY,
          path: [...path, key],
          rule: addressOf(
            ctx,
            'slicing',
            slice.minBy ?? slicing?.origins?.get(name),
            undefined,
            name,
          ),
          expected: { slice: name, min: slice.min },
          got: 0,
        });
      }
    }
  }
}

export function withSliceSchema(
  schemaSet: SchemaNode[],
  schema: FHIRSchemaElement | undefined,
  origin: SchemaNode | undefined,
  name: string,
): SchemaNode[] {
  if (!schema) return schemaSet;
  return [
    ...schemaSet,
    {
      el: stripArrayAndSlicing(schema),
      def: schema,
      origins: [{ parent: origin, step: { step: 'slice', name } }],
      owner: origin?.owner,
      source: origin?.source,
      // Rules inside a slice are addressed `<element>:<slice>…`.
      declared: origin?.declared,
      at: origin?.declared === undefined ? undefined : `${origin.at ?? ''}:${name}`,
    },
  ];
}

export function stripArrayAndSlicing(el: FHIRSchemaElement): FHIRSchemaElement {
  if (!el.array && !(el as unknown as { slicing?: unknown }).slicing) return el;
  const { array: _a, ...rest } = el;
  delete (rest as { slicing?: unknown }).slicing;
  return rest as FHIRSchemaElement;
}
