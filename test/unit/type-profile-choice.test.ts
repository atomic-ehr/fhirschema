import { describe, expect, it } from 'bun:test';
import type { StructureDefinition } from '../../src/converter/types';
import {
  formatSchemaPath,
  toOperationOutcome,
  translate,
  validate,
  type ValidateSettings,
} from '../../src/index';
import { packageAvailable, packageContext, type SdRows, sd, testContext } from '../support/sd';

// An element may allow several profiles of its type — `profiles` with more than one
// entry. The value has to conform to at least one of them: the ones it conforms to are
// applied, and a value that conforms to none is fs704. DESIGN.md §5.3.

const H = 'http://hl7.org/fhir/StructureDefinition/';
// T is a type of the test; its url is a core one, so that `resourceType: 'T'` finds it.
const T = `${H}T`;
const SQ = `${H}SimpleQuantity`;
const POS = 'http://test/Positive';
const BOX_A = 'http://test/BoxA';
const BOX_B = 'http://test/BoxB';
const PAIR_B = 'http://test/PairB';
const PAIR_C = 'http://test/PairC';

type Row = SdRows[string];

// An element of the given type, with the profiles it allows.
const of = (code: string, profiles: string[] = [], max = '1'): Row => ({
  min: 0,
  max,
  type: [{ code, ...(profiles.length > 0 ? { profile: profiles } : {}) }],
});
const inv = (key: string, severity: 'error' | 'warning', expression = key) => ({
  key,
  severity,
  human: expression,
  expression,
});
const profileOf = (type: string, url: string, rows: SdRows, base?: string) =>
  sd({ type, url, kind: 'complex-type', base: base ?? type }, rows);
const complex = (type: string, rows: SdRows) => sd({ type, kind: 'complex-type' }, rows);

// `T` with the given elements; Quantity; two profiles of it — SimpleQuantity prohibits
// `comparator` and has a warning invariant, Positive requires `value` and binds `code`;
// Box, a type with a Quantity inside, and two profiles of it — BoxA allows either
// profile of the quantity, BoxB requires `name`; Pair, a type whose `a` is a Positive
// already, and two profiles of it — PairB wants `b` Positive too, PairC prohibits `a`.
const model = (elements: Record<string, Row>, more: StructureDefinition[] = []) => [
  sd(
    { type: 'T' },
    Object.fromEntries(Object.entries(elements).map(([name, row]) => [`T.${name}`, row])),
  ),
  complex('Quantity', {
    Quantity: { constraint: [inv('qty-x', 'error')] } as Row,
    'Quantity.value': of('decimal'),
    'Quantity.comparator': of('code'),
    'Quantity.unit': of('string'),
    'Quantity.code': of('code'),
  }),
  profileOf('Quantity', SQ, {
    Quantity: { constraint: [inv('sq-w', 'warning')] } as Row,
    'Quantity.comparator': { max: '0' },
  }),
  profileOf('Quantity', POS, {
    Quantity: { constraint: [inv('pos-e', 'error')] } as Row,
    'Quantity.value': { min: 1 },
    'Quantity.code': { binding: { strength: 'required', valueSet: 'http://test/vs' } },
  }),
  complex('Box', { 'Box.amount': of('Quantity'), 'Box.name': of('string') }),
  profileOf('Box', BOX_A, { 'Box.amount': of('Quantity', [SQ, POS]) }),
  profileOf('Box', BOX_B, { 'Box.name': { min: 1 } }),
  complex('Pair', { 'Pair.a': of('Quantity', [POS]), 'Pair.b': of('Quantity') }),
  profileOf('Pair', PAIR_B, { 'Pair.b': of('Quantity', [POS]) }),
  profileOf('Pair', PAIR_C, { 'Pair.a': { max: '0' } }),
  ...more,
];

type Options = {
  strict?: boolean;
  drop?: string;
  settings?: ValidateSettings;
  fail?: string[];
  broken?: string[];
  // More definitions, and the profile to validate against besides the type.
  more?: StructureDefinition[];
  against?: string;
};

