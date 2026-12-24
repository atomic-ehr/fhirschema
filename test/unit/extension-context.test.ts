import { describe, expect, it } from 'bun:test';
import type { StructureDefinition } from '../../src/converter/types';
import {
  toOperationOutcome,
  toStructureDefinition,
  translate,
  type ValidateSettings,
  validate,
} from '../../src/index';
import { packageAvailable, packageContext, sd, type SdRows, testContext } from '../support/sd';
import { DEFAULT_CONFIG, ruleOfCode } from '../../src/validator/config';
import {
  contextsAsUsed,
  contextText,
  hasVersionRange,
  inVersionRange,
  versionRangeText,
  withoutChoiceMark,
} from '../../src/validator/extension-context';

// Where an extension may be used (DESIGN.md §5.18): `StructureDefinition.context`,
// `contextInvariant` and the FHIR versions a definition or one of its contexts is for.
// The converter keeps them in the header of the schema; the validator checks every
// extension whose definition it finds: fs1103 — not allowed at this element, fs1104 — a
// context invariant does not hold, fs1105 — defined for other versions of FHIR.

const H = 'http://hl7.org/fhir/StructureDefinition/';
const USE = `${H}version-specific-use`;

const range = (start?: string, end?: string) => ({
  url: USE,
  extension: [
    ...(start === undefined ? [] : [{ url: 'startFhirVersion', valueCode: start }]),
    ...(end === undefined ? [] : [{ url: 'endFhirVersion', valueCode: end }]),
  ],
});

function definition(id: string, more: Record<string, unknown>): StructureDefinition {
  return {
    resourceType: 'StructureDefinition',
    id,
    url: `http://t/StructureDefinition/${id}`,
    name: id,
    status: 'active',
    fhirVersion: '4.0.1',
    kind: 'complex-type',
    abstract: false,
    type: 'Extension',
    baseDefinition: `${H}Extension`,
    derivation: 'constraint',
    differential: {
      element: [
        { id: 'Extension', path: 'Extension', max: '1' },
        { id: 'Extension.extension', path: 'Extension.extension', max: '0' },
        {
          id: 'Extension.url',
          path: 'Extension.url',
          fixedUri: `http://t/StructureDefinition/${id}`,
        },
        {
          id: 'Extension.value[x]',
          path: 'Extension.value[x]',
          min: 1,
          type: [{ code: 'string' }],
        },
      ],
    },
    ...more,
  } as unknown as StructureDefinition;
}

describe('translate: where an extension may be used', () => {
  it('the contexts are kept in the header, as written', () => {
    const schema = translate(
      definition('a', {
        context: [
          { type: 'element', expression: 'Patient.name' },
          { type: 'extension', expression: 'http://t/StructureDefinition/outer' },
          { type: 'fhirpath', expression: "Patient.address.where(use = 'home')" },
        ],
      }),
    );
    expect(schema.context).toEqual([
      { type: 'element', expression: 'Patient.name' },
      { type: 'extension', expression: 'http://t/StructureDefinition/outer' },
      { type: 'fhirpath', expression: "Patient.address.where(use = 'home')" },
    ]);
    expect(schema.contextInvariant).toBeUndefined();
    expect(schema.startFhirVersion).toBeUndefined();
    expect(schema.endFhirVersion).toBeUndefined();
  });

  it('a definition without contexts has no field', () => {
    const schema = translate(definition('a', {}));
    expect('context' in schema).toBe(false);
    expect('contextInvariant' in schema).toBe(false);
  });

  it('an empty list is no contexts', () => {
    expect('context' in translate(definition('a', { context: [] }))).toBe(false);
  });

  it('contextInvariant is a list of expressions', () => {
    const schema = translate(
      definition('a', {
        context: [{ type: 'element', expression: 'Patient' }],
        contextInvariant: ['active.not()', '%resource.is(Patient)'],
      }),
    );
    expect(schema.contextInvariant).toEqual(['active.not()', '%resource.is(Patient)']);
  });

  it('an entry that is not an expression is left out', () => {
    const schema = translate(
      definition('a', {
        context: [
          null,
          { type: 'element' },
          { expression: 'Patient' },
          { type: 'element', expression: 'Patient' },
        ],
        contextInvariant: [1, 'ok'],
      }),
    );
    expect(schema.context).toEqual([{ type: 'element', expression: 'Patient' }]);
    expect(schema.contextInvariant).toEqual(['ok']);
  });

  it('a contextInvariant without one expression is no field', () => {
    const schema = translate(
      definition('a', {
        context: [{ type: 'element', expression: 'Patient' }],
        contextInvariant: [1],
      }),
    );
    expect('contextInvariant' in schema).toBe(false);
  });

  it('the FHIR versions of the definition become startFhirVersion / endFhirVersion', () => {
    const schema = translate(
      definition('a', {
        extension: [range('4.0', '4.3')],
        context: [{ type: 'element', expression: 'Patient' }],
      }),
    );
    expect(schema.startFhirVersion).toBe('4.0');
    expect(schema.endFhirVersion).toBe('4.3');
    expect(schema.context).toEqual([{ type: 'element', expression: 'Patient' }]);
  });

  it('one bound is enough', () => {
    const schema = translate(definition('a', { extension: [range('5.0')] }));
    expect(schema.startFhirVersion).toBe('5.0');
    expect('endFhirVersion' in schema).toBe(false);
  });

  it('the FHIR versions of one context stay on that context', () => {
    const schema = translate(
      definition('a', {
        context: [
          { extension: [range('4.0', '4.3')], type: 'element', expression: 'Patient' },
          { type: 'element', expression: 'Observation' },
        ],
      }),
    );
    expect(schema.context).toEqual([
      { type: 'element', expression: 'Patient', startFhirVersion: '4.0', endFhirVersion: '4.3' },
      { type: 'element', expression: 'Observation' },
    ]);
    expect(schema.startFhirVersion).toBeUndefined();
  });

  it('another extension of a context is kept beside the range', () => {
    const other = { url: 'http://t/other', valueString: 'x' };
    const schema = translate(
      definition('a', {
        context: [{ extension: [range('4.0'), other], type: 'element', expression: 'Patient' }],
      }),
    );
    expect(schema.context).toEqual([
      { type: 'element', expression: 'Patient', startFhirVersion: '4.0', extension: [other] },
    ]);
  });

  it('mode `all` does not keep a second copy under `fhir`', () => {
    const schema = translate(
      definition('a', {
        context: [{ type: 'element', expression: 'Patient' }],
        contextInvariant: ['true'],
      }),
      { mode: 'all' },
    );
    expect(schema.context).toEqual([{ type: 'element', expression: 'Patient' }]);
    expect(schema.fhir?.context).toBeUndefined();
    expect(schema.fhir?.contextInvariant).toBeUndefined();
  });

  describe('STU3: contextType once, contexts as strings', () => {
    const stu3 = (contextType: string, context: string[]) =>
      translate(definition('a', { fhirVersion: '3.0.2', contextType, context }));

    it('resource and datatype are element contexts', () => {
      expect(stu3('resource', ['Patient', 'Patient.name']).context).toEqual([
        { type: 'element', expression: 'Patient' },
        { type: 'element', expression: 'Patient.name' },
      ]);
      expect(stu3('datatype', ['HumanName']).context).toEqual([
        { type: 'element', expression: 'HumanName' },
      ]);
    });

    it('`*` is any element', () => {
      expect(stu3('resource', ['*']).context).toEqual([{ type: 'element', expression: 'Element' }]);
    });

    it('extension names the extension it is used in', () => {
      expect(stu3('extension', ['http://t/outer', '*']).context).toEqual([
        { type: 'extension', expression: 'http://t/outer' },
        { type: 'extension', expression: '*' },
      ]);
    });

    it('contextType is not a field of the schema', () => {
      const schema = stu3('resource', ['Patient']) as unknown as Record<string, unknown>;
      expect('contextType' in schema).toBe(false);
    });
  });
});

