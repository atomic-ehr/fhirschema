// Validate the Instances of FSH text against the profiles of the same text. The FSH is
// compiled to StructureDefinitions with a differential only (src/fsh/compile.ts); they are a
// package of their own, offered with the dependency packages through one fcm in memory, and
// every Instance is validated through the validator's own context (`createContext`).
// docs/fsh-validate.md.
//
// Only the parser of SUSHI (`fsh-sushi`, an optional peer dependency) is used, loaded on
// first use.
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createMemoryManager } from '@atomic-ehr/fhir-canonical-manager';
import type { FHIRSchema } from '../converter/types.js';
import { createCache } from '@atomic-ehr/core/runtime';
import { type Context, createContext } from '../validator/context.js';
import type {
  ReferenceAnswer,
  TerminologyEvaluator,
  ValidateSettings,
  ValidationResult,
} from '../validator/index.js';
import { resolveDeferred, validate } from '../validator/index.js';
import { defaultPackagesFor } from '../validator/config.js';
import { localTerminology } from '../validator/local-terminology.js';
import { dropTranslations, type PackageRef, refOfQuestion } from '../validator/source.js';
import { createTerminology } from '../validator/terminology.js';
import { type CompileMessage, type CompileResult, compileFsh } from './compile.js';
import type { FshDoc } from './ast.js';
import {
  type FshPackage,
  loadPackages,
  type NamedDefinition,
  packageNames,
  packagesKey,
  sushiR5ForR4,
} from './packages.js';
import { createFshParser, DEFAULT_FSH_CANONICAL, type FshFile } from './parse.js';

type Json = Record<string, unknown>;

/** The package the FSH's own StructureDefinitions are. */
const OWN: PackageRef = { name: 'fsh', version: '0.0.0' };

/** The package a schema of a package says it is from. */
function packageOf(schema: FHIRSchema | undefined): PackageRef | undefined {
  return schema?.package_name && schema.package_version
    ? { name: schema.package_name, version: schema.package_version }
    : undefined;
}

export { type CompileResult, compileFsh } from './compile.js';
export { toDifferential } from './differential.js';
export {
  type FshPackage,
  loadPackages,
  type NamedDefinition,
  packageNames,
  packagesKey,
  sushiR5ForR4,
} from './packages.js';
export { createFshParser, DEFAULT_FSH_CANONICAL, type FshFile, type FshParser } from './parse.js';

/**
 * What a FSH validator does when its options do not say: read from here, nowhere else.
 * `r5DefinitionsForR4` — an R4 / R4B project gets the definitions SUSHI takes from R5.
 */
export const DEFAULT_FSH_OPTIONS = { r5DefinitionsForR4: true } as const;

export interface FshValidatorOptions {
  /** Canonical of the definitions in the FSH. Default `DEFAULT_FSH_CANONICAL` (`http://example.org`). */
  canonical?: string;
  /** Default `4.0.1`. */
  fhirVersion?: string;
  /** Packages the FSH builds on, `name#version`, e.g. `hl7.fhir.us.core#6.1.0`. */
  dependencies?: string[];
  /** Unpacked packages, `<dir>/<name>#<version>/package`. Default `~/.fhir/packages`. */
  packagesDir?: string;
  /**
   * Where the validator keeps translations of the dependency packages between runs
   * (`createContext({ fileCache })`). Default `~/.fhir/fhirschema-cache`; `false` — in memory
   * only.
   */
  cacheDir?: string | false;
  /**
   * For FHIR R4 and R4B: the definitions SUSHI takes from R5 (`Base` of a logical model and
   * six more) as a package, `sushi-r5forR4`, after every other one. Default `true`
   * (`DEFAULT_FSH_OPTIONS`) — what SUSHI does; `false` — only the packages that were asked
   * for, and a logical model without a parent of its own is then an error in R4.
   */
  r5DefinitionsForR4?: boolean;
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
  /**
   * What the profiles, extensions, logical models and resources of the FSH compiled to:
   * StructureDefinitions with a differential only.
   */
  structureDefinitions: Json[];
  /** The ValueSets and CodeSystems of the FSH. */
  terminology: Json[];
  /** Milliseconds per step of this run. */
  timings: { parse: number; compile: number; validate: number; total: number };
  /**
   * How many Instances were walked in this run; for the others the walk of the previous run
   * of the same validator is taken, as nothing they depend on changed. The checks a walk
   * leaves for an engine (codes, references) are answered in every run for every Instance.
   */
  revalidated: number;
}

export interface FshValidator {
  validate(fsh: string | FshFile[]): Promise<FshResult>;
  /** The dependency packages that were loaded, `name#version`. */
  packages: string[];
}