// `fail`: the invariants that do not hold; `broken`: the ones the engine cannot evaluate.
async function check(
  elements: Record<string, Row>,
  data: Record<string, unknown>,
  options: Options = {},
) {
  const definitions = model(elements, options.more).filter((d) => d.url !== options.drop);
  const evaluated: string[] = [];
  const ctx = await testContext(definitions, {
    ...(options.settings ? { settings: options.settings } : {}),
    fhirpath: {
      evaluate(expression: string) {
        evaluated.push(expression);
        if (options.broken?.includes(expression)) throw new Error('not supported');
        return [!(options.fail ?? []).includes(expression)];
      },
    },
  });
  const result = await validate(
    ctx,
    { resourceType: 'T', ...data },
    {
      ...(options.against ? { profiles: [options.against] } : {}),
      ...(options.strict ? { strict: true } : {}),
    },
  );
  return {
    result,
    valid: result.valid,
    evaluated,
    notChecked: result.notChecked ?? [],
    deferred: (result.deferred ?? []).map((d) => `${d.type} ${d.path.join('.')}`),
    issues: result.issues.map((i) => `${i.code}/${i.severity} ${i.path.join('.')}`),
    paths: result.issues.map((i) => (i.schemaPaths ?? []).map(formatSchemaPath)),
    rules: result.issues.map((i) => i.rule),
  };
}

const EITHER = { amount: of('Quantity', [SQ, POS]) };
const NONE = { amount: { comparator: '<' } }; // SQ prohibits it, Positive wants a value
const AT_AMOUNT = { rule: 'profile', schema: T, path: 'amount' } as const;

