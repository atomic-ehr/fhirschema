// A schema registry that knows packages: which package a schema came from and what that
// package depends on. It answers the question the validator cannot answer from a url
// alone — which version of a schema a reference WITHOUT a version means.
//
// The rule is the one of FHIR R6 (references.html, "Version Matching for Canonical
// Resources"): a reference found in a resource of a package is resolved in that package
// and its dependencies first, and only then among everything else that is loaded.
// docs/canonical-versions.md has the whole design.

import type { FHIRSchema } from '../converter/types.js';

export interface RegistryPackage {
  name: string;
  version: string;
  /** As in the `package.json` of the package: package name → version. */
  dependencies?: Record<string, string>;
  schemas: FHIRSchema[];
}

export interface RegistryOptions {
  packages: RegistryPackage[];
  /**
   * Packages (`name#version`) that references written in DATA are resolved from:
   * `resourceType`, `meta.profile`, an extension url. Data belongs to no package, so
   * without `root` such a reference means the latest version that is loaded.
   */
  root?: string[];
  /**
   * `false`: a reference without a version written in a schema of a package is resolved
   * in that package and its dependencies ONLY (a pinned \`url|version\` is that version
   * wherever it is loaded) — nothing found there is "not found", not "the latest of
   * everything". For a set of packages that is meant to be complete: a dependency that
   * was not loaded then shows as an error instead of being answered by another version.
   * Default `true` (FHIR: "the application can then look through any other resources").
   */
  fallback?: boolean;
}

export interface Registry {
  /**
   * `ref` is a canonical (`url` or `url|version`) or a type name (`Patient`); `from` is
   * the schema the reference is written in. Pass it as `ValidateContext.resolve`.
   */
  resolve: (ref: string, from?: FHIRSchema) => FHIRSchema | undefined;
  /** Every loaded schema with this url (or type name), the latest version first. */
  versions: (ref: string) => FHIRSchema[];
  /** Dependencies a loaded package names that are not loaded themselves. */
  missing: Array<{ package: string; dependency: string }>;
  /**
   * The package a schema of this registry was loaded from. The schema is not changed: a schema
   * `translate()` made carries no package; the registry keeps it on the side.
   */
  packageOf: (schema: FHIRSchema) => { name: string; version: string } | undefined;
  /**
   * A new registry with these packages added (`loadReferenced`, DESIGN.md §11.2); this one
   * is not changed. A package already loaded (same name and version) is not added twice.
   */
  with: (packages: RegistryPackage[]) => Registry;
}

type Pkg = { id: string; index: number; def: RegistryPackage; deps: Pkg[] };
type Entry = { schema: FHIRSchema; pkg: Pkg };
type Scope = Map<Pkg, number>;

function fail(message: string): never {
  throw new Error(`fhirschema registry: ${message}`);
}

// Package names are compared without case: real packages name their dependencies as
// `KBV.Basis` while the package itself is `kbv.basis`.
const packageKey = (name: string, version: string): string => `${name.toLowerCase()}#${version}`;
const keyOfId = (id: string): string => {
  const hash = id.lastIndexOf('#');
  return hash < 0 ? id.toLowerCase() : packageKey(id.slice(0, hash), id.slice(hash + 1));
};

