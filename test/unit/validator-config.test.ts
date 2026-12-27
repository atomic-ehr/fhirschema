import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { StructureDefinition } from '../../src/converter/types';
import {
  DEFAULT_CONFIG,
  type FHIRPathEvaluator,
  RULE_TYPES,
  resolveDeferred,
  type ValidateOptions,
  type ValidateSettings,
  validate,
} from '../../src/index';
import { compileConfig, ruleOfCode } from '../../src/validator/config';
import { FS } from '../../src/validator/index';
import { refOfQuestion, type SchemaLookup } from '../../src/validator/source';
import {
  CORE,
  packageAvailable,
  packageContext,
  type SdRows,
  sd,
  testContext,
} from '../support/sd';

// A tiny self-contained model: no package fixtures needed.
//
// Every invariant's expression is its own key, and the test engine below just
// records which keys it was asked to evaluate — so a test can tell "the rule
// was not run" from "it ran and passed". The terminology and reference stubs
// record what they were asked in the same way.

const U = 'http://example.org/StructureDefinition/';
// Types are asked for by the core url of their code: the test's own types live there.
const RESOURCE = `${CORE}Resource`;
const THING = `${CORE}Thing`;
const LABEL = `${CORE}Label`;
const EXTENSION = `${CORE}Extension`;
const REFERENCE = `${CORE}Reference`;
const PROFILE = `${U}ThingProfile`;

const inv = (...keys: string[]) =>
  keys.map((key) => ({ key, expression: key, human: key, severity: 'error' }));
const t = (...codes: string[]) => codes.map((code) => ({ code }));
const one = { min: 0, max: '1' };
const many = { min: 0, max: '*' };

const definitions: StructureDefinition[] = [
  sd({ type: 'Resource', abstract: true }, {
    Resource: { constraint: inv('res-1', 'dup-1') },
    'Resource.id': { ...one, type: t('id') },
    // A group of children without a type of its own.
    'Resource.meta': { ...one },
    'Resource.meta.profile': { ...many, type: t('canonical') },
  } as SdRows),
  sd({ type: 'Thing', base: 'Resource' }, {
    // `dup-1` is declared here AND in Resource; `ele-1` / `ext-1` are the two
    // invariants the default configuration skips.
    Thing: { constraint: inv('thing-1', 'dup-1', 'ele-1', 'ext-1') },
    'Thing.code': {
      min: 1,
      max: '1',
      type: t('code'),
      binding: { strength: 'required', valueSet: 'urn:vs:letters' },
    },
    'Thing.status': { ...one, type: t('code') },
    'Thing.low': { ...one, type: t('integer') },
    'Thing.when': { ...one, type: t('date') },
    'Thing.note': { ...one, type: t('string'), maxLength: 5 },
    'Thing.owner': { ...one, type: [{ code: 'Reference', targetProfile: [THING] }] },
    'Thing.title': { ...one, type: t('Label') },
    'Thing.names': { ...many, type: t('Label') },
    // Nested backbone: the binding sits two levels down.
    'Thing.contact': { ...one },
    'Thing.contact.phone': { ...one, type: t('string') },
    'Thing.contact.address': { ...one },
    'Thing.contact.address.state': {
      ...one,
      type: t('code'),
      binding: { strength: 'extensible', valueSet: 'urn:vs:states' },
    },
    // Sliced array: the pattern is written inside the slice.
    'Thing.tags': {
      ...many,
      type: t('Label'),
      slicing: { discriminator: [{ type: 'value', path: 'kind' }], rules: 'open' },
    },
    'Thing.tags:main': { path: 'Thing.tags', sliceName: 'main', min: 0, max: '1' },
    'Thing.tags:main.kind': { path: 'Thing.tags.kind', patternCode: 'main' },
    'Thing.tags:main.text': { path: 'Thing.tags.text', patternString: 'M' },
    'Thing.value[x]': { ...one, type: t('string', 'integer') },
    'Thing.extension': { ...many, type: t('Extension') },
    'Thing.modifierExtension': { ...many, type: t('Extension') },
  } as SdRows),
  sd({ type: 'Thing', url: PROFILE, base: THING }, {
    Thing: { constraint: inv('prof-1') },
    // The same binding as in Thing: written in both schemas.
    'Thing.code': { min: 1, binding: { strength: 'required', valueSet: 'urn:vs:letters' } },
    'Thing.status': { fixedCode: 'active' },
    'Thing.low': { max: '0' },
    'Thing.when': { min: 1 },
    'Thing.names': { max: '2' },
    'Thing.value[x]': { type: t('string') },
  } as SdRows),
  sd({ type: 'Label', kind: 'complex-type' }, {
    Label: { constraint: inv('lbl-1') },
    'Label.text': { ...one, type: t('string') },
    'Label.kind': {
      ...one,
      type: t('code'),
      binding: { strength: 'required', valueSet: 'urn:vs:kinds' },
    },
  } as SdRows),
  sd({ type: 'Extension', kind: 'complex-type' }, {
    'Extension.url': { min: 1, max: '1', type: t('uri') },
    'Extension.value[x]': { ...one, type: t('string') },
  } as SdRows),
  sd({ type: 'Reference', kind: 'complex-type' }, {
    'Reference.reference': { ...one, type: t('string') },
  } as SdRows),
  sd({ type: 'Bundle', base: 'Resource' }, {
    'Bundle.type': { min: 1, max: '1', type: t('code') },
    'Bundle.entry': { ...many },
    'Bundle.entry.fullUrl': { ...one, type: t('uri') },
    'Bundle.entry.resource': { ...one, type: t('Resource') },
  } as SdRows),
];

const VALUE_SETS: Record<string, string[]> = {
  'urn:vs:letters': ['a', 'b'],
  'urn:vs:kinds': ['main', 'side'],
  'urn:vs:states': ['CA'],
};

type Run = {
  settings?: ValidateSettings;
  /** Invariant keys that are violated. */
  failing?: string[];
  /** Invariant keys the engine cannot evaluate. */
  broken?: string[];
  options?: ValidateOptions;
};

