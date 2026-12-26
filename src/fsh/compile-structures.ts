// Profile, Extension, Logical, Resource: a definition from its rules.

import { MAX_BASES } from '../converter/bases.js';
import { coreNameOf } from '../converter/core-url.js';
import { translate } from '../converter/index.js';
import type { FHIRSchema, FHIRValue } from '../converter/types.js';
import type { Entity, Rule } from './ast.js';
import { finishCards, finishSlices, nodeAt, setCard, singleVariant } from './compile-elements.js';
import type { Compilation } from './compile-state.js';
import {
  contextCarets,
  elementAt,
  isPrimitiveType,
  key,
  samePath,
  samePrefix,
  unique,
  upperFirst,
} from './compile-tree.js';
import type { Build, Json, Node, Slice, Slicing } from './compile-types.js';
import { DOC_CARETS, ownNode } from './compile-types.js';
import { toDifferential } from './differential.js';
import type { PathPart } from './paths.js';
import { splitPath } from './paths.js';
import { fhirValue, plainValue } from './values.js';

// --- structures -------------------------------------------------------------------------
export function compileStructure(run: Compilation, entity: Entity): FHIRSchema | undefined {
  // Asked while it is being compiled: no schema yet. A Parent that asks says so.
  if (run.compiled.has(entity)) return run.compiled.get(entity);
  run.inProgress.add(entity);
  run.compiled.set(entity, undefined);
  try {
    const tree = buildStructure(run, entity);
    if (!tree) return undefined;
    // The parent tells which names are choices (`value` is `value[x]`) and variants.
    const parentRef =
      entity.parent ?? (entity.constructorName === 'Extension' ? 'Extension' : undefined);
    const baseRoot = parentRef ? run.merged(parentRef) : undefined;
    const sd = toDifferential(tree, {
      fhirVersion: run.options.fhirVersion,
      baseAt: (path) => (baseRoot ? elementAt(baseRoot, splitPath(path), run.merged) : undefined),
    });
    let schema: FHIRSchema;
    try {
      schema = translate(sd as never);
    } catch (e) {
      run.error(`${entity.name}: ${(e as Error).message}`, entity);
      return undefined;
    }
    run.written.set(entity, sd);
    run.compiled.set(entity, schema);
    return schema;
  } finally {
    run.inProgress.delete(entity);
  }
}

function buildStructure(run: Compilation, entity: Entity): FHIRSchema | undefined {
  const isExtension = entity.constructorName === 'Extension';
  const parentRef = entity.parent ?? (isExtension ? 'Extension' : undefined);
  if (!parentRef) {
    run.error(`${entity.name}: no Parent`, entity);
    return undefined;
  }
  const parent = run.schemaOf(parentRef);
  const baseRoot = run.merged(parentRef);
  if (!parent) {
    const own = run.whyNotGiven(parentRef);
    run.error(
      own
        ? `${entity.name}: Parent ${parentRef} cannot be built on: ${own}`
        : `${entity.name}: Parent ${parentRef} is not found`,
      entity,
    );
    return undefined;
  }
  if (!baseRoot) {
    run.error(
      `${entity.name}: Parent ${parentRef} cannot be built on: ${run.why(parentRef)}`,
      entity,
    );
    return undefined;
  }
  const url = run.urlOf(entity.name);
  if (entity.constructorName === 'Logical' || entity.constructorName === 'Resource') {
    return buildDefinition(run, entity, parent, url);
  }
  const schema: FHIRSchema = {
    name: entity.name,
    type: parent.type,
    kind: parent.kind,
    class: isExtension || parent.class === 'extension' ? 'extension' : 'profile',
    url,
    derivation: 'constraint',
    base: parent.url,
  } as FHIRSchema;
  if (isExtension) {
    const contexts = entity.contexts?.length
      ? entity.contexts.map((c) => ({ type: 'element', expression: c.value }))
      : contextCarets(entity.rules);
    schema.context = (
      contexts.length ? contexts : [{ type: 'element', expression: 'Element' }]
    ) as FHIRSchema['context'];
  }
  const build: Build = {
    root: schema as unknown as Build['root'],
    base: (parts) => elementAt(baseRoot, parts, run.merged),
    cards: new Map(),
    nodes: new Map(),
  };
  if (isExtension) {
    applyExtensionDefaults(run, build, [], url, entity.rules);
  }
  for (const rule of entity.rules) applyRule(run, build, rule);
  finishCards(build);
  finishSlices(build.root);
  return schema;
}

