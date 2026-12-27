// A primitive and its `_field`: the value, the id and the extensions beside it.

import type { FHIRSchema, FHIRSchemaElement } from '../converter/types.js';
import { checkAbsentSlices } from './arrays.js';
import { effectiveBinding } from './bindings.js';
import type { RuleAddress } from './config.js';
import { matchesUrl } from './config.js';
import { asWalked } from './element-types.js';
import { FS } from './errors.js';
import { collectChain } from './profiles.js';
import type { SchemaStep } from './schema-path.js';
import type { SliceDef, Slicing } from './slicing.js';
import type { Ctx, Derived, SchemaNode } from './state.js';
import {
  activeAddress,
  addIssue,
  addNode,
  addressOf,
  noteElementId,
  noteNotChecked,
  ruleOff,
  typeNode,
} from './state.js';
import { jsTypeOf } from './values.js';
import { walk, walkObject } from './walk.js';

export function valueAt(root: unknown, path: (string | number)[]): unknown {
  let value = root;
  for (const segment of path) {
    if (value === null || typeof value !== 'object') return undefined;
    value = (value as Record<string | number, unknown>)[segment];
  }
  return value;
}

// A `_field` payload is an Element (`id`, `extension[]`): its definition is asked for like
// any type, from the schema the primitive element is written in (`owner`), so its version
// is that of the package. Without a definition only the shape of the payload is checked,
// and the result says so — a notChecked with the reason, at the address of `rule`.
// A node belongs to one schema set (addNode may add origins to it), so each use gets its
// own nodes.
async function elementNodes(
  ctx: Ctx,
  owner: FHIRSchema | undefined,
  rule: RuleAddress,
): Promise<SchemaNode[] | undefined> {
  const element = await ctx.resolve('Element', owner);
  if (!element) {
    noteNotChecked(
      ctx,
      rule,
      'Element is not defined: only the shape of the `_field` payload is checked',
    );
    return undefined;
  }
  const out: SchemaNode[] = [];
  const step: SchemaStep = { step: 'root', schema: element.url ?? 'Element', via: '_field' };
  await collectChain(ctx, element, undefined, out, new Set(), { step });
  return out;
}

// One element of a primitive type as the walk sees it: the value from `field` and the
// id / extensions from `_field`, whichever of the two the JSON has. For a repeating
// element — one pair per position of the two arrays.
export class PrimitivePair {
  constructor(
    readonly value: unknown,
    readonly shadow: unknown,
    readonly hasValue: boolean,
    readonly hasShadow: boolean,
    readonly shadowPath: (string | number)[],
    readonly inArray: boolean,
  ) {}
}

// What an item of an array is matched against a slice by: the value.
export function valueOfItem(item: unknown): unknown {
  return item instanceof PrimitivePair ? (item.hasValue ? item.value : null) : item;
}

// `field` and `_field` of a primitive element, turned into pairs and walked as one
// element (one array of elements when it repeats). Paths stay those of the JSON: a
// value issue is at `field[.i]`, an issue inside the extensions at `_field[.i]…`.
export async function walkPrimitiveField(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  obj: Record<string, unknown>,
  key: string,
  path: (string | number)[],
): Promise<void> {
  const shadowKey = `_${key}`;
  const hasValue = key in obj;
  const hasShadow = shadowKey in obj;
  const value = obj[key];
  const shadow = obj[shadowKey];
  const valuePath = [...path, key];
  const shadowPath = [...path, shadowKey];

  if (!schemaSet.some((o) => o.el.array === true)) {
    const pair = new PrimitivePair(value, shadow, hasValue, hasShadow, shadowPath, false);
    await walk(ctx, schemaSet, pair, valuePath);
    return;
  }

  // A repeating element is two arrays. A property that is not an array gets its own
  // shape error and takes no part in the pairs.
  const self = typeNode(schemaSet);
  const rule = addressOf(ctx, 'primitive-extension', self);
  if (hasValue && !Array.isArray(value)) {
    await walk(ctx, schemaSet, value, valuePath);
    if (hasShadow) await validateShadowPayload(ctx, shadow, shadowPath, rule, self?.owner);
    return;
  }
  const values = hasValue ? (value as unknown[]) : [];
  let shadows: unknown[] = [];
  if (hasShadow) {
    if (Array.isArray(shadow)) shadows = shadow;
    else await validateShadowPayload(ctx, shadow, shadowPath, rule, self?.owner);
  }
  // `[]` is never written: one issue for the element, at the property that is empty
  // (the Java validator reports one too).
  const emptyAt =
    hasValue && values.length === 0
      ? valuePath
      : hasShadow && Array.isArray(shadow) && shadows.length === 0
        ? shadowPath
        : undefined;
  if (emptyAt) {
    addIssue(ctx, {
      code: FS.UNEXPECTED_EMPTY_ARRAY,
      path: emptyAt,
      rule: addressOf(ctx, 'empty', self),
      expected: 'non-empty array',
      got: 0,
    });
  }
  // The number of elements is the number of positions: the longer array counts.
  const count = Math.max(values.length, shadows.length);
  if (count === 0) return;
  const pairs: PrimitivePair[] = [];
  for (let i = 0; i < count; i++) {
    const v = values[i];
    const sh = shadows[i];
    pairs.push(new PrimitivePair(v, sh, v != null, sh != null, [...shadowPath, i], true));
  }
  await walk(ctx, schemaSet, pairs, valuePath);
}