/** Validate and flatten the result into something a test can read at a glance. */
async function run(data: unknown, { settings, failing = [], broken = [], options }: Run = {}) {
  const ran: string[] = [];
  const asked: string[] = [];
  const resolved: string[] = [];
  const fhirpath: FHIRPathEvaluator = {
    evaluate(expression) {
      ran.push(expression);
      if (broken.includes(expression)) throw new Error('cannot evaluate');
      return [!failing.includes(expression)];
    },
  };
  const ctx = await testContext(definitions, {
    fhirpath,
    ...(settings ? { settings } : {}),
    terminology: {
      validateCode(valueSet, value) {
        asked.push(valueSet);
        return VALUE_SETS[valueSet]?.includes(String(value)) ? 'in' : 'not-in';
      },
    },
    references: {
      resolve(reference) {
        resolved.push(reference);
        return 'resolved';
      },
    },
  });
  const r = await resolveDeferred(ctx, await validate(ctx, data, options));
  return {
    valid: r.valid,
    /** "<code> <severity> <data path>" */
    issues: r.issues.map((i) => `${i.code} ${i.severity} ${i.path.join('.') || '(root)'}`),
    /** The address of the rule each issue broke, in the same order. */
    rules: r.issues.map((i) => i.rule),
    /** Invariant keys the engine was asked to evaluate, sorted, duplicates kept. */
    ran: [...ran].sort(),
    /** Value sets the terminology service was asked about, in order. */
    asked,
    /** References the resolver was asked about. */
    resolved,
    notChecked: r.notChecked,
    raw: r,
  };
}

const thing = (more: Record<string, unknown> = {}) => ({
  resourceType: 'Thing',
  code: 'a',
  ...more,
});
// One `main` tag too many: the slice allows one.
const main = { kind: 'main', text: 'M' };
const profiled = (more: Record<string, unknown> = {}) =>
  thing({ meta: { profile: [PROFILE] }, when: '2024-01-01', ...more });

// ─── every issue says which rule it broke ──────────────────────────────────

describe('issue.rule — the address of the broken rule', () => {
  it('names the schema the rule is written in and the place inside it', async () => {
    const r = await run(thing({ code: 'zzz', low: 'x', when: 'nope', note: 'too long' }));
    // A binding is answered after the walk: its issue comes after the others.
    expect(r.issues).toEqual([
      'fs102 error low',
      'fs107 error when',
      'fs210 error note',
      'fs501 error code',
    ]);
    expect(r.rules).toEqual([
      { rule: 'type', schema: THING, path: 'low' },
      { rule: 'format', schema: THING, path: 'when' },
      { rule: 'value-limit', schema: THING, path: 'note' },
      { rule: 'binding', schema: THING, path: 'code' },
    ]);
  });

  it('a nested element is addressed by its dotted path in the schema, without array indexes', async () => {
    const r = await run(thing({ contact: { address: { state: 'XX' } } }));
    expect(r.issues).toEqual(['fs503 warning contact.address.state']);
    expect(r.rules).toEqual([{ rule: 'binding', schema: THING, path: 'contact.address.state' }]);
  });

  it('a rule reached through a type is addressed in the schema of that type', async () => {
    const r = await run(
      thing({ title: { kind: 'zzz' }, names: [{ kind: 'side' }, { kind: 'q' }] }),
    );
    expect(r.issues).toEqual(['fs501 error title.kind', 'fs501 error names.1.kind']);
    expect(r.rules).toEqual([
      { rule: 'binding', schema: LABEL, path: 'kind' },
      { rule: 'binding', schema: LABEL, path: 'kind' },
    ]);
  });

  it('a rule inside a slice is addressed "<element>:<slice>.<child>"', async () => {
    const r = await run(thing({ tags: [{ kind: 'main', text: 'X' }] }));
    expect(r.issues).toEqual(['fs205 error tags.0.text']);
    expect(r.rules).toEqual([{ rule: 'pattern', schema: THING, path: 'tags:main.text' }]);
  });

  it('an invariant is addressed by schema and key; a slice by element and slice name', async () => {
    const r = await run(thing({ tags: [main, main] }), { failing: ['thing-1'] });
    expect(r.issues).toEqual(['fs601 error (root)', 'fs902 error tags']);
    expect(r.rules).toEqual([
      { rule: 'constraint', schema: THING, key: 'thing-1' },
      { rule: 'slicing', schema: THING, path: 'tags', key: 'main' },
    ]);
  });

  it('required / excluded / fixed / cardinality / choice name the schema that says so', async () => {
    const r = await run(
      thing({
        meta: { profile: [PROFILE] },
        low: 1,
        status: 'draft',
        names: [{ text: 'a' }, { text: 'b' }, { text: 'c' }],
        valueInteger: 5,
      }),
    );
    expect(r.issues).toEqual([
      'fs301 error when',
      'fs801 error valueInteger',
      'fs207 error low',
      'fs206 error status',
      'fs302 error names',
    ]);
    expect(r.rules).toEqual([
      { rule: 'required', schema: PROFILE, path: 'when' },
      { rule: 'choice', schema: PROFILE, path: 'value' },
      { rule: 'excluded', schema: PROFILE, path: 'low' },
      { rule: 'fixed', schema: PROFILE, path: 'status' },
      { rule: 'cardinality', schema: PROFILE, path: 'names' },
    ]);
  });

  it('rules with no place in a schema carry only their type (and a key, if any)', async () => {
    const r = await run(
      thing({ bogus: 1, extension: [{ url: 'http://example.org/unknown', valueString: 'x' }] }),
    );
    expect(r.issues).toEqual(['fs201 error bogus', 'fs1101 warning extension.0']);
    expect(r.rules).toEqual([
      { rule: 'unknown-element' },
      { rule: 'extension', key: 'http://example.org/unknown' },
    ]);
  });

  it('every issue code belongs to exactly one rule type, and every rule type has a code', () => {
    const perType = new Map<string, number>();
    for (const code of Object.values(FS)) {
      const type = ruleOfCode(code);
      expect(RULE_TYPES).toContain(type);
      perType.set(type, (perType.get(type) ?? 0) + 1);
    }
    expect(RULE_TYPES).toHaveLength(26);
    expect([...perType.keys()].sort()).toEqual([...RULE_TYPES].sort());
    expect(perType.get('type')).toBe(6);
    expect(perType.get('format')).toBe(19);
    expect(perType.get('narrative')).toBe(5);
    expect(perType.get('binding')).toBe(4);
  });
});

