import { describe, expect, it } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { StructureDefinition } from '../../src/converter/types';
import { validate } from '../../src/index';
import {
  packageAvailable,
  packageContext,
  packageDefinitions,
  type SdRows,
  sd,
  testContext,
} from '../support/sd';

// A profile may state again a slice its base already has — to raise its `min`, to add a
// rule, or only to mark it must-support. That is the same slice, constrained further: the
// rules the base wrote in the slice still apply, next to the new ones. (The later
// statement used to replace the earlier one, and the base's rules were lost: 33 such
// slices in the 17 cached packages, 21 of them in mCODE.) DESIGN.md §10.4.
//
// `@Name` in the expectations is the schema the broken rule is written in (`issue.rule`).

const T = 'http://test/';

// The test's own resource `Thing` (at the core url of its type: the validator asks a type
// by the core url of its code): `tags` are items with a system, a code, a note and a
// `kind` with a code; `extension` holds extensions.
const model = [
  sd(
    { type: 'Thing' },
    {
      'Thing.meta': { min: 0, max: '1' },
      'Thing.meta.profile': { min: 0, max: '*', type: [{ code: 'canonical' }] },
      'Thing.tags': { min: 0, max: '*' },
      'Thing.tags.system': { min: 0, max: '1', type: [{ code: 'uri' }] },
      'Thing.tags.code': { min: 0, max: '1', type: [{ code: 'code' }] },
      'Thing.tags.note': { min: 0, max: '1', type: [{ code: 'string' }] },
      'Thing.tags.kind': { min: 0, max: '1' },
      'Thing.tags.kind.code': { min: 0, max: '1', type: [{ code: 'code' }] },
      'Thing.extension': { min: 0, max: '*', type: [{ code: 'Extension' }] },
    },
  ),
  sd(
    { type: 'Extension', kind: 'complex-type' },
    {
      'Extension.url': { min: 1, max: '1', type: [{ code: 'uri' }] },
      'Extension.value[x]': { min: 0, max: '1', type: [{ code: 'string' }] },
    },
  ),
  ...['code', 'string', 'canonical', 'uri'].map((name) =>
    sd({ type: name, kind: 'primitive-type' }),
  ),
];

const profile = (name: string, base: string, rows: SdRows) =>
  sd({ type: 'Thing', url: `${T}${name}`, base: base === 'Thing' ? 'Thing' : `${T}${base}` }, rows);

// A slice of `tags`: `match` are the values of its discriminator (fixed values on the
// children), `rows` what else the slice says of its children.
interface Slice {
  match?: Record<string, string>;
  min?: number;
  max?: string;
  sliceIsConstraining?: boolean;
  rows?: SdRows;
}
const FIXED: Record<string, string> = {
  system: 'fixedUri',
  code: 'fixedCode',
  'kind.code': 'fixedCode',
};
const sliced = (
  slices: Record<string, Slice>,
  discriminator: unknown = [{ type: 'value', path: 'system' }],
): SdRows => {
  const rows: SdRows = {
    'Thing.tags': { slicing: { discriminator, rules: 'open' } } as SdRows[string],
  };
  for (const [name, slice] of Object.entries(slices)) {
    const id = `Thing.tags:${name}`;
    rows[id] = {
      path: 'Thing.tags',
      sliceName: name,
      ...(slice.min !== undefined ? { min: slice.min } : {}),
      ...(slice.max !== undefined ? { max: slice.max } : {}),
      ...(slice.sliceIsConstraining ? { sliceIsConstraining: true } : {}),
    } as SdRows[string];
    const children: Record<string, SdRows[string]> = {};
    for (const [child, value] of Object.entries(slice.match ?? {})) {
      children[child] = { [FIXED[child] as string]: value };
    }
    for (const [child, row] of Object.entries(slice.rows ?? {})) {
      children[child] = { ...children[child], ...row };
    }
    // Rows in the order of the elements of the type.
    for (const child of ['system', 'code', 'note', 'kind', 'kind.code']) {
      if (children[child])
        rows[`${id}.${child}`] = { path: `Thing.tags.${child}`, ...children[child] };
    }
  }
  return rows;
};

