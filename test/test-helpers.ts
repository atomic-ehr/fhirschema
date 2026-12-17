// Test-case loader and matcher for data-driven test suites.
// YAML case files live under test/cases/<phase>/*.yaml.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'js-yaml';

// ─── translator cases ────────────────────────────────────────────────────

export type TranslatorCase = {
  desc: string;
  /** Partial StructureDefinition. Merged into `defaults.sd` from the file. */
  sd: Record<string, unknown>;
  /** Partial expected FHIRSchema (subset match). Mutually exclusive with `throws`. */
  expected?: Record<string, unknown>;
  /** Substring of error message expected on translate(). */
  throws?: string;
  only?: boolean;
  skip?: boolean;
};

export type TranslatorSuite = {
  suite: string;
  defaults?: { sd?: Record<string, unknown> };
  tests: TranslatorCase[];
};

// ─── validator cases ─────────────────────────────────────────────────────

export type ValidatorCase = {
  desc: string;
  /** FHIRSchemas passed as the second arg to validate(). */
  schemas: Record<string, unknown>[];
  /** Resource / value to validate. */
  data: unknown;
  /** Options forwarded as the 4th arg to validate(). */
  options?: Record<string, unknown>;
  /**
   * StructureDefinitions the case's package manager holds besides the suite's packages:
   * a full StructureDefinition, or `{ type, url?, base?, …, rows }` — the form of
   * `sd()` in test/support/sd.ts (a row is keyed by the element id).
   */
  definitions?: Record<string, unknown>[];
  /** Profiles the resource is validated against (`validate(ctx, data, { profiles })`). */
  profiles?: string[];
  /**
   * Schemas to register in the test ctx. Resolution keys: each schema's `url`,
   * `name`, and `type` are all registered. Caller can override per-case via
   * `defaults.registry` from the file.
   */
  registry?: Record<string, unknown>[];
  /**
   * Expected issues. The matcher requires each entry in `issues` to find a
   * matching issue in the actual output (subset on issue fields). Extra issues
   * in the actual output cause failure — assert all expected codes are present
   * AND no surprise codes appear.
   */
  issues?: Array<{
    code: string;
    path?: (string | number)[] | string;
    expected?: unknown;
    got?: unknown;
  }>;
  /** Shortcut for { issues: [] }. */
  valid?: boolean;
  only?: boolean;
  skip?: boolean;
  /** Why the case is skipped: the gap it stands for. */
  _skipReason?: string;
  /** Validate against the first profile of `_loadProfile` (test/validator.test.ts). */
  _applyProfile?: boolean;
  /**
   * A second run of the same resource, against the first profile of `_loadProfile` —
   * the `profile` half of a fhir-test-cases manifest entry. A test of its own.
   */
  _profileRun?: Pick<ValidatorCase, 'issues' | 'valid' | 'skip' | '_skipReason'>;
};

/**
 * The tests a list of cases stands for: a case with `_profileRun` is two — the case
 * itself, and the same resource validated against its first loaded profile.
 */
export function withProfileRuns(cases: ValidatorCase[]): ValidatorCase[] {
  return cases.flatMap((t) => {
    const profileRun = t._profileRun;
    if (!profileRun) return [t];
    const { valid: _v, issues: _i, skip: _s, _skipReason: _r, _profileRun: _p, ...rest } = t;
    return [t, { ...rest, ...profileRun, desc: `${t.desc} — by profile`, _applyProfile: true }];
  });
}

export type ValidatorSuite = {
  suite: string;
  defaults?: {
    /** Schemas auto-registered in the resolver context for every test. */
    registry?: Record<string, unknown>[];
    /** StructureDefinitions for every test (the form of a case's `definitions`). */
    definitions?: Record<string, unknown>[];
    /** Shortcut: auto-load hl7.fhir.r4.core into ctx. */
    useR4?: boolean;
    /** Generic: load any number of prepared packages by id. */
    usePackages?: string[];
    /** Evaluate invariants (default engine, @atomic-ehr/fhirpath). Off unless set. */
    useFhirpath?: boolean;
    /** Wire a test terminology evaluator (urn:vs:colors → red/green/blue). */
    useTerminology?: boolean;
    /** Wire the live tx.health-samurai.io adapter (sync HTTP via curl). */
    useTxServer?: boolean;
    /** Wire a test reference resolver (knows Patient/1, Patient/2, Organization/org1). */
    useReferenceResolver?: boolean;
  };
  tests: ValidatorCase[];
};

// ─── generic ─────────────────────────────────────────────────────────────

export type SuiteFile<S = TranslatorSuite | ValidatorSuite> = {
  /** Relative file name without extension, e.g. "cardinality". */
  name: string;
  /** Full absolute path. */
  path: string;
  suite: S;
};

