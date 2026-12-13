import { describe, expect, it } from 'bun:test';
import type { FHIRSchema } from '../../src/converter/types';
import {
  createTerminology,
  type DeferredEngines,
  readValidateCode,
  type TerminologyResult,
  terminologyKey,
  type ValidateSettings,
  validate,
  validateCodeParameters,
} from '../../src/index';
import { validateWith } from '../test-helpers';

// A Coding no binding judges — none, or an example one — is checked against its own code
// system, as the Java validator does (checkCodedElement → CodeSystem/$validate-code): the
// code is there (fs505), the display is one the system has for it (fs504). DESIGN.md §5.21.

const U = 'http://example.org/StructureDefinition/';
const LOINC = 'http://loinc.org';
const type = (name: string, more: Record<string, unknown>) =>
  ({ url: `${U}${name}`, name, type: name, kind: 'complex-type', class: 'type', ...more }) as never;
const resource = (name: string, more: Record<string, unknown>) =>
  type(name, { kind: 'resource', class: 'resource', base: 'Resource', ...more });

const schemas: Record<string, FHIRSchema> = {
  Resource: type('Resource', {
    kind: 'resource',
    class: 'resource',
    elements: { resourceType: { type: 'code' }, id: { type: 'id' } },
  }),
  Thing: resource('Thing', {
    elements: {
      coded: { type: 'Coding' },
      sample: { type: 'Coding', binding: { strength: 'example', valueSet: 'urn:vs:samples' } },
      bound: { type: 'Coding', binding: { strength: 'required', valueSet: 'urn:vs:letters' } },
      wide: { type: 'Coding', binding: { strength: 'extensible', valueSet: 'urn:vs:letters' } },
      concept: { type: 'CodeableConcept' },
      boundConcept: {
        type: 'CodeableConcept',
        binding: { strength: 'preferred', valueSet: 'urn:vs:letters' },
      },
      codings: { type: 'Coding', array: true },
      amount: { type: 'Quantity' },
    },
  }),
  Quantity: type('Quantity', {
    elements: {
      value: { type: 'decimal' },
      unit: { type: 'string' },
      system: { type: 'uri' },
      code: { type: 'code' },
    },
  }),
  Coding: type('Coding', {
    elements: {
      system: { type: 'uri' },
      version: { type: 'string' },
      code: { type: 'code' },
      display: { type: 'string' },
    },
  }),
  CodeableConcept: type('CodeableConcept', {
    elements: { coding: { type: 'Coding', array: true }, text: { type: 'string' } },
  }),
};
const byUrl = new Map(Object.values(schemas).map((s) => [s.url, s]));
const resolve = (ref: string) => schemas[ref] ?? byUrl.get(ref);

const thing = (more: Record<string, unknown>) => ({ resourceType: 'Thing', ...more });
const height = (display?: string) => ({
  system: LOINC,
  code: '8302-2',
  ...(display === undefined ? {} : { display }),
});

const collect = async (data: unknown, settings?: ValidateSettings) => {
  const r = await validate({ resolve, settings }, [], data, { fhirpath: false });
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
    const r = await validate({ resolve }, [], thing({ coded: { ...height(), version: '2.77' } }), {
      fhirpath: false,
    });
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
    validateWith({ resolve, settings }, [], data, { fhirpath: false, ...loinc(asked) });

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
    expect(readValidateCode(out, height(), true)).toBe('unknown');
  });

  it('… invalid-code of a value set question is not read that way', () => {
    const out = parameters(result(false), issues(['invalid-code']));
    expect(readValidateCode(out, height(), false)).toBe('unknown');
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
