// Runs the official validator test suite — github.com/FHIR/fhir-test-cases,
// validator/manifest.json — and compares our answer with the recorded answer of the
// Java validator, case by case. docs/official-test-suite.md has the numbers.
//
//   bun run official-suite [--root <fhir-test-cases>] [--out <file.json>] [--only <name,…>]
//                          [--skip <suite/version/name/run,…>] [--progress <file>]
//                          [--versions <3.0,4.3,…>]
//                          [--tx <https://tx-dev.fhir.org>] [--tx-cache <dir | file.json>]
//                          [--fetch-canonicals [<dir>]]
//
// A manifest entry is one or two runs: the resource against its own type ("base"), and —
// when the entry has `profile` — against that profile ("profile"). Each run has an
// expected outcome of the Java validator. A run AGREES when both sides say "no errors" or
// both say "errors"; it MATCHES when the number of errors is the same too.

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import {
  type CanonicalManager,
  createCanonicalManager,
  createMemoryManager,
  createXverResolver,
  type ReportEntry,
  xverTargetTypesOf,
} from '@atomic-ehr/fhir-canonical-manager';
import type { FHIRSchema, StructureDefinition } from '../src/converter/types';
import {
  type Context,
  createCache,
  createTerminology,
  crossVersionPackageOf,
  DEFAULT_CONFIG,
  defaultPackagesFor,
  fileTerminologyCache,
  jsonTerminologyCache,
  type ReferenceResolver,
  type ResolveReference,
  resolveDeferred,
  type TerminologyEvaluator,
  translate,
  type ValidatorConfig,
  validate,
} from '../src/index';
// The fixtures are schemas translated beforehand (scripts/prepare-fixtures.ts): the runner
// answers from them first, then — for a case that fetches — from fcm (FHIR-98: open).
import {
  type DefinitionResolver,
  firstOf,
  fromFcm,
  fromSchemas,
  type PackageManager,
} from '../src/validator/source';
import { fhirXmlToJson } from '../test/support/fhir-xml';
import { localTerminology } from '../src/validator/local-terminology';
import { loadPackageFixtures, packageFixturesAvailable } from '../test/test-helpers';
import { TARBALLS } from './prepare-fixtures';

type Json = Record<string, unknown>;

// The runner's definitions are the fixtures; ctx.fcm is asked of nothing here.
const CASE_ONLY: PackageManager = {
  resolveEntry: async (url) => {
    throw Object.assign(new Error(`Cannot resolve canonical URL: ${url}`), { code: 'NOT_FOUND' });
  },
  read: async (entry) => {
    throw Object.assign(new Error(`${entry.id} was not given out here`), { code: 'INVALID_REFERENCE' });
  },
};
type Expected = string | { errorCount?: number; outcome?: Json; output?: string[] } | undefined;
type ManifestTest = {
  name: string;
  file: string;
  java?: Expected;
  supporting?: string[];
  profiles?: string[];
  packages?: string[];
  profile?: { source: string; supporting?: string[]; packages?: string[]; java?: Expected };
  logical?: unknown;
  matchetype?: unknown;
  [key: string]: unknown;
};
type Manifest = {
  versions?: { extensions?: string; terminology?: string };
  suites: Array<{ name: string; suites: Array<{ version: string; tests: ManifestTest[] }> }>;
};

const NOT_USED = 'the suite itself does not use this case (use-test: false)';

export type RunResult = {
  suite: string;
  version: string;
  name: string;
  run: 'base' | 'profile';
  /** Why the run was not made, when it was not. */
  notRun?: string;
  /** Error counts; `java` is undefined when the manifest records no outcome. */
  ours?: number;
  java?: number;
  oursIssues?: string[];
  javaIssues?: string[];
  /** Packages the entry names that we have no fixtures for. */
  missingPackages?: string[];
  /** Packages a loaded package depends on that we have no fixtures for. */
  missingDependencies?: string[];
  /** Packages loaded from fixtures whose tarball is not kept: their value sets and code systems are not there. */
  missingTerminology?: string[];
  ms?: number;
};

