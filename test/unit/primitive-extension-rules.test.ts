import { describe, expect, it } from 'bun:test';
import type { FHIRSchema, StructureDefinition } from '../../src/converter/types';
import { translate, type ValidateSettings, validate, fromSchemas } from '../../src/index';
import { buildResolverMap, loadPackageFixtures, packageFixturesAvailable } from '../test-helpers';

// What a profile says about the `id` and the extensions of a PRIMITIVE element —
// `Patient.birthDate.extension:style` with max 1, `Patient.birthDate.extension` with
// min 1, `Patient.birthDate.id` with max 0 — is written on the element. In JSON those
// live in `_birthDate`, and the rules are applied there. DESIGN.md §7.

const STYLE = 'http://hl7.org/fhir/StructureDefinition/rendering-style';
const BIRTH_TIME = 'http://hl7.org/fhir/StructureDefinition/patient-birthTime';
const P = 'http://example.org/StructureDefinition/p';

type Row = Record<string, unknown>;
const row = (id: string, more: Row = {}): Row => ({
  id: `Patient.${id}`,
  path: `Patient.${id.replace(/:[^.]+/g, '')}`,
  ...more,
});
const profile = (rows: Row[]): FHIRSchema =>
  translate({
    resourceType: 'StructureDefinition',
    url: P,
    name: 'P',
    status: 'active',
    kind: 'resource',
    abstract: false,
    type: 'Patient',
    baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Patient',
    derivation: 'constraint',
    differential: { element: [{ id: 'Patient', path: 'Patient' }, ...rows] },
  } as unknown as StructureDefinition);

// `<element>.extension` sliced by url, with one slice `style`.
const styleSlice = (element: string, rules: string, more: Row = {}): Row[] => [
  row(`${element}.extension`, {
    slicing: { discriminator: [{ type: 'value', path: 'url' }], rules },
  }),
  row(`${element}.extension:style`, {
    sliceName: 'style',
    type: [{ code: 'Extension', profile: [STYLE] }],
    ...more,
  }),
];
const style = (value = 'color: red') => ({ url: STYLE, valueString: value });
const birthTime = { url: BIRTH_TIME, valueDateTime: '2020-01-01T10:00:00Z' };