// `Logical:` and `Resource:` define new elements (`* name 1..1 string "Short" "Def"`)
// on top of their parent (Base, DomainResource): a specialization, not a constraint.
function buildDefinition(
  run: Compilation,
  entity: Entity,
  parent: FHIRSchema,
  url: string,
): FHIRSchema {
  const logical = entity.constructorName === 'Logical';
  const schema = {
    name: entity.name,
    type: logical ? url : (entity.id ?? entity.name),
    kind: logical ? 'logical' : 'resource',
    class: logical ? 'logical' : 'resource',
    url,
    derivation: 'specialization',
    base: parent.url,
  } as FHIRSchema;
  const baseRoot = run.merged(entity.parent ?? '') as Node;
  const build: Build = {
    root: schema as unknown as Build['root'],
    base: (parts) => elementAt(baseRoot, parts, run.merged),
    cards: new Map(),
    nodes: new Map(),
  };
  for (const rule of entity.rules) {
    if (rule.constructorName === 'AddElementRule') addElement(run, build, rule);
    else applyRule(run, build, rule);
  }
  finishCards(build);
  finishSlices(build.root);
  return schema;
}

function addElement(run: Compilation, b: Build, rule: Rule) {
  const parts = splitPath(rule.path);
  const last = parts[parts.length - 1];
  if (!last) return;
  let owner: Node = b.root;
  for (const part of parts.slice(0, -1)) {
    const next = owner.elements?.[part.name];
    if (!next) {
      run.error(`The element or path you referenced does not exist: ${rule.path}`, rule);
      return;
    }
    owner = next;
  }
  const types = rule.types ?? [];
  const node: Node = {};
  if (types.length > 1 || last.choice) {
    run.warn(`${rule.path}: a new element of several types is not compiled yet`, rule);
  }
  const first = types[0];
  if (first?.isReference || first?.isCanonical) {
    node.type = first.isReference ? 'Reference' : 'canonical';
    node.refers = types.map((t) => ({ profile: run.urlOf(t.type) })) as Node['refers'];
  } else if (first) {
    node.type = first.type;
  }
  if (rule.short) node.short = rule.short;
  const max = rule.max ?? '1';
  if (max === '*' || Number(max) >= 2) {
    node.array = true;
    if (max !== '*') node.max = Number(max);
    if ((rule.min ?? 0) > 0) node.min = rule.min;
  }
  if ((rule.min ?? 0) > 0) owner.required = unique([...(owner.required ?? []), last.name]);
  owner.elements = { ...(owner.elements ?? {}), [last.name]: node };
}

// An extension states its url and either a value or sub-extensions: SUSHI writes
// `url` fixed, `extension` 0..0 when the value is constrained, `value[x]` 0..0 when
// there are sub-extensions. `prefix` — the path of a sub-extension.
function applyExtensionDefaults(
  run: Compilation,
  b: Build,
  prefix: PathPart[],
  url: string,
  rules: Rule[],
) {
  const here = (p: string) => samePrefix(splitPath(p), prefix);
  const relative = rules
    .filter((r) => here(r.path))
    .map((r) => splitPath(r.path).slice(prefix.length));
  const urlNode = nodeAt(run, b, [...prefix, { name: 'url' }]);
  if (urlNode) urlNode.fixed = { type: 'uri', value: url };
  const touchesValue = relative.some((p) => p[0]?.name.startsWith('value'));
  const hasChildren = rules.some(
    (r) =>
      r.constructorName === 'ContainsRule' &&
      samePath(splitPath(r.path), [...prefix, { name: 'extension' }]),
  );
  if (hasChildren) {
    const value = nodeAt(run, b, [...prefix, { name: 'value', choice: true }]);
    if (value) value.choices = [];
  } else if (touchesValue) {
    setCard(run, b, [...prefix, { name: 'extension' }], undefined, '0');
  }
}

