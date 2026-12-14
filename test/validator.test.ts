// Data-driven validator suite. Loads every test/cases/validator/*.yaml and
// runs each test case against validate(). Mirrors the translator runner.
//
// Case file shape:
//   suite: Human description
//   defaults:
//     registry: [ ...FHIRSchemas auto-registered for every test... ]
//   tests:
//     - desc: ...
//       schemas: [ ...InputSchema[]... ]    # passed as 2nd arg to validate()
//       registry: [ ...extra schemas for ctx.resolve... ]
//       data: ...resource...
//       valid: true                         # shortcut for issues: []
//       issues:
//         - { code: fsNNN, path: [...] }    # subset match on each issue field;
//                                           # actual must contain a matching one
//                                           # AND no extra issues are tolerated
//       only: true                          # focus
//       skip: true                          # skip
//       _skipReason: ...                    # why: the gap it stands for
//
// Cases imported from fhir-test-cases (`fhir-tests/<name>` is the name in its
// manifest) also use:
//       _usePackages: [ ...fixture dirs... ]   # instead of the suite's packages
//       _loadProfile: [ file, ... ]            # files of ../fhir-test-cases/validator;
//                                              # StructureDefinitions are translated
//                                              # and registered, XML or JSON
//       _applyProfile: true                    # validate against the FIRST loaded
//                                              # profile (the manifest's
//                                              # `profile.source`)
//       _applyProfileUrl: http://...           # validate against this profile
//       _profileRun:                           # the manifest's second run of the
//         valid: true | issues: [...]          # same resource, against the first
//         skip: true, _skipReason: ...         # loaded profile: a test of its own,
//                                              # "<desc> — by profile"
//
// A case that runs states what it expects: `valid` or `issues`.

import { afterAll, describe, expect, it } from 'bun:test';
import { join } from 'node:path';
import { relative } from 'node:path';
import type { FHIRSchema } from '../src/converter/types.js';
import type {
  ReferenceResolver,
  TerminologyEvaluator,
  ValidateContext,
  ValidationIssue,
} from '../src/validator/index.js';
import { fromSchemas } from '../src/validator/index.js';
import { createTerminology, jsonTerminologyCache } from '../src/validator/terminology.js';

const TEST_VALUESETS: Record<string, Set<string>> = {
  'urn:vs:colors': new Set(['red', 'green', 'blue']),
};

// The tx suite answers from recorded answers, without the network: a question the file
// does not hold is asked of the server. TX_RECORD=1 asks and writes the answers back.
const TX_RECORD = process.env.TX_RECORD === '1';
const txAnswers = jsonTerminologyCache(
  join(import.meta.dir, 'cases', 'validator', 'terminology-tx.answers.json'),
  { record: TX_RECORD },
);
const txAdapter = createTerminology({
  servers: [{ url: 'https://tx.health-samurai.io/fhir' }],
  cache: txAnswers,
});
afterAll(() => txAnswers.save());

const terminologyAdapter: TerminologyEvaluator = {
  validateCode: (valueSet, value) => {
    const vs = TEST_VALUESETS[valueSet];
    if (!vs) return 'unknown';
    let code: unknown;
    if (typeof value === 'string') code = value;
    else if (value && typeof value === 'object') {
      const v = value as Record<string, unknown>;
      code = v.code; // Coding.code
      if (code === undefined && Array.isArray(v.coding)) {
        // CodeableConcept.coding[0].code (simplified)
        code = (v.coding[0] as { code?: unknown } | undefined)?.code;
      }
    }
    if (typeof code !== 'string') return 'unknown';
    return vs.has(code) ? 'in' : 'not-in';
  },
};

const TEST_RESOURCES = new Set(['Patient/1', 'Patient/2', 'Organization/org1']);

const referenceResolverAdapter: ReferenceResolver = {
  resolve: (reference) => {
    // Strip absolute URL prefix if present
    const local = /([A-Z][A-Za-z]+\/[^/]+)$/.exec(reference)?.[1] ?? reference;
    return TEST_RESOURCES.has(local) ? 'resolved' : 'unresolved';
  },
};
import {
  buildResolverMap,
  fhirTestCasesAvailable,
  withProfileRuns,
  loadPackageFixtures,
  loadProfileSchema,
  loadSuites,
  packageFixturesAvailable,
  subsetMatch,
  validateWith,
  type ValidatorSuite,
} from './test-helpers.js';

const CASES_DIR = join(import.meta.dir, 'cases', 'validator');
const files = loadSuites<ValidatorSuite>(CASES_DIR);

