import { describe, expect, it } from 'bun:test';
import type { StructureDefinition } from '../../src/converter/types';
import { validate } from '../../src/index';
import { type SdRows, sd, testContext } from '../support/sd';

// Two things about slices the discriminator of which is not a fixed / pattern value:
//   - a slot that holds a resource, sliced by `type`: the slice is recognised by the
//     resource type its schema names;
//   - a slice the validator cannot recognise at all (`profile`, `exists`, `resolve()`, no
//     discriminator in the chain): its cardinality is not checked — no item is ever
//     counted for it, so "found 0" would blame correct data — and the result lists it in
//     `notChecked`.
// DESIGN.md §10.1.

const P = 'http://test/P';
const BOX = 'http://test/Box';

const box = sd(
  { type: 'Box', url: BOX, derivation: 'specialization' },
  {
    'Box.meta': { min: 0, max: '1' },
    'Box.meta.profile': { min: 0, max: '*', type: [{ code: 'canonical' }] },
    'Box.extension': { min: 0, max: '*', type: [{ code: 'Extension' }] },
    'Box.entry': { min: 0, max: '*' },
    'Box.entry.resource': { min: 0, max: '1', type: [{ code: 'Resource' }] },
    'Box.entry.note': { min: 0, max: '1', type: [{ code: 'string' }] },
    'Box.ref': { min: 0, max: '*' },
    'Box.ref.reference': { min: 0, max: '1', type: [{ code: 'string' }] },
  },
);
const core = [
  sd(
    { type: 'Resource', abstract: true },
    { 'Resource.id': { min: 0, max: '1', type: [{ code: 'string' }] } },
  ),
  ...['Patient', 'Observation'].map((type) => sd({ type, base: 'Resource' })),
  sd(
    { type: 'Extension', kind: 'complex-type' },
    { 'Extension.url': { min: 1, max: '1', type: [{ code: 'uri' }] } },
  ),
];

async function run(
  rows: SdRows,
  data: Record<string, unknown>,
  more: StructureDefinition[] = [],
  errorsOnly = false,
) {
  const profile = sd({ type: 'Box', url: P, base: BOX }, rows);
  const ctx = await testContext([box, ...core, ...more, profile], { fhirpath: false });
  const result = await validate(ctx, { resourceType: 'Box', meta: { profile: [P] }, ...data });
  return {
    issues: result.issues
      .filter((i) => !errorsOnly || i.severity === 'error')
      .map((i) => `${i.code} ${i.path.join('.')} ${i.rule.key ?? ''}`.trim()),
    notChecked: (result.notChecked ?? []).map((n) => `${n.rule} ${n.path ?? ''} ${n.key ?? ''}`),
  };
}

const resource = (resourceType: string, id = '1') => ({ resource: { resourceType, id } });
// A slice of `entry` whose resource is of `type`.
const slice = (name: string, type: string, more: SdRows[string] = {}): SdRows => ({
  [`Box.entry:${name}`]: { path: 'Box.entry', sliceName: name, ...more },
  [`Box.entry:${name}.resource`]: { path: 'Box.entry.resource', type: [{ code: type }] },
});

describe('a resource slot sliced by type', () => {
  const byType = (
    slices: SdRows,
    rules: 'open' | 'closed' = 'open',
    discriminator = [{ type: 'type', path: 'resource' }],
  ): SdRows => ({
    'Box.entry': { slicing: { discriminator, rules } } as SdRows[string],
    ...slices,
  });
  const profile = byType({
    ...slice('patient', 'Patient', { min: 1, max: '1' }),
    ...slice('observations', 'Observation'),
  });

  it('the required slice is found by the resource type of the item', async () => {
    const r = await run(profile, { entry: [resource('Observation'), resource('Patient')] });
    expect(r).toEqual({ issues: [], notChecked: [] });
  });

  it('… and missed when no item has that type', async () => {
    const r = await run(profile, { entry: [resource('Observation')] });
    expect(r.issues).toEqual(['fs902 entry patient']);
  });

  it('its maximum counts only the items of that type', async () => {
    const r = await run(profile, {
      entry: [resource('Patient', '1'), resource('Patient', '2'), resource('Observation')],
    });
    expect(r.issues).toEqual(['fs902 entry patient']);
  });

  it('closed slicing rejects a resource of a type no slice names', async () => {
    const closed = byType(slice('patient', 'Patient', { min: 1 }), 'closed');
    const r = await run(closed, { entry: [resource('Patient'), resource('Observation')] });
    expect(r.issues).toEqual(['fs901 entry.1']);
  });

  it('two slices of the same type are not told apart by type: neither is checked', async () => {
    const twins = byType({
      ...slice('first', 'Observation', { min: 1 }),
      ...slice('second', 'Observation', { min: 1 }),
    });
    const r = await run(twins, { entry: [resource('Patient')] });
    expect(r.issues).toEqual([]);
    expect(r.notChecked).toEqual(['slicing entry first', 'slicing entry second']);
  });

  it('with a second discriminator next to `type` the type alone decides nothing', async () => {
    const two = byType(slice('patient', 'Patient', { min: 1 }), 'open', [
      { type: 'type', path: 'resource' },
      { type: 'value', path: 'resource.ofType(Observation).code' },
    ]);
    const r = await run(two, { entry: [resource('Observation')] });
    expect(r.issues).toEqual([]);
    expect(r.notChecked).toEqual(['slicing entry patient']);
  });
});

