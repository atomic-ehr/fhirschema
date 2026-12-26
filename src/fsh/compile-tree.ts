// The working tree: an element by name, slicing, carets, small helpers.

import { isAbsoluteUri } from '../converter/core-url.js';
import { extensionSlicesAsSlicing } from '../converter/extension-slices.js';
import type { Entity, Rule } from './ast.js';
import type { Json, Node, Slice, Slicing } from './compile-types.js';
import { slicesOf } from './compile-types.js';
import type { PathPart } from './paths.js';

// What a schema says about the element at `parts`, the types followed: the element of
// the schema merged with the element of the definition of its type.
// The profile forbids the element (`value[x] 0..0`, `valueQuantity 0..0`) or left its
// choice without this type: an Instance cannot set it (SUSHI: "does not exist").
export function prohibited(owner: Node | undefined, name: string, element: Node): boolean {
  if (!owner) return false;
  const excluded = owner.excluded ?? [];
  if (excluded.includes(name)) return true;
  const choiceOf = element.choiceOf;
  if (!choiceOf) return false;
  if (excluded.includes(choiceOf)) return true;
  const choices = owner.elements?.[choiceOf]?.choices;
  return Array.isArray(choices) && !choices.includes(name);
}

export function elementAt(
  root: Node,
  parts: PathPart[],
  merged: (ref: string, optional?: boolean) => Node | undefined,
): Node | undefined {
  let node: Node | undefined = root;
  for (const part of parts) {
    if (!node) return undefined;
    const ownChild: Node | undefined = node.elements?.[part.name];
    const typeSchema = node.type && !node.elements?.[part.name] ? merged(node.type) : undefined;
    let child: Node | undefined = ownChild ?? typeSchema?.elements?.[part.name];
    if (!child && node.type) child = merged(node.type)?.elements?.[part.name];
    if (!child) return undefined;
    const ref = child.elementReference as { schema?: string; path?: string } | undefined;
    if (ref?.schema && ref.path && !child.elements) {
      let target: Node | undefined = merged(ref.schema);
      for (const name of ref.path.split('.')) target = target?.elements?.[name];
      if (target) child = { ...target, ...child, elements: target.elements };
    }
    if (part.slice) {
      const slice = slicesOf(child)?.[part.slice]?.schema as Node | undefined;
      const url: string | undefined =
        (slice?.url as string | undefined) ??
        (child.type === 'Extension' && isAbsoluteUri(part.slice) ? part.slice : undefined);
      const definition: Node | undefined = url ? merged(url) : undefined;
      if (definition) child = { ...definition, type: 'Extension', url };
      else if (slice) child = { ...child, ...slice, slicing: undefined, array: false };
      else if (child.type === 'Extension') {
        // A sub-extension that is not defined: an Extension with that url.
        child = { ...(merged('Extension') ?? {}), type: 'Extension', url: part.slice };
      }
    }
    if (child.type && !child.elements && part !== parts[parts.length - 1]) {
      const typeDef = merged(child.type);
      if (typeDef) child = { ...typeDef, ...child, elements: typeDef.elements };
    } else if (child.type && child.elements) {
      // What the element restates is laid over its type when the type is there: a path
      // that needs more than was restated asks the type again, and then it is needed.
      const typeDef = merged(child.type, true);
      if (typeDef?.elements)
        child = { ...child, elements: overElements(typeDef.elements, child.elements) };
    }
    node = child;
  }
  return node;
}

export const EXTENSION_SLOTS = new Set(['extension', 'modifierExtension']);

// The compiler works with ordinary slicing; the schemas of the packages write the slices of
// `extension` / `modifierExtension` in their own form (DESIGN.md §3.8). The merged schema
// shares objects with the schemas of the packages: a new tree is built, nothing is changed.
export function asSlicing(node: Node): Node {
  let out = node;
  if (node.elements) {
    const elements: Record<string, Node> = {};
    for (const [name, child] of Object.entries(node.elements)) {
      const element =
        EXTENSION_SLOTS.has(name) && (child as { slices?: unknown }).slices !== undefined
          ? extensionSlicesAsSlicing(child)
          : child;
      elements[name] = asSlicing(element);
    }
    out = { ...out, elements };
  }
  const slicing = out.slicing as Slicing | undefined;
  if (slicing?.slices) {
    const slices: Record<string, Slice> = {};
    for (const [name, slice] of Object.entries(slicing.slices)) {
      slices[name] = slice.schema ? { ...slice, schema: asSlicing(slice.schema) } : slice;
    }
    out = { ...out, slicing: { ...slicing, slices } as Node['slicing'] };
  }
  return out;
}

