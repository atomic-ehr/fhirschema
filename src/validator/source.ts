// Where definitions come from (DESIGN.md §11.2): one function, `resolve`.
//
// validate() asks one function for every definition it does not hold — `resolve(url,
// { version?, sourceContext? })` → a schema, or undefined when there is none. What stands
// behind it is the caller's choice, built from the wrappers here: a package manager
// (`fromFcm`), schemas in memory (`fromSchemas`), a cache in memory or in files
// (`withMemoryCache`, `withFileCache`), several of them in order (`firstOf`). validate
// keeps the answers of one validation only; what lives longer lives in a cache
// (`ctx.cache` of @atomic-ehr/core/runtime) — nothing is kept by a module or by a wrapper.
// fhirschema goes to no network itself: the package manager does, when its own
// configuration says so (fcm: `resolveMissing`).

import { createHash } from 'node:crypto';
import { type Cache, createCache } from '@atomic-ehr/core/runtime';
import { CONVERTER_VERSION, translate } from '../converter/index.js';
import type { FHIRSchema, StructureDefinition } from '../converter/types.js';
import { createRegistry, type Registry } from './registry.js';
import { coreNameOf, coreUrl, isTypeName } from '../converter/core-url.js';

export type PackageRef = { name: string; version: string };

/** The package a schema says it is from. */
export function packageRefOf(schema: FHIRSchema | undefined): PackageRef | undefined {
  return schema?.package_name && schema.package_version
    ? { name: schema.package_name, version: schema.package_version }
    : undefined;
}

/**
 * How the walk looks a definition up: the reference as written (`Patient`, `url`,
 * `url|version`) and the schema it is written in (its package is the context). Built by
 * validate over the one `DefinitionResolver` it was given — every lookup of a validation,
 * the settings and the FHIRPath type model included, goes through it.
 */
export type SchemaLookup = (ref: string, from?: FHIRSchema) => Promise<FHIRSchema | undefined>;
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
    const name = coreNameOf(url);
    if (found || name === undefined) return found;
    // By the name of the type only — as the registry keys a schema: a profile (a
    // constraint) is found by its url, never by its name.
    const byName = findVersion(name, options?.version, within);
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
  /** The entry of the definition: where it is, in which package. A miss is NOT_FOUND / NO_MATCH. */
  resolveEntry(url: string, options?: ResolveOptions): Promise<PackageEntry>;
  /** The resource of that entry — read from the layer that found it, never looked up again. */
  read(entry: PackageEntry): Promise<unknown>;
  /**
   * A number that changes when an answer of the manager may have changed — a package added,
   * replaced, fetched. It is a part of every key fhirschema keeps a definition under: what
   * was kept before a change does not answer after it. A manager that never changes has none.
   */
  revision?(): number;
}

/** The revision of a manager; 0 for one that has none. Not a number is an error. */
export function revisionOf(manager: PackageManager): number {
  if (manager.revision === undefined) return 0;
  const revision = manager.revision();
  if (typeof revision !== 'number' || !Number.isFinite(revision)) {
    throw new Error(`fhirschema: ctx.fcm.revision() answers a number, got ${String(revision)}`);
  }
  return revision;
}

/** What `resolveEntry` answers (fcm's IndexEntry has these and more). */
export interface PackageEntry {
  id: string;
  resourceType: string;
  package?: PackageRef;
  /** The canonical and version of the resource, when the manager says them (fcm does). */
  url?: string;
  version?: string;
}

/**
 * How many definitions a cache keeps — answers by the question, translations by the
 * definition. More than any set of packages holds. Past it the least recently used goes; a
 * definition asked again after that is translated again, and is another object.
 */
export const DEFINITIONS_KEPT = 100_000;

// The namespaces of fhirschema's definitions in a cache. A name is taken with the same
// options every time, so each is taken here and nowhere else.
//  - answers: by the exact question (url, version, the package it is asked from);
//  - translations: by the definition it is (package, url, version) — one definition, one
//    object, whatever question found it. Shared by contexts over the same packages
//    (`createContext({ translations })`), a definition is translated once for all of them.
const answersOf = (cache: Cache) =>
  cache.namespace<FHIRSchema>('fhirschema.schemas', { max: DEFINITIONS_KEPT });
const translationsOf = (cache: Cache) =>
  cache.namespace<FHIRSchema>('fhirschema.translations', { max: DEFINITIONS_KEPT });

// The package first: `dropTranslations` forgets by this prefix.
const translationKey = (
  pkg: PackageRef | undefined,
  url: string,
  version: string | undefined,
  revision: number,
) => JSON.stringify([pkg?.name ?? null, pkg?.version ?? null, url, version ?? null, revision]);

// How fcm says "there is no such definition" — a miss, not an error: an FcmError whose
// `code` is NOT_FOUND (no such url) or NO_MATCH (not under that version / package). Read by
// its code, never by its message.
const NOT_FOUND_CODES = new Set(['NOT_FOUND', 'NO_MATCH']);
function isNotFound(error: unknown): boolean {
  const code =
    error !== null && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
  return typeof code === 'string' && NOT_FOUND_CODES.has(code);
}

