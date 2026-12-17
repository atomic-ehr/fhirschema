import { describe, expect, it } from 'bun:test';
import { validate } from '../../src/index';
import { type SdRows, sd, testContext } from '../support/sd';

// A slicing with two discriminators, where a slice states a fixed value for one of them
// and only a required binding for the other. Whether an item is in the slice depends on
// the value set, so the fixed value alone does not put it there: the slice is not
// recognised, its rules are not applied, and the result lists it as not checked.
// (fhir-test-cases `patient-au-5`: an identifier with the Medicare system but a type
// coding of another code system got the rules of the Medicare slice.) DESIGN.md §10.1.

const P = 'http://test/P';
const MEDICARE = 'http://test/medicare';
const ID = 'Thing.identifier';
const SLICE = 'Thing.identifier:medicare';

const thing = sd(
  { type: 'Thing', url: 'http://test/Thing', derivation: 'specialization' },
  {
    'Thing.meta': { min: 0, max: '1' },
    'Thing.meta.profile': { min: 0, max: '*', type: [{ code: 'canonical' }] },
    'Thing.identifier': { min: 0, max: '*' },
    'Thing.identifier.system': { min: 0, max: '1', type: [{ code: 'uri' }] },
    'Thing.identifier.value': { min: 0, max: '1', type: [{ code: 'string' }] },
    'Thing.identifier.kind': { min: 0, max: '1' },
    'Thing.identifier.kind.code': { min: 0, max: '1', type: [{ code: 'code' }] },
    'Thing.identifier.kind.text': { min: 0, max: '1', type: [{ code: 'string' }] },
  },
);

async function run(rows: SdRows, items: unknown[]) {
  const profile = sd({ type: 'Thing', url: P, base: 'http://test/Thing' }, rows);
  const ctx = await testContext([thing, profile], { fhirpath: false });
  const result = await validate(ctx, {
    resourceType: 'Thing',
    meta: { profile: [P] },
    identifier: items,
  });
  return {
    issues: result.issues.map((i) => `${i.code} ${i.path.join('.')}`),
    notChecked: (result.notChecked ?? [])
      .filter((n) => n.rule === 'slicing')
      .map((n) => `${n.path ?? ''} ${n.key ?? ''}`),
  };
}

const bound = {
  binding: { strength: 'required', valueSet: 'http://test/ValueSet/kinds' },
} as const;
// The identifier sliced by `discriminator`; the slice fixes the system, demands a value,
// fixes kind.text and puts `kind` on the kind element (a binding, a fixed code …).
const sliced = (
  discriminator: Array<{ type: string; path: string }>,
  kind: SdRows[string],
  rules: 'open' | 'closed' = 'open',
  more: SdRows = {},
): SdRows => ({
  [ID]: { slicing: { discriminator, rules } } as SdRows[string],
  [SLICE]: { path: ID, sliceName: 'medicare', min: 1, max: '1' },
  [`${SLICE}.system`]: { path: `${ID}.system`, fixedUri: MEDICARE } as SdRows[string],
  [`${SLICE}.value`]: { path: `${ID}.value`, min: 1 },
  [`${SLICE}.kind`]: { path: `${ID}.kind`, ...kind },
  [`${SLICE}.kind.text`]: { path: `${ID}.kind.text`, fixedString: 'Medicare' } as SdRows[string],
  ...more,
});
const BOTH = [
  { type: 'value', path: 'system' },
  { type: 'value', path: 'kind' },
];
const item = { system: MEDICARE, kind: { code: 'other', text: 'Something else' } };

describe('a slice told apart by a required binding', () => {
  it('is not recognised by the fixed value of the other discriminator', async () => {
    const r = await run(sliced(BOTH, bound), [item]);
    // Neither the fixed `kind.text` of the slice nor its required `value`, nor "found 0".
    expect(r).toEqual({ issues: [], notChecked: ['identifier medicare'] });
  });

  it('its cardinality is not checked either', async () => {
    const r = await run(sliced(BOTH, bound), [item, item]);
    expect(r).toEqual({ issues: [], notChecked: ['identifier medicare'] });
  });

  it('closed slicing does not reject an item that may belong to it', async () => {
    const r = await run(sliced(BOTH, bound, 'closed'), [
      { system: 'http://test/other', value: '1' },
    ]);
    expect(r.issues).toEqual([]);
  });

  it('the discriminator at `$this`: the slice itself carries the binding', async () => {
    // The slice carries the binding; its system is fixed, nothing else is demanded.
    const profile: SdRows = {
      [ID]: {
        slicing: {
          discriminator: [
            { type: 'value', path: 'system' },
            { type: 'pattern', path: '$this' },
          ],
          rules: 'open',
        },
      } as SdRows[string],
      [SLICE]: { path: ID, sliceName: 'medicare', min: 1, ...bound } as SdRows[string],
      [`${SLICE}.system`]: { path: `${ID}.system`, fixedUri: MEDICARE } as SdRows[string],
    };
    const r = await run(profile, [{ system: 'http://test/other' }]);
    expect(r).toEqual({ issues: [], notChecked: ['identifier medicare'] });
  });
});

describe('a slice whose discriminators all have a value is recognised as before', () => {
  it('one discriminator, the binding is on another element', async () => {
    const r = await run(sliced([{ type: 'value', path: 'system' }], bound), [item]);
    expect(r.issues).toEqual(['fs301 identifier.0.value', 'fs206 identifier.0.kind.text']);
    expect(r.notChecked).toEqual([]);
  });

  it('two discriminators, the second element has no binding', async () => {
    const r = await run(sliced(BOTH, {}), [item]);
    expect(r.issues).toEqual(['fs301 identifier.0.value', 'fs206 identifier.0.kind.text']);
  });

  it('a binding that is not required decides nothing', async () => {
    const extensible = {
      binding: { strength: 'extensible', valueSet: 'http://test/ValueSet/kinds' },
    };
    const r = await run(sliced(BOTH, extensible), [item]);
    expect(r.issues).toEqual(['fs301 identifier.0.value', 'fs206 identifier.0.kind.text']);
  });

  it('a fixed value next to the binding is what tells the slice apart', async () => {
    // The kind of the slice is bound and fixed to `{ code: mc }`.
    const withValue = sliced(BOTH, bound, 'open', {
      [`${SLICE}.kind`]: {
        path: `${ID}.kind`,
        ...bound,
        fixedBackboneElement: { code: 'mc' },
      } as SdRows[string],
    });
    expect((await run(withValue, [item])).issues).toEqual(['fs902 identifier']);
  });
});