describe('several profiles of a type: the value conforms to at least one', () => {
  it('conforms to the first only: that one is applied', async () => {
    const r = await check(EITHER, { amount: { unit: 'mg' } }, { fail: ['sq-w'] });
    expect(r.valid).toBe(true);
    expect(r.issues).toEqual(['fs601/warning amount']);
    expect(r.paths[0]).toEqual(['T (resourceType) → amount → profile SimpleQuantity']);
    expect(r.notChecked).toEqual([]);
  });

  it('conforms to the second only: the first brings nothing, not even a warning', async () => {
    const r = await check(
      EITHER,
      { amount: { value: 1, comparator: '<', code: 'x' } },
      { fail: ['sq-w'] },
    );
    expect(r.issues).toEqual([]);
    // The binding of Positive is there: the profile is applied.
    expect(r.deferred).toEqual(['terminology amount.code']);
  });

  it('conforms to both: both are applied', async () => {
    const r = await check(EITHER, { amount: { value: 1, code: 'x' } }, { fail: ['sq-w'] });
    expect(r.issues).toEqual(['fs601/warning amount']);
    expect(r.deferred).toEqual(['terminology amount.code']);
  });

  it('conforms to none: fs704 at the value, then what each profile found', async () => {
    const r = await check(EITHER, NONE);
    expect(r.valid).toBe(false);
    expect(r.issues).toEqual([
      'fs704/error amount',
      'fs207/error amount.comparator',
      'fs301/error amount.value',
    ]);
    expect(r.rules).toEqual([
      AT_AMOUNT,
      { rule: 'excluded', schema: SQ, path: 'comparator' },
      { rule: 'required', schema: POS, path: 'value' },
    ]);
    expect(r.result.issues[0]?.expected).toEqual([SQ, POS]);
    expect(r.paths).toEqual([
      ['T (resourceType) → amount'],
      ['T (resourceType) → amount → profile SimpleQuantity'],
      ['T (resourceType) → amount → profile Positive'],
    ]);
  });

  it('in an OperationOutcome fs704 is `structure`, not `not-found`', async () => {
    const r = await check(EITHER, NONE);
    const outcome = toOperationOutcome(r.result);
    expect(outcome.issue?.[0]).toMatchObject({ severity: 'error', code: 'structure' });
  });

  it('an error that no profile brings does not count against them', async () => {
    const r = await check(EITHER, { amount: { value: 'one' } });
    // Reported once, by the type; no fs704 — the value breaks no rule of a profile.
    expect(r.issues).toEqual(['fs102/error amount.value']);
  });

  it('… also when it is the same kind of error at the same place', async () => {
    // The invariant of the type fails whatever the profile; the one of Positive is its own.
    const r = await check(
      EITHER,
      { amount: { value: 1, comparator: '<' } },
      { fail: ['qty-x', 'pos-e'] },
    );
    expect(r.issues).toEqual([
      'fs704/error amount',
      'fs207/error amount.comparator',
      'fs601/error amount',
      'fs601/error amount',
    ]);
    expect(r.rules.slice(2)).toEqual([
      { rule: 'constraint', schema: POS, key: 'pos-e' },
      { rule: 'constraint', schema: `${H}Quantity`, key: 'qty-x' },
    ]);
  });

  it('… nor the same rule broken at another place', async () => {
    // `a` breaks Positive with or without a candidate; `b` breaks it under PairB only.
    const pair = { pair: of('Pair', [PAIR_B, PAIR_C]) };
    const r = await check(pair, { pair: { a: { unit: 'mg' }, b: { unit: 'mg' } } });
    expect(r.issues).toEqual([
      'fs704/error pair',
      'fs301/error pair.b.value',
      'fs207/error pair.a',
      'fs301/error pair.a.value',
    ]);
  });

  it('… nor the same invariant key written in another schema', async () => {
    // A profile that restates `qty-x` with an expression of its own.
    const STRICT = 'http://test/Strict';
    const strict = profileOf('Quantity', STRICT, {
      Quantity: { constraint: [inv('qty-x', 'error', 'strict-x')] } as Row,
    });
    const r = await check(
      { amount: of('Quantity', [SQ, STRICT]) },
      { amount: { value: 1, comparator: '<' } },
      { more: [strict], fail: ['qty-x', 'strict-x'] },
    );
    expect(r.issues).toEqual([
      'fs704/error amount',
      'fs207/error amount.comparator',
      'fs601/error amount',
      'fs601/error amount',
    ]);
    expect(r.rules.slice(2)).toEqual([
      { rule: 'constraint', schema: STRICT, key: 'qty-x' },
      { rule: 'constraint', schema: `${H}Quantity`, key: 'qty-x' },
    ]);
  });

  it('two lists on one element, from two schemas, are decided each by itself', async () => {
    const UNIT = 'http://test/WithUnit';
    const TP = 'http://test/TP';
    const more = [
      profileOf('Quantity', UNIT, {
        Quantity: { constraint: [inv('unit-w', 'warning')] } as Row,
        'Quantity.unit': { min: 1 },
      }),
      sd({ type: 'T', url: TP, base: T }, { 'T.amount': of('Quantity', [UNIT, POS]) }),
    ];
    const options = { more, against: TP, fail: ['sq-w', 'unit-w'] };
    // SimpleQuantity of the first list and WithUnit of the second.
    const both = await check(EITHER, { amount: { unit: 'mg' } }, options);
    expect(both.issues).toEqual(['fs601/warning amount', 'fs601/warning amount']);
    expect(both.rules.map((rule) => rule?.key)).toEqual(['sq-w', 'unit-w']);
    // None of the first list; WithUnit of the second still applies.
    const one = await check(EITHER, { amount: { unit: 'mg', comparator: '<' } }, options);
    expect(one.issues).toEqual([
      'fs704/error amount',
      'fs207/error amount.comparator',
      'fs301/error amount.value',
      'fs601/warning amount',
    ]);
    expect(one.rules[0]).toEqual(AT_AMOUNT);
    expect(one.rules[3]?.key).toBe('unit-w');
  });

  it('one rule broken under several candidates is one finding, with a path for each', async () => {
    // WithUnit is based on SimpleQuantity: `comparator` breaks the same rule under both.
    const UNIT = 'http://test/SimpleWithUnit';
    const unit = profileOf('Quantity', UNIT, { 'Quantity.unit': { min: 1 } }, SQ);
    const r = await check(
      { amount: of('Quantity', [SQ, UNIT]) },
      { amount: { value: 1, comparator: '<' } },
      { more: [unit] },
    );
    expect(r.issues).toEqual([
      'fs704/error amount',
      'fs207/error amount.comparator',
      'fs301/error amount.unit',
    ]);
    expect(r.paths[1]).toEqual([
      'T (resourceType) → amount → profile SimpleQuantity',
      'T (resourceType) → amount → profile SimpleWithUnit → base SimpleQuantity',
    ]);
  });

  it('an invariant the engine cannot evaluate is still reported, once', async () => {
    const r = await check(EITHER, { amount: { value: 1 } }, { broken: ['qty-x'] });
    expect(r.issues).toEqual(['fs602/warning amount']);
  });

  it('an absent element is not judged', async () => {
    const r = await check(EITHER, {});
    expect(r.issues).toEqual([]);
    expect(r.evaluated).toEqual([]);
  });

  it('each value of a list is judged by itself', async () => {
    const list = {
      amount: of('Quantity', [SQ, POS], '*'),
    };
    const r = await check(
      list,
      { amount: [{ unit: 'mg' }, { value: 1, comparator: '<' }, { comparator: '<' }] },
      { fail: ['sq-w'] },
    );
    expect(r.issues).toEqual([
      'fs601/warning amount.0',
      'fs704/error amount.2',
      'fs207/error amount.2.comparator',
      'fs301/error amount.2.value',
    ]);
  });

  it('what the trials collect stays out of the result', async () => {
    // The binding is deferred once and the skipped rule is counted once, though the
    // value was walked several times.
    const bound = await check(EITHER, { amount: { value: 1, comparator: '<', code: 'x' } });
    expect(bound.deferred).toEqual(['terminology amount.code']);
    const skipped = await check(EITHER, NONE, {
      settings: { skip: [{ rule: 'excluded', schema: SQ, path: 'comparator' }] },
    });
    expect(skipped.issues).toEqual([]);
    expect(skipped.notChecked).toEqual([
      { rule: 'excluded', schema: SQ, path: 'comparator', count: 1 },
    ]);
  });
});

