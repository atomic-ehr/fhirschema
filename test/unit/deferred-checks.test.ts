import { describe, expect, it } from 'bun:test';
import type { ValidationResult } from '../../src/converter/types';
import {
  type CodeRequest,
  type Deferred,
  type DeferredEngines,
  type ReferenceVerdict,
  resolveDeferred as answer,
  type TerminologyResult,
  type ValidateOptions,
  type ValidateSettings,
  validate,
} from '../../src/index';
import { CORE, sd, testContext } from '../support/sd';

// Checks that need a terminology service or a store of resources are not made by the
// walk: it collects them (`result.deferred`), and they are answered afterwards by
// `resolveDeferred`. `validate` itself takes no engine. docs/deferred-checks.md.

// The types are named by `resourceType` (and inside Bundle entries and `contained`):
// a type name is looked up as a core url, so the test types have one.
const U = CORE;
const THING = `${U}Thing`;
const t = (code: string, max = '1') => ({ min: 0, max, type: [{ code }] });
const bound = (strength: string, valueSet: string, valueType = 'code') => ({
  ...t(valueType),
  binding: { strength, valueSet },
});
const resource = (type: string, rows: Record<string, unknown> = {}) =>
  sd({ type, url: `${U}${type}`, base: `${U}Resource` }, rows as never);
const complex = (type: string, rows: Record<string, unknown>) =>
  sd({ type, url: `${U}${type}`, kind: 'complex-type' }, rows as never);

const DEFINITIONS = [
  sd({ type: 'Resource', url: `${U}Resource` }, { 'Resource.id': t('id') }),
  resource('Thing', {
    'Thing.id': t('id'),
    'Thing.contained': t('Resource', '*'),
    'Thing.code': bound('required', 'urn:vs:letters'),
    'Thing.again': bound('required', 'urn:vs:letters'),
    'Thing.state': bound('extensible', 'urn:vs:states'),
    'Thing.mood': bound('preferred', 'urn:vs:moods'),
    // The value set of `code`, under another strength.
    'Thing.liked': bound('preferred', 'urn:vs:letters'),
    'Thing.sample': bound('example', 'urn:vs:samples'),
    'Thing.coded': bound('required', 'urn:vs:codings', 'Coding'),
    'Thing.owner': {
      min: 0,
      max: '1',
      type: [{ code: 'Reference', targetProfile: [THING, `${U}Other`] }],
    },
    'Thing.helpers': t('Reference', '*'),
  }),
  resource('Other', { 'Other.id': t('id') }),
  complex('Coding', {
    'Coding.system': t('uri'),
    'Coding.code': t('code'),
    'Coding.display': t('string'),
  }),
  complex('Reference', { 'Reference.reference': t('string') }),
  resource('Bundle', {
    'Bundle.id': t('id'),
    'Bundle.entry': { min: 0, max: '*' },
    'Bundle.entry.fullUrl': t('uri'),
    'Bundle.entry.resource': t('Resource'),
  }),
];
const context = (engines: Engines = {}, settings?: ValidateSettings) =>
  testContext(DEFINITIONS, { fhirpath: false, ...engines, ...(settings ? { settings } : {}) });
// The deferred checks of one or many results, answered by these engines.
async function resolveDeferred(
  input: ValidationResult,
  engines: Engines,
): Promise<ValidationResult>;
async function resolveDeferred(
  input: ValidationResult[],
  engines: Engines,
): Promise<ValidationResult[]>;
async function resolveDeferred(input: ValidationResult | ValidationResult[], engines: Engines) {
  const ctx = await context(engines);
  return Array.isArray(input) ? answer(ctx, input) : answer(ctx, input);
}

const IN: Record<string, string[]> = {
  'urn:vs:letters': ['a', 'b'],
  'urn:vs:states': ['CA'],
  'urn:vs:moods': ['calm'],
};

// Engines that record what they are asked.
function engines(missing: string[] = []) {
  const asked: string[] = [];
  const looked: string[] = [];
  const options: Engines = {
    terminology: {
      validateCode(valueSet, value) {
        asked.push(`${valueSet} ${JSON.stringify(value)}`);
        return IN[valueSet]?.includes(String(value)) ? 'in' : 'not-in';
      },
    },
    references: {
      resolve(reference) {
        looked.push(reference);
        return missing.includes(reference) ? 'unresolved' : 'resolved';
      },
    },
  };
  return { asked, looked, options };
}
const brief = (r: { issues: Array<{ code: string; severity?: string; path: unknown[] }> }) =>
  r.issues.map((i) => `${i.code} ${i.severity} ${i.path.join('.')}`);