describe('toStructureDefinition: where an extension may be used', () => {
  const back = (more: Record<string, unknown>, fhirVersion?: string) =>
    toStructureDefinition(
      translate(definition('a', more)),
      fhirVersion ? { fhirVersion } : {},
    ) as unknown as Record<string, unknown>;

  it('contexts and invariants come back', () => {
    const context = [
      { type: 'element', expression: 'Patient.name' },
      { type: 'fhirpath', expression: 'Patient.address' },
    ];
    const sd = back({ context, contextInvariant: ['active.not()'] });
    expect(sd.context).toEqual(context);
    expect(sd.contextInvariant).toEqual(['active.not()']);
    expect('contextType' in sd).toBe(false);
  });

  it('a definition without contexts gets none', () => {
    const sd = back({});
    expect('context' in sd).toBe(false);
    expect('contextInvariant' in sd).toBe(false);
    expect('extension' in sd).toBe(false);
  });

  it('the versions of the definition come back as its extension', () => {
    const sd = back({ extension: [range('4.0', '4.3')] });
    expect(sd.extension).toEqual([range('4.0', '4.3')]);
  });

  it('the versions of a context come back as the extension of that context, first', () => {
    const other = { url: 'http://t/other', valueString: 'x' };
    const sd = back({
      context: [
        { extension: [range(undefined, '4.3'), other], type: 'element', expression: 'Patient' },
        { type: 'element', expression: 'Observation' },
      ],
    });
    expect(sd.context).toEqual([
      { extension: [range(undefined, '4.3'), other], type: 'element', expression: 'Patient' },
      { type: 'element', expression: 'Observation' },
    ]);
  });

  it('twice through the converter is the same schema header', () => {
    const more = {
      extension: [range('4.0')],
      context: [{ extension: [range('4.0', '4.3')], type: 'element', expression: 'Patient' }],
      contextInvariant: ['true'],
    };
    const once = translate(definition('a', more));
    const twice = translate(toStructureDefinition(once));
    expect(twice.context).toEqual(once.context);
    expect(twice.contextInvariant).toEqual(once.contextInvariant);
    expect(twice.startFhirVersion).toBe('4.0');
  });

  describe('written for STU3', () => {
    it('element contexts: contextType resource, strings', () => {
      const sd = back(
        {
          context: [
            { type: 'element', expression: 'Patient' },
            { type: 'element', expression: 'Element' },
          ],
        },
        '3.0.2',
      );
      expect(sd.contextType).toBe('resource');
      expect(sd.context).toEqual(['Patient', '*']);
    });

    it('only extension contexts: contextType extension', () => {
      const sd = back({ context: [{ type: 'extension', expression: 'http://t/outer' }] }, '3.0.2');
      expect(sd.contextType).toBe('extension');
      expect(sd.context).toEqual(['http://t/outer']);
    });

    it('mixed contexts are written as resource', () => {
      const sd = back(
        {
          context: [
            { type: 'extension', expression: 'http://t/outer' },
            { type: 'element', expression: 'Patient' },
          ],
        },
        '3.0.2',
      );
      expect(sd.contextType).toBe('resource');
      expect(sd.context).toEqual(['http://t/outer', 'Patient']);
    });

    it('STU3 in, STU3 out', () => {
      const sd = back(
        { fhirVersion: '3.0.2', contextType: 'resource', context: ['Patient'] },
        '3.0.2',
      );
      expect(sd.contextType).toBe('resource');
      expect(sd.context).toEqual(['Patient']);
    });
  });
});

describe('the parts that need no walk', () => {
  it('the free places and the interfaces are lists of the configuration, not of the code', () => {
    expect(DEFAULT_CONFIG.freeExtensionPlaces).toEqual([
      'ElementDefinition.example.value',
      'ElementDefinition.pattern',
      'ElementDefinition.fixed',
    ]);
    expect(DEFAULT_CONFIG.interfaces).toEqual(['CanonicalResource', 'MetadataResource']);
  });

  it('a place is compared without the choice mark', () => {
    expect(withoutChoiceMark('Observation.value[x]')).toBe('Observation.value');
    expect(withoutChoiceMark('A.b[x].c[x]')).toBe('A.b.c');
    expect(withoutChoiceMark('Patient.name')).toBe('Patient.name');
  });

  it('a version is within a range by major and minor', () => {
    const r = { startFhirVersion: '4.0', endFhirVersion: '4.3' };
    expect(inVersionRange('4.0.1', r)).toBe(true);
    expect(inVersionRange('4.3.0', r)).toBe(true);
    expect(inVersionRange('4.1.0', r)).toBe(true);
    expect(inVersionRange('3.0.2', r)).toBe(false);
    expect(inVersionRange('4.4.0', r)).toBe(false);
    expect(inVersionRange('5.0.0', r)).toBe(false);
    expect(inVersionRange('10.0.0', { startFhirVersion: '9.0' })).toBe(true);
    expect(inVersionRange('4.10.0', { startFhirVersion: '4.9' })).toBe(true);
  });

  it('one bound limits one side', () => {
    expect(inVersionRange('3.0.2', { endFhirVersion: '4.0' })).toBe(true);
    expect(inVersionRange('5.0.0', { endFhirVersion: '4.0' })).toBe(false);
    expect(inVersionRange('5.0.0', { startFhirVersion: '4.3' })).toBe(true);
    expect(inVersionRange('4.0.1', { startFhirVersion: '4.3' })).toBe(false);
    expect(inVersionRange('4.0.1', {})).toBe(true);
  });

  it('what cannot be read does not limit', () => {
    expect(inVersionRange('draft', { startFhirVersion: '5.0' })).toBe(true);
    expect(inVersionRange('4.0.1', { startFhirVersion: 'R5' })).toBe(true);
    expect(inVersionRange('4.0.1', { endFhirVersion: 'x' })).toBe(true);
  });

  it('hasVersionRange, versionRangeText, contextText', () => {
    expect(hasVersionRange({})).toBe(false);
    expect(hasVersionRange({ startFhirVersion: '4.0' })).toBe(true);
    expect(hasVersionRange({ endFhirVersion: '4.0' })).toBe(true);
    expect(versionRangeText({ startFhirVersion: '4.0', endFhirVersion: '4.3' })).toBe('4.0 – 4.3');
    expect(versionRangeText({ startFhirVersion: '5.0' })).toBe('5.0 – …');
    expect(versionRangeText({ endFhirVersion: '3.0' })).toBe('… – 3.0');
    expect(contextText({ type: 'element', expression: 'Patient.name' })).toBe(
      'element Patient.name',
    );
  });

  describe('extensionContexts: contexts the configuration adds to a definition', () => {
    const stated = [
      { type: 'element', expression: 'Stated.one' },
      { type: 'element', expression: 'Stated.two' },
    ];
    const additions = DEFAULT_CONFIG.extensionContexts;
    const used = (id: string, version?: string) =>
      contextsAsUsed(`${H}${id}`, stated, version, additions).map((c) => c.expression);

    it('structuredefinition-fhir-type: on ElementDefinition.type too', () => {
      expect(used('structuredefinition-fhir-type')).toEqual([
        'Stated.one',
        'Stated.two',
        'ElementDefinition.type',
      ]);
    });

    it('regex: on ElementDefinition.type too', () => {
      expect(used('regex')).toEqual(['Stated.one', 'Stated.two', 'ElementDefinition.type']);
    });

    it('structuredefinition-normative-version: anywhere', () => {
      expect(used('structuredefinition-normative-version')).toEqual([
        'Stated.one',
        'Stated.two',
        'Element',
      ]);
    });

    it('capabilitystatement-expectation / -prohibited: anywhere before 4.6, known', () => {
      for (const id of ['capabilitystatement-expectation', 'capabilitystatement-prohibited']) {
        expect(used(id, '4.0.1')).toEqual(['Stated.one', 'Stated.two', 'Element']);
        expect(used(id, '4.3.0')).toEqual(['Stated.one', 'Stated.two', 'Element']);
        expect(used(id, '5.0.0')).toEqual(['Stated.one', 'Stated.two']);
        expect(used(id, undefined)).toEqual(['Stated.one', 'Stated.two']);
      }
    });

    it('any other definition: as stated, the list itself', () => {
      expect(contextsAsUsed('http://t/a', stated, '4.0.1', additions)).toBe(stated);
      expect(used('regex-not')).toEqual(['Stated.one', 'Stated.two']);
    });

    it('no additions: every definition as stated', () => {
      expect(contextsAsUsed(`${H}regex`, stated, '4.0.1', [])).toBe(stated);
    });

    it('the stated list is not modified', () => {
      used('structuredefinition-fhir-type');
      used('regex');
      expect(stated.map((c) => c.expression)).toEqual(['Stated.one', 'Stated.two']);
    });
  });

  it('the three codes belong to the rule `extension`', () => {
    expect(ruleOfCode('fs1103')).toBe('extension');
    expect(ruleOfCode('fs1104')).toBe('extension');
    expect(ruleOfCode('fs1105')).toBe('extension');
  });
});

