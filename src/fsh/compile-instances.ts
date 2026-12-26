// Instance: a resource from its rules and from what its profile fixes.

import { basesOfSync } from '../converter/bases.js';
import type { FHIRSchema } from '../converter/types.js';
import type { Entity, Rule } from './ast.js';
import { sliceName } from './compile-elements.js';
import type { Compilation } from './compile-state.js';
import {
  elementAt,
  fillIn,
  isObject,
  isPrimitiveType,
  mergeValue,
  pointReferencesToContained,
  prohibited,
} from './compile-tree.js';
import type { Json, Node, Slice } from './compile-types.js';
import { slicesOf } from './compile-types.js';
import type { PathPart } from './paths.js';
import { splitPath } from './paths.js';
import { fhirValue } from './values.js';

// --- instances ------------------------------------------------------------------------
export function resourceTypeOf(run: Compilation, instance: Entity): string | undefined {
  const of = instance.instanceOf ? run.schemaOf(instance.instanceOf) : undefined;
  return of?.type;
}

export function buildInstance(run: Compilation, entity: Entity): Json {
  const done = run.builtInstances.get(entity);
  if (done) return done;
  if (run.building.has(entity)) {
    run.error(`${entity.name}: circular Instance`, entity);
    return {};
  }
  run.building.add(entity);
  const of = entity.instanceOf ? run.schemaOf(entity.instanceOf) : undefined;
  const root = entity.instanceOf ? run.filled(entity.instanceOf) : undefined;
  const json: Json = {};
  if (!of) {
    const own = run.whyNotGiven(entity.instanceOf ?? '');
    run.error(
      own
        ? `InstanceOf ${entity.instanceOf} cannot be built on: ${own}`
        : `InstanceOf ${entity.instanceOf} is not found`,
      entity,
    );
  } else if (!root) {
    run.error(
      `InstanceOf ${entity.instanceOf} cannot be built on: ${run.why(entity.instanceOf ?? '')}`,
      entity,
    );
  } else {
    const isResource = of.kind === 'resource';
    if (isResource) {
      json.resourceType = of.type;
      json.id = entity.id ?? entity.name;
      if (of.derivation === 'constraint') json.meta = { profile: [of.url] };
      // SUSHI gives a definition its canonical url when the resource has one.
      if (entity.usage === 'Definition' && root.elements?.url && run.options.canonical) {
        json.url = `${run.options.canonical}/${of.type}/${json.id}`;
      }
    }
    const state: InstanceState = { root, last: new Map(), slices: new WeakMap() };
    preloadSlices(json, root, state, namedSlices(entity.rules));
    for (const rule of entity.rules) {
      if (rule.constructorName !== 'AssignmentRule') {
        if (rule.constructorName !== 'CaretValueRule') {
          run.warn(`${rule.constructorName} in an Instance is ignored`, rule);
        }
        continue;
      }
      assign(run, json, splitPath(rule.path), rule, state);
    }
    implied(run, json, root, state);
    pointReferencesToContained(json);
  }
  run.building.delete(entity);
  run.builtInstances.set(entity, json);
  return json;
}

interface InstanceState {
  root: Node;
  // `[+]` / `[=]`: the last index used under a path.
  last: Map<string, number>;
  // Which items of an array were put there for which slice.
  slices: WeakMap<unknown[], Map<string, number[]>>;
}