/** Build a ctx.resolve from a list of schemas + optional base map. */
function makeCtx(
  schemas: FHIRSchema[],
  base?: Map<string, FHIRSchema>,
  settings?: Record<string, unknown>,
): ValidateContext {
  const overlay = buildResolverMap(schemas);
  return {
    resolve: fromSchemas((ref: string) => overlay.get(ref) ?? base?.get(ref)),
    ...(settings && Object.keys(settings).length > 0 ? { settings } : {}),
  };
}

/** Normalize a case-level `path` (string or array) to an array. */
function normPath(p: unknown): (string | number)[] | undefined {
  if (p === undefined) return undefined;
  if (Array.isArray(p)) return p as (string | number)[];
  if (typeof p === 'string') return p.split('.').filter(Boolean);
  return undefined;
}

function matchIssue(
  expected: { code: string; severity?: string; path?: unknown; expected?: unknown; got?: unknown },
  actual: ValidationIssue,
): boolean {
  if (expected.code !== actual.code) return false;
  if (expected.severity !== undefined && expected.severity !== actual.severity) return false;
  const ep = normPath(expected.path);
  if (ep !== undefined) {
    if (JSON.stringify(ep) !== JSON.stringify(actual.path)) return false;
  }
  // expected/got are optional and use subset semantics
  for (const k of ['expected', 'got'] as const) {
    if (expected[k] !== undefined) {
      const m = subsetMatch(expected[k], actual[k]);
      if (m) return false;
    }
  }
  return true;
}

// Lazy per-package map cache.
const pkgMaps = new Map<string, Map<string, FHIRSchema>>();
function getPackageMap(id: string): Map<string, FHIRSchema> {
  let m = pkgMaps.get(id);
  if (!m) {
    m = buildResolverMap(loadPackageFixtures(id));
    pkgMaps.set(id, m);
  }
  return m;
}

/** Merge several package maps (later overrides earlier on key collision). */
function mergeMaps(maps: Map<string, FHIRSchema>[]): Map<string, FHIRSchema> {
  const out = new Map<string, FHIRSchema>();
  for (const m of maps) for (const [k, v] of m) out.set(k, v);
  return out;
}