// ─── validate: a small model ─────────────────────────────────────────────────
//
// Thing — a resource with a list `name` of type Name, a choice `value[x]`, a backbone
// `part`, an ElementDefinition and contained resources. Its definition says which FHIR
// version this is (`version`).

const X = 'http://t/';
const many = { min: 0, max: '*' };
const one = { min: 0, max: '1' };
const primitive = (name: string) => sd({ type: name, kind: 'primitive-type' });
const slots = (path: string): SdRows => ({
  [`${path}.extension`]: { ...many, type: [{ code: 'Extension' }] },
  [`${path}.modifierExtension`]: { ...many, type: [{ code: 'Extension' }] },
});

function model(version: string | null, definitions: StructureDefinition[]): StructureDefinition[] {
  return [
    sd({ type: 'Thing', ...(version !== null && { version }) }, {
      'Thing.id': { ...one, type: [{ code: 'string' }] },
      ...slots('Thing'),
      'Thing.name': { ...many, type: [{ code: 'Name' }] },
      'Thing.flag': { ...one, type: [{ code: 'boolean' }] },
      'Thing.value[x]': { ...one, type: [{ code: 'string' }, { code: 'Name' }] },
      'Thing.part': many,
      'Thing.part.code': { ...one, type: [{ code: 'string' }] },
      ...slots('Thing.part'),
      'Thing.el': { ...one, type: [{ code: 'ElementDefinition' }] },
      'Thing.contained': { ...many, type: [{ code: 'Resource' }] },
    } as SdRows),
    sd({ type: 'Resource' }),
    // An interface the registry does have (R5): still not something a resource "is" here.
    sd({ type: 'MetadataResource' }),
    sd({ type: 'Name', kind: 'complex-type' }, {
      ...slots('Name'),
      'Name.family': { ...one, type: [{ code: 'string' }] },
      'Name.given': { ...many, type: [{ code: 'string' }] },
    } as SdRows),
    sd({ type: 'ElementDefinition', kind: 'complex-type' }, {
      ...slots('ElementDefinition'),
      'ElementDefinition.pattern[x]': { ...one, type: [{ code: 'Name' }] },
      'ElementDefinition.label': { ...one, type: [{ code: 'string' }] },
    } as SdRows),
    // What a `_field` payload is: its extensions are validated through it.
    sd({ type: 'Element', kind: 'complex-type' }, {
      'Element.id': { ...one, type: [{ code: 'string' }] },
      'Element.extension': { ...many, type: [{ code: 'Extension' }] },
    } as SdRows),
    sd({ type: 'Extension', kind: 'complex-type' }, {
      'Extension.extension': { ...many, type: [{ code: 'Extension' }] },
      'Extension.url': { min: 1, max: '1', type: [{ code: 'uri' }] },
      'Extension.value[x]': { ...one, type: [{ code: 'string' }, { code: 'Name' }] },
    } as SdRows),
    sd({ type: 'Thing', url: `${X}P`, base: `${H}Thing` }, {
      'Thing.name': {
        slicing: { discriminator: [{ type: 'value', path: 'family' }], rules: 'open' },
      },
      'Thing.name:off': { path: 'Thing.name', sliceName: 'off' },
      'Thing.name:off.family': { path: 'Thing.name.family', fixedString: 'F' },
      'Thing.name:off.given': { path: 'Thing.name.given', ...many },
    } as SdRows),
    ...['code', 'string', 'boolean', 'uri'].map(primitive),
    ...definitions,
  ];
}

const VERSION_SPECIFIC_USE = 'http://hl7.org/fhir/StructureDefinition/version-specific-use';
type Range = { startFhirVersion?: string; endFhirVersion?: string };
// The FHIR versions as a StructureDefinition writes them: an extension.
const rangeOf = ({ startFhirVersion, endFhirVersion }: Range) =>
  startFhirVersion === undefined && endFhirVersion === undefined
    ? []
    : [
        {
          url: VERSION_SPECIFIC_USE,
          extension: [
            ...(startFhirVersion === undefined
              ? []
              : [{ url: 'startFhirVersion', valueCode: startFhirVersion }]),
            ...(endFhirVersion === undefined
              ? []
              : [{ url: 'endFhirVersion', valueCode: endFhirVersion }]),
          ],
        },
      ];

type Header = Range & {
  context?: (Range & { type: string; expression: string })[];
  contextInvariant?: string[];
};
const def = (id: string, header: Header) => {
  const { context, contextInvariant, startFhirVersion, endFhirVersion } = header;
  const own = rangeOf({ startFhirVersion, endFhirVersion });
  return sd(
    {
      type: 'Extension',
      url: id.startsWith('http') ? id : `${X}${id}`,
      kind: 'complex-type',
      base: 'Extension',
      extra: {
        ...(own.length > 0 && { extension: own }),
        ...(context && {
          context: context.map(({ startFhirVersion: start, endFhirVersion: end, ...entry }) => {
            const range = rangeOf({ startFhirVersion: start, endFhirVersion: end });
            return { ...(range.length > 0 && { extension: range }), ...entry };
          }),
        }),
        ...(contextInvariant && { contextInvariant }),
      },
    },
    {},
  );
};
const el = (expression: string, more: Range = {}) => ({
  type: 'element',
  expression,
  ...more,
});
const ext = (id: string, more: Record<string, unknown> = {}) => ({
  url: id.startsWith('http') ? id : `${X}${id}`,
  ...more,
});

type Engine = (expression: string, root: unknown, variables: unknown) => unknown[];
type Call = {
  expression: string;
  root: unknown;
  variables: Record<string, unknown>;
  node: unknown;
};
interface Options {
  // The FHIR version the definition of Thing states; `null` — none.
  version?: string | null;
  fhirpath?: Engine | false;
  settings?: ValidateSettings;
  profile?: boolean;
}

async function check(
  definitions: StructureDefinition[],
  data: Record<string, unknown>,
  options: Options = {},
) {
  const calls: Call[] = [];
  const answer = options.fhirpath;
  const resource = { resourceType: 'Thing', ...data };
  const ctx = await testContext(
    model(options.version === undefined ? '4.0.1' : options.version, definitions),
    {
      ...(options.settings ? { settings: options.settings } : {}),
      fhirpath: answer
        ? {
            evaluate(expression, root, variables, node) {
              calls.push({ expression, root, variables: variables ?? {}, node });
              return answer(expression, root, variables);
            },
          }
        : false,
    },
  );
  const result = await validate(ctx, resource, { profiles: options.profile ? [`${X}P`] : [] });
  const mine = result.issues.filter((i) => /^fs110[345]$/.test(i.code));
  return {
    resource,
    valid: result.valid,
    issues: mine.map((i) => `${i.code}/${i.severity} ${i.path.join('.')}`),
    others: result.issues.filter((i) => !mine.includes(i)).map((i) => i.code),
    list: mine,
    messages: result.issues.map((i) => i.message ?? ''),
    notChecked: (result.notChecked ?? []).filter((n) => n.rule === 'extension'),
    outcome: toOperationOutcome(result).issue?.map((i) => `${i.severity} ${i.code}`),
    calls,
  };
}