describe('several profiles of a type: a profile that is not found', () => {
  it('is fs701, a warning; the value may conform to it, so no fs704', async () => {
    const r = await check(EITHER, NONE, { drop: POS });
    expect(r.valid).toBe(true);
    expect(r.issues).toEqual(['fs701/warning amount']);
    expect(r.rules[0]).toEqual({ rule: 'profile', key: POS });
  });

  it('the one that is found and fits is applied', async () => {
    const r = await check(EITHER, { amount: { unit: 'mg' } }, { drop: POS, fail: ['sq-w'] });
    expect(r.issues).toEqual(['fs701/warning amount', 'fs601/warning amount']);
  });

  it('with `strict` it is an error', async () => {
    const r = await check(EITHER, NONE, { drop: POS, strict: true });
    expect(r.issues).toEqual(['fs701/error amount']);
    expect(r.valid).toBe(false);
  });
});

describe('several profiles of a type: a candidate that leads to a schema not found', () => {
  // `Slot.amount` names a profile that is not loaded, and so does the candidate SlotA —
  // another one. With `strict` both are errors at the same place, under the same rule:
  // only the canonical tells the candidate's own finding from the one already there.
  const SLOT_A = 'http://test/SlotA';
  const SLOT_B = 'http://test/SlotB';
  const more = [
    complex('Slot', {
      'Slot.amount': of('Quantity', ['http://test/Gone1']),
      'Slot.name': of('string'),
    }),
    profileOf('Slot', SLOT_A, { 'Slot.amount': of('Quantity', ['http://test/Gone2']) }),
    profileOf('Slot', SLOT_B, { 'Slot.name': { min: 1 } }),
  ];
  const slot = { slot: of('Slot', [SLOT_A, SLOT_B]) };
  const data = { slot: { amount: { value: 1 } } };

  it('with `strict` such a candidate does not fit', async () => {
    const r = await check(slot, data, { more, strict: true });
    expect(r.issues).toEqual([
      'fs704/error slot',
      'fs701/error slot.amount',
      'fs301/error slot.name',
      'fs701/error slot.amount',
    ]);
    expect(r.rules.map((rule) => rule?.key ?? rule?.path)).toEqual([
      'slot',
      'http://test/Gone2',
      'name',
      'http://test/Gone1',
    ]);
  });

  it('without it the missing schema is a warning, and the candidate fits', async () => {
    const r = await check(slot, data, { more });
    expect(r.issues).toEqual(['fs701/warning slot.amount', 'fs701/warning slot.amount']);
    expect(r.valid).toBe(true);
  });
});

