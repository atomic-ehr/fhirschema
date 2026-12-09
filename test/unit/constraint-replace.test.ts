import { describe, expect, it } from 'bun:test';
import type { FHIRSchema } from '../../src/converter/types';
import {
  DEFAULT_CONFIG,
  type FHIRPathEvaluator,
  type ValidateSettings,
  validate,
} from '../../src/index';
import { buildResolverMap, loadPackageFixtures, packageFixturesAvailable } from '../test-helpers';

// `settings.replace`: an invariant is evaluated with another expression than the one
// its schema states. An entry names one invariant — the schema it is written in (one
// version of it, `url|version`, when the text differs between versions) and its key.
// docs/validator-config.md.

const U = 'http://example.org/StructureDefinition/';
const THING = `${U}Thing`;
const OTHER = `${U}Other`;

const inv = (key: string, expression: string, severity = 'error') => ({
  [key]: { expression, human: `${key} failed`, severity },
});
const thing = (version: string | undefined, more: Record<string, unknown> = {}) =>
  ({
    url: THING,
    name: 'Thing',
    type: 'Thing',
    kind: 'resource',
    class: 'resource',
    ...(version ? { version } : {}),
    elements: {
      resourceType: { type: 'code' },
      part: { elements: { a: { type: 'string' } }, constraint: inv('part-1', 'old part') },
      other: { type: 'Other' },
    },
    constraint: { ...inv('thing-1', 'old thing'), ...inv('same-1', 'old same') },
    ...more,
  }) as unknown as FHIRSchema;
const other = {
  url: OTHER,
  name: 'Other',
  type: 'Other',
  kind: 'complex-type',
  class: 'type',
  version: '1.0.0',
  elements: { b: { type: 'string' } },
  constraint: inv('same-1', 'old same'),
} as unknown as FHIRSchema;

// The engine of the tests: an expression that starts with `old` is false, `boom` throws,
// anything else is true. It records what it was asked.
function engine(): FHIRPathEvaluator & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    evaluate(expression: string) {
      asked.push(expression);
      if (expression === 'boom') throw new Error('cannot evaluate');
      return [!expression.startsWith('old')];
    },
  };
}

const data = { resourceType: 'Thing', part: { a: 'x' }, other: { b: 'y' } };

async function run(settings: ValidateSettings | undefined, ...schemas: FHIRSchema[]) {
  const map = new Map<string, FHIRSchema>();
  for (const s of schemas) {
    map.set(s.url, s);
    map.set(s.name, s);
  }
  const fhirpath = engine();
  const result = await validate(
    { resolve: (ref) => map.get(ref), ...(settings ? { settings } : {}) },
    [],
    data,
    { fhirpath },
  );
  return {
    failed: result.issues.map((i) => `${i.code} ${i.severity} ${i.rule?.key}`).sort(),
    asked: [...fhirpath.asked].sort(),
    replaced: result.replaced,
    result,
  };
}
const config = (...replace: NonNullable<ValidateSettings['replace']>) => ({ skip: [], replace });

