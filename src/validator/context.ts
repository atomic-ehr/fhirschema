// The context of fhirschema (DESIGN.md §5.1, §11.2): built once by the caller, passed first
// to every function. Every definition comes from the package manager `ctx.fcm`; fhirschema
// translates what it answers and keeps the translations (`ctx.fhirschema`). There is no
// second way in: no schemas given directly, no mode without a package manager.

import type {
  FHIRPathEvaluator,
  ReferenceResolver,
  ResolveReference,
  TerminologyEvaluator,
  ValidateSettings,
} from './index.js';
import {
  type DefinitionResolver,
  fromFcm,
  type PackageManager,
  type Translations,
  withFileCache,
  withMemoryCache,
} from './source.js';

export interface Context {
  /** Where every definition comes from: fcm (`CanonicalManager`), or any manager like it. */
  fcm: PackageManager;
  /** What fhirschema adds over fcm: a definition translated into a schema, and kept. */
  fhirschema: { resolve: DefinitionResolver };
  /**
   * The FHIRPath engine for invariants. Omitted — the default engine, its type model the
   * schemas of `ctx.fhirschema`; `false` — invariants are not evaluated.
   */
  fhirpath?: FHIRPathEvaluator | false;
  /** Answers the bindings `resolveDeferred` is given. */
  terminology?: TerminologyEvaluator;
  /** Answers the references to resources `resolveDeferred` is given. */
  referenceResolver?: ReferenceResolver;
  /** What `resolve()` of an invariant finds beyond the resource and its Bundles. */
  resolveReference?: ResolveReference;
  settings?: ValidateSettings;
}

export interface CreateContextOptions {
  fcm: PackageManager;
  /**
   * Translations kept in files too: `dir`, and `namespace` — the set of packages behind
   * fcm and its revision (the same url without a version means another thing over R4 and
   * over R5). In memory they are always kept.
   */
  cache?: { dir: string; namespace: string };
  /**
   * Where the translations are kept, by package, url and version: a store shared by the
   * contexts over the same packages translates each definition once for all of them. Its
   * owner drops what a changed package translated. Default: one of this context's own.
   */
  translations?: Translations;
  fhirpath?: FHIRPathEvaluator | false;
  terminology?: TerminologyEvaluator;
  referenceResolver?: ReferenceResolver;
  resolveReference?: ResolveReference;
  settings?: ValidateSettings;
}

export function createContext(options: CreateContextOptions): Context {
  const { fcm, cache, translations, ...rest } = options;
  if (!fcm) throw new Error('fhirschema: createContext needs fcm — every definition comes from it');
  const store: Translations = translations ?? new Map();
  const translated = fromFcm(fcm, store);
  const resolve = withMemoryCache(
    cache ? withFileCache(translated, { ...cache, pool: store }) : translated,
  );
  return { fcm, fhirschema: { resolve }, ...rest };
}
