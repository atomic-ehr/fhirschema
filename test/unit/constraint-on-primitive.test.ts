import { describe, expect, it } from 'bun:test';
import { validate } from '../../src/index';
import {
  DEFAULT_CONFIG,
  type FHIRPathEvaluator,
  type FHIRPathNode,
  type ValidateSettings,
} from '../../src/validator/index';
import { packageAvailable, packageContext, type SdRows, sd, testContext } from '../support/sd';

// An invariant may be written on an element of a primitive type (us-core-1 on
// `effectiveDateTime`, eld-3 on `ElementDefinition.max`). It is evaluated on the value.

const U = 'http://example.org/StructureDefinition/';
const rule = (key: string, expression: string, severity = 'error') => ({
  key,
  expression,
  human: expression,
  severity,
});

// A type is asked for by the core url of its code: Thing lives there.
const thing = sd({ type: 'Thing' }, {
  'Thing.code': {
    min: 0,
    max: '1',
    type: [{ code: 'code' }],
    constraint: [rule('code-1', "matches('^[a-z]+$')")],
  },
  'Thing.tags': {
    min: 0,
    max: '*',
    type: [{ code: 'string' }],
    constraint: [rule('tag-1', '$this.length() <= 3')],
  },
  'Thing.born': {
    min: 0,
    max: '1',
    type: [{ code: 'date' }],
    constraint: [rule('born-1', '$this.toString().length() = 10')],
  },
  'Thing.note': {
    min: 0,
    max: '1',
    type: [{ code: 'string' }],
    constraint: [rule('note-1', 'length() <= 3', 'warning')],
  },
  'Thing.odd': {
    min: 0,
    max: '1',
    type: [{ code: 'string' }],
    constraint: [rule('odd-1', 'noSuchFunction()')],
  },
} as SdRows);
const thingProfile = sd({ type: 'Thing', url: `${U}ThingProfile`, base: 'Thing' }, {
  'Thing.code': { constraint: [rule('prof-1', "startsWith('a')")] },
} as SdRows);
const ctx = (options: { settings?: ValidateSettings; fhirpath?: FHIRPathEvaluator | false } = {}) =>
  testContext([thing, thingProfile], options);

const THING = thing.url;
const brief = (r: {
  issues: Array<{ code: string; path: (string | number)[]; expected?: unknown }>;
}) => r.issues.map((i) => `${i.code} ${i.path.join('.')} ${String(i.expected)}`);

describe('an invariant on a primitive element', () => {
  it('is evaluated on the value', async () => {
    const bad = await validate(await ctx(), {
      resourceType: 'Thing',
      code: 'ABC',
      born: '2020-01',
    });
    expect(brief(bad)).toEqual(['fs601 code code-1', 'fs601 born born-1']);
    expect(bad.valid).toBe(false);

    const ok = await validate(await ctx(), {
      resourceType: 'Thing',
      code: 'abc',
      born: '2020-01-01',
    });
    expect(ok.issues).toEqual([]);
  });

  it('the issue is addressed like any other rule of the element', async () => {
    const r = await validate(await ctx(), { resourceType: 'Thing', code: 'ABC' });
    expect(r.issues[0]).toMatchObject({
      code: 'fs601',
      severity: 'error',
      path: ['code'],
      schema: THING,
      rule: { rule: 'constraint', schema: THING, path: 'code', key: 'code-1' },
      message: "matches('^[a-z]+$')",
    });
  });

  it('every item of a repeating element is checked on its own', async () => {
    const r = await validate(await ctx(), { resourceType: 'Thing', tags: ['ab', 'abcd', 'abcde'] });
    expect(brief(r)).toEqual(['fs601 tags.1 tag-1', 'fs601 tags.2 tag-1']);
  });

  it('keeps the severity the definition states', async () => {
    const r = await validate(await ctx(), { resourceType: 'Thing', note: 'too long' });
    expect(r.issues.map((i) => `${i.code} ${i.severity}`)).toEqual(['fs601 warning']);
    expect(r.valid).toBe(true);
  });

  it('an invariant a profile adds to an element of its base runs too', async () => {
    const r = await validate(
      await ctx(),
      {
        resourceType: 'Thing',
        code: 'xyz',
      },
      { profiles: [thingProfile.url] },
    );
    expect(brief(r)).toEqual(['fs601 code prof-1']);
    expect(r.issues[0]?.schema).toBe(`${U}ThingProfile`);
  });

  it('an expression the engine cannot evaluate is a warning, once per validation', async () => {
    const r = await validate(await ctx(), { resourceType: 'Thing', odd: 'x' });
    expect(r.issues.map((i) => `${i.code} ${i.severity} ${i.path.join('.')}`)).toEqual([
      'fs602 warning odd',
    ]);
    expect(r.valid).toBe(true);
  });
});