/**
 * A definition was found but cannot be used: the package manager answered the url with a
 * resource that is not a StructureDefinition, or the StructureDefinition does not translate.
 * Not a miss — the definition is there and broken — so it is thrown, with where it is from.
 */
export class DefinitionError extends Error {
  readonly code: 'NOT_A_STRUCTURE_DEFINITION' | 'TRANSLATE_FAILED';
  readonly canonical: string;
  readonly package: PackageRef | undefined;
  constructor(
    code: DefinitionError['code'],
    canonical: string,
    pkg: PackageRef | undefined,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'DefinitionError';
    this.code = code;
    this.canonical = canonical;
    this.package = pkg;
  }
}

const packageText = (pkg: PackageRef | undefined) => (pkg ? ` (${pkg.name}#${pkg.version})` : '');

/**
 * A package manager: asks it, translates the StructureDefinition it answers with and says
 * which package it is from. Not found is undefined. A resource that is not a
 * StructureDefinition, or one that does not translate, is a DefinitionError; any other error
 * of the manager is thrown as it is. Only translations are kept — a failure is not. They are
 * kept in `translations` (a cache: `ctx.cache`, or one shared by several contexts), under
 * the revision of the manager.
 */
export function fromFcm(
  manager: PackageManager,
  translations: Cache = createCache(),
): DefinitionResolver {
  // One definition, one schema: the same StructureDefinition met through two questions (by
  // url and by name, from two packages) is translated once — the validator joins what it
  // reaches by more than one route by identity.
  const kept = translationsOf(translations);
  return async (url, options) => {
    // The revision is read before the manager is asked, and a translation is kept under it
    // only while the manager still says it. An answer the manager changed under — a package
    // fetched to give it, a package replaced meanwhile — is given to who asked and not kept:
    // under the revision of the question it is not what was there, under the new one nobody
    // asked for it yet.
    const revision = revisionOf(manager);
    const unchanged = () => revisionOf(manager) === revision;
    let entry: PackageEntry;
    try {
      entry = await manager.resolveEntry(url, options);
    } catch (e) {
      if (isNotFound(e)) return undefined;
      throw e;
    }
    // An entry that names its definition (fcm's does) finds a translation without reading
    // the resource again.
    if (entry.url !== undefined && unchanged()) {
      const known = await kept.get(
        translationKey(entry.package, entry.url, entry.version, revision),
      );
      if (known) return known;
    }
    // One lookup: the resource is read from the entry that was found — a second search could
    // answer from another layer. An entry without its resource is an error, not a miss.
    const resource = (await manager.read(entry)) as StructureDefinition | undefined;
    if (resource === undefined || resource === null) {
      throw new DefinitionError(
        'NOT_A_STRUCTURE_DEFINITION',
        url,
        entry.package,
        `fhirschema: ${url}${packageText(entry.package)} has an entry but no resource`,
      );
    }
    if (resource.resourceType !== 'StructureDefinition') {
      throw new DefinitionError(
        'NOT_A_STRUCTURE_DEFINITION',
        url,
        entry.package,
        `fhirschema: ${url}${packageText(entry.package)} is a ${String(resource.resourceType)}, not a StructureDefinition`,
      );
    }
    const pkg = entry.package
      ? { package_name: entry.package.name, package_version: entry.package.version }
      : {};
    const translated = (): FHIRSchema => {
      try {
        return translate({ ...resource, ...pkg } as StructureDefinition);
      } catch (e) {
        throw new DefinitionError(
          'TRANSLATE_FAILED',
          url,
          entry.package,
          `fhirschema: ${url}${packageText(entry.package)} does not translate: ${(e as Error)?.message ?? String(e)}`,
          { cause: e },
        );
      }
    };
    // Asked after the last await: nothing changes between this and what is kept.
    if (!unchanged()) return translated();
    const key = translationKey(entry.package, resource.url ?? url, resource.version, revision);
    // Translated once, also for two questions at once; a failure is not kept.
    return kept.getOrSet(key, translated);
  };
}

/**
 * Forgets what one package translated: the definitions of a package that changes under the
 * same name and version (the FSH a person edits) are translated again, those of the other
 * packages are kept. `translations` is the cache they are kept in. The answers a context
 * already gave are its own (`ctx.cache`): after a change, make a new context or clear its
 * cache — a manager that says its `revision` needs neither.
 */
export async function dropTranslations(translations: Cache, pkg: PackageRef): Promise<void> {
  const prefix = `${JSON.stringify([pkg.name, pkg.version]).slice(0, -1)},`;
  await translationsOf(translations).deleteWhere((key) => key.startsWith(prefix));
}

/**
 * Keeps answers in memory — in `cache` — by the exact question and the revision of what
 * answers; a question being asked is shared, so validations running at once wait for one
 * answer. A miss and an error are not kept: the next question asks again. Nor is an answer
 * `revision` changed under: it is given to who asked.
 */