const args = process.argv.slice(2);
const arg = (name: string) => {
  const i = args.indexOf(name);
  return i < 0 ? undefined : args[i + 1];
};
const ROOT = arg('--root') ?? join(import.meta.dir, '..', '..', 'fhir-test-cases');
const DIR = join(ROOT, 'validator');
const ONLY = arg('--only')?.split(',');
// Each run is written here before it starts: the last line names a run that never ended.
const PROGRESS = arg('--progress');
const SKIP = new Set(arg('--skip')?.split(',') ?? []);
const VERSIONS = arg('--versions')?.split(',');
// A terminology server, as the Java tests have it (tx-dev.fhir.org): asked after the value
// sets of the case, through an answer cache on disk. Without --tx only the case answers.
const TX = arg('--tx');
const TX_CACHE = arg('--tx-cache') ?? join(import.meta.dir, '..', '.cache', 'tx');
// The path of the server for a FHIR version (tx.fhir.org serves R4B as R4).
const TX_PATH: Record<string, string> = { '3.0': 'r3', '4.0': 'r4', '4.3': 'r4', '5.0': 'r5' };
const txEngines = new Map<string, TerminologyEvaluator>();
const txFiles: Array<{ save(): Promise<void> }> = [];
function txFile(file: string) {
  const cache = jsonTerminologyCache(file, { record: true });
  txFiles.push(cache);
  return cache;
}
function txFor(version: string): TerminologyEvaluator | undefined {
  if (!TX) return undefined;
  let engine = txEngines.get(version);
  if (!engine) {
    engine = createTerminology({
      servers: [{ url: `${TX.replace(/\/$/, '')}/${TX_PATH[version] ?? 'r4'}`, timeoutMs: 30_000 }],
      // A .json path is one file read into memory (and written back); a folder — a file per answer.
      fileCache: TX_CACHE.endsWith('.json')
        ? txFile(TX_CACHE.replace(/\.json$/, `-${TX_PATH[version] ?? 'r4'}.json`))
        : fileTerminologyCache(join(TX_CACHE, TX_PATH[version] ?? 'r4')),
    });
    txEngines.set(version, engine);
  }
  return engine;
}

// `no-tx` of a case: the Java tests run it with no terminology server
// (`setNoTerminologyServer`), so only the value sets and code systems of the case answer.
// The manifest writes it as the string "true" and as a boolean; Java reads both.
function withoutServer(test: ManifestTest): boolean {
  return String(test['no-tx']) === 'true';
}

// A case with `"fetch-canonicals": true` gives the Java validator a fetcher: a profile in
// `meta.profile` that no package of the case has is downloaded. With --fetch-canonicals
// the runner does the same through the package manager — @atomic-ehr/fhir-canonical-manager
// with resolveMissing asks the package catalog and installs what it finds; it is the
// source of the definitions the case's packages lack (DESIGN.md §11.2). The network,
// so off by default; without the flag such a case is run without.
const FETCH_AT = args.indexOf('--fetch-canonicals');
const FETCH = FETCH_AT >= 0;
const FETCH_DIR =
  FETCH && args[FETCH_AT + 1] && !args[FETCH_AT + 1]?.startsWith('--')
    ? (args[FETCH_AT + 1] as string)
    : join(import.meta.dir, '..', '.cache', 'fetch');
const PACKAGE_CATALOG = 'https://packages2.fhir.org/packages';
const managers = new Map<string, Promise<CanonicalManager>>();
function managerFor(version: string, settings: ValidatorConfig): Promise<CanonicalManager> {
  const xver = xverFor(version, settings);
  const key = `${version} ${xver ? crossVersionPackageOf(settings) : ''}`;
  let manager = managers.get(key);
  if (!manager) {
    // fcm joins its working directory to the current one: a relative path keeps it there.
    const dir = relative(process.cwd(), join(FETCH_DIR, version));
    const fcm = createCanonicalManager({
      packages: [],
      workingDir: dir,
      resolveMissing: { catalog: PACKAGE_CATALOG, fhirVersion: version },
      // Cross-version extensions: the resolver is in the chain of the manager.
      ...(xver ? { resolvers: [xver] } : {}),
    });
    manager = fcm.init().then(() => fcm);
    managers.set(key, manager);
  }
  return manager;
}

/**
 * The package manager of a case — `ctx.fcm`: with `--fetch-canonicals` and a case that
 * fetches, the one that installs what is missing; else the cross-version resolver alone
 * (the definitions of the case itself are the fixtures, answered before it). Without
 * either, a manager that knows nothing.
 */
export async function caseFcm(
  version: string,
  settings: ValidatorConfig,
  fetches = false,
): Promise<PackageManager> {
  if (FETCH && fetches) return managerFor(version, settings);
  return xverFor(version, settings) ?? CASE_ONLY;
}