export function createRegistry(options: RegistryOptions): Registry {
  const packages = new Map<string, Pkg>();
  options.packages.forEach((def, index) => {
    const id = `${def.name}#${def.version}`;
    const key = packageKey(def.name, def.version);
    if (packages.has(key)) fail(`package ${id} is listed twice`);
    packages.set(key, { id, index, def, deps: [] });
  });

  const missing: Registry['missing'] = [];
  for (const pkg of packages.values()) {
    for (const [name, version] of Object.entries(pkg.def.dependencies ?? {})) {
      const dependency = findPackage(packages, name, version);
      if (dependency) pkg.deps.push(dependency);
      else missing.push({ package: pkg.id, dependency: `${name}#${version}` });
    }
  }

  const byKey = new Map<string, Entry[]>();
  const packageOfSchema = new WeakMap<object, Pkg>();
  for (const pkg of packages.values()) {
    for (const schema of pkg.def.schemas) {
      if (!packageOfSchema.has(schema)) packageOfSchema.set(schema, pkg);
      for (const key of keysOf(schema)) {
        const entries = byKey.get(key);
        if (entries) entries.push({ schema, pkg });
        else byKey.set(key, [{ schema, pkg }]);
      }
    }
  }

  const roots = (options.root ?? []).map(
    (id) => packages.get(keyOfId(id)) ?? fail(`root package ${id} is not among the packages`),
  );
  const rootScope = roots.length > 0 ? scopeOf(roots) : undefined;
  const scopes = new Map<Pkg, Scope>();
  const scopeFor = (from: FHIRSchema | undefined): Scope | undefined => {
    const pkg = from === undefined ? undefined : packageOf(from);
    if (!pkg) return rootScope;
    let scope = scopes.get(pkg);
    if (!scope) {
      scope = scopeOf([pkg]);
      scopes.set(pkg, scope);
    }
    return scope;
  };
  // A schema that is not one of the registry's objects still says where it is from.
  const packageOf = (schema: FHIRSchema): Pkg | undefined =>
    packageOfSchema.get(schema) ??
    (schema.package_name && schema.package_version
      ? packages.get(packageKey(schema.package_name, schema.package_version))
      : undefined);

  const answers = new Map<Scope | undefined, Map<string, FHIRSchema | undefined>>();

  function resolve(ref: string, from?: FHIRSchema): FHIRSchema | undefined {
    if (typeof ref !== 'string') return undefined;
    const scope = scopeFor(from);
    let cache = answers.get(scope);
    if (!cache) {
      cache = new Map();
      answers.set(scope, cache);
    }
    if (cache.has(ref)) return cache.get(ref);
    const found = find(ref, scope);
    cache.set(ref, found);
    return found;
  }

  function find(ref: string, scope: Scope | undefined): FHIRSchema | undefined {
    const bar = ref.indexOf('|');
    const url = bar < 0 ? ref : ref.slice(0, bar);
    const version = bar < 0 ? '' : ref.slice(bar + 1);
    const entries = byKey.get(url);
    if (!entries) return undefined;
    // A pinned version is that version or nothing. Without one: the latest.
    const pool = version ? entries.filter((e) => e.schema.version === version) : entries;
    if (pool.length === 0) return undefined;
    // The package of the reference and its dependencies first, then everything loaded.
    const inScope = scope ? pool.filter((e) => scope.has(e.pkg)) : [];
    // \`fallback: false\` closes a reference without a version in its package; a pinned
    // version has nothing to choose — that version, wherever it is loaded.
    if (
      inScope.length === 0 &&
      scope &&
      scope !== rootScope &&
      options.fallback === false &&
      !version
    ) {
      return undefined;
    }
    return latest(inScope.length > 0 ? inScope : pool, scope)[0]?.schema;
  }

  return {
    resolve,
    versions: (ref) => latest(byKey.get(ref) ?? [], undefined).map((e) => e.schema),
    missing,
    packageOf: (schema) => {
      const pkg = packageOf(schema);
      return pkg ? { name: pkg.def.name, version: pkg.def.version } : undefined;
    },
    // A package of the same name#version may come back with other definitions of it (each
    // call of loadReferenced brings only what it was asked for): they join the package —
    // a schema already there (same url and version) is not added twice — and dependencies
    // join too. The old registry and its packages are not touched.
    with: (more) => {
      const merged = new Map<string, RegistryPackage>();
      for (const p of [...options.packages, ...more]) {
        const key = packageKey(p.name, p.version);
        const have = merged.get(key);
        if (!have) {
          merged.set(key, {
            ...p,
            schemas: [...p.schemas],
            ...(p.dependencies ? { dependencies: { ...p.dependencies } } : {}),
          });
          continue;
        }
        const known = new Set(have.schemas.map(schemaKey));
        for (const schema of p.schemas) {
          const k = schemaKey(schema);
          if (!known.has(k)) {
            known.add(k);
            have.schemas.push(schema);
          }
        }
        if (p.dependencies) have.dependencies = { ...p.dependencies, ...have.dependencies };
      }
      return createRegistry({ ...options, packages: [...merged.values()] });
    },
  };
}

