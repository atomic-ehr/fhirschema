import { describe, expect, it } from 'bun:test';
import { additionalBindings, bindingToFhir, bindingToSchema } from '../../src/converter/binding';
import {
  type Deferred,
  type DeferredEngines,
  resolveDeferred,
  type ValidateSettings,
  validate,
} from '../../src/index';
import { CORE, sd, testContext } from '../support/sd';

// `ElementDefinition.binding.additional`: further value sets of an element. The ones whose
// purpose is a rule for an instance — required, maximum, extensible, preferred — and that
// name no usage context are asked beside the main binding. DESIGN.md §5.23.

const U = CORE;
const THING = `${U}Thing`;
const ONE = 'urn:profile:one';
const TWO = 'urn:profile:two';
const THREE = 'urn:profile:three';
const SAMPLES = 'urn:vs:samples';
const R5 =
  'http://hl7.org/fhir/5.0/StructureDefinition/extension-ElementDefinition.binding.additional';

const MAX = 'http://hl7.org/fhir/StructureDefinition/elementdefinition-maxValueSet';
const TOOLS = 'http://hl7.org/fhir/tools/StructureDefinition/additional-binding';

const example = { strength: 'example', valueSet: SAMPLES };
const entry = (purpose: unknown, valueSet?: string, more: Record<string, unknown> = {}) => ({
  purpose,
  ...(valueSet ? { valueSet } : {}),
  ...more,
});
// An element with a main binding (an example one unless given) and additional bindings.
const field = (additional: unknown[], main: Record<string, unknown> = example, type = 'code') => ({
  min: 0,
  max: '1',
  type: [{ code: type }],
  binding: { ...main, additional },
});
const t = (code: string) => ({ min: 0, max: '1', type: [{ code }] });
const USAGE = [{ code: { system: 'urn:ctx', code: 'where' }, valueCodeableConcept: { text: 'x' } }];
const crossVersion = (purpose: string, valueSet: string, more: unknown[] = []) => ({
  url: R5,
  extension: [
    { url: 'purpose', valueCode: purpose },
    { url: 'valueSet', valueCanonical: valueSet },
    ...more,
  ],
});