// ─── the default configuration ─────────────────────────────────────────────

describe('default configuration', () => {
  it('skips ele-1 — not ext-1 — and the result says so by address', async () => {
    const r = await run(thing());
    expect(r.ran).toEqual(['dup-1', 'dup-1', 'ext-1', 'res-1', 'thing-1']);
    expect(r.notChecked).toEqual([{ rule: 'constraint', schema: THING, key: 'ele-1', count: 1 }]);
  });

  it('is exported, so a caller can see it and build on it', () => {
    // `replace` has tests of its own: constraint-replace.test.ts.
    expect({ skip: DEFAULT_CONFIG.skip, severity: DEFAULT_CONFIG.severity }).toEqual({
      skip: [
        { rule: 'constraint', key: ['ele-1', 'txt-1', 'txt-2'] },
        { rule: 'system-value' },
        { rule: 'extension-slice' },
      ],
      severity: [],
    });
    expect(Object.keys(DEFAULT_CONFIG)).toEqual([
      'defaultPackages',
      'extensionsWithoutDefinition',
      'crossVersionExtensions',
      'crossVersionPackage',
      'exampleExtensionUrls',
      'bindingExceptions',
      'extensionContexts',
      'freeExtensionPlaces',
      'interfaces',
      'idScopes',
      'formatOverrides',
      'codeChecks',
      'skip',
      'severity',
      'replace',
    ]);
  });

  it("a caller's skip list REPLACES the default one: ele-1 runs again", async () => {
    const r = await run(thing(), { settings: { skip: [] } });
    expect(r.ran).toEqual(['dup-1', 'dup-1', 'ele-1', 'ext-1', 'res-1', 'thing-1']);
    expect('notChecked' in r.raw).toBe(false);
  });

  it('spread the default list to keep it', async () => {
    const r = await run(thing(), {
      settings: { skip: [...DEFAULT_CONFIG.skip, { rule: 'constraint', key: 'thing-1' }] },
    });
    expect(r.ran).toEqual(['dup-1', 'dup-1', 'ext-1', 'res-1']);
  });

  it('settings that set only `severity` keep the default skip list', async () => {
    const r = await run(thing(), {
      settings: { severity: [{ rule: 'unknown-element', level: 'warning' }] },
    });
    expect(r.ran).toEqual(['dup-1', 'dup-1', 'ext-1', 'res-1', 'thing-1']);
  });
});

// ─── skip ──────────────────────────────────────────────────────────────────