const what = (deferred: Deferred[] | undefined) =>
  (deferred ?? []).map((d) =>
    d.type === 'terminology'
      ? `code ${d.path.join('.')} ${JSON.stringify(d.value)} in ${d.valueSet} (${d.strength})`
      : `ref ${d.path.join('.')} ${d.reference}`,
  );
type Engines = Pick<DeferredEngines, 'terminology' | 'references'>;
// `validate`, then — when engines are given — `resolveDeferred` with them.
const check = async (data: unknown, engines: Engines = {}, settings?: ValidateSettings) => {
  const ctx = await context(engines, settings);
  const result = await validate(ctx, data);
  return engines.terminology || engines.references ? answer(ctx, result) : result;
};

const thing = (more: Record<string, unknown> = {}) => ({ resourceType: 'Thing', ...more });
const full = thing({
  code: 'x',
  state: 'ZZ',
  mood: 'grim',
  sample: 'anything',
  owner: { reference: 'Thing/1' },
});

describe('with no engines: the walk collects, the result lists', () => {
  it('every binding and every reference to another resource is in `deferred`', async () => {
    const r = await check(full);
    expect({ valid: r.valid, issues: r.issues }).toEqual({ valid: true, issues: [] });
    expect(what(r.deferred)).toEqual([
      'code code "x" in urn:vs:letters (required)',
      'code state "ZZ" in urn:vs:states (extensible)',
      'code mood "grim" in urn:vs:moods (preferred)',
      // `sample` has an example binding: never a check.
      'ref owner.reference Thing/1',
    ]);
  });

  it('a check says what to ask and which rule it is', async () => {
    const r = await check(thing({ code: 'x', owner: { reference: 'Thing/1' } }));
    expect(r.deferred).toEqual([
      {
        type: 'terminology',
        path: ['code'],
        value: 'x',
        valueType: 'code',
        valueSet: 'urn:vs:letters',
        strength: 'required',
        schema: THING,
        rule: { rule: 'binding', schema: THING, path: 'code' },
        // Why the rule applied here, as on an issue (test/unit/validation-state.test.ts).
        schemaPaths: [
          [
            { step: 'root', schema: THING, via: 'resourceType' },
            { step: 'element', name: 'code' },
          ],
        ],
      },
      {
        type: 'reference',
        path: ['owner', 'reference'],
        reference: 'Thing/1',
        // No `targetProfiles`: the element allows the type `Thing` itself, so any Thing
        // will do (test/unit/reference-target-profiles.test.ts has the other case).
        rule: { rule: 'reference', schema: THING, path: 'owner' },
        schemaPaths: [
          [
            { step: 'root', schema: THING, via: 'resourceType' },
            { step: 'element', name: 'owner' },
          ],
        ],
      },
    ]);
  });

  it('the value goes as it is in the resource, with its type', async () => {
    const coded = { system: 'urn:s', code: 'k' };
    const r = await check(thing({ coded }));
    expect(r.deferred).toMatchObject([{ value: coded, valueType: 'Coding' }]);
  });

  it('nothing to ask: no `deferred` at all', async () => {
    expect((await check(thing())).deferred).toBeUndefined();
  });

  it('the list survives JSON', async () => {
    const r = await check(full);
    expect(JSON.parse(JSON.stringify(r.deferred))).toEqual(r.deferred as never);
  });
});