// `validateReference` of a case: what the Java validator does with a reference that points
// outside the resource (ReferenceValidationPolicy). Without the setting Java does not ask
// (IGNORE) and neither do we. With one of these it asks its fetcher, and a target the
// fetcher does not have is an error — except under CHECK_TYPE_IF_EXISTS.
const REFERENCE_POLICIES: Record<string, { missing: 'unresolved' | 'unknown' }> = {
  CHECK_TYPE_IF_EXISTS: { missing: 'unknown' },
  CHECK_EXISTS: { missing: 'unresolved' },
  CHECK_EXISTS_AND_TYPE: { missing: 'unresolved' },
  CHECK_VALID: { missing: 'unresolved' },
};
// The one target the fetcher of the Java tests makes up (ValidationTests.fetch).
const ALWAYS_THERE = 'Patient/test';
// The example hosts of the configuration. Java looks for the name anywhere in the reference.
const EXAMPLE_HOSTS = DEFAULT_CONFIG.exampleExtensionUrls.flatMap((match) =>
  'host' in match ? [match.host] : [],
);

/** A file of the suite named as the fetcher of the Java tests names a target. */
function targetFileOf(reference: string): string | undefined {
  const named = (ref: string) =>
    ['.json', '.xml']
      .map((extension) => join(DIR, `${ref.replaceAll('/', '-').toLowerCase()}${extension}`))
      .find((file) => existsSync(file));
  const whole = named(reference);
  if (whole || !reference.includes('/')) return whole;
  return named(reference.slice(reference.indexOf('/') + 1));
}

/**
 * The reference resolver of a case with `validateReference`: a target is there when the
 * suite has a file for it, as for the fetcher of the Java tests. What Java does not judge
 * is not judged here either ('unknown'): a conditional reference, and an example host
 * unless the case says `examples: false`.
 */
function referencesOf(test: ManifestTest): ReferenceResolver | undefined {
  const policy = REFERENCE_POLICIES[String(test.validateReference)];
  if (!policy) return undefined;
  const examples = test.examples !== false;
  return {
    resolve(reference) {
      if (reference.includes('?')) return 'unknown';
      if (examples && EXAMPLE_HOSTS.some((host) => reference.includes(host))) return 'unknown';
      if (reference === ALWAYS_THERE || targetFileOf(reference)) return 'resolved';
      return policy.missing;
    },
  };
}

// The settings of every run: DEFAULT_CONFIG.defaultPackages with the versions of the HL7
// extensions and terminology packages the manifest names (`versions.extensions`,
// `versions.terminology`), as ValidationTests does.
let RUN_SETTINGS: { defaultPackages: Record<string, string[]> } = {
  defaultPackages: DEFAULT_CONFIG.defaultPackages,
};
function settingsOf(manifest: Manifest): { defaultPackages: Record<string, string[]> } {
  const versionOf: Array<[string, string | undefined]> = [
    ['hl7.fhir.uv.extensions.', manifest.versions?.extensions],
    ['hl7.terminology.', manifest.versions?.terminology],
  ];
  const defaultPackages: Record<string, string[]> = {};
  for (const [fhir, ids] of Object.entries(DEFAULT_CONFIG.defaultPackages)) {
    defaultPackages[fhir] = ids.map((id) => {
      const version = versionOf.find(([prefix]) => id.startsWith(prefix))?.[1];
      return version ? `${id.split('#')[0]}#${version}` : id;
    });
  }
  return { defaultPackages };
}

// FHIR version of a suite → the fixtures of its core package.
const CORE: Record<string, string> = {
  '3.0': 'hl7.fhir.r3.core@3.0.2',
  '4.0': 'hl7.fhir.r4.core',
  '4.3': 'hl7.fhir.r4b.core@4.3.0',
  '5.0': 'hl7.fhir.r5.core',
};

const maps = new Map<string, Map<string, FHIRSchema>>();
function packageMap(fixture: string): Map<string, FHIRSchema> {
  let map = maps.get(fixture);
  if (!map) {
    map = indexSchemas(loadPackageFixtures(fixture));
    maps.set(fixture, map);
  }
  return map;
}

// Definitions of types first, so that a profile or an extension named like a type does
// not answer for the type.
function indexSchemas(schemas: FHIRSchema[]): Map<string, FHIRSchema> {
  const map = new Map<string, FHIRSchema>();
  const put = (key: unknown, schema: FHIRSchema) => {
    if (typeof key === 'string' && key.length > 0 && !map.has(key)) map.set(key, schema);
  };
  for (const s of schemas) if (s.derivation !== 'constraint' && s.name === s.type) put(s.type, s);
  for (const s of schemas) if (s.derivation !== 'constraint') put(s.name, s);
  for (const s of schemas) {
    put(s.url, s);
    if (s.url && s.version) put(`${s.url}|${s.version}`, s);
  }
  return map;
}

