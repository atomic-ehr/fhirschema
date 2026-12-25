// The context of fhirschema (DESIGN.md §5.1, §11.2): built once by the caller, passed first
// to every function. Every definition comes from the package manager `ctx.fcm`; fhirschema
// translates what it answers and keeps the translations (`ctx.fhirschema`). There is no
// second way in: no schemas given directly, no mode without a package manager.

import { type Cache, createCache } from '@atomic-ehr/core/runtime';
import type {
  FHIRPathEvaluator,
  FHIRPathTrace,
  ReferenceResolver,
  ResolveReference,
  TerminologyEvaluator,
  ValidateSettings,
} from './index.js';
import {
  type DefinitionResolver,
  fromFcm,
  type PackageManager,
  questionOf,
  revisionOf,
  withFileCache,
  withMemoryCache,
} from './source.js';

export interface Context {
  /** Where every definition comes from: fcm (`CanonicalManager`), or any manager like it. */
  fcm: PackageManager;
  /**
   * What fhirschema adds over fcm: a definition translated into a schema, and kept. Asked by
   * a canonical url, by `url|version`, or by the name of a type (`Patient`).
   */
  fhirschema: { resolve: DefinitionResolver };
  /**
   * What can be computed again is kept here, and nowhere else (`@atomic-ehr/core/runtime`):
   * the answers of `fhirschema.resolve`, the translations, what is computed from schema
   * nodes. Nothing is kept by a module. A cache belongs to one set of definitions — one
   * `fcm`; a context made by hand over other definitions takes its own (`createCache()`).
   * `await ctx.cache.clear()` forgets all of it.
   */
  cache: Cache;
  /**
   * The FHIRPath engine for invariants. Omitted — the default engine, its type model the
   * schemas of `ctx.fhirschema`; `false` — invariants are not evaluated.
   */
  fhirpath?: FHIRPathEvaluator | false;
  /** Answers the bindings `resolveDeferred` is given. */
  terminology?: TerminologyEvaluator;
  /** Answers the references to resources `resolveDeferred` is given. */
  references?: ReferenceResolver;
  /** What `resolve()` of an invariant finds beyond the resource and its Bundles. */
  resolveReference?: ResolveReference;
  /**
   * Where the `trace()` calls of the invariants go, for the default engine. Omitted — they
   * are dropped: the validator prints nothing, whatever the environment of the process says.
   */
  onTrace?: FHIRPathTrace;
  settings?: ValidateSettings;
}

export interface CreateContextOptions {
  fcm: PackageManager;
  /**
   * The cache of the context. Default: one of its own. Given — the one an application
   * shares between the libraries over the same `fcm` (`system()` of `@atomic-ehr/core/runtime`).
   */
  cache?: Cache;
  /**
   * Translations kept in files too: `dir`, and `namespace` — the set of packages behind
   * fcm and its revision (the same url without a version means another thing over R4 and
   * over R5). In memory they are always kept.
   */
  fileCache?: { dir: string; namespace: string };
  /**
   * The cache the translations are kept in, by package, url and version. Default: `cache`.
   * One given to several contexts over the same packages — each over its own `fcm` and its
   * own `cache` — translates each definition once for all of them; its owner drops what a
   * package that changed translated (`dropTranslations`).
   */
  translations?: Cache;
  fhirpath?: FHIRPathEvaluator | false;
  terminology?: TerminologyEvaluator;
  references?: ReferenceResolver;
  resolveReference?: ResolveReference;
  onTrace?: FHIRPathTrace;
  settings?: ValidateSettings;
}

// The fields `createContext` takes. Any other is an error: `fhirschema` is built here from
// fcm, never handed in, and a misspelt engine must not be dropped without a word.
const OPTION_FIELDS: ReadonlySet<string> = new Set<keyof CreateContextOptions>([
  'fcm',
  'cache',
  'fileCache',
  'translations',
  'fhirpath',
  'terminology',
  'references',
  'resolveReference',
  'onTrace',
  'settings',
]);

