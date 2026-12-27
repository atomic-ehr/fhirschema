import { describe, expect, it } from 'bun:test';
import type { StructureDefinition } from '../../src/converter/types';
import {
  createTerminology,
  DEFAULT_TERMINOLOGY_MESSAGE_IDS,
  type DeferredEngines,
  readValidateCode,
  resolveDeferred,
  type TerminologyResult,
  type TerminologyServer,
  TX_ISSUE_TYPE_SYSTEM,
  terminologyKey,
  type ValidateSettings,
  validate,
  validateCodeParameters,
} from '../../src/index';
import { CORE, sd, testContext } from '../support/sd';

// A Coding no binding judges — none, or an example one — is checked against its own code
// system, as the Java validator does (checkCodedElement → CodeSystem/$validate-code): the
// code is there (fs505), the display is one the system has for it (fs504). DESIGN.md §5.21.

const U = 'http://example.org/StructureDefinition/';
const LOINC = 'http://loinc.org';
const t = (code: string, max = '1') => ({ min: 0, max, type: [{ code }] });
const complex = (type: string, rows: Record<string, ReturnType<typeof t>>) =>
  sd({ type, url: `${CORE}${type}`, kind: 'complex-type' }, rows);
const Thing = sd(
  { type: 'Thing', url: `${U}Thing`, derivation: 'specialization' },
  {
    'Thing.id': t('id'),
    'Thing.contained': t('Resource', '*'),
    'Thing.coded': t('Coding'),
    'Thing.sample': {
      ...t('Coding'),
      binding: { strength: 'example', valueSet: 'urn:vs:samples' },
    },
    'Thing.bound': {
      ...t('Coding'),
      binding: { strength: 'required', valueSet: 'urn:vs:letters' },
    },
    'Thing.wide': {
      ...t('Coding'),
      binding: { strength: 'extensible', valueSet: 'urn:vs:letters' },
    },
    'Thing.concept': t('CodeableConcept'),
    'Thing.boundConcept': {
      ...t('CodeableConcept'),
      binding: { strength: 'preferred', valueSet: 'urn:vs:letters' },
    },
    'Thing.otherConcept': {
      ...t('CodeableConcept'),
      binding: { strength: 'required', valueSet: 'urn:vs:states' },
    },
    'Thing.codings': t('Coding', '*'),
    'Thing.amount': t('Quantity'),
    'Thing.age': t('Age'),
    'Thing.boundAmount': {
      ...t('Quantity'),
      binding: { strength: 'required', valueSet: 'urn:vs:units' },
    },
    'Thing.tagged': t('Tagged'),
    'Thing.boundCodings': {
      ...t('Coding', '*'),
      binding: { strength: 'required', valueSet: 'urn:vs:letters' },
    },
    'Thing.boundHolder': {
      ...t('Holder'),
      binding: { strength: 'required', valueSet: 'urn:vs:letters' },
    },
  },
);
const UCUM = 'http://unitsofmeasure.org';
const TYPES: StructureDefinition[] = [
  Thing,
  sd({ type: 'Resource', url: `${CORE}Resource` }, { 'Resource.id': t('id') }),
  // A resource found by its `resourceType`, to be contained in a Thing.
  sd(
    { type: 'Inner', url: `${CORE}Inner`, base: 'Resource' },
    {
      'Inner.boundConcept': {
        ...t('CodeableConcept'),
        binding: { strength: 'preferred', valueSet: 'urn:vs:letters' },
      },
    },
  ),
  complex('Quantity', {
    'Quantity.value': t('decimal'),
    'Quantity.unit': t('string'),
    'Quantity.system': t('uri'),
    'Quantity.code': t('code'),
  }),
  // A type of its own, based on Quantity, as Age, Duration, Count and Distance are.
  sd({ type: 'Age', url: `${CORE}Age`, kind: 'complex-type', base: 'Quantity' }),
  // Has a system and a code, and is neither a Coding nor a Quantity.
  complex('Tagged', {
    'Tagged.system': t('uri'),
    'Tagged.code': t('code'),
  }),
  // Holds Codings in a list that is not the `coding` of a CodeableConcept.
  complex('Holder', {
    'Holder.items': t('Coding', '*'),
  }),
  complex('Coding', {
    'Coding.system': t('uri'),
    'Coding.version': t('string'),
    'Coding.code': t('code'),
    'Coding.display': t('string'),
  }),
  complex('CodeableConcept', {
    'CodeableConcept.coding': t('Coding', '*'),
    'CodeableConcept.text': t('string'),
  }),
];

// Validates as Thing (and the profiles); with engines, the deferred checks are answered.
const check = async (
  data: unknown,
  options: {
    settings?: ValidateSettings;
    profiles?: StructureDefinition[];
    types?: StructureDefinition[];
  } & Partial<Pick<DeferredEngines, 'terminology'>> = {},
  answer = true,
) => {
  const { profiles = [], settings, terminology, types = TYPES } = options;
  const ctx = await testContext([...types, ...profiles], {
    fhirpath: false,
    ...(settings ? { settings } : {}),
    ...(terminology ? { terminology } : {}),
  });
  const r = await validate(ctx, data, { profiles: [Thing.url, ...profiles.map((p) => p.url)] });
  return answer ? resolveDeferred(ctx, r) : r;
};

const thing = (more: Record<string, unknown>) => ({ resourceType: 'Thing', ...more });
const height = (display?: string) => ({
  system: LOINC,
  code: '8302-2',
  ...(display === undefined ? {} : { display }),
});

const collect = async (data: unknown, settings?: ValidateSettings) => {
  const r = await check(data, { settings }, false);
  return {
    asked: (r.deferred ?? []).map((d) =>
      d.type === 'code'
        ? `code ${d.path.join('.')} ${d.value.system}|${d.value.code}${d.value.display === undefined ? '' : ` '${d.value.display}'`}${d.severity ? ` ${d.severity}` : ''}${d.within ? ` within ${d.within.join('.')}` : ''}`
        : d.type === 'terminology'
          ? `binding ${d.path.join('.')} ${d.valueSet}`
          : `ref ${d.path.join('.')}`,
    ),
    notChecked: r.notChecked ?? [],
  };
};

