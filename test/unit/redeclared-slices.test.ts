import { describe, expect, it } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FHIRSchema } from '../../src/converter/types';
import { validate, fromSchemas } from '../../src/index';
import { buildResolverMap, loadPackageFixtures, packageFixturesAvailable } from '../test-helpers';

// A profile may state again a slice its base already has — to raise its `min`, to add a
// rule, or only to mark it must-support. That is the same slice, constrained further: the
// rules the base wrote in the slice still apply, next to the new ones. (The later
// statement used to replace the earlier one, and the base's rules were lost: 33 such
// slices in the 17 cached packages, 21 of them in mCODE.) DESIGN.md §10.4.
//
// `@Name` in the expectations is the schema the broken rule is written in (`issue.rule`).

const T = 'http://test/';
const H = 'http://hl7.org/fhir/StructureDefinition/';

const Thing = {
  url: `${T}Thing`,
  name: 'Thing',
  type: 'Thing',
  kind: 'resource',
  elements: {
    resourceType: { type: 'code' },
    meta: { elements: { profile: { type: 'canonical', array: true } } },
    tags: {
      array: true,
      elements: {
        system: { type: 'uri' },
        code: { type: 'code' },
        note: { type: 'string' },
        kind: { elements: { code: { type: 'code' } } },
      },
    },
    extension: { type: 'Extension', array: true },
  },
};
const Extension = {
  url: `${H}Extension`,
  name: 'Extension',
  type: 'Extension',
  kind: 'complex-type',
  elements: { url: { type: 'uri' }, valueString: { type: 'string' } },
};
const primitives = ['code', 'string', 'canonical', 'uri'].map((name) => ({
  url: `${H}${name}`,
  name,
  type: name,
  kind: 'primitive-type',
}));

const profile = (name: string, base: string, elements: unknown) => ({
  url: `${T}${name}`,
  name,
  type: 'Thing',
  kind: 'resource',
  derivation: 'constraint',
  base: `${T}${base}`,
  elements,
});
const sliced = (slices: unknown, discriminator: unknown = [{ type: 'value', path: 'system' }]) => ({
  tags: { array: true, slicing: { discriminator, rules: 'open', slices } },
});

async function run(schemas: unknown[], profiles: string[], data: Record<string, unknown>) {
  const map = new Map<string, FHIRSchema>();
  for (const s of [Thing, Extension, ...primitives, ...schemas] as unknown as FHIRSchema[]) {
    map.set(s.url as string, s);
    if (s.derivation !== 'constraint') map.set(s.name as string, s);
  }
  const result = await validate(
    { resolve: fromSchemas((ref) => map.get(ref)) },
    [],
    { resourceType: 'Thing', meta: { profile: profiles.map((p) => `${T}${p}`) }, ...data },
    { fhirpath: false },
  );
  return {
    issues: result.issues
      .filter((i) => i.severity === 'error')
      .map((i) => `${i.code} ${i.path.join('.')} @${String(i.rule?.schema).replace(T, '')}`),
    notChecked: (result.notChecked ?? []).map(
      (n) => `${n.rule} ${String(n.schema).replace(T, '')} ${n.path ?? ''}:${n.key ?? ''}`,
    ),
  };
}

// The base slice: an item of system `a` needs a `code`, and its `note` is 3 characters.
const Base = profile(
  'Base',
  'Thing',
  sliced({
    main: {
      match: { system: 'a' },
      schema: { required: ['code'], elements: { note: { maxLength: 3 } } },
    },
  }),
);
const breaksBase = { tags: [{ system: 'a', note: 'toolong' }] };
const baseFindings = ['fs301 tags.0.code @Base', 'fs210 tags.0.note @Base'];