describe('skip — the rule is not run', () => {
  describe('constraint', () => {
    it('by key, in any schema', async () => {
      const r = await run(thing(), {
        failing: ['dup-1'],
        settings: { skip: [{ rule: 'constraint', key: 'dup-1' }] },
      });
      expect(r.issues).toEqual([]);
      expect(r.ran).not.toContain('dup-1');
    });

    it('by schema and key: only the copy written in that schema', async () => {
      const before = await run(thing(), { failing: ['dup-1'] });
      expect(before.rules).toEqual([
        { rule: 'constraint', schema: RESOURCE, key: 'dup-1' },
        { rule: 'constraint', schema: THING, key: 'dup-1' },
      ]);

      const after = await run(thing(), {
        failing: ['dup-1'],
        settings: { skip: [{ rule: 'constraint', schema: RESOURCE, key: 'dup-1' }] },
      });
      expect(after.rules).toEqual([{ rule: 'constraint', schema: THING, key: 'dup-1' }]);
      expect(after.ran.filter((k) => k === 'dup-1')).toHaveLength(1);
    });

    it('by schema: every invariant written in it', async () => {
      const r = await run(thing({ title: { text: 'a' } }), {
        settings: { skip: [{ rule: 'constraint', schema: THING }] },
      });
      expect(r.ran).toEqual(['dup-1', 'lbl-1', 'res-1']);
    });

    it('the whole type: the engine is never called, and what was passed over is listed', async () => {
      const r = await run(thing({ title: { text: 'a' } }), {
        failing: ['thing-1', 'lbl-1'],
        settings: { skip: [{ rule: 'constraint' }] },
      });
      expect(r.ran).toEqual([]);
      expect(r.issues).toEqual([]);
      expect(r.notChecked).toEqual([
        { rule: 'constraint', schema: RESOURCE, key: 'res-1', count: 1 },
        { rule: 'constraint', schema: RESOURCE, key: 'dup-1', count: 1 },
        { rule: 'constraint', schema: THING, key: 'thing-1', count: 1 },
        { rule: 'constraint', schema: THING, key: 'dup-1', count: 1 },
        { rule: 'constraint', schema: THING, key: 'ele-1', count: 1 },
        { rule: 'constraint', schema: THING, key: 'ext-1', count: 1 },
        { rule: 'constraint', schema: LABEL, key: 'lbl-1', count: 1 },
      ]);
    });
  });

  describe('binding — the terminology service is not asked', () => {
    it('one binding, by schema and path', async () => {
      const data = thing({ code: 'zzz', contact: { address: { state: 'XX' } } });
      const before = await run(data);
      expect(before.issues).toEqual(['fs501 error code', 'fs503 warning contact.address.state']);
      expect(before.asked).toEqual(['urn:vs:letters', 'urn:vs:states']);

      const after = await run(data, {
        settings: { skip: [{ rule: 'binding', schema: THING, path: 'contact.address.state' }] },
      });
      expect(after.issues).toEqual(['fs501 error code']);
      expect(after.asked).toEqual(['urn:vs:letters']);
      expect(after.notChecked).toEqual([
        { rule: 'binding', schema: THING, path: 'contact.address.state', count: 1 },
      ]);
    });

    it('every binding written in one schema', async () => {
      const data = thing({ code: 'zzz', title: { kind: 'zzz' } });
      const r = await run(data, { settings: { skip: [{ rule: 'binding', schema: THING }] } });
      expect(r.issues).toEqual(['fs501 error title.kind']);
      expect(r.asked).toEqual(['urn:vs:kinds']);
    });

    it('a binding written in a type is skipped wherever that type is used', async () => {
      const data = thing({ title: { kind: 'zzz' }, names: [{ kind: 'q' }] });
      const r = await run(data, {
        settings: { skip: [{ rule: 'binding', schema: LABEL, path: 'kind' }] },
      });
      expect(r.issues).toEqual([]);
      expect(r.asked).toEqual(['urn:vs:letters']);
      expect(r.notChecked).toEqual([{ rule: 'binding', schema: LABEL, path: 'kind', count: 2 }]);
    });

    it('a binding written in both the profile and its base: skipping the profile leaves the base', async () => {
      // Two rules that are alike, with two addresses. (Thing itself is reached
      // twice — by resourceType and as the profile's base — but is one node of
      // the schema set, so its binding is checked once.)
      const before = await run(profiled({ code: 'zzz' }));
      expect(before.rules).toEqual([
        { rule: 'binding', schema: THING, path: 'code' },
        { rule: 'binding', schema: PROFILE, path: 'code' },
      ]);
      // …and the terminology engine is asked once: it is the same question twice.
      expect(before.asked).toHaveLength(1);

      const after = await run(profiled({ code: 'zzz' }), {
        settings: { skip: [{ rule: 'binding', schema: PROFILE }] },
      });
      expect(after.rules).toEqual([{ rule: 'binding', schema: THING, path: 'code' }]);
      expect(after.asked).toHaveLength(1);
    });

    it('no schema: the binding of that path in any schema', async () => {
      const r = await run(profiled({ code: 'zzz' }), {
        settings: { skip: [{ rule: 'binding', path: 'code' }] },
      });
      expect(r.issues).toEqual([]);
      expect(r.asked).toEqual([]);
    });

    it('the whole type', async () => {
      const data = thing({ code: 'zzz', title: { kind: 'zzz' } });
      const r = await run(data, { settings: { skip: [{ rule: 'binding' }] } });
      expect(r.issues).toEqual([]);
      expect(r.asked).toEqual([]);
    });
  });

  it('pattern inside a slice', async () => {
    const r = await run(thing({ tags: [{ kind: 'main', text: 'X' }] }), {
      settings: { skip: [{ rule: 'pattern', schema: THING, path: 'tags:main.text' }] },
    });
    expect(r.issues).toEqual([]);
    expect(r.notChecked).toEqual([
      { rule: 'pattern', schema: THING, path: 'tags:main.text', count: 1 },
    ]);
  });

  it('slicing: one slice, by element and slice name', async () => {
    const r = await run(thing({ tags: [main, main] }), {
      settings: { skip: [{ rule: 'slicing', schema: THING, path: 'tags', key: 'main' }] },
    });
    expect(r.issues).toEqual([]);
  });

  it('required: only the copy written in the named schema', async () => {
    const data = { resourceType: 'Thing', meta: { profile: [PROFILE] } };
    const before = await run(data);
    expect(before.issues).toEqual(['fs301 error code', 'fs301 error when']);
    expect(before.rules).toEqual([
      { rule: 'required', schema: THING, path: 'code' },
      { rule: 'required', schema: PROFILE, path: 'when' },
    ]);

    // `code` is required by Thing too, so it is still reported.
    const profileOff = await run(data, {
      settings: { skip: [{ rule: 'required', schema: PROFILE }] },
    });
    expect(profileOff.issues).toEqual(['fs301 error code']);

    // Skipping Thing's copy alone leaves the profile's.
    const thingOff = await run(data, {
      settings: { skip: [{ rule: 'required', schema: THING, path: 'code' }] },
    });
    expect(thingOff.rules).toEqual([
      { rule: 'required', schema: PROFILE, path: 'code' },
      { rule: 'required', schema: PROFILE, path: 'when' },
    ]);

    const bothOff = await run(data, {
      settings: { skip: [{ rule: 'required', schema: [THING, PROFILE], path: 'code' }] },
    });
    expect(bothOff.issues).toEqual(['fs301 error when']);
  });

  it('excluded: the element is an ordinary element again, and is validated', async () => {
    const skip = [{ rule: 'excluded' as const, schema: PROFILE, path: 'low' }];
    expect((await run(profiled({ low: 1 }), { settings: { skip } })).issues).toEqual([]);
    expect((await run(profiled({ low: 'x' }), { settings: { skip } })).issues).toEqual([
      'fs102 error low',
    ]);
  });

  it('cardinality: a skipped bound takes no part in "tightest"', async () => {
    const data = profiled({ names: [{ text: 'a' }, { text: 'b' }, { text: 'c' }] });
    expect((await run(data)).issues).toEqual(['fs302 error names']);
    const r = await run(data, {
      settings: { skip: [{ rule: 'cardinality', schema: PROFILE, path: 'names' }] },
    });
    expect(r.issues).toEqual([]);
  });

  it('fixed', async () => {
    const r = await run(profiled({ status: 'draft' }), {
      settings: { skip: [{ rule: 'fixed', schema: PROFILE, path: 'status' }] },
    });
    expect(r.issues).toEqual([]);
  });

  it('choice: a skipped narrowing does not narrow', async () => {
    expect((await run(profiled({ valueInteger: 5 }))).issues).toEqual(['fs801 error valueInteger']);
    const r = await run(profiled({ valueInteger: 5 }), {
      settings: { skip: [{ rule: 'choice', schema: PROFILE, path: 'value' }] },
    });
    expect(r.issues).toEqual([]);
    // Still a choice: two variants at once are reported by the base schema.
    const both = await run(profiled({ valueInteger: 5, valueString: 's' }), {
      settings: { skip: [{ rule: 'choice', schema: PROFILE, path: 'value' }] },
    });
    expect(both.issues).toEqual(['fs802 error (root)']);
    expect(both.rules).toEqual([{ rule: 'choice', schema: THING, path: 'value' }]);
  });

  it('format: the lexical form is not checked, the JSON type still is', async () => {
    const skip = [{ rule: 'format' as const }];
    const r = await run(thing({ when: 'not-a-date', id: 'bad id!', low: 'x' }), {
      settings: { skip },
    });
    expect(r.issues).toEqual(['fs102 error low']);
    expect(r.notChecked).toContainEqual({ rule: 'format', schema: THING, path: 'when', count: 1 });

    const wrongType = await run(thing({ when: 20240101 }), { settings: { skip } });
    expect(wrongType.issues).toEqual(['fs101 error when']);
    expect(wrongType.rules).toEqual([{ rule: 'type', schema: THING, path: 'when' }]);
  });

  it('format of one element only', async () => {
    const r = await run(thing({ when: 'nope', id: 'bad id!' }), {
      settings: { skip: [{ rule: 'format', schema: THING, path: 'when' }] },
    });
    expect(r.issues).toEqual(['fs110 error id']);
  });

  it('type and value-limit of one element', async () => {
    const r = await run(thing({ low: 'x', note: 'too long' }), {
      settings: {
        skip: [
          { rule: 'type', schema: THING, path: 'low' },
          { rule: 'value-limit', schema: THING, path: 'note' },
        ],
      },
    });
    expect(r.issues).toEqual([]);
    expect(r.notChecked).toEqual([
      { rule: 'type', schema: THING, path: 'low', count: 1 },
      { rule: 'value-limit', schema: THING, path: 'note', count: 1 },
    ]);
  });

  it('unknown-element', async () => {
    const r = await run(thing({ bogus: 1, other: 2 }), {
      settings: { skip: [{ rule: 'unknown-element' }] },
    });
    expect(r.issues).toEqual([]);
    expect(r.notChecked).toEqual([{ rule: 'unknown-element', count: 2 }]);
  });

  it('reference: neither the target type nor the resolver is checked', async () => {
    const data = thing({ owner: { reference: 'Patient/1' } });
    const before = await run(data);
    expect(before.issues).toEqual(['fs1001 error owner.reference']);
    expect(before.rules).toEqual([{ rule: 'reference', schema: THING, path: 'owner' }]);
    expect(before.resolved).toEqual(['Patient/1']);

    for (const skip of [
      [{ rule: 'reference' as const, schema: THING, path: 'owner' }],
      [{ rule: 'reference' as const }],
    ]) {
      const after = await run(data, { settings: { skip } });
      expect(after.issues).toEqual([]);
      expect(after.resolved).toEqual([]);
      expect(after.notChecked).toEqual([
        { rule: 'reference', schema: THING, path: 'owner', count: 1 },
      ]);
    }
  });

  it('extension: by url, the definition is not looked up; the Extension shape still is', async () => {
    const url = 'http://example.org/unknown';
    const data = thing({ extension: [{ url, valueString: 5 }] });
    const before = await run(data);
    expect(before.issues).toEqual([
      'fs1101 warning extension.0',
      'fs101 error extension.0.valueString',
    ]);

    const after = await run(data, { settings: { skip: [{ rule: 'extension', key: url }] } });
    expect(after.issues).toEqual(['fs101 error extension.0.valueString']);
    expect(after.notChecked).toEqual([{ rule: 'extension', key: url, count: 1 }]);
  });

  it('extension: the understood-modifier check goes with the whole type', async () => {
    const data = thing({ modifierExtension: [{ url: EXTENSION, valueString: 'x' }] });
    const strict = { errorOnUnknownModifierExtension: true };
    // The core Extension is not a modifier: in modifierExtension it is fs1108 too (as Java).
    expect((await run(data, { settings: strict })).issues).toEqual([
      'fs1102 error modifierExtension.0',
      'fs1108 error modifierExtension.0',
    ]);
    const after = await run(data, { settings: { ...strict, skip: [{ rule: 'extension' }] } });
    expect(after.issues).toEqual([]);
  });

  it('bundle: the integrity pass is not run', async () => {
    const bundle = {
      resourceType: 'Bundle',
      type: 'collection',
      entry: [{ fullUrl: 'not-absolute', resource: thing() }],
    };
    const before = await run(bundle);
    expect(before.issues).toEqual(['fs1003 error entry.0.fullUrl']);
    expect(before.rules).toEqual([{ rule: 'bundle' }]);

    const after = await run(bundle, { settings: { skip: [{ rule: 'bundle' }] } });
    expect(after.issues).toEqual([]);
    expect(after.notChecked).toEqual([{ rule: 'bundle', count: 1 }]);
  });

  it('applies inside a Bundle entry: the address is a place in the schema, not in the data', async () => {
    const bundle = {
      resourceType: 'Bundle',
      type: 'collection',
      entry: [{ fullUrl: 'urn:uuid:1', resource: thing({ low: 'x' }) }],
    };
    const before = await run(bundle);
    expect(before.issues).toEqual(['fs102 error entry.0.resource.low']);
    expect(before.rules).toEqual([{ rule: 'type', schema: THING, path: 'low' }]);

    const after = await run(bundle, {
      settings: { skip: [{ rule: 'type', schema: THING, path: 'low' }] },
    });
    expect(after.issues).toEqual([]);
    expect(after.notChecked).toEqual([{ rule: 'type', schema: THING, path: 'low', count: 1 }]);
  });

  it('`path` matches exactly: the parent does not cover its children', async () => {
    const data = thing({ contact: { address: { state: 'XX' } } });
    // Without a schema the entry cannot be checked; it simply selects nothing.
    const r = await run(data, {
      settings: { skip: [{ rule: 'binding', path: 'contact.address' }] },
    });
    expect(r.issues).toEqual(['fs503 warning contact.address.state']);
    // With a schema it is rejected: there is no binding at that place.
    await expect(
      run(data, {
        settings: { skip: [{ rule: 'binding', schema: THING, path: 'contact.address' }] },
      }),
    ).rejects.toThrow('no binding at "contact.address" in schema Thing');
  });

  it('order does not matter: skip is a set', async () => {
    const a = { rule: 'constraint' as const, key: 'thing-1' };
    const b = { rule: 'constraint' as const, schema: THING };
    const one = await run(thing(), { settings: { skip: [a, b] } });
    const two = await run(thing(), { settings: { skip: [b, a] } });
    expect(one.ran).toEqual(['dup-1', 'res-1']);
    expect(two.ran).toEqual(one.ran);
  });

  it('`valid` speaks only for the rules that ran', async () => {
    const r = await run(thing({ code: 'zzz' }), { settings: { skip: [{ rule: 'binding' }] } });
    expect(r.valid).toBe(true);
    expect(r.notChecked).toEqual([{ rule: 'binding', schema: THING, path: 'code', count: 1 }]);
  });
});