const DEFINITIONS = [
  sd({ type: 'Resource', url: `${U}Resource` }, { 'Resource.id': t('id') } as never),
  sd({ type: 'Coding', url: `${U}Coding`, kind: 'complex-type' }, {
    'Coding.system': t('uri'),
    'Coding.code': t('code'),
  } as never),
  sd({ type: 'CodeableConcept', url: `${U}CodeableConcept`, kind: 'complex-type' }, {
    'CodeableConcept.coding': { min: 0, max: '*', type: [{ code: 'Coding' }] },
    'CodeableConcept.text': t('string'),
  } as never),
  sd({ type: 'Thing', url: THING, base: `${U}Resource` }, {
    'Thing.req': field([entry('required', 'urn:vs:letters')]),
    'Thing.max': field([entry('maximum', 'urn:vs:letters')], {
      strength: 'extensible',
      valueSet: 'urn:vs:states',
    }),
    'Thing.maxpref': field([entry('maximum', 'urn:vs:letters')], {
      strength: 'preferred',
      valueSet: 'urn:vs:states',
    }),
    'Thing.ext': field([entry('extensible', 'urn:vs:letters')]),
    'Thing.pref': field([entry('preferred', 'urn:vs:letters')]),
    'Thing.silent': field(
      [
        'minimum',
        'candidate',
        'current',
        'ui',
        'starter',
        'component',
        'other',
        'toString',
        'constructor',
      ].map((purpose) => entry(purpose, 'urn:vs:letters')),
    ),
    'Thing.broken': field([
      entry('required'),
      entry(7, 'urn:vs:letters'),
      entry(['required'], 'urn:vs:letters'),
    ]),
    'Thing.both': field([entry('required', 'urn:vs:states')], {
      strength: 'required',
      valueSet: 'urn:vs:letters',
    }),
    'Thing.bare': field([entry('required', 'urn:vs:letters')], { strength: 'example' }),
    'Thing.scoped': field([entry('required', 'urn:vs:letters', { usage: USAGE })]),
    'Thing.unscoped': field([entry('required', 'urn:vs:letters', { usage: [] })]),
    'Thing.coded': field([entry('required', 'urn:vs:codings')], example, 'Coding'),
    'Thing.held': field(
      [entry('required', 'urn:vs:states')],
      { strength: 'required', valueSet: 'urn:vs:codings' },
      'Coding',
    ),
    'Thing.keyed': field([entry('required', 'urn:vs:letters', { key: 'k' })]),
    'Thing.unkeyed': field([entry('required', 'urn:vs:letters')]),
    'Thing.rekeyed': field([entry('required', 'urn:vs:letters', { key: 'k' })]),
    'Thing.tags': { ...field([entry('required', 'urn:vs:letters', { key: 'k' })]), max: '*' },
    'Thing.written': {
      ...t('code'),
      binding: { ...example, extension: [crossVersion('required', 'urn:vs:letters')] },
    },
    // The same three ways to write an entry, each with an `id` — which keeps the extension
    // an extension in the schema.
    'Thing.maxid': {
      ...t('code'),
      binding: {
        strength: 'preferred',
        valueSet: 'urn:vs:states',
        extension: [{ url: MAX, valueCanonical: 'urn:vs:letters', id: 'ab' }],
      },
    },
    'Thing.writtenid': {
      ...t('code'),
      binding: {
        ...example,
        extension: [{ ...crossVersion('required', 'urn:vs:letters'), id: 'ab' }],
      },
    },
    'Thing.toolsid': {
      ...t('code'),
      binding: {
        ...example,
        extension: [{ ...crossVersion('required', 'urn:vs:letters'), url: TOOLS, id: 'ab' }],
      },
    },
    'Thing.partid': {
      ...t('code'),
      binding: {
        ...example,
        extension: [
          {
            url: R5,
            extension: [
              { url: 'purpose', valueCode: 'required', id: 'p' },
              { url: 'valueSet', valueCanonical: 'urn:vs:letters', id: 'v' },
            ],
          },
        ],
      },
    },
    // Concepts: a main binding of each strength, and additional ones over an example.
    'Thing.cc': field([], { strength: 'required', valueSet: 'urn:vs:letters' }, 'CodeableConcept'),
    'Thing.ccext': field(
      [],
      { strength: 'extensible', valueSet: 'urn:vs:letters' },
      'CodeableConcept',
    ),
    'Thing.ccpref': field(
      [],
      { strength: 'preferred', valueSet: 'urn:vs:letters' },
      'CodeableConcept',
    ),
    'Thing.ccadd': field([entry('required', 'urn:vs:letters')], example, 'CodeableConcept'),
    'Thing.ccmax': field(
      [entry('maximum', 'urn:vs:letters')],
      { strength: 'extensible', valueSet: 'urn:vs:states' },
      'CodeableConcept',
    ),
    'Thing.ccaddext': field([entry('extensible', 'urn:vs:letters')], example, 'CodeableConcept'),
    'Thing.ccboth': field(
      [entry('extensible', 'urn:vs:states')],
      { strength: 'required', valueSet: 'urn:vs:letters' },
      'CodeableConcept',
    ),
    'Thing.unread': {
      ...t('code'),
      binding: {
        ...example,
        extension: [
          crossVersion('required', 'urn:vs:letters', [{ url: 'colour', valueString: 'red' }]),
        ],
      },
    },
  } as never),
  sd({ type: 'Thing', url: ONE, base: THING }, {
    'Thing.keyed': field([entry('required', 'urn:vs:states', { key: 'k' })]),
    'Thing.unkeyed': field([entry('required', 'urn:vs:states')]),
    'Thing.rekeyed': field([entry('required', 'urn:vs:states', { key: 'm' })]),
  } as never),
  sd({ type: 'Thing', url: TWO, base: THING }, {
    'Thing.keyed': field([entry('required', 'urn:vs:moods', { key: 'k' })]),
  } as never),
  // A slice of `tags` — the items that are `x` — states the entry `k` again.
  sd({ type: 'Thing', url: THREE, base: THING }, {
    'Thing.tags': { slicing: { discriminator: [{ type: 'value', path: '$this' }], rules: 'open' } },
    'Thing.tags:first': {
      path: 'Thing.tags',
      sliceName: 'first',
      fixedCode: 'x',
      binding: { ...example, additional: [entry('required', 'urn:vs:states', { key: 'k' })] },
    },
  } as never),
];