function assign(run: Compilation, json: Json, path: PathPart[], rule: Rule, state: InstanceState) {
  const parts = path.map((p) => ({ ...p }));
  let cursor: Json = json;
  let prefix = '';
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i] as PathPart;
    if (part.slice) part.slice = instanceSlice(run, state.root, parts.slice(0, i), part);
    const isLast = i === parts.length - 1;
    const element = elementAt(state.root, parts.slice(0, i + 1), run.filled);
    const owner = i ? elementAt(state.root, parts.slice(0, i), run.filled) : state.root;
    if (!element || prohibited(owner, part.name, element)) {
      run.error(run.missing(rule.path, element ? undefined : owner), rule);
      return;
    }
    const isArray = element.array || part.index !== undefined || part.slice !== undefined;
    // An element its owner only restates is said to repeat by the type of the owner: with
    // a type that cannot be used that is not known, and the rule that sets it is told.
    if (!isArray && element.array === undefined && owner?.type && run.unusable.has(owner.type)) {
      run.error(run.missing(rule.path, owner), rule);
      return;
    }
    const value = isLast ? instanceValue(run, rule, element.type, element) : undefined;
    if (isLast && value === undefined) return;
    // Under a primitive (`supportedProfile[0].extension`) the children live in `_name`.
    const primitive = !isLast && isPrimitiveType(element.type);
    const name = primitive ? `_${part.name}` : part.name;
    if (!isArray) {
      if (isLast) cursor[name] = mergeValue(cursor[name], value);
      else {
        if (!isObject(cursor[name])) cursor[name] = {};
        cursor = cursor[name] as Json;
      }
      prefix += `.${name}`;
      continue;
    }
    if (!Array.isArray(cursor[name])) {
      cursor[name] = cursor[name] === undefined ? [] : [cursor[name]];
    }
    const list = cursor[name] as unknown[];
    const arrayPath = `${prefix}.${part.name}`;
    let index: number;
    if (part.slice) {
      let bySlice = state.slices.get(list);
      if (!bySlice) {
        bySlice = new Map();
        state.slices.set(list, bySlice);
      }
      const items = bySlice.get(part.slice) ?? [];
      bySlice.set(part.slice, items);
      // `[+]` / `[=]` count from the last index the rules used, not from the items
      // preloaded for the slice (SUSHI resolves soft indexing before preloading).
      const sliceKey = `${prefix}.${part.name}[${part.slice}]`;
      const lastNth = state.last.get(sliceKey);
      const nth =
        typeof part.index === 'number'
          ? part.index
          : part.index === '+'
            ? (lastNth ?? -1) + 1
            : (lastNth ?? 0);
      state.last.set(sliceKey, nth);
      let at = items[nth];
      if (at === undefined) {
        at = list.length;
        const slice = slicesOf(element)?.[part.slice];
        list.push(
          slice ? sliceItem(slice.schema as Node, slice) : newSliceItem(element, part.slice),
        );
        items[nth] = at;
      }
      index = at;
    } else {
      const last = state.last.get(arrayPath);
      index =
        part.index === '+'
          ? (last ?? -1) + 1
          : part.index === '='
            ? (last ?? 0)
            : (part.index ?? 0);
    }
    state.last.set(arrayPath, index);
    if (primitive) for (let k = 0; k < index; k++) list[k] ??= null;
    if (isLast) list[index] = mergeValue(list[index], value);
    else {
      if (!isObject(list[index])) list[index] = {};
      cursor = list[index] as Json;
    }
    prefix = `${arrayPath}[${index}]`;
  }
}

// The slice a rule of an Instance names: by slice name, or an extension by its name, id,
// alias or url (`extension[USCoreRace]`, `extension[condition-assertedDate]`) — the slice
// of the profile with that url, or the url itself for an extension the profile lacks.
function instanceSlice(run: Compilation, root: Node, before: PathPart[], part: PathPart): string {
  const name = part.slice as string;
  const sliced = elementAt(root, [...before, { ...part, slice: undefined }], run.filled);
  if (!sliced || slicesOf(sliced)?.[name]) return name;
  const found = sliceName(run, sliced, undefined, name);
  if (found !== name || sliced.type !== 'Extension') return found;
  const ref = run.aliases.get(name) ?? name;
  return run.byName.get(ref)?.url ?? run.schemaOf(ref)?.url ?? ref;
}

function newSliceItem(element: Node, sliceName: string): Json {
  if (element.type === 'Extension') {
    const url = (element.url as string | undefined) ?? sliceName;
    return { url };
  }
  return {};
}

// A new item of a slice: what tells it apart (the url of an extension, the match).
function sliceItem(schema: Node, _slice?: Slice): Json {
  const url = schema.url ?? schema.elements?.url?.fixed?.value;
  if (url !== undefined) return { url };
  const own = (schema.fixed ?? schema.pattern)?.value;
  return isObject(own) ? (structuredClone(own) as Json) : {};
}

// A fixed or pattern value somewhere in the schema: an item of it is not empty.
function hasValues(schema: Node | undefined): boolean {
  if (!schema) return false;
  if (schema.fixed || schema.pattern || schema.url) return true;
  return Object.values(schema.elements ?? {}).some((e) => hasValues(e as Node));
}