// ─── severity ──────────────────────────────────────────────────────────────

describe('severity — the rule runs and reports at another level', () => {
  it('re-grades by address; an error turned into a warning no longer makes the resource invalid', async () => {
    const before = await run(thing({ bogus: 1 }), { failing: ['thing-1'] });
    expect(before.issues).toEqual(['fs601 error (root)', 'fs201 error bogus']);
    expect(before.valid).toBe(false);

    const after = await run(thing({ bogus: 1 }), {
      failing: ['thing-1'],
      settings: {
        severity: [
          { rule: 'constraint', schema: THING, key: 'thing-1', level: 'warning' },
          { rule: 'unknown-element', level: 'information' },
        ],
      },
    });
    expect(after.issues).toEqual(['fs601 warning (root)', 'fs201 information bogus']);
    expect(after.valid).toBe(true);
    expect(after.ran).toContain('thing-1');
  });

  it('can raise a level too', async () => {
    const r = await run(thing({ contact: { address: { state: 'XX' } } }), {
      settings: { severity: [{ rule: 'binding', level: 'error' }] },
    });
    expect(r.issues).toEqual(['fs503 error contact.address.state']);
    expect(r.valid).toBe(false);
  });

  it('two entries on one rule: the one with more address fields wins, whatever the order', async () => {
    const data = thing({ code: 'zzz', contact: { address: { state: 'XX' } } });
    const wide = { rule: 'binding' as const, level: 'information' as const };
    const narrow = {
      rule: 'binding' as const,
      schema: THING,
      path: 'contact.address.state',
      level: 'error' as const,
    };
    for (const severity of [
      [wide, narrow],
      [narrow, wide],
    ]) {
      const r = await run(data, { settings: { severity } });
      expect(r.issues).toEqual(['fs501 information code', 'fs503 error contact.address.state']);
    }
  });

  it('equally specific entries: the stricter level wins', async () => {
    const r = await run(thing(), {
      failing: ['thing-1'],
      settings: {
        severity: [
          { rule: 'constraint', key: 'thing-1', level: 'information' },
          { rule: 'constraint', key: 'thing-1', level: 'warning' },
        ],
      },
    });
    expect(r.issues).toEqual(['fs601 warning (root)']);
  });

  it('skip wins over severity', async () => {
    const r = await run(thing(), {
      failing: ['thing-1'],
      settings: {
        skip: [{ rule: 'constraint', key: 'thing-1' }],
        severity: [{ rule: 'constraint', key: 'thing-1', level: 'warning' }],
      },
    });
    expect(r.issues).toEqual([]);
    expect(r.ran).not.toContain('thing-1');
  });

  it('does not touch fs602: "the engine could not evaluate" is not a verdict on the data', async () => {
    const r = await run(thing(), {
      broken: ['thing-1'],
      settings: { severity: [{ rule: 'constraint', level: 'error' }] },
    });
    expect(r.issues).toEqual(['fs602 warning (root)']);
    expect(r.valid).toBe(true);
  });
});