const IN: Record<string, string[]> = {
  'urn:vs:letters': ['a', 'b'],
  'urn:vs:states': ['CA'],
  'urn:vs:moods': ['calm'],
};
type Engines = Pick<DeferredEngines, 'terminology'>;
// An engine that records what it is asked: a value set, or `system` for a question about
// the code system of a Coding (which it leaves unanswered).
function engine() {
  const asked: string[] = [];
  const options: Engines = {
    terminology: {
      validateCode(valueSet, value) {
        asked.push(`${valueSet ?? 'system'} ${JSON.stringify(value)}`);
        if (valueSet === undefined) return 'unknown';
        return IN[valueSet]?.includes(String(value)) ? 'in' : 'not-in';
      },
    },
  };
  return { asked, options };
}
const what = (deferred: Deferred[] | undefined) =>
  (deferred ?? []).map((d) =>
    d.type === 'terminology'
      ? `${d.path.join('.')} in ${d.valueSet} (${d.strength})`
      : `${d.path.join('.')} ${d.type}`,
  );
const brief = (r: { issues: Array<{ code: string; severity?: string; path: unknown[] }> }) =>
  r.issues.map((i) => `${i.code} ${i.severity} ${i.path.join('.')}`);
const thing = (more: Record<string, unknown>) => ({ resourceType: 'Thing', ...more });
const check = async (
  data: unknown,
  engines: Engines = {},
  settings?: ValidateSettings,
  profiles?: string[],
) => {
  const ctx = await testContext(DEFINITIONS, {
    fhirpath: false,
    ...engines,
    ...(settings ? { settings } : {}),
  });
  const result = await validate(ctx, data, profiles ? { profiles } : {});
  return engines.terminology ? resolveDeferred(ctx, result) : result;
};