describe('settings.replace', () => {
  it('without it, the expression of the schema is evaluated', async () => {
    const r = await run({ skip: [], replace: [] }, thing('1.0.0'), other);
    expect(r.asked).toEqual(['old part', 'old same', 'old same', 'old thing']);
    expect(r.failed).toEqual([
      'fs601 error part-1',
      'fs601 error same-1',
      'fs601 error same-1',
      'fs601 error thing-1',
    ]);
    expect('replaced' in r.result).toBe(false);
  });

  it('an entry gives one invariant of one schema another expression', async () => {
    const r = await run(
      config({ rule: 'constraint', schema: THING, key: 'thing-1', expression: 'new thing' }),
      thing('1.0.0'),
      other,
    );
    expect(r.asked).toEqual(['new thing', 'old part', 'old same', 'old same']);
    expect(r.failed).toEqual(['fs601 error part-1', 'fs601 error same-1', 'fs601 error same-1']);
    expect(r.replaced).toEqual([{ rule: 'constraint', schema: THING, key: 'thing-1', count: 1 }]);
  });

  it('the same key in another schema is not touched', async () => {
    const r = await run(
      config({ rule: 'constraint', schema: OTHER, key: 'same-1', expression: 'new same' }),
      thing('1.0.0'),
      other,
    );
    expect(r.asked).toEqual(['new same', 'old part', 'old same', 'old thing']);
    expect(r.replaced).toEqual([{ rule: 'constraint', schema: OTHER, key: 'same-1', count: 1 }]);
  });

  it('several schemas in one entry', async () => {
    const r = await run(
      config({ rule: 'constraint', schema: [THING, OTHER], key: 'same-1', expression: 'new same' }),
      thing('1.0.0'),
      other,
    );
    expect(r.asked).toEqual(['new same', 'new same', 'old part', 'old thing']);
  });

  it('`url|version` is one version of the schema', async () => {
    const entry = {
      rule: 'constraint' as const,
      schema: `${THING}|1.0.0`,
      key: 'thing-1',
      expression: 'new thing',
    };
    expect((await run(config(entry), thing('1.0.0'), other)).asked).toContain('new thing');
    // The registry holds another version: the entry does nothing, and that is no error.
    const two = await run(config(entry), thing('2.0.0'), other);
    expect(two.asked).toContain('old thing');
    expect(two.replaced).toBeUndefined();
    // A schema that states no version is not known to be that version.
    expect((await run(config(entry), thing(undefined), other)).asked).toContain('old thing');
  });

  it('an entry for the version wins over one for any version', async () => {
    const any = { rule: 'constraint' as const, schema: THING, key: 'thing-1', expression: 'any' };
    const one = { ...any, schema: `${THING}|1.0.0`, expression: 'for 1.0.0' };
    for (const entries of [
      [any, one],
      [one, any],
    ]) {
      expect((await run(config(...entries), thing('1.0.0'), other)).asked).toContain('for 1.0.0');
      expect((await run(config(...entries), thing('2.0.0'), other)).asked).toContain('any');
    }
  });

  it('`path`: an invariant written on a nested element', async () => {
    const entry = {
      rule: 'constraint' as const,
      schema: THING,
      path: 'part',
      key: 'part-1',
      expression: 'new part',
    };
    const r = await run(config(entry), thing('1.0.0'), other);
    expect(r.asked).toEqual(['new part', 'old same', 'old same', 'old thing']);
    expect(r.replaced).toEqual([
      { rule: 'constraint', schema: THING, path: 'part', key: 'part-1', count: 1 },
    ]);
    // Without `path` the entry selects the key wherever it is written in the schema.
    const { path: _path, ...anywhere } = entry;
    expect((await run(config(anywhere), thing('1.0.0'), other)).asked).toContain('new part');
  });

  it('`path` tells apart the same key written at two places of one schema', async () => {
    const twice = thing('1.0.0', {
      elements: {
        resourceType: { type: 'code' },
        part: { elements: { a: { type: 'string' } }, constraint: inv('thing-1', 'old nested') },
      },
      constraint: inv('thing-1', 'old thing'),
    });
    const entry = {
      rule: 'constraint' as const,
      schema: THING,
      path: 'part',
      key: 'thing-1',
      expression: 'new nested',
    };
    const r = await run(config(entry), twice, other);
    expect(r.asked).toEqual(['new nested', 'old thing']);
    expect(r.replaced).toEqual([
      { rule: 'constraint', schema: THING, path: 'part', key: 'thing-1', count: 1 },
    ]);
  });

  it('a schema that is not loaded: the entry does nothing', async () => {
    const r = await run(
      config({ rule: 'constraint', schema: `${U}NotLoaded`, key: 'x-1', expression: 'new' }),
      thing('1.0.0'),
      other,
    );
    expect(r.asked).toEqual(['old part', 'old same', 'old same', 'old thing']);
  });

  it('`skip` wins: a skipped invariant is not evaluated and not listed as replaced', async () => {
    const r = await run(
      {
        skip: [{ rule: 'constraint', key: 'thing-1' }],
        replace: [{ rule: 'constraint', schema: THING, key: 'thing-1', expression: 'new thing' }],
      },
      thing('1.0.0'),
      other,
    );
    expect(r.asked).toEqual(['old part', 'old same', 'old same']);
    expect(r.replaced).toBeUndefined();
  });

  it('the severity and the message of the invariant stay', async () => {
    const r = await run(
      {
        skip: [],
        severity: [{ rule: 'constraint', schema: THING, key: 'thing-1', level: 'information' }],
        replace: [
          { rule: 'constraint', schema: THING, key: 'thing-1', expression: 'old but other' },
        ],
      },
      thing('1.0.0'),
      other,
    );
    const issue = r.result.issues.find((i) => i.rule?.key === 'thing-1');
    expect(issue).toMatchObject({
      code: 'fs601',
      severity: 'information',
      message: 'thing-1 failed',
    });
  });

  it('a replacement the engine cannot evaluate is fs602, like any expression', async () => {
    const r = await run(
      config({ rule: 'constraint', schema: THING, key: 'thing-1', expression: 'boom' }),
      thing('1.0.0'),
      other,
    );
    expect(r.failed).toContain('fs602 warning thing-1');
  });

  it("a caller's list REPLACES the default one; other settings keep it", async () => {
    expect((await run({ skip: [] }, thing('1.0.0'), other)).replaced).toBeUndefined();
    const reference = {
      url: 'http://hl7.org/fhir/StructureDefinition/Reference',
      name: 'Reference',
      type: 'Reference',
      kind: 'complex-type',
      class: 'type',
      version: '4.0.1',
      elements: { display: { type: 'string' } },
      constraint: inv('ref-1', 'old ref'),
    } as unknown as FHIRSchema;
    const holder = thing('1.0.0', {
      elements: { resourceType: { type: 'code' }, other: { type: 'Reference' } },
      constraint: {},
    });
    const asked = async (settings: ValidateSettings | undefined) =>
      (await run(settings, holder, reference)).asked.map((e) => e.slice(0, 18));
    expect(await asked(undefined)).toEqual(['reference.exists()']);
    expect(await asked({ skip: [] })).toEqual(['reference.exists()']);
    expect(await asked({ replace: [] })).toEqual(['old ref']);
  });
});

