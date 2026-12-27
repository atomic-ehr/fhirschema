import { describe, expect, it } from 'bun:test';
import { mergeFHIRSchema } from '../../src/converter/merge';
import type { FHIRSchema, StructureDefinition } from '../../src/converter/types';
import {
  generateSnapshot,
  resolveDeferred,
  snapshotSchema,
  toStructureDefinition,
  translate,
  validate,
} from '../../src/index';
import { packageAvailable, packageContext, testContext } from '../support/sd';

// A profile states only what it changes and leaves the rest to its base:
//   - a binding with a strength and no value set (the value set is the base's);
//   - a slice of an element whose `slicing` row — the discriminator — is in the base.
// translate() sees one definition, so it keeps the piece as stated. The validator and the
// schema merge see the chain and complete it. DESIGN.md §5.9.

const H = 'http://hl7.org/fhir/StructureDefinition/';

const sd = (name: string, elements: unknown[], more: Record<string, unknown> = {}) =>
  ({
    resourceType: 'StructureDefinition',
    url: `http://test/${name}`,
    name,
    status: 'active',
    kind: 'resource',
    type: 'T',
    derivation: 'constraint',
    ...more,
    differential: { element: elements },
  }) as unknown as StructureDefinition;

// T: the resource. A: a profile that slices `tag` by system and raises the binding of
// `code` to extensible without naming a value set. B: a profile of A that adds a slice.
const T = sd(
  'T',
  [
    { path: 'T', min: 0, max: '*' },
    { path: 'T.tag', min: 0, max: '*', type: [{ code: 'Coding' }] },
    {
      path: 'T.code',
      min: 0,
      max: '1',
      type: [{ code: 'code' }],
      binding: { strength: 'example', valueSet: 'http://vs/codes' },
    },
  ],
  { derivation: 'specialization' },
);
const Coding = sd(
  'Coding',
  [
    { path: 'Coding', min: 0, max: '*' },
    { path: 'Coding.system', min: 0, max: '1', type: [{ code: 'uri' }] },
    { path: 'Coding.code', min: 0, max: '1', type: [{ code: 'code' }] },
  ],
  { url: `${H}Coding`, type: 'Coding', kind: 'complex-type', derivation: 'specialization' },
);
const A = sd(
  'A',
  [
    {
      path: 'T.tag',
      slicing: { discriminator: [{ type: 'value', path: 'system' }], rules: 'open' },
    },
    { path: 'T.code', binding: { strength: 'extensible' } },
  ],
  { baseDefinition: 'http://test/T' },
);
const B = sd(
  'B',
  [
    { path: 'T.tag', sliceName: 'a', min: 1, max: '1' },
    { path: 'T.tag.system', min: 1, fixedUri: 'http://a' },
  ],
  { baseDefinition: 'http://test/A' },
);

function registry(definitions: StructureDefinition[]): Record<string, FHIRSchema> {
  const out: Record<string, FHIRSchema> = {};
  for (const definition of definitions) {
    const schema = translate(definition);
    out[schema.url as string] = schema;
    out[schema.name as string] = schema;
  }
  for (const name of ['uri', 'code', 'string']) {
    out[name] = { url: `${H}${name}`, name, type: name, kind: 'primitive-type' } as FHIRSchema;
  }
  return out;
}

async function run(
  definitions: StructureDefinition[],
  profile: string,
  data: Record<string, unknown>,
  settings?: Record<string, unknown>,
) {
  const asked: string[] = [];
  const ctx = await testContext(definitions, {
    fhirpath: false,
    ...(settings ? { settings: settings as never } : {}),
    terminology: {
      validateCode(valueSet, _value, context) {
        asked.push(`${valueSet} as ${context.strength}`);
        return 'not-in';
      },
    },
  });
  const result = await resolveDeferred(
    ctx,
    await validate(ctx, {
      resourceType: 'T',
      meta: { profile: [`http://test/${profile}`] },
      ...data,
    }),
  );
  return {
    asked,
    notChecked: result.notChecked ?? [],
    issues: result.issues
      .filter((i) => i.path[0] !== 'meta')
      .map((i) => `${i.code}/${i.severity} ${i.path.join('.')}`),
    rules: result.issues.filter((i) => i.path[0] !== 'meta').map((i) => i.rule),
  };
}