// What LOINC says of a code: it knows 8302-2 'Body height', and nothing of other systems.
function ofLoinc(value: unknown): TerminologyResult {
  const c = value as { system?: string; code?: string; display?: string };
  if (c.system !== LOINC) return 'unknown';
  if (c.code !== '8302-2') return 'not-in';
  if (c.display !== undefined && c.display !== 'Body height') {
    return { verdict: 'in', displayMismatch: { provided: c.display, canonical: 'Body height' } };
  }
  return 'in';
}
type SetAnswer = TerminologyResult | ((value: unknown) => TerminologyResult);
// An engine that answers about LOINC, and about a value set what `sets` says (`in` when
// it says nothing).
function loinc(
  asked: string[] = [],
  sets: Record<string, SetAnswer> = {},
): Pick<DeferredEngines, 'terminology'> {
  return {
    terminology: {
      validateCode(valueSet, value, ctx) {
        asked.push(`${valueSet ?? '-'} ${ctx.type} ${JSON.stringify(value)}`);
        if (valueSet === undefined) return ofLoinc(value);
        const answer = sets[valueSet] ?? 'in';
        return typeof answer === 'function' ? answer(value) : answer;
      },
    },
  };
}
const brief = (r: { issues: Array<{ code: string; severity?: string; path: unknown[] }> }) =>
  r.issues.map((i) => `${i.code} ${i.severity} ${i.path.join('.')}`);

describe('the walk asks about the code system of a Coding no binding judges', () => {
  it('a Coding without a binding', async () => {
    const r = await collect(thing({ coded: height('Body height') }));
    expect(r.asked).toEqual([`code coded ${LOINC}|8302-2 'Body height'`]);
  });

  it('a Coding under an example binding', async () => {
    const r = await collect(thing({ sample: height() }));
    expect(r.asked).toEqual([`code sample ${LOINC}|8302-2`]);
  });

  it('version is passed on', async () => {
    const r = await check(thing({ coded: { ...height(), version: '2.77' } }), {}, false);
    expect(r.deferred?.[0]).toMatchObject({
      type: 'code',
      value: { system: LOINC, code: '8302-2', version: '2.77' },
      rule: { rule: 'code' },
    });
  });

  it('a Coding a required or extensible binding judges is asked about through the binding only', async () => {
    const r = await collect(thing({ bound: height(), wide: height() }));
    expect(r.asked).toEqual(['binding bound urn:vs:letters', 'binding wide urn:vs:letters']);
  });

  it('every coding of a CodeableConcept without a binding', async () => {
    const r = await collect(
      thing({ concept: { coding: [height(), { system: 'urn:x', code: 'y' }], text: 't' } }),
    );
    expect(r.asked).toEqual([
      `code concept.coding.0 ${LOINC}|8302-2`,
      'code concept.coding.1 urn:x|y',
    ]);
  });

  it('the codings of a CodeableConcept a binding judges wait for the binding', async () => {
    const r = await collect(thing({ boundConcept: { coding: [height(), height('x')] } }));
    expect(r.asked).toEqual([
      'binding boundConcept urn:vs:letters',
      `code boundConcept.coding.0 ${LOINC}|8302-2 within boundConcept`,
      `code boundConcept.coding.1 ${LOINC}|8302-2 'x' within boundConcept`,
    ]);
  });

  it('… the codings of a concept no binding judges wait for nothing', async () => {
    const r = await check(thing({ concept: { coding: [height()] } }), {}, false);
    expect(r.deferred).toEqual([
      {
        type: 'code',
        path: ['concept', 'coding', 0],
        value: { system: LOINC, code: '8302-2' },
        rule: { rule: 'code' },
      },
    ]);
  });

  it('each item of a list of Codings', async () => {
    const r = await collect(thing({ codings: [height(), height('x')] }));
    expect(r.asked).toEqual([
      `code codings.0 ${LOINC}|8302-2`,
      `code codings.1 ${LOINC}|8302-2 'x'`,
    ]);
  });

  it('nothing to ask without a system or a code', async () => {
    const r = await collect(
      thing({ coded: { code: 'x' }, codings: [{ system: LOINC }, { display: 'only' }] }),
    );
    expect(r.asked).toEqual([]);
  });

  it('skip of the rule `code`: not asked, and the result says so', async () => {
    const r = await collect(thing({ coded: height(), sample: height() }), {
      skip: [{ rule: 'code' }],
    });
    expect(r.asked).toEqual([]);
    expect(r.notChecked).toEqual([{ rule: 'code', count: 2 }]);
  });

  it('a Quantity names a code of a code system too: asked, without its unit', async () => {
    const r = await check(
      thing({ amount: { value: 1, unit: 'centimetre', system: UCUM, code: 'cm' } }),
      {},
      false,
    );
    expect(r.deferred).toEqual([
      {
        type: 'code',
        path: ['amount'],
        value: { system: UCUM, code: 'cm' },
        rule: { rule: 'code' },
      },
    ]);
  });

  it('… a type based on Quantity is one', async () => {
    const r = await collect(thing({ age: { value: 3, unit: 'years', system: UCUM, code: 'a' } }));
    expect(r.asked).toEqual([`code age ${UCUM}|a`]);
  });

  it('… without a system or without a code it is not asked', async () => {
    const r = await collect(
      thing({ amount: { value: 1, unit: 'cm', system: UCUM }, age: { value: 3, code: 'a' } }),
    );
    expect(r.asked).toEqual([]);
  });

  it('… under a binding only the binding is asked', async () => {
    const r = await collect(thing({ boundAmount: { value: 1, system: UCUM, code: 'cm' } }));
    expect(r.asked).toEqual(['binding boundAmount urn:vs:units']);
  });

  // The place is bound, not the object: a program may write one object at two places.
  it('the same object under a binding and beside it: asked where no binding is', async () => {
    const q = { value: 1, system: UCUM, code: 'cm' };
    const first = await collect(thing({ boundAmount: q, amount: q }));
    expect(first.asked).toEqual(['binding boundAmount urn:vs:units', `code amount ${UCUM}|cm`]);
    const second = await collect(thing({ amount: q, boundAmount: q }));
    expect(second.asked).toEqual([`code amount ${UCUM}|cm`, 'binding boundAmount urn:vs:units']);
    const c = height();
    const coding = await collect(thing({ bound: c, coded: c }));
    expect(coding.asked).toEqual(['binding bound urn:vs:letters', `code coded ${LOINC}|8302-2`]);
  });

  it('… and the same CodeableConcept: its codings are asked where no binding is', async () => {
    const concept = { coding: [height()] };
    const r = await collect(thing({ boundConcept: concept, concept }));
    expect(r.asked.sort()).toEqual([
      'binding boundConcept urn:vs:letters',
      `code boundConcept.coding.0 ${LOINC}|8302-2 within boundConcept`,
      `code concept.coding.0 ${LOINC}|8302-2`,
    ]);
    // The coding alone, in a bound concept and at a place of its own.
    const c = height();
    const shared = await collect(thing({ boundConcept: { coding: [c] }, coded: c }));
    expect(shared.asked.sort()).toEqual([
      'binding boundConcept urn:vs:letters',
      `code boundConcept.coding.0 ${LOINC}|8302-2 within boundConcept`,
      `code coded ${LOINC}|8302-2`,
    ]);
  });

  it('each item of a bound list is bound at its own place', async () => {
    const r = await collect(thing({ boundCodings: [height(), height('x')], codings: [height()] }));
    expect(r.asked).toEqual([
      'binding boundCodings.0 urn:vs:letters',
      'binding boundCodings.1 urn:vs:letters',
      `code codings.0 ${LOINC}|8302-2`,
    ]);
  });

  // Only the codings of a CodeableConcept are what the binding of the value above judges.
  it('a Coding inside a bound value that is not a CodeableConcept is asked about', async () => {
    const r = await collect(thing({ boundHolder: { items: [height()] } }));
    expect(r.asked).toEqual([
      'binding boundHolder urn:vs:letters',
      `code boundHolder.items.0 ${LOINC}|8302-2`,
    ]);
  });

  // The name of the type is enough: the definition of Coding or Quantity need not be given.
  it('a Coding and a Quantity whose definitions are not given are asked all the same', async () => {
    // … and a type that is neither, with no definition to say what it is based on, is not.
    const types = TYPES.filter((d) => !['Coding', 'Quantity', 'Tagged'].includes(d.type));
    const data = thing({
      coded: height(),
      amount: { system: UCUM, code: 'cm' },
      tagged: { system: UCUM, code: 'cm' },
    });
    const r = await check(data, { types }, false);
    expect(r.deferred?.filter((d) => d.type === 'code').map((d) => d.path.join('.'))).toEqual([
      'coded',
      'amount',
    ]);
  });

  it('a type with a system and a code that is neither a Coding nor a Quantity: not asked', async () => {
    const r = await collect(thing({ tagged: { system: UCUM, code: 'cm' } }));
    expect(r.asked).toEqual([]);
  });

  it('a Coding keeps its version and its display in the question', async () => {
    const r = await check(thing({ coded: { ...height('Height'), version: '2.77' } }), {}, false);
    expect(r.deferred?.map((d) => (d.type === 'code' ? d.value : d))).toEqual([
      { system: LOINC, code: '8302-2', version: '2.77', display: 'Height' },
    ]);
  });

  it('severity of the rule `code` travels with the question', async () => {
    const r = await collect(thing({ coded: height() }), {
      severity: [{ rule: 'code', level: 'warning' }],
    });
    expect(r.asked).toEqual([`code coded ${LOINC}|8302-2 warning`]);
  });
});