const A = ext('a');
const on = (expression: string) => [def('a', { context: [el(expression)] })];
const fine = { valid: true, issues: [], others: [], notChecked: [] };
const notJudged = {
  valid: true,
  issues: [],
  notChecked: [{ rule: 'extension', key: `${X}a`, count: 1 }],
};

describe('validate: an element context', () => {
  it('on the resource it names: fine', async () => {
    expect(await check(on('Thing'), { extension: [A] })).toMatchObject(fine);
  });

  it('on another element: fs1103 on the extension, with the contexts and what the element is', async () => {
    const r = await check(on('Thing'), { name: [{ family: 'F', extension: [A] }] });
    expect(r.issues).toEqual(['fs1103/error name.0.extension.0']);
    expect(r.valid).toBe(false);
    expect(r.others).toEqual([]);
    expect(r.list[0]).toMatchObject({
      rule: { rule: 'extension', key: `${X}a` },
      expected: ['element Thing'],
      got: ['Name', 'Thing.name'],
    });
    expect(r.outcome).toEqual(['error structure']);
  });

  it('a slice is the element it slices', async () => {
    const data = { name: [{ family: 'F', extension: [A] }] };
    expect((await check(on('Thing'), data, { profile: true })).list[0]?.got).toEqual([
      'Name',
      'Thing.name',
    ]);
    expect(await check(on('Thing.name'), data, { profile: true })).toMatchObject(fine);
  });

  it('by the path from the resource', async () => {
    expect(await check(on('Thing.name'), { name: [{ extension: [A] }] })).toMatchObject(fine);
  });

  it('by the type of the element', async () => {
    expect(await check(on('Name'), { name: [{ extension: [A] }] })).toMatchObject(fine);
    expect(await check(on('Name'), { valueName: { extension: [A] } })).toMatchObject(fine);
  });

  it('a nested element without a type: by its path only', async () => {
    expect(await check(on('Thing.part'), { part: [{ extension: [A] }] })).toMatchObject(fine);
    const r = await check(on('Thing'), { part: [{ extension: [A] }] });
    expect(r.issues).toEqual(['fs1103/error part.0.extension.0']);
    expect(r.list[0]?.got).toEqual(['Thing.part']);
  });

  describe('on a primitive element', () => {
    it('by the path inside its type', async () => {
      const data = { name: [{ family: 'F', _family: { extension: [A] } }] };
      expect(await check(on('Name.family'), data)).toMatchObject(fine);
    });

    it('by the path from the resource — without a value too', async () => {
      const data = { name: [{ _family: { extension: [A] } }] };
      expect(await check(on('Thing.name.family'), data)).toMatchObject(fine);
    });

    it('by its type', async () => {
      expect(await check(on('string'), { name: [{ _family: { extension: [A] } }] })).toMatchObject(
        fine,
      );
    });

    it('an item of a list', async () => {
      const data = { name: [{ given: ['a', 'b'], _given: [null, { extension: [A] }] }] };
      expect(await check(on('Thing.name.given'), data)).toMatchObject(fine);
      const r = await check(on('Thing.name'), data);
      expect(r.issues).toEqual(['fs1103/error name.0._given.1.extension.0']);
      expect(r.list[0]?.got).toEqual(['Name.given', 'Thing.name.given', 'string']);
    });

    it('what the element is: both paths and the type', async () => {
      const r = await check(on('Name'), { name: [{ family: 'F', _family: { extension: [A] } }] });
      expect(r.issues).toEqual(['fs1103/error name.0._family.extension.0']);
      expect(r.list[0]?.got).toEqual(['Name.family', 'Thing.name.family', 'string']);
    });
  });

  describe('a primitive type is known without a schema', () => {
    it('named in a context it is a type like any other', async () => {
      // `decimal` has no schema in this registry.
      const r = await check(on('decimal'), { extension: [A] });
      expect(r.issues).toEqual(['fs1103/error extension.0']);
      expect(r.notChecked).toEqual([]);
    });
  });

  describe('a type the registry does not have', () => {
    it('is not judged, and the result says so', async () => {
      expect(await check(on('Zzz'), { extension: [A] })).toMatchObject(notJudged);
      expect(await check(on('Zzz.part'), { extension: [A] })).toMatchObject(notJudged);
    });

    it('another context that allows the element is enough', async () => {
      const both = [def('a', { context: [el('Zzz'), el('Thing')] })];
      expect(await check(both, { extension: [A] })).toMatchObject(fine);
    });

    it('with no context that allows it: still not judged, not an error', async () => {
      const both = [def('a', { context: [el('Zzz'), el('Thing.name')] })];
      expect(await check(both, { extension: [A] })).toMatchObject(notJudged);
    });
  });

  describe('a choice', () => {
    it('`value[x]` is every variant', async () => {
      const text = { valueString: 's', _valueString: { extension: [A] } };
      expect(await check(on('Thing.value[x]'), text)).toMatchObject(fine);
      expect(await check(on('Thing.value[x]'), { valueName: { extension: [A] } })).toMatchObject(
        fine,
      );
    });

    it('a variant by its own name', async () => {
      expect(await check(on('Thing.valueName'), { valueName: { extension: [A] } })).toMatchObject(
        fine,
      );
      const r = await check(on('Thing.valueName'), { _valueString: { extension: [A] } });
      expect(r.issues).toEqual(['fs1103/error _valueString.extension.0']);
      expect(r.list[0]?.got).toEqual(['Thing.value', 'Thing.valueString', 'string']);
    });

    it('the context is reported as written', async () => {
      const r = await check(on('Thing.value[x]'), { name: [{ extension: [A] }] });
      expect(r.list[0]?.expected).toEqual(['element Thing.value[x]']);
    });
  });

  describe('Element, Any, Base, Resource', () => {
    it('Element / Any / Base: anywhere', async () => {
      for (const expression of ['Element', 'Any', 'Base']) {
        expect(await check(on(expression), { name: [{ extension: [A] }] })).toMatchObject(fine);
        expect(await check(on(expression), { extension: [A] })).toMatchObject(fine);
        expect(await check(on(expression), { _flag: { extension: [A] } })).toMatchObject(fine);
      }
    });

    it('Resource: on a resource', async () => {
      expect(await check(on('Resource'), { extension: [A] })).toMatchObject(fine);
      const r = await check(on('Resource'), { name: [{ extension: [A] }] });
      expect(r.issues).toEqual(['fs1103/error name.0.extension.0']);
    });

    it('an interface is not judged', async () => {
      expect(await check(on('CanonicalResource'), { extension: [A] })).toMatchObject(notJudged);
      expect(await check(on('MetadataResource'), { extension: [A] })).toMatchObject(notJudged);
    });
  });

  describe('`profile#Path`', () => {
    it('a profile is not judged', async () => {
      const r = await check(on(`${X}P#Thing.name`), { name: [{ extension: [A] }] });
      expect(r).toMatchObject(notJudged);
    });

    it('the definition of the resource type itself is just the path', async () => {
      const own = on(`${H}Thing#Thing.name`);
      expect(await check(own, { name: [{ extension: [A] }] })).toMatchObject(fine);
      const r = await check(own, { extension: [A] });
      expect(r.issues).toEqual(['fs1103/error extension.0']);
      expect(r.list[0]?.expected).toEqual([`element ${H}Thing#Thing.name`]);
    });
  });

  it('several contexts: one that allows is enough; all are listed when none does', async () => {
    const two = [def('a', { context: [el('Thing.name'), el('Thing.part')] })];
    expect(await check(two, { part: [{ extension: [A] }] })).toMatchObject(fine);
    expect(await check(two, { name: [{ extension: [A] }] })).toMatchObject(fine);
    const r = await check(two, { extension: [A] });
    expect(r.list[0]).toMatchObject({
      expected: ['element Thing.name', 'element Thing.part'],
      got: ['Thing'],
    });
  });

  it('modifierExtension is checked the same way', async () => {
    const r = await check(on('Thing.name'), { modifierExtension: [A] });
    expect(r.issues).toEqual(['fs1103/error modifierExtension.0']);
    expect(await check(on('Thing'), { modifierExtension: [A] })).toMatchObject({ issues: [] });
  });

  it('every use is reported', async () => {
    const r = await check(on('Thing.name'), { extension: [A, A], name: [{ extension: [A] }] });
    expect(r.issues).toEqual(['fs1103/error extension.0', 'fs1103/error extension.1']);
  });

  describe('where nothing is checked', () => {
    it('a definition without contexts', async () => {
      const data = { name: [{ extension: [A] }] };
      expect(await check([def('a', {})], data)).toMatchObject(fine);
      expect(await check([def('a', { context: [] })], data)).toMatchObject(fine);
    });

    it('a definition that is not found', async () => {
      const r = await check([], { name: [{ extension: [A] }] });
      expect(r.issues).toEqual([]);
      expect(r.notChecked).toEqual([]);
    });

    it('the value of a pattern, a fixed value or an example: any extension', async () => {
      const r = await check(on('Thing'), { el: { patternName: { extension: [A] } } });
      expect(r).toMatchObject(fine);
    });

    it('… but not deeper inside that value', async () => {
      const r = await check(on('Thing'), { el: { patternName: { _family: { extension: [A] } } } });
      expect(r.issues).toEqual(['fs1103/error el.patternName._family.extension.0']);
      expect(r.list[0]?.got).toEqual([
        'Name.family',
        'Thing.el.pattern.family',
        'Thing.el.patternName.family',
        'string',
      ]);
    });
  });

  describe('a resource inside a resource', () => {
    it('is judged as itself', async () => {
      const inner = { resourceType: 'Thing', id: 'c', extension: [A] };
      expect(await check(on('Thing'), { contained: [inner] })).toMatchObject({ issues: [] });
      expect(await check(on('Resource'), { contained: [inner] })).toMatchObject({ issues: [] });
    });

    it('the issue is at the path from the outer resource', async () => {
      const inner = { resourceType: 'Thing', id: 'c', name: [{ extension: [A] }] };
      const r = await check(on('Resource'), { contained: [inner] });
      expect(r.issues).toEqual(['fs1103/error contained.0.name.0.extension.0']);
      expect(r.list[0]?.got).toEqual(['Name', 'Thing.name']);
    });
  });
});