// How many items of each top-level slice the rules of an Instance name
// (`component[gene-studied][1]` → 2), as SUSHI counts them (determineKnownSlices).
function namedSlices(rules: Rule[]): Map<string, number> {
  const counts = new Map<string, number>();
  const last = new Map<string, number>();
  for (const rule of rules) {
    if (rule.constructorName !== 'AssignmentRule' || !rule.path) continue;
    const first = splitPath(rule.path)[0];
    if (!first?.slice) continue;
    const key = `${first.name}[${first.slice}]`;
    const before = last.get(key) ?? -1;
    const index =
      first.index === '+'
        ? before + 1
        : first.index === '='
          ? Math.max(before, 0)
          : (first.index ?? 0);
    last.set(key, index);
    counts.set(key, Math.max(index + 1, counts.get(key) ?? 0));
  }
  return counts;
}

// Slice items take the first places of the top-level arrays, in the order of the slices,
// before any rule of the Instance — the default of SUSHI (no manualSliceOrdering): the
// required ones, and the ones the rules name when the slice has values of its own (a
// pattern code). A rule on `component[diastolic]` then fills the second item, and
// `component.code = …` before `component[gene-studied]…` lands in that slice's item.
function preloadSlices(json: Json, root: Node, state: InstanceState, named: Map<string, number>) {
  const order = [...named.keys()];
  for (const [name, element] of Object.entries(root.elements ?? {})) {
    const slices = slicesOf(element);
    if (!slices) continue;
    const list: unknown[] = [];
    const bySlice = new Map<string, number[]>();
    const wanted = (sliceName: string, slice: Slice) =>
      Math.max(
        slice.min ?? 0,
        hasValues(slice.schema as Node) ? (named.get(`${name}[${sliceName}]`) ?? 0) : 0,
      );
    // Required slices first, in the order of the slices; then the named ones in the
    // order the rules first name them (SUSHI sorts the implied paths so).
    const rank = (sliceName: string, slice: Slice) =>
      (slice.min ?? 0) > 0 ? -1 : order.indexOf(`${name}[${sliceName}]`);
    const entries = Object.entries(slices)
      .map(([n, sl], i) => ({ n, sl, i, r: rank(n, sl) }))
      .sort((a, b) => a.r - b.r || a.i - b.i);
    for (const { n: sliceName, sl: slice } of entries) {
      const items: number[] = [];
      const count = wanted(sliceName, slice);
      for (let i = 0; i < count; i++) {
        items.push(list.length);
        list.push(sliceItem(slice.schema as Node, slice));
      }
      if (items.length) bySlice.set(sliceName, items);
    }
    if (list.length === 0) continue;
    json[name] = list;
    state.slices.set(list, bySlice);
  }
}

function instanceValue(
  run: Compilation,
  rule: Rule,
  type: string | undefined,
  element?: Node,
): unknown {
  // An Instance named `39252` parses as a number: SUSHI looks it up by the raw text.
  // The parser does not mark it as an Instance then; a resource element says it is one.
  const raw = String(rule.rawValue ?? rule.value);
  const instanceName =
    rule.isInstance ||
    (type &&
      isResourceType(run, type) &&
      typeof rule.value !== 'object' &&
      run.instanceByName.has(raw))
      ? raw
      : undefined;
  if (instanceName !== undefined) {
    const target = run.instanceByName.get(instanceName);
    if (!target) {
      run.error(`Instance ${instanceName} is not found`, rule);
      return undefined;
    }
    const built = structuredClone(buildInstance(run, target));
    if (resourceTypeOf(run, target) && type && !isResourceType(run, type)) {
      delete built.resourceType;
      delete built.id;
    }
    return built;
  }
  const value = fhirValue(rule.value, type, run.names);
  const target = referencedInstance(run, rule.value);
  // An Instance whose type is not found has its own error: its type is not judged here.
  const targetType = target ? resourceTypeOf(run, target) : undefined;
  if (targetType && element?.refers?.length) {
    const allowed = element.refers.some((r) => {
      const of = r.profile ? run.schemaOf(r.profile) : undefined;
      return of?.type === undefined || of.type === targetType || basedOn(run, targetType, of);
    });
    if (!allowed) {
      run.error(
        `The type "Reference(${targetType})" does not match any of the allowed types: ${element.refers.map((r) => `Reference(${r.profile})`).join(', ')}`,
        rule,
      );
      return undefined;
    }
  }
  return value;
}