function applyRule(run: Compilation, b: Build, rule: Rule) {
  const parts = splitPath(rule.path);
  switch (rule.constructorName) {
    case 'CardRule':
      // `1..` and `..1` keep the other side of the base (min null, max "").
      setCard(run, b, parts, rule.min ?? undefined, rule.max || undefined, rule);
      return;
    case 'FlagRule': {
      const base = b.base(parts);
      const ms = rule.mustSupport && !base?.mustSupport;
      const su = rule.summary && !base?.isSummary;
      const mo = rule.modifier && !base?.isModifier;
      // A flag the base already has changes nothing: SUSHI writes no row for it.
      if (!ms && !su && !mo) return;
      const node = nodeAt(run, b, parts, rule);
      if (!node) return;
      if (ms) node.mustSupport = true;
      if (su) node.isSummary = true;
      if (mo) node.isModifier = true;
      return;
    }
    case 'OnlyRule':
      applyOnly(run, b, parts, rule);
      return;
    case 'BindingRule': {
      const node = nodeAt(run, b, singleVariant(b, parts), rule);
      if (!node || !rule.valueSet) return;
      node.binding = { strength: rule.strength ?? 'required', valueSet: run.urlOf(rule.valueSet) };
      return;
    }
    case 'AssignmentRule': {
      const node = nodeAt(run, b, parts, rule);
      if (!node) return;
      const type = node.type ?? b.base(parts)?.type;
      const value = fhirValue(rule.value, type, run.names) as FHIRValue;
      if (rule.exactly) node.fixed = { type: type ?? 'string', value };
      else {
        node.pattern = { type: type ?? 'string', value };
        if (!node.type && type) node.type = type;
      }
      return;
    }
    case 'ContainsRule':
      applyContains(run, b, parts, rule);
      return;
    case 'CaretValueRule':
      applyCaret(run, b, parts, rule);
      return;
    case 'ObeysRule': {
      const inv = rule.invariant ? run.invariants.get(rule.invariant) : undefined;
      if (!inv || !rule.invariant) {
        run.error(`Invariant ${rule.invariant} is not found`, rule);
        return;
      }
      const node = parts.length === 0 ? b.root : nodeAt(run, b, parts, rule);
      if (!node) return;
      const constraint = (node.constraint ?? {}) as NonNullable<FHIRSchema['constraint']>;
      // An Invariant may state its fields as rules too (`* expression = "…"`).
      const field = (key: string): unknown =>
        inv.rules.find((r) => r.constructorName === 'AssignmentRule' && r.path === key)?.value;
      const severity = (field('severity') as { code?: string } | undefined)?.code;
      constraint[inv.name] = {
        expression: inv.expression ?? (field('expression') as string | undefined) ?? '',
        human: inv.description ?? (field('human') as string | undefined) ?? '',
        severity: inv.severity?.code ?? severity ?? 'error',
      } as (typeof constraint)[string];
      node.constraint = constraint;
      return;
    }
    default:
      run.warn(`${rule.constructorName} is not compiled yet`, rule);
  }
}