describe('an additional binding is asked beside the main one', () => {
  // FHIR: the maximum value set is "for use when the binding strength is 'extensible' or
  // 'preferred'". The Java validator checks it under an extensible binding only.
  it('a maximum value set is a required binding over a preferred main binding too', async () => {
    const data = thing({ maxpref: 'x' });
    expect(what((await check(data)).deferred)).toEqual([
      'maxpref in urn:vs:states (preferred)',
      'maxpref in urn:vs:letters (required)',
    ]);
    expect(brief(await check(data, engine().options))).toEqual([
      'fs502 information maxpref',
      'fs501 error maxpref',
    ]);
    expect(brief(await check(thing({ maxpref: 'a' }), engine().options))).toEqual([
      'fs502 information maxpref',
    ]);
  });

  it('required and maximum are required bindings; extensible and preferred keep their strength', async () => {
    const data = thing({ req: 'x', max: 'x', ext: 'x', pref: 'x' });
    expect(what((await check(data)).deferred)).toEqual([
      'req in urn:vs:letters (required)',
      'max in urn:vs:states (extensible)',
      'max in urn:vs:letters (required)',
      'ext in urn:vs:letters (extensible)',
      'pref in urn:vs:letters (preferred)',
    ]);
    const r = await check(data, engine().options);
    // The same codes and levels as a main binding of that strength (deferred-checks.test.ts).
    expect(brief(r)).toEqual([
      'fs501 error req',
      'fs503 warning max',
      'fs501 error max',
      'fs503 warning ext',
      'fs502 information pref',
    ]);
    expect(r.issues[0]).toMatchObject({
      expected: 'urn:vs:letters',
      got: 'x',
      rule: { rule: 'binding', schema: THING, path: 'req' },
    });
  });

  it('a code of the value set passes', async () => {
    const e = engine();
    const r = await check(thing({ req: 'a', ext: 'b' }), e.options);
    expect(brief(r)).toEqual([]);
    expect(e.asked).toEqual(['urn:vs:letters "a"', 'urn:vs:letters "b"']);
  });

  it('the main binding and the additional one are two questions', async () => {
    const e = engine();
    // `a` is a letter and not a state: the main binding passes, the additional one does not.
    const r = await check(thing({ both: 'a' }), e.options);
    expect(e.asked).toEqual(['urn:vs:letters "a"', 'urn:vs:states "a"']);
    expect(brief(r)).toEqual(['fs501 error both']);
    expect(r.issues[0]).toMatchObject({ expected: 'urn:vs:states' });
  });

  it('a main binding without a value set does not hide the additional one', async () => {
    expect(what((await check(thing({ bare: 'x' }))).deferred)).toEqual([
      'bare in urn:vs:letters (required)',
    ]);
  });

  it('a purpose that is no rule for an instance is not asked', async () => {
    expect(what((await check(thing({ silent: 'x' }))).deferred)).toEqual([]);
  });

  it('an entry without a value set, or with a purpose that is not a code, is not asked', async () => {
    expect(what((await check(thing({ broken: 'x' }))).deferred)).toEqual([]);
  });

  it('a value the settings except from a value set is not asked of it here either', async () => {
    const bindingExceptions = [
      { valueSet: 'urn:vs:letters', type: 'Thing', path: 'req', values: ['x'] },
    ];
    const r = await check(thing({ req: 'x', pref: 'x' }), {}, { bindingExceptions });
    expect(what(r.deferred)).toEqual(['pref in urn:vs:letters (preferred)']);
    const other = await check(thing({ req: 'y' }), {}, { bindingExceptions });
    expect(what(other.deferred)).toEqual(['req in urn:vs:letters (required)']);
  });

  it('a binding for a usage context is not asked; an empty `usage` names no context', async () => {
    expect(what((await check(thing({ scoped: 'x', unscoped: 'x' }))).deferred)).toEqual([
      'unscoped in urn:vs:letters (required)',
    ]);
  });
});

describe('an additional binding alone does not make the value a bound one', () => {
  const coding = { system: 'urn:cs', code: 'c' };

  it('a Coding under it is still asked about its own code system', async () => {
    const e = engine();
    const r = await check(thing({ coded: coding }), e.options);
    expect(e.asked).toEqual([
      `urn:vs:codings ${JSON.stringify(coding)}`,
      `system ${JSON.stringify(coding)}`,
    ]);
    expect(brief(r)).toEqual(['fs501 error coded']);
  });

  it('under a main binding the Coding is judged by the bindings only', async () => {
    const e = engine();
    await check(thing({ held: coding }), e.options);
    expect(e.asked).toEqual([
      `urn:vs:codings ${JSON.stringify(coding)}`,
      `urn:vs:states ${JSON.stringify(coding)}`,
    ]);
  });
});

describe('skip, severity and the version manifest reach an additional binding', () => {
  it('the rule `binding` of the element, skipped, takes both bindings with it', async () => {
    const skipped = { rule: 'binding', schema: THING, path: 'both' } as const;
    const r = await check(thing({ both: 'x', req: 'x' }), {}, { skip: [skipped] });
    expect(what(r.deferred)).toEqual(['req in urn:vs:letters (required)']);
    expect(r.notChecked).toEqual([{ ...skipped, count: 1 }]);
  });

  it('skipped where nothing would be asked, the rule is not reported as not checked', async () => {
    const skipped = { rule: 'binding', schema: THING, path: 'silent' } as const;
    const r = await check(thing({ silent: 'x' }), {}, { skip: [skipped] });
    expect(what(r.deferred)).toEqual([]);
    expect(r.notChecked).toBeUndefined();
  });

  it('the level of `severity` travels to its finding', async () => {
    const settings: ValidateSettings = {
      severity: [{ rule: 'binding', schema: THING, path: 'req', level: 'warning' }],
    };
    expect(brief(await check(thing({ req: 'x' }), engine().options, settings))).toEqual([
      'fs501 warning req',
    ]);
  });

  it('`settings.versions` names the version of its value set', async () => {
    const r = await check(thing({ req: 'x' }), {}, { versions: ['urn:vs:letters|2.0'] });
    expect(what(r.deferred)).toEqual(['req in urn:vs:letters|2.0 (required)']);
  });
});