describe('validate: an extension context', () => {
  const outer = def('outer', { context: [el('Element')] });
  const inner = def('a', { context: [{ type: 'extension', expression: `${X}outer` }] });
  const defs = [outer, inner];

  it('inside the extension it names: fine', async () => {
    const r = await check(defs, { extension: [ext('outer', { extension: [A] })] });
    expect(r.issues).toEqual([]);
    expect(r.notChecked).toEqual([]);
  });

  it('anywhere else: fs1103', async () => {
    const r = await check(defs, { extension: [A] });
    expect(r.issues).toEqual(['fs1103/error extension.0']);
    expect(r.list[0]).toMatchObject({ expected: [`extension ${X}outer`], got: ['Thing'] });
  });

  it('on the value of that extension: fine', async () => {
    const text = ext('outer', { valueString: 's', _valueString: { extension: [A] } });
    expect((await check(defs, { extension: [text] })).issues).toEqual([]);
    const name = ext('outer', { valueName: { extension: [A] } });
    expect((await check(defs, { extension: [name] })).issues).toEqual([]);
  });

  it('on the value of another extension: fs1103', async () => {
    const other = def('other', { context: [el('Element')] });
    const r = await check([...defs, other], {
      extension: [ext('other', { valueName: { extension: [A] } })],
    });
    expect(r.issues).toEqual(['fs1103/error extension.0.valueName.extension.0']);
  });

  it('inside another extension: fs1103', async () => {
    const other = def('other', { context: [el('Element')] });
    const r = await check([...defs, other], { extension: [ext('other', { extension: [A] })] });
    expect(r.issues).toEqual(['fs1103/error extension.0.extension.0']);
  });
});

describe('validate: a fhirpath context', () => {
  const defs = [def('a', { context: [{ type: 'fhirpath', expression: 'pick' }] })];
  const two = { name: [{ family: 'A', extension: [A] }, { family: 'B' }] };
  type WithNames = { name: unknown[] };
  const nameAt =
    (i: number): Engine =>
    (_expression, root) => [(root as WithNames).name[i]];

  it('the element is among what the expression selects: fine', async () => {
    const r = await check(defs, two, { fhirpath: nameAt(0) });
    expect(r.issues).toEqual([]);
    expect(r.notChecked).toEqual([]);
  });

  it('the expression is evaluated on the resource', async () => {
    const r = await check(defs, two, { fhirpath: nameAt(0) });
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]?.expression).toBe('pick');
    expect(r.calls[0]?.root).toBe(r.resource);
    expect(r.calls[0]?.variables.resource).toBe(r.resource);
    expect(r.calls[0]?.variables.rootResource).toBe(r.resource);
    expect(r.calls[0]?.variables.context).toBe(r.resource);
    expect(r.calls[0]?.node).toEqual({ type: 'Thing' });
  });

  it('another element is selected, or none: fs1103', async () => {
    for (const fhirpath of [nameAt(1), (): unknown[] => []]) {
      const r = await check(defs, two, { fhirpath });
      expect(r.issues).toEqual(['fs1103/error name.0.extension.0']);
      expect(r.list[0]).toMatchObject({ expected: ['fhirpath pick'], got: ['Name', 'Thing.name'] });
      expect(r.notChecked).toEqual([]);
    }
  });

  it('an element equal to the selected one is not the selected one', async () => {
    const same = {
      name: [
        { family: 'A', extension: [A] },
        { family: 'A', extension: [A] },
      ],
    };
    const r = await check(defs, same, { fhirpath: nameAt(1) });
    expect(r.issues).toEqual(['fs1103/error name.0.extension.0']);
  });

  it('without an engine it is not judged', async () => {
    expect(await check(defs, two, { fhirpath: false })).toMatchObject(notJudged);
  });

  it('an expression the engine cannot evaluate is not judged, and fs602 says why', async () => {
    const r = await check(defs, two, {
      fhirpath: () => {
        throw new Error('no such function');
      },
    });
    expect(r).toMatchObject(notJudged);
    expect(r.others).toEqual(['fs602']);
    expect(r.messages).toContain('pick was not evaluated: no such function');
  });

  it('an expression that selects values says a condition, not a place: not judged', async () => {
    expect(await check(defs, two, { fhirpath: () => ['A'] })).toMatchObject(notJudged);
    const mixed: Engine = (_e, root) => [(root as WithNames).name[1], true];
    expect(await check(defs, two, { fhirpath: mixed })).toMatchObject(notJudged);
  });

  describe('on a primitive element', () => {
    const data = { name: [{ family: 'A', _family: { extension: [A] } }] };

    it('only objects are selected: the element is not there', async () => {
      const r = await check(defs, data, { fhirpath: nameAt(0) });
      expect(r.issues).toEqual(['fs1103/error name.0._family.extension.0']);
      expect((await check(defs, data, { fhirpath: () => [] })).issues).toEqual([
        'fs1103/error name.0._family.extension.0',
      ]);
    });

    it('values are selected: it cannot be told which element they are', async () => {
      expect(await check(defs, data, { fhirpath: () => ['A'] })).toMatchObject(notJudged);
    });
  });

  it('another context that allows the element is enough', async () => {
    const both = [
      def('a', { context: [{ type: 'fhirpath', expression: 'pick' }, el('Thing.name')] }),
    ];
    const r = await check(both, two, { fhirpath: () => [] });
    expect(r.issues).toEqual([]);
  });

  it('a context of an unknown type is not judged', async () => {
    const odd = [def('a', { context: [{ type: 'magic', expression: 'x' }] })];
    expect(await check(odd, { extension: [A] })).toMatchObject(notJudged);
  });
});