describe.skipIf(!packageFixturesAvailable('hl7.fhir.r4.core'))(
  'rules for the id and extensions of a primitive element',
  () => {
    const core = packageFixturesAvailable('hl7.fhir.r4.core')
      ? buildResolverMap(loadPackageFixtures('hl7.fhir.r4.core'))
      : new Map<string, FHIRSchema>();
    const check = async (rows: Row[], data: Row, settings?: ValidateSettings) => {
      const schema = profile(rows);
      const result = await validate(
        { resolve: fromSchemas((ref) => (ref === P ? schema : core.get(ref))), settings },
        [],
        { resourceType: 'Patient', meta: { profile: [P] }, ...data },
        { fhirpath: false },
      );
      return result;
    };
    const codes = async (rows: Row[], data: Row, settings?: ValidateSettings) =>
      (await check(rows, data, settings)).issues.map((i) => `${i.code} ${i.path.join('.')}`);

    describe('a slice of extensions', () => {
      const max1 = styleSlice('birthDate', 'open', { max: '1' });

      it('max: more extensions of the slice than allowed is fs902 at `_field.extension`', async () => {
        const result = await check(max1, {
          birthDate: '2020-01-01',
          _birthDate: { extension: [style(), style('x')] },
        });
        expect(result.issues).toHaveLength(1);
        expect(result.issues[0]).toMatchObject({
          code: 'fs902',
          path: ['_birthDate', 'extension'],
          rule: { rule: 'slicing', schema: P, path: 'birthDate.extension', key: 'style' },
          expected: { slice: 'style', max: 1 },
          got: 2,
        });
        expect(result.issues[0]?.schemaPaths).toEqual([
          [
            { step: 'root', schema: P, via: 'meta.profile' },
            { step: 'element', name: 'birthDate' },
            { step: 'element', name: 'extension' },
          ],
        ]);
      });

      it('within the limit, and other extensions next to it: valid', async () => {
        expect(
          await codes(max1, { birthDate: '2020-01-01', _birthDate: { extension: [style()] } }),
        ).toEqual([]);
        expect(
          await codes(max1, {
            birthDate: '2020-01-01',
            _birthDate: { extension: [style(), birthTime] },
          }),
        ).toEqual([]);
        expect(await codes(max1, { birthDate: '2020-01-01' })).toEqual([]);
      });

      it('the element has extensions only (no value): the rule still applies', async () => {
        expect(await codes(max1, { _birthDate: { extension: [style(), style('x')] } })).toEqual([
          'fs902 _birthDate.extension',
        ]);
      });

      it('max 0: the extension is prohibited', async () => {
        expect(
          await codes(styleSlice('birthDate', 'open', { max: '0' }), {
            birthDate: '2020-01-01',
            _birthDate: { extension: [style()] },
          }),
        ).toEqual(['fs902 _birthDate.extension']);
      });

      it('min 1: other extensions are there, the required one is not', async () => {
        const min1 = styleSlice('birthDate', 'open', { min: 1 });
        expect(
          await codes(min1, { birthDate: '2020-01-01', _birthDate: { extension: [birthTime] } }),
        ).toEqual(['fs902 _birthDate.extension']);
        expect(
          await codes(min1, { birthDate: '2020-01-01', _birthDate: { extension: [style()] } }),
        ).toEqual([]);
      });

      it('closed slicing: an extension that is in no slice is fs901', async () => {
        expect(
          await codes(styleSlice('birthDate', 'closed'), {
            birthDate: '2020-01-01',
            _birthDate: { extension: [style(), birthTime] },
          }),
        ).toEqual(['fs901 _birthDate.extension.1']);
      });

      it('a repeating primitive: each position is its own element', async () => {
        const rows = styleSlice('name.given', 'open', { max: '1' });
        expect(
          await codes(rows, {
            name: [{ given: ['A', 'B'], _given: [null, { extension: [style(), style('x')] }] }],
          }),
        ).toEqual(['fs902 name.0._given.1.extension']);
        expect(
          await codes(rows, {
            name: [
              { given: ['A', 'B'], _given: [{ extension: [style()] }, { extension: [style()] }] },
            ],
          }),
        ).toEqual([]);
      });

      it('the same slice on a complex element gives the same code (was already checked)', async () => {
        expect(
          await codes(styleSlice('maritalStatus', 'open', { max: '1' }), {
            maritalStatus: { text: 'm', extension: [style(), style('x')] },
          }),
        ).toEqual(['fs902 maritalStatus.extension']);
      });

      it('the rule is switched off by its address, and then listed as not checked', async () => {
        const data = { birthDate: '2020-01-01', _birthDate: { extension: [style(), style('x')] } };
        const address = { rule: 'slicing', schema: P, path: 'birthDate.extension', key: 'style' };
        const result = await check(max1, data, { skip: [address as never] });
        expect(result.issues).toEqual([]);
        expect(result.notChecked).toEqual([{ ...address, count: 1 }]);
      });
    });

    describe('`extension` and `id` themselves', () => {
      const extensionRequired = [row('birthDate.extension', { min: 1 })];

      it('`extension` min 1: a value without `_field` is fs301 at `_field.extension`', async () => {
        const result = await check(extensionRequired, { birthDate: '2020-01-01' });
        expect(result.issues).toHaveLength(1);
        expect(result.issues[0]).toMatchObject({
          code: 'fs301',
          path: ['_birthDate', 'extension'],
          rule: { rule: 'required', schema: P, path: 'birthDate.extension' },
          expected: 'extension',
        });
      });

      it('`extension` min 1: `_field` without extensions; with one; no element at all', async () => {
        expect(
          await codes(extensionRequired, { birthDate: '2020-01-01', _birthDate: { id: 'a' } }),
        ).toEqual(['fs301 _birthDate.extension']);
        expect(
          await codes(extensionRequired, {
            birthDate: '2020-01-01',
            _birthDate: { extension: [style()] },
          }),
        ).toEqual([]);
        // The rule is about a birthDate that is there.
        expect(await codes(extensionRequired, {})).toEqual([]);
      });

      it('`extension` min 1 on a repeating primitive: the position that has none', async () => {
        expect(
          await codes([row('name.given.extension', { min: 1 })], {
            name: [{ given: ['A', 'B'], _given: [{ extension: [style()] }] }],
          }),
        ).toEqual(['fs301 name.0._given.1.extension']);
      });

      it('`id` max 0 and `extension` max 0: prohibited', async () => {
        expect(
          await codes([row('birthDate.id', { max: '0' })], {
            birthDate: '2020-01-01',
            _birthDate: { id: 'a' },
          }),
        ).toEqual(['fs207 _birthDate.id']);
        expect(
          await codes([row('birthDate.extension', { max: '0' })], {
            birthDate: '2020-01-01',
            _birthDate: { extension: [style()] },
          }),
        ).toEqual(['fs207 _birthDate.extension']);
      });

      it('the required rule is switched off by its address', async () => {
        const address = { rule: 'required', schema: P, path: 'birthDate.extension' };
        const result = await check(
          extensionRequired,
          { birthDate: '2020-01-01' },
          {
            skip: [address as never],
          },
        );
        expect(result.issues).toEqual([]);
        expect(result.notChecked).toEqual([{ ...address, count: 1 }]);
      });
    });

    it('rules for the value stay with the value: nothing of them is applied to `_field`', async () => {
      const rows = [
        row('birthDate', { fixedDate: '2020-01-01' }),
        row('gender', { patternCode: 'male' }),
      ];
      expect(
        await codes(rows, {
          birthDate: '2020-01-01',
          _birthDate: { id: 'b', extension: [style()] },
          gender: 'male',
          _gender: { extension: [style()] },
        }),
      ).toEqual([]);
      // …and they still hold for the value.
      expect(
        await codes(rows, { birthDate: '2021-01-01', _birthDate: { extension: [style()] } }),
      ).toEqual(['fs206 birthDate']);
    });

    it('a rule for the child `value` is not a rule for `_field`', async () => {
      // `Patient.birthDate.value` with min 1 puts `value` into `required` of the element.
      // `value` is not a property of `_birthDate`: it must not be asked for there.
      const rows = [row('birthDate.value', { min: 1 })];
      expect(profile(rows).elements?.birthDate?.required).toEqual(['value']);
      expect(
        await codes(rows, { birthDate: '2020-01-01', _birthDate: { extension: [style()] } }),
      ).toEqual([]);
      expect(await codes(rows, { birthDate: '2020-01-01' })).toEqual([]);
    });

    it('required in two schemas: switching one copy off leaves the other', async () => {
      // A profile and the profile it is based on both require the extension.
      const B = 'http://example.org/StructureDefinition/base-profile';
      const baseProfile = {
        ...profile([row('birthDate.extension', { min: 1 })]),
        url: B,
        name: 'B',
      };
      const derived = { ...profile([row('birthDate.extension', { min: 1 })]), base: B };
      const run = async (skip: ValidateSettings['skip']) => {
        const result = await validate(
          {
            resolve: fromSchemas((ref) =>
              ref === P ? derived : ref === B ? baseProfile : core.get(ref),
            ),
            settings: { skip },
          },
          [],
          { resourceType: 'Patient', meta: { profile: [P] }, birthDate: '2020-01-01' },
          { fhirpath: false },
        );
        return result.issues.map((i) => `${i.code} ${i.path.join('.')} ${i.rule?.schema}`);
      };
      const at = (schema: string) => ({
        rule: 'required' as const,
        schema,
        path: 'birthDate.extension',
      });
      expect(await run([])).toEqual([`fs301 _birthDate.extension ${B}`]);
      expect(await run([at(B)])).toEqual([`fs301 _birthDate.extension ${P}`]);
      expect(await run([at(P)])).toEqual([`fs301 _birthDate.extension ${B}`]);
      expect(await run([at(B), at(P)])).toEqual([]);
    });

    it('the content of an extension in `_field` is still validated', async () => {
      expect(
        await codes(styleSlice('birthDate', 'open', { max: '1' }), {
          birthDate: '2020-01-01',
          _birthDate: { extension: [{ url: STYLE, valueInteger: 5 }] },
        }),
      ).toEqual(['fs801 _birthDate.extension.0.valueInteger']);
    });
  },
);