// `hl7.fhir.us.core#3.1.0`, `packages/hl7.fhir.test.verA#1.0.0.tgz`, `mimic/mimic-0.1.2.tgz`
// → the name of a fixture directory, if there is one.
function fixtureFor(pkg: string): string | undefined {
  const base = pkg.split('/').pop()?.replace(/\.tgz$/, '') ?? pkg;
  const [id, version] = base.includes('#') ? base.split('#') : [base.replace(/-(\d.*)$/, ''), /-(\d.*)$/.exec(base)?.[1]];
  for (const candidate of [version ? `${id}@${version}` : id, id]) {
    if (candidate && packageFixturesAvailable(candidate)) {
      if (candidate === id && version) {
        const pj = join(import.meta.dir, '..', 'test', 'fixtures', id, 'package.json');
        const actual = existsSync(pj) ? (JSON.parse(readFileSync(pj, 'utf8')) as Json).version : undefined;
        if (actual !== version) continue;
      }
      return candidate;
    }
  }
  return undefined;
}

const FIXTURES = join(import.meta.dir, '..', 'test', 'fixtures');

// Cross-version extensions (FHIR-83): fcm builds their definitions from the tables of
// settings.crossVersionPackage, as the Java validator does from the same package. What a
// type name is in the target version comes from the core package's StructureDefinitions
// (sd.ndjson — primitives included, which have no schemas).
// The tables are those of the case's settings.crossVersionPackage; without them such an
// extension is fs1101, and the runner says so once per package and version.
const xvers = new Map<string, CanonicalManager | undefined>();
export const xverWarnings: string[] = [];
export function xverFor(version: string, settings: ValidatorConfig): CanonicalManager | undefined {
  const pkg = crossVersionPackageOf(settings);
  const key = `${pkg} ${version}`;
  if (xvers.has(key)) return xvers.get(key);
  const tables = fixtureFor(pkg);
  const core = CORE[version];
  let resolver: CanonicalManager | undefined;
  if (!core) {
    // No core package of this version: the runner does not run its cases at all.
  } else if (!tables || !existsSync(join(FIXTURES, tables, 'other'))) {
    const warning = `cross-version extensions (FHIR ${version}): no tables of ${pkg} — test/fixtures/${tables ?? pkg.replace('#', '@')}/other is missing (bun run prepare-fixtures); such extensions are fs1101`;
    xverWarnings.push(warning);
    console.warn(`[official-suite] ${warning}`);
  } else {
    const coreDir = join(FIXTURES, core);
    const definitions = readFileSync(join(coreDir, 'sd.ndjson'), 'utf8')
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const fhirVersion = (JSON.parse(readFileSync(join(coreDir, 'package.json'), 'utf8')) as Json)
      .version as string;
    resolver = createXverResolver({
      tables: join(FIXTURES, tables, 'other'),
      fhirVersion,
      targetTypes: xverTargetTypesOf(createMemoryManager(definitions)),
    });
  }
  xvers.set(key, resolver);
  return resolver;
}

/** What the cross-version resolvers left out or could not map (fcm `report()`), by key. */
export function xverReport(): Array<{ resolver: string; entry: ReportEntry }> {
  return [...xvers].flatMap(([resolver, xver]) =>
    (xver?.report() ?? []).map((entry) => ({ resolver, entry })),
  );
}
// The core package is the bottom layer of every run already.
const CORE_PACKAGE = /^hl7\.fhir\.r\d+b?\.core$/;

const dependenciesOf = (packageJson: Json | undefined): string[] =>
  Object.entries((packageJson?.dependencies as Record<string, string> | undefined) ?? {})
    .filter(([name]) => !CORE_PACKAGE.test(name))
    .map(([name, version]) => `${name}#${version}`);

function fixtureDependencies(fixture: string): string[] {
  const path = join(FIXTURES, fixture, 'package.json');
  return existsSync(path) ? dependenciesOf(JSON.parse(readFileSync(path, 'utf8')) as Json) : [];
}