describe('settings.replace: errors in the configuration', () => {
  const error = async (replace: unknown) => {
    try {
      await run({ replace } as never, thing('1.0.0'), other);
    } catch (e) {
      return (e as Error).message.replace('fhirschema validator config: ', '');
    }
    return 'no error';
  };
  const ok = { rule: 'constraint', schema: THING, key: 'thing-1', expression: 'new' };

  it('shape', async () => {
    expect(await error({})).toBe('replace must be a list');
    expect(await error(['x'])).toBe('replace[0] must be an object');
    expect(await error([{ ...ok, rule: 'binding' }])).toBe(
      'replace[0].rule must be "constraint": only an invariant has an expression',
    );
    expect(await error([{ ...ok, from: 'old' }])).toBe('replace[0] has an unknown field "from"');
    const { schema: _schema, ...noSchema } = ok;
    expect(await error([noSchema])).toBe(
      'replace[0].schema is required: the schema the invariant is written in',
    );
    const { key: _key, ...noKey } = ok;
    expect(await error([noKey])).toBe('replace[0].key must be a non-empty string');
    expect(await error([{ ...ok, key: ['a', 'b'] }])).toBe(
      'replace[0].key must be a non-empty string',
    );
    expect(await error([{ ...ok, expression: '' }])).toBe(
      'replace[0].expression must be a non-empty string',
    );
    expect(await error([{ ...ok, schema: `${THING}|` }])).toBe(
      `replace[0].schema "${THING}|" is not "url" or "url|version"`,
    );
    expect(await error([ok])).toBe('no error');
  });

  it('a loaded schema is checked: the invariant has to be written there', async () => {
    expect(await error([{ ...ok, key: 'thing-9' }])).toBe(
      'replace[0]: schema Thing has no constraint "thing-9"',
    );
    expect(await error([{ ...ok, path: 'part' }])).toBe(
      'replace[0]: no constraint "thing-1" at "part" in schema Thing',
    );
    expect(await error([{ ...ok, path: 'nope', key: 'part-1' }])).toBe(
      'replace[0]: schema Thing has no element "nope"',
    );
    expect(await error([{ ...ok, schema: `${THING}|1.0.0`, key: 'thing-9' }])).toBe(
      'replace[0]: schema Thing has no constraint "thing-9"',
    );
    // Another version than the loaded one, a schema that is not loaded: not checked.
    expect(await error([{ ...ok, schema: `${THING}|9.9.9`, key: 'thing-9' }])).toBe('no error');
    expect(await error([{ ...ok, schema: `${U}NotLoaded` }])).toBe('no error');
  });

  it('one invariant replaced twice: an error unless the expression is the same', async () => {
    expect(await error([ok, { ...ok, expression: 'another' }])).toBe(
      `replace[1]: thing-1 of ${THING} is replaced twice, with different expressions`,
    );
    expect(await error([ok, { ...ok }])).toBe('no error');
  });
});