// What a profile says about the `id` and the extensions of a primitive element
// (`Patient.birthDate.extension:style` with max 1, `Patient.birthDate.id` with max 0) is
// written on the element, next to the rules for its value. In JSON those live in `_field`,
// so for the walk of `_field` the element's nodes are reduced to that part: the children
// `id` and `extension`, and whether they are required or prohibited. The rules for the
// value — type, pattern, binding, invariants — stay with the value.
const SHADOW_CHILDREN = ['id', 'extension'] as const;

function shadowPartOf(derived: Derived, el: FHIRSchemaElement): FHIRSchemaElement | null {
  const known = derived.shadowParts.get(el);
  if (known !== undefined) return known;
  const part: FHIRSchemaElement = {};
  for (const name of SHADOW_CHILDREN) {
    const child = el.elements?.[name];
    if (child) part.elements = { ...part.elements, [name]: child };
  }
  const required = el.required?.filter((name) => isShadowChild(name));
  if (required?.length) part.required = required;
  const excluded = el.excluded?.filter((name) => isShadowChild(name));
  if (excluded?.length) part.excluded = excluded;
  const result = part.elements || part.required || part.excluded ? part : null;
  derived.shadowParts.set(el, result);
  return result;
}

function isShadowChild(name: string): boolean {
  return (SHADOW_CHILDREN as readonly string[]).includes(name);
}

// The nodes a `_field` payload is walked with: the Element (`element`) and the `id` /
// `extension` part of every element of the set.
export function shadowSchemas(
  derived: Derived,
  element: SchemaNode[],
  schemaSet: SchemaNode[],
): SchemaNode[] {
  const out: SchemaNode[] = [...element];
  for (const o of schemaSet) {
    const part = shadowPartOf(derived, o.el);
    // The same element, so the same place in the schema: the address of a rule and the
    // path to it are those of the element.
    if (part) addNode(out, { ...o, el: part, def: part });
  }
  return out;
}

// A profile may write rules one level deeper, under the `value` of a primitive element:
// `Questionnaire.item.required.value.extension:requiredExpression` with max 1 (SDC). The
// snapshot does have such a place — the primitive type has `id`, `extension`, `value` —
// but JSON does not: the value is a bare JSON value, and the extensions of the element
// are in `_field`, where the rules written on the element itself apply. Which of the two
// the author meant cannot be told, and the HL7 Java validator applies no such rule (two
// such extensions in `_required` pass). So it is not applied here either, and the result
// lists it as not checked: a slice when the element has a `_field` (or the slice is
// required), `required` / `excluded` always.
export function noteRulesUnderValue(ctx: Ctx, schemaSet: SchemaNode[], pair: PrimitivePair): void {
  for (const o of schemaSet) {
    const value = o.el.elements?.value;
    if (!value) continue;
    for (const name of SHADOW_CHILDREN) {
      const slices = (
        asWalked(ctx.derived, name, value.elements?.[name]) as { slicing?: Slicing } | undefined
      )?.slicing?.slices as Record<string, SliceDef> | undefined;
      for (const [slice, def] of Object.entries(slices ?? {})) {
        if (slice === '@default') continue;
        if (pair.hasShadow || (def.min ?? 0) > 0) {
          noteNotChecked(ctx, addressOf(ctx, 'slicing', o, `value.${name}`, slice));
        }
      }
      if (value.required?.includes(name)) {
        noteNotChecked(ctx, addressOf(ctx, 'required', o, `value.${name}`));
      }
      if (value.excluded?.includes(name)) {
        noteNotChecked(ctx, addressOf(ctx, 'excluded', o, `value.${name}`));
      }
    }
  }
}

