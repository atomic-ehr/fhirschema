// Playground for ad-hoc experiments. Real cases live in
// test/cases/validator/*.yaml (e.g. patient-name.yaml for the Patient
// examples below). Add quick prototypes here, promote them to YAML
// once they stabilise.

import { describe, expect, it } from 'bun:test';
import { parsePath } from '../../src/converter/path-parser.js';
import { type ValidateContext, validate, fromSchemas } from '../../src/validator/index.js';
import {
  buildResolverMap,
  loadPackageFixtures,
  packageFixturesAvailable,
} from '../test-helpers.js';

describe('parsePath', () => {
  it('simple path', () => {
    expect(parsePath({ path: 'R.a' })).toEqual([{ el: 'a' }]);
  });
});

// Skip (not fail) when r4 fixtures are absent, per the repo convention — a clean
// checkout / CI runs `bun test` without prepare-fixtures. The fixture load lives
// inside the guarded `it` so the describe body never throws when fixtures are missing.
const hasR4 = packageFixturesAvailable('hl7.fhir.r4.core');

describe('playground: validate() direct call', () => {
  it.skipIf(!hasR4)('quick smoke: valid Patient.name', async () => {
    const base = buildResolverMap(loadPackageFixtures('hl7.fhir.r4.core'));
    const ctx: ValidateContext = { resolve: fromSchemas((ref) => base.get(ref)) };
    const r = await validate(ctx, [], {
      resourceType: 'Patient',
      name: [{ family: 'Smith', given: ['John', 'A.'] }],
    });
    expect(r.valid).toBe(true);
    // Invariants run by default: a Patient without narrative gets the dom-6
    // best-practice warning, and nothing else.
    expect(r.issues.map((i) => `${i.severity} ${i.code} ${i.expected}`)).toEqual([
      'warning fs601 dom-6',
    ]);
  });
});