function applyOnly(run: Compilation, b: Build, parts: PathPart[], rule: Rule) {
  const types = rule.types ?? [];
  const last = parts[parts.length - 1];
  if (!last) return;
  if (!onlyFits(run, b, parts, rule, types, last)) return;
  const references = types.filter((t) => t.isReference || t.isCanonical);
  const plain = types.filter((t) => !t.isReference && !t.isCanonical);
  const typeOf = (name: string) => {
    const schema = run.schemaOf(name);
    return {
      type: schema?.type ?? name,
      profile: schema?.derivation === 'constraint' ? schema.url : undefined,
    };
  };
  const decorate = (node: Node, typeName: string, profile?: string) => {
    node.type = typeName;
    if (profile) node.profiles = [{ schema: profile }];
    if (typeName === 'Reference' || typeName === 'canonical') {
      const refs = references.map((t) => ({ profile: run.urlOf(t.type) }));
      if (refs.length) node.refers = refs as Node['refers'];
    }
  };
  const variants = [
    ...plain.map((t) => typeOf(t.type)),
    ...(references.some((t) => t.isReference) ? [{ type: 'Reference', profile: undefined }] : []),
    ...(references.some((t) => t.isCanonical) ? [{ type: 'canonical', profile: undefined }] : []),
  ];
  if (last.choice) {
    const choice = nodeAt(run, b, parts, rule);
    if (!choice) return;
    choice.choices = variants.map((v) => last.name + upperFirst(v.type));
    for (const v of variants) {
      const variantParts = [...parts.slice(0, -1), { name: last.name + upperFirst(v.type) }];
      run.variantByOnly = true;
      const variant = nodeAt(run, b, variantParts, rule);
      run.variantByOnly = false;
      if (variant) decorate(variant, v.type, v.profile);
    }
    return;
  }
  const node = nodeAt(run, b, parts, rule);
  const v = variants[0];
  if (node && v) decorate(node, v.type, v.profile);
}

// An `only` names known types, each one the element of the parent allows: one of its
// types (or a profile or a specialization of it), a reference target its targets allow.
function onlyFits(
  run: Compilation,
  b: Build,
  parts: PathPart[],
  rule: Rule,
  types: NonNullable<Rule['types']>,
  last: PathPart,
): boolean {
  // An element only this profile defines (a sub-extension in place) has no base to fit.
  const base = b.base(parts);
  if (!base) return true;
  // An earlier `only` of this profile has narrowed the element already: the next one
  // must fit what is left, not what the parent allowed.
  const own = ownNode(b.root, parts);
  const variantType = (c: string) =>
    ownNode(b.root, [...parts.slice(0, -1), { name: c }])?.type ??
    b.base([...parts.slice(0, -1), { name: c }])?.type ??
    c.slice(last.name.length).toLowerCase();
  // The types of a choice are told by its variants (`valueString` → string).
  const allowed: string[] = last.choice
    ? (own?.choices ?? base.choices ?? []).map(variantType)
    : (own?.type ?? base.type)
      ? [(own?.type ?? base.type) as string]
      : [];
  const allowedTypes = allowed.join(', ');
  let fits = true;
  for (const t of types) {
    if (!run.byName.has(t.type) && !run.schemaOf(t.type)) {
      if (isPrimitiveType(t.type) && !t.isReference && !t.isCanonical) {
        // Primitive types are not schemas of their own.
        if (!allowed.some((a) => a.toLowerCase() === t.type.toLowerCase())) {
          run.error(
            `The type "${t.type}" does not match any of the allowed types: ${allowedTypes}`,
            rule,
          );
          fits = false;
        }
        continue;
      }
      run.error(`No definition for the type "${t.type}" could be found.`, rule);
      fits = false;
      continue;
    }
    const typeName = t.isReference ? 'Reference' : t.isCanonical ? 'canonical' : undefined;
    if (typeName) {
      // A choice keeps its targets on the variant (`medicationReference`), not on `[x]`.
      const at = last.choice
        ? [...parts.slice(0, -1), { name: last.name + upperFirst(typeName) }]
        : parts;
      const ownAt = last.choice ? ownNode(b.root, at) : own;
      const baseAt = last.choice ? b.base(at) : base;
      const targets = ownAt?.refers?.length ? ownAt.refers : baseAt?.refers;
      const ok =
        allowed.some((a) => a.toLowerCase() === typeName.toLowerCase()) &&
        (!targets?.length || targets.some((r) => isA(run, t.type, r.profile)));
      if (!ok) {
        run.error(
          `The type "${typeName}(${t.type})" does not match any of the allowed types: ${allowedTypes}${targets?.length ? ` (${targets.map((r) => r.profile).join(', ')})` : ''}`,
          rule,
        );
        fits = false;
      }
      continue;
    }
    if (!allowed.some((a) => isA(run, t.type, a))) {
      run.error(
        `The type "${t.type}" does not match any of the allowed types: ${allowedTypes}`,
        rule,
      );
      fits = false;
    }
  }
  return fits;
}