describe('a slice stated again in a derived profile keeps the rules of the base slice', () => {
  it('the base alone', async () => {
    expect((await run([Base], ['Base'], breaksBase)).issues).toEqual(baseFindings);
  });

  for (const [how, main] of [
    ['with the same match', { match: { system: 'a' }, min: 1, schema: {} }],
    ['without a match', { match: {}, min: 1, schema: {} }],
    ['without a schema', { match: {}, min: 1 }],
    ['as constraining', { sliceIsConstraining: true, match: {}, schema: {} }],
  ] as const) {
    it(`stated again ${how}`, async () => {
      const Leaf = profile('Leaf', 'Base', sliced({ main }));
      expect((await run([Base, Leaf], ['Leaf'], breaksBase)).issues).toEqual(baseFindings);
    });
  }

  it('the rules of both statements apply, each addressed by its own schema', async () => {
    const Leaf = profile(
      'Leaf',
      'Base',
      sliced({ main: { match: {}, schema: { required: ['note'], excluded: ['kind'] } } }),
    );
    const { issues } = await run([Base, Leaf], ['Leaf'], {
      tags: [{ system: 'a', kind: { code: 'k' } }],
    });
    expect(issues.sort()).toEqual(
      ['fs301 tags.0.code @Base', 'fs301 tags.0.note @Leaf', 'fs207 tags.0.kind @Leaf'].sort(),
    );
  });

  it('three levels: every one of them still counts', async () => {
    const Mid = profile(
      'Mid',
      'Base',
      sliced({ main: { match: {}, schema: { required: ['note'] } } }),
    );
    const Leaf = profile('Leaf', 'Mid', sliced({ main: { match: {}, min: 1 } }));
    const { issues } = await run([Base, Mid, Leaf], ['Leaf'], { tags: [{ system: 'a' }] });
    expect(issues.sort()).toEqual(['fs301 tags.0.code @Base', 'fs301 tags.0.note @Mid']);
  });

  it('an item of another slice is not touched', async () => {
    const Leaf = profile(
      'Leaf',
      'Base',
      sliced({ main: { match: {}, schema: { required: ['note'] } } }),
    );
    expect((await run([Base, Leaf], ['Leaf'], { tags: [{ system: 'b' }] })).issues).toEqual([]);
  });

  it('the same profile reached twice does not double its findings', async () => {
    const Leaf = profile('Leaf', 'Base', sliced({ main: { match: {}, min: 1 } }));
    const { issues } = await run([Base, Leaf], ['Leaf', 'Base', 'Leaf'], breaksBase);
    expect(issues).toEqual(baseFindings);
  });
});

describe('one statement of a slice reached by two ways is one statement', () => {
  // A resource inside another one: the slot names the profile (`profiles`) and the inner
  // resource claims the same profile in `meta.profile`. The profile is in the set twice.
  const Holder = {
    url: `${T}Holder`,
    name: 'Holder',
    type: 'Holder',
    kind: 'resource',
    elements: {
      resourceType: { type: 'code' },
      part: { type: 'Thing', profiles: [{ schema: `${T}Leaf` }] },
    },
  };
  const Leaf = profile('Leaf', 'Base', sliced({ main: { match: {}, min: 1, max: 1 } }));
  const holder = async (tags: unknown[]) => {
    const map = new Map<string, FHIRSchema>();
    const all = [Thing, Extension, ...primitives, Base, Leaf, Holder] as unknown as FHIRSchema[];
    for (const s of all) {
      map.set(s.url as string, s);
      if (s.derivation !== 'constraint') map.set(s.name as string, s);
    }
    const part = { resourceType: 'Thing', meta: { profile: [`${T}Leaf`] }, tags };
    const result = await validate(
      { resolve: fromSchemas((ref) => map.get(ref)) },
      [],
      { resourceType: 'Holder', part },
      { fhirpath: false },
    );
    return result.issues
      .filter((i) => i.severity === 'error')
      .map((i) => `${i.code} ${i.path.join('.')} @${String(i.rule?.schema).replace(T, '')}`);
  };

  it('its rules and its count are applied once', async () => {
    expect(await holder([{ system: 'a', note: 'toolong' }])).toEqual([
      'fs301 part.tags.0.code @Base',
      'fs210 part.tags.0.note @Base',
    ]);
    expect(await holder([{ system: 'a', code: 'c' }])).toEqual([]);
    expect(await holder([{ system: 'b' }])).toEqual(['fs902 part.tags @Leaf']);
  });
});