describe('answered: a wrong display is fs504, an unknown code fs505', () => {
  const run = (data: unknown, settings?: ValidateSettings, asked: string[] = []) =>
    check(data, { settings, ...loinc(asked) });

  it('the engine is asked with no value set, about a Coding', async () => {
    const asked: string[] = [];
    await run(thing({ coded: height('Body height') }), undefined, asked);
    expect(asked).toEqual([`- Coding ${JSON.stringify(height('Body height'))}`]);
  });

  it('a display the system has — no finding', async () => {
    const r = await run(thing({ coded: height('Body height') }));
    expect(r.valid).toBe(true);
    expect(brief(r)).toEqual([]);
  });

  it('a display the system does not have — fs504 at the Coding', async () => {
    const r = await run(thing({ coded: height('Body heightt') }));
    expect(brief(r)).toEqual(['fs504 error coded']);
    expect(r.issues[0]).toMatchObject({
      expected: 'Body height',
      got: 'Body heightt',
      rule: { rule: 'code' },
    });
  });

  it('a code the system does not have — fs505', async () => {
    const r = await run(thing({ concept: { coding: [{ system: LOINC, code: '0000-0' }] } }));
    expect(brief(r)).toEqual(['fs505 error concept.coding.0']);
    expect(r.issues[0]).toMatchObject({ expected: LOINC, got: '0000-0', rule: { rule: 'code' } });
  });

  it('a unit the system does not have — fs505 at the Quantity', async () => {
    const asked: string[] = [];
    const r = await check(
      thing({ amount: { value: 1, unit: 'tablet', system: LOINC, code: 'tbl' } }),
      loinc(asked),
    );
    expect(brief(r)).toEqual(['fs505 error amount']);
    expect(r.issues[0]).toMatchObject({ expected: LOINC, got: 'tbl', rule: { rule: 'code' } });
    expect(asked).toEqual([`- Coding ${JSON.stringify({ system: LOINC, code: 'tbl' })}`]);
  });

  it('a system the engine does not know — no finding', async () => {
    const r = await run(thing({ coded: { system: 'urn:unknown', code: 'x', display: 'y' } }));
    expect(brief(r)).toEqual([]);
    expect(r.deferred).toBeUndefined();
  });

  it('severity applies to the finding', async () => {
    const r = await run(thing({ coded: height('Body heightt') }), {
      severity: [{ rule: 'code', level: 'warning' }],
    });
    expect(brief(r)).toEqual(['fs504 warning coded']);
    expect(r.valid).toBe(true);
  });

  it('severity applies to fs505 too', async () => {
    const r = await run(thing({ coded: { system: LOINC, code: '0000-0' } }), {
      severity: [{ rule: 'code', level: 'information' }],
    });
    expect(brief(r)).toEqual(['fs505 information coded']);
  });

  it('the same Coding twice is asked once', async () => {
    const asked: string[] = [];
    const r = await run(thing({ codings: [height('x'), height('x')] }), undefined, asked);
    expect(asked).toHaveLength(1);
    expect(brief(r)).toEqual(['fs504 error codings.0', 'fs504 error codings.1']);
  });
});

