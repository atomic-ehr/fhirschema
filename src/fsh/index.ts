// Validate the Instances of FSH text against the profiles of the same text. The FSH is
// compiled straight to FHIRSchemas (src/fsh/compile.ts) — no StructureDefinitions, no
// snapshots — and every Instance is validated. docs/fsh-validate.md.
//
// Only the parser of SUSHI (`fsh-sushi`, an optional peer dependency) is used, loaded on
// first use.
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { FHIRSchema } from '../converter/types.js';
import type { Context } from '../validator/context.js';
import type {
  ReferenceAnswer,
  TerminologyEvaluator,
  ValidateSettings,
  ValidationResult,
} from '../validator/index.js';
import { resolveDeferred, validate } from '../validator/index.js';
import { defaultPackagesFor } from '../validator/config.js';
import { localTerminology } from '../validator/local-terminology.js';
import { createRegistry, type RegistryPackage } from '../validator/registry.js';
import { fromSchemas } from '../validator/source.js';
import { createTerminology } from '../validator/terminology.js';
import { type CompileMessage, compileFsh } from './compile.js';
import { loadPackageSchemas } from './packages.js';
import { createFshParser, type FshFile } from './parse.js';

type Json = Record<string, unknown>;

// The compiled FSH and its packages are all the FSH validator has: it asks no manager.
const NO_PACKAGE_MANAGER = {
  resolveEntry: async (url: string) => {
    throw Object.assign(new Error(`Cannot resolve canonical URL: ${url}`), { code: 'NOT_FOUND' });
  },
  resolve: async (url: string) => {
    throw Object.assign(new Error(`Cannot resolve canonical URL: ${url}`), { code: 'NOT_FOUND' });
  },
};

export { type CompileResult, compileFsh } from './compile.js';
export { loadPackageSchemas } from './packages.js';
export { createFshParser, type FshFile, type FshParser } from './parse.js';

export interface FshValidatorOptions {
  /** Canonical of the definitions in the FSH. Default `http://example.org`. */
  canonical?: string;
  /** Default `4.0.1`. */
  fhirVersion?: string;
  /** Packages the FSH builds on, `name#version`, e.g. `hl7.fhir.us.core#6.1.0`. */
  dependencies?: string[];
  /** Unpacked packages, `<dir>/<name>#<version>/package`. Default `~/.fhir/packages`. */
  packagesDir?: string;
  /**
   * Where translated schemas of the dependencies are kept between runs. Default
   * `~/.fhir/fhirschema-cache`; `false` — translate every time.
   */
  cacheDir?: string | false;
  /** `settings` of the validator (docs/validator-config.md). */
  settings?: ValidateSettings;
  /**
   * Asked after the value sets and code systems of the FSH, for bindings to value sets
   * the FSH does not define (a terminology server, `createTerminology`).
   */
  terminology?: TerminologyEvaluator;
}

export interface FshInstanceResult {
  /** `Patient/GoodPatient` */
  id: string;
  /** The FSH name of the Instance. */
  name: string;
  /** The url of the profile (or the type) the Instance is an instance of. */
  instanceOf?: string;
  usage?: string;
  file?: string;
  line?: number;
  resource: Json;
  result: ValidationResult;
}

export interface FshResult {
  /** No errors of the FSH itself and every Instance valid. */
  valid: boolean;
  /** Syntax errors, unknown names, rules that do not fit the profile. */
  errors: CompileMessage[];
  warnings: CompileMessage[];
  instances: FshInstanceResult[];
  /** What the profiles and extensions of the FSH compiled to. */
  schemas: FHIRSchema[];
  /** The ValueSets and CodeSystems of the FSH. */
  terminology: Json[];
  /** Milliseconds per step of this run. */
  timings: { parse: number; compile: number; validate: number; total: number };
  /**
   * How many Instances were validated in this run; the others kept their verdict from the
   * previous run of the same validator, as nothing they depend on changed.
   */
  revalidated: number;
}

export interface FshValidator {
  validate(fsh: string | FshFile[]): Promise<FshResult>;
  /** The dependency packages that were loaded, `name#version`. */
  packages: string[];
}

/** One run: loads the parser and the dependencies, validates, throws them away. */
export async function validateFsh(
  fsh: string | FshFile[],
  options: FshValidatorOptions = {},
): Promise<FshResult> {
  return (await createFshValidator(options)).validate(fsh);
}

/**
 * Loads the parser and the dependency packages once; each `validate` after that parses
 * (a file whose text did not change is not parsed again), compiles and validates only the
 * FSH it is given — the loop "edit FSH → result".
 */