describe('cardinality of a slice stated more than once', () => {
  const withMax = profile('Base', 'Thing', sliced({ main: { match: { system: 'a' }, max: 1 } }));
  const two = { tags: [{ system: 'a' }, { system: 'a' }] };

  it('`max` of the base survives a statement that only adds `min`', async () => {
    const Leaf = profile('Leaf', 'Base', sliced({ main: { match: {}, min: 1 } }));
    expect((await run([withMax, Leaf], ['Leaf'], two)).issues).toEqual(['fs902 tags @Base']);
    expect((await run([withMax, Leaf], ['Leaf'], { tags: [{ system: 'b' }] })).issues).toEqual([
      'fs902 tags @Leaf',
    ]);
    expect((await run([withMax, Leaf], ['Leaf'], {})).issues).toEqual(['fs902 tags @Leaf']);
  });

  it('the tightest of what is stated: the highest `min`, the lowest `max`', async () => {
    const loose = profile(
      'Base',
      'Thing',
      sliced({ main: { match: { system: 'a' }, min: 1, max: 3 } }),
    );
    const Leaf = profile('Leaf', 'Base', sliced({ main: { match: {}, min: 2, max: 2 } }));
    // (An empty array is an error of its own, so "none" is an item of another system.)
    const items = (n: number) => ({
      tags: n === 0 ? [{ system: 'b' }] : Array.from({ length: n }, () => ({ system: 'a' })),
    });
    expect((await run([loose, Leaf], ['Leaf'], items(1))).issues).toEqual(['fs902 tags @Leaf']);
    expect((await run([loose, Leaf], ['Leaf'], items(2))).issues).toEqual([]);
    expect((await run([loose, Leaf], ['Leaf'], items(3))).issues).toEqual(['fs902 tags @Leaf']);
    // A statement that is looser than the base does not loosen the slice.
    const Wide = profile('Wide', 'Base', sliced({ main: { match: {}, min: 0, max: 9 } }));
    expect((await run([loose, Wide], ['Wide'], items(4))).issues).toEqual(['fs902 tags @Base']);
    expect((await run([loose, Wide], ['Wide'], items(0))).issues).toEqual(['fs902 tags @Base']);
  });

  it('one slice has one count: a broken `min` is reported once', async () => {
    const strict = profile('Base', 'Thing', sliced({ main: { match: { system: 'a' }, min: 1 } }));
    const Leaf = profile('Leaf', 'Base', sliced({ main: { match: {}, min: 1 } }));
    expect((await run([strict, Leaf], ['Leaf'], { tags: [{ system: 'b' }] })).issues).toEqual([
      'fs902 tags @Leaf',
    ]);
  });
});