describe('a binding that states only a strength', () => {
  it('translate keeps it as stated', () => {
    expect(translate(A).elements?.code?.binding).toEqual({ strength: 'extensible' });
  });

  it('toStructureDefinition writes it back as stated', () => {
    const row = toStructureDefinition(translate(A)).differential?.element?.find(
      (e) => e.path === 'T.code',
    );
    expect(row?.binding).toEqual({ strength: 'extensible' });
  });

  it('the merge takes the value set from the base and the strength from the profile', () => {
    const schemas = registry([T, Coding, A]);
    const merged = snapshotSchema(schemas['http://test/A'] as FHIRSchema, {
      resolve: (ref) => schemas[ref],
    });
    expect(merged.elements?.code?.binding).toEqual({
      strength: 'extensible',
      valueSet: 'http://vs/codes',
    });
  });

  it('the merge does not inherit the binding name', () => {
    const base = {
      elements: { c: { binding: { strength: 'example', valueSet: 'vs', bindingName: 'N' } } },
    };
    const overlay = { elements: { c: { binding: { strength: 'required' } } } };
    const merged = mergeFHIRSchema(base as unknown as FHIRSchema, overlay as unknown as FHIRSchema);
    expect((merged as FHIRSchema).elements?.c?.binding).toEqual({
      strength: 'required',
      valueSet: 'vs',
    });
  });

  it('the validator checks the base value set at the strength of the profile, once', async () => {
    const r = await run([T, Coding, A], 'A', { code: 'zz' });
    expect(r.asked).toEqual(['http://vs/codes as extensible']);
    expect(r.issues).toEqual(['fs503/warning code']);
    expect(r.rules[0]).toEqual({ rule: 'binding', schema: 'http://test/A', path: 'code' });
  });

  it('without the profile the example binding of the base is not checked', async () => {
    const r = await run([T, Coding, A], 'T', { code: 'zz' });
    expect(r.asked).toEqual([]);
    expect(r.issues).toEqual([]);
  });

  it('the value set comes from the nearest ancestor that states one', async () => {
    const mid = sd(
      'Mid',
      [{ path: 'T.code', binding: { strength: 'preferred', valueSet: 'http://vs/nearer' } }],
      { baseDefinition: 'http://test/T' },
    );
    const leaf = sd('Leaf', [{ path: 'T.code', binding: { strength: 'required' } }], {
      baseDefinition: 'http://test/Mid',
    });
    const r = await run([T, Coding, mid, leaf], 'Leaf', { code: 'zz' });
    // Mid's own binding is a rule of its own; Leaf's takes Mid's value set, not T's. The
    // code in that value set is one question, asked once — as the binding met first asks —
    // and each rule reads the answer at its own strength.
    expect(r.asked).toEqual(['http://vs/nearer as preferred']);
    expect(r.issues).toEqual(['fs502/information code', 'fs501/error code']);
  });

  it('with no value set anywhere in the chain there is nothing to check', async () => {
    const bare = sd(
      'Bare',
      [
        { path: 'T', min: 0, max: '*' },
        { path: 'T.code', min: 0, max: '1', type: [{ code: 'code' }] },
      ],
      { derivation: 'specialization', url: 'http://test/T', name: 'T' },
    );
    const r = await run([bare, Coding, A], 'A', { code: 'zz' });
    expect(r.asked).toEqual([]);
    expect(r.issues).toEqual([]);
  });

  it('the rule is addressed by the profile: `skip` and `severity` select it there', async () => {
    const address = { rule: 'binding', schema: 'http://test/A', path: 'code' };
    const skipped = await run([T, Coding, A], 'A', { code: 'zz' }, { skip: [address] });
    expect(skipped.asked).toEqual([]);
    expect(skipped.notChecked).toEqual([{ ...address, count: 1 }]);

    const louder = await run(
      [T, Coding, A],
      'A',
      { code: 'zz' },
      { severity: [{ ...address, level: 'error' }] },
    );
    expect(louder.issues).toEqual(['fs503/error code']);
  });
});