describe('several profiles of a type: settings', () => {
  const bothNotChecked = [
    { rule: 'profile', key: SQ, count: 1 },
    { rule: 'profile', key: POS, count: 1 },
  ];

  it('skip the rule `profile`: none is applied, and the result says so', async () => {
    const r = await check(EITHER, NONE, { settings: { skip: [{ rule: 'profile' }] } });
    expect(r.issues).toEqual([]);
    expect(r.notChecked).toEqual(bothNotChecked);
    // No trial was made: the invariant of the type ran once.
    expect(r.evaluated).toEqual(['qty-x']);
  });

  it('skip by the address of the element that lists them', async () => {
    const r = await check(EITHER, NONE, { settings: { skip: [AT_AMOUNT] } });
    expect(r.issues).toEqual([]);
    expect(r.notChecked).toEqual(bothNotChecked);
    const bySchema = await check(EITHER, NONE, {
      settings: { skip: [{ rule: 'profile', schema: T }] },
    });
    expect(bySchema.notChecked).toEqual(bothNotChecked);
  });

  it('the address has to name an element with several profiles', async () => {
    const single = { amount: of('Quantity', [SQ]) };
    await expect(check(single, {}, { settings: { skip: [AT_AMOUNT] } })).rejects.toThrow(
      'no profile at "amount" in schema T',
    );
    await expect(
      check(EITHER, {}, { settings: { skip: [{ rule: 'profile', schema: T, path: 'nope' }] } }),
    ).rejects.toThrow('schema T has no element "nope"');
  });

  it('skip one candidate by its canonical: it is not tried, and fs704 is not claimed', async () => {
    const settings = { skip: [{ rule: 'profile', key: SQ }] } satisfies ValidateSettings;
    const fails = await check(EITHER, NONE, { settings });
    expect(fails.issues).toEqual([]);
    expect(fails.notChecked).toEqual([{ rule: 'profile', key: SQ, count: 1 }]);
    // The other one is still applied when the value conforms to it.
    const fits = await check(
      EITHER,
      { amount: { value: 1, comparator: '<', code: 'x' } },
      { settings },
    );
    expect(fits.issues).toEqual([]);
    expect(fits.deferred).toEqual(['terminology amount.code']);
  });

  it('severity: fs704 as a warning comes alone', async () => {
    const r = await check(EITHER, NONE, {
      settings: { severity: [{ rule: 'profile', level: 'warning' }] },
    });
    expect(r.valid).toBe(true);
    expect(r.issues).toEqual(['fs704/warning amount']);
    const byAddress = await check(EITHER, NONE, {
      settings: { severity: [{ ...AT_AMOUNT, level: 'information' }] },
    });
    expect(byAddress.issues).toEqual(['fs704/information amount']);
  });
});

describe('several profiles of a type: a list inside a candidate', () => {
  const OUTER = { box: of('Box', [BOX_A, BOX_B]) };

  it('the inner list is decided inside the trial of the outer candidate', async () => {
    const r = await check(OUTER, { box: { amount: { unit: 'mg' } } }, { fail: ['sq-w'] });
    expect(r.issues).toEqual(['fs601/warning box.amount']);
    expect(r.paths[0]).toEqual([
      'T (resourceType) → box → profile BoxA → amount → profile SimpleQuantity',
    ]);
  });

  it('a candidate whose inner list matches nothing does not fit; another one may', async () => {
    const r = await check(OUTER, { box: { name: 'n', amount: { comparator: '<' } } });
    expect(r.issues).toEqual([]);
  });

  it('no candidate fits: the inner fs704 is among the findings of its candidate', async () => {
    const r = await check(OUTER, { box: { amount: { comparator: '<' } } });
    expect(r.issues).toEqual([
      'fs704/error box',
      'fs704/error box.amount',
      'fs207/error box.amount.comparator',
      'fs301/error box.amount.value',
      'fs301/error box.name',
    ]);
    expect(r.rules.slice(0, 2)).toEqual([
      { rule: 'profile', schema: T, path: 'box' },
      { rule: 'profile', schema: BOX_A, path: 'amount' },
    ]);
  });

  it('a list inside a single profile works the same', async () => {
    const single = { box: of('Box', [BOX_A]) };
    const r = await check(single, { box: { amount: { comparator: '<' } } });
    expect(r.issues).toEqual([
      'fs704/error box.amount',
      'fs207/error box.amount.comparator',
      'fs301/error box.amount.value',
    ]);
  });
});

// The profiles and resources the Java validator (7.0.10) was run on: the verdict is the
// same for each resource below.
const REAL = packageAvailable('hl7.fhir.r4.core');

