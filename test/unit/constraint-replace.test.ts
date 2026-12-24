import { describe, expect, it } from 'bun:test';
import type { StructureDefinition } from '../../src/converter/types';
import {
  type Context,
  DEFAULT_CONFIG,
  type FHIRPathEvaluator,
  type ValidateSettings,
  validate,
} from '../../src/index';
import {
  CORE,
  packageAvailable,
  packageContext,
  type SdRows,
  sd,
  testContext,
} from '../support/sd';

// `settings.replace`: an invariant is evaluated with another expression than the one
// its schema states. An entry names one invariant — the schema it is written in (one
// version of it, `url|version`, when the text differs between versions) and its key.
// docs/validator-config.md.

const U = 'http://example.org/StructureDefinition/';
// Types are asked for by the core url of their code: the test's own types live there.
const THING = `${CORE}Thing`;
const OTHER = `${CORE}Other`;

const inv = (key: string, expression: string, severity = 'error') => ({
  key,
  expression,
  human: `${key} failed`,
  severity,
});
const one = { min: 0, max: '1' };
const t = (code: string) => [{ code }];
const thingRows: SdRows = {
  Thing: { constraint: [inv('thing-1', 'old thing'), inv('same-1', 'old same')] },
  // A group of children without a type of its own.
  'Thing.part': { ...one, constraint: [inv('part-1', 'old part')] },
  'Thing.part.a': { ...one, type: t('string') },
  'Thing.other': { ...one, type: t('Other') },
} as SdRows;
const thing = (version: string | undefined, rows: SdRows = thingRows) =>
  sd({ type: 'Thing', ...(version ? { version } : {}) }, rows);
const other = sd({ type: 'Other', kind: 'complex-type', version: '1.0.0' }, {
  Other: { constraint: [inv('same-1', 'old same')] },
  'Other.b': { ...one, type: t('string') },
} as SdRows);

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