// A package the suite ships as a file (`packages/hl7.fhir.test.verA#1.0.0.tgz`): its
// StructureDefinitions as schemas, its ValueSets and CodeSystems for the terminology of
// the case, and what its package.json says it depends on.
type ShippedPackage = {
  schemas: Map<string, FHIRSchema>;
  terminology: Json[];
  dependencies: string[];
};
let unpackedAt: string | undefined;
let unpackedCount = 0;
// The `package` directory of a tarball, unpacked for this run.
function unpacked(tgz: string): string | undefined {
  if (!existsSync(tgz)) return undefined;
  unpackedAt ??= mkdtempSync(join(tmpdir(), 'official-suite-'));
  const dir = join(unpackedAt, String(++unpackedCount));
  mkdirSync(dir, { recursive: true });
  if (Bun.spawnSync(['tar', 'xzf', tgz, '-C', dir]).exitCode !== 0) return undefined;
  const root = join(dir, 'package');
  return existsSync(root) ? root : undefined;
}

// The ValueSets and CodeSystems of a package we have as a fixture. A fixture holds the
// StructureDefinitions only, so they are read from the tarball prepare-fixtures keeps
// (.cache/fhir-packages). No tarball: undefined, and the run names the package in
// `missingTerminology`.
const fixtureTerms = new Map<string, Json[] | undefined>();
function fixtureTerminology(fixture: string): Json[] | undefined {
  if (fixtureTerms.has(fixture)) return fixtureTerms.get(fixture);
  fixtureTerms.set(fixture, undefined);
  const path = join(FIXTURES, fixture, 'package.json');
  if (!existsSync(path)) return undefined;
  const { name, version } = JSON.parse(readFileSync(path, 'utf8')) as Json;
  const root = unpacked(join(TARBALLS, `${name}@${version}.tgz`));
  if (!root) return undefined;
  const terminology: Json[] = [];
  for (const file of readdirSync(root).sort()) {
    if (!file.endsWith('.json') || file === 'package.json') continue;
    let resource: Json;
    try {
      resource = JSON.parse(readFileSync(join(root, file), 'utf8')) as Json;
    } catch {
      continue;
    }
    if (resource.resourceType === 'ValueSet' || resource.resourceType === 'CodeSystem') {
      terminology.push(resource);
    }
  }
  fixtureTerms.set(fixture, terminology);
  return terminology;
}

const shipped = new Map<string, ShippedPackage | undefined>();
function shippedPackage(file: string): ShippedPackage | undefined {
  if (shipped.has(file)) return shipped.get(file);
  shipped.set(file, undefined);
  const root = unpacked(join(DIR, file));
  if (!root) return undefined;
  const schemas: FHIRSchema[] = [];
  const terminology: Json[] = [];
  let packageJson: Json | undefined;
  for (const name of readdirSync(root).sort()) {
    if (!name.endsWith('.json')) continue;
    let resource: Json;
    try {
      resource = JSON.parse(readFileSync(join(root, name), 'utf8')) as Json;
    } catch {
      continue;
    }
    if (name === 'package.json') packageJson = resource;
    else if (resource.resourceType === 'ValueSet' || resource.resourceType === 'CodeSystem') {
      terminology.push(resource);
    } else if (resource.resourceType === 'StructureDefinition') {
      try {
        schemas.push(translate(resource as unknown as StructureDefinition));
      } catch {
        // a definition the converter refuses is not part of the layer
      }
    }
  }
  const found = {
    schemas: indexSchemas(schemas),
    terminology,
    dependencies: dependenciesOf(packageJson),
  };
  shipped.set(file, found);
  return found;
}

/**
 * What `resolve()` of an invariant finds outside the resource: the file of the suite the
 * fetcher of the Java tests reads (ValidationTests.fetch). The FHIRPath host of Java asks
 * the fetcher whatever `validateReference` of the case says, so this is given to every case.
 */
function targetsOf(core: Map<string, FHIRSchema>): ResolveReference {
  return ({ reference }) => {
    if (typeof reference !== 'string') return undefined;
    if (reference === ALWAYS_THERE) return { resourceType: 'Patient' };
    const file = targetFileOf(reference);
    if (!file) return undefined;
    const target = readResource(relative(DIR, file), core);
    return typeof target === 'string' ? undefined : target;
  };
}

function readResource(file: string, core: Map<string, FHIRSchema>): Json | string {
  const path = join(DIR, file);
  if (!existsSync(path)) return `file not found: ${file}`;
  const text = readFileSync(path, 'utf8');
  try {
    if (file.endsWith('.json')) return JSON.parse(text) as Json;
    if (file.endsWith('.xml')) return fhirXmlToJson(text, (ref) => core.get(ref)) as Json;
  } catch (e) {
    return `cannot parse ${file}: ${(e as Error).message.slice(0, 120)}`;
  }
  return `format not supported: .${file.split('.').pop()}`;
}