async function run(
  definitions: StructureDefinition[],
  profiles: string[],
  data: Record<string, unknown>,
) {
  const ctx = await testContext([...model, ...definitions], { fhirpath: false });
  const result = await validate(ctx, {
    resourceType: 'Thing',
    meta: { profile: profiles.map((p) => `${T}${p}`) },
    ...data,
  });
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
      rows: { code: { min: 1 }, note: { maxLength: 3 } },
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
    ['with the same match', { match: { system: 'a' }, min: 1 }],
    ['without a match', { min: 1 }],
    ['without a schema', { min: 1 }],
    ['as constraining', { sliceIsConstraining: true }],
  ] as [string, Slice][]) {
    it(`stated again ${how}`, async () => {
      const Leaf = profile('Leaf', 'Base', sliced({ main }));
      expect((await run([Base, Leaf], ['Leaf'], breaksBase)).issues).toEqual(baseFindings);
    });
  }

  it('the rules of both statements apply, each addressed by its own schema', async () => {
    const Leaf = profile(
      'Leaf',
      'Base',
      sliced({ main: { rows: { note: { min: 1 }, kind: { max: '0' } } } }),
    );
    const { issues } = await run([Base, Leaf], ['Leaf'], {
      tags: [{ system: 'a', kind: { code: 'k' } }],
    });
    expect(issues.sort()).toEqual(
      ['fs301 tags.0.code @Base', 'fs301 tags.0.note @Leaf', 'fs207 tags.0.kind @Leaf'].sort(),
    );
  });

  it('three levels: every one of them still counts', async () => {
    const Mid = profile('Mid', 'Base', sliced({ main: { rows: { note: { min: 1 } } } }));
    const Leaf = profile('Leaf', 'Mid', sliced({ main: { min: 1 } }));
    const { issues } = await run([Base, Mid, Leaf], ['Leaf'], { tags: [{ system: 'a' }] });
    expect(issues.sort()).toEqual(['fs301 tags.0.code @Base', 'fs301 tags.0.note @Mid']);
  });

  it('an item of another slice is not touched', async () => {
    const Leaf = profile('Leaf', 'Base', sliced({ main: { rows: { note: { min: 1 } } } }));
    expect((await run([Base, Leaf], ['Leaf'], { tags: [{ system: 'b' }] })).issues).toEqual([]);
  });

  it('the same profile reached twice does not double its findings', async () => {
    const Leaf = profile('Leaf', 'Base', sliced({ main: { min: 1 } }));
    const { issues } = await run([Base, Leaf], ['Leaf', 'Base', 'Leaf'], breaksBase);
    expect(issues).toEqual(baseFindings);
  });
});

