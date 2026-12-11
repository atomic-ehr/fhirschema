import { describe, expect, it } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fhirXmlToJson } from '../support/fhir-xml';
import {
  buildResolverMap,
  loadPackageFixtures,
  loadProfileSchema,
  packageFixturesAvailable,
  type ValidatorCase,
  withProfileRuns,
} from '../test-helpers';

// The test harness reads the profiles that fhir-test-cases ships as XML. XML does not say
// what is an array, a number or a boolean: the converter takes that from the schemas of
// the core. A wrong guess here silently changes what a validator case checks.

const TEST_CASES = join(import.meta.dir, '..', '..', '..', 'fhir-test-cases');
const NS = 'xmlns="http://hl7.org/fhir"';

describe.skipIf(!packageFixturesAvailable('hl7.fhir.r4.core'))('fhirXmlToJson', () => {
  // (bun runs the body of a skipped describe too: no fixtures, nothing to load)
  const core = buildResolverMap(
    packageFixturesAvailable('hl7.fhir.r4.core') ? loadPackageFixtures('hl7.fhir.r4.core') : [],
  );
  const resolve = (ref: string) => core.get(ref);
  const json = (xml: string) => fhirXmlToJson(xml, resolve);

  it('a StructureDefinition: arrays, numbers and booleans as the schema says', () => {
    const sd = json(`<?xml version="1.0" encoding="UTF-8"?>
      <!-- a comment -->
      <StructureDefinition ${NS}>
        <url value="http://example.org/StructureDefinition/p"/>
        <abstract value="false"/>
        <type value="Patient"/>
        <differential>
          <element id="Patient.identifier">
            <path value="Patient.identifier"/>
            <min value="1"/>
            <max value="*"/>
            <type>
              <code value="Reference"/>
              <targetProfile value="http://hl7.org/fhir/StructureDefinition/Patient"/>
            </type>
            <maxLength value="16"/>
            <condition value="x-1"/>
            <mustSupport value="true"/>
          </element>
        </differential>
      </StructureDefinition>`);
    expect(sd).toEqual({
      resourceType: 'StructureDefinition',
      url: 'http://example.org/StructureDefinition/p',
      abstract: false,
      type: 'Patient',
      differential: {
        element: [
          {
            id: 'Patient.identifier',
            path: 'Patient.identifier',
            min: 1,
            max: '*',
            type: [
              {
                code: 'Reference',
                targetProfile: ['http://hl7.org/fhir/StructureDefinition/Patient'],
              },
            ],
            maxLength: 16,
            condition: ['x-1'],
            mustSupport: true,
          },
        ],
      },
    });
  });

  it('a choice: the variant is typed, a complex one keeps its own arrays', () => {
    const sd = json(`<StructureDefinition ${NS}><differential>
      <element><path value="A.b"/><fixedBoolean value="true"/></element>
      <element><path value="A.c"/><fixedInteger value="42"/></element>
      <element><path value="A.d"/><fixedDecimal value="1.50"/></element>
      <element><path value="A.e"/><fixedString value="007"/></element>
      <element><path value="A.f"/>
        <patternCodeableConcept><coding><system value="s"/><code value="c"/></coding></patternCodeableConcept>
      </element>
    </differential></StructureDefinition>`) as { differential: { element: unknown[] } };
    expect(sd.differential.element).toEqual([
      { path: 'A.b', fixedBoolean: true },
      { path: 'A.c', fixedInteger: 42 },
      { path: 'A.d', fixedDecimal: 1.5 },
      { path: 'A.e', fixedString: '007' },
      { path: 'A.f', patternCodeableConcept: { coding: [{ system: 's', code: 'c' }] } },
    ]);
  });

  it('a primitive with an id or an extension is two properties', () => {
    expect(
      json(`<Patient ${NS}>
        <active value="true"><extension url="http://e.org/x"><valueString value="why"/></extension></active>
        <birthDate id="b1" value="1970-01-01"/>
        <gender><extension url="http://e.org/absent"><valueCode value="unknown"/></extension></gender>
      </Patient>`),
    ).toEqual({
      resourceType: 'Patient',
      active: true,
      _active: { extension: [{ url: 'http://e.org/x', valueString: 'why' }] },
      birthDate: '1970-01-01',
      _birthDate: { id: 'b1' },
      _gender: { extension: [{ url: 'http://e.org/absent', valueCode: 'unknown' }] },
    });
  });

  it('a repeating primitive: two arrays, null where an item has no such half', () => {
    expect(
      json(`<Patient ${NS}><name>
        <given value="A"/>
        <given><extension url="http://e.org/x"><valueCode value="c"/></extension></given>
        <given value="C"/>
      </name></Patient>`),
    ).toEqual({
      resourceType: 'Patient',
      name: [
        {
          given: ['A', null, 'C'],
          _given: [null, { extension: [{ url: 'http://e.org/x', valueCode: 'c' }] }, null],
        },
      ],
    });
    // One item is still an array.
    expect(json(`<Patient ${NS}><name><given value="A"/></name></Patient>`)).toEqual({
      resourceType: 'Patient',
      name: [{ given: ['A'] }],
    });
  });

  it('a resource inside a resource gets its resourceType', () => {
    expect(
      json(`<Bundle ${NS}><type value="collection"/>
        <entry><resource><Patient><id value="p"/>
          <contained><Observation><status value="final"/></Observation></contained>
        </Patient></resource></entry>
      </Bundle>`),
    ).toEqual({
      resourceType: 'Bundle',
      type: 'collection',
      entry: [
        {
          resource: {
            resourceType: 'Patient',
            id: 'p',
            contained: [{ resourceType: 'Observation', status: 'final' }],
          },
        },
      ],
    });
  });

  it('the narrative is a string, kept as written', () => {
    const patient = json(`<Patient ${NS}><text><status value="generated"/>
      <div xmlns="http://www.w3.org/1999/xhtml"><p>Hi &amp; <b>bye</b></p></div></text></Patient>`);
    expect(patient.text).toEqual({
      status: 'generated',
      div: '<div xmlns="http://www.w3.org/1999/xhtml"><p>Hi &amp; <b>bye</b></p></div>',
    });
  });

  it('a prefix for the XHTML namespace is taken off: the narrative is in the default one', () => {
    const json = fhirXmlToJson(
      `<Patient xmlns="http://hl7.org/fhir"><text><status value="generated"/>
      <n:div xmlns:n="http://www.w3.org/1999/xhtml"><n:p>Hi <n:b>there</n:b></n:p></n:div></text></Patient>`,
      resolve,
    );
    expect(json.text).toEqual({
      status: 'generated',
      div: '<div xmlns="http://www.w3.org/1999/xhtml"><p>Hi <b>there</b></p></div>',
    });
  });

  it('entities in a value are decoded', () => {
    const patient = json(
      `<Patient ${NS}><name><text value="a &lt; b &amp; &quot;c&quot; &#39;d&#39;"/></name></Patient>`,
    );
    expect(patient.name).toEqual([{ text: `a < b & "c" 'd'` }]);
  });

  it('an element that refers to another (`Questionnaire.item.item`) has its shape', () => {
    const q = json(`<Questionnaire ${NS}><status value="draft"/>
      <item><linkId value="1"/><type value="group"/>
        <item><linkId value="1.1"/><type value="boolean"/><required value="true"/></item>
      </item></Questionnaire>`);
    expect(q.item).toEqual([
      {
        linkId: '1',
        type: 'group',
        item: [{ linkId: '1.1', type: 'boolean', required: true }],
      },
    ]);
  });

  it('what the schema does not define is taken as the XML has it', () => {
    expect(
      json(`<Patient ${NS}><nope value="1"/><twice value="a"/><twice value="b"/>
        <deep><inner value="x"/></deep><active value="maybe"/></Patient>`),
    ).toEqual({
      resourceType: 'Patient',
      nope: '1',
      twice: ['a', 'b'],
      deep: { inner: 'x' },
      // Not a boolean: left for the validator to report.
      active: 'maybe',
    });
  });

  it('the parent of a choice (`value` of `value[x]`) is not an element of the JSON', () => {
    // Bad data of fhir-test-cases (group-choice-bad1): taken as the XML has it, a string.
    expect(
      json(`<Group ${NS}><characteristic><value value="true"/><exclude value="false"/>
        </characteristic></Group>`),
    ).toEqual({ resourceType: 'Group', characteristic: [{ value: 'true', exclude: false }] });
  });

  it('no root element is an error', () => {
    expect(() => json('<?xml version="1.0"?>')).toThrow('fhirXmlToJson: no root element');
  });

  // Resources that fhir-test-cases ships in both formats: the JSON is the answer.
  const PAIRS = [
    'r4/examples/condition-example',
    'r4/examples/observation-decimal',
    'r4/examples/organization-1',
    'r4/examples/patient-example',
    'validator/bundle-good',
    'validator/group-choice-good',
    'validator/group-minimal',
    'validator/list-contained',
    'validator/list-empty1',
    'validator/list-wrong-code',
    'validator/list-wrong-order',
    'validator/patient-example',
    'validator/patient-good',
    'validator/patient-lang1',
    'validator/patient-lang2',
    'validator/patient-lang3',
  ];
  // The narrative differs in whitespace and quotes between the two files.
  const withoutNarrative = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(withoutNarrative);
    if (value === null || typeof value !== 'object') return value;
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = key === 'div' ? '(narrative)' : withoutNarrative(item);
    }
    return out;
  };
  describe.skipIf(!existsSync(TEST_CASES))('against the JSON twin in fhir-test-cases', () => {
    for (const pair of PAIRS) {
      it(pair, () => {
        const xml = readFileSync(join(TEST_CASES, `${pair}.xml`), 'utf8');
        const twin = JSON.parse(readFileSync(join(TEST_CASES, `${pair}.json`), 'utf8'));
        expect(withoutNarrative(json(xml))).toEqual(withoutNarrative(twin));
      });
    }

    it('a profile read from XML has its types and targets', () => {
      const schema = loadProfileSchema('mycommunication.structureDefinition.xml');
      expect(schema?.elements?.partOf).toMatchObject({
        type: 'Reference',
        refers: [
          { profile: 'http://hl7.org/fhir/StructureDefinition/Patient' },
          { profile: 'http://hl7.org/fhir/StructureDefinition/Basic' },
        ],
      });
      const min = loadProfileSchema('patient-min-profile-none1.xml');
      expect(min?.required).toEqual(['identifier']);
    });

    it('every XML profile the cases load translates to a schema with string types', () => {
      const files = [
        'bp-profile.xml',
        'capstmt-extension-something.xml',
        'jv-patient-profile-dt.xml',
        'jv-patient-profile-res.xml',
        'medstmt-ips-profile.xml',
        'mycommunication.structureDefinition.xml',
        'patient-min-profile-fixed.xml',
        'patient-min-profile-fixed1.xml',
        'patient-min-profile-none.xml',
        'patient-min-profile-none1.xml',
        'patient-min-profile-pattern.xml',
        'patient-min-profile-pattern1.xml',
        'profile-patient-au.xml',
        'uuid-ext.xml',
      ];
      const badTypes: string[] = [];
      const check = (node: unknown, at: string) => {
        if (node === null || typeof node !== 'object') return;
        const el = node as { type?: unknown; elements?: Record<string, unknown> };
        if (el.type !== undefined && typeof el.type !== 'string') badTypes.push(at);
        for (const [name, child] of Object.entries(el.elements ?? {}))
          check(child, `${at}.${name}`);
      };
      for (const file of files) check(loadProfileSchema(file), file);
      expect(badTypes).toEqual([]);
    });
  });

  it('a value set in the list of a case is not a schema', () => {
    if (!existsSync(TEST_CASES)) return;
    expect(loadProfileSchema('bb-vs.json')).toBeUndefined();
  });
});