/**
 * What fhirschema adds over a package manager: `resolve` — a definition of `fcm` translated
 * into a schema and kept in `cache`. Asked by a canonical url, by `url|version`, or by the
 * name a schema uses for a type (`Patient`, `string`: the core url of that name). The one
 * place the schemas of a context are built — `createContext` and `provideSchemas` both call it.
 */
export function schemasOver(options: {
  fcm: PackageManager;
  cache: Cache;
  fileCache?: { dir: string; namespace: string } | undefined;
  translations?: Cache | undefined;
}): { resolve: DefinitionResolver } {
  const { fcm, cache, fileCache, translations } = options;
  const store = translations ?? cache;
  // Every key carries the revision of fcm: what was kept before fcm changed does not answer
  // after it.
  const revision = () => revisionOf(fcm);
  const translated = fromFcm(fcm, store);
  const kept = withMemoryCache(
    fileCache ? withFileCache(translated, { ...fileCache, pool: store, revision }) : translated,
    { cache, revision },
  );
  return {
    // A reference as a schema writes it: the name of a type is its core url, `|version` is
    // the version asked for.
    resolve: async (ref, asked) => {
      const { url, options } = questionOf(ref, asked);
      return kept(url, options);
    },
  };
}

// Options that have another name now. The old name is an error that says the new one: a
// caller in JavaScript would otherwise lose the engine without a word.
export const RENAMED_OPTIONS: Readonly<Record<string, string>> = {
  referenceResolver: 'references',
};

/** Throws when `options` still has an option by its old name. */
export function refuseRenamedOptions(where: string, options: object | undefined): void {
  for (const field of Object.keys(options ?? {})) {
    const now = Object.hasOwn(RENAMED_OPTIONS, field) ? RENAMED_OPTIONS[field] : undefined;
    if (now !== undefined) {
      throw new Error(
        `fhirschema: ${where}({ ${field} }) was renamed — it is ${where}({ ${now} })`,
      );
    }
  }
}

export function createContext(options: CreateContextOptions): Context {
  refuseRenamedOptions('createContext', options);
  for (const field of Object.keys(options)) {
    if (field === 'fhirschema') {
      throw new Error(
        'fhirschema: createContext does not take fhirschema — it translates what fcm answers; give the definitions to fcm',
      );
    }
    if (!OPTION_FIELDS.has(field)) {
      throw new Error(
        `fhirschema: createContext does not know the field ${JSON.stringify(field)} — it takes ${[...OPTION_FIELDS].join(', ')}`,
      );
    }
  }
  const {
    fcm,
    cache: given,
    fileCache,
    translations,
    fhirpath,
    terminology,
    references,
    resolveReference,
    onTrace,
    settings,
  } = options;
  if (!fcm) throw new Error('fhirschema: createContext needs fcm — every definition comes from it');
  // `cache` used to be the folder of the files: taken for a cache it would fail far from here.
  if (given !== undefined && typeof (given as Partial<Cache>).namespace !== 'function') {
    throw new Error(
      'fhirschema: createContext({ cache }) takes a cache (createCache()); the folder of translations kept in files is fileCache: { dir, namespace }',
    );
  }
  // `translations` used to be a Map.
  if (
    translations !== undefined &&
    typeof (translations as Partial<Cache>).namespace !== 'function'
  ) {
    throw new Error(
      'fhirschema: createContext({ translations }) takes a cache (createCache()) shared by contexts over the same packages',
    );
  }
  const cache = given ?? createCache();
  const ctx: Context = {
    fcm,
    fhirschema: schemasOver({ fcm, cache, fileCache, translations }),
    cache,
  };
  if (fhirpath !== undefined) ctx.fhirpath = fhirpath;
  if (terminology !== undefined) ctx.terminology = terminology;
  if (references !== undefined) ctx.references = references;
  if (resolveReference !== undefined) ctx.resolveReference = resolveReference;
  if (onTrace !== undefined) ctx.onTrace = onTrace;
  if (settings !== undefined) ctx.settings = settings;
  return ctx;
}