// ─── the default replacements, on real schemas ────────────────────────────────

const CORE = 'http://hl7.org/fhir/StructureDefinition/';

describe('DEFAULT_CONFIG.replace', () => {
  it('names each invariant by schema version and key', () => {
    const addresses = DEFAULT_CONFIG.replace.flatMap((e) =>
      (Array.isArray(e.schema) ? e.schema : [e.schema]).map(
        (schema) =>
          `${e.key} ${schema.replace(CORE, '').replace(/^.*\//, '')}${e.path ? ` @${e.path}` : ''}`,
      ),
    );
    expect(addresses).toEqual([
      'ref-1 Reference|4.0.1',
      'ref-1 Reference|4.3.0',
      'bdl-8 Bundle|4.0.1 @entry',
      'per-1 Period|4.0.1',
      'per-1 Period|4.3.0',
      'per-1 Period|5.0.0',
      'per-1 Period|6.0.0-ballot4',
      'per-1 Period|6.0.0-snapshot1',
      'sdf-24 StructureDefinition|4.3.0 @snapshot',
      'sdf-25 StructureDefinition|4.3.0 @snapshot',
      ...['3.0.0', '3.0.1', '3.1.0', '3.1.1', '3.2.0', '4.0.0', '4.1.0', '5.0.0', '5.0.1'].map(
        (v) => `pd-1 us-core-practitionerrole|${v}`,
      ),
      'pd-1 us-core-practitionerrole|6.0.0',
      'pd-1 us-core-practitionerrole|6.1.0',
    ]);
  });
});