// One definition in a package: its url and version (a definition without a url is its own).
function schemaKey(schema: FHIRSchema): string {
  return typeof schema.url === 'string' && schema.url.length > 0
    ? `${schema.url}|${schema.version ?? ''}`
    : `\u0000${schema.name ?? ''}|${schema.type ?? ''}`;
}

// What a schema answers to: its url, and — for a definition of a type — the type name
// the validator asks for (`Patient`, `Quantity`). A profile answers to its url only: one
// that happens to be named `Observation` must not stand in for the resource.
function keysOf(schema: FHIRSchema): string[] {
  const keys = new Set<string>();
  if (typeof schema.url === 'string' && schema.url.length > 0) keys.add(schema.url);
  if (schema.derivation !== 'constraint') {
    for (const key of [schema.name, schema.type]) {
      if (typeof key === 'string' && key.length > 0) keys.add(key);
    }
  }
  return [...keys];
}

// `6.0.x`: the highest patch version that is loaded (R6 packages.html).
function findPackage(packages: Map<string, Pkg>, name: string, version: string): Pkg | undefined {
  const exact = packages.get(packageKey(name, version));
  if (exact || !/\.[x*]$/.test(version)) return exact;
  const prefix = version.slice(0, -1);
  const lower = name.toLowerCase();
  let best: Pkg | undefined;
  for (const pkg of packages.values()) {
    if (pkg.def.name.toLowerCase() !== lower || !pkg.def.version.startsWith(prefix)) continue;
    if (!best || compareVersions(pkg.def.version, best.def.version) > 0) best = pkg;
  }
  return best;
}

// The packages and all they depend on, each with its distance from the start.
function scopeOf(start: Pkg[]): Scope {
  const scope: Scope = new Map();
  let level = start;
  for (let distance = 0; level.length > 0; distance++) {
    const next: Pkg[] = [];
    for (const pkg of level) {
      if (scope.has(pkg)) continue;
      scope.set(pkg, distance);
      next.push(...pkg.deps);
    }
    level = next;
  }
  return scope;
}

// The latest version first. The same version in two packages is a publishing error the
// registry has to live with: the package closest by dependencies wins, then the one
// listed first.
function latest(entries: Entry[], scope: Scope | undefined): Entry[] {
  const distance = (e: Entry) => scope?.get(e.pkg) ?? Number.MAX_SAFE_INTEGER;
  return [...entries].sort(
    (a, b) =>
      compareVersions(b.schema.version, a.schema.version) ||
      distance(a) - distance(b) ||
      a.pkg.index - b.pkg.index,
  );
}

// ─── version order ────────────────────────────────────────────────────────────

const SEMVER = /^(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const DATE = /^\d{4}(?:-?\d{2}(?:-?\d{2})?)?$/;

/**
 * Which of two versions of a definition is the later one: negative, zero or positive,
 * like a sort comparator. FHIR does not define the order; this is the working rule of
 * the IG guidance ("Choosing the most recent version"): both look like SemVer — SemVer
 * order (`8.0.0-ballot` is before `8.0.0`); both look like dates — date order;
 * otherwise, or when the two disagree, alphabetical. No version is before any version.
 */
export function compareVersions(a: string | undefined, b: string | undefined): number {
  if (a === b) return 0;
  if (a === undefined) return -1;
  if (b === undefined) return 1;
  const sa = SEMVER.exec(a);
  const sb = SEMVER.exec(b);
  if (sa && sb) return compareSemver(sa, sb);
  if (DATE.test(a) && DATE.test(b)) return compareText(a.replace(/-/g, ''), b.replace(/-/g, ''));
  return compareText(a, b);
}

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function compareSemver(a: RegExpExecArray, b: RegExpExecArray): number {
  for (const i of [1, 2, 3]) {
    const diff = Number(a[i] ?? 0) - Number(b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  // A pre-release is before the release it leads to.
  if (a[4] === undefined || b[4] === undefined) {
    return a[4] === b[4] ? 0 : a[4] === undefined ? 1 : -1;
  }
  const pa = a[4].split('.');
  const pb = b[4].split('.');
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i];
    const y = pb[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    const diff = nx && ny ? Number(x) - Number(y) : nx ? -1 : ny ? 1 : compareText(x, y);
    if (diff !== 0) return diff;
  }
  return 0;
}