export async function createFshValidator(options: FshValidatorOptions = {}): Promise<FshValidator> {
  const parser = await createFshParser();
  const canonical = options.canonical ?? 'http://example.org';
  const fhirVersion = options.fhirVersion ?? '4.0.1';
  // The core and what is loaded with it: `defaultPackages` of the configuration.
  const defaults = defaultPackagesFor(fhirVersion, options.settings);
  const core = defaults[0]?.split('#')[0];
  if (!core) throw new Error(`No default packages for FHIR ${fhirVersion} in the configuration`);
  const packages = loadPackages(
    [...defaults, ...(options.dependencies ?? [])],
    core,
    options.packagesDir ?? join(homedir(), '.fhir', 'packages'),
    options.cacheDir === false
      ? undefined
      : (options.cacheDir ?? join(homedir(), '.fhir', 'fhirschema-cache')),
  );
  const dependencies = Object.fromEntries(packages.map((p) => [p.name, p.version]));
  const base = createRegistry({
    packages: [{ name: 'fsh-deps', version: '0.0.0', dependencies, schemas: [] }, ...packages],
    root: ['fsh-deps#0.0.0'],
  });
  const resolveDependency = dependencyResolver(packages, core, base.resolve);

  // The verdict of an Instance from the previous run, kept while nothing it depends on
  // changed (see fingerprints).
  let results = new Map<string, { key: string; result: ValidationResult }>();
  const run = async (fsh: string | FshFile[]): Promise<FshResult> => {
    const started = performance.now();
    const files = typeof fsh === 'string' ? [{ path: 'input.fsh', content: fsh }] : fsh;
    const parsed = parser.parse(files);
    const afterParse = performance.now();
    const compiled = compileFsh(parsed.docs, { canonical, resolve: resolveDependency });
    const afterCompile = performance.now();

    const registry = createRegistry({
      packages: [
        { name: 'fsh', version: '0.0.0', dependencies, schemas: compiled.schemas },
        ...packages,
      ],
      root: ['fsh#0.0.0'],
    });
    const local = localTerminology(compiled.terminology);
    const terminology = options.terminology
      ? createTerminology({ servers: [local, options.terminology], cache: false })
      : local;
    // Inline instances are checked inside the resource that holds them.
    const own = compiled.instances.filter((i) => i.usage !== 'Inline');
    const referenceResolver = { resolve: resolverOver(own.map((i) => i.resource)) };
    // FSH is compiled straight to schemas (no StructureDefinitions): its context answers
    // from them. It has no package manager to ask — a question beyond the compiled text and
    // its packages is a miss (FHIR-98: open question, docs/fsh-validate.md).
    const ctx: Context = {
      fcm: NO_PACKAGE_MANAGER,
      fhirschema: { resolve: fromSchemas(registry) },
      terminology,
      referenceResolver,
      ...(options.settings ? { settings: options.settings } : {}),
    };

    const keyOf = fingerprints(compiled.schemas, compiled.terminology, own);
    const nextResults = new Map<string, { key: string; result: ValidationResult }>();
    let reused = 0;
    const instances: FshInstanceResult[] = [];
    for (const instance of own) {
      const { resource } = instance;
      const key = keyOf(instance);
      const id = `${instance.file}\u0000${instance.name}`;
      const before = results.get(id);
      let result: ValidationResult;
      if (before?.key === key) {
        result = before.result;
        reused++;
      } else {
        const profile = instance.instanceOf ? registry.resolve(instance.instanceOf) : undefined;
        result = await validate(ctx, resource, profile ? { profiles: [profile.url] } : {});
        if (result.deferred?.length) result = await resolveDeferred(ctx, result);
      }
      nextResults.set(id, { key, result });
      instances.push({
        id: `${resource.resourceType}/${resource.id}`,
        name: instance.name,
        instanceOf: instance.instanceOf,
        usage: instance.usage,
        file: instance.file,
        line: instance.line,
        resource,
        result,
      });
    }
    results = nextResults;
    const end = performance.now();
    const errors = [...parsed.errors, ...compiled.errors];
    return {
      valid: errors.length === 0 && instances.every((i) => i.result.valid),
      errors,
      warnings: compiled.warnings,
      instances,
      schemas: compiled.schemas,
      terminology: compiled.terminology,
      timings: {
        parse: round(afterParse - started),
        compile: round(afterCompile - afterParse),
        validate: round(end - afterCompile),
        total: round(end - started),
      },
      revalidated: own.length - reused,
    };
  };

  // The parser of SUSHI keeps its messages in module state: one run at a time.
  let queue: Promise<unknown> = Promise.resolve();
  return {
    packages: packages.map((p) => `${p.name}#${p.version}`),
    validate(fsh) {
      const result = queue.then(() => run(fsh));
      queue = result.catch(() => undefined);
      return result;
    },
  };
}

// The packages and what they depend on, read from `dir`. A missing one is an error: a
// profile that silently lacks its parent would make every Instance look different.
function loadPackages(
  roots: string[],
  core: string,
  dir: string,
  cacheDir: string | undefined,
): RegistryPackage[] {
  const loaded = new Map<string, RegistryPackage>();
  const queue = [...roots];
  const missing: string[] = [];
  while (queue.length) {
    const id = queue.shift() as string;
    if (loaded.has(id)) continue;
    const path = join(dir, id);
    if (!existsSync(join(path, 'package', 'package.json'))) {
      if (!missing.includes(id)) missing.push(id);
      continue;
    }
    const pkg = loadPackageSchemas(path, cacheDir);
    loaded.set(id, pkg);
    for (const [name, version] of Object.entries(pkg.dependencies ?? {})) {
      // The core is given by fhirVersion; packages name it under several versions.
      if (name !== core) queue.push(`${name}#${version}`);
    }
  }
  if (missing.length) {
    throw new Error(`FSH dependencies are not in ${dir}: ${missing.join(', ')}`);
  }
  return [...loaded.values()];
}