describe('an entry with a key, stated again by a derived profile, is replaced', () => {
  it('the entry of the profile is asked, the one of its base is not', async () => {
    const r = await check(thing({ keyed: 'x' }), {}, undefined, [ONE]);
    expect(what(r.deferred)).toEqual(['keyed in urn:vs:states (required)']);
  });

  it('without the profile the entry of the base is asked', async () => {
    expect(what((await check(thing({ keyed: 'x' }))).deferred)).toEqual([
      'keyed in urn:vs:letters (required)',
    ]);
  });

  it('entries without a key are both asked', async () => {
    const r = await check(thing({ unkeyed: 'x' }), {}, undefined, [ONE]);
    expect(what(r.deferred).sort()).toEqual([
      'unkeyed in urn:vs:letters (required)',
      'unkeyed in urn:vs:states (required)',
    ]);
  });

  it('an entry of the profile with another key is asked beside the one of its base', async () => {
    const r = await check(thing({ rekeyed: 'x' }), {}, undefined, [ONE]);
    expect(what(r.deferred).sort()).toEqual([
      'rekeyed in urn:vs:letters (required)',
      'rekeyed in urn:vs:states (required)',
    ]);
  });

  it('a slice of the profile replaces it for the items of the slice only', async () => {
    const r = await check(thing({ tags: ['x', 'y'] }), {}, undefined, [THREE]);
    expect(what(r.deferred).sort()).toEqual([
      'tags.0 in urn:vs:states (required)',
      'tags.1 in urn:vs:letters (required)',
    ]);
  });

  it('two profiles that do not derive from one another do not replace each other', async () => {
    const r = await check(thing({ keyed: 'x' }), {}, undefined, [ONE, TWO]);
    expect(what(r.deferred).sort()).toEqual([
      'keyed in urn:vs:moods (required)',
      'keyed in urn:vs:states (required)',
    ]);
  });
});