describe('a slice of an element whose discriminator is stated in a base', () => {
  it('translate keeps a slicing row that has no slices in its own differential', () => {
    expect(translate(A).elements?.tag?.slicing).toEqual({
      discriminator: [{ type: 'value', path: 'system' }],
      rules: 'open',
    });
  });

  it('… but not on an extension slot (its slices are recognised by url)', () => {
    const definition = sd(
      'X',
      [
        {
          path: 'T.extension',
          slicing: { discriminator: [{ type: 'value', path: 'url' }], rules: 'open' },
        },
      ],
      { baseDefinition: 'http://test/T' },
    );
    expect(JSON.stringify(translate(definition))).not.toContain('slicing');
  });

  it('translate cannot compute the match of such a slice: it is empty', () => {
    const slicing = translate(B).elements?.tag?.slicing as unknown as {
      slices: Record<string, { match: unknown }>;
    };
    expect(slicing.slices.a?.match).toEqual({});
  });

  it('the merge computes it from the inherited discriminator', () => {
    const schemas = registry([T, Coding, A, B]);
    const merged = snapshotSchema(schemas['http://test/B'] as FHIRSchema, {
      resolve: (ref) => schemas[ref],
    });
    const slicing = merged.elements?.tag?.slicing as unknown as {
      discriminator: unknown;
      slices: Record<string, { match: unknown }>;
    };
    expect(slicing.discriminator).toEqual([{ type: 'value', path: 'system' }]);
    expect(slicing.slices.a?.match).toEqual({ system: 'http://a' });
  });

  const tag = (...systems: string[]) => ({ tag: systems.map((system) => ({ system })) });

  it('the validator recognises the slice: the required one is found', async () => {
    expect((await run([T, Coding, A, B], 'B', tag('http://a'))).issues).toEqual([]);
    expect((await run([T, Coding, A, B], 'B', tag('http://z', 'http://a'))).issues).toEqual([]);
  });

  it('… its cardinality is enforced on the items that match, not on the others', async () => {
    expect((await run([T, Coding, A, B], 'B', tag('http://z'))).issues).toEqual([
      'fs902/error tag',
    ]);
    expect((await run([T, Coding, A, B], 'B', tag('http://a', 'http://a'))).issues).toEqual([
      'fs902/error tag',
    ]);
  });

  it('a profile further down that re-declares the slice keeps what it is recognised by', async () => {
    // C restates the slice without the system it is recognised by.
    const C = sd('C', [{ path: 'T.tag', sliceName: 'a', min: 1, max: '1', mustSupport: true }], {
      baseDefinition: 'http://test/B',
    });
    expect((await run([T, Coding, A, B, C], 'C', tag('http://a'))).issues).toEqual([]);
    expect((await run([T, Coding, A, B, C], 'C', tag('http://z'))).issues).toEqual([
      'fs902/error tag',
    ]);
  });

  it('with the discriminator in the same definition nothing changes', async () => {
    const both = sd(
      'Both',
      [
        {
          path: 'T.tag',
          slicing: { discriminator: [{ type: 'value', path: 'system' }], rules: 'open' },
        },
        { path: 'T.tag', sliceName: 'a', min: 1, max: '1' },
        { path: 'T.tag.system', min: 1, fixedUri: 'http://a' },
      ],
      { baseDefinition: 'http://test/T' },
    );
    expect((await run([T, Coding, both], 'Both', tag('http://a'))).issues).toEqual([]);
    expect((await run([T, Coding, both], 'Both', tag('http://z'))).issues).toEqual([
      'fs902/error tag',
    ]);
  });
});