// No `_field` at all: nothing to walk, but a required `extension` (or `id`) is missing.
export function checkShadowRequired(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  shadowPath: (string | number)[],
): void {
  for (const name of SHADOW_CHILDREN) {
    const nodes = schemaSet.filter((o) => o.el.required?.includes(name));
    if (nodes.length === 0) continue;
    const rule = activeAddress(ctx, 'required', nodes, name);
    if (rule)
      addIssue(ctx, { code: FS.REQUIRED, path: [...shadowPath, name], rule, expected: name });
  }
}

// The `_field` half of an element: an Element — `id` and `extension[]`.
export async function walkShadow(
  ctx: Ctx,
  pair: PrimitivePair,
  rule: RuleAddress,
  schemaSet: SchemaNode[],
): Promise<void> {
  const payload = pair.shadow;
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    addIssue(ctx, {
      code: FS.INVALID_PRIMITIVE_EXTENSION,
      path: pair.shadowPath,
      rule,
      expected: pair.inArray ? 'Element object or null' : 'Element object',
      got: jsTypeOf(payload),
    });
    return;
  }
  ctx.shadowOf.set(payload, schemaSet);
  // Also when Element has no definition here and the payload is not walked as one.
  noteElementId(ctx, payload, pair.shadowPath);
  const element = await elementNodes(ctx, typeNode(schemaSet)?.owner, rule);
  if (element) {
    await walkObject(
      ctx,
      shadowSchemas(ctx.derived, element, schemaSet),
      payload,
      pair.shadowPath,
      false,
    );
    return;
  }
  await walkOwnShadowRules(ctx, schemaSet, payload as Record<string, unknown>, pair.shadowPath);
}

// Without a definition of Element, what the elements of the set write on `id` / `extension`
// themselves (required, excluded, slices, the type of each) is still checked: on the keys
// of the payload they name. The keys only Element would describe are left as they are —
// elementNodes has said so in notChecked.
async function walkOwnShadowRules(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  payload: Record<string, unknown>,
  path: (string | number)[],
): Promise<void> {
  const parts = shadowSchemas(ctx.derived, [], schemaSet);
  if (parts.length === 0) return;
  const named = new Set<string>();
  for (const o of parts) {
    for (const name of Object.keys(o.el.elements ?? {})) named.add(name);
    for (const name of [...(o.el.required ?? []), ...(o.el.excluded ?? [])]) named.add(name);
  }
  const own = Object.fromEntries(Object.entries(payload).filter(([key]) => named.has(key)));
  if (Object.keys(own).length > 0) {
    await walkObject(ctx, parts, own, path, false);
    return;
  }
  checkShadowRequired(ctx, schemaSet, path);
  await checkAbsentSlices(ctx, parts, {}, path);
}