function referencedInstance(run: Compilation, value: unknown): Entity | undefined {
  if (value === null || typeof value !== 'object' || value.constructor?.name !== 'FshReference') {
    return undefined;
  }
  return run.instanceByName.get(String((value as Json).reference));
}

// A schema and the schemas it is based on, the nearest first, and how the walk ended.
const basesOfSchema = (run: Compilation, schema: FHIRSchema) =>
  basesOfSync(schema, { baseOf: (s) => s.base, resolve: (base, from) => run.schemaOf(base, from) });

const isResourceType = (run: Compilation, type: string) => run.schemaOf(type)?.kind === 'resource';

// An abstract type as a target (`Reference(Resource)`) allows the types based on it. It
// refuses only what is told: the target is not abstract, or the bases of the type were
// walked to the one that has no base and the target is not among them. A type without a
// definition, a base that is not found, bases in a circle: not told, not refused.
function basedOn(run: Compilation, type: string, target: FHIRSchema): boolean {
  const definition = target.derivation === 'constraint' ? run.schemaOf(target.type) : target;
  if (definition && definition.abstract !== true) return false;
  const resource = run.schemaOf(type);
  if (!resource) return true;
  const { chain, end } = basesOfSchema(run, resource);
  return chain.some((s) => s.type === target.type) || end !== 'root';
}

// What the profile fixes on the elements the Instance has, or must have: SUSHI fills
// these in by itself (`setImpliedPropertiesOnInstance`).
function implied(run: Compilation, json: Json, node: Node, state: InstanceState) {
  for (const [name, element] of Object.entries(node.elements ?? {})) {
    const required = node.required?.includes(name);
    const assigned = (element.fixed ?? element.pattern)?.value;
    // A slice or a profile restates an element without `array`: the type still says it.
    // Asked only where the answer is used: an element nothing is filled in needs no type,
    // nor does one a rule already made a list of.
    const isArray = () =>
      element.array ??
      (Array.isArray(json[name]) ||
        (node.type ? run.filled(node.type)?.elements?.[name]?.array : undefined));
    if (assigned !== undefined && (required || json[name] !== undefined)) {
      if (isArray()) {
        json[name] = json[name] ?? [];
        const list = json[name] as unknown[];
        if (list.length === 0) list.push(structuredClone(assigned));
        else for (let i = 0; i < list.length; i++) list[i] = fillIn(list[i], assigned);
      } else json[name] = fillIn(json[name], assigned);
    }
    const slices = slicesOf(element);
    if (slices) {
      json[name] = json[name] ?? [];
      const list = json[name] as unknown[];
      const bySlice = state.slices.get(list) ?? new Map<string, number[]>();
      state.slices.set(list, bySlice);
      for (const [sliceName, slice] of Object.entries(slices)) {
        const items = bySlice.get(sliceName) ?? [];
        const schema = slice.schema as Node;
        while (items.length < (slice.min ?? 0)) {
          const item = sliceItem(schema, slice);
          items.push(list.length);
          list.push(item);
        }
        bySlice.set(sliceName, items);
        const own = (schema.fixed ?? schema.pattern)?.value;
        for (const at of items) {
          if (own !== undefined) list[at] = fillIn(list[at], own);
          const item = list[at] as Json;
          const inner = schema.url ? run.merged(String(schema.url)) : schema;
          if (inner) implied(run, item, inner, state);
        }
      }
      if (list.length === 0) delete json[name];
    }
    if (json[name] === undefined && required && element.elements) {
      // A required element the profile says something inside: SUSHI makes it.
      const made: Json = {};
      implied(run, made, element, state);
      if (Object.keys(made).length) json[name] = isArray() ? [made] : made;
    }
    const value = json[name];
    if (value && typeof value === 'object' && element.elements) {
      for (const item of Array.isArray(value) ? value : [value]) {
        if (item && typeof item === 'object') implied(run, item as Json, element, state);
      }
    }
  }
}