describe('the cross-version extension of R4 / R4B', () => {
  it('is read as an additional binding', async () => {
    expect(what((await check(thing({ written: 'x' }))).deferred)).toEqual([
      'written in urn:vs:letters (required)',
    ]);
  });

  // An id keeps the extension an extension in the schema; the rule it states is the same.
  it('an id on the extension, or on its parts, does not switch the check off', async () => {
    const data = thing({ maxid: 'x', writtenid: 'x', toolsid: 'x', partid: 'x' });
    expect(what((await check(data)).deferred)).toEqual([
      'maxid in urn:vs:states (preferred)',
      'maxid in urn:vs:letters (required)',
      'writtenid in urn:vs:letters (required)',
      'toolsid in urn:vs:letters (required)',
      'partid in urn:vs:letters (required)',
    ]);
  });

  it('with a part the entry does not have it is not read', async () => {
    expect(what((await check(thing({ unread: 'x' }))).deferred)).toEqual([]);
  });

  it('additionalBindings: the entries of `additional`, then the ones of the extension', () => {
    const binding = {
      strength: 'example',
      additional: [{ purpose: 'maximum', valueSet: 'urn:vs:a' }],
      extension: [
        { url: 'urn:another', valueString: 's' },
        crossVersion('required', 'urn:vs:b', [{ url: 'key', valueId: 'k' }]),
        // Not an entry: no value set.
        { url: R5, extension: [{ url: 'purpose', valueCode: 'required' }] },
        // An id beside url and extension, and on a part: read all the same.
        {
          ...crossVersion('required', 'urn:vs:c', [{ url: 'key', valueId: 'c', id: 'p' }]),
          id: 'x',
        },
        // The same parts under another url.
        { ...crossVersion('required', 'urn:vs:d'), url: 'urn:another' },
        // A max / min value set and a tools extension the converter kept for their id.
        { url: MAX, valueCanonical: 'urn:vs:e', id: 'x' },
        { url: MAX.replace('max', 'min'), valueCanonical: 'urn:vs:f', id: 'x' },
        { ...crossVersion('preferred', 'urn:vs:g'), url: TOOLS, id: 'x' },
        // Not an id: another field beside the value keeps it unread.
        { url: MAX, valueCanonical: 'urn:vs:h', _valueCanonical: { id: 'x' } },
        null,
      ],
    };
    const both = [
      { purpose: 'maximum', valueSet: 'urn:vs:a' },
      { purpose: 'required', valueSet: 'urn:vs:b', key: 'k' },
      { purpose: 'required', valueSet: 'urn:vs:c', key: 'c' },
      { purpose: 'maximum', valueSet: 'urn:vs:e' },
      { purpose: 'minimum', valueSet: 'urn:vs:f' },
      { purpose: 'preferred', valueSet: 'urn:vs:g' },
    ];
    expect(additionalBindings(binding)).toEqual(both);
    // The list of the schema is not the one that is filled.
    expect(binding.additional).toEqual([{ purpose: 'maximum', valueSet: 'urn:vs:a' }]);
    expect(additionalBindings(binding)).toEqual(both);
    // Reading takes the ids off a copy: the extensions of the schema keep theirs.
    expect(binding.extension[3]).toEqual({
      ...crossVersion('required', 'urn:vs:c', [{ url: 'key', valueId: 'c', id: 'p' }]),
      id: 'x',
    });
    expect(binding.extension[5]).toEqual({ url: MAX, valueCanonical: 'urn:vs:e', id: 'x' });
    expect(additionalBindings(undefined)).toEqual([]);
    expect(additionalBindings({ additional: 'no', extension: 'no' })).toEqual([]);
  });

  it('the converter keeps it as it was written: SD -> schema -> SD', () => {
    const binding = {
      strength: 'example' as const,
      valueSet: SAMPLES,
      extension: [crossVersion('required', 'urn:vs:letters')],
    };
    const schema = bindingToSchema(binding as never);
    expect(schema).toEqual(binding as never);
    expect(bindingToFhir(schema, '4.0.1')).toEqual(binding as never);
  });

  it('an extension with an id is kept as it was written, and is not made an entry', () => {
    const binding = {
      strength: 'preferred' as const,
      valueSet: SAMPLES,
      extension: [
        { url: MAX, valueCanonical: 'urn:vs:letters', id: 'ab' },
        { ...crossVersion('required', 'urn:vs:letters'), url: TOOLS, id: 'cd' },
      ],
    };
    const schema = bindingToSchema(binding as never);
    expect(schema).toEqual(binding as never);
    expect(bindingToFhir(schema, '4.0.1')).toEqual(binding as never);
    expect(binding.extension[0]).toEqual({ url: MAX, valueCanonical: 'urn:vs:letters', id: 'ab' });
  });
});