describe('answered with engines: resolveDeferred', () => {
  it('the checks are answered after the walk: a finding per strength', async () => {
    const e = engines(['Thing/1']);
    const r = await check(full, e.options);
    expect(brief(r)).toEqual([
      'fs501 error code',
      'fs503 warning state',
      'fs502 information mood',
      'fs1002 warning owner.reference',
    ]);
    expect(r.valid).toBe(false);
    expect(r.deferred).toBeUndefined();
  });

  it('a code in its value set, a reference that resolves: nothing', async () => {
    const e = engines();
    const r = await check(
      thing({ code: 'a', state: 'CA', owner: { reference: 'Thing/1' } }),
      e.options,
    );
    expect({ issues: r.issues, asked: e.asked, looked: e.looked }).toEqual({
      issues: [],
      asked: ['urn:vs:letters "a"', 'urn:vs:states "CA"'],
      looked: ['Thing/1'],
    });
  });

  it('only one engine: the other kind stays deferred', async () => {
    const e = engines();
    const r = await check(full, { terminology: e.options.terminology });
    expect(brief(r)).toEqual(['fs501 error code', 'fs503 warning state', 'fs502 information mood']);
    expect(what(r.deferred)).toEqual(['ref owner.reference Thing/1']);
    const refs = await check(full, { references: e.options.references });
    expect(refs.issues).toEqual([]);
    expect(what(refs.deferred)).toHaveLength(3);
  });

  it('`unknown` says nothing', async () => {
    const r = await check(full, {
      terminology: { validateCode: () => 'unknown' },
      references: { resolve: () => 'unknown' },
    });
    expect({ issues: r.issues, deferred: r.deferred }).toEqual({ issues: [], deferred: undefined });
  });

  it('a display the code system does not have for the code: fs504', async () => {
    const coded = { system: 'urn:s', code: 'k', display: 'Kay' };
    const r = await check(thing({ coded }), {
      terminology: {
        validateCode: () => ({
          verdict: 'in',
          displayMismatch: { provided: 'Kay', canonical: 'K' },
        }),
      },
    });
    expect(r.issues).toMatchObject([
      { code: 'fs504', severity: 'error', path: ['coded'], expected: 'K', got: 'Kay' },
    ]);
  });
});

describe('the same question is asked once', () => {
  it('one code in one value set, however many elements hold it', async () => {
    const e = engines();
    const r = await check(thing({ code: 'x', again: 'x', state: 'x' }), e.options);
    // `code` and `again` bind the same value set: one question, two findings.
    expect(e.asked).toEqual(['urn:vs:letters "x"', 'urn:vs:states "x"']);
    expect(brief(r)).toEqual(['fs501 error code', 'fs501 error again', 'fs503 warning state']);
  });

  it('another value is another question', async () => {
    const e = engines();
    await check(thing({ code: 'x', again: 'y' }), e.options);
    expect(e.asked).toEqual(['urn:vs:letters "x"', 'urn:vs:letters "y"']);
  });

  it('one reference, however many times it is written', async () => {
    const e = engines(['Thing/9']);
    const r = await check(
      thing({
        owner: { reference: 'Thing/9' },
        helpers: [{ reference: 'Thing/9' }, { reference: 'Thing/2' }],
      }),
      e.options,
    );
    expect(e.looked).toEqual(['Thing/9', 'Thing/2']);
    expect(brief(r)).toEqual([
      'fs1002 warning owner.reference',
      'fs1002 warning helpers.0.reference',
    ]);
  });
});

describe('an engine that takes a batch', () => {
  it('validateCodes gets every distinct question in one call', async () => {
    const calls: CodeRequest[][] = [];
    const r = await check(thing({ code: 'x', again: 'x', state: 'CA' }), {
      terminology: {
        validateCode: () => {
          throw new Error('not asked one by one');
        },
        validateCodes(requests) {
          calls.push(requests);
          return requests.map(
            (q): TerminologyResult => (IN[q.valueSet]?.includes(String(q.value)) ? 'in' : 'not-in'),
          );
        },
      },
    });
    expect(calls).toEqual([
      [
        { valueSet: 'urn:vs:letters', value: 'x', type: 'code', strength: 'required' },
        { valueSet: 'urn:vs:states', value: 'CA', type: 'code', strength: 'extensible' },
      ],
    ]);
    expect(brief(r)).toEqual(['fs501 error code', 'fs501 error again']);
  });

  it('one code in one value set is one question, whatever the strengths of its bindings', async () => {
    const calls: CodeRequest[][] = [];
    const single: unknown[][] = [];
    const data = thing({ code: 'x', liked: 'x' });
    const batch = await check(data, {
      terminology: {
        validateCode: () => {
          throw new Error('not asked one by one');
        },
        validateCodes(requests) {
          calls.push(requests);
          return requests.map((): TerminologyResult => 'not-in');
        },
      },
    });
    // Asked once, as the first binding asks; each binding reads the answer at its own level.
    expect(calls).toEqual([
      [{ valueSet: 'urn:vs:letters', value: 'x', type: 'code', strength: 'required' }],
    ]);
    expect(brief(batch)).toEqual(['fs501 error code', 'fs502 information liked']);

    const one = await check(data, {
      terminology: {
        validateCode(valueSet, value, ctx) {
          single.push([valueSet, value, ctx.strength]);
          return 'not-in';
        },
      },
    });
    expect(single).toEqual([['urn:vs:letters', 'x', 'required']]);
    expect(brief(one)).toEqual(brief(batch));
  });

  it('resolveMany gets every distinct reference in one call', async () => {
    const calls: string[][] = [];
    const r = await check(
      thing({
        owner: { reference: 'Thing/9' },
        helpers: [{ reference: 'Thing/9' }, { reference: 'Thing/2' }],
      }),
      {
        references: {
          resolve: () => {
            throw new Error('not asked one by one');
          },
          resolveMany(references) {
            calls.push(references);
            return references.map(
              (x): ReferenceVerdict => (x === 'Thing/2' ? 'unresolved' : 'resolved'),
            );
          },
        },
      },
    );
    expect(calls).toEqual([['Thing/9', 'Thing/2']]);
    expect(brief(r)).toEqual(['fs1002 warning helpers.1.reference']);
  });

  it('an answer of the wrong length throws', async () => {
    const data = thing({ code: 'x', state: 'CA', owner: { reference: 'Thing/9' } });
    expect(
      check(data, { terminology: { validateCode: () => 'in', validateCodes: () => ['in'] } }),
    ).rejects.toThrow('terminology.validateCodes answered 1 for 2 requests');
    expect(
      check(data, { references: { resolve: () => 'resolved', resolveMany: () => [] } }),
    ).rejects.toThrow('references.resolveMany answered 0 for 1 references');
  });
});