// A profile may write the same kind of rule one level deeper, under the `value` of the
// primitive element: `Questionnaire.item.required.value.extension:requiredExpression`
// (SDC). JSON has no such place, and the HL7 Java validator applies no such rule. It is
// not applied here either; the result lists it as not checked. DESIGN.md §7.
describe.skipIf(!packageFixturesAvailable('hl7.fhir.r4.core'))(
  'rules written under `value` of a primitive element',
  () => {
    const core = packageFixturesAvailable('hl7.fhir.r4.core')
      ? buildResolverMap(loadPackageFixtures('hl7.fhir.r4.core'))
      : new Map<string, FHIRSchema>();
    const run = async (rows: Row[], data: Row) => {
      const schema = profile(rows);
      const result = await validate(
        { resolve: fromSchemas((ref) => (ref === P ? schema : core.get(ref))) },
        [],
        { resourceType: 'Patient', meta: { profile: [P] }, ...data },
        { fhirpath: false },
      );
      return {
        issues: result.issues.map((i) => `${i.code} ${i.path.join('.')}`),
        notChecked: (result.notChecked ?? [])
          .filter((n) => n.schema === P)
          .map((n) => `${n.rule} ${n.path}${n.key ? ` ${n.key}` : ''} ×${n.count}`),
      };
    };
    const max1 = styleSlice('birthDate.value', 'open', { max: '1' });
    const noted = 'slicing birthDate.value.extension style ×1';

    it('a slice with max 1: two such extensions in `_field` pass, the slice is not checked', async () => {
      expect(
        await run(max1, {
          birthDate: '2020-01-01',
          _birthDate: { extension: [style(), style('x')] },
        }),
      ).toEqual({ issues: [], notChecked: [noted] });
    });

    it('nothing is listed when the element has no `_field`: there was nothing to check', async () => {
      expect(await run(max1, { birthDate: '2020-01-01' })).toEqual({ issues: [], notChecked: [] });
      expect(await run(max1, {})).toEqual({ issues: [], notChecked: [] });
    });

    it('a required slice is listed even without `_field`, and is not an error', async () => {
      const min1 = styleSlice('birthDate.value', 'open', { min: 1 });
      expect(await run(min1, { birthDate: '2020-01-01' })).toEqual({
        issues: [],
        notChecked: [noted],
      });
    });

    it('a closed slicing under `value` rejects nothing', async () => {
      const closed = styleSlice('birthDate.value', 'closed');
      expect(
        await run(closed, { birthDate: '2020-01-01', _birthDate: { extension: [birthTime] } }),
      ).toEqual({ issues: [], notChecked: [noted] });
    });

    it('`value.extension` required and `value.id` prohibited are listed, not applied', async () => {
      const rows = [
        row('birthDate.value.extension', { min: 1 }),
        row('birthDate.value.id', { max: '0' }),
      ];
      expect(await run(rows, { birthDate: '2020-01-01', _birthDate: { id: 'a' } })).toEqual({
        issues: [],
        notChecked: ['excluded birthDate.value.id ×1', 'required birthDate.value.extension ×1'],
      });
    });

    it('a repeating element: counted once per element that has a `_field` half', async () => {
      const rows = styleSlice('name.given.value', 'open', { max: '1' });
      const result = await run(rows, {
        name: [
          { given: ['Ann', 'B', 'C'], _given: [{ extension: [style()] }, null, { id: 'x' }] },
          { given: ['D'] },
        ],
      });
      expect(result).toEqual({
        issues: [],
        notChecked: ['slicing name.given.value.extension style ×2'],
      });
    });

    it('the rule written on the element itself still applies next to it', async () => {
      const rows = [...styleSlice('birthDate', 'open', { max: '1' }), ...max1];
      expect(
        await run(rows, {
          birthDate: '2020-01-01',
          _birthDate: { extension: [style(), style('x')] },
        }),
      ).toEqual({ issues: ['fs902 _birthDate.extension'], notChecked: [noted] });
    });

    it('the content of the extension is validated all the same', async () => {
      expect(
        await run(max1, {
          birthDate: '2020-01-01',
          _birthDate: { extension: [{ url: STYLE, valueInteger: 5 }] },
        }),
      ).toEqual({ issues: ['fs801 _birthDate.extension.0.valueInteger'], notChecked: [noted] });
    });
  },
);