export const isPrimitiveType = (type: string | undefined): boolean =>
  !!type && /^[a-z]/.test(type) && type !== 'xhtml';

// A profile restates an element of a type in part (`short`, `mustSupport`): each one is
// laid over the type's element, so `type` and the rest stay. Deeper levels are laid over
// the same way when the path walks into them.
function overElements(
  base: Record<string, Node>,
  own: Record<string, Node> = {},
): Record<string, Node> {
  const out: Record<string, Node> = { ...base };
  for (const [name, element] of Object.entries(own)) {
    const under = base[name];
    out[name] =
      under?.elements && element.elements
        ? { ...under, ...element, elements: overElements(under.elements, element.elements) }
        : { ...under, ...element, elements: element.elements ?? under?.elements };
  }
  return out;
}

// `^context[+].type = #element` / `^context[=].expression = "Patient"` on the root.
export function contextCarets(rules: Rule[]): Array<{ type: string; expression: string }> {
  const out: Array<{ type: string; expression: string }> = [];
  for (const r of rules) {
    if (r.constructorName !== 'CaretValueRule' || r.path !== '') continue;
    const m = /^context\[(\d+|\+|=)\]\.(type|expression)$/.exec(r.caretPath ?? '');
    if (!m) continue;
    const at = m[1] === '+' ? out.length : m[1] === '=' ? out.length - 1 : Number(m[1]);
    out[at] ??= { type: 'element', expression: '' };
    const v = r.value as { code?: string } | string;
    (out[at] as Record<string, string>)[m[2] as string] =
      typeof v === 'string' ? v : String(v?.code);
  }
  return out.filter(Boolean);
}

export function caretValue(entity: Entity, caret: string): string | undefined {
  const rule = entity.rules.find(
    (r) => r.constructorName === 'CaretValueRule' && r.path === '' && r.caretPath === caret,
  );
  return typeof rule?.value === 'string' ? rule.value : undefined;
}

// An assigned value over what is there: objects are merged, anything else replaced.
export function mergeValue(existing: unknown, value: unknown): unknown {
  if (isObject(existing) && isObject(value)) return { ...existing, ...value };
  return value;
}

// A value the profile implies, under what the Instance states: the Instance wins.
export function fillIn(existing: unknown, implied: unknown): unknown {
  if (existing === undefined) return structuredClone(implied);
  if (Array.isArray(existing) && Array.isArray(implied)) {
    return existing.length === 0
      ? structuredClone(implied)
      : existing.map((item, i) => (i < implied.length ? fillIn(item, implied[i]) : item));
  }
  if (isObject(existing) && isObject(implied)) {
    const out: Json = { ...existing };
    for (const [k, v] of Object.entries(implied)) out[k] = fillIn(out[k], v);
    return out;
  }
  return existing;
}

// A reference to an Instance that is also contained points into `contained` (`#id`).
export function pointReferencesToContained(json: Json) {
  const contained = (json.contained as Json[] | undefined) ?? [];
  if (contained.length === 0) return;
  const local = new Map(contained.map((c) => [`${c.resourceType}/${c.id}`, `#${c.id}`]));
  const walk = (value: unknown) => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (isObject(value)) {
      if (typeof value.reference === 'string' && local.has(value.reference)) {
        value.reference = local.get(value.reference);
      }
      for (const [k, v] of Object.entries(value)) if (k !== 'contained') walk(v);
    }
  };
  walk(json);
}

export const isObject = (v: unknown): v is Json =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

export const unique = <T>(xs: T[]) => [...new Set(xs)];

export const upperFirst = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export const key = (parts: PathPart[]) =>
  parts.map((p) => `${p.name}${p.choice ? '[x]' : ''}${p.slice ? `[${p.slice}]` : ''}`).join('.');

export const samePath = (a: PathPart[], b: PathPart[]) => key(a) === key(b);

export const samePrefix = (parts: PathPart[], prefix: PathPart[]) =>
  parts.length > prefix.length && samePath(parts.slice(0, prefix.length), prefix);
