// Where definitions come from (DESIGN.md §11.2): one function, `resolve`.
//
// validate() asks one function for every definition it does not hold — `resolve(url,
// { version?, sourceContext? })` → a schema, or undefined when there is none. What stands
// behind it is the caller's choice, built from the wrappers here: a package manager
// (`fromFcm`), schemas in memory (`fromSchemas`), a cache in memory or in files
// (`withMemoryCache`, `withFileCache`), several of them in order (`firstOf`). validate
// keeps the answers of one validation only; what lives longer lives in the wrappers.
// fhirschema goes to no network itself: the package manager does, when its own
// configuration says so (fcm: `resolveMissing`).

import { createHash } from 'node:crypto';
import { CONVERTER_VERSION, translate } from '../converter/index.js';
import type { FHIRSchema, StructureDefinition } from '../converter/types.js';
import { refsOfSchema } from './manager.js';
import { createRegistry, type Registry, type RegistryPackage } from './registry.js';

export type PackageRef = { name: string; version: string };
export type ResolveOptions = { version?: string; sourceContext?: { package?: PackageRef } };

/**
 * Where validate() gets a definition: the canonical url (without `|version`), the version
 * when the reference names one, the package the reference is written in. The answer is a
 * schema — with `package_name` / `package_version` when it comes from a package — or
 * undefined. A throw is an error, not a miss: validate does not hide it.
 */
export type DefinitionResolver = (
  url: string,
  options?: ResolveOptions,
) => Promise<FHIRSchema | undefined>;

/** The key of one question in every cache: url, version, package, converter. */
export function definitionKey(url: string, options?: ResolveOptions, namespace?: string): string {
  const pkg = options?.sourceContext?.package;
  return JSON.stringify([
    namespace ?? null,
    url,
    options?.version ?? null,
    pkg?.name ?? null,
    pkg?.version ?? null,
    CONVERTER_VERSION,
  ]);
}

const CORE_PREFIX = 'http://hl7.org/fhir/StructureDefinition/';

/**
 * Schemas in memory — a list, a Map (url or name → schema), a registry of packages, a lookup
 * function. A core url (`…/StructureDefinition/Patient`) is also looked up by the name of
 * the type. A registry answers in the package the reference is written in and says which
 * package the answer is from (a copy; the schema of the registry is not changed).
 */
export function fromSchemas(
  input:
    | FHIRSchema[]
    | Map<string, FHIRSchema>
    | Registry
    | ((ref: string) => FHIRSchema | undefined),
): DefinitionResolver {
  let find: (ref: string, within?: PackageRef) => FHIRSchema | undefined;
  if (typeof input === 'function') find = (ref) => input(ref);
  else if (input instanceof Map) find = (ref) => input.get(ref);
  else if (Array.isArray(input)) {
    const registry = createRegistry({
      packages: [{ name: 'memory', version: '0', schemas: input }],
    });
    find = (ref) => registry.resolve(ref);
  } else find = registryFinder(input);
  // A version asked for: the key `url|version`, else the schema under `url` when its own
  // version is that one (a Map keyed by url only) — never another version.
  const findVersion = (ref: string, version: string | undefined, within?: PackageRef) => {
    if (!version) return find(ref, within);
    const pinned = find(`${ref}|${version}`, within);
    if (pinned) return pinned;
    const any = find(ref, within);
    return any?.version === version ? any : undefined;
  };
  return async (url, options) => {
    const within = options?.sourceContext?.package;
    const found = findVersion(url, options?.version, within);
    if (found || !url.startsWith(CORE_PREFIX)) return found;
    // By the name of the type only — as the registry keys a schema: a profile (a
    // constraint) is found by its url, never by its name.
    const byName = findVersion(url.slice(CORE_PREFIX.length), options?.version, within);
    return byName && byName.derivation !== 'constraint' ? byName : undefined;
  };
}