// ─── metaProfiles ──────────────────────────────────────────────────────────

describe('metaProfiles: false — a choice of input schemas, not a rule', () => {
  it('profiles claimed in meta.profile are not applied', async () => {
    const data = thing({ meta: { profile: [PROFILE] } });
    const before = await run(data, { failing: ['prof-1'] });
    expect(before.issues).toEqual(['fs601 error (root)', 'fs301 error when']);

    const after = await run(data, { failing: ['prof-1'], settings: { metaProfiles: false } });
    expect(after.issues).toEqual([]);
    expect(after.ran).not.toContain('prof-1');
    expect(after.notChecked).toContainEqual({ rule: 'profile', key: PROFILE, count: 1 });
  });

  it('an unknown profile is then not reported even in strict mode', async () => {
    const data = thing({ meta: { profile: [`${U}Nope`] } });
    const before = await run(data, { options: { strict: true } });
    expect(before.issues).toEqual(['fs701 error meta.profile']);
    expect(before.rules).toEqual([{ rule: 'profile', key: `${U}Nope` }]);

    const after = await run(data, { options: { strict: true }, settings: { metaProfiles: false } });
    expect(after.issues).toEqual([]);
  });
});

// ─── a wrong configuration must not pass silently ──────────────────────────

describe('invalid configuration throws', () => {
  const bad = async (settings: unknown) =>
    validate(
      await testContext(definitions, { fhirpath: false, settings: settings as ValidateSettings }),
      thing(),
    );
  const skip = (entry: unknown) => bad({ skip: [entry] });

  it('unknown setting', async () => {
    await expect(bad({ skipp: [] })).rejects.toThrow('unknown setting "skipp"');
  });

  it('unknown rule type', async () => {
    await expect(skip({ rule: 'bindings' })).rejects.toThrow(
      'skip[0].rule "bindings" is not a rule type',
    );
  });

  it('unknown field', async () => {
    await expect(skip({ rule: 'binding', element: 'code' })).rejects.toThrow(
      'skip[0] has an unknown field "element"',
    );
  });

  it('`level` belongs to severity only, and is required there', async () => {
    await expect(skip({ rule: 'binding', level: 'warning' })).rejects.toThrow(
      'skip[0] has an unknown field "level"',
    );
    await expect(bad({ severity: [{ rule: 'binding' }] })).rejects.toThrow(
      'severity[0].level must be one of error, warning, information',
    );
    await expect(bad({ severity: [{ rule: 'binding', level: 'off' }] })).rejects.toThrow(
      'severity[0].level must be one of',
    );
  });

  it('an address field the rule type does not have', async () => {
    await expect(skip({ rule: 'unknown-element', schema: THING })).rejects.toThrow(
      'rule "unknown-element" has no address, remove "schema"',
    );
    await expect(skip({ rule: 'binding', key: 'x' })).rejects.toThrow(
      'rule "binding" has no "key" (it is addressed by schema, path)',
    );
  });

  it('empty list in a field', async () => {
    await expect(skip({ rule: 'constraint', key: [] })).rejects.toThrow(
      'skip[0].key must not be an empty list',
    );
  });

  describe('an address that names nothing', () => {
    it('schema that does not resolve', async () => {
      await expect(skip({ rule: 'binding', schema: `${U}Thnig` })).rejects.toThrow(
        `skip[0]: schema not found: ${U}Thnig`,
      );
    });

    it('path that does not exist', async () => {
      await expect(
        skip({ rule: 'binding', schema: THING, path: 'contact.adress.state' }),
      ).rejects.toThrow('schema Thing has no element "contact.adress"');
    });

    it('path that crosses a type boundary: the message says where the rule is written', async () => {
      await expect(skip({ rule: 'binding', schema: THING, path: 'title.kind' })).rejects.toThrow(
        `schema Thing has no element "title.kind": "title" is of type Label, so its rules are written in schema ${LABEL}, path "kind"`,
      );
    });

    it('slice that does not exist', async () => {
      await expect(
        skip({ rule: 'pattern', schema: THING, path: 'tags:mian.text' }),
      ).rejects.toThrow('element "tags" of schema Thing has no slice "mian"');
    });

    it('a required / excluded element is named by the list of its parent, not by an entry of its own', async () => {
      // `when` and `low` have no element entry in ThingProfile; they are listed.
      await expect(
        skip({ rule: 'required', schema: PROFILE, path: 'when' }),
      ).resolves.toBeDefined();
      await expect(skip({ rule: 'excluded', schema: PROFILE, path: 'low' })).resolves.toBeDefined();
      await expect(skip({ rule: 'excluded', schema: PROFILE, path: 'when' })).rejects.toThrow(
        '"when" is not excluded in schema ThingProfile',
      );
    });

    it('no rule of that type at the path', async () => {
      await expect(skip({ rule: 'binding', schema: THING, path: 'low' })).rejects.toThrow(
        'no binding at "low" in schema Thing',
      );
      await expect(skip({ rule: 'required', schema: THING, path: 'low' })).rejects.toThrow(
        '"low" is not required in schema Thing',
      );
    });

    it('no invariant with that key in the schema', async () => {
      await expect(skip({ rule: 'constraint', schema: PROFILE, key: 'thing-1' })).rejects.toThrow(
        'schema ThingProfile has no constraint "thing-1"',
      );
    });

    it('no rule of that type anywhere in the schema', async () => {
      await expect(skip({ rule: 'binding', schema: REFERENCE })).rejects.toThrow(
        'schema Reference has no binding',
      );
    });

    it('an entry without a schema cannot be checked, and is accepted', async () => {
      await expect(skip({ rule: 'constraint', key: 'no-such-key' })).resolves.toBeDefined();
    });
  });
});