describe('a slice the validator cannot recognise', () => {
  const unrecognisable = (discriminator: unknown, rules: 'open' | 'closed' = 'open'): SdRows => ({
    'Box.ref': {
      slicing: { ...(discriminator ? { discriminator } : {}), rules },
    } as SdRows[string],
    'Box.ref:special': { path: 'Box.ref', sliceName: 'special', min: 1, max: '1' },
  });
  const data = { ref: [{ reference: 'Patient/1' }] };

  for (const [label, discriminator] of [
    ['discriminated by profile', [{ type: 'profile', path: 'resolve()' }]],
    ['discriminated by exists', [{ type: 'exists', path: 'reference' }]],
    ['with no discriminator anywhere', undefined],
  ] as const) {
    it(`${label}: its minimum is not reported, and the result says it was not checked`, async () => {
      const r = await run(unrecognisable(discriminator), data);
      expect(r.issues).toEqual([]);
      expect(r.notChecked).toEqual(['slicing ref special']);
    });
  }

  it('closed slicing does not reject an item that may belong to it', async () => {
    const r = await run(unrecognisable([{ type: 'profile', path: 'resolve()' }], 'closed'), data);
    expect(r.issues).toEqual([]);
  });

  it('a slice with a match next to it is still checked', async () => {
    const profile: SdRows = {
      'Box.ref': {
        slicing: { discriminator: [{ type: 'value', path: 'reference' }], rules: 'open' },
      } as SdRows[string],
      'Box.ref:known': { path: 'Box.ref', sliceName: 'known', min: 1 },
      'Box.ref:known.reference': {
        path: 'Box.ref.reference',
        fixedString: 'Patient/9',
      } as SdRows[string],
      'Box.ref:unknown': { path: 'Box.ref', sliceName: 'unknown', min: 1 },
    };
    const r = await run(profile, data);
    expect(r.issues).toEqual(['fs902 ref known']);
    expect(r.notChecked).toEqual(['slicing ref unknown']);
  });
});

describe('an extension slice with no match keeps its url conventions', () => {
  const A = 'http://test/a';
  const definition = sd(
    { type: 'Extension', url: A, base: 'Extension', kind: 'complex-type' },
    { 'Extension.url': { fixedUri: A } as SdRows[string] },
  );
  const profile: SdRows = {
    'Box.extension': {
      slicing: { discriminator: [{ type: 'value', path: 'url' }], rules: 'open' },
    } as SdRows[string],
    'Box.extension:byUrl': {
      path: 'Box.extension',
      sliceName: 'byUrl',
      min: 1,
      type: [{ code: 'Extension', profile: [A] }],
    },
    'Box.extension:byName': { path: 'Box.extension', sliceName: 'byName', max: '0' },
  };
  const extension = (...urls: string[]) => ({ extension: urls.map((url) => ({ url })) });

  it('it is recognised by the url of its definition, or by its name', async () => {
    const check = async (data: Record<string, unknown>) =>
      (await run(profile, data, [definition], true)).issues;
    expect(await check(extension(A))).toEqual([]);
    expect(await check(extension('http://test/z'))).toEqual(['fs902 extension byUrl']);
    expect(await check(extension(A, 'byName'))).toEqual(['fs902 extension byName']);
  });
});