describe('validate: contextInvariant', () => {
  const inv = (expressions: string[], contexts = [el('Thing.name')]) => [
    def('a', { context: contexts, contextInvariant: expressions }),
  ];
  const data = { name: [{ family: 'A', extension: [A] }] };
  const byName: Engine = (expression) => [expression === 't'];

  it('holds: fine', async () => {
    const r = await check(inv(['t']), data, { fhirpath: byName });
    expect(r.issues).toEqual([]);
    expect(r.notChecked).toEqual([]);
  });

  it('is evaluated on the element, with the resource around', async () => {
    const r = await check(inv(['t']), data, { fhirpath: byName });
    const host = (r.resource as unknown as { name: unknown[] }).name[0];
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]?.expression).toBe('t');
    expect(r.calls[0]?.root).toBe(host);
    expect(r.calls[0]?.variables.resource).toBe(r.resource);
    expect(r.calls[0]?.variables.rootResource).toBe(r.resource);
    expect(r.calls[0]?.variables.context).toBe(host);
    expect(r.calls[0]?.node).toEqual({ type: 'Name' });
  });

  it('does not hold: fs1104 on the extension, with the expression', async () => {
    const r = await check(inv(['f']), data, { fhirpath: byName });
    expect(r.issues).toEqual(['fs1104/error name.0.extension.0']);
    expect(r.valid).toBe(false);
    expect(r.list[0]).toMatchObject({
      rule: { rule: 'extension', key: `${X}a` },
      expected: 'f',
    });
    expect(r.outcome).toEqual(['error structure']);
  });

  it('an empty result does not hold', async () => {
    const r = await check(inv(['f']), data, { fhirpath: () => [] });
    expect(r.issues).toEqual(['fs1104/error name.0.extension.0']);
  });

  it('every invariant has to hold; the first that does not is reported', async () => {
    const first = await check(inv(['f', 't']), data, { fhirpath: byName });
    expect(first.list.map((i) => i.expected)).toEqual(['f']);
    expect(first.calls.map((c) => c.expression)).toEqual(['f']);
    const second = await check(inv(['t', 'f']), data, { fhirpath: byName });
    expect(second.list.map((i) => i.expected)).toEqual(['f']);
    expect(second.calls.map((c) => c.expression)).toEqual(['t', 'f']);
    const none = await check(inv(['f', 'g']), data, { fhirpath: byName });
    expect(none.issues).toEqual(['fs1104/error name.0.extension.0']);
  });

  it('is not evaluated where the context already fails', async () => {
    const r = await check(inv(['f']), { extension: [A] }, { fhirpath: byName });
    expect(r.issues).toEqual(['fs1103/error extension.0']);
    expect(r.calls).toEqual([]);
  });

  it('without an engine it is not judged', async () => {
    expect(await check(inv(['f']), data, { fhirpath: false })).toMatchObject(notJudged);
  });

  it('on a primitive element it is not judged', async () => {
    const r = await check(
      inv(['f'], [el('string')]),
      { name: [{ _family: { extension: [A] } }] },
      {
        fhirpath: byName,
      },
    );
    expect(r).toMatchObject(notJudged);
    expect(r.calls).toEqual([]);
  });

  it('%extension is the extension itself, given to the engine as a variable', async () => {
    const r = await check(inv(['%extension.value.exists()']), data, {
      fhirpath: (expression, _root, variables) => [
        expression === '%extension.value.exists()' &&
          (variables as { extension?: { url?: string } } | undefined)?.extension?.url === `${X}a`,
      ],
    });
    expect(r.issues).toEqual([]);
    expect(r.notChecked).toEqual([]);
    expect(r.calls.map((c) => c.expression)).toEqual(['%extension.value.exists()']);
    expect((r.calls[0]?.variables as { extension?: { url?: string } }).extension?.url).toBe(
      `${X}a`,
    );
  });

  it('an invariant the engine cannot evaluate is fs602 with the reason; the others still are', async () => {
    const r = await check(inv(['boom', 'f']), data, {
      fhirpath: (expression) => {
        if (expression === 'boom') throw new Error('unknown function boom');
        return [false];
      },
    });
    expect(r.issues).toEqual(['fs1104/error name.0.extension.0']);
    expect(r.others).toEqual(['fs602']);
    expect(r.notChecked).toEqual([]);
    expect(r.messages?.find((m: string) => m.startsWith('boom'))).toBe(
      'boom was not evaluated: unknown function boom',
    );
  });
});

describe('validate: the FHIR versions an extension is for', () => {
  const ranged = (r: Record<string, unknown>, expression = 'Thing') => [
    def('a', { context: [el(expression)], ...r }),
  ];

  describe('on the definition', () => {
    it('the resource is of another version: fs1105', async () => {
      const r = await check(ranged({ startFhirVersion: '4.3', endFhirVersion: '5.0' }), {
        extension: [A],
      });
      expect(r.issues).toEqual(['fs1105/error extension.0']);
      expect(r.valid).toBe(false);
      expect(r.list[0]).toMatchObject({
        rule: { rule: 'extension', key: `${X}a` },
        expected: '4.3 – 5.0',
        got: '4.0.1',
        message: 'the extension is defined for FHIR 4.3 – 5.0, the resource is FHIR 4.0.1',
      });
      expect(r.outcome).toEqual(['error business-rule']);
    });

    it('within the range: fine', async () => {
      const r = await check(ranged({ startFhirVersion: '4.0', endFhirVersion: '4.3' }), {
        extension: [A],
      });
      expect(r).toMatchObject(fine);
    });

    it('one bound', async () => {
      const late = await check(ranged({ startFhirVersion: '5.0' }), { extension: [A] });
      expect(late.list[0]).toMatchObject({ expected: '5.0 – …', got: '4.0.1' });
      const early = await check(ranged({ endFhirVersion: '3.0' }), { extension: [A] });
      expect(early.list[0]).toMatchObject({ expected: '… – 3.0', got: '4.0.1' });
      expect(await check(ranged({ endFhirVersion: '4.0' }), { extension: [A] })).toMatchObject(
        fine,
      );
    });

    it('the place is still checked: both findings', async () => {
      const r = await check(ranged({ startFhirVersion: '4.3' }), { name: [{ extension: [A] }] });
      expect(r.issues).toEqual([
        'fs1105/error name.0.extension.0',
        'fs1103/error name.0.extension.0',
      ]);
    });

    it('the version of the resource is the version of the definition of its type', async () => {
      const r5 = await check(
        ranged({ startFhirVersion: '4.3' }),
        { extension: [A] },
        {
          version: '5.0.0',
        },
      );
      expect(r5).toMatchObject(fine);
    });

    it('a version that is not known: not judged, wherever the extension stands', async () => {
      for (const version of [null, 'draft']) {
        const ok = await check(
          ranged({ startFhirVersion: '5.0' }),
          { extension: [A] },
          { version },
        );
        expect(ok).toMatchObject(notJudged);
        const bad = await check(
          ranged({ startFhirVersion: '5.0' }),
          { name: [{ extension: [A] }] },
          {
            version,
          },
        );
        expect(bad.issues).toEqual(['fs1103/error name.0.extension.0']);
        expect(bad.notChecked).toEqual([{ rule: 'extension', key: `${X}a`, count: 1 }]);
      }
    });

    it('a definition without a range needs no version', async () => {
      expect(await check(on('Thing'), { extension: [A] }, { version: null })).toMatchObject(fine);
    });
  });

  describe('on one context', () => {
    const one = (start: string, end: string, more: unknown[] = []) => [
      def('a', {
        context: [el('Thing', { startFhirVersion: start, endFhirVersion: end }), ...more],
      }),
    ];

    it('in force for this version: it allows', async () => {
      expect(await check(one('4.0', '4.0'), { extension: [A] })).toMatchObject(fine);
    });

    it('not in force: as if it were not there', async () => {
      const r = await check(one('5.0', '5.0'), { extension: [A] });
      expect(r.issues).toEqual(['fs1103/error extension.0']);
      expect(r.list[0]).toMatchObject({ expected: [], got: ['Thing'] });
    });

    it('only the contexts in force are listed', async () => {
      const r = await check(one('5.0', '5.0', [el('Thing.name')]), { extension: [A] });
      expect(r.list[0]?.expected).toEqual(['element Thing.name']);
    });

    it('a version that is not known: the context is not judged', async () => {
      expect(await check(one('5.0', '5.0'), { extension: [A] }, { version: null })).toMatchObject(
        notJudged,
      );
    });

    it('… unless a context without a range allows the element', async () => {
      const r = await check(
        one('5.0', '5.0', [el('Element')]),
        { extension: [A] },
        { version: null },
      );
      expect(r).toMatchObject(fine);
    });
  });
});

