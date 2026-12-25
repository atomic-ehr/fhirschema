// FSH → StructureDefinitions (differential only, no snapshot), ValueSets, CodeSystems and
// resources. The input is the parse tree of SUSHI (`sushiImport.importText`, RuleSets
// already inserted). Rules are applied to a working tree in FHIRSchema shape, written out
// as a differential (differential.ts) and read back with `translate()`: a profile of the
// same FSH is built on, and an Instance filled from, exactly what will be validated. What SUSHI
// infers on its own (an extension's `url`, `value[x]` 0..0 next to sub-extensions, the
// sum of required slices, values implied by a profile) is inferred here too;
// docs/fsh-corner-cases.md lists where and why it differs.
import { basesOfSync, MAX_BASES } from '../converter/bases.js';
import { mergeFHIRSchemaChain, resolveFHIRSchemaChain } from '../converter/merge.js';
import { extensionSlices } from '../converter/apply-actions.js';
import { extensionSlicesAsSlicing } from '../converter/extension-slices.js';
import { buildSliceMatch } from '../converter/slice-match.js';
import type { FHIRSchema, FHIRSchemaElement, FHIRValue } from '../converter/types.js';
import type { Entity, FshDoc, Rule } from './ast.js';
import { type PathPart, splitPath } from './paths.js';
import { fhirValue, plainValue, type ValueNames } from './values.js';
import { CORE_STRUCTURE_DEFINITION, coreNameOf, isAbsoluteUri } from '../converter/core-url.js';
import { translate } from '../converter/index.js';
import { toDifferential } from './differential.js';

type Json = Record<string, unknown>;
type Node = FHIRSchemaElement;
// A slice as the converter writes it (`match` + `schema`); the element type still describes
// the older shape of `slicing.slices`.
type Slice = { match?: FHIRValue; schema?: Node; min?: number; max?: number };
type Slicing = Omit<NonNullable<Node['slicing']>, 'slices'> & { slices?: Record<string, Slice> };
const slicesOf = (node: Node | undefined): Record<string, Slice> | undefined =>
  (node?.slicing as Slicing | undefined)?.slices;

// What this profile already wrote at `parts`, without creating anything on the way.
function ownNode(root: Node, parts: PathPart[]): Node | undefined {
  let node: Node | undefined = root;
  for (const part of parts) {
    node = (node?.elements as Record<string, Node> | undefined)?.[part.name];
    if (node && part.slice) node = slicesOf(node)?.[part.slice]?.schema as Node | undefined;
    if (!node) return undefined;
  }
  return node;
}

export interface CompileOptions {
  /** Canonical of the definitions, e.g. `http://example.org`. */
  canonical: string;
  /**
   * Schemas of the packages the FSH builds on, by url (`url|version`), name or type. `from`
   * is the schema the reference is written in: its package is the context the version is
   * chosen in (a base of a dependency is the one that dependency depends on). Without it the
   * reference is the FSH's own.
   */
  resolve: (ref: string, from?: FHIRSchema) => FHIRSchema | undefined;
  /** Default `DEFAULT_FSH_OPTIONS.fhirVersion` (`4.0.1`). */
  fhirVersion?: string;
}

export interface CompileMessage {
  message: string;
  file?: string;
  line?: number;
}

export interface CompiledInstance {
  name: string;
  usage: string;
  /** The url of the profile or the type the Instance is an instance of. */
  instanceOf?: string;
  file?: string;
  line?: number;
  resource: Json;
}

export interface CompileResult {
  /** Profiles, extensions, logical models and resources: differential only. */
  structureDefinitions: Json[];
  /** ValueSets and CodeSystems. */
  terminology: Json[];
  instances: CompiledInstance[];
  errors: CompileMessage[];
  warnings: CompileMessage[];
}

const SD = CORE_STRUCTURE_DEFINITION;
// Fields of an ElementDefinition that only document it (translate() keeps `short` alone).
const DOC_CARETS = new Set([
  'short',
  'definition',
  'comment',
  'requirements',
  'alias',
  'meaningWhenMissing',
  'orderMeaning',
  'label',
  'code',
  'example',
  'mapping',
  'isModifierReason',
]);

// Bookkeeping of one profile while its rules are applied: cardinalities are written at
// the end, compared with the base the way SUSHI writes only what changed.
interface Card {
  parent: Node;
  name: string;
  node: Node;
  slice?: Slice;
  base: { min: number; max: string };
  min?: number;
  max?: string;
}

interface Build {
  root: Node & { constraint?: FHIRSchema['constraint'] };
  base: (parts: PathPart[]) => Node | undefined;
  cards: Map<string, Card>;
  nodes: Map<string, Node>;
}

