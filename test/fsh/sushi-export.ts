// The oracle of the FSH compiler (test/fsh/make-expected.ts): SUSHI itself compiles FSH to
// StructureDefinitions, ValueSets, CodeSystems and Instances; the definitions are
// translated to FHIRSchemas and every Instance is validated. Slow (SUSHI builds snapshots),
// kept only to tell what SUSHI would make of a test case.
import type { Context } from '../../src/validator/context';
import { resolveDeferred, validate } from '../../src/validator/index';
import { fromSchemas, type PackageManager } from '../../src/validator/source';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { translate } from '../../src/converter/index';
import type { FHIRSchema } from '../../src/converter/types';
import type {
  ReferenceAnswer,
  TerminologyEvaluator,
  ValidationResult,
} from '../../src/validator/index';

import { localTerminology } from '../../src/validator/local-terminology';
import { createRegistry, type RegistryPackage } from '../../src/validator/registry';
import { createTerminology } from '../../src/validator/terminology';
import { loadPackageSchemas } from '../../src/fsh/packages';

type Json = Record<string, unknown>;

// What SUSHI compiled and the packages are all this oracle has: it asks no manager — as
// src/fsh/index.ts.
const NO_PACKAGE_MANAGER: PackageManager = {
  resolveEntry: async (url) => {
    throw Object.assign(new Error(`Cannot resolve canonical URL: ${url}`), { code: 'NOT_FOUND' });
  },
  resolve: async (url) => {
    throw Object.assign(new Error(`Cannot resolve canonical URL: ${url}`), { code: 'NOT_FOUND' });
  },
};
// biome-ignore lint/suspicious/noExplicitAny: SUSHI is untyped at this boundary on purpose
type Sushi = any;

export interface FshFile {
  /** Shown in messages; also how SUSHI tells files apart. */
  path: string;
  content: string;
}