describe('what an item of a re-stated slice is recognised by', () => {
  const one = profile('Base', 'Thing', sliced({ main: { match: { system: 'a' }, min: 1 } }));

  it('a second, different match is added to the first: the item has to match both', async () => {
    const Leaf = profile(
      'Leaf',
      'Base',
      sliced({ main: { sliceIsConstraining: true, match: { code: 'x' } } }),
    );
    const of = async (item: unknown) => (await run([one, Leaf], ['Leaf'], { tags: [item] })).issues;
    expect(await of({ system: 'a', code: 'x' })).toEqual([]);
    expect(await of({ system: 'a', code: 'y' })).toEqual(['fs902 tags @Base']);
    expect(await of({ system: 'b', code: 'x' })).toEqual(['fs902 tags @Base']);
  });

  it('an extension slice stated again without its url is found by the url of the base', async () => {
    const X = `${T}ext/marked`;
    const ext = (schema: Record<string, unknown>, more: Record<string, unknown> = {}) => ({
      extension: { slicing: { slices: { marked: { match: {}, schema, ...more } } } },
    });
    const B = profile('Base', 'Thing', ext({ type: 'Extension', url: X }));
    const Leaf = profile('Leaf', 'Base', ext({ type: 'Extension' }, { min: 1 }));
    const present = { extension: [{ url: X, valueString: 'v' }] };
    expect((await run([B, Leaf], ['Leaf'], present)).issues).toEqual([]);
    expect((await run([B, Leaf], ['Leaf'], {})).issues).toEqual(['fs902 extension @Leaf']);
    const other = { extension: [{ url: `${T}ext/other`, valueString: 'v' }] };
    expect((await run([B, Leaf], ['Leaf'], other)).issues).toEqual(['fs902 extension @Leaf']);
  });

  it('two unrelated profiles with a slice of the same name: the earlier one is not checked', async () => {
    const A = profile('A', 'Thing', sliced({ main: { match: { system: 'a' }, min: 1 } }));
    const B = profile('B', 'Thing', sliced({ main: { match: { system: 'b' }, min: 1 } }));
    const { issues, notChecked } = await run([A, B], ['A', 'B'], { tags: [{ system: 'b' }] });
    expect(issues).toEqual([]);
    expect(notChecked).toContain('slicing A tags:main');
  });

  it('a slice the base tells apart by a binding is recognised once a profile states the value', async () => {
    const twoParts = [
      { type: 'value', path: 'system' },
      { type: 'value', path: 'kind.code' },
    ];
    const byBinding = profile(
      'Base',
      'Thing',
      sliced(
        {
          main: {
            match: { system: 'a' },
            schema: {
              elements: {
                system: { fixed: { type: 'uri', value: 'a' } },
                kind: {
                  elements: { code: { binding: { strength: 'required', valueSet: `${T}vs` } } },
                },
              },
            },
          },
        },
        twoParts,
      ),
    );
    const item = { tags: [{ system: 'a', kind: { code: 'k' } }] };
    const alone = await run([byBinding], ['Base'], item);
    expect(alone.issues).toEqual([]);
    expect(alone.notChecked).toContain('slicing Base tags:main');

    const Leaf = profile(
      'Leaf',
      'Base',
      sliced(
        {
          main: {
            match: { kind: { code: 'k' } },
            schema: {
              required: ['note'],
              elements: { kind: { elements: { code: { fixed: { type: 'code', value: 'k' } } } } },
            },
          },
        },
        twoParts,
      ),
    );
    const stated = await run([byBinding, Leaf], ['Leaf'], item);
    expect(stated.issues).toEqual(['fs301 tags.0.note @Leaf']);
    expect(stated.notChecked).not.toContain('slicing Base tags:main');
    // An item with the system but another kind is not in the slice.
    const other = await run([byBinding, Leaf], ['Leaf'], {
      tags: [{ system: 'a', kind: { code: 'other' } }],
    });
    expect(other.issues).toEqual([]);
  });
});

// ─── real packages ────────────────────────────────────────────────────────────

const KBV = [
  'hl7.fhir.r4.core',
  'kbv.basis@1.2.0',
  'de.basisprofil.r4@0.9.13',
  'de.gevko.emdaf@1.2.0',
];
const kbvReady = KBV.every(packageFixturesAvailable);
describe.skipIf(!kbvReady)('on real packages: KBV base profiles and what derives from them', () => {
  const all = kbvReady ? KBV.flatMap((id) => loadPackageFixtures(id)) : [];
  const map = buildResolverMap(all);
  const named = (name: string) => all.find((s) => s.name === name) as FHIRSchema;
  const errors = async (schema: FHIRSchema, data: unknown) =>
    (
      await validate({ resolve: fromSchemas((ref) => map.get(ref)) }, [schema], data, {
        fhirpath: false,
      })
    ).issues
      .filter((i) => i.severity === 'error')
      .map((i) => `${i.code} ${i.path.join('.')}`);

  // KBV_PR_Base_Organization: an identifier of type BSNR needs type.coding.display and
  // (through the identifier-bsnr profile) a value. EMDAF_PR_Organization_Praxis states
  // the slice again, to make it mandatory and must-support.
  //
  // The base here is kbv.basis 1.2.0, the one version in the fixtures. The EMDAF package
  // itself depends on KBV.Basis 1.1.3, where `display` is not required yet: with that base
  // (a registry of packages) neither the Java validator nor this one reports it.
  const bsnr = {
    type: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/v2-0203', code: 'BSNR' }] },
    system: 'https://fhir.kbv.de/NamingSystem/KBV_NS_Base_BSNR',
  };
  const organization = { resourceType: 'Organization', name: 'Praxis', identifier: [bsnr] };
  const ofBsnr = (list: string[]) => list.filter((line) => line.includes('identifier.0'));

  it('the derived profile reports what the base reports about the BSNR identifier', async () => {
    const base = ofBsnr(await errors(named('KBV_PR_Base_Organization'), organization));
    expect(base).toEqual(['fs301 identifier.0.value', 'fs301 identifier.0.type.coding.0.display']);
    const derived = ofBsnr(await errors(named('EMDAF_PR_Organization_Praxis'), organization));
    expect(derived).toEqual(base);
  });
});