describe('skip, severity and the version manifest are applied when a check is collected', () => {
  const binding = { rule: 'binding', schema: THING, path: 'code' } as const;

  it('a skipped rule is not deferred, and is listed in notChecked', async () => {
    const r = await check(
      full,
      {},
      {
        skip: [binding, { rule: 'reference', schema: THING, path: 'owner' }],
      },
    );
    expect(what(r.deferred)).toEqual([
      'code state "ZZ" in urn:vs:states (extensible)',
      'code mood "grim" in urn:vs:moods (preferred)',
    ]);
    expect(r.notChecked).toEqual([
      { ...binding, count: 1 },
      { rule: 'reference', schema: THING, path: 'owner', count: 1 },
    ]);
  });

  it('the level of `severity` travels with the check to its finding', async () => {
    const settings: ValidateSettings = { severity: [{ ...binding, level: 'warning' }] };
    const later = await check(thing({ code: 'x' }), {}, settings);
    expect(later.deferred).toMatchObject([{ severity: 'warning' }]);
    const e = engines();
    expect(brief(await resolveDeferred(later, e.options))).toEqual(['fs501 warning code']);
    expect(brief(await check(thing({ code: 'x' }), e.options, settings))).toEqual([
      'fs501 warning code',
    ]);
  });

  it('`settings.versions` names the version of the value set that is asked', async () => {
    const r = await check(thing({ code: 'x' }), {}, { versions: ['urn:vs:letters|2.0'] });
    expect(r.deferred).toMatchObject([{ valueSet: 'urn:vs:letters|2.0' }]);
  });
});

describe('references: what is not deferred', () => {
  it('a fragment and a URN', async () => {
    const r = await check(
      thing({
        helpers: [{ reference: '#in' }, { reference: 'urn:uuid:0a' }, { reference: 'Thing/2' }],
      }),
    );
    expect(what(r.deferred)).toEqual(['ref helpers.2.reference Thing/2']);
  });

  it('an entry of the Bundle being validated — found by its fullUrl', async () => {
    const bundle = {
      resourceType: 'Bundle',
      entry: [
        { fullUrl: 'http://example.org/fhir/Thing/1', resource: thing({ id: '1' }) },
        {
          fullUrl: 'http://example.org/fhir/Thing/2',
          resource: thing({
            id: '2',
            helpers: [
              { reference: 'Thing/1' },
              { reference: 'http://example.org/fhir/Thing/1' },
              { reference: 'Thing/2' },
              { reference: 'Thing/3' },
            ],
          }),
        },
      ],
    };
    expect(what((await check(bundle)).deferred)).toEqual([
      'ref entry.1.resource.helpers.3.reference Thing/3',
    ]);
  });

  it('the type of the target is still checked by the walk itself', async () => {
    const r = await check(thing({ owner: { reference: 'Bundle/1' } }));
    expect(brief(r)).toEqual(['fs1001 error owner.reference']);
    // …and whether `Bundle/1` exists is a question all the same.
    expect(what(r.deferred)).toEqual(['ref owner.reference Bundle/1']);
  });
});