describe('the codings of a concept under a binding: asked when no binding says in', () => {
  const LETTERS = 'urn:vs:letters';
  const STATES = 'urn:vs:states';
  const run = async (
    data: unknown,
    sets: Record<string, SetAnswer>,
    settings?: ValidateSettings,
  ) => {
    const asked: string[] = [];
    const r = await check(data, { settings, ...loinc(asked, sets) });
    return { r, systems: asked.filter((a) => a.startsWith('- ')) };
  };
  const concept = (...coding: unknown[]) => ({ coding });
  const about = (coding: unknown) => `- Coding ${JSON.stringify(coding)}`;

  it('the binding says in: the codings are not asked, and nothing is left of them', async () => {
    const { r, systems } = await run(thing({ boundConcept: concept(height('wrong')) }), {});
    expect(systems).toEqual([]);
    expect(brief(r)).toEqual([]);
    expect(r.notChecked).toBeUndefined();
    expect(r.deferred).toBeUndefined();
  });

  it('the binding says not in: a wrong display is fs504 at the coding, beside the binding', async () => {
    const data = thing({ boundConcept: concept(height('wrong')) });
    const { r, systems } = await run(data, { [LETTERS]: 'not-in' });
    expect(systems).toEqual([about(height('wrong'))]);
    expect(brief(r).sort()).toEqual([
      'fs502 information boundConcept',
      'fs504 error boundConcept.coding.0',
    ]);
  });

  it('… and a code the system does not have is fs505 at the coding', async () => {
    const unknown = { system: LOINC, code: 'none' };
    const data = thing({ otherConcept: concept(unknown) });
    const { r } = await run(data, { [STATES]: 'not-in' });
    expect(brief(r).sort()).toEqual([
      'fs501 error otherConcept',
      'fs505 error otherConcept.coding.0',
    ]);
  });

  it('the binding cannot tell: the codings are asked', async () => {
    const data = thing({ boundConcept: concept(height('wrong')) });
    const { r, systems } = await run(data, { [LETTERS]: 'unknown' });
    expect(systems).toEqual([about(height('wrong'))]);
    expect(brief(r)).toEqual(['fs504 error boundConcept.coding.0']);
    expect(r.notChecked).toEqual([
      {
        rule: 'binding',
        schema: Thing.url,
        path: 'boundConcept',
        count: 1,
        reason: 'the terminology engine cannot tell',
      },
    ]);
  });

  it('each coding of the concept is asked', async () => {
    const data = thing({ boundConcept: concept(height('wrong'), { system: LOINC, code: 'none' }) });
    const { r } = await run(data, { [LETTERS]: 'not-in' });
    expect(brief(r).sort()).toEqual([
      'fs502 information boundConcept',
      'fs504 error boundConcept.coding.0',
      'fs505 error boundConcept.coding.1',
    ]);
  });

  it('a binding speaks for the codings of its own concept only', async () => {
    const data = thing({
      boundConcept: concept(height('one')),
      otherConcept: concept(height('two')),
    });
    const { r, systems } = await run(data, { [STATES]: 'not-in' });
    expect(systems).toEqual([about(height('two'))]);
    expect(brief(r).sort()).toEqual([
      'fs501 error otherConcept',
      'fs504 error otherConcept.coding.0',
    ]);
  });

  it('two bindings of one concept: one that says in is enough', async () => {
    const profile = sd(
      { type: 'Thing', url: `${U}ConceptProfile`, base: `${U}Thing`, derivation: 'constraint' },
      { 'Thing.boundConcept': { binding: { strength: 'required', valueSet: STATES } } },
    );
    const ask = async (sets: Record<string, SetAnswer>) => {
      const asked: string[] = [];
      const data = thing({ boundConcept: concept(height('wrong')) });
      const r = await check(data, { profiles: [profile], ...loinc(asked, sets) });
      return { codes: brief(r).sort(), systems: asked.filter((a) => a.startsWith('- ')) };
    };
    expect(await ask({ [LETTERS]: 'not-in' })).toEqual({
      codes: ['fs502 information boundConcept'],
      systems: [],
    });
    expect(await ask({ [STATES]: 'not-in' })).toEqual({
      codes: ['fs501 error boundConcept'],
      systems: [],
    });
    expect(await ask({ [LETTERS]: 'not-in', [STATES]: 'not-in' })).toEqual({
      codes: [
        'fs501 error boundConcept',
        'fs502 information boundConcept',
        'fs504 error boundConcept.coding.0',
      ],
      systems: [about(height('wrong'))],
    });
  });

  it('the rule code skipped: the codings are not asked; its severity reaches them', async () => {
    const data = thing({ boundConcept: concept(height('wrong')) });
    const skipped = await run(data, { [LETTERS]: 'not-in' }, { skip: [{ rule: 'code' }] });
    expect(skipped.systems).toEqual([]);
    expect(brief(skipped.r)).toEqual(['fs502 information boundConcept']);
    const mild = await run(
      data,
      { [LETTERS]: 'not-in' },
      { severity: [{ rule: 'code', level: 'warning' }] },
    );
    expect(brief(mild.r).sort()).toEqual([
      'fs502 information boundConcept',
      'fs504 warning boundConcept.coding.0',
    ]);
  });

  it('a resource inside another: the binding speaks for its concept there too', async () => {
    const inner = (id: string, coding: unknown) => ({
      resourceType: 'Inner',
      id,
      boundConcept: concept(coding),
    });
    const sets = {
      [LETTERS]: (value: unknown) =>
        JSON.stringify(value).includes('"8302-2"') ? ('in' as const) : ('not-in' as const),
    };
    // The binding says in: the coding of the contained resource is not asked.
    const contained = await run(thing({ contained: [inner('a', height('wrong'))] }), sets);
    expect(contained.systems).toEqual([]);
    expect(brief(contained.r)).toEqual([]);
    expect(contained.r.deferred).toBeUndefined();
    // The binding says not in: the coding is asked, and found at its place from the root.
    const other = { system: LOINC, code: '0000-0' };
    const out = await run(thing({ contained: [inner('b', other)] }), sets);
    expect(out.systems).toEqual([about(other)]);
    expect(brief(out.r)).toEqual([
      'fs502 information contained.0.boundConcept',
      'fs505 error contained.0.boundConcept.coding.0',
    ]);
  });

  it('… and a coding collected inside names its concept from the root', async () => {
    const data = thing({
      contained: [{ resourceType: 'Inner', id: 'a', boundConcept: concept(height()) }],
    });
    const r = await check(data, {}, false);
    expect(r.deferred?.filter((d) => d.type === 'code')).toEqual([
      {
        type: 'code',
        path: ['contained', 0, 'boundConcept', 'coding', 0],
        value: { system: LOINC, code: '8302-2' },
        rule: { rule: 'code' },
        within: ['contained', 0, 'boundConcept'],
      },
    ]);
  });

  it('several results answered at once: a binding speaks for its own result', async () => {
    const asked: string[] = [];
    const inSet = (value: unknown) =>
      (value as { text?: string }).text === 'in' ? 'in' : ('not-in' as const);
    const ctx = await testContext(TYPES, {
      fhirpath: false,
      ...loinc(asked, { [LETTERS]: inSet }),
    });
    const one = (text: string) =>
      validate(ctx, thing({ boundConcept: { ...concept(height('wrong')), text } }), {
        profiles: [Thing.url],
      });
    const results = [await one('in'), await one('out')];
    const [passed, failed] = await resolveDeferred(ctx, results);
    expect(brief(passed as never)).toEqual([]);
    expect(brief(failed as never).sort()).toEqual([
      'fs502 information boundConcept',
      'fs504 error boundConcept.coding.0',
    ]);
    // In the other order the first result is the one that failed.
    const [first, second] = await resolveDeferred(ctx, [results[1], results[0]] as never);
    expect(brief(first as never).length).toBe(2);
    expect(brief(second as never)).toEqual([]);
  });

  it('an engine that takes a batch: one call, and a second for the codings that waited', async () => {
    const batch = (calls: string[][], sets: Record<string, TerminologyResult>) => {
      const engines: Pick<DeferredEngines, 'terminology'> = {
        terminology: {
          validateCode: () => {
            throw new Error('not asked one by one');
          },
          validateCodes(requests) {
            calls.push(
              requests.map((q) => `${q.valueSet ?? '-'} ${JSON.stringify(q.value)}`).sort(),
            );
            return requests.map((q) =>
              q.valueSet === undefined ? ofLoinc(q.value) : (sets[q.valueSet] ?? 'in'),
            );
          },
        },
      };
      return engines;
    };
    const data = thing({ coded: height(), boundConcept: concept(height('wrong')) });
    const binding = `${LETTERS} ${JSON.stringify(concept(height('wrong')))}`;
    // A Coding no binding judges waits for nothing: it is asked with the bindings.
    const failed: string[][] = [];
    const r = await check(data, batch(failed, { [LETTERS]: 'not-in' }));
    expect(failed).toEqual([
      [`- ${JSON.stringify(height())}`, binding].sort(),
      [`- ${JSON.stringify(height('wrong'))}`],
    ]);
    expect(brief(r).sort()).toEqual([
      'fs502 information boundConcept',
      'fs504 error boundConcept.coding.0',
    ]);
    // Nothing waited to be asked: no second call.
    const passed: string[][] = [];
    await check(data, batch(passed, {}));
    expect(passed).toEqual([[`- ${JSON.stringify(height())}`, binding].sort()]);
  });

  it('a coding that waited and asks what was already answered is not asked again', async () => {
    // The same code where no binding is and in a concept whose binding did not pass: one
    // question, one answer for both — an engine that would answer otherwise the second
    // time is not asked a second time.
    const calls: string[][] = [];
    let times = 0;
    const engines: Pick<DeferredEngines, 'terminology'> = {
      terminology: {
        validateCode: () => {
          throw new Error('not asked one by one');
        },
        validateCodes(requests) {
          calls.push(requests.map((q) => `${q.valueSet ?? '-'} ${JSON.stringify(q.value)}`).sort());
          return requests.map((q) => {
            if (q.valueSet !== undefined) return 'not-in';
            times += 1;
            return times === 1 ? 'in' : 'not-in';
          });
        },
      },
    };
    const data = thing({ coded: height(), boundConcept: concept(height()) });
    const r = await check(data, engines);
    expect(calls).toEqual([
      [`- ${JSON.stringify(height())}`, `${LETTERS} ${JSON.stringify(concept(height()))}`].sort(),
    ]);
    expect(brief(r)).toEqual(['fs502 information boundConcept']);
    expect(r.deferred).toBeUndefined();
    expect(r.notChecked).toBeUndefined();
    // The answer taken is the first one, whatever it is: an unknown code is found at both.
    const unknown = { system: LOINC, code: 'nope' };
    const both = await check(
      thing({ coded: unknown, boundConcept: concept(unknown) }),
      loinc([], { [LETTERS]: 'not-in' }),
    );
    expect(brief(both).sort()).toEqual([
      'fs502 information boundConcept',
      'fs505 error boundConcept.coding.0',
      'fs505 error coded',
    ]);
  });

  it('only a binding speaks for a concept: a code found at the place named does not', async () => {
    const ctx = await testContext(TYPES, { fhirpath: false, ...loinc() });
    const r = await validate(ctx, thing({ coded: height() }), { profiles: [Thing.url] });
    // The deferred checks are data: one that names a place where no binding was asked.
    const waiting = {
      type: 'code',
      path: ['coded', 'coding', 0],
      value: height('wrong'),
      rule: { rule: 'code' },
      within: ['coded'],
    };
    const answered = await resolveDeferred(ctx, {
      ...r,
      deferred: [...(r.deferred ?? []), waiting],
    } as never);
    expect(brief(answered as never)).toEqual(['fs504 error coded.coding.0']);
  });
});