export function compileFsh(docs: FshDoc[], options: CompileOptions): CompileResult {
  const errors: CompileMessage[] = [];
  const warnings: CompileMessage[] = [];
  const at = (rule: { sourceInfo?: Rule['sourceInfo'] } | undefined) => ({
    file: rule?.sourceInfo?.file,
    line: rule?.sourceInfo?.location?.startLine,
  });
  const error = (message: string, rule?: { sourceInfo?: Rule['sourceInfo'] }) =>
    errors.push({ message, ...at(rule) });
  const warn = (message: string, rule?: { sourceInfo?: Rule['sourceInfo'] }) =>
    warnings.push({ message, ...at(rule) });

  const all = <K extends keyof FshDoc>(key: K) =>
    docs.flatMap((d) => [...(d[key] as Map<string, Entity>).values()]);
  const structures = [
    ...all('profiles'),
    ...all('extensions'),
    ...all('logicals'),
    ...all('resources'),
  ];
  const valueSets = all('valueSets');
  const codeSystems = all('codeSystems');
  const invariants = new Map(all('invariants').map((i) => [i.name, i]));
  const instances = all('instances');

  const canonical = options.canonical.replace(/\/$/, '');
  const aliases = new Map<string, string>();
  for (const d of docs) for (const [k, v] of d.aliases ?? []) aliases.set(k, v);
  const byName = new Map<string, { entity: Entity; url: string }>();
  const own = (entity: Entity, kind: string) => {
    const url = caretValue(entity, 'url') ?? `${canonical}/${kind}/${entity.id ?? entity.name}`;
    byName.set(entity.name, { entity, url });
    if (entity.id) byName.set(entity.id, { entity, url });
    byName.set(url, { entity, url });
  };
  for (const e of structures) own(e, 'StructureDefinition');
  for (const e of valueSets) own(e, 'ValueSet');
  for (const e of codeSystems) own(e, 'CodeSystem');
  // As SUSHI: the first Instance (in file order) whose name or id matches wins — an
  // `* id =` of one Instance can shadow the name of another.
  const instanceByName = new Map<string, Entity>();
  for (const i of instances) {
    for (const key of [i.name, i.id])
      if (key && !instanceByName.has(key)) instanceByName.set(key, i);
  }

  // --- schemas ------------------------------------------------------------------------
  // A structure of the FSH that did not compile is kept as `undefined`: it is compiled, and
  // its errors are told, once.
  const compiled = new Map<Entity, FHIRSchema | undefined>();
  // The discriminator a `^slicing.discriminator[=]` caret means, per slicing.
  const lastDiscriminator = new WeakMap<object, number>();
  const schemaOf = (ref: string, from?: FHIRSchema): FHIRSchema | undefined => {
    const mine = byName.get(ref);
    if (mine && structures.includes(mine.entity)) return compileStructure(mine.entity);
    // A definition the FSH does not have is the resolver's (the packages): a miss is an
    // error of the rule that names it ("Parent Base is not found"), not a schema made up.
    return options.resolve(ref, from) ?? options.resolve(`${SD}${ref}`, from);
  };
  // A structure of this FSH that `schemaOf` did not give is there: it did not compile and
  // has errors of its own, or it is being compiled now — the Parents go in a circle.
  const whyNotGiven = (ref: string): string | undefined => {
    const mine = byName.get(ref);
    if (!mine || !structures.includes(mine.entity)) return undefined;
    return inProgress.has(mine.entity) ? 'its Parents go in a circle' : 'it did not compile';
  };
  const urlOf = (ref: string): string => byName.get(ref)?.url ?? schemaOf(ref)?.url ?? ref;
  // A definition that is there but cannot be used, and why: a base of it is not found, is
  // of another version, or its bases go in a circle. The rule that names it, or whose path
  // stops at it, says so. One that was needed and that no rule told about (the definition
  // of an extension, the type that says whether an element the profile fills in repeats) is
  // an error of its own at the end, since what was read through it was read without it.
  const unusable = new Map<string, string>();
  const needed = new Set<string>();
  const told = new Set<string>();
  const why = (ref: string): string => {
    told.add(ref);
    return unusable.get(ref) ?? '';
  };
  // A path that stops under an element whose type cannot be used: whether the element
  // exists is not known, and that is what the rule is told.
  const missing = (path: string | undefined, owner: Node | undefined): string => {
    const type = owner?.type;
    return type && unusable.has(type)
      ? `${path}: ${type} cannot be used: ${why(type)}`
      : `The element or path you referenced does not exist: ${path}`;
  };
  // `merged` is the schema with its bases, as profiles are compiled against it; `filled`
  // also gives a slice a profile restates what the base slice says (materializeSlices),
  // which is what an Instance path walks through.
  const mergeWith = (materializeSlices: boolean) => {
    const cache = new Map<string, Node | undefined>();
    const build = (ref: string): Node | undefined => {
      const schema = schemaOf(ref);
      if (!schema) return undefined;
      try {
        const chain = resolveFHIRSchemaChain(schema, {
          // A base is asked in the package of the schema that names it.
          resolve: (r, from) => schemaOf(r, from),
        });
        // materializeSlices writes into the slices of the schemas it merges: give it copies.
        return asSlicing(
          mergeFHIRSchemaChain(materializeSlices ? structuredClone(chain) : chain, {
            materializeSlices,
          }) as Node,
        );
      } catch (e) {
        unusable.set(ref, e instanceof Error ? e.message : String(e));
        return undefined;
      }
    };
    // `optional`: the caller goes on without the definition and loses nothing it was asked.
    return (ref: string, optional = false): Node | undefined => {
      if (!cache.has(ref)) cache.set(ref, build(ref));
      if (!optional && unusable.has(ref)) needed.add(ref);
      return cache.get(ref);
    };
  };
  const merged = mergeWith(false);
  const filled = mergeWith(true);

  const names: ValueNames = {
    system: (s) => byName.get(s)?.url ?? s,
    reference: (target) => {
      const instance = instanceByName.get(target);
      if (!instance) return target;
      return `${resourceTypeOf(instance) ?? 'Resource'}/${instance.id ?? instance.name}`;
    },
    canonical: (name) => byName.get(name)?.url ?? schemaOf(name)?.url,
  };

  const inProgress = new Set<Entity>();
  const written = new Map<Entity, Json>();
  function compileStructure(entity: Entity): FHIRSchema | undefined {
    // Asked while it is being compiled: no schema yet. A Parent that asks says so.
    if (compiled.has(entity)) return compiled.get(entity);
    inProgress.add(entity);
    compiled.set(entity, undefined);
    try {
      const tree = buildStructure(entity);
      if (!tree) return undefined;
      // The parent tells which names are choices (`value` is `value[x]`) and variants.
      const parentRef =
        entity.parent ?? (entity.constructorName === 'Extension' ? 'Extension' : undefined);
      const baseRoot = parentRef ? merged(parentRef) : undefined;
      const sd = toDifferential(tree, {
        fhirVersion: options.fhirVersion,
        baseAt: (path) => (baseRoot ? elementAt(baseRoot, splitPath(path), merged) : undefined),
      });
      let schema: FHIRSchema;
      try {
        schema = translate(sd as never);
      } catch (e) {
        error(`${entity.name}: ${(e as Error).message}`, entity);
        return undefined;
      }
      written.set(entity, sd);
      compiled.set(entity, schema);
      return schema;
    } finally {
      inProgress.delete(entity);
    }
  }

  function buildStructure(entity: Entity): FHIRSchema | undefined {
    const isExtension = entity.constructorName === 'Extension';
    const parentRef = entity.parent ?? (isExtension ? 'Extension' : undefined);
    if (!parentRef) {
      error(`${entity.name}: no Parent`, entity);
      return undefined;
    }
    const parent = schemaOf(parentRef);
    const baseRoot = merged(parentRef);
    if (!parent) {
      const own = whyNotGiven(parentRef);
      error(
        own
          ? `${entity.name}: Parent ${parentRef} cannot be built on: ${own}`
          : `${entity.name}: Parent ${parentRef} is not found`,
        entity,
      );
      return undefined;
    }
    if (!baseRoot) {
      error(`${entity.name}: Parent ${parentRef} cannot be built on: ${why(parentRef)}`, entity);
      return undefined;
    }
    const url = urlOf(entity.name);
    if (entity.constructorName === 'Logical' || entity.constructorName === 'Resource') {
      return buildDefinition(entity, parent, url);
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
      base: (parts) => elementAt(baseRoot, parts, merged),
      cards: new Map(),
      nodes: new Map(),
    };
    if (isExtension) {
      applyExtensionDefaults(build, [], url, entity.rules);
    }
    for (const rule of entity.rules) applyRule(build, rule);
    finishCards(build);
    finishSlices(build.root);
    return schema;
  }

  // `Logical:` and `Resource:` define new elements (`* name 1..1 string "Short" "Def"`)
  // on top of their parent (Base, DomainResource): a specialization, not a constraint.
  function buildDefinition(entity: Entity, parent: FHIRSchema, url: string): FHIRSchema {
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
    const baseRoot = merged(entity.parent ?? '') as Node;
    const build: Build = {
      root: schema as unknown as Build['root'],
      base: (parts) => elementAt(baseRoot, parts, merged),
      cards: new Map(),
      nodes: new Map(),
    };
    for (const rule of entity.rules) {
      if (rule.constructorName === 'AddElementRule') addElement(build, rule);
      else applyRule(build, rule);
    }
    finishCards(build);
    finishSlices(build.root);
    return schema;
  }

  function addElement(b: Build, rule: Rule) {
    const parts = splitPath(rule.path);
    const last = parts[parts.length - 1];
    if (!last) return;
    let owner: Node = b.root;
    for (const part of parts.slice(0, -1)) {
      const next = owner.elements?.[part.name];
      if (!next) {
        error(`The element or path you referenced does not exist: ${rule.path}`, rule);
        return;
      }
      owner = next;
    }
    const types = rule.types ?? [];
    const node: Node = {};
    if (types.length > 1 || last.choice) {
      warn(`${rule.path}: a new element of several types is not compiled yet`, rule);
    }
    const first = types[0];
    if (first?.isReference || first?.isCanonical) {
      node.type = first.isReference ? 'Reference' : 'canonical';
      node.refers = types.map((t) => ({ profile: urlOf(t.type) })) as Node['refers'];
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
  function applyExtensionDefaults(b: Build, prefix: PathPart[], url: string, rules: Rule[]) {
    const here = (p: string) => samePrefix(splitPath(p), prefix);
    const relative = rules
      .filter((r) => here(r.path))
      .map((r) => splitPath(r.path).slice(prefix.length));
    const urlNode = nodeAt(b, [...prefix, { name: 'url' }]);
    if (urlNode) urlNode.fixed = { type: 'uri', value: url };
    const touchesValue = relative.some((p) => p[0]?.name.startsWith('value'));
    const hasChildren = rules.some(
      (r) =>
        r.constructorName === 'ContainsRule' &&
        samePath(splitPath(r.path), [...prefix, { name: 'extension' }]),
    );
    if (hasChildren) {
      const value = nodeAt(b, [...prefix, { name: 'value', choice: true }]);
      if (value) value.choices = [];
    } else if (touchesValue) {
      setCard(b, [...prefix, { name: 'extension' }], undefined, '0');
    }
  }

  function applyRule(b: Build, rule: Rule) {
    const parts = splitPath(rule.path);
    switch (rule.constructorName) {
      case 'CardRule':
        // `1..` and `..1` keep the other side of the base (min null, max "").
        setCard(b, parts, rule.min ?? undefined, rule.max || undefined, rule);
        return;
      case 'FlagRule': {
        const base = b.base(parts);
        const ms = rule.mustSupport && !base?.mustSupport;
        const su = rule.summary && !base?.isSummary;
        const mo = rule.modifier && !base?.isModifier;
        // A flag the base already has changes nothing: SUSHI writes no row for it.
        if (!ms && !su && !mo) return;
        const node = nodeAt(b, parts, rule);
        if (!node) return;
        if (ms) node.mustSupport = true;
        if (su) node.isSummary = true;
        if (mo) node.isModifier = true;
        return;
      }
      case 'OnlyRule':
        applyOnly(b, parts, rule);
        return;
      case 'BindingRule': {
        const node = nodeAt(b, singleVariant(b, parts), rule);
        if (!node || !rule.valueSet) return;
        node.binding = { strength: rule.strength ?? 'required', valueSet: urlOf(rule.valueSet) };
        return;
      }
      case 'AssignmentRule': {
        const node = nodeAt(b, parts, rule);
        if (!node) return;
        const type = node.type ?? b.base(parts)?.type;
        const value = fhirValue(rule.value, type, names) as FHIRValue;
        if (rule.exactly) node.fixed = { type: type ?? 'string', value };
        else {
          node.pattern = { type: type ?? 'string', value };
          if (!node.type && type) node.type = type;
        }
        return;
      }
      case 'ContainsRule':
        applyContains(b, parts, rule);
        return;
      case 'CaretValueRule':
        applyCaret(b, parts, rule);
        return;
      case 'ObeysRule': {
        const inv = rule.invariant ? invariants.get(rule.invariant) : undefined;
        if (!inv || !rule.invariant) {
          error(`Invariant ${rule.invariant} is not found`, rule);
          return;
        }
        const node = parts.length === 0 ? b.root : nodeAt(b, parts, rule);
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
        warn(`${rule.constructorName} is not compiled yet`, rule);
    }
  }

  function applyOnly(b: Build, parts: PathPart[], rule: Rule) {
    const types = rule.types ?? [];
    const last = parts[parts.length - 1];
    if (!last) return;
    if (!onlyFits(b, parts, rule, types, last)) return;
    const references = types.filter((t) => t.isReference || t.isCanonical);
    const plain = types.filter((t) => !t.isReference && !t.isCanonical);
    const typeOf = (name: string) => {
      const schema = schemaOf(name);
      return {
        type: schema?.type ?? name,
        profile: schema?.derivation === 'constraint' ? schema.url : undefined,
      };
    };
    const decorate = (node: Node, typeName: string, profile?: string) => {
      node.type = typeName;
      if (profile) node.profiles = [{ schema: profile }];
      if (typeName === 'Reference' || typeName === 'canonical') {
        const refs = references.map((t) => ({ profile: urlOf(t.type) }));
        if (refs.length) node.refers = refs as Node['refers'];
      }
    };
    const variants = [
      ...plain.map((t) => typeOf(t.type)),
      ...(references.some((t) => t.isReference) ? [{ type: 'Reference', profile: undefined }] : []),
      ...(references.some((t) => t.isCanonical) ? [{ type: 'canonical', profile: undefined }] : []),
    ];
    if (last.choice) {
      const choice = nodeAt(b, parts, rule);
      if (!choice) return;
      choice.choices = variants.map((v) => last.name + upperFirst(v.type));
      for (const v of variants) {
        const variantParts = [...parts.slice(0, -1), { name: last.name + upperFirst(v.type) }];
        variantByOnly = true;
        const variant = nodeAt(b, variantParts, rule);
        variantByOnly = false;
        if (variant) decorate(variant, v.type, v.profile);
      }
      return;
    }
    const node = nodeAt(b, parts, rule);
    const v = variants[0];
    if (node && v) decorate(node, v.type, v.profile);
  }

  // An `only` names known types, each one the element of the parent allows: one of its
  // types (or a profile or a specialization of it), a reference target its targets allow.
  function onlyFits(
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
      if (!byName.has(t.type) && !schemaOf(t.type)) {
        if (isPrimitiveType(t.type) && !t.isReference && !t.isCanonical) {
          // Primitive types are not schemas of their own.
          if (!allowed.some((a) => a.toLowerCase() === t.type.toLowerCase())) {
            error(
              `The type "${t.type}" does not match any of the allowed types: ${allowedTypes}`,
              rule,
            );
            fits = false;
          }
          continue;
        }
        error(`No definition for the type "${t.type}" could be found.`, rule);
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
          (!targets?.length || targets.some((r) => isA(t.type, r.profile)));
        if (!ok) {
          error(
            `The type "${typeName}(${t.type})" does not match any of the allowed types: ${allowedTypes}${targets?.length ? ` (${targets.map((r) => r.profile).join(', ')})` : ''}`,
            rule,
          );
          fits = false;
        }
        continue;
      }
      if (!allowed.some((a) => isA(t.type, a))) {
        error(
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
  function isA(ref: string, target: string): boolean {
    const name = coreNameOf(target) ?? target;
    let current: string | undefined = ref;
    for (let depth = 0; current && depth < MAX_BASES; depth++) {
      const mine = byName.get(current);
      if (mine && structures.includes(mine.entity)) {
        if (mine.url === target || mine.entity.name === name) return true;
        current =
          mine.entity.parent ??
          (mine.entity.constructorName === 'Extension' ? 'Extension' : undefined);
        continue;
      }
      const s = schemaOf(current);
      if (!s) return false;
      if (s.url === target || s.name === name) return true;
      if (s.derivation !== 'constraint' && s.type?.toLowerCase() === name.toLowerCase())
        return true;
      current = s.base;
    }
    return false;
  }

  function applyContains(b: Build, parts: PathPart[], rule: Rule) {
    const node = nodeAt(b, parts, rule);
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
        (slice.schema as Node).url = urlOf(item.type);
      } else if (isExtension) {
        // A sub-extension defined in place: its url is its name.
        applyExtensionDefaults(b, sliceParts, item.name, entityRules(b));
      }
      if (!isExtension && !slicing.discriminator && !b.base(parts)?.slicing?.discriminator) {
        error(`${rule.path} is not sliced: add ^slicing rules before contains`, rule);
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

  // The rules of the entity being compiled — for sub-extensions defined in place.
  let currentRules: Rule[] = [];
  const entityRules = (_b: Build) => currentRules;

  function applyCaret(b: Build, parts: PathPart[], rule: Rule) {
    const caret = rule.caretPath ?? '';
    if (!caret.startsWith('slicing')) {
      if (parts.length === 0) return; // metadata of the definition (title, status, …)
      applyElementCaret(b, parts, rule, caret);
      return;
    }
    const node = nodeAt(b, parts, rule);
    if (!node) return;
    const slicing = (node.slicing ?? {}) as Slicing & Json;
    node.slicing = slicing;
    const value = plainValue(rule.value, names);
    const path = caret.split('.').slice(1);
    if (path[0]?.startsWith('discriminator')) {
      const list = (slicing.discriminator ?? []) as Array<Record<string, string>>;
      // `[n]`, `[+]` (the next one) and `[=]` (the last one written), as in Instances.
      const said = /\[(\d+|\+|=)\]/.exec(path[0])?.[1] ?? '0';
      const last = lastDiscriminator.get(slicing) ?? -1;
      const index = said === '+' ? last + 1 : said === '=' ? Math.max(last, 0) : Number(said);
      lastDiscriminator.set(slicing, index);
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
  function applyElementCaret(b: Build, parts: PathPart[], rule: Rule, caret: string) {
    const value = plainValue(rule.value, names);
    const typed = /^(fixed|pattern|minValue|maxValue)([A-Z]\w*)$/.exec(caret);
    if (DOC_CARETS.has(caret)) {
      if (caret !== 'short') return;
      const node = nodeAt(b, parts, rule);
      if (node) node.short = String(value);
      return;
    }
    if (caret === 'min' || caret === 'max') {
      if (caret === 'min') setCard(b, parts, Number(value), undefined, rule);
      else setCard(b, parts, undefined, String(value), rule);
      return;
    }
    if (caret === 'mustSupport' || caret === 'isModifier' || caret === 'isSummary') {
      const base = b.base(parts) as Json | undefined;
      if (Boolean(base?.[caret]) === Boolean(value)) return;
      const node = nodeAt(b, parts, rule);
      if (node) (node as Json)[caret] = value;
      return;
    }
    if (caret === 'binding.strength' || caret === 'binding.valueSet') {
      const node = nodeAt(b, singleVariant(b, parts), rule);
      if (!node) return;
      const base = b.base(parts)?.binding;
      const binding = { ...(base ?? {}), ...(node.binding ?? {}) } as NonNullable<Node['binding']>;
      if (caret === 'binding.strength') binding.strength = String(value) as never;
      else binding.valueSet = urlOf(String(value));
      node.binding = binding;
      return;
    }
    const node = nodeAt(b, parts, rule);
    if (!node) return;
    if (caret === 'maxLength') {
      (node as Json).maxLength = Number(value);
      return;
    }
    if (typed) {
      const [, kind, typeName] = typed as unknown as [string, string, string];
      const type = typeName.charAt(0).toLowerCase() + typeName.slice(1);
      const fhir = fhirValue(rule.value, node.type ?? b.base(parts)?.type ?? type, names);
      if (kind === 'fixed' || kind === 'pattern') {
        node[kind] = { type: node.type ?? b.base(parts)?.type ?? type, value: fhir as FHIRValue };
      } else (node as Json)[caret] = fhir;
      return;
    }
    warn(`^${caret} on an element is not compiled yet`, rule);
  }

  // The node of the profile at `parts`, made on the way. A slice part goes into the
  // slice's schema; a choice variant (`valueQuantity`) is a node of its own, typed.
  function nodeAt(b: Build, parts: PathPart[], rule?: Rule): Node | undefined {
    let node: Node = b.root;
    const baseChoices = (i: number): string[] | undefined => {
      const choiceOf = b.base(parts.slice(0, i + 1))?.choiceOf;
      return choiceOf ? b.base([...parts.slice(0, i), { name: choiceOf }])?.choices : undefined;
    };
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i] as PathPart;
      const soFar = parts.slice(0, i + 1);
      const base = b.base(soFar);
      const name = part.name;
      const elements = (node.elements ?? {}) as Record<string, Node>;
      node.elements = elements;
      if (!elements[name]) {
        if (!base && !isVariantOfOwnChoice(node, name)) {
          error(missing(rule?.path, b.base(parts.slice(0, i))), rule);
          if (Object.keys(elements).length === 0) delete node.elements;
          return undefined;
        }
        const fresh: Node = {};
        if (base?.choiceOf) {
          fresh.type = base.type;
          fresh.choiceOf = base.choiceOf;
          // Naming a variant in a path (`valueQuantity.system`) makes SUSHI slice the
          // choice by type and write the variant as a slice of at most one.
          if (!variantByOnly) typeSliceChoice(elements, base.choiceOf, fresh, baseChoices(i));
        }
        elements[name] = fresh;
      } else if (!variantByOnly && base?.choiceOf && !elements[name]?.max) {
        typeSliceChoice(elements, base.choiceOf, elements[name] as Node, baseChoices(i));
      }
      let child = elements[name] as Node;
      if (part.slice) {
        // The sliced element of the base, not the slice: its slices are what can be named.
        const sliced = b.base([...parts.slice(0, i), { ...part, slice: undefined }]);
        part.slice = sliceName(child, sliced, part.slice);
        const slice = slicesOf(child)?.[part.slice];
        if (slice) child = slice.schema as Node;
        else if (slicesOf(sliced)?.[part.slice]) {
          // A slice of the parent profile constrained further: it is restated here.
          const slicing = (child.slicing ?? {}) as Slicing;
          slicing.slices = slicing.slices ?? {};
          const restated: Slice = { match: {}, schema: {} };
          slicing.slices[part.slice] = restated;
          child.slicing = slicing;
          child = restated.schema as Node;
        } else {
          error(`No slice ${part.slice} at ${rule?.path}`, rule);
          return undefined;
        }
      }
      node = child;
    }
    return node;
  }

  function typeSliceChoice(
    elements: Record<string, Node>,
    choice: string,
    variant: Node,
    inherited?: string[],
  ) {
    // A choice narrowed to one type (here or in a base): SUSHI treats `valueCode` as
    // `value[x]` itself.
    if ((elements[choice]?.choices ?? inherited)?.length === 1) return;
    elements[choice] = elements[choice] ?? {};
    const owner = elements[choice];
    owner.slicing ??= {
      discriminator: [{ type: 'type', path: '$this' }],
      ordered: false,
      rules: 'open',
    } as Slicing;
    variant.max = 1;
  }

  // Set while an only rule writes its variants: those are types, not type slices.
  let variantByOnly = false;

  // `extension[us-core-birthsex]`: an extension slice may be named by the name, id or
  // url of its extension, not only by the slice name.
  function sliceName(own: Node, base: Node | undefined, name: string): string {
    const slices = { ...(slicesOf(base) ?? {}), ...(slicesOf(own) ?? {}) };
    if (slices[name]) return name;
    // An alias in brackets (`extension[USCoreRace]`) is not resolved by the parser.
    const ref = aliases.get(name) ?? name;
    const url = byName.get(ref)?.url ?? schemaOf(ref)?.url ?? ref;
    for (const [sliceName, slice] of Object.entries(slices)) {
      if ((slice.schema as Node | undefined)?.url === url) return sliceName;
    }
    return name;
  }

  // `value[x]` narrowed to one type (here or in a base): SUSHI writes the rule on that
  // type, and translate() puts it on the variant (`valueCodeableConcept`).
  function singleVariant(b: Build, parts: PathPart[]): PathPart[] {
    const last = parts[parts.length - 1];
    if (!last?.choice) return parts;
    const own = parts.length === 1 ? b.root : undefined;
    const choices =
      (own?.elements?.[last.name]?.choices as string[] | undefined) ?? b.base(parts)?.choices;
    if (choices?.length !== 1) return parts;
    return [...parts.slice(0, -1), { name: choices[0] as string }];
  }

  const cardMax = (max: string) => (max === '*' ? Number.POSITIVE_INFINITY : Number(max));

  function isVariantOfOwnChoice(node: Node, name: string): boolean {
    return Object.values(node.elements ?? {}).some((e) => e.choices?.includes(name));
  }

  function setCard(b: Build, parts: PathPart[], min?: number, max?: string, rule?: Rule) {
    const last = parts[parts.length - 1];
    if (!last) return;
    // A variant of a choice with one type is the choice itself (SUSHI: value[x]).
    const parentParts = parts.slice(0, -1);
    const parentNode = parentParts.length ? nodeAt(b, parentParts, rule) : b.root;
    if (!parentNode) return;
    const choiceOwner = Object.entries(parentNode.elements ?? {}).find(
      ([, e]) => e.choices?.length === 1 && e.choices[0] === last.name,
    );
    const target = choiceOwner ? [...parentParts, { name: choiceOwner[0], choice: true }] : parts;
    const k = key(target);
    let card = b.cards.get(k);
    if (!card) {
      const lastPart = target[target.length - 1] as PathPart;
      const base = b.base(target);
      const baseParent = b.base(target.slice(0, -1));
      const required = baseParent?.required?.includes(lastPart.name);
      const excluded = baseParent?.excluded?.includes(lastPart.name);
      const baseMin = required ? (base?.min ?? 1) : 0;
      const baseMax = excluded ? '0' : base?.array ? String(base?.max ?? '*') : '1';
      if (max === '0') {
        // nodeAt is not asked here, so whether the element exists is checked here.
        if (!base && !parentNode.elements?.[lastPart.name]) {
          error(missing(rule?.path, baseParent), rule);
          return;
        }
        card = {
          parent: parentNode,
          name: lastPart.name,
          node: {},
          base: { min: baseMin, max: baseMax },
        };
      } else {
        const node = nodeAt(b, target, rule);
        if (!node) return;
        card = {
          parent: parentNode,
          name: lastPart.name,
          node,
          base: { min: baseMin, max: baseMax },
        };
      }
      b.cards.set(k, card);
    }
    // A profile only narrows: the new cardinality must fit in what the parent and the
    // earlier rules of this profile allow (SUSHI's messages).
    const curMin = card.min ?? card.base.min;
    const curMax = card.max ?? card.base.max;
    const newMin = min === undefined ? curMin : Number(min);
    const newMax = max === undefined ? curMax : max;
    if (cardMax(newMax) < newMin) {
      error(`The min must be <= max, but min ${newMin} is > max ${newMax}.`, rule);
      return;
    }
    if (newMin < curMin || cardMax(newMax) > cardMax(curMax)) {
      error(
        `Cannot constrain cardinality to ${newMin}..${newMax}, as it does not fit within the original ${curMin}..${curMax} cardinality.`,
        rule,
      );
      return;
    }
    if (min !== undefined) card.min = Number(min);
    if (max !== undefined) card.max = max;
  }

  function finishCards(b: Build) {
    // A required slice raises the minimum of the sliced element (SUSHI does the same).
    const sliceMins = new Map<Node, number>();
    for (const card of b.cards.values()) {
      if (!card.slice) continue;
      const sliced = card.parent.elements?.[sliceOwnerName(card)] ?? card.parent;
      sliceMins.set(sliced, (sliceMins.get(sliced) ?? 0) + (card.min ?? 0));
    }
    for (const [k, card] of b.cards) {
      if (card.slice) {
        if (card.min) card.slice.min = card.min;
        if (card.max !== undefined && card.max !== '*') card.slice.max = Number(card.max);
        if (card.max === '*' || (card.max && Number(card.max) >= 2)) card.node.array = true;
        if (card.node.url) {
          card.node.min = card.min ?? 0;
          if (card.max !== undefined && card.max !== '*') card.node.max = Number(card.max);
        }
        continue;
      }
      const sum = sliceMins.get(card.node);
      if (sum && sum > (card.min ?? card.base.min)) card.min = sum;
      sliceMins.delete(card.node);
      writeCard(card);
      void k;
    }
    // Sliced elements without a card rule of their own.
    for (const [node, sum] of sliceMins) {
      const owner = findOwner(b.root, node);
      if (!owner || sum <= 0) continue;
      writeCard({ ...owner, node, base: { min: 0, max: '*' }, min: sum });
    }
  }

  function sliceOwnerName(card: Card): string {
    for (const [name, e] of Object.entries(card.parent.elements ?? {})) {
      if (Object.values(slicesOf(e) ?? {}).includes(card.slice as Slice)) return name;
    }
    return '';
  }

  function findOwner(root: Node, target: Node): { parent: Node; name: string } | undefined {
    for (const [name, e] of Object.entries(root.elements ?? {})) {
      if (e === target) return { parent: root, name };
      const inner = findOwner(e, target);
      if (inner) return inner;
      for (const s of Object.values(slicesOf(e) ?? {})) {
        const inSlice = findOwner(s.schema as Node, target);
        if (inSlice) return inSlice;
      }
    }
    return undefined;
  }

  // The cardinality of one element as `translate()` reads a differential row: only
  // what differs from the base is stated.
  function writeCard(card: Card) {
    const min = card.min !== undefined && card.min !== card.base.min ? card.min : undefined;
    const max = card.max !== undefined && card.max !== card.base.max ? card.max : undefined;
    const { parent, name, node } = card;
    if (min !== undefined && min > 0) parent.required = unique([...(parent.required ?? []), name]);
    if (max === '0') {
      parent.excluded = unique([...(parent.excluded ?? []), name]);
      return;
    }
    const isArray = max === '*' || (min ?? 0) >= 2 || (max !== undefined && Number(max) >= 2);
    if (isArray) {
      node.array = true;
      if (min !== undefined && min > 0) node.min = min;
      if (max !== undefined && max !== '*') node.max = Number(max);
    } else if (max !== undefined) {
      node.max = Number(max);
    }
    if (node.slicing?.discriminator && min !== undefined && min > 0) {
      (node.slicing as Slicing & { min?: number }).min = min;
    }
  }

  // Matches of the slices, from the discriminators and what the slices state; the slices of
  // `extension` / `modifierExtension` in their own form (DESIGN.md §3.8), as translate()
  // writes them.
  function finishSlices(node: Node) {
    for (const [name, child] of Object.entries(node.elements ?? {})) {
      finishSlices(child);
      const slicing = child.slicing as Slicing | undefined;
      if (!slicing?.slices) continue;
      for (const slice of Object.values(slicing.slices)) {
        finishSlices(slice.schema as Node);
        slice.match = buildSliceMatch(
          slicing.discriminator,
          slice.schema as Record<string, unknown>,
        ) as FHIRValue;
      }
      if (EXTENSION_SLOTS.has(name) && node.elements) {
        node.elements[name] = extensionSlices(child as Record<string, unknown>) as Node;
      }
    }
  }

  // --- terminology ----------------------------------------------------------------------
  function compileValueSet(entity: Entity): Json {
    const include: Json[] = [];
    const exclude: Json[] = [];
    for (const rule of entity.rules) {
      if (rule.constructorName === 'CaretValueRule') continue;
      const list = rule.inclusion === false ? exclude : include;
      const from = rule.from ?? {};
      const system = from.system ? names.system(from.system) : undefined;
      const valueSet = (from.valueSets ?? []).map((v) => byName.get(v)?.url ?? v);
      if (rule.constructorName === 'ValueSetConceptComponentRule') {
        for (const concept of rule.concepts ?? []) {
          const s = concept.system ? names.system(concept.system) : system;
          let entry = list.find((e) => e.system === s && Array.isArray(e.concept));
          if (!entry) {
            entry = { system: s, concept: [] };
            if (valueSet.length) entry.valueSet = valueSet;
            list.push(entry);
          }
          const c: Json = { code: concept.code };
          if (concept.display !== undefined) c.display = concept.display;
          (entry.concept as Json[]).push(c);
        }
      } else if (rule.constructorName === 'ValueSetFilterComponentRule') {
        const entry: Json = {};
        if (system) entry.system = system;
        if (valueSet.length) entry.valueSet = valueSet;
        if (rule.filters?.length) {
          entry.filter = rule.filters.map((f) => ({
            property: f.property,
            op: f.operator,
            value: String(plainValue(f.value, names)),
          }));
        }
        list.push(entry);
      } else warn(`${rule.constructorName} in a ValueSet is not compiled yet`, rule);
    }
    const compose: Json = { include };
    if (exclude.length) compose.exclude = exclude;
    return {
      resourceType: 'ValueSet',
      name: entity.name,
      id: entity.id,
      url: urlOf(entity.name),
      compose,
    };
  }

  function compileCodeSystem(entity: Entity): Json {
    const concepts: Json[] = [];
    const byCode = new Map<string, Json>();
    let count = 0;
    for (const rule of entity.rules) {
      if (rule.constructorName !== 'ConceptRule' || !rule.code) continue;
      const c: Json = { code: rule.code };
      if (rule.display !== undefined) c.display = rule.display;
      if (rule.definition !== undefined) c.definition = rule.definition;
      const parentCode = rule.hierarchy?.[rule.hierarchy.length - 1];
      const parent = parentCode ? byCode.get(parentCode) : undefined;
      if (parent) parent.concept = [...((parent.concept as Json[]) ?? []), c];
      else concepts.push(c);
      byCode.set(rule.code, c);
      count++;
    }
    return {
      resourceType: 'CodeSystem',
      content: 'complete',
      name: entity.name,
      id: entity.id,
      url: urlOf(entity.name),
      concept: concepts,
      count,
    };
  }

  // --- instances ------------------------------------------------------------------------
  function resourceTypeOf(instance: Entity): string | undefined {
    const of = instance.instanceOf ? schemaOf(instance.instanceOf) : undefined;
    return of?.type;
  }

  const builtInstances = new Map<Entity, Json>();
  const building = new Set<Entity>();
  function buildInstance(entity: Entity): Json {
    const done = builtInstances.get(entity);
    if (done) return done;
    if (building.has(entity)) {
      error(`${entity.name}: circular Instance`, entity);
      return {};
    }
    building.add(entity);
    const of = entity.instanceOf ? schemaOf(entity.instanceOf) : undefined;
    const root = entity.instanceOf ? filled(entity.instanceOf) : undefined;
    const json: Json = {};
    if (!of) {
      const own = whyNotGiven(entity.instanceOf ?? '');
      error(
        own
          ? `InstanceOf ${entity.instanceOf} cannot be built on: ${own}`
          : `InstanceOf ${entity.instanceOf} is not found`,
        entity,
      );
    } else if (!root) {
      error(
        `InstanceOf ${entity.instanceOf} cannot be built on: ${why(entity.instanceOf ?? '')}`,
        entity,
      );
    } else {
      const isResource = of.kind === 'resource';
      if (isResource) {
        json.resourceType = of.type;
        json.id = entity.id ?? entity.name;
        if (of.derivation === 'constraint') json.meta = { profile: [of.url] };
        // SUSHI gives a definition its canonical url when the resource has one.
        if (entity.usage === 'Definition' && root.elements?.url && options.canonical) {
          json.url = `${options.canonical}/${of.type}/${json.id}`;
        }
      }
      const state: InstanceState = { root, last: new Map(), slices: new WeakMap() };
      preloadSlices(json, root, state, namedSlices(entity.rules));
      for (const rule of entity.rules) {
        if (rule.constructorName !== 'AssignmentRule') {
          if (rule.constructorName !== 'CaretValueRule') {
            warn(`${rule.constructorName} in an Instance is ignored`, rule);
          }
          continue;
        }
        assign(json, splitPath(rule.path), rule, state);
      }
      implied(json, root, state);
      pointReferencesToContained(json);
    }
    building.delete(entity);
    builtInstances.set(entity, json);
    return json;
  }

  interface InstanceState {
    root: Node;
    // `[+]` / `[=]`: the last index used under a path.
    last: Map<string, number>;
    // Which items of an array were put there for which slice.
    slices: WeakMap<unknown[], Map<string, number[]>>;
  }

  function assign(json: Json, path: PathPart[], rule: Rule, state: InstanceState) {
    const parts = path.map((p) => ({ ...p }));
    let cursor: Json = json;
    let prefix = '';
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i] as PathPart;
      if (part.slice) part.slice = instanceSlice(state.root, parts.slice(0, i), part);
      const isLast = i === parts.length - 1;
      const element = elementAt(state.root, parts.slice(0, i + 1), filled);
      const owner = i ? elementAt(state.root, parts.slice(0, i), filled) : state.root;
      if (!element || prohibited(owner, part.name, element)) {
        error(missing(rule.path, element ? undefined : owner), rule);
        return;
      }
      const isArray = element.array || part.index !== undefined || part.slice !== undefined;
      // An element its owner only restates is said to repeat by the type of the owner: with
      // a type that cannot be used that is not known, and the rule that sets it is told.
      if (!isArray && element.array === undefined && owner?.type && unusable.has(owner.type)) {
        error(missing(rule.path, owner), rule);
        return;
      }
      const value = isLast ? instanceValue(rule, element.type, element) : undefined;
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
  function instanceSlice(root: Node, before: PathPart[], part: PathPart): string {
    const name = part.slice as string;
    const sliced = elementAt(root, [...before, { ...part, slice: undefined }], filled);
    if (!sliced || slicesOf(sliced)?.[name]) return name;
    const found = sliceName(sliced, undefined, name);
    if (found !== name || sliced.type !== 'Extension') return found;
    const ref = aliases.get(name) ?? name;
    return byName.get(ref)?.url ?? schemaOf(ref)?.url ?? ref;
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

  function instanceValue(rule: Rule, type: string | undefined, element?: Node): unknown {
    // An Instance named `39252` parses as a number: SUSHI looks it up by the raw text.
    // The parser does not mark it as an Instance then; a resource element says it is one.
    const raw = String(rule.rawValue ?? rule.value);
    const instanceName =
      rule.isInstance ||
      (type && isResourceType(type) && typeof rule.value !== 'object' && instanceByName.has(raw))
        ? raw
        : undefined;
    if (instanceName !== undefined) {
      const target = instanceByName.get(instanceName);
      if (!target) {
        error(`Instance ${instanceName} is not found`, rule);
        return undefined;
      }
      const built = structuredClone(buildInstance(target));
      if (resourceTypeOf(target) && type && !isResourceType(type)) {
        delete built.resourceType;
        delete built.id;
      }
      return built;
    }
    const value = fhirValue(rule.value, type, names);
    const target = referencedInstance(rule.value);
    // An Instance whose type is not found has its own error: its type is not judged here.
    const targetType = target ? resourceTypeOf(target) : undefined;
    if (targetType && element?.refers?.length) {
      const allowed = element.refers.some((r) => {
        const of = r.profile ? schemaOf(r.profile) : undefined;
        return of?.type === undefined || of.type === targetType || basedOn(targetType, of);
      });
      if (!allowed) {
        error(
          `The type "Reference(${targetType})" does not match any of the allowed types: ${element.refers.map((r) => `Reference(${r.profile})`).join(', ')}`,
          rule,
        );
        return undefined;
      }
    }
    return value;
  }

  function referencedInstance(value: unknown): Entity | undefined {
    if (value === null || typeof value !== 'object' || value.constructor?.name !== 'FshReference') {
      return undefined;
    }
    return instanceByName.get(String((value as Json).reference));
  }

  // A schema and the schemas it is based on, the nearest first, and how the walk ended.
  const basesOfSchema = (schema: FHIRSchema) =>
    basesOfSync(schema, { baseOf: (s) => s.base, resolve: (base, from) => schemaOf(base, from) });
  const isResourceType = (type: string) => schemaOf(type)?.kind === 'resource';

  // An abstract type as a target (`Reference(Resource)`) allows the types based on it. It
  // refuses only what is told: the target is not abstract, or the bases of the type were
  // walked to the one that has no base and the target is not among them. A type without a
  // definition, a base that is not found, bases in a circle: not told, not refused.
  function basedOn(type: string, target: FHIRSchema): boolean {
    const definition = target.derivation === 'constraint' ? schemaOf(target.type) : target;
    if (definition && definition.abstract !== true) return false;
    const resource = schemaOf(type);
    if (!resource) return true;
    const { chain, end } = basesOfSchema(resource);
    return chain.some((s) => s.type === target.type) || end !== 'root';
  }

  // What the profile fixes on the elements the Instance has, or must have: SUSHI fills
  // these in by itself (`setImpliedPropertiesOnInstance`).
  function implied(json: Json, node: Node, state: InstanceState) {
    for (const [name, element] of Object.entries(node.elements ?? {})) {
      const required = node.required?.includes(name);
      const assigned = (element.fixed ?? element.pattern)?.value;
      // A slice or a profile restates an element without `array`: the type still says it.
      // Asked only where the answer is used: an element nothing is filled in needs no type,
      // nor does one a rule already made a list of.
      const isArray = () =>
        element.array ??
        (Array.isArray(json[name]) ||
          (node.type ? filled(node.type)?.elements?.[name]?.array : undefined));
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
            const inner = schema.url ? merged(String(schema.url)) : schema;
            if (inner) implied(item, inner, state);
          }
        }
        if (list.length === 0) delete json[name];
      }
      if (json[name] === undefined && required && element.elements) {
        // A required element the profile says something inside: SUSHI makes it.
        const made: Json = {};
        implied(made, element, state);
        if (Object.keys(made).length) json[name] = isArray() ? [made] : made;
      }
      const value = json[name];
      if (value && typeof value === 'object' && element.elements) {
        for (const item of Array.isArray(value) ? value : [value]) {
          if (item && typeof item === 'object') implied(item as Json, element, state);
        }
      }
    }
  }

  // --- run ------------------------------------------------------------------------------
  const structureDefinitions: Json[] = [];
  for (const entity of structures) {
    currentRules = entity.rules;
    compileStructure(entity);
    const sd = written.get(entity);
    if (sd) structureDefinitions.push(sd);
  }
  const terminology = [...valueSets.map(compileValueSet), ...codeSystems.map(compileCodeSystem)];
  const out: CompiledInstance[] = instances.map((entity) => {
    const of = entity.instanceOf ? schemaOf(entity.instanceOf) : undefined;
    return {
      name: entity.name,
      usage: entity.usage ?? 'Example',
      // Not found stays named: the validator then reports the profile as unknown (fs701)
      // instead of passing an empty resource.
      instanceOf: of?.url ?? entity.instanceOf,
      ...at(entity),
      resource: buildInstance(entity),
    };
  });
  for (const ref of needed) if (!told.has(ref)) error(`${ref} cannot be used: ${why(ref)}`);
  return { structureDefinitions, terminology, instances: out, errors, warnings };
}

// What a schema says about the element at `parts`, the types followed: the element of
// the schema merged with the element of the definition of its type.
// The profile forbids the element (`value[x] 0..0`, `valueQuantity 0..0`) or left its
// choice without this type: an Instance cannot set it (SUSHI: "does not exist").
function prohibited(owner: Node | undefined, name: string, element: Node): boolean {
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

const EXTENSION_SLOTS = new Set(['extension', 'modifierExtension']);

// The compiler works with ordinary slicing; the schemas of the packages write the slices of
// `extension` / `modifierExtension` in their own form (DESIGN.md §3.8). The merged schema
// shares objects with the schemas of the packages: a new tree is built, nothing is changed.
function asSlicing(node: Node): Node {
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

const isPrimitiveType = (type: string | undefined): boolean =>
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
function contextCarets(rules: Rule[]): Array<{ type: string; expression: string }> {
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

function caretValue(entity: Entity, caret: string): string | undefined {
  const rule = entity.rules.find(
    (r) => r.constructorName === 'CaretValueRule' && r.path === '' && r.caretPath === caret,
  );
  return typeof rule?.value === 'string' ? rule.value : undefined;
}

// An assigned value over what is there: objects are merged, anything else replaced.
function mergeValue(existing: unknown, value: unknown): unknown {
  if (isObject(existing) && isObject(value)) return { ...existing, ...value };
  return value;
}

// A value the profile implies, under what the Instance states: the Instance wins.
function fillIn(existing: unknown, implied: unknown): unknown {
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
function pointReferencesToContained(json: Json) {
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

const isObject = (v: unknown): v is Json =>
  v !== null && typeof v === 'object' && !Array.isArray(v);
const unique = <T>(xs: T[]) => [...new Set(xs)];
const upperFirst = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const key = (parts: PathPart[]) =>
  parts.map((p) => `${p.name}${p.choice ? '[x]' : ''}${p.slice ? `[${p.slice}]` : ''}`).join('.');
const samePath = (a: PathPart[], b: PathPart[]) => key(a) === key(b);
const samePrefix = (parts: PathPart[], prefix: PathPart[]) =>
  parts.length > prefix.length && samePath(parts.slice(0, prefix.length), prefix);