describe('a resource inside a resource', () => {
  it('paths are from the root: contained and Bundle entries', async () => {
    const inner = thing({ code: 'x', owner: { reference: 'Thing/7' } });
    expect(what((await check(thing({ contained: [inner] }))).deferred)).toEqual([
      'code contained.0.code "x" in urn:vs:letters (required)',
      'ref contained.0.owner.reference Thing/7',
    ]);
    const bundle = { resourceType: 'Bundle', entry: [{ resource: inner }] };
    const e = engines(['Thing/7']);
    expect(brief(await check(bundle, e.options))).toEqual([
      'fs501 error entry.0.resource.code',
      'fs1002 warning entry.0.resource.owner.reference',
    ]);
  });
});

describe('resolveDeferred: validate now, ask later', () => {
  it('validate() asks no engine: the options that took them are refused, not ignored', async () => {
    const run = async (options: Record<string, unknown>) =>
      validate(await context(), full, options as ValidateOptions);
    await expect(run({ terminology: engines().options.terminology })).rejects.toThrow(
      'fhirschema validator: options.terminology was removed — give it to createContext({ terminology })',
    );
    await expect(run({ referenceResolver: { resolve: () => 'resolved' } })).rejects.toThrow(
      'fhirschema validator: options.referenceResolver was removed — give it to createContext({ references })',
    );
    // `references` was never an option of `validate`: it is not one of those that moved.
    expect((await run({ references: { resolve: () => 'resolved' } })).deferred).toHaveLength(4);
    // Absent or undefined is fine.
    expect((await run({ terminology: undefined })).deferred).toHaveLength(4);
  });

  it('does not change its input; `valid` is counted again', async () => {
    const before = await check(full);
    const copy = structuredClone(before);
    const after = await resolveDeferred(before, engines().options);
    expect(before).toEqual(copy);
    expect({ before: before.valid, after: after.valid }).toEqual({ before: true, after: false });
    expect(after.deferred).toBeUndefined();
  });

  it('a kind with no engine stays deferred, for another call', async () => {
    const e = engines(['Thing/1']);
    const half = await resolveDeferred(await check(full), { terminology: e.options.terminology });
    expect(what(half.deferred)).toEqual(['ref owner.reference Thing/1']);
    const done = await resolveDeferred(half, { references: e.options.references });
    expect(brief(done)).toEqual([
      'fs501 error code',
      'fs503 warning state',
      'fs502 information mood',
      'fs1002 warning owner.reference',
    ]);
    expect(done.deferred).toBeUndefined();
  });

  it('many results at once: one call of the engine for all, each finding in its result', async () => {
    const results = [
      await check(thing({ code: 'x', owner: { reference: 'Thing/9' } })),
      await check(thing({ code: 'a' })),
      await check(thing({ code: 'x', state: 'ZZ', owner: { reference: 'Thing/9' } })),
      await check(thing()),
    ];
    const codeCalls: CodeRequest[][] = [];
    const refCalls: string[][] = [];
    const done = await resolveDeferred(results, {
      terminology: {
        validateCode: () => 'in',
        validateCodes(requests) {
          codeCalls.push(requests);
          return requests.map((q) => (IN[q.valueSet]?.includes(String(q.value)) ? 'in' : 'not-in'));
        },
      },
      references: {
        resolve: () => 'resolved',
        resolveMany(references) {
          refCalls.push(references);
          return references.map(() => 'unresolved' as const);
        },
      },
    });
    expect(codeCalls.map((c) => c.map((q) => `${q.valueSet} ${q.value}`))).toEqual([
      ['urn:vs:letters x', 'urn:vs:letters a', 'urn:vs:states ZZ'],
    ]);
    expect(refCalls).toEqual([['Thing/9']]);
    expect(done.map(brief)).toEqual([
      ['fs501 error code', 'fs1002 warning owner.reference'],
      [],
      ['fs501 error code', 'fs503 warning state', 'fs1002 warning owner.reference'],
      [],
    ]);
    expect(done.map((r) => r.valid)).toEqual([false, true, false, true]);
  });

  it('a result read back from JSON is answered too', async () => {
    const stored = JSON.parse(JSON.stringify(await check(full)));
    expect(brief(await resolveDeferred(stored, engines(['Thing/1']).options))).toEqual([
      'fs501 error code',
      'fs503 warning state',
      'fs502 information mood',
      'fs1002 warning owner.reference',
    ]);
  });
});