/** Load every *.yaml under a directory (recursive). */
export function loadSuites<S = TranslatorSuite>(dir: string): SuiteFile<S>[] {
  const out: SuiteFile<S>[] = [];
  for (const entry of readdirSync(dir).sort()) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...loadSuites<S>(full));
      continue;
    }
    if (!entry.endsWith('.yaml') && !entry.endsWith('.yml')) continue;
    const suite = load(readFileSync(full, 'utf8')) as S;
    const tests = (suite as unknown as { tests?: unknown[] })?.tests;
    if (!suite || !Array.isArray(tests)) {
      throw new Error(`Invalid suite file (missing tests[]): ${full}`);
    }
    out.push({
      name: entry.replace(/\.ya?ml$/, ''),
      path: full,
      suite,
    });
  }
  return out;
}

/** Deep-merge `b` into `a`; arrays are replaced, not concatenated. */
export function deepMerge<T extends Record<string, unknown>>(a: T, b: T): T {
  const out: Record<string, unknown> = { ...a };
  for (const k of Object.keys(b)) {
    const av = (a as Record<string, unknown>)[k];
    const bv = (b as Record<string, unknown>)[k];
    if (isPlainObject(av) && isPlainObject(bv)) {
      out[k] = deepMerge(av, bv);
    } else {
      out[k] = bv;
    }
  }
  return out as T;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

// ─── FHIR package fixtures ───────────────────────────────────────────────

import type { FHIRSchema, StructureDefinition } from '../src/converter/types.js';
import { translate } from '../src/converter/index.js';
import { fhirXmlToJson } from './support/fhir-xml';
import { isFresh } from '../scripts/fixture-cache.js';

const FIXTURES_ROOT = join(import.meta.dir, 'fixtures');

let _r4Cache: FHIRSchema[] | undefined;

/**
 * Load every FHIRSchema from test/fixtures/<pkg>/. Cached per-process.
 * The fixtures are generated by `bun run prepare-fixtures` (auto-run on
 * `bun test` via the `pretest` script).
 */
/**
 * Whether a package's prepared fixtures exist locally (test/fixtures/<pkg>/).
 * Lets data-driven suites skip — rather than fail — cases whose fixtures were
 * not produced by `bun run prepare-fixtures` in this environment.
 */
export function packageFixturesAvailable(pkgId: string): boolean {
  return existsSync(join(FIXTURES_ROOT, pkgId));
}

/**
 * A fixture directory as a package for `createRegistry`: its schemas plus the name,
 * version and dependencies of the package's own `package.json` (kept by prepare-fixtures).
 */
export function loadRegistryPackage(pkgId: string): {
  name: string;
  version: string;
  dependencies: Record<string, string>;
  schemas: FHIRSchema[];
} {
  const file = join(FIXTURES_ROOT, pkgId, 'package.json');
  const json = JSON.parse(readFileSync(file, 'utf8')) as {
    name: string;
    version: string;
    dependencies?: Record<string, string>;
  };
  return {
    name: json.name,
    version: json.version,
    dependencies: json.dependencies ?? {},
    schemas: loadPackageFixtures(pkgId),
  };
}

/** Whether the fixtures of a package are there together with its `package.json`. */
export function registryPackageAvailable(pkgId: string): boolean {
  return existsSync(join(FIXTURES_ROOT, pkgId, 'package.json'));
}

export function loadPackageFixtures(pkgId: string): FHIRSchema[] {
  if (pkgId === 'hl7.fhir.r4.core' && _r4Cache) return _r4Cache;

  // Accept both bare id (core packages) and `id@version` (others).
  const dir = join(FIXTURES_ROOT, pkgId);
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    throw new Error(`Fixtures for ${pkgId} not prepared. Run: bun run prepare-fixtures`);
  }
  // Fixtures are a cache of translate() output: refuse ones built with another
  // CONVERTER_VERSION instead of silently testing against old schemas.
  if (!isFresh(dir)) {
    throw new Error(
      `Fixtures for ${pkgId} are stale (built with another CONVERTER_VERSION). Run: bun run prepare-fixtures`,
    );
  }
  const out: FHIRSchema[] = [];
  for (const f of entries) {
    if (!f.endsWith('.fs.json')) continue;
    out.push(JSON.parse(readFileSync(join(dir, f), 'utf8')) as FHIRSchema);
  }
  if (pkgId === 'hl7.fhir.r4.core') _r4Cache = out;
  return out;
}

/**
 * Load a FHIR StructureDefinition file (relative to fhir-test-cases/validator)
 * and translate it on-the-fly to a FHIRSchema. Used by Graham profile-loading
 * cases that ship custom SDs alongside test data.
 */
const FHIR_TEST_CASES_ROOT = join(import.meta.dir, '..', '..', 'fhir-test-cases', 'validator');

/** Whether the external HL7 fhir-test-cases checkout is present (for _loadProfile cases). */
export function fhirTestCasesAvailable(): boolean {
  return existsSync(FHIR_TEST_CASES_ROOT);
}
const _profileCache = new Map<string, FHIRSchema | null>();