describe('validate: a cross-version extension', () => {
  const XVER = 'http://hl7.org/fhir/5.0/StructureDefinition/extension-Thing.x';
  const use = ext(XVER);

  it('the three findings are warnings', async () => {
    const place = await check([def(XVER, { context: [el('Thing.name')] })], { extension: [use] });
    expect(place.issues).toEqual(['fs1103/warning extension.0']);
    expect(place.valid).toBe(true);
    expect(place.outcome).toEqual(['warning structure']);

    const invariant = await check(
      [def(XVER, { context: [el('Thing')], contextInvariant: ['f'] })],
      { extension: [use] },
      { fhirpath: () => [false] },
    );
    expect(invariant.issues).toEqual(['fs1104/warning extension.0']);

    const version = await check([def(XVER, { context: [el('Thing')], startFhirVersion: '5.0' })], {
      extension: [use],
    });
    expect(version.issues).toEqual(['fs1105/warning extension.0']);
    expect(version.outcome).toEqual(['warning business-rule']);
  });

  it('the key of the rule is the url as written', async () => {
    const r = await check([def(XVER, { context: [el('Thing.name')] })], { extension: [use] });
    expect(r.list[0]?.rule).toEqual({ rule: 'extension', key: XVER });
  });
});

describe('validate: settings of the rule `extension`', () => {
  const data = { extension: [A] };

  it('skipped as a whole: nothing is checked, and the result says so', async () => {
    const r = await check(on('Thing.name'), data, { settings: { skip: [{ rule: 'extension' }] } });
    expect(r.issues).toEqual([]);
    expect(r.valid).toBe(true);
    expect(r.notChecked).toEqual([{ rule: 'extension', key: `${X}a`, count: 1 }]);
  });

  it('skipped by the url of the extension', async () => {
    const mine = { skip: [{ rule: 'extension' as const, key: `${X}a` }] };
    expect((await check(on('Thing.name'), data, { settings: mine })).issues).toEqual([]);
    const other = { skip: [{ rule: 'extension' as const, key: `${X}b` }] };
    expect((await check(on('Thing.name'), data, { settings: other })).issues).toEqual([
      'fs1103/error extension.0',
    ]);
  });

  it('severity changes the level', async () => {
    const settings = { severity: [{ rule: 'extension' as const, level: 'warning' as const }] };
    const r = await check(on('Thing.name'), data, { settings });
    expect(r.issues).toEqual(['fs1103/warning extension.0']);
    expect(r.valid).toBe(true);
  });

  it('interfaces: a context that names one is not judged; the list is a setting', async () => {
    const used = { extension: [A] };
    // Not in the list: the type is one the registry has, and the element is not of it.
    const strict = await check(on('MetadataResource'), used, { settings: { interfaces: [] } });
    expect(strict.issues).toEqual(['fs1103/error extension.0']);
    expect(strict.notChecked).toEqual([]);
    // A name of one's own: an interface the code has never heard of.
    const own = { settings: { interfaces: ['Name'] } };
    expect(await check(on('Name'), used, own)).toMatchObject(notJudged);
    expect((await check(on('Name'), used)).issues).toEqual(['fs1103/error extension.0']);
    // The list given replaces the default one: MetadataResource is judged again.
    expect((await check(on('MetadataResource'), used, own)).issues).toEqual([
      'fs1103/error extension.0',
    ]);
  });

  it('freeExtensionPlaces: any extension may stand there; the list is a setting', async () => {
    const onPattern = { el: { patternName: { extension: [A] } } };
    expect((await check(on('Thing.name'), onPattern)).issues).toEqual([]);
    const none = await check(on('Thing.name'), onPattern, {
      settings: { freeExtensionPlaces: [] },
    });
    expect(none.issues).toEqual(['fs1103/error el.patternName.extension.0']);
    // A place of one's own, written as a context writes it — without [x].
    const onPart = { part: [{ extension: [A] }] };
    expect((await check(on('Thing.name'), onPart)).issues).toEqual([
      'fs1103/error part.0.extension.0',
    ]);
    const mine = { settings: { freeExtensionPlaces: ['Thing.part'] } };
    expect((await check(on('Thing.name'), onPart, mine)).issues).toEqual([]);
    expect((await check(on('Thing.name'), onPattern, mine)).issues).toEqual([
      'fs1103/error el.patternName.extension.0',
    ]);
  });

  it('a list that is not a list of names is an error of the settings, not an empty list', async () => {
    const wrong = async (settings: Record<string, unknown>) =>
      check(on('Thing.name'), {}, { settings: settings as never }).then(
        () => 'accepted',
        (e) => String((e as Error).message),
      );
    expect(await wrong({ interfaces: 'CanonicalResource' })).toContain('interfaces must be a list');
    expect(await wrong({ interfaces: [''] })).toContain('interfaces[0] must be a non-empty string');
    expect(await wrong({ freeExtensionPlaces: [1] })).toContain('freeExtensionPlaces[0]');
    expect(await wrong({ freeExtensionPlaces: ['ElementDefinition.pattern[x]'] })).toContain(
      'without [x]',
    );
    expect(await wrong({ freePlaces: [] })).not.toBe('accepted');
  });

  it('extensionContexts: the contexts the configuration adds apply, and [] takes them away', async () => {
    const url = `${H}structuredefinition-normative-version`;
    const definitions = [def(url, { context: [el('Thing.part')] })];
    const used = { extension: [ext(url, { valueString: 'x' })] };
    expect((await check(definitions, used)).issues).toEqual([]);
    const none = await check(definitions, used, { settings: { extensionContexts: [] } });
    expect(none.issues).toEqual(['fs1103/error extension.0']);
  });

  it('… of the version finding and of the invariant too', async () => {
    const settings = { severity: [{ rule: 'extension' as const, level: 'information' as const }] };
    const version = await check(
      [def('a', { context: [el('Thing')], startFhirVersion: '5.0' })],
      data,
      {
        settings,
      },
    );
    expect(version.issues).toEqual(['fs1105/information extension.0']);
    const invariant = await check(
      [def('a', { context: [el('Thing')], contextInvariant: ['f'] })],
      data,
      { settings, fhirpath: () => [false] },
    );
    expect(invariant.issues).toEqual(['fs1104/information extension.0']);
  });
});