describe.skipIf(!REAL)('several profiles of a type: on R4 core, as compared with Java', () => {
  const profile = (name: string, type: string, element: object): StructureDefinition =>
    ({
      resourceType: 'StructureDefinition',
      url: `http://t/${name}`,
      name,
      status: 'active',
      kind: type === 'Address' ? 'complex-type' : 'resource',
      abstract: false,
      type,
      baseDefinition: `${H}${type}`,
      derivation: 'constraint',
      differential: { element: [element] },
    }) as unknown as StructureDefinition;
  const several = (path: string, code: string, names: string[]) => ({
    id: path,
    path,
    type: [{ code, profile: names.map((name) => `http://t/${name}`) }],
  });
  const definitions = [
    profile('P', 'Patient', several('Patient.address', 'Address', ['A1', 'A2'])),
    profile('A1', 'Address', { id: 'Address.use', path: 'Address.use', min: 1 }),
    profile('A2', 'Address', { id: 'Address.type', path: 'Address.type', min: 1 }),
    profile('PM', 'Patient', several('Patient.address', 'Address', ['A1', 'Missing'])),
    profile('B', 'Bundle', several('Bundle.entry.resource', 'Patient', ['PA', 'PB'])),
    profile('PA', 'Patient', { id: 'Patient.birthDate', path: 'Patient.birthDate', min: 1 }),
    profile('PB', 'Patient', { id: 'Patient.gender', path: 'Patient.gender', min: 1 }),
  ];
  const local = new Map(definitions.map((d) => [d.url, translate(d)]));
  const context = REAL
    ? packageContext(['hl7.fhir.r4.core'], definitions, { fhirpath: false })
    : null;
  const run = async (name: string, data: object) => {
    const ctx = await (context as ReturnType<typeof packageContext>);
    const result = await validate(ctx, data, { profiles: [`http://t/${name}`] });
    return result.issues.map((i) => `${i.code}/${i.severity} ${i.path.join('.')}`);
  };
  const patient = (address: object[]) => ({ resourceType: 'Patient', id: 'p', address });
  const bundle = (resource: { resourceType: string }) => ({
    resourceType: 'Bundle',
    id: 'b',
    type: 'collection',
    entry: [{ fullUrl: `http://e.org/${resource.resourceType}/1`, resource }],
  });

  it('translate() keeps the several profiles next to the type', () => {
    expect(local.get('http://t/P')?.elements?.address).toMatchObject({
      type: 'Address',
      profiles: [{ schema: 'http://t/A1' }, { schema: 'http://t/A2' }],
    });
    expect(local.get('http://t/B')?.elements?.entry?.elements?.resource).toMatchObject({
      type: 'Patient',
      profiles: [{ schema: 'http://t/PA' }, { schema: 'http://t/PB' }],
    });
  });

  it('a datatype: one, both, none, two values, absent', async () => {
    expect(await run('P', patient([{ use: 'home' }]))).toEqual([]);
    expect(await run('P', patient([{ use: 'home', type: 'postal' }]))).toEqual([]);
    expect(await run('P', patient([{ text: 'x' }]))).toEqual([
      'fs704/error address.0',
      'fs301/error address.0.use',
      'fs301/error address.0.type',
    ]);
    expect(await run('P', patient([{ use: 'home' }, { text: 'x' }]))).toEqual([
      'fs704/error address.1',
      'fs301/error address.1.use',
      'fs301/error address.1.type',
    ]);
    expect(await run('P', { resourceType: 'Patient', id: 'p' })).toEqual([]);
  });

  // Java differs here: it says "unable to find a match" too, and repeats the error of
  // the format for every candidate.
  it('a wrong value inside is reported once; fs704 only when no profile fits besides', async () => {
    const period = { start: 'not-a-date' };
    expect(await run('P', patient([{ use: 'home', period }]))).toEqual([
      'fs108/error address.0.period.start',
    ]);
    expect(await run('P', patient([{ text: 'x', period }]))).toEqual([
      'fs704/error address.0',
      'fs301/error address.0.use',
      'fs301/error address.0.type',
      'fs108/error address.0.period.start',
    ]);
  });

  // Java differs here: an unknown profile is an error there, and "unable to find a
  // match" comes with it.
  it('a candidate that is not loaded is a warning for each value', async () => {
    expect(await run('PM', patient([{ use: 'home' }]))).toEqual(['fs701/warning address.0']);
    expect(await run('PM', patient([{ text: 'x' }]))).toEqual(['fs701/warning address.0']);
  });

  it('a resource in a Bundle entry: one, both, none', async () => {
    expect(await run('B', bundle({ resourceType: 'Patient', id: '1', gender: 'male' }))).toEqual(
      [],
    );
    expect(
      await run(
        'B',
        bundle({ resourceType: 'Patient', id: '1', gender: 'male', birthDate: '2000-01-01' }),
      ),
    ).toEqual([]);
    expect(await run('B', bundle({ resourceType: 'Patient', id: '1' }))).toEqual([
      'fs704/error entry.0.resource',
      'fs301/error entry.0.resource.birthDate',
      'fs301/error entry.0.resource.gender',
    ]);
  });

  // Java reports the type of the resource as not valid for the slot; here the profiles
  // of another resource type are left aside, and what is left is "none of them".
  it('a resource of another type conforms to none of them', async () => {
    expect(await run('B', bundle({ resourceType: 'Organization', id: '1' }))).toEqual([
      'fs704/error entry.0.resource',
    ]);
  });
});