for (const file of files) {
  const { suite, defaults, tests } = file.suite;
  const focused = tests.some((t) => t.only);
  const label = `${relative(import.meta.dir, file.path)} — ${suite}`;

  const pkgIds = [
    ...(defaults?.useR4 ? ['hl7.fhir.r4.core'] : []),
    ...(defaults?.usePackages ?? []),
  ];
  const suiteFixturesReady = pkgIds.every(packageFixturesAvailable);
  const baseMap =
    pkgIds.length && suiteFixturesReady ? mergeMaps(pkgIds.map(getPackageMap)) : undefined;

  const runs = withProfileRuns(tests);

  describe(label, () => {
    for (const t of runs) {
      if (t.skip) {
        it.skip(t.desc, () => {});
        continue;
      }
      if (focused && !t.only) continue;
      if (t.valid !== true && t.issues === undefined) {
        it(t.desc, () => {
          throw new Error('the case states no expectation: add `valid: true` or `issues`');
        });
        continue;
      }

      // Skip (don't fail) cases whose package/profile fixtures aren't prepared
      // locally — they need `bun run prepare-fixtures` + a ~/fhir-test-cases
      // checkout. Cases whose fixtures are present still run.
      const tUsePkgs = (t as { _usePackages?: unknown })._usePackages;
      const extraPkgs = Array.isArray(tUsePkgs)
        ? tUsePkgs.filter((x): x is string => typeof x === 'string')
        : [];
      const needsProfiles = (t as { _loadProfile?: unknown })._loadProfile != null;
      if (
        ![...pkgIds, ...extraPkgs].every(packageFixturesAvailable) ||
        (needsProfiles && !fhirTestCasesAvailable())
      ) {
        it.skip(t.desc, () => {});
        continue;
      }

      it(t.desc, async () => {
        // `_loadProfile: ["validator/some-profile.json", ...]` — read each
        // SD from fhir-test-cases, translate on the fly, register in ctx.
        const profileLoaded: FHIRSchema[] = [];
        const lp = (t as { _loadProfile?: unknown })._loadProfile;
        for (const p of Array.isArray(lp) ? lp : [lp]) {
          // A value set or a code system in the list is not a schema.
          const schema = typeof p === 'string' ? loadProfileSchema(p) : undefined;
          if (schema) profileLoaded.push(schema);
        }
        // `_applyProfile: true` — validate against the loaded profile: its url goes
        // into `data.meta.profile`. Mirrors Java validator CLI's `-profile X` flag,
        // and the `profile.source` of a fhir-test-cases manifest entry. The profile
        // is the FIRST one in `_loadProfile`; the rest are what it refers to
        // (profiles of data types and of other resources, value sets). Opt-in:
        // without it the profiles are only registered.
        //
        // `_applyProfileUrl: "http://..."` — inject a specific URL into
        // `data.meta.profile` (for cases where the profile is loaded via
        // a package, not _loadProfile, but we still want to apply it).
        let mungedData = t.data;
        const apply = (t as { _applyProfile?: unknown })._applyProfile === true;
        const applyUrl = (t as { _applyProfileUrl?: unknown })._applyProfileUrl;
        const urlsToApply: string[] = [];
        if (apply && profileLoaded[0]?.url) urlsToApply.push(profileLoaded[0].url);
        if (typeof applyUrl === 'string') urlsToApply.push(applyUrl);
        if (urlsToApply.length > 0 && mungedData !== null && typeof mungedData === 'object') {
          const d = mungedData as Record<string, unknown>;
          const m = (d.meta ?? {}) as Record<string, unknown>;
          const existing = Array.isArray(m.profile) ? (m.profile as unknown[]) : [];
          mungedData = {
            ...d,
            meta: { ...m, profile: [...new Set([...existing, ...urlsToApply])] },
          };
        }
        const registry = [
          ...((defaults?.registry as FHIRSchema[] | undefined) ?? []),
          ...((t.registry as FHIRSchema[] | undefined) ?? []),
          ...profileLoaded,
        ];
        // Per-test `_usePackages` overrides suite defaults — used by
        // Graham IG-package cases that need version-specific fixture dirs.
        const tup = (t as { _usePackages?: unknown })._usePackages;
        let effectiveBase = baseMap;
        if (Array.isArray(tup) && tup.length > 0) {
          const r4 = defaults?.useR4 ? ['hl7.fhir.r4.core'] : [];
          const ids = [...r4, ...tup.filter((x): x is string => typeof x === 'string')];
          effectiveBase = mergeMaps(ids.map(getPackageMap));
        }
        const d = defaults as
          | {
              useFhirpath?: boolean;
              useTerminology?: boolean;
              useTxServer?: boolean;
              useReferenceResolver?: boolean;
              settings?: Record<string, unknown>;
            }
          | undefined;
        // System-context settings: suite `defaults.settings` overridden by test `settings`.
        const settings = {
          ...(d?.settings ?? {}),
          ...((t as { settings?: Record<string, unknown> }).settings ?? {}),
        };
        const ctx = makeCtx(registry, effectiveBase, settings);
        const suiteOpts: Record<string, unknown> = {};
        // Invariants run on the default engine (@atomic-ehr/fhirpath) only in
        // suites that ask for it; the rest of the suite is about structure and
        // would otherwise pick up every core invariant.
        if (d?.useFhirpath !== true) suiteOpts.fhirpath = false;
        if (d?.useTerminology === true) suiteOpts.terminology = terminologyAdapter;
        if (d?.useTxServer === true) suiteOpts.terminology = txAdapter;
        if (d?.useReferenceResolver === true)
          suiteOpts.referenceResolver = referenceResolverAdapter;
        const opts = { ...suiteOpts, ...(t.options ?? {}) };
        // Engines of the suite answer what the walk deferred (resolveDeferred).
        const result = await validateWith(ctx, t.schemas as FHIRSchema[], mungedData, opts);

        // By default, tests assert only on ERROR-severity issues. Warnings
        // and information surface in result but are invisible to the
        // expected/surprise diff. To assert on a warning, declare the
        // expected entry with explicit `severity: warning`.
        const expectedIssues = t.valid === true ? [] : (t.issues ?? []);
        const expectErrorOnly = expectedIssues.every(
          (ex) => ex.severity === undefined || ex.severity === 'error',
        );
        const actualIssues = expectErrorOnly
          ? result.issues.filter((i) => i.severity === 'error')
          : result.issues;

        // 1) Every expected issue must have a matching actual issue.
        for (const ex of expectedIssues) {
          const found = actualIssues.some((a) => matchIssue(ex, a));
          if (!found) {
            throw new Error(
              `Missing expected issue ${JSON.stringify(ex)}\nGot: ${JSON.stringify(actualIssues, null, 2)}`,
            );
          }
        }

        // 2) No surprise issues. Each actual must correspond to one
        //    expected entry. Catches over-firing.
        const used = new Set<number>();
        for (const a of actualIssues) {
          const idx = expectedIssues.findIndex((ex, i) => !used.has(i) && matchIssue(ex, a));
          if (idx < 0) {
            throw new Error(
              `Surprise issue ${JSON.stringify(a)}\nExpected: ${JSON.stringify(expectedIssues, null, 2)}`,
            );
          }
          used.add(idx);
        }

        // Sanity check: bun:test expects at least one expect()
        expect(actualIssues.length).toBe(expectedIssues.length);
      });
    }
  });
}