export function withMemoryCache(
  resolve: DefinitionResolver,
  options: { cache?: Cache; revision?: () => number } = {},
): DefinitionResolver {
  const answers = answersOf(options.cache ?? createCache());
  const revision = options.revision ?? (() => 0);
  // async: a revision that throws is a rejection of the question, as every other error is.
  return async (url, opts) => {
    // Read before the question is asked: the answer is kept under the revision it was asked
    // at, and only when that is still the revision once it is there.
    const asked = revision();
    return answers.getOrSet(
      JSON.stringify([asked, definitionKey(url, opts)]),
      () => resolve(url, opts),
      { ttl: () => (revision() === asked ? Number.POSITIVE_INFINITY : 0) },
    );
  };
}

/**
 * Keeps answers in files — one file per question, the file name a hash of the key, the key
 * kept in the file. `namespace` names the set of packages behind `resolve`: the same question
 * without a version means different things over R4 and R5. A miss and an error are not
 * written.
 *
 * The files are of one set of packages — the one `namespace` names, the one behind `resolve`
 * when the first question is asked. Once `revision` says the set has changed (a package
 * added, fetched, replaced), `namespace` no longer names it: from then on the files are
 * neither read nor written, and `resolve` answers. Another set is another `namespace`.
 */
export function withFileCache(
  resolve: DefinitionResolver,
  options: { dir: string; namespace: string; pool?: Cache; revision?: () => number },
): DefinitionResolver {
  const { dir, namespace } = options;
  const revision = options.revision ?? (() => 0);
  // One definition, one object: what is read from a file and what `resolve` answers are
  // joined by the definition they are (package, url, version) — the validator joins what it
  // reaches by more than one route by identity, so two questions for one definition must
  // not get two copies of it.
  // The pool is the cache of translations when one is given (`createContext`): the same key.
  const pool = translationsOf(options.pool ?? createCache());
  // `asked` is the revision the question was asked at — the one the files are of: what is
  // joined and kept is kept under it, never under the revision of a later moment.
  const pooled = (schema: FHIRSchema, asked: number): Promise<FHIRSchema> =>
    pool.getOrSet(
      translationKey(
        schema.package_name !== undefined && schema.package_version !== undefined
          ? { name: schema.package_name, version: schema.package_version }
          : undefined,
        schema.url ?? '',
        schema.version,
        asked,
      ),
      () => schema,
    );
  // The revision of the set of packages the files are of: that of the first question.
  let filed: number | undefined;
  return async (url, opts) => {
    const asked = revision();
    filed ??= asked;
    if (asked !== filed) return resolve(url, opts);
    const key = definitionKey(url, opts, namespace);
    const file = `${dir}/${createHash('sha256').update(key).digest('hex')}.json`;
    const { mkdir, readFile, rename, writeFile } = await import('node:fs/promises');
    // A file that is not there is not asked yet; one that cannot be read or is not JSON is an
    // error — a cache that silently forgets is no cache.
    let text: string | undefined;
    try {
      text = await readFile(file, 'utf8');
    } catch (e) {
      if ((e as { code?: unknown } | null)?.code !== 'ENOENT') {
        throw new Error(`fhirschema: the schema cache ${file} cannot be read`, { cause: e });
      }
    }
    if (text !== undefined) {
      let saved: { key?: string; schema?: FHIRSchema };
      try {
        saved = JSON.parse(text) as { key?: string; schema?: FHIRSchema };
      } catch (e) {
        throw new Error(`fhirschema: the schema cache ${file} is not JSON`, { cause: e });
      }
      if (saved.key === key && saved.schema) return pooled(saved.schema, asked);
    }
    const answer = await resolve(url, opts);
    if (!answer) return answer;
    // Answered by a set that changed while it answered: not what the files are of.
    if (revision() !== asked) return answer;
    // Whole or not at all: a temp file beside it, then renamed.
    await mkdir(dir, { recursive: true });
    const temp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
    await writeFile(temp, JSON.stringify({ key, schema: answer }));
    await rename(temp, file);
    return pooled(answer, asked);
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

/**
 * A reference as the walk writes it, turned into the question `resolve` is asked: a type
 * name (`Patient`) is the core url of that name; `url|version` is the url and the version.
 */
/**
 * One question out of a reference as written (`Patient`, `url`, `url|version`) and what is
 * asked besides it: the url, and the options with the version of the reference in them. A
 * reference that names one version asked with another is not chosen between — an error.
 */
export function questionOf(
  ref: string,
  asked?: ResolveOptions,
): { url: string; options?: ResolveOptions } {
  const { url, version } = refOfQuestion(ref);
  if (version === undefined) return asked ? { url, options: asked } : { url };
  if (asked?.version !== undefined && asked.version !== version) {
    throw new Error(
      `fhirschema: ${ref} is asked with another version too (${asked.version}) — name one`,
    );
  }
  return { url, options: { ...asked, version } };
}

export function refOfQuestion(ref: string): { url: string; version?: string } {
  // The version is cut off first: `Patient|4.0.1` names the type Patient, as `Patient` does.
  const at = ref.indexOf('|');
  const named = at < 0 ? ref : ref.slice(0, at);
  const version = at < 0 ? '' : ref.slice(at + 1);
  return { url: isTypeName(named) ? coreUrl(named) : named, ...(version ? { version } : {}) };
}
