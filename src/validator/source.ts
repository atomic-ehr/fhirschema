// Where definitions come from (DESIGN.md §11.2): a source and a cache.
//
// The walk of the data is synchronous and reads only schemas already in memory. What it
// does not find is written down; after the walk the misses are asked at once — the cache,
// then the source — each answer is translated, kept, and what it refers to is asked in the
// same round. Then the data is walked again. fhirschema goes to no network itself: the
// source does, when its own configuration says so (fcm: `resolveMissing`).

import { createHash } from 'node:crypto';
import { CONVERTER_VERSION, translate } from '../converter/index.js';
import type { FHIRSchema, StructureDefinition } from '../converter/types.js';
import { refsOfSchema } from './manager.js';
import { createRegistry, type Registry, type RegistryPackage } from './registry.js';

export type PackageRef = { name: string; version: string };
export type SourceOptions = { version?: string; sourceContext?: { package?: PackageRef } };

/** A StructureDefinition (translated here) or a schema, and the package it is from. */
export type SourceAnswer = (StructureDefinition | FHIRSchema) & {
  package_name?: string;
  package_version?: string;
};

/**
 * What the validator asks for a definition it does not hold. The package manager fcm
 * (`CanonicalManager` of @atomic-ehr/fhir-canonical-manager) is one; a miss is
 * `undefined` or a throw.
 */
export interface DefinitionSource {
  resolve(url: string, options?: SourceOptions): Promise<unknown>;
  /**
   * The package the answer is from — fcm answers `resolve` with the resource as written
   * and says where it is from here. A source whose answers carry `package_name` /
   * `package_version` need not have it.
   */
  resolveEntry?: (url: string, options?: SourceOptions) => Promise<{ package?: PackageRef }>;
}

/** Translated schemas, so a definition is translated once. */
export interface SchemaCache {
  get(key: string): FHIRSchema | undefined | Promise<FHIRSchema | undefined>;
  set(key: string, schema: FHIRSchema): void | Promise<void>;
}

/** The key of a question: what is asked, in which package, by which converter. */
export function cacheKey(ref: string, within?: PackageRef): string {
  const pkg = within ? `${within.name}#${within.version}` : '-';
  return `${ref} ${pkg} v${CONVERTER_VERSION}`;
}

export function memorySchemaCache(): SchemaCache {
  const map = new Map<string, FHIRSchema>();
  return { get: (key) => map.get(key), set: (key, schema) => void map.set(key, schema) };
}

/** One file per key (the file name is a hash of the key); the key is kept in the file. */
export function fileSchemaCache(dir: string): SchemaCache {
  const file = (key: string) => `${dir}/${createHash('sha256').update(key).digest('hex')}.json`;
  return {
    async get(key) {
      const { readFile } = await import('node:fs/promises');
      try {
        const saved = JSON.parse(await readFile(file(key), 'utf8')) as { schema?: FHIRSchema };
        return saved.schema;
      } catch {
        return undefined;
      }
    },
    async set(key, schema) {
      const { mkdir, writeFile } = await import('node:fs/promises');
      await mkdir(dir, { recursive: true });
      await writeFile(file(key), JSON.stringify({ key, schema }));
    },
  };
}

const CORE_PREFIX = 'http://hl7.org/fhir/StructureDefinition/';

/**
 * A source in memory — for tests and for a caller who has the schemas already: a list of
 * schemas, a Map (url or name → schema), a lookup function. It is asked the way fcm is —
 * asynchronously, between walks, through the cache: there is one way, not a second one for
 * schemas in memory. A core url (`…/StructureDefinition/Patient`) is also looked up by the
 * name of the type.
 */
export function sourceOf(
  input:
    | FHIRSchema[]
    | Map<string, FHIRSchema>
    | Registry
    | ((ref: string) => FHIRSchema | undefined),
): DefinitionSource {
  let find: (ref: string, within?: PackageRef) => FHIRSchema | undefined;
  if (typeof input === 'function') find = (ref) => input(ref);
  else if (input instanceof Map) find = (ref) => input.get(ref);
  else if (Array.isArray(input)) {
    const registry = createRegistry({
      packages: [{ name: 'memory', version: '0', schemas: input }],
    });
    find = (ref) => registry.resolve(ref);
  } else find = registryFinder(input);
  return {
    resolve: async (url, options) => {
      const pinned = options?.version ? `${url}|${options.version}` : url;
      const within = options?.sourceContext?.package;
      const found = find(pinned, within);
      if (found || !url.startsWith(CORE_PREFIX)) return found;
      // By the name of the type only — as the registry keys a schema: a profile (a
      // constraint) is found by its url, never by its name.
      const name = url.slice(CORE_PREFIX.length);
      const byName = find(options?.version ? `${name}|${options.version}` : name, within);
      return byName && byName.derivation !== 'constraint' ? byName : undefined;
    },
  };
}