describe('one statement of a slice reached by two ways is one statement', () => {
  // A resource inside another one: the slot names the profile (`profiles`) and the inner
  // resource claims the same profile in `meta.profile`. The profile is in the set twice.
  const Holder = sd(
    { type: 'Holder' },
    { 'Holder.part': { min: 0, max: '1', type: [{ code: 'Thing', profile: [`${T}Leaf`] }] } },
  );
  const Leaf = profile('Leaf', 'Base', sliced({ main: { min: 1, max: '1' } }));
  const holder = async (tags: unknown[]) => {
    const ctx = await testContext([...model, Base, Leaf, Holder], { fhirpath: false });
    const part = { resourceType: 'Thing', meta: { profile: [`${T}Leaf`] }, tags };
    const result = await validate(ctx, { resourceType: 'Holder', part });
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
  const withMax = profile('Base', 'Thing', sliced({ main: { match: { system: 'a' }, max: '1' } }));
  const two = { tags: [{ system: 'a' }, { system: 'a' }] };

  it('`max` of the base survives a statement that only adds `min`', async () => {
    const Leaf = profile('Leaf', 'Base', sliced({ main: { min: 1 } }));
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
      sliced({ main: { match: { system: 'a' }, min: 1, max: '3' } }),
    );
    const Leaf = profile('Leaf', 'Base', sliced({ main: { min: 2, max: '2' } }));
    // (An empty array is an error of its own, so "none" is an item of another system.)
    const items = (n: number) => ({
      tags: n === 0 ? [{ system: 'b' }] : Array.from({ length: n }, () => ({ system: 'a' })),
    });
    expect((await run([loose, Leaf], ['Leaf'], items(1))).issues).toEqual(['fs902 tags @Leaf']);
    expect((await run([loose, Leaf], ['Leaf'], items(2))).issues).toEqual([]);
    expect((await run([loose, Leaf], ['Leaf'], items(3))).issues).toEqual(['fs902 tags @Leaf']);
    // A statement that is looser than the base does not loosen the slice.
    const Wide = profile('Wide', 'Base', sliced({ main: { min: 0, max: '9' } }));
    expect((await run([loose, Wide], ['Wide'], items(4))).issues).toEqual(['fs902 tags @Base']);
    expect((await run([loose, Wide], ['Wide'], items(0))).issues).toEqual(['fs902 tags @Base']);
  });

  it('one slice has one count: a broken `min` is reported once', async () => {
    const strict = profile('Base', 'Thing', sliced({ main: { match: { system: 'a' }, min: 1 } }));
    const Leaf = profile('Leaf', 'Base', sliced({ main: { min: 1 } }));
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
      // The match is a discriminator value: the profile slices by `system` and `code`.
      sliced({ main: { sliceIsConstraining: true, match: { code: 'x' } } }, [
        { type: 'value', path: 'system' },
        { type: 'value', path: 'code' },
      ]),
    );
    const of = async (item: unknown) => (await run([one, Leaf], ['Leaf'], { tags: [item] })).issues;
    expect(await of({ system: 'a', code: 'x' })).toEqual([]);
    expect(await of({ system: 'a', code: 'y' })).toEqual(['fs902 tags @Base']);
    expect(await of({ system: 'b', code: 'x' })).toEqual(['fs902 tags @Base']);
  });

  it('an extension slice stated again without its url is found by the url of the base', async () => {
    const X = `${T}ext/marked`;
    const ext = (profiles: string[], more: SdRows[string] = {}): SdRows => ({
      'Thing.extension': {
        slicing: { discriminator: [{ type: 'value', path: 'url' }], rules: 'open' },
      } as SdRows[string],
      'Thing.extension:marked': {
        path: 'Thing.extension',
        sliceName: 'marked',
        type: [{ code: 'Extension', ...(profiles.length ? { profile: profiles } : {}) }],
        ...more,
      },
    });
    const B = profile('Base', 'Thing', ext([X]));
    const Leaf = profile('Leaf', 'Base', ext([], { min: 1 }));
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

  it('two versions of one profile url are two unrelated profiles too', async () => {
    const versioned = (version: string, system: string) =>
      sd(
        { type: 'Thing', url: `${T}A`, base: 'Thing', version },
        sliced({ main: { match: { system }, min: 1 } }),
      );
    const both = [versioned('1.0.0', 'a'), versioned('2.0.0', 'b')];
    const data = { tags: [{ system: 'b' }] };
    // As for two urls: the slice of the profile named later is the one judged, the earlier
    // one is said not to be checked — neither version is taken for a base of the other.
    const later2 = await run(both, ['A|1.0.0', 'A|2.0.0'], data);
    expect(later2.issues).toEqual([]);
    expect(later2.notChecked).toContain('slicing A tags:main');
    const later1 = await run(both, ['A|2.0.0', 'A|1.0.0'], data);
    expect(later1.issues).toEqual(['fs902 tags @A']);
    expect(later1.notChecked).toContain('slicing A tags:main');
  });

  it('a profile over one version of a url does not derive from another version of it', async () => {
    // A|1.0.0 says nothing of the slices; A|2.0.0 and Leaf (over A|1.0.0) each state `main`.
    const plain = sd({ type: 'Thing', url: `${T}A`, base: 'Thing', version: '1.0.0' }, {});
    const other = sd(
      { type: 'Thing', url: `${T}A`, base: 'Thing', version: '2.0.0' },
      sliced({ main: { match: { system: 'b' }, min: 1 } }),
    );
    const Leaf = sd(
      { type: 'Thing', url: `${T}Leaf`, base: `${T}A|1.0.0` },
      sliced({ main: { match: { system: 'c' }, min: 1 } }),
    );
    const { issues, notChecked } = await run([plain, other, Leaf], ['A|2.0.0', 'Leaf'], {
      tags: [{ system: 'b' }],
    });
    // Unrelated: the slice of Leaf is the one judged, that of A|2.0.0 is said not to be.
    expect(issues).toEqual(['fs902 tags @Leaf']);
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
            rows: { 'kind.code': { binding: { strength: 'required', valueSet: `${T}vs` } } },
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
            match: { 'kind.code': 'k' },
            rows: { note: { min: 1 } },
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
const kbvReady = KBV.every(packageAvailable);
// The url of a definition in the fixture packages, by its name.
const urlOf = (fixtures: string[], name: string) =>
  fixtures.flatMap((f) => packageDefinitions(f)).find((d) => d.name === name)?.url as string;
describe.skipIf(!kbvReady)('on real packages: KBV base profiles and what derives from them', () => {
  const named = (name: string) => urlOf(KBV, name);
  const errors = async (profile: string, data: Record<string, unknown>) =>
    (
      await validate(await packageContext(KBV, [], { fhirpath: false }), data, {
        profiles: [profile],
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
const shcReady = SHC.every(packageAvailable);
describe.skipIf(!shcReady)('on real packages: SMART Health Cards vaccination', () => {
  const named = (name: string) => urlOf(SHC, name);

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
      const ctx = await packageContext(SHC, [], { fhirpath: false });
      const result = await validate(ctx, immunization, { profiles: [named(name)] });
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
const digaReady = DIGA.every(packageAvailable) && existsSync(OBS_DE);
describe.skipIf(!digaReady)('on real packages: KBV MIO DiGA body weight (obs-de)', () => {
  it('with its base loaded, the only error is the fixed coding version', async () => {
    // The base at the version the profile pins: a copy of the package's definition.
    const base = DIGA.flatMap((f) => packageDefinitions(f)).find(
      (d) => d.name === 'KBV_PR_Base_Observation_Body_Weight',
    );
    const ctx = await packageContext(
      DIGA,
      [{ ...base, version: '1.2.1' } as unknown as StructureDefinition],
      { fhirpath: false },
    );
    const data = JSON.parse(readFileSync(OBS_DE, 'utf8'));
    const result = await validate(ctx, data);
    expect(
      result.issues
        .filter((i) => i.severity === 'error')
        .map((i) => `${i.code} ${i.path.join('.')}`),
    ).toEqual(['fs205 code.coding.1.version']);
  });
});