const R4 = ['hl7.fhir.r4.core', 'hl7.fhir.us.core'].every(packageFixturesAvailable);
describe.skipIf(!R4)('default replacements on R4 core + US Core 5.0.1', () => {
  const map = R4
    ? buildResolverMap([
        ...loadPackageFixtures('hl7.fhir.us.core'),
        ...loadPackageFixtures('hl7.fhir.r4.core'),
      ])
    : new Map<string, FHIRSchema>();
  const check = async (resource: unknown, settings?: ValidateSettings) => {
    const result = await validate(
      { resolve: (ref) => map.get(ref), ...(settings ? { settings } : {}) },
      [],
      resource,
    );
    const keys = ['ref-1', 'per-1', 'bdl-8', 'pd-1'];
    return {
      issues: result.issues
        .filter((i) => keys.includes(i.rule?.key ?? ''))
        .map((i) => `${i.code} ${i.rule?.key} ${i.path.join('.')}`),
      replaced: (result.replaced ?? []).map((r) => `${r.key}×${r.count}`),
    };
  };
  const observation = (subject: unknown, more: Record<string, unknown> = {}) => ({
    resourceType: 'Observation',
    status: 'final',
    code: { text: 'x' },
    subject,
    ...more,
  });
  const encounter = (period: unknown) => ({
    resourceType: 'Encounter',
    status: 'finished',
    class: { code: 'AMB' },
    period,
  });
  const contained = { contained: [{ resourceType: 'Patient', id: 'p1' }] };

  it('ref-1: a reference with no `reference` is valid; a broken `#id` is still an error', async () => {
    expect(await check(observation({ display: 'Peter Chalmers' }))).toEqual({
      issues: [],
      replaced: ['ref-1×1'],
    });
    expect((await check(observation({ identifier: { value: '1' } }))).issues).toEqual([]);
    expect((await check(observation({ reference: 'Patient/1' }))).issues).toEqual([]);
    expect((await check(observation({ reference: '#p1' }, contained))).issues).toEqual([]);
    expect((await check(observation({ reference: '#nope' }, contained))).issues).toEqual([
      'fs601 ref-1 subject',
    ]);
  });

  it('ref-1: with `replace: []` the published expression runs', async () => {
    expect(await check(observation({ display: 'Peter Chalmers' }), { replace: [] })).toEqual({
      issues: ['fs601 ref-1 subject'],
      replaced: [],
    });
  });

  it('per-1: a period with only a start, or only an end, is valid', async () => {
    expect(await check(encounter({ start: '2024-01-01' }))).toEqual({
      issues: [],
      replaced: ['per-1×1'],
    });
    expect((await check(encounter({ end: '2024-01-01' }))).issues).toEqual([]);
    expect((await check(encounter({ start: '2024-01-01', end: '2024-01-02' }))).issues).toEqual([]);
    // A start that is only an extension has no value to compare.
    const absent = { extension: [{ url: `${CORE}data-absent-reason`, valueCode: 'unknown' }] };
    expect((await check(encounter({ _start: absent, end: '2024-01-02' }))).issues).toEqual([]);
  });

  it('per-1: a start after the end is still an error', async () => {
    expect((await check(encounter({ start: '2024-01-03', end: '2024-01-02' }))).issues).toEqual([
      'fs601 per-1 period',
    ]);
    expect((await check(encounter({ start: '2024-01-01' }), { replace: [] })).issues).toEqual([
      'fs601 per-1 period',
    ]);
  });

  it('bdl-8: an entry with no fullUrl is valid; a versioned fullUrl is still an error', async () => {
    const bundle = (entry: Record<string, unknown>) => ({
      resourceType: 'Bundle',
      type: 'collection',
      entry: [{ resource: { resourceType: 'Patient', id: '1' }, ...entry }],
    });
    expect(await check(bundle({}))).toEqual({ issues: [], replaced: ['bdl-8×1'] });
    expect(
      (await check(bundle({ fullUrl: 'http://example.org/Patient/1/_history/2' }))).issues,
    ).toEqual(['fs601 bdl-8 entry.0']);
    expect((await check(bundle({}), { replace: [] })).issues).toEqual(['fs601 bdl-8 entry.0']);
  });

  it('pd-1 (US Core 5.0.1): two telecoms are valid; neither telecom nor endpoint is an error', async () => {
    const role = (more: Record<string, unknown>) => ({
      resourceType: 'PractitionerRole',
      meta: {
        profile: ['http://hl7.org/fhir/us/core/StructureDefinition/us-core-practitionerrole'],
      },
      practitioner: { reference: 'Practitioner/1' },
      ...more,
    });
    const phones = {
      telecom: [
        { system: 'phone', value: '1' },
        { system: 'email', value: 'a@example.org' },
      ],
    };
    // (`practitioner` is a Reference: its ref-1 is replaced too.)
    expect(await check(role(phones))).toEqual({ issues: [], replaced: ['pd-1×1', 'ref-1×1'] });
    // The text as published is `telecom or endpoint`: with two telecoms the engine (from
    // 0.2.0 on) refuses a collection where one item is expected — not evaluated, a warning.
    expect((await check(role(phones), { replace: [] })).issues).toEqual(['fs602 pd-1 ']);
    expect((await check(role({}))).issues).toEqual(['fs601 pd-1 ']);
    expect((await check(role({ endpoint: [{ reference: 'Endpoint/1' }] }))).issues).toEqual([]);
  });
});