describe('a sub-extension slice added by a profile of an extension', () => {
  // Extension slices are recognised by their url whatever the discriminator says, so the
  // merge computes no match for them — and the snapshot row gets no invented patternUri.
  const extension = (name: string, elements: unknown[], more: Record<string, unknown>) =>
    sd(name, elements, { kind: 'complex-type', type: 'Extension', ...more });
  const Extension = extension(
    'Extension',
    [
      { path: 'Extension', min: 0, max: '*' },
      { path: 'Extension.extension', min: 0, max: '*', type: [{ code: 'Extension' }] },
      { path: 'Extension.url', min: 1, max: '1', type: [{ code: 'uri' }] },
    ],
    { url: `${H}Extension`, derivation: 'specialization' },
  );
  const One = extension(
    'One',
    [
      {
        path: 'Extension.extension',
        slicing: { discriminator: [{ type: 'value', path: 'url' }], rules: 'open' },
      },
      { path: 'Extension.extension', sliceName: 'one', max: '1' },
      { path: 'Extension.extension.url', fixedUri: 'one' },
    ],
    { baseDefinition: `${H}Extension` },
  );
  const Two = extension(
    'Two',
    [
      { path: 'Extension.extension', sliceName: 'two', max: '1' },
      { path: 'Extension.extension.url', fixedUri: 'two' },
    ],
    { baseDefinition: 'http://test/One' },
  );

  it('its snapshot row has no patternUri', async () => {
    const resolver = {
      [`${H}Extension`]: Extension,
      'http://test/One': One,
      'http://test/Two': Two,
    };
    const out = await generateSnapshot(Two, { resolver });
    const row = out.snapshot?.element?.find((e) => e.sliceName === 'two') as
      | Record<string, unknown>
      | undefined;
    expect(row).toBeDefined();
    expect(row?.patternUri).toBeUndefined();
  });
});

// The discriminating value may sit one level further in than the discriminator path
// says: under a required slice of an element on the path.
describe('a slice whose discriminating value is under a nested slice', () => {
  const CodeableConcept = sd(
    'CodeableConcept',
    [
      { path: 'CodeableConcept', min: 0, max: '*' },
      { path: 'CodeableConcept.coding', min: 0, max: '*', type: [{ code: 'Coding' }] },
    ],
    {
      url: `${H}CodeableConcept`,
      type: 'CodeableConcept',
      kind: 'complex-type',
      derivation: 'specialization',
    },
  );
  const BackboneElement = sd('BackboneElement', [{ path: 'BackboneElement', min: 0, max: '*' }], {
    url: `${H}BackboneElement`,
    type: 'BackboneElement',
    kind: 'complex-type',
    derivation: 'specialization',
  });
  const WithParts = sd(
    'T',
    [
      { path: 'T', min: 0, max: '*' },
      { path: 'T.tag', min: 0, max: '*', type: [{ code: 'Coding' }] },
      { path: 'T.part', min: 0, max: '*', type: [{ code: 'BackboneElement' }] },
      { path: 'T.part.code', min: 1, max: '1', type: [{ code: 'CodeableConcept' }] },
    ],
    { derivation: 'specialization' },
  );
  const types = [WithParts, Coding, CodeableConcept, BackboneElement];

  // The shape of R4 `bp`: `component` is sliced by `code.coding.code`, and the value is
  // a fixedCode under the required slice `coding:loinc`.
  const nested = (innerMin: number) =>
    sd(
      'Nested',
      [
        {
          path: 'T.part',
          slicing: { discriminator: [{ type: 'value', path: 'code.coding.code' }], rules: 'open' },
        },
        { path: 'T.part', sliceName: 'systolic', min: 1, max: '1' },
        {
          path: 'T.part.code.coding',
          slicing: { discriminator: [{ type: 'value', path: 'code' }], rules: 'open' },
        },
        { path: 'T.part.code.coding', sliceName: 'loinc', min: innerMin, max: '1' },
        { path: 'T.part.code.coding.code', min: 1, fixedCode: '8480-6' },
      ],
      { baseDefinition: 'http://test/T' },
    );
  const part = (code: string) => ({ part: [{ code: { coding: [{ code }] } }] });

  it('the outer slice is recognised by the value of the required inner slice', async () => {
    const defs = [...types, nested(1)];
    expect((await run(defs, 'Nested', part('8480-6'))).issues).toEqual([]);
    expect((await run(defs, 'Nested', part('other'))).issues).toEqual(['fs902/error part']);
  });

  it('an optional inner slice tells nothing: the outer slice is not checked, and the result says so', async () => {
    const r = await run([...types, nested(0)], 'Nested', part('other'));
    expect(r.issues).toEqual([]);
    expect(r.notChecked).toEqual([
      { rule: 'slicing', schema: 'http://test/Nested', path: 'part', key: 'systolic', count: 1 },
    ]);
  });
});

const PACKAGES = ['hl7.fhir.r4.core', 'hl7.fhir.us.core@8.0.0'];
const REAL = PACKAGES.every(packageAvailable);