export interface FshValidatorOptions {
  /** Canonical of the definitions in the FSH. Default `http://example.org`. */
  canonical?: string;
  /** Default `4.0.1`. */
  fhirVersion?: string;
  /** Packages the FSH builds on, `name#version`, e.g. `hl7.fhir.us.core#6.1.0`. */
  dependencies?: string[];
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

export interface FshMessage {
  message: string;
  file?: string;
  line?: number;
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
  /** No SUSHI errors and every Instance valid. */
  valid: boolean;
  /** What SUSHI said while compiling — including its own cardinality checks of Instances. */
  sushi: { errors: FshMessage[]; warnings: FshMessage[] };
  instances: FshInstanceResult[];
  /** What the FSH compiled to: StructureDefinitions, ValueSets, CodeSystems. */
  definitions: Json[];
  /** Milliseconds per step of this run. */
  timings: { sushi: number; translate: number; validate: number; total: number };
}

export interface FshValidator {
  validate(fsh: string | FshFile[]): Promise<FshResult>;
  /** The dependency packages that were loaded, `name#version`. */
  packages: string[];
}

/** One run: loads SUSHI and the dependencies, validates, throws them away. */
export async function validateFsh(
  fsh: string | FshFile[],
  options: FshValidatorOptions = {},
): Promise<FshResult> {
  return (await createFshValidator(options)).validate(fsh);
}

/**
 * Loads SUSHI and the dependency packages once (seconds); each `validate` after that
 * compiles and validates only the FSH it is given — the loop "edit FSH → result".
 */
export async function createFshValidator(options: FshValidatorOptions = {}): Promise<FshValidator> {
  const sushi = await loadSushi();
  const config = {
    canonical: options.canonical ?? 'http://example.org',
    FSHOnly: true,
    fhirVersion: [options.fhirVersion ?? '4.0.1'],
    dependencies: (options.dependencies ?? []).map((d) => {
      const [packageId, version] = d.split('#');
      return { packageId, version: version ?? 'latest' };
    }),
  };
  quiet(sushi);
  const defs = await sushi.fhirdefs.createFHIRDefinitions();
  await sushi.utils.loadExternalDependencies(defs, config);
  memoizePackageLookups(defs);

  const cacheDir =
    options.cacheDir === false
      ? undefined
      : (options.cacheDir ?? join(homedir(), '.fhir', 'fhirschema-cache'));
  const packages: RegistryPackage[] = (defs.findPackageInfos('*') as Json[])
    .filter((p) => typeof p.packagePath === 'string' && !p.packagePath.startsWith('virtual:'))
    .map((p) => loadPackageSchemas(String(p.packagePath), cacheDir));
  const dependencies = Object.fromEntries(packages.map((p) => [p.name, p.version]));

  // A definition is translated again only when its JSON changed since the last run.
  let translated = new Map<string, FHIRSchema>();
  // SUSHI keeps its messages in module state: one run at a time.
  let queue: Promise<unknown> = Promise.resolve();

  const run = async (fsh: string | FshFile[]): Promise<FshResult> => {
    const started = performance.now();
    const files = typeof fsh === 'string' ? [{ path: 'input.fsh', content: fsh }] : fsh;
    const log = sushi.utils.errorsAndWarnings;
    log.reset();
    log.shouldTrack = true;
    const raw = files.map((f) => new sushi.sushiImport.RawFSH(f.content, f.path));
    const tank = sushi.utils.fillTank(raw, config);
    const pkg = sushi.sushiExport.exportFHIR(tank, defs);
    const json = (xs: Sushi[]) => xs.map((x) => x.toJSON(false) as Json);
    const structureDefinitions = json([
      ...pkg.profiles,
      ...pkg.extensions,
      ...pkg.logicals,
      ...pkg.resources,
    ]);
    const terms = json([...pkg.valueSets, ...pkg.codeSystems]);
    const sushiErrors = log.errors.map(message);
    const sushiWarnings = log.warnings.map(message);
    const afterSushi = performance.now();

    const next = new Map<string, FHIRSchema>();
    const schemas: FHIRSchema[] = [];
    for (const sd of structureDefinitions) {
      const key = JSON.stringify(sd);
      const schema = translated.get(key) ?? translate(sd as never);
      next.set(key, schema);
      schemas.push(schema);
    }
    translated = next;
    const afterTranslate = performance.now();

    const registry = createRegistry({
      packages: [{ name: 'fsh', version: '0.0.0', dependencies, schemas }, ...packages],
      root: ['fsh#0.0.0'],
    });
    const local = localTerminology(terms);
    const terminology = options.terminology
      ? createTerminology({ servers: [local, options.terminology], cache: false })
      : local;

    const instances: FshInstanceResult[] = [];
    const all: Sushi[] = pkg.instances;
    const ownResources = all.map((i) => i.toJSON(false) as Json);
    const referenceResolver = { resolve: resolverOver(ownResources) };
    const ctx: Context = {
      fcm: NO_PACKAGE_MANAGER,
      fhirschema: { resolve: fromSchemas(registry) },
      terminology,
      referenceResolver,
      ...(options.settings ? { settings: options.settings } : {}),
    };
    for (const [n, instance] of all.entries()) {
      const meta = instance._instanceMeta ?? {};
      // Inline instances are checked where they are used; logical-model instances are
      // not resources.
      if (meta.usage === 'Inline' || meta.sdKind === 'logical') continue;
      const resource = ownResources[n] as Json;
      const profile = meta.instanceOfUrl ? registry.resolve(meta.instanceOfUrl) : undefined;
      let result = await validate(ctx, resource, profile ? { profiles: [profile.url] } : {});
      if (result.deferred?.length) result = await resolveDeferred(ctx, result);
      const source = pkg.fshMap.get(instance.getFileName()) as Json | undefined;
      const location = source?.location as Json | undefined;
      instances.push({
        id: `${resource.resourceType}/${resource.id}`,
        name: String(meta.name ?? resource.id),
        instanceOf: meta.instanceOfUrl,
        usage: meta.usage,
        file: source?.file as string | undefined,
        line: location?.startLine as number | undefined,
        resource,
        result,
      });
    }
    const end = performance.now();
    return {
      valid: sushiErrors.length === 0 && instances.every((i) => i.result.valid),
      sushi: { errors: sushiErrors, warnings: sushiWarnings },
      instances,
      definitions: [...structureDefinitions, ...terms],
      timings: {
        sushi: round(afterSushi - started),
        translate: round(afterTranslate - afterSushi),
        validate: round(end - afterTranslate),
        total: round(end - started),
      },
    };
  };

  return {
    packages: packages.map((p) => `${p.name}#${p.version}`),
    validate(fsh) {
      const result = queue.then(() => run(fsh));
      queue = result.catch(() => undefined);
      return result;
    },
  };
}

async function loadSushi(): Promise<Sushi> {
  try {
    return await import('fsh-sushi');
  } catch {
    throw new Error(
      'Validating FSH needs SUSHI: install the optional dependency `fsh-sushi` (bun add fsh-sushi)',
    );
  }
}

// SUSHI logs to the console through winston; its messages are collected instead.
function quiet(sushi: Sushi): void {
  for (const transport of sushi.utils.logger.transports) transport.silent = true;
}

// The package index of SUSHI is SQLite in WebAssembly, asked tens of thousands of times
// per export with the same few hundred questions. The packages do not change after
// loading, so the answers are kept: export of mCODE 16.5 s → 7.9 s, the same output.
function memoizePackageLookups(defs: Sushi): void {
  const db = defs.packageDB;
  if (!db?.findResourceInfos) return;
  const find = db.findResourceInfos.bind(db);
  const answers = new Map<string, unknown>();
  db.findResourceInfos = (key: string, options: unknown = {}) => {
    const k = `${key}\u0000${JSON.stringify(options)}`;
    let answer = answers.get(k);
    if (answer === undefined) {
      answer = find(key, options);
      answers.set(k, answer);
    }
    return answer;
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

function message(m: { message: string; input?: string; location?: { startLine?: number } }) {
  return { message: m.message, file: m.input, line: m.location?.startLine };
}

const round = (ms: number) => Math.round(ms * 10) / 10;