describe('resolveDeferred: what an engine cannot tell is not checked, with its reason', () => {
  it('a terminology answer "unknown" with a reason lands in notChecked, not as a pass', async () => {
    const { settle } = await import('../../src/validator/deferred.js');
    const item = {
      type: 'terminology' as const,
      path: ['code'],
      valueSet: 'http://example.org/vs',
      value: 'x',
      strength: 'required',
      rule: { rule: 'binding' as const, schema: 'http://example.org/T', path: 'code' },
    };
    const { found, left, unanswered } = await settle([item as never], {
      terminology: {
        validateCode: async () => ({ verdict: 'unknown', reason: 'https://tx: HTTP 500' }),
      },
    });
    expect(found).toEqual([]);
    expect(left).toEqual([]);
    expect(unanswered).toEqual([{ item: item as never, reason: 'https://tx: HTTP 500' }]);
  });

  it('a reference the resolver cannot tell is not checked either', async () => {
    const { settle } = await import('../../src/validator/deferred.js');
    const item = {
      type: 'reference' as const,
      path: ['subject'],
      reference: 'Patient/1',
      rule: { rule: 'reference' as const, schema: 'http://example.org/T', path: 'subject' },
    };
    const { found, unanswered } = await settle([item as never], {
      references: { resolve: () => 'unknown' },
    });
    expect(found).toEqual([]);
    expect(unanswered.map((u) => u.reason)).toEqual(['the reference resolver cannot tell']);
  });

  it('without `resolve` a claimed profile that is not a required one cannot be told', async () => {
    const { settle } = await import('../../src/validator/deferred.js');
    const item = {
      type: 'reference' as const,
      path: ['subject'],
      reference: 'Patient/1',
      targetProfiles: [['http://example.org/required']],
      rule: { rule: 'reference' as const, schema: 'http://example.org/T', path: 'subject' },
    };
    const claims = (profile: string) =>
      settle([item as never], {
        references: { resolve: () => ({ verdict: 'resolved', profiles: [profile] }) },
      });
    // The required one itself needs no definitions: answered, nothing found.
    const same = await claims('http://example.org/required');
    expect(same.found.map((f) => f.issues)).toEqual([[]]);
    expect(same.unanswered).toEqual([]);
    // Another one is not said to lack it (no fs1007): it is not known.
    const other = await claims('http://example.org/other');
    expect(other.found.map((f) => f.issues)).toEqual([[]]);
    expect(other.unanswered.map((u) => u.reason)).toEqual([
      'whether the target has a required profile is not known: no definitions were given to follow the bases of the profile http://example.org/other',
    ]);
    // A base written by the name of a type (`Patient`, the way a FHIRSchema writes it) is the
    // definition required by its url: the walk ends there, the type itself is not asked.
    const PATIENT = 'http://hl7.org/fhir/StructureDefinition/Patient';
    const asked: string[] = [];
    const byName = await settle([{ ...item, targetProfiles: [[PATIENT]] } as never], {
      references: {
        resolve: () => ({ verdict: 'resolved', profiles: ['http://example.org/q'] }),
      },
      resolve: async (url) => {
        asked.push(url);
        return url === 'http://example.org/q'
          ? ({ url, base: 'Patient' } as never)
          : ({ url } as never);
      },
    });
    expect(byName.found.map((f) => f.issues)).toEqual([[]]);
    expect(byName.unanswered).toEqual([]);
    expect(asked).toEqual(['http://example.org/q']);
    // Another version of the required one is not the required one, and may be based on it:
    // not known either.
    const versioned = await settle(
      [{ ...item, targetProfiles: [['http://example.org/p|1']] } as never],
      {
        references: {
          resolve: () => ({ verdict: 'resolved', profiles: ['http://example.org/p|2'] }),
        },
      },
    );
    expect(versioned.found.map((f) => f.issues)).toEqual([[]]);
    expect(versioned.unanswered.map((u) => u.reason)).toEqual([
      'whether the target has a required profile is not known: no definitions were given to follow the bases of the profile http://example.org/p|2',
    ]);
  });
});