describe('compilation', () => {
  it('is done for each call and kept nowhere: a failure is not the answer of the next call', async () => {
    const ctx = await testContext(definitions, { fhirpath: false });
    let down = true;
    const resolve: SchemaLookup = (ref) => {
      if (down) throw new Error('the source is down');
      return ctx.fhirschema.resolve(ref);
    };
    const settings: ValidateSettings = {
      skip: [{ rule: 'constraint', schema: THING, key: 'thing-1' }],
    };
    await expect(compileConfig(settings, resolve)).rejects.toThrow('the source is down');
    down = false;
    const first = await compileConfig(settings, resolve);
    expect(first).not.toBe(await compileConfig(settings, resolve));
  });
});

// ─── real schemas: R4 core + US Core ───────────────────────────────────────

const REAL_PACKAGES = ['hl7.fhir.us.core', 'hl7.fhir.r4.core'];
const REAL = REAL_PACKAGES.every(packageAvailable);

describe.skipIf(!REAL)('on real schemas (R4 core + US Core)', () => {
  const H = 'http://hl7.org/fhir/StructureDefinition/';
  const US = 'http://hl7.org/fhir/us/core/StructureDefinition/us-core-patient';
  // One context over the packages for the settings checks, asked as the validator asks
  // (`HumanName` is the core url of HumanName); built only when a test runs.
  let realCtx: ReturnType<typeof packageContext> | undefined;
  const real: SchemaLookup = async (ref) => {
    realCtx ??= packageContext(REAL_PACKAGES);
    const { url, version } = refOfQuestion(ref);
    return (await realCtx).fhirschema.resolve(url, version ? { version } : undefined);
  };

  const patient = {
    resourceType: 'Patient',
    meta: { profile: [US] },
    name: [{ use: 'official' }],
    gender: 'M',
    birthDate: '1990-13-45',
    maritalStatus: {
      coding: [{ system: 'http://terminology.hl7.org/CodeSystem/v3-MaritalStatus', code: 'ZZ' }],
    },
    address: [{ state: 'XX' }],
    generalPractitioner: [{ reference: 'Device/1' }],
    nickname: 'Bob',
  };
  const SETS: Record<string, string[]> = {
    'http://hl7.org/fhir/ValueSet/administrative-gender': ['male', 'female', 'other', 'unknown'],
    'http://hl7.org/fhir/ValueSet/marital-status': ['M', 'S', 'D', 'W', 'UNK'],
    'http://hl7.org/fhir/us/core/ValueSet/us-core-usps-state': ['CA', 'NY', 'TX'],
  };

  async function check(settings?: ValidateSettings) {
    const asked: string[] = [];
    const ctx = await packageContext(REAL_PACKAGES, [], {
      ...(settings ? { settings } : {}),
      terminology: {
        validateCode(valueSet, value) {
          // A Coding no binding judges is asked of its code system: this engine has none.
          if (valueSet === undefined) return 'unknown';
          asked.push(valueSet);
          const set = SETS[valueSet.replace(/\|.*$/, '')];
          if (!set) return 'unknown';
          const codes =
            typeof value === 'string'
              ? [value]
              : ((value as { coding?: { code: string }[] }).coding ?? []).map((c) => c.code);
          return codes.some((c) => set.includes(c)) ? 'in' : 'not-in';
        },
      },
    });
    const r = await resolveDeferred(ctx, await validate(ctx, patient));
    return {
      asked,
      notChecked: r.notChecked,
      issues: r.issues.map((i) => {
        const rule = i.rule as NonNullable<typeof i.rule>;
        const where = [rule.schema?.split('/').pop(), rule.path, rule.key].filter(Boolean);
        return `${i.code} ${i.severity} ${i.path.join('.') || '(root)'} <- ${[rule.rule, ...where].join(' ')}`;
      }),
    };
  }

  it('baseline: 10 issues, 5 terminology calls, each issue with its address', async () => {
    const r = await check();
    expect(r.issues).toEqual([
      'fs601 warning (root) <- constraint DomainResource dom-6',
      'fs601 error (root) <- constraint us-core-patient us-core-6',
      'fs301 error identifier <- required us-core-patient identifier',
      'fs107 error birthDate <- format Patient birthDate',
      'fs1001 error generalPractitioner.0.reference <- reference Patient generalPractitioner',
      'fs201 error nickname <- unknown-element',
      // bindings are answered after the walk
      'fs501 error gender <- binding Patient gender',
      'fs501 error gender <- binding us-core-patient gender',
      'fs503 warning maritalStatus <- binding Patient maritalStatus',
      'fs503 warning address.0.state <- binding us-core-patient address.state',
    ]);
    expect(r.asked).toHaveLength(5);
    // The engine of this test knows four value sets: what it cannot tell is not checked,
    // and says why — it does not pass silently.
    expect(r.notChecked).toEqual([
      { rule: 'constraint', schema: `${H}Element`, key: 'ele-1', count: 6 },
      {
        rule: 'binding',
        schema: `${H}HumanName`,
        path: 'use',
        count: 1,
        reason: 'the terminology engine cannot tell',
      },
      // maritalStatus is not in its value set, so its coding is asked of its own code
      // system (DESIGN.md §5.21) — and this engine knows no code system.
      { rule: 'code', count: 1, reason: 'the terminology engine cannot tell' },
    ]);
  });

  it('skip every binding written in us-core-patient: 2 issues and 2 terminology calls fewer', async () => {
    const r = await check({ skip: [...DEFAULT_CONFIG.skip, { rule: 'binding', schema: US }] });
    expect(r.issues).toHaveLength(8);
    expect(r.asked).toHaveLength(3);
    // `gender` is bound in base Patient too, so it is still checked.
    expect(r.issues.filter((i) => i.includes(' gender '))).toEqual([
      'fs501 error gender <- binding Patient gender',
    ]);
  });

  it('a complex configuration', async () => {
    const r = await check({
      skip: [
        ...DEFAULT_CONFIG.skip,
        { rule: 'constraint', schema: `${H}DomainResource`, key: 'dom-6' },
        { rule: 'binding', schema: US },
        { rule: 'binding', schema: `${H}Patient`, path: 'maritalStatus' },
        { rule: 'reference' },
      ],
      severity: [
        { rule: 'constraint', schema: US, key: 'us-core-6', level: 'warning' },
        { rule: 'unknown-element', level: 'warning' },
      ],
    });
    expect(r.issues).toEqual([
      'fs601 warning (root) <- constraint us-core-patient us-core-6',
      'fs301 error identifier <- required us-core-patient identifier',
      'fs107 error birthDate <- format Patient birthDate',
      'fs201 warning nickname <- unknown-element',
      'fs501 error gender <- binding Patient gender',
    ]);
    expect(r.asked).toHaveLength(2);
    // The binding of maritalStatus is skipped, so no binding judges its Coding: the code is
    // asked of its code system (§5.21) — whatever was validated before with these objects.
    expect(r.notChecked).toContainEqual({
      rule: 'code',
      count: 1,
      reason: 'the terminology engine cannot tell',
    });
  });

  it('every JSON example in docs/validator-config.md is a valid configuration for these schemas', () => {
    const doc = readFileSync(join(import.meta.dir, '../../docs/validator-config.md'), 'utf8');
    const blocks = [...doc.matchAll(/```json\n([\s\S]*?)```/g)].map((m) =>
      JSON.parse(m[1] as string),
    );
    let entries = 0;
    let configs = 0;
    for (const block of blocks) {
      if (Array.isArray(block)) continue; // the `notChecked` sample
      if ('rule' in block) {
        entries++;
        compileConfig('level' in block ? { severity: [block] } : { skip: [block] }, real);
      } else {
        configs++;
        compileConfig(block, real);
      }
    }
    expect({ entries, configs }).toEqual({ entries: 10, configs: 8 });
  });

  it('nested and sliced addresses from real profiles are accepted; a path across a type is explained', () => {
    const PULSE = 'http://hl7.org/fhir/us/core/StructureDefinition/us-core-pulse-oximetry';
    const ok = (entry: NonNullable<ValidateSettings['skip']>[number]) =>
      compileConfig({ skip: [entry] }, real);
    ok({
      rule: 'reference',
      schema: `${H}ImplementationGuide`,
      path: 'definition.resource.reference',
    });
    ok({ rule: 'pattern', schema: PULSE, path: 'component:FlowRate.code' });
    ok({ rule: 'binding', schema: `${H}HumanName`, path: 'use' });
    expect(() => ok({ rule: 'binding', schema: `${H}Patient`, path: 'name.use' })).toThrow(
      `schema Patient has no element "name.use": "name" is of type HumanName, so its rules are written in schema ${H}HumanName, path "use"`,
    );
  });
});
