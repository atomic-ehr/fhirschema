import { describe, expect, it } from 'bun:test';
import type { StructureDefinition } from '../../src/converter/types';
import {
  createTerminology,
  type DeferredEngines,
  readValidateCode,
  resolveDeferred,
  type TerminologyResult,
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
    'Thing.codings': t('Coding', '*'),
    'Thing.amount': t('Quantity'),
  },
);
const TYPES: StructureDefinition[] = [
  Thing,
  complex('Quantity', {
    'Quantity.value': t('decimal'),
    'Quantity.unit': t('string'),
    'Quantity.system': t('uri'),
    'Quantity.code': t('code'),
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
  } & Partial<Pick<DeferredEngines, 'terminology'>> = {},
  answer = true,
) => {
  const { profiles = [], settings, terminology } = options;
  const ctx = await testContext([...TYPES, ...profiles], {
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
        ? `code ${d.path.join('.')} ${d.value.system}|${d.value.code}${d.value.display === undefined ? '' : ` '${d.value.display}'`}${d.severity ? ` ${d.severity}` : ''}`
        : d.type === 'terminology'
          ? `binding ${d.path.join('.')} ${d.valueSet}`
          : `ref ${d.path.join('.')}`,
    ),
    notChecked: r.notChecked ?? [],
  };
};

// An engine that knows LOINC 8302-2 'Body height', and nothing of other systems.
function loinc(asked: string[] = []): Pick<DeferredEngines, 'terminology'> {
  return {
    terminology: {
      validateCode(valueSet, value, ctx) {
        asked.push(`${valueSet ?? '-'} ${ctx.type} ${JSON.stringify(value)}`);
        if (valueSet !== undefined) return 'in';
        const c = value as { system?: string; code?: string; display?: string };
        if (c.system !== LOINC) return 'unknown';
        if (c.code !== '8302-2') return 'not-in';
        if (c.display !== undefined && c.display !== 'Body height') {
          return {
            verdict: 'in',
            displayMismatch: { provided: c.display, canonical: 'Body height' },
          } as TerminologyResult;
        }
        return 'in';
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

  it('the codings of a CodeableConcept a binding judges are not asked about again', async () => {
    const r = await collect(thing({ boundConcept: { coding: [height()] } }));
    expect(r.asked).toEqual(['binding boundConcept urn:vs:letters']);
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

  it('a Quantity has a system and a code, yet it is not a Coding: not asked', async () => {
    const r = await collect(
      thing({ amount: { value: 1, unit: 'cm', system: 'http://unitsofmeasure.org', code: 'cm' } }),
    );
    expect(r.asked).toEqual([]);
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