// The type named `ref` is `target` (a type name or a url) or is built on it — a profile
// of it or a specialization, down to Resource / DomainResource / Element: `HumanName` is
// not a Resource. Profiles of this FSH are followed by their Parent, not compiled: a
// profile may name itself (`hasMember only Reference(ThisProfile)`).
function isA(run: Compilation, ref: string, target: string): boolean {
  const name = coreNameOf(target) ?? target;
  let current: string | undefined = ref;
  for (let depth = 0; current && depth < MAX_BASES; depth++) {
    const mine = run.byName.get(current);
    if (mine && run.structures.includes(mine.entity)) {
      if (mine.url === target || mine.entity.name === name) return true;
      current =
        mine.entity.parent ??
        (mine.entity.constructorName === 'Extension' ? 'Extension' : undefined);
      continue;
    }
    const s = run.schemaOf(current);
    if (!s) return false;
    if (s.url === target || s.name === name) return true;
    if (s.derivation !== 'constraint' && s.type?.toLowerCase() === name.toLowerCase()) return true;
    current = s.base;
  }
  return false;
}

function applyContains(run: Compilation, b: Build, parts: PathPart[], rule: Rule) {
  const node = nodeAt(run, b, parts, rule);
  if (!node) return;
  const last = parts[parts.length - 1];
  const isExtension = last?.name === 'extension' || last?.name === 'modifierExtension';
  const slicing = (node.slicing ?? {}) as Slicing;
  const ownerType = parts.length === 1 ? b.root.type : b.base(parts.slice(0, -1))?.type;
  if (isExtension && !slicing.discriminator && ownerType !== 'Extension') {
    slicing.discriminator = [{ type: 'value', path: 'url' }];
    slicing.ordered = false;
    slicing.rules = 'open';
  }
  slicing.slices = slicing.slices ?? {};
  node.slicing = slicing;
  for (const item of rule.items ?? []) {
    const slice: Slice = { match: {}, schema: {} };
    slicing.slices[item.name] = slice;
    const sliceParts = [...parts.slice(0, -1), { ...(last as PathPart), slice: item.name }];
    if (isExtension && item.type) {
      (slice.schema as Node).type = 'Extension';
      (slice.schema as Node).url = run.urlOf(item.type);
    } else if (isExtension) {
      // A sub-extension defined in place: its url is its name.
      applyExtensionDefaults(run, b, sliceParts, item.name, run.currentRules);
    }
    if (!isExtension && !slicing.discriminator && !b.base(parts)?.slicing?.discriminator) {
      run.error(`${rule.path} is not sliced: add ^slicing rules before contains`, rule);
    }
    const base = b.base(parts);
    b.cards.set(key(sliceParts), {
      parent: node,
      name: item.name,
      node: slice.schema as Node,
      slice,
      base: { min: 0, max: base?.array ? '*' : '1' },
    });
  }
}