describe.skipIf(!REAL)('on real schemas (US Core 8.0.0)', () => {
  const U = 'http://hl7.org/fhir/us/core/StructureDefinition/';
  const category = (code: string) => [
    { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/observation-category', code }] },
  ];
  const observation = (profile: string, code: string) => ({
    resourceType: 'Observation',
    meta: { profile: [`${U}${profile}`] },
    status: 'final',
    category: category(code),
    code: { coding: [{ system: 'http://example.org/my', code: 'zz' }] },
    subject: { reference: 'Patient/1' },
    effectiveDateTime: '2024-01-01',
    valueString: 'x',
  });

  async function check(profile: string, categoryCode: string) {
    const asked: string[] = [];
    const ctx = await packageContext(PACKAGES, [], {
      fhirpath: false,
      terminology: {
        validateCode(valueSet, _value, context) {
          // The codings of a concept its binding did not accept are asked of their own
          // code system: this engine knows none.
          if (valueSet === undefined) return 'unknown';
          asked.push(`${valueSet.slice(valueSet.lastIndexOf('/') + 1)} as ${context.strength}`);
          return 'not-in';
        },
      },
    });
    const r = await resolveDeferred(ctx, await validate(ctx, observation(profile, categoryCode)));
    return {
      asked,
      slicing: r.issues.filter((i) => i.rule.rule === 'slicing').map((i) => i.code),
      code: r.issues
        .filter((i) => i.path.join('.') === 'code')
        .map((i) => `${i.code}/${i.severity} ${i.rule.schema?.slice(U.length)}`),
    };
  }

  // us-core-observation-lab adds the slice `category:us-core` (1..1, pattern laboratory);
  // the slicing row is in its base, us-core-observation-clinical-result.
  it('us-core-observation-lab: a laboratory category satisfies the required slice', async () => {
    expect((await check('us-core-observation-lab', 'laboratory')).slicing).toEqual([]);
  });

  it('… and another category does not', async () => {
    expect((await check('us-core-observation-lab', 'vital-signs')).slicing).toEqual(['fs902']);
  });

  // us-core-observation-clinical-result states `binding: { strength: extensible }` on
  // Observation.code; the value set (observation-codes, example) is in Observation.
  it('us-core-observation-clinical-result: Observation.code is checked as extensible', async () => {
    const r = await check('us-core-observation-clinical-result', 'laboratory');
    expect(r.asked).toContain('observation-codes as extensible');
    expect(r.code).toEqual(['fs503/warning us-core-observation-clinical-result']);
  });

  // The two known gaps above, on the published profiles they come from.
  const errors = async (data: unknown) =>
    (await validate(await packageContext(PACKAGES, [], { fhirpath: false }), data)).issues
      .filter((i) => i.severity === 'error')
      .map((i) => `${i.code} ${i.path.join('.')}`);

  it('R4 bp: a correct blood pressure is valid', async () => {
    const loinc = (code: string) => ({ coding: [{ system: 'http://loinc.org', code }] });
    const mmHg = (value: number) => ({
      value,
      unit: 'mmHg',
      system: 'http://unitsofmeasure.org',
      code: 'mm[Hg]',
    });
    const data = {
      resourceType: 'Observation',
      meta: { profile: ['http://hl7.org/fhir/StructureDefinition/bp'] },
      status: 'final',
      category: category('vital-signs'),
      code: loinc('85354-9'),
      subject: { reference: 'Patient/1' },
      effectiveDateTime: '2024-01-01',
      component: [
        { code: loinc('8480-6'), valueQuantity: mmHg(120) },
        { code: loinc('8462-4'), valueQuantity: mmHg(80) },
      ],
    };
    expect(await errors(data)).toEqual([]);
    // … and one whose first component is not a systolic pressure is not.
    const first = { code: loinc('8478-0'), valueQuantity: mmHg(100) };
    const noSystolic = { ...data, component: [first, data.component[1]] };
    expect(await errors(noSystolic)).toEqual(['fs902 component']);
  });

  it('us-core-observation-lab: a second category next to laboratory is allowed', async () => {
    const data = {
      ...observation('us-core-observation-lab', 'laboratory'),
      category: [...category('laboratory'), ...category('vital-signs')],
    };
    expect(await errors(data)).toEqual([]);
  });
});