function expectedErrors(java: Expected): { count: number; issues: string[] } | undefined {
  if (java === undefined) return undefined;
  let outcome: Json | undefined;
  if (typeof java === 'string') {
    const path = join(DIR, 'outcomes', java);
    if (!existsSync(path)) return undefined;
    try {
      outcome = JSON.parse(readFileSync(path, 'utf8')) as Json;
    } catch {
      return undefined;
    }
  } else if (java.outcome) {
    outcome = java.outcome;
  } else if (typeof java.errorCount === 'number') {
    return { count: java.errorCount, issues: (java.output ?? []).filter((l) => /^(ERROR|FATAL)/i.test(l)) };
  } else {
    return undefined;
  }
  if (outcome.resourceType !== 'OperationOutcome') return undefined;
  const issues = ((outcome.issue as Json[] | undefined) ?? [])
    .filter((i) => i.severity === 'error' || i.severity === 'fatal')
    .map((i) => {
      const where = ((i.expression as string[] | undefined) ?? []).join(',');
      const text = ((i.details as Json | undefined)?.text as string | undefined) ?? String(i.diagnostics ?? '');
      return `${where} :: ${text}`;
    });
  return { count: issues.length, issues };
}

async function runOne(
  suite: string,
  version: string,
  test: ManifestTest,
  run: 'base' | 'profile',
): Promise<RunResult> {
  const result: RunResult = { suite, version, name: test.name, run };
  const java = expectedErrors(run === 'base' ? test.java : test.profile?.java);
  if (java) {
    result.java = java.count;
    result.javaIssues = java.issues;
  }
  // The Java suite does not run such a case (ValidationTests: `use-test` false returns
  // before anything is validated), so the outcome recorded for it is nobody's answer.
  if (test['use-test'] === false) {
    result.notRun = NOT_USED;
    return result;
  }
  const coreFixture = CORE[version];
  if (!coreFixture || !packageFixturesAvailable(coreFixture)) {
    result.notRun = `FHIR ${version}: no schemas of this version`;
    return result;
  }
  if (test.logical !== undefined && run === 'base' && /\.(xml|json)$/.test(test.file) === false) {
    result.notRun = 'format not supported';
    return result;
  }
  const core = packageMap(coreFixture);
  const data = readResource(test.file, core);
  if (typeof data === 'string') {
    result.notRun = data;
    return result;
  }

  // The packages of the case, each after what it depends on: a later layer wins. A
  // package named as a file — or one `package-map` points to a file for — is read from
  // the suite; any other is a fixture, if we have it.
  const layers: Map<string, FHIRSchema>[] = [];
  const packageTerminology: Json[] = [];
  const missing: string[] = [];
  const missingDependencies: string[] = [];
  const missingTerminology: string[] = [];
  const files = (test['package-map'] ?? {}) as Record<string, string>;
  const added = new Set<string>();
  // The packages every run starts from (DEFAULT_CONFIG.defaultPackages, with the version
  // of the HL7 extensions the manifest names — as ValidationTests sets Java up); the core
  // is the bottom layer already.
  for (const pkg of defaultPackagesFor(version, RUN_SETTINGS)) {
    if (CORE_PACKAGE.test(pkg.split('#')[0] ?? '')) continue;
    const fixture = fixtureFor(pkg);
    if (fixture) layers.push(packageMap(fixture));
    else missingDependencies.push(pkg);
    added.add(pkg);
  }
  const add = (pkg: string, asDependency: boolean): void => {
    if (added.has(pkg)) return;
    added.add(pkg);
    const file = pkg.endsWith('.tgz') ? pkg : files[pkg];
    const fromSuite = file === undefined ? undefined : shippedPackage(file);
    if (fromSuite) {
      for (const dependency of fromSuite.dependencies) add(dependency, true);
      layers.push(fromSuite.schemas);
      packageTerminology.unshift(...fromSuite.terminology);
      return;
    }
    const fixture = fixtureFor(pkg);
    if (!fixture) {
      (asDependency ? missingDependencies : missing).push(pkg);
      return;
    }
    for (const dependency of fixtureDependencies(fixture)) add(dependency, true);
    layers.push(packageMap(fixture));
    const terminology = fixtureTerminology(fixture);
    if (terminology) packageTerminology.unshift(...terminology);
    else missingTerminology.push(pkg);
  };
  for (const pkg of [...(test.packages ?? []), ...((run === 'profile' && test.profile?.packages) || [])]) {
    add(pkg, false);
  }
  if (missing.length > 0) result.missingPackages = missing;
  if (missingDependencies.length > 0) result.missingDependencies = missingDependencies;
  if (missingTerminology.length > 0) result.missingTerminology = missingTerminology;

  const local: FHIRSchema[] = [];
  // The value sets and code systems the case brings: the only terminology there is.
  const ownTerminology: Json[] = [];
  const load = (file: string, readWith = core): FHIRSchema | undefined => {
    const resource = readResource(file, readWith);
    if (typeof resource === 'string') return undefined;
    if (resource.resourceType === 'ValueSet' || resource.resourceType === 'CodeSystem') {
      ownTerminology.push(resource);
    }
    if (resource.resourceType !== 'StructureDefinition') return undefined;
    try {
      const schema = translate(resource as unknown as StructureDefinition);
      local.push(schema);
      return schema;
    } catch {
      return undefined;
    }
  };
  for (const file of [...(test.supporting ?? []), ...(test.profiles ?? [])]) load(file);
  // `supporting5`: definitions written in R5 whatever the version of the case.
  const r5 = CORE['5.0'];
  if (r5 && packageFixturesAvailable(r5)) {
    for (const file of (test.supporting5 as string[] | undefined) ?? []) load(file, packageMap(r5));
  }
  let profile: FHIRSchema | undefined;
  if (run === 'profile' && test.profile) {
    for (const file of test.profile.supporting ?? []) load(file);
    profile = load(test.profile.source);
    if (!profile) {
      result.notRun = `profile is not a StructureDefinition we can read: ${test.profile.source}`;
      return result;
    }
  }
  const overlay = indexSchemas(local);
  // As the Java runner sets its validator up (ValidationTests): an unknown extension is
  // an error, except under the domains the case allows; example hosts are allowed
  // unless the case says \`examples: false\`.
  const domains = [
    ...(typeof test['allowed-extension-domain'] === 'string' ? [test['allowed-extension-domain']] : []),
    ...((test['allowed-extension-domains'] as string[] | undefined) ?? []),
  ];
  const lookup = (ref: string): FHIRSchema | undefined => {
    const own = overlay.get(ref);
    if (own) return own;
    for (let i = layers.length - 1; i >= 0; i--) {
      const found = layers[i]?.get(ref);
      if (found) return found;
    }
    return core.get(ref);
  };
  const references = referencesOf(test);
  const settings = {
    ...RUN_SETTINGS,
    errorOnUnknownExtension: true,
    allowedExtensionDomains: domains,
    allowExampleExtensions: test.examples !== false,
    // A target that is not found is an error for Java once the case asks to look for it.
    ...(references ? { severity: [{ rule: 'reference' as const, level: 'error' as const }] } : {}),
  };
  const started = performance.now();
  try {
    // The packages of the case answer first. A case that lets the Java validator fetch asks
    // the package manager for what they lack — the validator walks, asks the misses at
    // once, walks again (DESIGN.md §11.2).
    // Cross-version extensions and fetched definitions come from ctx.fcm, as any definition.
    const fcm = await caseFcm(version, settings, test['fetch-canonicals'] === true);
    const resolve = fcm === CASE_ONLY ? fromSchemas(lookup) : firstOf(fromSchemas(lookup), fromFcm(fcm));
    const terminology = [...ownTerminology, ...packageTerminology];
    const server = withoutServer(test) ? undefined : txFor(version);
    // The case first — it knows its own value sets; then the server, if there is one.
    const chain: TerminologyEvaluator[] = [];
    if (terminology.length > 0) chain.push(localTerminology(terminology));
    if (server) chain.push(server);
    const ctx: Context = {
      fcm,
      fhirschema: { resolve },
      // A context made by hand over the definitions of one case: its own cache.
      cache: createCache(),
      settings,
      resolveReference: targetsOf(core),
      ...(references ? { references } : {}),
      ...(chain.length > 0
        ? {
            terminology:
              chain.length === 1
                ? (chain[0] as TerminologyEvaluator)
                : createTerminology({ servers: chain, cache: false }),
          }
        : {}),
    };
    let answer = await validate(ctx, data, profile ? { profiles: [profile.url] } : {});
    // Bindings: the value sets of the case, then — with --tx — a terminology server. A
    // question neither can answer stays unanswered. References: only for a case with
    // `validateReference`.
    if ((chain.length > 0 || references) && (answer.deferred?.length ?? 0) > 0) {
      answer = await resolveDeferred(ctx, answer);
    }
    // `suppress`: findings the case tells the validator not to count. Java matches them
    // by message text; ours are matched by the key of the invariant (`eld-20`).
    const suppressed = new Set((test.suppress as string[] | undefined) ?? []);
    const keyOf = (i: { rule?: unknown }) => (i.rule as { key?: string } | undefined)?.key;
    const errors = answer.issues.filter((i) => {
      if ((i.severity ?? 'error') !== 'error') return false;
      const key = keyOf(i);
      return !(key !== undefined && suppressed.has(key));
    });
    result.ours = errors.length;
    result.oursIssues = errors.map((i) => {
      const key = keyOf(i);
      return `${i.code}${key ? ` ${key}` : ''} @ ${i.path.join('.')}`;
    });
  } catch (e) {
    result.notRun = `validate() threw: ${(e as Error).message.slice(0, 160)}`;
  }
  result.ms = Math.round(performance.now() - started);
  return result;
}