function applyCaret(run: Compilation, b: Build, parts: PathPart[], rule: Rule) {
  const caret = rule.caretPath ?? '';
  if (!caret.startsWith('slicing')) {
    if (parts.length === 0) return; // metadata of the definition (title, status, …)
    applyElementCaret(run, b, parts, rule, caret);
    return;
  }
  const node = nodeAt(run, b, parts, rule);
  if (!node) return;
  const slicing = (node.slicing ?? {}) as Slicing & Json;
  node.slicing = slicing;
  const value = plainValue(rule.value, run.names);
  const path = caret.split('.').slice(1);
  if (path[0]?.startsWith('discriminator')) {
    const list = (slicing.discriminator ?? []) as Array<Record<string, string>>;
    // `[n]`, `[+]` (the next one) and `[=]` (the last one written), as in Instances.
    const said = /\[(\d+|\+|=)\]/.exec(path[0])?.[1] ?? '0';
    const last = run.lastDiscriminator.get(slicing) ?? -1;
    const index = said === '+' ? last + 1 : said === '=' ? Math.max(last, 0) : Number(said);
    run.lastDiscriminator.set(slicing, index);
    const entry = list[index] ?? ({} as Record<string, string>);
    list[index] = entry;
    if (path[1]) entry[path[1]] = String(value);
    slicing.discriminator = list as Slicing['discriminator'];
  } else if (path[0]) {
    slicing[path[0]] = value;
  }
}

// `* name ^maxLength = 10`: a field of the ElementDefinition, said directly. What the
// validator reads goes into the schema as translate() would write it; documentation is
// left out, as translate() leaves it.
function applyElementCaret(
  run: Compilation,
  b: Build,
  parts: PathPart[],
  rule: Rule,
  caret: string,
) {
  const value = plainValue(rule.value, run.names);
  const typed = /^(fixed|pattern|minValue|maxValue)([A-Z]\w*)$/.exec(caret);
  if (DOC_CARETS.has(caret)) {
    if (caret !== 'short') return;
    const node = nodeAt(run, b, parts, rule);
    if (node) node.short = String(value);
    return;
  }
  if (caret === 'min' || caret === 'max') {
    if (caret === 'min') setCard(run, b, parts, Number(value), undefined, rule);
    else setCard(run, b, parts, undefined, String(value), rule);
    return;
  }
  if (caret === 'mustSupport' || caret === 'isModifier' || caret === 'isSummary') {
    const base = b.base(parts) as Json | undefined;
    if (Boolean(base?.[caret]) === Boolean(value)) return;
    const node = nodeAt(run, b, parts, rule);
    if (node) (node as Json)[caret] = value;
    return;
  }
  if (caret === 'binding.strength' || caret === 'binding.valueSet') {
    const node = nodeAt(run, b, singleVariant(b, parts), rule);
    if (!node) return;
    const base = b.base(parts)?.binding;
    const binding = { ...(base ?? {}), ...(node.binding ?? {}) } as NonNullable<Node['binding']>;
    if (caret === 'binding.strength') binding.strength = String(value) as never;
    else binding.valueSet = run.urlOf(String(value));
    node.binding = binding;
    return;
  }
  const node = nodeAt(run, b, parts, rule);
  if (!node) return;
  if (caret === 'maxLength') {
    (node as Json).maxLength = Number(value);
    return;
  }
  if (typed) {
    const [, kind, typeName] = typed as unknown as [string, string, string];
    const type = typeName.charAt(0).toLowerCase() + typeName.slice(1);
    const fhir = fhirValue(rule.value, node.type ?? b.base(parts)?.type ?? type, run.names);
    if (kind === 'fixed' || kind === 'pattern') {
      node[kind] = { type: node.type ?? b.base(parts)?.type ?? type, value: fhir as FHIRValue };
    } else (node as Json)[caret] = fhir;
    return;
  }
  run.warn(`^${caret} on an element is not compiled yet`, rule);
}