describe('what the engine is asked', () => {
  async function asked(data: unknown, settings?: ValidateSettings) {
    const calls: Array<{ expression: string; value: unknown; node?: FHIRPathNode }> = [];
    const engine: FHIRPathEvaluator = {
      evaluate(expression, value, _context, node) {
        calls.push({ expression, value, node });
        return [true];
      },
    };
    const result = await validate(await ctx({ settings, fhirpath: engine }), data);
    return { calls, result };
  }

  it('the value itself, with the type of the element', async () => {
    const { calls } = await asked({ resourceType: 'Thing', born: '2020-01-01', tags: ['a', 'b'] });
    expect(calls).toEqual([
      { expression: '$this.toString().length() = 10', value: '2020-01-01', node: { type: 'date' } },
      { expression: '$this.length() <= 3', value: 'a', node: { type: 'string' } },
      { expression: '$this.length() <= 3', value: 'b', node: { type: 'string' } },
    ]);
  });

  it('%context is the value, %resource the resource that holds it', async () => {
    const seen: unknown[] = [];
    const engine: FHIRPathEvaluator = {
      evaluate(_expression, _value, context) {
        seen.push(context);
        return [true];
      },
    };
    const data = { resourceType: 'Thing', code: 'abc' };
    await validate(await ctx({ fhirpath: engine }), data);
    expect(seen).toEqual([{ resource: data, rootResource: data, context: 'abc' }]);
  });

  it('nothing for a value that is not well-formed: the format issue is enough', async () => {
    const { calls, result } = await asked({ resourceType: 'Thing', born: '2020-13-45' });
    expect(calls).toEqual([]);
    expect(brief(result)).toEqual(['fs107 born date']);
  });

  it('nothing for an element that has only extensions', async () => {
    const { calls, result } = await asked({
      resourceType: 'Thing',
      _code: { id: 'c' },
      tags: ['ab', null],
      _tags: [null, { id: 't' }],
    });
    expect(calls.map((c) => c.value)).toEqual(['ab']);
    expect(result.issues).toEqual([]);
  });

  it('nothing for a skipped invariant: it is listed in notChecked', async () => {
    const { calls, result } = await asked(
      { resourceType: 'Thing', code: 'ABC', tags: ['abcd'] },
      {
        skip: [
          ...DEFAULT_CONFIG.skip,
          { rule: 'constraint', schema: THING, path: 'code', key: 'code-1' },
        ],
      },
    );
    expect(calls.map((c) => c.expression)).toEqual(['$this.length() <= 3']);
    expect(result.notChecked).toEqual([
      { rule: 'constraint', schema: THING, path: 'code', key: 'code-1', count: 1 },
    ]);
  });

  it('nothing with `fhirpath: false`', async () => {
    const r = await validate(await ctx({ fhirpath: false }), {
      resourceType: 'Thing',
      code: 'ABC',
    });
    expect(r.issues).toEqual([]);
  });
});

const REAL = packageAvailable('hl7.fhir.r4.core');

describe.skipIf(!REAL)('on the published R4 definitions', () => {
  const r4 = (settings?: ValidateSettings) =>
    packageContext(['hl7.fhir.r4.core'], [], settings ? { settings } : {});
  const NARRATIVE = 'http://hl7.org/fhir/StructureDefinition/Narrative';
  const keys = (r: { issues: Array<{ code: string; rule?: { key?: string } }> }, code: string) =>
    r.issues.filter((i) => i.code === code).map((i) => i.rule?.key);

  // eld-3 on ElementDefinition.max: `empty() or ($this = '*') or (toInteger() >= 0)`.
  it('eld-3: `max` is "*" or a non-negative integer', async () => {
    const profile = (max: string) => ({
      resourceType: 'StructureDefinition',
      url: 'http://example.org/StructureDefinition/p',
      name: 'P',
      status: 'draft',
      kind: 'resource',
      abstract: false,
      type: 'Patient',
      baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Patient',
      derivation: 'constraint',
      differential: { element: [{ id: 'Patient.name', path: 'Patient.name', max }] },
    });
    const violated = async (max: string) => {
      const r = await validate(await r4(), profile(max));
      return r.issues
        .filter((i) => i.code === 'fs601' && i.severity !== 'warning')
        .map((i) => `${i.rule?.key} ${i.path.join('.')}`);
    };
    for (const max of ['*', '0', '3']) expect(await violated(max)).toEqual([]);
    for (const max of ['-1', 'many']) {
      expect(await violated(max)).toEqual(['eld-3 differential.element.0.max']);
    }
  });

  const patient = {
    resourceType: 'Patient',
    text: { status: 'generated', div: '<div xmlns="http://www.w3.org/1999/xhtml">x</div>' },
  };

  // txt-1 / txt-2 call htmlChecks(), which the default engine does not have.
  it('txt-1 and txt-2 on Narrative.div are skipped by default', async () => {
    const r = await validate(await r4(), patient);
    expect(r.issues).toEqual([]);
    expect(r.notChecked?.filter((n) => n.schema === NARRATIVE)).toEqual([
      { rule: 'constraint', schema: NARRATIVE, path: 'div', key: 'txt-1', count: 1 },
      { rule: 'constraint', schema: NARRATIVE, path: 'div', key: 'txt-2', count: 1 },
    ]);
  });

  it('with a skip list that leaves them out they are reported as not evaluated', async () => {
    const r = await validate(
      await r4({ skip: [{ rule: 'constraint', key: ['ele-1', 'ext-1'] }] }),
      patient,
    );
    expect(keys(r, 'fs602')).toEqual(['txt-1', 'txt-2']);
    expect(r.valid).toBe(true);
  });
});