function registryFinder(
  registry: Registry,
): (ref: string, within?: PackageRef) => FHIRSchema | undefined {
  return (ref, within) => {
    const from = within
      ? ({ package_name: within.name, package_version: within.version } as FHIRSchema)
      : undefined;
    const found = registry.resolve(ref, from);
    if (!found) return found;
    // The package the registry holds the schema in is the answer's package: what the schema
    // says of itself may be partial (a name without a version), and then the next question —
    // its `base` — would be asked out of its package.
    const pkg = registry.packageOf(found);
    if (!pkg) return found;
    return found.package_name === pkg.name && found.package_version === pkg.version
      ? found
      : { ...found, package_name: pkg.name, package_version: pkg.version };
  };
}

/**
 * What `fromFcm` needs of a package manager: the `CanonicalManager` of
 * @atomic-ehr/fhir-canonical-manager has both (`resolveEntry` says which package, `resolve`
 * gives the resource).
 */
export interface PackageManager {
  resolveEntry(url: string, options?: ResolveOptions): Promise<{ package?: PackageRef }>;
  resolve(url: string, options?: ResolveOptions): Promise<unknown>;
}

// How fcm says "there is no such definition" — a miss, not an error.
const FCM_NOT_FOUND = /^(Cannot resolve canonical URL|No matching resource found)/;

/**
 * A package manager: asks it, translates the StructureDefinition it answers with and says
 * which package it is from. Not found is undefined; any other error is thrown. An answer
 * that is not a StructureDefinition, or that does not translate, is no definition.
 */
export function fromFcm(manager: PackageManager): DefinitionResolver {
  return async (url, options) => {
    let entry: { package?: PackageRef };
    try {
      entry = await manager.resolveEntry(url, options);
    } catch (e) {
      if (e instanceof Error && FCM_NOT_FOUND.test(e.message)) return undefined;
      throw e;
    }
    let resource: StructureDefinition | undefined;
    try {
      resource = (await manager.resolve(url, options)) as StructureDefinition | undefined;
    } catch (e) {
      // fcm's resolve asks its index again: "not found" there is a miss too.
      if (e instanceof Error && FCM_NOT_FOUND.test(e.message)) return undefined;
      throw e;
    }
    if (resource?.resourceType !== 'StructureDefinition') return undefined;
    const pkg = entry.package
      ? { package_name: entry.package.name, package_version: entry.package.version }
      : {};
    try {
      return translate({ ...resource, ...pkg } as StructureDefinition);
    } catch {
      return undefined;
    }
  };
}

/**
 * Keeps answers in memory, by the exact question; a question being asked is shared, so
 * validations running at once wait for one answer. A miss and an error are not kept: the
 * next question asks again.
 */
export function withMemoryCache(resolve: DefinitionResolver): DefinitionResolver {
  const answers = new Map<string, FHIRSchema>();
  const inflight = new Map<string, Promise<FHIRSchema | undefined>>();
  return async (url, options) => {
    const key = definitionKey(url, options);
    const known = answers.get(key);
    if (known) return known;
    const pending = inflight.get(key);
    if (pending) return pending;
    const question = resolve(url, options).then((answer) => {
      if (answer) answers.set(key, answer);
      return answer;
    });
    inflight.set(key, question);
    try {
      return await question;
    } finally {
      inflight.delete(key);
    }
  };
}

/**
 * Keeps answers in files — one file per question, the file name a hash of the key, the key
 * kept in the file. `namespace` names the set of packages behind `resolve` (and its
 * revision): the same question without a version means different things over R4 and R5.
 * A miss and an error are not written.
 */
export function withFileCache(
  resolve: DefinitionResolver,
  options: { dir: string; namespace: string },
): DefinitionResolver {
  const { dir, namespace } = options;
  return async (url, opts) => {
    const key = definitionKey(url, opts, namespace);
    const file = `${dir}/${createHash('sha256').update(key).digest('hex')}.json`;
    const { mkdir, readFile, writeFile } = await import('node:fs/promises');
    try {
      const saved = JSON.parse(await readFile(file, 'utf8')) as {
        key?: string;
        schema?: FHIRSchema;
      };
      if (saved.key === key && saved.schema) return saved.schema;
    } catch {
      // Not there yet.
    }
    const answer = await resolve(url, opts);
    if (answer) {
      await mkdir(dir, { recursive: true });
      await writeFile(file, JSON.stringify({ key, schema: answer }));
    }
    return answer;
  };
}