const SHC = ['hl7.fhir.r4.core', 'hl7.fhir.uv.shc-vaccination@0.6.2'];
const shcReady = SHC.every(packageFixturesAvailable);
describe.skipIf(!shcReady)('on real packages: SMART Health Cards vaccination', () => {
  const all = shcReady ? SHC.flatMap((id) => loadPackageFixtures(id)) : [];
  const map = buildResolverMap(all);
  const named = (name: string) => all.find((s) => s.name === name) as FHIRSchema;

  // SHCVaccinationAD allows one CVX coding (slice `cvx`, max 1). SHCVaccinationDM derives
  // from it and states the slice again, only to forbid `display` and friends.
  it('`max 1` of the base slice holds in the derived profile', async () => {
    const immunization = {
      resourceType: 'Immunization',
      status: 'completed',
      patient: { reference: 'Patient/1' },
      occurrenceDateTime: '2021-01-01',
      vaccineCode: {
        coding: [
          { system: 'http://hl7.org/fhir/sid/cvx', code: '207' },
          { system: 'http://hl7.org/fhir/sid/cvx', code: '208' },
        ],
      },
    };
    for (const name of ['SHCVaccinationAD', 'SHCVaccinationDM']) {
      const result = await validate(
        { resolve: fromSchemas((ref) => map.get(ref)) },
        [named(name)],
        immunization,
        {
          fhirpath: false,
        },
      );
      const errors = result.issues.filter((i) => i.severity === 'error');
      expect(errors.map((i) => `${name} ${i.code} ${i.path.join('.')}`)).toEqual([
        `${name} fs902 vaccineCode.coding`,
      ]);
    }
  });
});

// fhir-test-cases `obs-de`: the profile pins its base to a version that is not the one in
// the package (|1.2.1, the package has 1.2.0). With the base given as that version, what
// is left is the one finding the reference validator has — and no slice of an extension
// that is in the data is reported as missing.
const DIGA = [...KBV, 'kbv.mio.diga@1.0.0-festlegung'];
const OBS_DE = join(import.meta.dir, '../../../fhir-test-cases/validator/obs-de.json');
const digaReady = DIGA.every(packageFixturesAvailable) && existsSync(OBS_DE);
describe.skipIf(!digaReady)('on real packages: KBV MIO DiGA body weight (obs-de)', () => {
  it('with its base loaded, the only error is the fixed coding version', async () => {
    const all = DIGA.flatMap((id) => loadPackageFixtures(id)).map((s) =>
      s.name === 'KBV_PR_Base_Observation_Body_Weight' ? { ...s, version: '1.2.1' } : s,
    );
    const map = buildResolverMap(all);
    const data = JSON.parse(readFileSync(OBS_DE, 'utf8'));
    const result = await validate({ resolve: fromSchemas((ref) => map.get(ref)) }, [], data, {
      fhirpath: false,
    });
    expect(
      result.issues
        .filter((i) => i.severity === 'error')
        .map((i) => `${i.code} ${i.path.join('.')}`),
    ).toEqual(['fs205 code.coding.1.version']);
  });
});