// ─── validate: R4, compared with the Java validator ─────────────────────────────
//
// Twenty definitions, each used at fifteen places. The table below is what the HL7 Java
// validator 7.0.10 reports for the 300 resources (run with `-version 4.0 -tx n/a`): it
// names the places where a definition gives anything but "not allowed here".

const T = 'http://t/StructureDefinition/';
const div = { status: 'generated', div: '<div xmlns="http://www.w3.org/1999/xhtml">t</div>' };
type Use = { url: string; valueString: string };
const patient = (more: Record<string, unknown>) => ({
  resourceType: 'Patient',
  id: 'p',
  text: div,
  ...more,
});
const observation = (more: Record<string, unknown>) => ({
  resourceType: 'Observation',
  id: 'o',
  text: div,
  status: 'final',
  code: { text: 'c' },
  ...more,
});

const PLACES: Record<string, (e: Use) => unknown> = {
  root: (e) => patient({ extension: [e] }),
  rootact: (e) => patient({ active: true, extension: [e] }),
  name: (e) => patient({ name: [{ family: 'F', extension: [e] }] }),
  family: (e) => patient({ name: [{ family: 'F', _family: { extension: [e] } }] }),
  given: (e) => patient({ name: [{ given: ['G'], _given: [{ extension: [e] }] }] }),
  home: (e) => patient({ address: [{ use: 'home', city: 'C', extension: [e] }] }),
  work: (e) => patient({ address: [{ use: 'work', city: 'C', extension: [e] }] }),
  text: (e) => patient({ text: { ...div, extension: [e] } }),
  active: (e) => patient({ active: true, _active: { extension: [e] } }),
  contained: (e) =>
    observation({
      contained: [{ resourceType: 'Patient', id: 'c', extension: [e] }],
      subject: { reference: '#c' },
    }),
  onvalue: (e) =>
    patient({
      extension: [{ url: `${T}element`, valueString: 'x', _valueString: { extension: [e] } }],
    }),
  obs: (e) => observation({ extension: [e] }),
  vq: (e) => observation({ valueQuantity: { value: 1, extension: [e] } }),
  vs: (e) => observation({ valueString: 's', _valueString: { extension: [e] } }),
  entry: (e) => ({
    resourceType: 'Bundle',
    id: 'b',
    type: 'collection',
    entry: [{ fullUrl: 'http://s.org/Patient/p', resource: patient({ extension: [e] }) }],
  }),
};

const element = (expression: string) => ({ type: 'element', expression });
const DEFINITIONS: Record<string, Record<string, unknown>> = {
  patient: { context: [element('Patient')] },
  name: { context: [element('Patient.name')] },
  hn: { context: [element('HumanName')] },
  family: { context: [element('HumanName.family')] },
  string: { context: [element('string')] },
  element: { context: [element('Element')] },
  resource: { context: [element('Resource')] },
  drtext: { context: [element('DomainResource.text')] },
  dr: { context: [element('DomainResource')] },
  choice: { context: [element('Observation.value[x]')] },
  quantity: { context: [element('Quantity')] },
  two: { context: [element('Patient.address'), element('Observation')] },
  onext: { context: [{ type: 'extension', expression: `${T}element` }] },
  fp: { context: [{ type: 'fhirpath', expression: "Patient.address.where(use = 'home')" }] },
  inv: { context: [element('Patient')], contextInvariant: ['active.not()'] },
  invall: { context: [element('Element')], contextInvariant: ['%resource.is(Patient)'] },
  ver: { context: [element('Patient')], extension: [range('4.3', '5.0')] },
  verok: { context: [element('Patient')], extension: [range('4.0', '4.3')] },
  ctxver: {
    context: [{ ...element('Patient'), extension: [range('5.0', '5.0')] }, element('Observation')],
  },
  ctxverok: {
    context: [{ ...element('Patient'), extension: [range('4.0', '4.0')] }, element('Observation')],
  },
};

const ALL = Object.keys(PLACES);
const onResources = ['root', 'rootact', 'contained', 'entry'];
// definition → finding → places; a place not listed is 'fs1103'.
const JAVA: Record<string, Record<string, string[]>> = {
  patient: { ok: onResources },
  name: { ok: ['name'] },
  hn: { ok: ['name'] },
  family: { ok: ['family'] },
  string: { ok: ['family', 'given', 'onvalue', 'vs'] },
  element: { ok: ALL },
  resource: { ok: [...onResources, 'obs'] },
  drtext: { ok: ['text'] },
  dr: { ok: [...onResources, 'obs'] },
  choice: { ok: ['vq', 'vs'] },
  quantity: { ok: ['vq'] },
  two: { ok: ['home', 'work', 'obs'] },
  onext: { ok: ['onvalue'] },
  fp: { ok: ['home'] },
  // Neither a Patient without `active` nor an active one satisfies `active.not()`.
  inv: { fs1104: onResources },
  // On a primitive element the invariant is not judged (Java reports `vs`, passes the
  // other four).
  invall: {
    ok: ['root', 'rootact', 'name', 'home', 'work', 'text', 'contained', 'entry'],
    fs1104: ['obs', 'vq'],
    'not judged': ['family', 'given', 'active', 'onvalue', 'vs'],
  },
  ver: { fs1105: onResources, 'fs1105 fs1103': ALL.filter((p) => !onResources.includes(p)) },
  verok: { ok: onResources },
  ctxver: { ok: ['obs'] },
  ctxverok: { ok: [...onResources, 'obs'] },
};

describe.skipIf(!packageAvailable('hl7.fhir.r4.core'))(
  'validate: R4, the findings of the Java validator',
  () => {
    // The core package and the twenty definitions, as StructureDefinitions.
    const registry = () =>
      packageContext(
        ['hl7.fhir.r4.core'],
        Object.entries(DEFINITIONS).map(([id, more]) => definition(id, more)),
      );

    for (const id of Object.keys(DEFINITIONS)) {
      it(`${id}: at the fifteen places`, async () => {
        const ctx = await registry();
        const found: Record<string, string[]> = {};
        for (const [place, build] of Object.entries(PLACES)) {
          const result = await validate(ctx, build({ url: `${T}${id}`, valueString: 'v' }));
          const codes = result.issues.filter((i) => /^fs110[345]$/.test(i.code)).map((i) => i.code);
          const unjudged = (result.notChecked ?? []).some((n) => n.rule === 'extension');
          const finding = codes.length > 0 ? codes.join(' ') : unjudged ? 'not judged' : 'ok';
          if (finding === 'fs1103') continue;
          found[finding] = [...(found[finding] ?? []), place];
        }
        const expected: Record<string, string[]> = {};
        for (const [finding, places] of Object.entries(JAVA[id] ?? {})) {
          expected[finding] = ALL.filter((p) => places.includes(p));
        }
        expect(found).toEqual(expected);
      });
    }

    it('the path of an issue inside a Bundle entry and a contained resource', async () => {
      const ctx = await registry();
      const use = { url: `${T}name`, valueString: 'v' };
      const paths = async (data: unknown) =>
        (await validate(ctx, data)).issues
          .filter((i) => i.code === 'fs1103')
          .map((i) => i.path.join('.'));
      expect(await paths(PLACES.entry?.(use))).toEqual(['entry.0.resource.extension.0']);
      expect(await paths(PLACES.contained?.(use))).toEqual(['contained.0.extension.0']);
    });

    it('what the element is, in R4 words', async () => {
      const ctx = await registry();
      const result = await validate(ctx, PLACES.vq?.({ url: `${T}patient`, valueString: 'v' }));
      const issue = result.issues.find((i) => i.code === 'fs1103');
      expect(issue?.expected).toEqual(['element Patient']);
      expect(issue?.got).toEqual([
        'Element',
        'Observation.value',
        'Observation.valueQuantity',
        'Quantity',
      ]);
    });
  },
);