const SDC = ['hl7.fhir.r4.core', 'hl7.fhir.uv.sdc@4.0.0-ballot'];
describe.skipIf(!SDC.every(packageFixturesAvailable))(
  'SDC: Questionnaire.item.required.value.extension:requiredExpression',
  () => {
    const BEHAVE = 'http://hl7.org/fhir/uv/sdc/StructureDefinition/sdc-questionnaire-behave';
    const CQF = 'http://hl7.org/fhir/StructureDefinition/cqf-expression';
    const map = SDC.every(packageFixturesAvailable)
      ? buildResolverMap(SDC.flatMap((name) => loadPackageFixtures(name)))
      : new Map<string, FHIRSchema>();
    const expression = (text: string) => ({
      url: CQF,
      valueExpression: { language: 'text/fhirpath', expression: text },
    });
    const run = async (item: Row) => {
      const result = await validate(
        { resolve: fromSchemas((ref) => map.get(ref)) },
        [],
        {
          resourceType: 'Questionnaire',
          meta: { profile: [BEHAVE] },
          status: 'draft',
          item: [{ linkId: 'a', type: 'string', ...item }],
        },
        { fhirpath: false },
      );
      return {
        issues: result.issues.map((i) => `${i.code} ${i.severity} ${i.path.join('.')}`),
        notChecked: (result.notChecked ?? [])
          .filter((n) => n.rule === 'slicing' && n.path === 'item.required.value.extension')
          .map((n) => `${n.key} ×${n.count}`),
      };
    };

    it('two expressions on `_required` pass, as in the Java validator; the slice is listed', async () => {
      const two = await run({
        required: true,
        _required: { extension: [expression('true'), expression('false')] },
      });
      expect(two.issues).toEqual([]);
      expect(two.notChecked).toContain('requiredExpression ×1');
    });

    it('no `_required`: nothing listed', async () => {
      expect(await run({ required: true })).toEqual({ issues: [], notChecked: [] });
    });

    it('the extension itself is validated by its definition', async () => {
      const bad = await run({
        required: true,
        _required: { extension: [{ url: CQF, valueString: 'x' }] },
      });
      expect(bad.issues).toEqual(['fs801 error item.0._required.extension.0.valueString']);
      const unknown = await run({
        required: true,
        _required: { extension: [{ url: 'http://example.org/nope', valueString: 'x' }] },
      });
      expect(unknown.issues).toEqual(['fs1101 warning item.0._required.extension.0']);
    });
  },
);