// One warning for each name that did not choose: what was taken, what else it names.
function ambiguousNames(asked: Map<string, NamedDefinition>): CompileMessage[] {
  return [...asked].map(([name, named]) => ({
    message: `${name} names ${named.others.length + 1} definitions: ${named.url} (${named.package}) is taken; also ${named.others
      .map((other) => `${other.url} (${other.package})`)
      .join(', ')} — write the url, or an Alias for it, to choose`,
  }));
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
  const canonical = options.canonical ?? DEFAULT_FSH_CANONICAL;
  const parser = await createFshParser({ canonical });
  const fhirVersion = options.fhirVersion ?? '4.0.1';
  // The settings as they are now, for every run: what a walk found is kept between runs and
  // the settings are no part of its key, so a caller that changes its object afterwards
  // must not get runs judged half by the old settings and half by the new.
  const settings = options.settings ? structuredClone(options.settings) : undefined;
  // The core and what is loaded with it: `defaultPackages` of the configuration.
  const defaults = defaultPackagesFor(fhirVersion, settings);
  const core = defaults[0]?.split('#')[0];
  if (!core) throw new Error(`No default packages for FHIR ${fhirVersion} in the configuration`);
  const roots = [...defaults, ...(options.dependencies ?? [])];
  const packages = loadPackages(
    roots,
    core,
    options.packagesDir ?? join(homedir(), '.fhir', 'packages'),
  );
  // What SUSHI gives an R4 project from R5 (`Base` of a Logical): after every other package,
  // and only when the options say so. It is one of `packages`, so the key of the file cache
  // (`packagesKey`) is another one without it.
  // The default is for an option that is not given; `null` is not "not given".
  const withR5 =
    options.r5DefinitionsForR4 === undefined
      ? DEFAULT_FSH_OPTIONS.r5DefinitionsForR4
      : options.r5DefinitionsForR4;
  if (typeof withR5 !== 'boolean') {
    throw new Error(
      `fhirschema: createFshValidator({ r5DefinitionsForR4 }) is true or false, got ${JSON.stringify(withR5)}`,
    );
  }
  const r5 = withR5 ? await sushiR5ForR4(fhirVersion) : undefined;
  if (r5) packages.push(r5);
  const cacheDir =
    options.cacheDir === false
      ? undefined
      : (options.cacheDir ?? join(homedir(), '.fhir', 'fhirschema-cache'));
  // One store of translations for every context over these packages: a definition of a
  // package is translated once, for the compiler and for every run; only the FSH's own
  // definitions are translated again in each run.
  const translations = createCache();
  // The FSH is a package too: it depends on the packages it was given, so a url without a
  // version is answered from them by the rule of fcm (its own package, its dependencies,
  // then the first that has it).
  const dependencies = Object.fromEntries(roots.map((id) => id.split('#') as [string, string]));
  const ownPackage = (resources: Json[]): FshPackage & PackageRef => ({
    ...OWN,
    dependencies,
    root: 'virtual:fsh',
    files: [],
    resources,
  });
  // The compiler asks the packages with the same fcm rule: the FSH's own package is there
  // (without definitions — the compiler has its own) so that a reference the FSH writes is
  // answered in its context, as the validator answers it.
  const fromPackages = createContext({
    fcm: createMemoryManager({ packages: [ownPackage([]), ...packages] }),
    translations,
    ...(cacheDir
      ? { fileCache: { dir: cacheDir, namespace: packagesKey(packages, dependencies) } }
      : {}),
  }).fhirschema.resolve;
  const urlOf = packageNames(
    packages,
    // The types of the core: the core package, and what SUSHI gives an R4 project in its stead.
    r5 ? [core, r5.name] : core,
    r5 ? [...defaults, `${r5.name}#${r5.version}`] : defaults,
    options.dependencies ?? [],
  );

  // The compiler asks for the schemas of the dependencies synchronously; the validator
  // answers asynchronously. What the compiler missed is fetched and the FSH compiled
  // again, until nothing new is missed. A question is the url, the version and the package
  // the reference is written in (the schema that names it, else the FSH's own) — the
  // question the validator asks. The answers are kept: the packages do not change.
  const known = new Map<string, FHIRSchema | undefined>();
  const compile = async (docs: FshDoc[]): Promise<CompileResult> => {
    // The names this FSH asked for that more than one definition answers, equally near: one
    // is taken, and the run says so — it is a warning, not an error, because SUSHI takes one
    // too (by its order of loading) and the FSH it accepts is not refused here.
    const ambiguous = new Map<string, NamedDefinition>();
    for (;;) {
      const missed = new Map<string, () => Promise<FHIRSchema | undefined>>();
      const resolve = (ref: string, from?: FHIRSchema) => {
        const named = urlOf(ref);
        if (!named) return undefined;
        if (named.others.length) ambiguous.set(ref, named);
        const { url, version } = refOfQuestion(named.url);
        const within = packageOf(from) ?? OWN;
        const key = JSON.stringify([url, version ?? null, within.name, within.version]);
        if (known.has(key)) return known.get(key);
        missed.set(key, () =>
          fromPackages(url, {
            ...(version ? { version } : {}),
            sourceContext: { package: within },
          }),
        );
        return undefined;
      };
      const result = compileFsh(docs, { canonical, fhirVersion, resolve });
      if (!missed.size) {
        return { ...result, warnings: [...result.warnings, ...ambiguousNames(ambiguous)] };
      }
      await Promise.all([...missed].map(async ([key, ask]) => known.set(key, await ask())));
    }
  };

  // What the walk of an Instance found in the previous run, kept while nothing it depends on
  // changed (see fingerprints) — the result BEFORE its deferred checks are answered. What a
  // terminology server or the references answer is no part of the key and is asked in every
  // run: an answer "not checked" (the server was down) must not be kept for the next run.
  let walked = new Map<string, { key: string; result: ValidationResult }>();
  const run = async (fsh: string | FshFile[]): Promise<FshResult> => {
    const started = performance.now();
    const files = typeof fsh === 'string' ? [{ path: 'input.fsh', content: fsh }] : fsh;
    const parsed = parser.parse(files);
    const afterParse = performance.now();
    const compiled = await compile(parsed.docs);
    const afterCompile = performance.now();

    const local = localTerminology(compiled.terminology);
    const terminology = options.terminology
      ? createTerminology({ servers: [local, options.terminology], cache: false })
      : local;
    // Inline instances are checked inside the resource that holds them.
    const own = compiled.instances.filter((i) => i.usage !== 'Inline');
    const referenceResolver = { resolve: resolverOver(own.map((i) => i.resource)) };
    // The StructureDefinitions of the FSH are one more package, the first: one fcm over it
    // and the dependencies, translated by the validator as it translates the packages. What
    // the FSH translated before is forgotten — it may have changed.
    await dropTranslations(translations, OWN);
    const ctx: Context = createContext({
      fcm: createMemoryManager({
        packages: [ownPackage(compiled.structureDefinitions), ...packages],
      }),
      translations,
      terminology,
      referenceResolver,
      ...(settings ? { settings } : {}),
    });

    const keyOf = fingerprints(compiled.structureDefinitions, compiled.terminology, own);
    const nextWalked = new Map<string, { key: string; result: ValidationResult }>();
    let reused = 0;
    const instances: FshInstanceResult[] = [];
    for (const instance of own) {
      const { resource } = instance;
      const key = keyOf(instance);
      const id = `${instance.file}\u0000${instance.name}`;
      const before = walked.get(id);
      let structural: ValidationResult;
      if (before?.key === key) {
        structural = before.result;
        reused++;
      } else {
        const profiles = instance.instanceOf ? [instance.instanceOf] : undefined;
        structural = await validate(ctx, resource, profiles ? { profiles } : {});
      }
      nextWalked.set(id, { key, result: structural });
      // `resolveDeferred` answers into a copy: what is kept stays as the walk left it.
      const result = structural.deferred?.length
        ? await resolveDeferred(ctx, structural)
        : structural;
      instances.push({
        id: resource.resourceType ? `${resource.resourceType}/${resource.id}` : instance.name,
        name: instance.name,
        instanceOf: instance.instanceOf,
        usage: instance.usage,
        file: instance.file,
        line: instance.line,
        resource,
        result,
      });
    }
    walked = nextWalked;
    const end = performance.now();
    const errors = [...parsed.errors, ...compiled.errors];
    return {
      valid: errors.length === 0 && instances.every((i) => i.result.valid),
      errors,
      warnings: compiled.warnings,
      instances,
      structureDefinitions: compiled.structureDefinitions,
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

// `Patient/GoodPatient`: whether it is an Instance of the FSH, and what it claims, is part
// of the verdict on whatever refers to it.
const REFERENCE = /^[A-Z][A-Za-z]+\/[A-Za-z0-9\-.]{1,64}$/;

type OwnInstance = { name: string; file?: string; instanceOf?: string; resource: Json };

// What the verdict on an Instance depends on, as one string: the resource, every schema,
// value set and code system of the FSH reachable from it (by any url inside, followed
// transitively — a parent, an extension, a profile of a reference, a value set of a
// binding, a code system of a value set) and the profiles claimed by the Instances it
// refers to. The dependency packages and the options do not change between runs.
function fingerprints(structureDefinitions: Json[], terminology: Json[], own: OwnInstance[]) {
  const items = new Map<string, Json>();
  for (const x of [...structureDefinitions, ...terminology]) {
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