describe('withProfileRuns: a case with `_profileRun` is two tests', () => {
  const base: ValidatorCase = {
    desc: 'fhir-tests/x',
    schemas: [],
    data: { resourceType: 'Patient' },
    valid: true,
  };

  it('a case without it is one test, unchanged', () => {
    expect(withProfileRuns([base])).toEqual([base]);
  });

  it('the second test applies the profile and has its own expectation', () => {
    const issues = [{ code: 'fs301', path: ['identifier'] }];
    const [first, second, ...rest] = withProfileRuns([{ ...base, _profileRun: { issues } }]);
    expect(rest).toEqual([]);
    expect(first?.valid).toBe(true);
    expect(second).toEqual({
      desc: 'fhir-tests/x — by profile',
      schemas: [],
      data: { resourceType: 'Patient' },
      issues,
      _applyProfile: true,
    });
  });

  it('each half is skipped on its own', () => {
    const skipped = { skip: true, _skipReason: 'a gap' };
    const [first, second] = withProfileRuns([{ ...base, _profileRun: skipped }]);
    expect([first?.skip, second?.skip, second?._skipReason]).toEqual([undefined, true, 'a gap']);
    const [a, b] = withProfileRuns([{ ...base, ...skipped, _profileRun: { valid: true } }]);
    expect([a?.skip, b?.skip, b?.valid]).toEqual([true, undefined, true]);
  });
});