async function run(settings: ValidateSettings | undefined, ...definitions: StructureDefinition[]) {
  const fhirpath = engine();
  const ctx = await testContext(definitions, { fhirpath, ...(settings ? { settings } : {}) });
  const result = await validate(ctx, data);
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

  // The core definitions of STU3 state no version at all.
  it('`url|` — an empty version — is the schema that states no version', async () => {
    const entry = {
      rule: 'constraint' as const,
      schema: `${THING}|`,
      key: 'thing-1',
      expression: 'new thing',
    };
    const none = await run(config(entry), thing(undefined), other);
    expect(none.asked).toContain('new thing');
    expect(none.replaced).toEqual([
      { rule: 'constraint', schema: THING, key: 'thing-1', count: 1 },
    ]);
    // A schema that states a version is not that schema: nothing is done, and no error.
    const versioned = await run(config(entry), thing('1.0.0'), other);
    expect(versioned.asked).toContain('old thing');
    expect(versioned.replaced).toBeUndefined();
  });

  it('`url|` wins over `url` for the schema without a version; a miss is not an error', async () => {
    const any = { rule: 'constraint' as const, schema: THING, key: 'thing-1', expression: 'any' };
    const none = { ...any, schema: `${THING}|`, expression: 'for no version' };
    for (const entries of [
      [any, none],
      [none, any],
    ]) {
      const r = await run(config(...entries), thing(undefined), other);
      expect(r.asked).toContain('for no version');
      expect((await run(config(...entries), thing('1.0.0'), other)).asked).toContain('any');
    }
    // A schema without a version may be anyone's — one written by hand as well as the
    // STU3 definition the entry is meant for. It does not have the invariant: the entry
    // does not apply, and that is not a mistake in the configuration…
    const missed = await run(config({ ...none, key: 'thing-9' }), thing(undefined), other);
    expect(missed.asked).toContain('old thing');
    expect(missed.replaced).toBeUndefined();
    // …while the same miss with a version, or with no `|` at all, is one.
    for (const [schema, loaded] of [
      [`${THING}|1.0.0`, '1.0.0'],
      [THING, undefined],
    ] as const) {
      await expect(
        run(config({ ...none, schema, key: 'thing-9' }), thing(loaded), other),
      ).rejects.toThrow('replace[0]: schema Thing has no constraint "thing-9"');
    }
    // Loaded with a version: `url|` names another schema, nothing to check.
    const r = await run(config({ ...none, key: 'thing-9' }), thing('1.0.0'), other);
    expect(r.replaced).toBeUndefined();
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

  it('`published`: only where the invariant reads that text', async () => {
    const entry = {
      rule: 'constraint' as const,
      schema: THING,
      key: 'thing-1',
      published: 'old thing',
      expression: 'new thing',
    };
    const same = await run(config(entry), thing('1.0.0'), other);
    expect(same.asked).toContain('new thing');
    expect(same.replaced).toEqual([
      { rule: 'constraint', schema: THING, key: 'thing-1', count: 1 },
    ]);
    // Whatever the version of the schema, and without one.
    expect((await run(config(entry), thing('9.9.9'), other)).asked).toContain('new thing');
    expect((await run(config(entry), thing(undefined), other)).asked).toContain('new thing');

    // The schema states another text — a corrected one: it is kept, and that is no error.
    for (const published of ['old thing ', 'Old thing', 'old']) {
      const r = await run(config({ ...entry, published }), thing('1.0.0'), other);
      expect(r.asked).toContain('old thing');
      expect(r.asked).not.toContain('new thing');
      expect(r.replaced).toBeUndefined();
    }
  });

  it('`published`: several texts — any of them', async () => {
    const entry = {
      rule: 'constraint' as const,
      schema: THING,
      key: 'thing-1',
      published: ['old thing of before', 'old thing'],
      expression: 'new thing',
    };
    expect((await run(config(entry), thing('1.0.0'), other)).asked).toContain('new thing');
    const none = { ...entry, published: ['old thing of before', 'old thing of after'] };
    expect((await run(config(none), thing('1.0.0'), other)).asked).toContain('old thing');
  });

  it('`published`: two texts of one invariant, each with its own replacement', async () => {
    const entry = { rule: 'constraint' as const, schema: THING, key: 'thing-1' };
    const entries = [
      { ...entry, published: 'old thing', expression: 'new for the old text' },
      { ...entry, published: 'old thing of before', expression: 'new for the text before' },
    ];
    for (const order of [entries, [...entries].reverse()]) {
      const r = await run(config(...order), thing('1.0.0'), other);
      expect(r.asked).toContain('new for the old text');
      expect(r.asked).not.toContain('new for the text before');
    }
  });

  it('`published`: an entry that names the text wins over one for any text; one for the version wins over both', async () => {
    const any = { rule: 'constraint' as const, schema: THING, key: 'thing-1', expression: 'any' };
    const text = { ...any, published: 'old thing', expression: 'for the text' };
    const version = { ...any, schema: `${THING}|1.0.0`, expression: 'for 1.0.0' };
    for (const entries of [
      [any, text],
      [text, any],
    ]) {
      expect((await run(config(...entries), thing('1.0.0'), other)).asked).toContain(
        'for the text',
      );
    }
    for (const entries of [
      [any, text, version],
      [version, text, any],
    ]) {
      expect((await run(config(...entries), thing('1.0.0'), other)).asked).toContain('for 1.0.0');
      expect((await run(config(...entries), thing('2.0.0'), other)).asked).toContain(
        'for the text',
      );
    }
    // The text does not match: the entry for any text is what is left.
    const otherText = { ...text, published: 'old thing of before' };
    expect((await run(config(any, otherText), thing('1.0.0'), other)).asked).toContain('any');
  });

  it('`published` with a version and a path: all three have to match', async () => {
    const entry = {
      rule: 'constraint' as const,
      schema: `${THING}|1.0.0`,
      path: 'part',
      key: 'part-1',
      published: 'old part',
      expression: 'new part',
    };
    expect((await run(config(entry), thing('1.0.0'), other)).asked).toContain('new part');
    expect((await run(config(entry), thing('2.0.0'), other)).asked).toContain('old part');
    const text = { ...entry, published: 'old part of before' };
    expect((await run(config(text), thing('1.0.0'), other)).asked).toContain('old part');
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
      Thing: { constraint: [inv('thing-1', 'old thing')] },
      'Thing.part': { ...one, constraint: [inv('thing-1', 'old nested')] },
      'Thing.part.a': { ...one, type: t('string') },
    } as SdRows);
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
    const reference = sd({ type: 'Reference', kind: 'complex-type', version: '4.0.1' }, {
      Reference: { constraint: [inv('ref-1', 'old ref')] },
      'Reference.display': { ...one, type: t('string') },
    } as SdRows);
    const holder = thing('1.0.0', { 'Thing.other': { ...one, type: t('Reference') } } as SdRows);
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
    expect(await error([{ ...ok, schema: '|1.0.0' }])).toBe(
      'replace[0].schema "|1.0.0" is not "url", "url|version" or "url|"',
    );
    expect(await error([{ ...ok, published: '' }])).toBe(
      'replace[0].published must be a non-empty string or a list of them',
    );
    expect(await error([{ ...ok, published: [] }])).toBe(
      'replace[0].published must not be an empty list',
    );
    expect(await error([{ ...ok, published: ['old thing', 1] }])).toBe(
      'replace[0].published must be a non-empty string or a list of them',
    );
    expect(await error([{ ...ok, published: 'old thing' }])).toBe('no error');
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

  it('an entry with `published` names a text, not a place: a schema without the invariant is no error', async () => {
    const text = { ...ok, published: 'old thing' };
    expect(await error([{ ...text, key: 'thing-9' }])).toBe('no error');
    expect(await error([{ ...text, path: 'nope' }])).toBe('no error');
    expect(await error([{ ...text, schema: `${THING}|1.0.0`, key: 'thing-9' }])).toBe('no error');
  });

  it('one invariant replaced twice: an error unless the expression is the same', async () => {
    expect(await error([ok, { ...ok, expression: 'another' }])).toBe(
      `replace[1]: thing-1 of ${THING} is replaced twice, with different expressions`,
    );
    expect(await error([ok, { ...ok }])).toBe('no error');
    // The same text twice is the same invariant twice; another text is another entry, and so
    // is an entry for any text next to one for a text.
    const text = { ...ok, published: 'old thing' };
    expect(await error([text, { ...text, expression: 'another' }])).toBe(
      `replace[1]: thing-1 of ${THING} is replaced twice, with different expressions`,
    );
    expect(
      await error([text, { ...ok, published: ['old before', 'old thing'], expression: 'another' }]),
    ).toBe(`replace[1]: thing-1 of ${THING} is replaced twice, with different expressions`);
    expect(await error([text, { ...text, published: 'old before', expression: 'another' }])).toBe(
      'no error',
    );
    expect(await error([ok, { ...text, expression: 'another' }])).toBe('no error');
  });
});

// ─── the default replacements, on real schemas ────────────────────────────────

describe('DEFAULT_CONFIG.replace', () => {
  it('names each invariant by schema and key: a released version by its version, a text that versions repeat by the text', () => {
    const addresses = DEFAULT_CONFIG.replace.flatMap((e) =>
      (Array.isArray(e.schema) ? e.schema : [e.schema]).map(
        (schema) =>
          `${e.key} ${schema.replace(CORE, '').replace(/^.*\//, '')}${e.path ? ` @${e.path}` : ''}` +
          `${e.published === undefined ? '' : ` =${[e.published].flat().length} text`}`,
      ),
    );
    expect(addresses).toEqual([
      // STU3: its core definitions state no version — `url|`.
      'ref-1 Reference|',
      'bdl-8 Bundle| @entry',
      'opd-2 OperationDefinition| @parameter',
      'con-4 Condition|',
      'ref-1 Reference|4.0.1',
      'ref-1 Reference|4.3.0',
      'bdl-8 Bundle|4.0.1 @entry',
      'per-1 Period|4.0.1',
      'per-1 Period|4.3.0',
      'que-12 Questionnaire|4.0.1 @item',
      'per-1 Period =1 text',
      'exp-2 Expression =1 text',
      'ratrng-2 RatioRange =1 text',
      'mdd-1 MedicationDispense =1 text',
      'eld-16 ElementDefinition =1 text',
      'eld-19 ElementDefinition =2 text',
      'eld-20 ElementDefinition =2 text',
      'eld-20 ElementDefinition =1 text',
      'sdf-24 StructureDefinition|4.3.0 @snapshot',
      'sdf-25 StructureDefinition|4.3.0 @snapshot',
      'pd-1 us-core-practitionerrole =1 text',
    ]);
  });

  it('no entry lists prereleases or the versions of an implementation guide', () => {
    const versions = DEFAULT_CONFIG.replace
      .flatMap((e) => [e.schema].flat())
      .filter((schema) => schema.includes('|'))
      .map((schema) => schema.slice(schema.indexOf('|') + 1));
    expect([...new Set(versions)].sort()).toEqual(['', '4.0.1', '4.3.0']);
  });

  it('an entry that names a text names no version, and no text twice for one invariant', () => {
    const seen = new Set<string>();
    for (const e of DEFAULT_CONFIG.replace) {
      if (e.published === undefined) continue;
      expect(typeof e.schema).toBe('string');
      expect(e.schema).not.toContain('|');
      for (const text of [e.published].flat()) {
        const id = `${String(e.schema)} ${e.key} ${text}`;
        expect(seen.has(id)).toBe(false);
        seen.add(id);
        // The replacement is another text: an entry that replaces a text with itself does nothing.
        expect(text).not.toBe(e.expression);
      }
    }
    expect(seen.size).toBe(11);
  });
});

// One package manager per set of fixture packages; the settings are the test's.
const fixtures = (pkg: string) => (packageAvailable(pkg) ? packageContext([pkg]) : undefined);
const withSettings = (ctx: Context | undefined, settings?: ValidateSettings): Context => {
  if (!ctx) throw new Error('no fixture package');
  return settings ? { ...ctx, settings } : ctx;
};

const R4 = ['hl7.fhir.r4.core', 'hl7.fhir.us.core'].every(packageAvailable);
describe.skipIf(!R4)('default replacements on R4 core + US Core 5.0.1', () => {
  const pkg = R4 ? packageContext(['hl7.fhir.us.core', 'hl7.fhir.r4.core']) : undefined;
  const check = async (resource: unknown, settings?: ValidateSettings) => {
    const result = await validate(withSettings(await pkg, settings), resource);
    const keys = ['ref-1', 'per-1', 'bdl-8', 'pd-1', 'que-12'];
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

  it('que-12: two enableWhen without enableBehavior is an error, as the invariant says in words', async () => {
    const when = { question: 'q1', operator: 'exists', answerBoolean: true };
    const questionnaire = (item: Record<string, unknown>) => ({
      resourceType: 'Questionnaire',
      status: 'draft',
      item: [
        { linkId: 'q1', type: 'boolean' },
        { linkId: 'q2', type: 'string', ...item },
      ],
    });
    // Published in R4 as `enableWhen.count() > 2`: two conditions passed.
    expect((await check(questionnaire({ enableWhen: [when, when] }))).issues).toEqual([
      'fs601 que-12 item.1',
    ]);
    expect(
      (await check(questionnaire({ enableWhen: [when, when] }), { replace: [] })).issues,
    ).toEqual([]);
    expect((await check(questionnaire({ enableWhen: [when] }))).issues).toEqual([]);
    expect(
      (await check(questionnaire({ enableWhen: [when, when], enableBehavior: 'all' }))).issues,
    ).toEqual([]);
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

// pd-1 is named by its published text, not by a list of versions: every US Core that still
// has `telecom or endpoint` gets the replacement, one that already has the corrected text
// is left alone.
describe('default replacement of pd-1 by the text US Core published', () => {
  const PROFILE = 'http://hl7.org/fhir/us/core/StructureDefinition/us-core-practitionerrole';
  const role = {
    resourceType: 'PractitionerRole',
    meta: { profile: [PROFILE] },
    practitioner: { reference: 'Practitioner/1' },
    organization: { reference: 'Organization/1' },
    telecom: [
      { system: 'phone', value: '1' },
      { system: 'email', value: 'a@example.org' },
    ],
  };
  const pd1 = async (usCore: string, settings?: ValidateSettings) => {
    const ctx = await packageContext([usCore, 'hl7.fhir.r4.core']);
    const result = await validate(withSettings(ctx, settings), role);
    return {
      issues: result.issues
        .filter((i) => i.rule?.key === 'pd-1')
        .map((i) => `${i.code} ${i.rule?.key}`),
      replaced: (result.replaced ?? []).filter((r) => r.key === 'pd-1').map((r) => r.count),
    };
  };
  const available = (usCore: string) => [usCore, 'hl7.fhir.r4.core'].every(packageAvailable);

  for (const usCore of [
    'hl7.fhir.us.core@3.1.0',
    'hl7.fhir.us.core@3.1.1',
    'hl7.fhir.us.core@4.0.0',
    'hl7.fhir.us.core',
  ]) {
    it.skipIf(!available(usCore))(`${usCore}: the published text is replaced`, async () => {
      expect(await pd1(usCore)).toEqual({ issues: [], replaced: [1] });
      // Without the replacement the published text is not evaluated on two telecoms.
      expect(await pd1(usCore, { replace: [] })).toEqual({ issues: ['fs602 pd-1'], replaced: [] });
    });
  }

  for (const usCore of ['hl7.fhir.us.core@8.0.0-ballot', 'hl7.fhir.us.core@8.0.0']) {
    it.skipIf(!available(usCore))(
      `${usCore}: the corrected text is left as published`,
      async () => {
        expect(await pd1(usCore)).toEqual({ issues: [], replaced: [] });
      },
    );
  }
});

describe.skipIf(!packageAvailable('hl7.fhir.r5.core'))('default replacements on R5 core', () => {
  const pkg = fixtures('hl7.fhir.r5.core');
  const check = async (resource: unknown, settings?: ValidateSettings) => {
    const result = await validate(withSettings(await pkg, settings), resource);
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
});

// ─── STU3 and R4B, on their own core ──────────────────────────────────────────

const STU3 = 'hl7.fhir.r3.core@3.0.2';
describe.skipIf(!packageAvailable(STU3))('default replacements on STU3 core (3.0.2)', () => {
  const pkg = fixtures(STU3);
  const KEYS = ['ref-1', 'bdl-8', 'opd-2', 'con-4', 'mny-1', 'age-1', 'sdf-3', 'per-1'];
  const check = async (resource: unknown, settings?: ValidateSettings) => {
    const result = await validate(withSettings(await pkg, settings), resource);
    return result.issues
      .filter((i) => KEYS.includes(i.rule?.key ?? ''))
      .map((i) => `${i.code} ${i.rule?.key} ${i.path.join('.')}`);
  };
  const PUBLISHED: ValidateSettings = { replace: [] };
  const observation = (more: Record<string, unknown>) => ({
    resourceType: 'Observation',
    status: 'final',
    code: { text: 'x' },
    ...more,
  });
  const condition = (more: Record<string, unknown>) => ({
    resourceType: 'Condition',
    subject: { reference: 'Patient/1' },
    clinicalStatus: 'active',
    ...more,
  });
  const bundle = (entry: Record<string, unknown>) => ({
    resourceType: 'Bundle',
    type: 'collection',
    entry: [{ ...entry, resource: { resourceType: 'Patient', id: '1' } }],
  });
  const operation = (parameter: Record<string, unknown>) => ({
    resourceType: 'OperationDefinition',
    name: 'x',
    status: 'draft',
    kind: 'operation',
    code: 'x',
    system: true,
    type: false,
    instance: false,
    parameter: [{ name: 'a', use: 'in', min: 0, max: '1', ...parameter }],
  });

  it('the core definitions of STU3 state no version', async () => {
    for (const name of ['Reference', 'Bundle', 'OperationDefinition', 'Condition']) {
      expect((await (await pkg)?.fhirschema.resolve(`${CORE}${name}`))?.version).toBeUndefined();
    }
  });

  it('ref-1: a reference with a display only is valid; a broken `#id` is an error', async () => {
    const display = observation({ subject: { display: 'Peter' } });
    expect(await check(display)).toEqual([]);
    expect(await check(display, PUBLISHED)).toEqual(['fs601 ref-1 subject']);
    expect(await check(observation({ subject: { reference: 'Patient/1' } }))).toEqual([]);
    expect(await check(observation({ subject: { reference: '#nope' } }))).toEqual([
      'fs601 ref-1 subject',
    ]);
    const contained = { contained: [{ resourceType: 'Patient', id: 'p' }] };
    expect(await check(observation({ ...contained, subject: { reference: '#p' } }))).toEqual([]);
  });

  it('bdl-8: an entry with no fullUrl is valid; a versioned fullUrl is an error', async () => {
    expect(await check(bundle({}))).toEqual([]);
    expect(await check(bundle({}), PUBLISHED)).toEqual(['fs601 bdl-8 entry.0']);
    expect(await check(bundle({ fullUrl: 'http://e.org/Patient/1' }))).toEqual([]);
    expect(await check(bundle({ fullUrl: 'http://e.org/Patient/1/_history/2' }))).toEqual([
      'fs601 bdl-8 entry.0',
    ]);
  });

  it('opd-2: a search type goes with a string parameter only', async () => {
    expect(await check(operation({ type: 'code' }))).toEqual([]);
    expect(await check(operation({ type: 'code' }), PUBLISHED)).toEqual([
      'fs601 opd-2 parameter.0',
    ]);
    expect(await check(operation({ type: 'string', searchType: 'token' }))).toEqual([]);
    expect(await check(operation({ type: 'code', searchType: 'token' }))).toEqual([
      'fs601 opd-2 parameter.0',
    ]);
  });

  // As published `abatement as boolean` is asked of a dateTime too; the Java validator
  // tests the type first, and an abatement that is a date is no claim that it abated.
  it('con-4: abated, and still active, is an error; an abatement date is not', async () => {
    expect(await check(condition({}))).toEqual([]);
    expect(await check(condition({ abatementBoolean: false }))).toEqual([]);
    expect(await check(condition({ abatementBoolean: true }))).toEqual(['fs601 con-4 ']);
    expect(await check(condition({ abatementBoolean: true, clinicalStatus: 'resolved' }))).toEqual(
      [],
    );
    expect(await check(condition({ abatementDateTime: '2020-01-01' }))).toEqual([]);
  });

  // The Java validator rewrites these three for STU3 too (a bare value as a condition).
  // The engine takes one value that is not a Boolean for true, so they work as published.
  it('mny-1, age-1, sdf-3 need no replacement', async () => {
    const claim = (total: unknown) => ({ resourceType: 'Claim', status: 'active', total });
    const usd = { system: 'urn:iso:std:iso:4217', code: 'USD' };
    expect(await check(claim({ value: 5, ...usd }))).toEqual([]);
    expect(await check(claim({ value: 5 }))).toEqual(['fs601 mny-1 total']);
    const ucum = { system: 'http://unitsofmeasure.org', code: 'a' };
    expect(await check(condition({ onsetAge: { value: 5, ...ucum } }))).toEqual([]);
    expect(await check(condition({ onsetAge: { value: 5 } }))).toEqual(['fs601 age-1 onsetAge']);
    expect(await check(condition({ onsetAge: { value: 0, ...ucum } }))).toEqual([
      'fs601 age-1 onsetAge',
    ]);
    const definition = (element: Record<string, unknown>) => ({
      resourceType: 'StructureDefinition',
      url: 'http://example.org/StructureDefinition/x',
      name: 'X',
      status: 'draft',
      kind: 'resource',
      abstract: false,
      type: 'Patient',
      baseDefinition: `${CORE}Patient`,
      derivation: 'constraint',
      snapshot: { element: [{ id: 'Patient', path: 'Patient', ...element }] },
    });
    expect(await check(definition({ definition: 'd', min: 0, max: '*' }))).toEqual([]);
    expect(await check(definition({ min: 0, max: '*' }))).toEqual(['fs601 sdf-3 snapshot']);
  });

  it('per-1 of STU3 is written with empty(): a period with only a start is valid', async () => {
    const encounter = {
      resourceType: 'Encounter',
      status: 'finished',
      period: { start: '2020' },
    };
    expect(await check(encounter, PUBLISHED)).toEqual([]);
  });
});

const R4B = 'hl7.fhir.r4b.core@4.3.0';
describe.skipIf(!packageAvailable(R4B))('default replacements on R4B core (4.3.0)', () => {
  const pkg = fixtures(R4B);
  const check = async (resource: unknown, settings?: ValidateSettings) => {
    const result = await validate(withSettings(await pkg, settings), resource);
    return {
      issues: result.issues
        .filter((i) => ['ref-1', 'per-1', 'bdl-8'].includes(i.rule?.key ?? ''))
        .map((i) => `${i.code} ${i.rule?.key} ${i.path.join('.')}`),
      replaced: (result.replaced ?? []).map((r) => `${r.key}×${r.count}`),
    };
  };
  const observation = (subject: unknown) => ({
    resourceType: 'Observation',
    status: 'final',
    code: { text: 'x' },
    subject,
  });
  const encounter = (period: unknown) => ({
    resourceType: 'Encounter',
    status: 'finished',
    class: { code: 'AMB' },
    period,
  });

  it('the schemas are of version 4.3.0: the entries written for it apply', async () => {
    const ctx = await pkg;
    expect((await ctx?.fhirschema.resolve(`${CORE}Reference`))?.version).toBe('4.3.0');
    expect((await ctx?.fhirschema.resolve(`${CORE}Period`))?.version).toBe('4.3.0');
  });

  it('ref-1: a reference with a display only is valid', async () => {
    expect(await check(observation({ display: 'Peter' }))).toEqual({
      issues: [],
      replaced: ['ref-1×1'],
    });
    expect((await check(observation({ display: 'Peter' }), { replace: [] })).issues).toEqual([
      'fs601 ref-1 subject',
    ]);
    expect((await check(observation({ reference: '#nope' }))).issues).toEqual([
      'fs601 ref-1 subject',
    ]);
  });

  it('per-1: a period with only a start is valid; a start after the end is an error', async () => {
    expect(await check(encounter({ start: '2024-01-01' }))).toEqual({
      issues: [],
      replaced: ['per-1×1'],
    });
    expect((await check(encounter({ start: '2024-01-01' }), { replace: [] })).issues).toEqual([
      'fs601 per-1 period',
    ]);
    expect((await check(encounter({ start: '2024-01-03', end: '2024-01-02' }))).issues).toEqual([
      'fs601 per-1 period',
    ]);
  });

  // R4B fixed bdl-8 itself: nothing is replaced, and an entry with no fullUrl is valid.
  it('bdl-8 is not replaced in R4B', async () => {
    const bundle = {
      resourceType: 'Bundle',
      type: 'collection',
      entry: [{ resource: { resourceType: 'Patient', id: '1' } }],
    };
    expect(await check(bundle)).toEqual({ issues: [], replaced: [] });
  });
});

// ─── invariants the engine refused, or left empty on every resource ────────────

const PUBLISHED: ValidateSettings = { replace: [] };
// Issues of the named invariants: `code severity key path`; an invariant that was not
// evaluated (fs602) is reported once, wherever it was met first — without the path.
const found = async (
  pkg: Promise<Context> | undefined,
  keys: string[],
  resource: unknown,
  settings?: ValidateSettings,
) => {
  const result = await validate(withSettings(await pkg, settings), resource);
  return result.issues
    .filter((i) => keys.includes(i.rule?.key ?? ''))
    .map((i) =>
      i.code === 'fs602'
        ? `fs602 ${i.rule?.key}`
        : `${i.code} ${i.severity} ${i.rule?.key} ${i.path.join('.')}`,
    );
};
const definition = (path: string, sliceName?: string) => ({
  resourceType: 'StructureDefinition',
  url: 'http://example.org/StructureDefinition/x',
  name: 'X',
  status: 'draft',
  kind: 'resource',
  abstract: false,
  type: 'Patient',
  baseDefinition: `${CORE}Patient`,
  derivation: 'constraint',
  differential: {
    element: [
      { id: 'Patient', path: 'Patient' },
      { id: 'e', path, ...(sliceName ? { sliceName } : {}) },
    ],
  },
});
const ELD = ['eld-16', 'eld-19', 'eld-20'];
const AT = 'differential.element.1';

for (const [pkg, label, longPath] of [
  ['hl7.fhir.r4.core', 'R4', [`fs601 error eld-19 ${AT}`]],
  ['hl7.fhir.r4b.core@4.3.0', 'R4B', [`fs601 error eld-19 ${AT}`]],
  // R5 limits the length in eld-20 as well.
  ['hl7.fhir.r5.core', 'R5', [`fs601 error eld-19 ${AT}`, `fs601 warning eld-20 ${AT}`]],
] as const) {
  describe.skipIf(!packageAvailable(pkg))(
    `default replacements on ${label} core: eld-16, eld-19, eld-20`,
    () => {
      const ctx = fixtures(pkg);
      const eld = (path: string, sliceName?: string, settings?: ValidateSettings) =>
        found(ctx, ELD, definition(path, sliceName), settings);

      it('as published the engine refuses all three: nothing is checked', async () => {
        expect(await eld('Patient,name', 'a b', PUBLISHED)).toEqual([
          'fs602 eld-19',
          'fs602 eld-20',
          'fs602 eld-16',
        ]);
      });

      it('eld-19 and eld-20: the path of an element', async () => {
        expect(await eld('Patient.name')).toEqual([]);
        expect(await eld('Patient.deceased[x]')).toEqual([]);
        expect(await eld('Patient,name')).toEqual([
          `fs601 error eld-19 ${AT}`,
          `fs601 warning eld-20 ${AT}`,
        ]);
        // A capital first letter is against the naming rule only: a warning.
        expect(await eld('Patient.Name')).toEqual([`fs601 warning eld-20 ${AT}`]);
        expect(await eld(`Patient.${'a'.repeat(70)}`)).toEqual([...longPath]);
      });

      it('eld-16: the name of a slice', async () => {
        expect(await eld('Patient.name', 'official-1')).toEqual([]);
        expect(await eld('Patient.name', 'a/b_c[1]@d')).toEqual([]);
        expect(await eld('Patient.name', 'a b')).toEqual([`fs601 error eld-16 ${AT}`]);
        expect(await eld('Patient.name', 'a.b')).toEqual([`fs601 error eld-16 ${AT}`]);
      });
    },
  );
}

describe.skipIf(!packageAvailable('hl7.fhir.r5.core'))(
  'default replacements on R5 core: exp-2 and ratrng-2',
  () => {
    const pkg = fixtures('hl7.fhir.r5.core');
    const plan = (expression: Record<string, unknown>) => ({
      resourceType: 'PlanDefinition',
      status: 'draft',
      action: [
        {
          condition: [
            {
              kind: 'applicability',
              expression: { language: 'text/fhirpath', expression: 'true', ...expression },
            },
          ],
        },
      ],
    });
    const EXP = 'action.0.condition.0.expression';
    const exp = (expression: Record<string, unknown>, settings?: ValidateSettings) =>
      found(pkg, ['exp-2'], plan(expression), settings);

    it('exp-2 as published: an error on every Expression without a name', async () => {
      expect(await exp({}, PUBLISHED)).toEqual([`fs601 error exp-2 ${EXP}`]);
      // …and with a name the engine refuses its regular expression.
      expect(await exp({ name: 'weight' }, PUBLISHED)).toEqual(['fs602 exp-2']);
    });

    it('exp-2: no name passes, a name is checked', async () => {
      expect(await exp({})).toEqual([]);
      expect(await exp({ name: 'weight_kg1' })).toEqual([]);
      expect(await exp({ name: '???' })).toEqual([`fs601 error exp-2 ${EXP}`]);
      // The published expression has no `^…$`: a name passes when a part of it fits.
      expect(await exp({ name: '1abc' })).toEqual([]);
    });

    const mg = (value: number) => ({
      value,
      unit: 'mg',
      system: 'http://unitsofmeasure.org',
      code: 'mg',
    });
    const ingredient = (concentrationRatioRange: unknown) => ({
      resourceType: 'Ingredient',
      status: 'active',
      role: { text: 'active' },
      substance: { code: { concept: { text: 'x' } }, strength: [{ concentrationRatioRange }] },
    });
    const RANGE = 'substance.strength.0.concentrationRatioRange';
    const range = (value: unknown, settings?: ValidateSettings) =>
      found(pkg, ['ratrng-2'], ingredient(value), settings);

    it('ratrng-2 as published: an error on a RatioRange with one numerator', async () => {
      const error = [`fs601 error ratrng-2 ${RANGE}`];
      expect(await range({ lowNumerator: mg(1) }, PUBLISHED)).toEqual(error);
      expect(await range({ highNumerator: mg(2) }, PUBLISHED)).toEqual(error);
      expect(await range({ denominator: mg(1) }, PUBLISHED)).toEqual(error);
      // With both numerators the published text works.
      expect(await range({ lowNumerator: mg(1), highNumerator: mg(2) }, PUBLISHED)).toEqual([]);
    });

    it('ratrng-2: a RatioRange with one numerator or with both passes', async () => {
      expect(await range({ lowNumerator: mg(1), highNumerator: mg(2) })).toEqual([]);
      expect(await range({ lowNumerator: mg(2), highNumerator: mg(2) })).toEqual([]);
      expect(await range({ lowNumerator: mg(1) })).toEqual([]);
      expect(await range({ highNumerator: mg(2) })).toEqual([]);
      expect(await range({ denominator: mg(1) })).toEqual([]);
    });

    // The comparison is kept as published — `lowBoundary() <= highBoundary()`. It needs
    // the boundaries of a Quantity, which the engine has since 0.2.1.
    it('ratrng-2: low above high is an error, units are converted', async () => {
      const error = [`fs601 error ratrng-2 ${RANGE}`];
      const g = (value: number) => ({ ...mg(value), unit: 'g', code: 'g' });
      expect(await range({ lowNumerator: mg(5), highNumerator: mg(2) })).toEqual(error);
      expect(await range({ lowNumerator: g(1), highNumerator: mg(2) })).toEqual(error);
      expect(await range({ lowNumerator: mg(1), highNumerator: g(2) })).toEqual([]);
    });

    it('ratrng-2: numerators that cannot be compared are not a violation', async () => {
      const mL = { ...mg(2), unit: 'mL', code: 'mL' };
      expect(await range({ lowNumerator: mg(1), highNumerator: mL })).toEqual([]);
    });
  },
);

describe('default replacement of mdd-1 (R6)', () => {
  // R6 is not among the test fixtures: the schema is a model with the published text.
  const R6_TEXT =
    '(whenHandedOver.hasValue() and whenPrepared.hasValue()) implies whenHandedOver >= whenPrepared';
  // What R5 and the first two R6 ballots state — the text the replacement is.
  const R5_TEXT =
    'whenHandedOver.empty() or whenPrepared.empty() or whenHandedOver >= whenPrepared';
  const model = (version: string, expression: string) =>
    testContext([
      sd({ type: 'MedicationDispense', version }, {
        MedicationDispense: {
          constraint: [{ key: 'mdd-1', expression, human: 'order', severity: 'error' }],
        },
        'MedicationDispense.whenPrepared': { ...one, type: t('dateTime') },
        'MedicationDispense.whenHandedOver': { ...one, type: t('dateTime') },
      } as SdRows),
    ]);
  const dispense = (dates: Record<string, string>) => ({
    resourceType: 'MedicationDispense',
    ...dates,
  });
  const mdd = (version: string, dates: Record<string, string>, settings?: ValidateSettings) =>
    found(model(version, R6_TEXT), ['mdd-1'], dispense(dates), settings);
  const replaced = async (version: string, expression: string) =>
    (await validate(await model(version, expression), dispense({}))).replaced?.map((r) => r.key);
  const ERROR = ['fs601 error mdd-1 '];

  it('as published: an error on a dispense without both dates', async () => {
    expect(await mdd('6.0.0-ballot4', {}, PUBLISHED)).toEqual(ERROR);
    expect(await mdd('6.0.0-ballot4', { whenPrepared: '2024-01-01' }, PUBLISHED)).toEqual(ERROR);
  });

  // 6.0.0-ballot3 and -ballot5 have the text too and were never listed; a version that is
  // not published yet (6.0.0) is replaced as long as it repeats the text.
  it('replaced wherever the text is, whatever the version: a missing date passes, the order is checked', async () => {
    for (const version of [
      '6.0.0-ballot3',
      '6.0.0-ballot4',
      '6.0.0-ballot5',
      '6.0.0-snapshot1',
      '6.0.0',
    ]) {
      expect(await mdd(version, {})).toEqual([]);
      expect(await mdd(version, { whenPrepared: '2024-01-01' })).toEqual([]);
      expect(await mdd(version, { whenHandedOver: '2024-01-02' })).toEqual([]);
      const inOrder = { whenPrepared: '2024-01-01', whenHandedOver: '2024-01-02' };
      expect(await mdd(version, inOrder)).toEqual([]);
      const reversed = { whenPrepared: '2024-01-03', whenHandedOver: '2024-01-02' };
      expect(await mdd(version, reversed)).toEqual(ERROR);
      expect(await replaced(version, R6_TEXT)).toEqual(['mdd-1']);
    }
  });

  it('a version that states another text keeps it: nothing is replaced', async () => {
    // 6.0.0-ballot1 and -ballot2 state the text of R5.
    for (const version of ['5.0.0', '6.0.0-ballot2', '6.0.0']) {
      expect(await replaced(version, R5_TEXT)).toBeUndefined();
    }
    // One character of difference is another text.
    expect(await replaced('6.0.0-ballot4', `${R6_TEXT} `)).toBeUndefined();
    expect(await found(model('6.0.0-ballot4', `${R6_TEXT} `), ['mdd-1'], dispense({}))).toEqual(
      ERROR,
    );
  });
});