// "The following rules apply when required bindings are used with the CodeableConcept
// datatype: at least one Coding element SHALL be present … text … is not an acceptable
// substitute for the required code" (FHIR, terminologies). No engine is needed for that.
describe('a concept without a coding under a required binding', () => {
  const fs501 = (r: { issues: Array<{ code: string }> }) =>
    r.issues.filter((i) => i.code === 'fs501');

  it('text alone is an error at once: nothing is deferred and no engine is asked', async () => {
    const data = thing({ cc: { text: 'a' } });
    const r = await check(data);
    expect(r.issues).toMatchObject([
      {
        code: 'fs501',
        severity: 'error',
        path: ['cc'],
        rule: { rule: 'binding', schema: THING, path: 'cc' },
        schema: THING,
        expected: 'urn:vs:letters',
        got: { text: 'a' },
      },
    ]);
    expect(what(r.deferred)).toEqual([]);
    const e = engine();
    expect(brief(await check(data, e.options))).toEqual(['fs501 error cc']);
    expect(e.asked).toEqual([]);
  });

  it('an empty concept, an empty list of codings and `coding: null` are the same', async () => {
    for (const cc of [{}, { coding: [] }, { coding: null }]) {
      const r = await check(thing({ cc }));
      expect(fs501(r)).toMatchObject([{ path: ['cc'], expected: 'urn:vs:letters' }]);
      expect(what(r.deferred)).toEqual([]);
    }
  });

  it('a concept with a coding is asked as before', async () => {
    const data = thing({ cc: { coding: [{ system: 'urn:s', code: 'a' }], text: 'a' } });
    const r = await check(data);
    expect(fs501(r)).toEqual([]);
    expect(what(r.deferred)).toEqual(['cc in urn:vs:letters (required)', 'cc.coding.0 code']);
  });

  it('a value of another shape is asked as before: its shape is a finding of its own', async () => {
    for (const cc of ['a', { coding: { system: 'urn:s', code: 'a' } }]) {
      const r = await check(thing({ cc }));
      expect(fs501(r)).toEqual([]);
      expect(what(r.deferred)).toContain('cc in urn:vs:letters (required)');
    }
  });

  it('an extensible or a preferred binding is asked as before', async () => {
    const r = await check(thing({ ccext: { text: 'a' }, ccpref: { text: 'a' } }));
    expect(r.issues).toEqual([]);
    expect(what(r.deferred)).toEqual([
      'ccext in urn:vs:letters (extensible)',
      'ccpref in urn:vs:letters (preferred)',
    ]);
  });

  it('a code and a Coding are asked as before: the rule is of the concept', async () => {
    const r = await check(thing({ both: 'x', held: { system: 'urn:s' } }));
    expect(r.issues).toEqual([]);
    expect(what(r.deferred)).toEqual([
      'both in urn:vs:letters (required)',
      'both in urn:vs:states (required)',
      'held in urn:vs:codings (required)',
      'held in urn:vs:states (required)',
    ]);
  });

  it('an additional binding that is a required one says the same', async () => {
    const r = await check(thing({ ccadd: { text: 'a' }, ccmax: { text: 'a' } }));
    expect(r.issues).toMatchObject([
      { code: 'fs501', path: ['ccadd'], expected: 'urn:vs:letters' },
      { code: 'fs501', path: ['ccmax'], expected: 'urn:vs:letters' },
    ]);
    // The extensible main binding of `ccmax` is still asked.
    expect(what(r.deferred)).toEqual(['ccmax in urn:vs:states (extensible)']);
  });

  it('the bindings of the element that come after the failed one are still asked', async () => {
    const r = await check(thing({ ccboth: { text: 'a' } }));
    expect(r.issues).toMatchObject([
      { code: 'fs501', path: ['ccboth'], expected: 'urn:vs:letters' },
    ]);
    expect(what(r.deferred)).toEqual(['ccboth in urn:vs:states (extensible)']);
  });

  it('an additional binding that is an extensible one is asked', async () => {
    const r = await check(thing({ ccaddext: { text: 'a' } }));
    expect(r.issues).toEqual([]);
    expect(what(r.deferred)).toEqual(['ccaddext in urn:vs:letters (extensible)']);
  });

  it('skip, severity and the version manifest reach it', async () => {
    const data = thing({ cc: { text: 'a' } });
    const address = { rule: 'binding', schema: THING, path: 'cc' } as const;
    const skipped = await check(data, {}, { skip: [address] });
    expect(skipped.issues).toEqual([]);
    expect(skipped.notChecked).toEqual([{ ...address, count: 1 }]);
    const quiet = await check(data, {}, { severity: [{ ...address, level: 'warning' }] });
    expect(brief(quiet)).toEqual(['fs501 warning cc']);
    const pinned = await check(data, {}, { versions: ['urn:vs:letters|2.0'] });
    expect(pinned.issues).toMatchObject([{ expected: 'urn:vs:letters|2.0' }]);
  });
});