/** Asks each in turn; the next only when the one before has no answer. Errors are thrown. */
export function firstOf(...resolvers: DefinitionResolver[]): DefinitionResolver {
  return async (url, options) => {
    for (const resolve of resolvers) {
      const answer = await resolve(url, options);
      if (answer) return answer;
    }
    return undefined;
  };
}

// ─── rounds ────────────────────────────────────────────────────────────────

export type Miss = { ref: string; within?: PackageRef };

/**
 * What one validation has learned: each answer under the exact question it answers (the
 * reference as written, in the package it is written in) — never another version that
 * happens to be loaded — and the questions it has asked. Nothing of it outlives the
 * validation: a cache outside `resolve` does that.
 */
export interface Learned {
  /** Answers by `answerKey(ref, within)`: what the walk reads. */
  answers: Map<string, FHIRSchema>;
  /** The questions asked, by the same key: a miss is asked once in a validation. */
  asked: Set<string>;
  /** Everything answered, by package: the addresses of the settings are checked here. */
  registry: Registry;
}

export function emptyLearned(): Learned {
  return { answers: new Map(), asked: new Set(), registry: createRegistry({ packages: [] }) };
}

/** The key of a reference as the walk writes it: as written, in the package it is in. */
export function answerKey(ref: string, within?: PackageRef): string {
  return JSON.stringify([ref, within?.name ?? null, within?.version ?? null]);
}

function splitCanonical(ref: string): [string, string | undefined] {
  const at = ref.indexOf('|');
  return at < 0 ? [ref, undefined] : [ref.slice(0, at), ref.slice(at + 1) || undefined];
}

const CORE_TYPE = /^[A-Za-z][A-Za-z0-9]*$/;

/**
 * Asks the misses of a walk, and what each answer refers to (in the package of the
 * answer). Returns how many have an answer now; `learned` is updated. A reference is turned
 * into the question once: a type name (`Patient`) is the core url of that name, `url|v` is
 * the url and the version. In the registry, an answer for a reference written in a package,
 * without a version, becomes a dependency of that package (`resolve` chose it by that
 * package's dependencies).
 */
export async function askMisses(
  resolve: DefinitionResolver,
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
  let wave = [...misses];
  let found = 0;
  // In waves: the questions of a wave are asked at once; the references inside the answers
  // make the next wave. The answers are taken in the order of the questions, so the result
  // does not depend on which answer comes first.
  while (wave.length > 0) {
    const questions: { key: string; within?: PackageRef; version?: string; url: string }[] = [];
    for (const { ref, within } of wave) {
      const key = answerKey(ref, within);
      if (learned.asked.has(key)) continue;
      learned.asked.add(key);
      const canonical = CORE_TYPE.test(ref) ? `${CORE_PREFIX}${ref}` : ref;
      const [url, version] = splitCanonical(canonical);
      questions.push({ key, url, ...(within ? { within } : {}), ...(version ? { version } : {}) });
    }
    // An async wrapper: a resolve that throws at once still gives a promise, so every
    // question of the wave is awaited by Promise.all and none is left unhandled.
    const answers = await Promise.all(
      questions.map(async ({ url, version, within }) =>
        resolve(url, {
          ...(version ? { version } : {}),
          ...(within ? { sourceContext: { package: within } } : {}),
        }),
      ),
    );
    const next: Miss[] = [];
    questions.forEach(({ key, within, version }, i) => {
      const schema = answers[i];
      if (!schema) return;
      learned.answers.set(key, schema);
      const home =
        schema.package_name && schema.package_version
          ? { name: schema.package_name, version: schema.package_version }
          : undefined;
      if (within && home && within.name !== home.name && !version) {
        const from = packageOf(within);
        from.dependencies = { ...from.dependencies, [home.name]: home.version };
      }
      packageOf(home ?? { name: 'unknown', version: '0' }).schemas.push(schema);
      found++;
      for (const ref of refsOfSchema(schema)) next.push({ ref, ...(home ? { within: home } : {}) });
    });
    wave = next;
  }
  if (byPackage.size > 0) learned.registry = learned.registry.with([...byPackage.values()]);
  return found;
}