describe.skipIf(!packageFixturesAvailable('hl7.fhir.r5.core'))(
  'default replacements on R5 core',
  () => {
    const map = packageFixturesAvailable('hl7.fhir.r5.core')
      ? buildResolverMap(loadPackageFixtures('hl7.fhir.r5.core'))
      : new Map<string, FHIRSchema>();
    const check = async (resource: unknown, settings?: ValidateSettings) => {
      const result = await validate(
        { resolve: (ref) => map.get(ref), ...(settings ? { settings } : {}) },
        [],
        resource,
      );
      return {
        issues: result.issues
          .filter((i) => ['ref-1', 'per-1'].includes(i.rule?.key ?? ''))
          .map((i) => `${i.code} ${i.rule?.key} ${i.path.join('.')}`),
        replaced: (result.replaced ?? []).map((r) => `${r.key}×${r.count}`),
      };
    };
    const encounter = (actualPeriod: unknown) => ({
      resourceType: 'Encounter',
      status: 'completed',
      class: [{ text: 'amb' }],
      actualPeriod,
    });

    it('per-1 has its own text in R5 and its own replacement', async () => {
      expect(await check(encounter({ start: '2024-01-01' }))).toEqual({
        issues: [],
        replaced: ['per-1×1'],
      });
      expect((await check(encounter({ start: '2024-01-03', end: '2024-01-02' }))).issues).toEqual([
        'fs601 per-1 actualPeriod',
      ]);
      expect((await check(encounter({ start: '2024-01-01' }), { replace: [] })).issues).toEqual([
        'fs601 per-1 actualPeriod',
      ]);
    });

    // `lowBoundary()` of a date is a date, of a date-time a date-time: the two are of
    // different precision, and `<=` between them is empty when they overlap. Empty is
    // "cannot tell", which the R5 text reads as a violation; the Java validator passes.
    it('per-1: a date against a date-time of the same day is not a violation', async () => {
      const issues = async (start: string, end: string) =>
        (await check(encounter({ start, end }))).issues;
      expect(await issues('2023-06-21', '2023-06-21T06:20:00Z')).toEqual([]);
      expect(await issues('2023-06-21T10:00:00Z', '2023-06-21')).toEqual([]);
      expect(await issues('2023', '2023-06-21')).toEqual([]);
      expect(await issues('2023-06', '2023-06-21T06:20:00Z')).toEqual([]);
      expect(await issues('2023-06-21', '2023-06-21')).toEqual([]);
      // What can be told is still told.
      const error = ['fs601 per-1 actualPeriod'];
      expect(await issues('2023-06-23', '2023-06-21T23:00:00Z')).toEqual(error);
      expect(await issues('2023-06-23T10:00:00Z', '2023-06-21')).toEqual(error);
      expect(await issues('2024', '2023-06-21')).toEqual(error);
      expect(await issues('2023-07', '2023-06-21T06:20:00Z')).toEqual(error);
      expect(await issues('2023-06-22', '2023-06-21')).toEqual(error);
      expect(await issues('2023-06-21T06:20:01Z', '2023-06-21T06:20:00Z')).toEqual(error);
    });

    it('ref-1 is right in R5: not replaced', async () => {
      const observation = {
        resourceType: 'Observation',
        status: 'final',
        code: { text: 'x' },
        subject: { display: 'Peter Chalmers' },
      };
      expect(await check(observation)).toEqual({ issues: [], replaced: [] });
    });
  },
);
