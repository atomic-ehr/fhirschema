// The state of one compilation: what the FSH has, what was compiled, how a definition is found.

import { mergeFHIRSchemaChain, resolveFHIRSchemaChain } from '../converter/merge.js';
import type { FHIRSchema } from '../converter/types.js';
import type { Entity, FshDoc, Rule } from './ast.js';
import { resourceTypeOf } from './compile-instances.js';
import { compileStructure } from './compile-structures.js';
import { asSlicing, caretValue } from './compile-tree.js';
import type { CompileMessage, CompileOptions, Json, Node } from './compile-types.js';
import { SD } from './compile-types.js';
import type { ValueNames } from './values.js';

export const at = (rule: { sourceInfo?: Rule['sourceInfo'] } | undefined) => ({
  file: rule?.sourceInfo?.file,
  line: rule?.sourceInfo?.location?.startLine,
});

// The state of one compilation: what the FSH has, what was compiled of it, and how a
// definition is found. Every function below that needs it takes it first.
export function createCompilation(docs: FshDoc[], options: CompileOptions) {
  const errors: CompileMessage[] = [];
  const warnings: CompileMessage[] = [];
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
    if (mine && structures.includes(mine.entity)) return compileStructure(run, mine.entity);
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
      return `${resourceTypeOf(run, instance) ?? 'Resource'}/${instance.id ?? instance.name}`;
    },
    canonical: (name) => byName.get(name)?.url ?? schemaOf(name)?.url,
  };

  const inProgress = new Set<Entity>();
  const written = new Map<Entity, Json>();

  const builtInstances = new Map<Entity, Json>();
  const building = new Set<Entity>();

  const run = {
    options,
    errors,
    warnings,
    error,
    warn,
    structures,
    valueSets,
    codeSystems,
    invariants,
    instances,
    aliases,
    byName,
    instanceByName,
    compiled,
    lastDiscriminator,
    schemaOf,
    whyNotGiven,
    urlOf,
    unusable,
    needed,
    told,
    why,
    missing,
    merged,
    filled,
    names,
    inProgress,
    written,
    builtInstances,
    building,
    // The rules of the entity being compiled — for sub-extensions defined in place.
    currentRules: [] as Rule[],
    // Set while an only rule writes its variants: those are types, not type slices.
    variantByOnly: false,
  };
  return run;
}

export type Compilation = ReturnType<typeof createCompilation>;