// XML is read with the schemas of the core in hand (test/support/fhir-xml.ts): the core
// the definition says it is written for, R4 unless it states 5.x.
const _coreResolvers = new Map<string, (ref: string) => FHIRSchema | undefined>();
function coreResolverFor(xml: string): (ref: string) => FHIRSchema | undefined {
  const r5 = /<fhirVersion\s+value="5\./.test(xml) && packageFixturesAvailable('hl7.fhir.r5.core');
  const pkg = r5 ? 'hl7.fhir.r5.core' : 'hl7.fhir.r4.core';
  let resolve = _coreResolvers.get(pkg);
  if (!resolve) {
    const map = buildResolverMap(loadPackageFixtures(pkg));
    resolve = (ref) => map.get(ref);
    _coreResolvers.set(pkg, resolve);
  }
  return resolve;
}

/**
 * A StructureDefinition file of fhir-test-cases as written (XML read into JSON). A value
 * set, a code system or an implementation guide in a case's list is not one: `undefined`.
 */
export function loadProfileDefinition(relPath: string): StructureDefinition | undefined {
  const full = join(FHIR_TEST_CASES_ROOT, relPath);
  let raw: string;
  try {
    raw = readFileSync(full, 'utf8');
  } catch {
    throw new Error(`profile file not found: ${full}`);
  }
  const sd: StructureDefinition = relPath.endsWith('.xml')
    ? (fhirXmlToJson(raw, coreResolverFor(raw)) as unknown as StructureDefinition)
    : (JSON.parse(raw) as StructureDefinition);
  return sd.resourceType === 'StructureDefinition' ? sd : undefined;
}

/**
 * The FHIRSchema of a StructureDefinition file of fhir-test-cases. A case also lists the
 * value sets, code systems and implementation guides it needs: those are not schemas,
 * and the answer for them is `undefined`.
 */
export function loadProfileSchema(relPath: string): FHIRSchema | undefined {
  const cached = _profileCache.get(relPath);
  if (cached !== undefined) return cached ?? undefined;
  const full = join(FHIR_TEST_CASES_ROOT, relPath);
  let raw: string;
  try {
    raw = readFileSync(full, 'utf8');
  } catch {
    throw new Error(`profile file not found: ${full}`);
  }
  const sd: StructureDefinition = relPath.endsWith('.xml')
    ? (fhirXmlToJson(raw, coreResolverFor(raw)) as unknown as StructureDefinition)
    : (JSON.parse(raw) as StructureDefinition);
  if (sd.resourceType !== 'StructureDefinition') {
    _profileCache.set(relPath, null);
    return undefined;
  }
  const schema = translate(sd);
  _profileCache.set(relPath, schema);
  return schema;
}

/**
 * Build a resolver map keyed by `url`, `name`, and (for base schemas only)
 * `type`. A schema is treated as the canonical for its `type` only when
 * `name === type` — otherwise it's a profile whose type-key would shadow
 * the real base (e.g. an Observation profile would otherwise register under
 * "Observation" and outrank the base).
 *
 * Definitions of types go first: a profile or an extension that happens to be
 * named like a type (R4 has an extension named `FamilyMemberHistory`) must not
 * answer for the type.
 */
export function buildResolverMap(schemas: FHIRSchema[]): Map<string, FHIRSchema> {
  const map = new Map<string, FHIRSchema>();
  const constrains = (s: FHIRSchema) => s.derivation === 'constraint';
  for (const s of [...schemas.filter((s) => !constrains(s)), ...schemas.filter(constrains)]) {
    const keys = [s.url, s.name];
    if (s.name === s.type) keys.push(s.type);
    for (const k of keys) {
      if (typeof k === 'string' && k.length > 0 && !map.has(k)) map.set(k, s);
    }
  }
  return map;
}

/**
 * Deep-subset match: every key in `expected` must exist in `actual` and
 * deep-match. Extra keys in `actual` are allowed. Arrays must match length
 * and order. Returns null on match, otherwise a human-readable mismatch path.
 */
export function subsetMatch(expected: unknown, actual: unknown, path = ''): string | null {
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) return `${path}: expected array, got ${typeof actual}`;
    if (expected.length !== actual.length)
      return `${path}: array length ${actual.length}, expected ${expected.length}`;
    for (let i = 0; i < expected.length; i++) {
      const m = subsetMatch(expected[i], actual[i], `${path}[${i}]`);
      if (m) return m;
    }
    return null;
  }
  if (isPlainObject(expected)) {
    if (!isPlainObject(actual)) return `${path}: expected object, got ${typeof actual}`;
    for (const k of Object.keys(expected)) {
      const m = subsetMatch(expected[k], actual[k], path ? `${path}.${k}` : k);
      if (m) return m;
    }
    return null;
  }
  // primitives — strict equality
  if (expected !== actual) {
    return `${path}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`;
  }
  return null;
}