export async function runOfficialSuite(): Promise<RunResult[]> {
  const manifest = JSON.parse(readFileSync(join(DIR, 'manifest.json'), 'utf8')) as Manifest;
  RUN_SETTINGS = settingsOf(manifest);
  const out: RunResult[] = [];
  for (const suite of manifest.suites) {
    for (const group of suite.suites) {
      if (VERSIONS && !VERSIONS.includes(group.version)) continue;
      for (const test of group.tests) {
        if (ONLY && !ONLY.includes(test.name)) continue;
        for (const run of test.profile ? (['base', 'profile'] as const) : (['base'] as const)) {
          const id = `${suite.name}/${group.version}/${test.name}/${run}`;
          if (SKIP.has(id)) {
            out.push({ suite: suite.name, version: group.version, name: test.name, run, notRun: 'does not finish' });
            continue;
          }
          if (PROGRESS) appendFileSync(PROGRESS, `${id}\n`);
          const result = await runOne(suite.name, group.version, test, run);
          if (PROGRESS) {
            const mb = Math.round(process.memoryUsage().rss / 1e6);
            appendFileSync(PROGRESS, `  ${result.ms ?? 0} ms, ${mb} MB${result.notRun ? `, not run: ${result.notRun}` : ''}\n`);
          }
          out.push(result);
        }
      }
    }
  }
  return out;
}