// A registry of packages answers as it would in a walk: in the package the reference is
// written in (`sourceContext`), and the answer says which package it is from.
function registryFinder(
  registry: Registry,
): (ref: string, within?: PackageRef) => FHIRSchema | undefined {
  return (ref, within) => {
    const from = within
      ? ({ package_name: within.name, package_version: within.version } as FHIRSchema)
      : undefined;
    const found = registry.resolve(ref, from);
    if (!found || found.package_name) return found;
    const pkg = registry.packageOf(found);
    return pkg ? { ...found, package_name: pkg.name, package_version: pkg.version } : found;
  };
}

// ─── rounds ────────────────────────────────────────────────────────────────

export type Miss = { ref: string; within?: PackageRef };

/** What a context has learned from its source: kept across validations with it. */
export interface Learned {
  registry: Registry;
  /** Questions asked already — a miss is asked once per context. */
  asked: Set<string>;
}

export function emptyLearned(): Learned {
  return { registry: createRegistry({ packages: [] }), asked: new Set() };
}

function splitCanonical(ref: string): [string, string | undefined] {
  const at = ref.indexOf('|');
  return at < 0 ? [ref, undefined] : [ref.slice(0, at), ref.slice(at + 1) || undefined];
}

const CORE_TYPE = /^[A-Za-z][A-Za-z0-9]*$/;

/**
 * Asks the misses of a walk — the cache, then the source — and what each answer refers
 * to. Returns the new registry; `learned` is updated. An answer for a reference written in
 * a package, without a version, becomes a dependency of that package (the source chose it
 * by that package's dependencies).
 */
export async function askMisses(
  source: DefinitionSource,
  cache: SchemaCache,
  learned: Learned,
  misses: Miss[],
): Promise<number> {
  const byPackage = new Map<string, RegistryPackage>();
  const packageOf = (ref: PackageRef): RegistryPackage => {
    const key = `${ref.name}#${ref.version}`;
    let pkg = byPackage.get(key);
    if (!pkg) {
      pkg = { name: ref.name, version: ref.version, schemas: [] };
      byPackage.set(key, pkg);
    }
    return pkg;
  };
  const queue = [...misses];
  let found = 0;
  while (queue.length > 0) {
    const { ref, within } = queue.shift() as Miss;
    const key = cacheKey(ref, within);
    if (learned.asked.has(key)) continue;
    learned.asked.add(key);
    // A type name (`Patient`) is the core definition of that name.
    const canonical = CORE_TYPE.test(ref) ? `http://hl7.org/fhir/StructureDefinition/${ref}` : ref;
    const [url, version] = splitCanonical(canonical);
    let schema = await cache.get(key);
    if (!schema) {
      let answer: SourceAnswer | undefined;
      const options: SourceOptions = {
        ...(version ? { version } : {}),
        ...(within ? { sourceContext: { package: within } } : {}),
      };
      try {
        answer = (await source.resolve(url, options)) as SourceAnswer | undefined;
        if (answer && source.resolveEntry && !answer.package_name) {
          const entry = await source.resolveEntry(url, options);
          if (entry?.package) {
            answer = {
              ...answer,
              package_name: entry.package.name,
              package_version: entry.package.version,
            };
          }
        }
      } catch {
        answer = undefined;
      }
      schema = answer ? toSchema(answer) : undefined;
      if (!schema) continue;
      await cache.set(key, schema);
    }
    const home =
      schema.package_name && schema.package_version
        ? { name: schema.package_name, version: schema.package_version }
        : { name: 'unknown', version: '0' };
    if (within && within.name !== home.name && !version) {
      const from = packageOf(within);
      from.dependencies = { ...from.dependencies, [home.name]: home.version };
    }
    packageOf(home).schemas.push(schema);
    found++;
    for (const next of refsOfSchema(schema)) queue.push({ ref: next, within: home });
  }
  if (byPackage.size > 0) learned.registry = learned.registry.with([...byPackage.values()]);
  return found;
}

function toSchema(answer: SourceAnswer): FHIRSchema | undefined {
  const pkg = { package_name: answer.package_name, package_version: answer.package_version };
  if ((answer as StructureDefinition).resourceType === 'StructureDefinition') {
    const sd = answer as StructureDefinition;
    try {
      return translate({ ...sd, ...(pkg.package_name ? pkg : {}) } as StructureDefinition);
    } catch {
      return undefined;
    }
  }
  // Already a schema: a profile that changes nothing below its root has no `elements`.
  const schema = answer as FHIRSchema;
  return typeof schema.url === 'string' ? schema : undefined;
}