// Spec-strict rule: a primitive with `binding.strength=required` cannot be
// extension-only. The `_field` may carry id/extension but a code MUST also be
// present. Per chat.fhir.org consensus (Grahame Grieve, Elliot Silver, Lloyd McKenzie):
//   "not if there's a required binding" — Grahame
//   "For a code-type element with a required binding... must be
//    present with one of the specified values" — Elliot
// Reference Java validator emits this even without a tx server.
//
// One case is only a warning, there and here: the element carries a cross-version
// extension (`http://hl7.org/fhir/5.0/StructureDefinition/extension-…`). That is how a
// code of another FHIR version is written where this version has no code for it — the
// code is there, in the extension. Like the Java validator, only the url is looked at.
export async function checkExtensionOnly(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  path: (string | number)[],
  shadow: unknown,
): Promise<void> {
  for (const o of schemaSet) {
    const b = await effectiveBinding(ctx, schemaSet, o);
    if (b?.strength !== 'required' || !b.valueSet) continue;
    const rule = addressOf(ctx, 'binding', o);
    if (ruleOff(ctx, rule)) continue;
    const crossVersion = crossVersionExtensionOf(ctx, shadow);
    addIssue(ctx, {
      code: FS.INVALID_CODE_FOR_BINDING,
      ...(crossVersion === undefined ? {} : { severity: 'warning' as const }),
      path,
      schema: o.source,
      rule,
      expected: b.valueSet,
      got:
        crossVersion === undefined ? 'extension-only' : `cross-version extension ${crossVersion}`,
    });
    return;
  }
}

// What a definition asks of a primitive element that has no value (DESIGN.md §7):
//
//  - `mustHaveValue`: extensions are not enough — fs404, once, whoever states it;
//  - `valueAlternatives`: one of the listed extensions has to be there — fs405, for each
//    list that is not met (two schemas of the set may list different ones).
export function checkValueDemanded(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  path: (string | number)[],
  shadow: unknown,
): void {
  const demanding = schemaSet.filter((o) => o.el.mustHaveValue === true);
  if (demanding.length > 0) {
    const rule = activeAddress(ctx, 'primitive-extension', demanding);
    if (rule) {
      addIssue(ctx, {
        code: FS.VALUE_REQUIRED,
        path,
        schema: demanding[0]?.source,
        rule,
        expected: 'a value',
        got: 'extension-only',
      });
    }
  }
  const extensions = (shadow as { extension?: unknown } | null)?.extension;
  const present = new Set<unknown>(
    Array.isArray(extensions) ? extensions.map((e) => (e as { url?: unknown } | null)?.url) : [],
  );
  for (const o of schemaSet) {
    const alternatives = o.el.valueAlternatives;
    if (!Array.isArray(alternatives) || alternatives.length === 0) continue;
    if (alternatives.some((url) => present.has(url))) continue;
    addIssue(ctx, {
      code: FS.VALUE_ALTERNATIVE_MISSING,
      path,
      schema: o.source,
      rule: addressOf(ctx, 'primitive-extension', o),
      expected: alternatives,
      got: [...present].filter((url): url is string => typeof url === 'string'),
    });
  }
}

// An element of another FHIR version, carried as an extension: an url of
// settings.crossVersionExtensions (as Java, only the url is looked at).
function crossVersionExtensionOf(ctx: Ctx, shadow: unknown): string | undefined {
  const extensions = (shadow as { extension?: unknown } | null)?.extension;
  if (!Array.isArray(extensions)) return undefined;
  for (const extension of extensions) {
    const url = (extension as { url?: unknown } | null)?.url;
    if (typeof url === 'string' && matchesUrl(ctx.config.crossVersionExtensions, url)) return url;
  }
  return undefined;
}

// The `_field` of a repeating primitive that could not be paired with `field` (one of the
// two properties is not an array): its shape, and the Element in each item.
async function validateShadowPayload(
  ctx: Ctx,
  payload: unknown,
  path: (string | number)[],
  rule: RuleAddress,
  owner: FHIRSchema | undefined,
): Promise<void> {
  if (!Array.isArray(payload)) {
    addIssue(ctx, {
      code: FS.INVALID_PRIMITIVE_EXTENSION,
      path,
      rule,
      expected: 'array of Element|null',
      got: jsTypeOf(payload),
    });
    return;
  }
  for (let i = 0; i < payload.length; i++) {
    const item = payload[i];
    if (item === null) continue;
    if (typeof item !== 'object' || Array.isArray(item)) {
      addIssue(ctx, {
        code: FS.INVALID_PRIMITIVE_EXTENSION,
        path: [...path, i],
        rule,
        expected: 'Element object or null',
        got: jsTypeOf(item),
      });
      continue;
    }
    const element = await elementNodes(ctx, owner, rule);
    if (element) await walkObject(ctx, element, item, [...path, i], false);
  }
}