export function summarize(results: RunResult[]) {
  const compared = results.filter((r) => r.notRun === undefined && r.java !== undefined);
  const agree = compared.filter((r) => (r.ours ?? 0) > 0 === (r.java ?? 0) > 0);
  const match = compared.filter((r) => r.ours === r.java);
  return {
    runs: results.length,
    notRun: results.filter((r) => r.notRun !== undefined).length,
    noJavaOutcome: results.filter((r) => r.notRun === undefined && r.java === undefined).length,
    compared: compared.length,
    agree: agree.length,
    match: match.length,
  };
}

if (import.meta.main) {
  if (!existsSync(join(DIR, 'manifest.json'))) {
    console.error(`no manifest at ${DIR} — clone github.com/FHIR/fhir-test-cases or pass --root`);
    process.exit(2);
  }
  const results = await runOfficialSuite();
  for (const file of txFiles) await file.save();
  if (unpackedAt) rmSync(unpackedAt, { recursive: true, force: true });
  const out = arg('--out');
  if (out) writeFileSync(out, JSON.stringify(results));
  const total = summarize(results);
  console.log(JSON.stringify(total));
  const report = xverReport();
  if (report.length > 0) {
    console.log(`cross-version resolver report: ${report.length} entries`);
    for (const { resolver, entry } of report) console.log(`  ${resolver}: ${JSON.stringify(entry)}`);
  }
  const bySuite = new Map<string, RunResult[]>();
  for (const r of results) bySuite.set(r.suite, [...(bySuite.get(r.suite) ?? []), r]);
  for (const [suite, rows] of [...bySuite].sort((a, b) => b[1].length - a[1].length)) {
    const s = summarize(rows);
    console.log(
      `${suite.padEnd(20)} runs ${String(s.runs).padStart(4)}  not run ${String(s.notRun).padStart(4)}  compared ${String(s.compared).padStart(4)}  agree ${String(s.agree).padStart(4)}  match ${String(s.match).padStart(4)}`,
    );
  }
}