describe('the terminology engine: a question about a code system', () => {
  const ISSUE_TYPE = 'http://hl7.org/fhir/tools/CodeSystem/tx-issue-type';
  const parameters = (...parameter: unknown[]) => ({ resourceType: 'Parameters', parameter });
  const result = (value: boolean) => ({ name: 'result', valueBoolean: value });
  const issues = (...entries: Array<[string, string?]>) => ({
    name: 'issues',
    resource: {
      resourceType: 'OperationOutcome',
      issue: entries.map(([txType, code]) => ({
        severity: 'error',
        ...(code ? { code } : {}),
        details: { coding: [{ system: ISSUE_TYPE, code: txType }] },
      })),
    },
  });

  it('validateCodeParameters: a Coding without the url of a value set', () => {
    expect(validateCodeParameters(undefined, 'Coding', height('Body height'))).toEqual({
      resourceType: 'Parameters',
      parameter: [{ name: 'coding', valueCoding: height('Body height') }],
    });
  });

  it('validateCodeParameters: a bare code without a value set — nothing to ask', () => {
    expect(validateCodeParameters(undefined, 'code', 'male')).toBeUndefined();
  });

  it('terminologyKey: a question about a code system is not one about a value set', () => {
    expect(terminologyKey(undefined, 'Coding', height())).not.toBe(
      terminologyKey('', 'Coding', height()),
    );
  });

  it('readValidateCode of a code system: invalid-code — the code is not there', () => {
    const out = parameters(result(false), issues(['invalid-code']));
    expect(readValidateCode(out, height(), true)).toBe('not-in');
  });

  it('… but a code system the server does not know is no verdict', () => {
    const out = parameters(result(false), issues(['not-found', 'not-found'], ['invalid-code']));
    expect(readValidateCode(out, height(), true)).toMatchObject({ verdict: 'unknown' });
  });

  it('… invalid-code of a value set question is not read that way', () => {
    const out = parameters(result(false), issues(['invalid-code']));
    expect(readValidateCode(out, height(), false)).toMatchObject({ verdict: 'unknown' });
  });

  it('… a wrong display is a wrong display', () => {
    const out = parameters(
      result(false),
      { name: 'display', valueString: 'Body height' },
      issues(['invalid-display']),
    );
    expect(readValidateCode(out, height('Body heightt'), true)).toEqual({
      verdict: 'in',
      displayMismatch: { provided: 'Body heightt', canonical: 'Body height' },
    });
  });

  it('one question: POST CodeSystem/$validate-code, no url', async () => {
    const calls: Array<{ url: string; body: { parameter: Array<{ name: string }> } }> = [];
    const doFetch = (async (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify(parameters(result(true))), { status: 200 });
    }) as unknown as typeof fetch;
    const engine = createTerminology({
      servers: [{ url: 'https://tx/r4', batchSize: 1 }],
      cache: false,
      fetch: doFetch,
    });
    const answer = await engine.validateCode(undefined, height(), {
      type: 'Coding',
      strength: 'code',
    });
    expect(answer).toEqual({ verdict: 'in' });
    expect(calls.map((c) => c.url)).toEqual(['https://tx/r4/CodeSystem/$validate-code']);
    expect(calls[0]?.body.parameter.map((p) => p.name)).toEqual(['coding']);
  });

  it('in a batch the validations carry no url either', async () => {
    const seen: Array<Array<{ name: string }>> = [];
    const doFetch = (async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as {
        parameter: Array<{ resource: { parameter: Array<{ name: string }> } }>;
      };
      expect(url).toBe('https://tx/r4/ValueSet/$batch-validate-code');
      for (const v of body.parameter) seen.push(v.resource.parameter);
      return new Response(
        JSON.stringify(
          parameters(
            { name: 'validation', resource: parameters(result(true)) },
            {
              name: 'validation',
              resource: parameters(result(false), issues(['invalid-code'])),
            },
          ),
        ),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    const engine = createTerminology({ servers: [{ url: 'https://tx/r4' }], fetch: doFetch });
    const answers = await engine.validateCodes?.([
      { value: height(), type: 'Coding', strength: 'code' },
      { value: { system: LOINC, code: '0000-0' }, type: 'Coding', strength: 'code' },
    ]);
    expect(answers).toEqual([{ verdict: 'in' }, { verdict: 'not-in' }]);
    expect(seen.map((p) => p.map((x) => x.name))).toEqual([['coding'], ['coding']]);
  });
});

// The address of the code system (Java checkCodedElement: TERMINOLOGY_TX_SYSTEM_RELATIVE,
// TERMINOLOGY_TX_SYSTEM_VALUESET2). DESIGN.md §5.21.
describe('the system of a Coding: relative (fs506) or a value set (fs507)', () => {
  const run = (data: unknown, settings?: ValidateSettings, asked: string[] = []) =>
    check(data, { settings, ...loinc(asked) });

  it('a relative system is fs506 at the system, and no code system is asked', async () => {
    const asked: string[] = [];
    const r = await run(thing({ coded: { system: 'loinc', code: '8302-2' } }), undefined, asked);
    expect(brief(r)).toEqual(['fs506 error coded.system']);
    expect(r.issues[0]).toMatchObject({ got: 'loinc', rule: { rule: 'code' } });
    expect(asked).toEqual([]);
  });

  it('… also under a binding, which is still asked', async () => {
    const asked: string[] = [];
    const r = await run(thing({ bound: { system: 'letters', code: 'a' } }), undefined, asked);
    expect(brief(r)).toEqual(['fs506 error bound.system']);
    expect(asked).toEqual([
      `urn:vs:letters Coding ${JSON.stringify({ system: 'letters', code: 'a' })}`,
    ]);
  });

  it('… in a CodeableConcept', async () => {
    const r = await run(thing({ concept: { coding: [{ system: 'x/y', code: 'a' }] } }));
    expect(brief(r)).toEqual(['fs506 error concept.coding.0.system']);
  });

  it('without a code there is nothing to look up, and nothing is said', async () => {
    const r = await run(thing({ coded: { system: 'loinc' } }));
    expect(brief(r)).toEqual([]);
  });

  it('http:, https: and urn: are absolute', async () => {
    for (const system of ['http://a.org/cs', 'https://a.org/cs', 'urn:oid:1.2.3']) {
      const r = await run(thing({ coded: { system, code: 'a' } }));
      expect(brief(r)).toEqual([]);
    }
  });

  it('a Quantity with a relative system is fs506 too, and is not asked', async () => {
    const asked: string[] = [];
    const r = await run(
      thing({
        amount: { value: 1, system: 'ucum', code: 'cm' },
        age: { system: 'ucum', code: 'a' },
      }),
      undefined,
      asked,
    );
    expect(brief(r)).toEqual(['fs506 error amount.system', 'fs506 error age.system']);
    expect(asked).toEqual([]);
  });

  it('a Quantity without a system has no address to judge', async () => {
    const r = await run(thing({ amount: { value: 1, code: 'cm' }, age: { value: 3, code: 'a' } }));
    expect(brief(r)).toEqual([]);
  });

  it('… also when the definition of the type is not given', async () => {
    const types = TYPES.filter((d) => d.type !== 'Coding' && d.type !== 'Quantity');
    const data = thing({
      coded: { system: 'rel', code: 'x' },
      amount: { system: 'u', code: 'cm' },
    });
    const r = await check(data, { types }, false);
    expect(brief(r).filter((line) => line.startsWith('fs506'))).toEqual([
      'fs506 error coded.system',
      'fs506 error amount.system',
    ]);
    expect((r.deferred ?? []).filter((d) => d.type === 'code')).toEqual([]);
  });

  it('a type that is not a coded one says nothing of a relative system', async () => {
    const r = await run(thing({ tagged: { system: 'ucum', code: 'cm' } }));
    expect(brief(r)).toEqual([]);
  });

  it('skip of the rule `code` drops fs506', async () => {
    const r = await run(thing({ coded: { system: 'loinc', code: 'a' } }), {
      skip: [{ rule: 'code' }],
    });
    expect(brief(r)).toEqual([]);
  });

  it('an engine that says the system is a value set: fs507 at the system', async () => {
    const vs = 'http://hl7.org/fhir/ValueSet/administrative-gender';
    const r = await check(thing({ coded: { system: vs, code: 'male' } }), {
      terminology: {
        validateCode: () => ({ verdict: 'not-in', valueSetAsSystem: vs }) as TerminologyResult,
      },
    });
    expect(brief(r)).toEqual(['fs507 error coded.system']);
    expect(r.issues[0]).toMatchObject({ got: vs, rule: { rule: 'code' } });
  });

  it('readValidateCode: invalid-data with Terminology_TX_System_ValueSet2 is that answer', () => {
    const vs = 'http://hl7.org/fhir/ValueSet/administrative-gender';
    const out = {
      resourceType: 'Parameters',
      parameter: [
        { name: 'result', valueBoolean: false },
        { name: 'system', valueUri: vs },
        { name: 'code', valueCode: 'male' },
        {
          name: 'issues',
          resource: {
            resourceType: 'OperationOutcome',
            issue: [
              {
                severity: 'error',
                code: 'invalid',
                details: {
                  coding: [
                    {
                      system: 'http://hl7.org/fhir/tools/CodeSystem/tx-issue-type',
                      code: 'invalid-data',
                    },
                  ],
                },
                extension: [
                  {
                    url: 'http://hl7.org/fhir/StructureDefinition/operationoutcome-message-id',
                    valueString: 'Terminology_TX_System_ValueSet2',
                  },
                ],
              },
            ],
          },
        },
      ],
    };
    expect(readValidateCode(out, { system: vs, code: 'male' }, true)).toEqual({
      verdict: 'not-in',
      valueSetAsSystem: vs,
    });
    // The id is read from the message-id extension only, not from any extension's text.
    const elsewhere = JSON.parse(JSON.stringify(out));
    elsewhere.parameter[3].resource.issue[0].extension[0].url = 'http://example.org/note';
    expect(readValidateCode(elsewhere, { system: vs, code: 'male' }, true)).not.toMatchObject({
      valueSetAsSystem: vs,
    });
    // Another invalid-data is not that answer.
    const other = JSON.parse(JSON.stringify(out));
    other.parameter[3].resource.issue[0].extension[0].valueString = 'Terminology_TX_Something_Else';
    expect(readValidateCode(other, { system: vs, code: 'male' }, true)).toMatchObject({
      verdict: 'unknown',
    });
    // Of a value set question it is not read that way.
    expect(readValidateCode(out, { system: vs, code: 'male' }, false)).toMatchObject({
      verdict: 'unknown',
    });
    // The ids are those of the server that answered: one with other ids names them, and the
    // id of tx.fhir.org is then not read that way.
    const mine = { systemIsValueSet: ['MY_SYSTEM_IS_A_VALUE_SET'] };
    expect(readValidateCode(out, { system: vs, code: 'male' }, true, mine)).toMatchObject({
      verdict: 'unknown',
    });
    const renamed = JSON.parse(JSON.stringify(out));
    renamed.parameter[3].resource.issue[0].extension[0].valueString = 'MY_SYSTEM_IS_A_VALUE_SET';
    expect(readValidateCode(renamed, { system: vs, code: 'male' }, true, mine)).toEqual({
      verdict: 'not-in',
      valueSetAsSystem: vs,
    });
    // The type of the issue is a code of the tx-issue-type system: `invalid-data` of another
    // system, with the same message id, is not that answer.
    const foreign = JSON.parse(JSON.stringify(out));
    foreign.parameter[3].resource.issue[0].details.coding[0].system = 'http://my-tx/codes';
    expect(readValidateCode(foreign, { system: vs, code: 'male' }, true)).toMatchObject({
      verdict: 'unknown',
    });
  });
});

describe('a wrong display is said once per value, however many bindings asked', () => {
  const P = `${U}ThingProfile`;
  const profile = sd(
    { type: 'Thing', url: P, base: `${U}Thing`, derivation: 'constraint' },
    { 'Thing.wide': { binding: { strength: 'extensible', valueSet: 'urn:vs:other' } } },
  );
  const wrong: TerminologyResult = {
    verdict: 'in',
    displayMismatch: { provided: 'Aa', canonical: 'A' },
  };

  it('two bindings, one fs504', async () => {
    const asked: string[] = [];
    const r = await check(thing({ wide: { system: 'urn:cs', code: 'a', display: 'Aa' } }), {
      profiles: [profile],
      terminology: {
        validateCode(valueSet) {
          asked.push(String(valueSet));
          return wrong;
        },
      },
    });
    expect(asked.sort()).toEqual(['urn:vs:letters', 'urn:vs:other']);
    expect(brief(r)).toEqual(['fs504 error wide']);
  });

  it('two values with a wrong display are two findings', async () => {
    const r = await check(
      thing({
        wide: { system: 'urn:cs', code: 'a', display: 'Aa' },
        coded: height('Body heightt'),
      }),
      {
        profiles: [profile],
        terminology: {
          validateCode: (valueSet) =>
            valueSet === undefined
              ? ({
                  verdict: 'in',
                  displayMismatch: { provided: 'Body heightt', canonical: 'Body height' },
                } as TerminologyResult)
              : wrong,
        },
      },
    );
    expect(brief(r).sort()).toEqual(['fs504 error coded', 'fs504 error wide']);
  });
});

describe('the message ids of a terminology server (messageIds)', () => {
  const vs = 'http://hl7.org/fhir/ValueSet/administrative-gender';
  // What a server says when the system asked about is a value set, named by `id`.
  const saysValueSet = (id: string) => ({
    resourceType: 'Parameters',
    parameter: [
      { name: 'result', valueBoolean: false },
      { name: 'system', valueUri: vs },
      { name: 'code', valueCode: 'male' },
      {
        name: 'issues',
        resource: {
          resourceType: 'OperationOutcome',
          issue: [
            {
              severity: 'error',
              details: { coding: [{ system: TX_ISSUE_TYPE_SYSTEM, code: 'invalid-data' }] },
              extension: [
                {
                  url: 'http://hl7.org/fhir/StructureDefinition/operationoutcome-message-id',
                  valueString: id,
                },
              ],
            },
          ],
        },
      },
    ],
  });
  // One question goes to $validate-code; two go in one $batch-validate-code — both read the
  // answer by the ids of the server.
  const answerOf = async (id: string, server: Partial<TerminologyServer>, batch: boolean) => {
    const urls: string[] = [];
    const doFetch = (async (url: string, init: RequestInit) => {
      urls.push(url);
      const one = saysValueSet(id);
      const sent = (JSON.parse(String(init.body)) as { parameter: unknown[] }).parameter;
      const out = url.endsWith('$batch-validate-code')
        ? {
            resourceType: 'Parameters',
            parameter: sent.map(() => ({ name: 'validation', resource: one })),
          }
        : one;
      return new Response(JSON.stringify(out), { status: 200 });
    }) as unknown as typeof fetch;
    const engine = createTerminology({
      servers: [{ url: 'https://tx/r4', ...server }],
      cache: false,
      fetch: doFetch,
    });
    const question = (code: string) => ({
      value: { system: vs, code },
      type: 'Coding',
      strength: 'code',
    });
    const answers = await engine.validateCodes?.(
      batch ? [question('male'), question('female')] : [question('male')],
    );
    expect(urls).toEqual([
      batch
        ? 'https://tx/r4/ValueSet/$batch-validate-code'
        : 'https://tx/r4/CodeSystem/$validate-code',
    ]);
    return answers?.[0];
  };

  it('the default ids are those of tx.fhir.org', () => {
    expect(DEFAULT_TERMINOLOGY_MESSAGE_IDS).toEqual({
      systemIsValueSet: ['Terminology_TX_System_ValueSet2'],
    });
  });

  for (const batch of [false, true]) {
    const how = batch ? 'in a batch' : 'one question';
    it(`a server answers by its own ids, ${how}`, async () => {
      const mine = { messageIds: { systemIsValueSet: ['MY_ID'] } };
      // The id of tx.fhir.org, a server without ids of its own: read.
      expect(await answerOf('Terminology_TX_System_ValueSet2', {}, batch)).toEqual({
        verdict: 'not-in',
        valueSetAsSystem: vs,
      });
      // The id of the server, named for it: read.
      expect(await answerOf('MY_ID', mine, batch)).toEqual({
        verdict: 'not-in',
        valueSetAsSystem: vs,
      });
      // An id the server does not name is not read that way — neither its own unnamed id…
      expect(await answerOf('MY_ID', {}, batch)).toMatchObject({ verdict: 'unknown' });
      // …nor the id of tx.fhir.org once the server names other ids.
      expect(await answerOf('Terminology_TX_System_ValueSet2', mine, batch)).toMatchObject({
        verdict: 'unknown',
      });
    });
  }

  it('ids of another shape are an error when the engine is created', () => {
    for (const messageIds of [
      {},
      { systemIsValueSet: 'MY_ID' },
      { systemIsValueSet: [''] },
      null,
    ]) {
      expect(() =>
        createTerminology({ servers: [{ url: 'https://tx/r4', messageIds: messageIds as never }] }),
      ).toThrow('servers[0].messageIds.systemIsValueSet is a list of message ids');
    }
  });
});