// FSH names a parent or a type by url, by id or by name. A bare name is first a base
// type (`Patient`), then a profile of a dependency (`USCorePatientProfile`).
function dependencyResolver(
  packages: RegistryPackage[],
  core: string,
  resolve: (ref: string) => FHIRSchema | undefined,
): (ref: string) => FHIRSchema | undefined {
  const byName = new Map<string, FHIRSchema>();
  for (const pkg of packages) {
    if (pkg.name === core) continue;
    for (const schema of pkg.schemas) {
      for (const key of [schema.name, schema.url?.split('/').pop()]) {
        if (key && !byName.has(key)) byName.set(key, schema);
      }
    }
  }
  return (ref) => {
    if (ref.includes('/')) return resolve(ref);
    const found = resolve(ref);
    if (found && found.derivation !== 'constraint') return found;
    return byName.get(ref) ?? found;
  };
}

// `Patient/GoodPatient`: whether it is an Instance of the FSH, and what it claims, is part
// of the verdict on whatever refers to it.
const REFERENCE = /^[A-Z][A-Za-z]+\/[A-Za-z0-9\-.]{1,64}$/;

type OwnInstance = { name: string; file?: string; instanceOf?: string; resource: Json };

// What the verdict on an Instance depends on, as one string: the resource, every schema,
// value set and code system of the FSH reachable from it (by any url inside, followed
// transitively — a parent, an extension, a profile of a reference, a value set of a
// binding, a code system of a value set) and the profiles claimed by the Instances it
// refers to. The dependency packages and the options do not change between runs.
function fingerprints(schemas: FHIRSchema[], terminology: Json[], own: OwnInstance[]) {
  const items = new Map<string, Json>();
  for (const x of [...schemas, ...terminology] as Json[]) {
    if (typeof x.url === 'string') items.set(x.url, x);
  }
  const hashes = new Map<string, string>();
  const hashOf = (url: string) => {
    let h = hashes.get(url);
    if (h === undefined) {
      h = String(Bun.hash(JSON.stringify(items.get(url))));
      hashes.set(url, h);
    }
    return h;
  };
  const claims = new Map<string, unknown>();
  for (const i of own) claims.set(`${i.resource.resourceType}/${i.resource.id}`, i.resource.meta);
  const direct = new Map<string, Set<string>>();
  const mentions = (value: unknown, out: Set<string>, refs?: Set<string>) => {
    const walk = (v: unknown): void => {
      if (typeof v === 'string') {
        const url = v.split('|')[0] as string;
        if (items.has(url)) out.add(url);
        if (refs && REFERENCE.test(v)) refs.add(v);
      } else if (Array.isArray(v)) for (const x of v) walk(x);
      else if (v && typeof v === 'object') {
        // A profile a reference must claim matters by its url only, which is already here.
        for (const [k, x] of Object.entries(v)) if (k !== 'refers') walk(x);
      }
    };
    walk(value);
  };
  const reach = (start: Set<string>) => {
    const seen = new Set<string>();
    const queue = [...start];
    while (queue.length) {
      const url = queue.pop() as string;
      if (seen.has(url)) continue;
      seen.add(url);
      let next = direct.get(url);
      if (!next) {
        next = new Set();
        mentions(items.get(url), next);
        direct.set(url, next);
      }
      queue.push(...next);
    }
    return [...seen].sort();
  };
  return (instance: OwnInstance): string => {
    const start = new Set<string>();
    const refs = new Set<string>();
    if (instance.instanceOf && items.has(instance.instanceOf)) start.add(instance.instanceOf);
    mentions(instance.resource, start, refs);
    const parts = [instance.instanceOf ?? '', JSON.stringify(instance.resource)];
    for (const url of reach(start)) parts.push(`${url}=${hashOf(url)}`);
    for (const ref of [...refs].sort()) {
      parts.push(`${ref}->${claims.has(ref) ? JSON.stringify(claims.get(ref) ?? null) : '-'}`);
    }
    return String(Bun.hash(parts.join('\n')));
  };
}

// References between Instances of the same FSH (`Patient/GoodPatient`) are resolved;
// anything else is left unanswered.
function resolverOver(resources: Json[]) {
  const byId = new Map<string, Json>();
  for (const r of resources) byId.set(`${r.resourceType}/${r.id}`, r);
  return (reference: string): ReferenceAnswer => {
    const target = byId.get(reference);
    if (!target) return 'unknown';
    const profiles = ((target.meta as Json | undefined)?.profile as string[] | undefined) ?? [];
    return { verdict: 'resolved', profiles };
  };
}

const round = (ms: number) => Math.round(ms * 10) / 10;
