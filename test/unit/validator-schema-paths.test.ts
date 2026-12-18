import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { StructureDefinition } from '../../src/converter/types';
import {
  type FHIRPathEvaluator,
  formatSchemaPath,
  resolveDeferred,
  type ValidateSettings,
  validate,
} from '../../src/index';
import { CORE, packageAvailable, packageContext, sd, testContext } from '../support/sd';

// A tiny self-contained model, as StructureDefinitions in a package manager in memory.
// Every invariant's expression is its own key and the engine records what it evaluates,
// so a test can count how many times a rule ran. See docs/validator-schema-paths.md.

const U = 'http://example.org/StructureDefinition/';
// A type is asked for by the core url of its name (`resourceType`, the code of a type).
const THING = `${CORE}Thing`;
const LABEL = `${CORE}Label`;
const PROFILE = `${U}ThingProfile`;

const inv = (...keys: string[]) =>
  keys.map((key) => ({ key, expression: key, human: key, severity: 'error' as const }));

const profileOfThing = (name: string, base = THING, rows: Parameters<typeof sd>[1] = {}) =>
  sd({ type: 'Thing', url: `${U}${name}`, name, base }, rows);

const definitions: Record<string, StructureDefinition> = {
  Resource: sd(
    { type: 'Resource' },
    {
      Resource: { constraint: inv('res-1') },
      'Resource.id': { min: 0, max: '1', type: [{ code: 'id' }] },
      'Resource.meta': { min: 0, max: '1' },
      'Resource.meta.profile': { min: 0, max: '*', type: [{ code: 'canonical' }] },
    },
  ),
  Thing: sd(
    { type: 'Thing', base: 'Resource' },
    {
      Thing: { constraint: inv('thing-1') },
      'Thing.code': {
        min: 1,
        max: '1',
        type: [{ code: 'code' }],
        binding: { strength: 'required', valueSet: 'urn:vs:letters' },
      },
      'Thing.low': { min: 0, max: '1', type: [{ code: 'integer' }] },
      'Thing.title': { min: 0, max: '1', type: [{ code: 'Label' }] },
      'Thing.names': { min: 0, max: '*', type: [{ code: 'Label' }] },
      'Thing.contact': { min: 0, max: '1' },
      'Thing.contact.address': { min: 0, max: '1' },
      'Thing.contact.address.state': { min: 0, max: '1', type: [{ code: 'code' }] },
      'Thing.tags': {
        min: 0,
        max: '*',
        type: [{ code: 'Label' }],
        slicing: { discriminator: [{ type: 'value', path: 'kind' }], rules: 'open' },
      },
      'Thing.tags:main': { sliceName: 'main', min: 0, max: '*' },
      'Thing.tags:main.kind': { patternCode: 'main' },
      'Thing.tags:main.text': { patternString: 'M' },
      // Recursive: `part.part` is defined as `part`.
      'Thing.part': { min: 0, max: '*' },
      'Thing.part.size': { min: 0, max: '1', type: [{ code: 'integer' }] },
      'Thing.part.part': { min: 0, max: '*', contentReference: '#Thing.part' },
      'Thing.extension': { min: 0, max: '*', type: [{ code: 'Extension' }] },
    },
  ),
  ThingProfile: profileOfThing('ThingProfile', THING, {
    Thing: { constraint: inv('prof-1') },
    // Alike, but another rule: the same binding restated by the profile.
    'Thing.code': { min: 1, binding: { strength: 'required', valueSet: 'urn:vs:letters' } },
    'Thing.low': { min: 1 },
  }),
  // A second profile of the first one: Thing is then reached by three routes.
  Narrower: profileOfThing('Narrower', PROFILE),
  Label: sd(
    { type: 'Label', kind: 'complex-type' },
    {
      Label: { constraint: inv('lbl-1') },
      'Label.text': { min: 0, max: '1', type: [{ code: 'string' }] },
      'Label.kind': {
        min: 0,
        max: '1',
        type: [{ code: 'code' }],
        binding: { strength: 'required', valueSet: 'urn:vs:kinds' },
      },
    },
  ),
  // What a `_field` payload is.
  Element: sd(
    { type: 'Element', kind: 'complex-type' },
    {
      'Element.id': { min: 0, max: '1', type: [{ code: 'id' }] },
      'Element.extension': { min: 0, max: '*', type: [{ code: 'Extension' }] },
    },
  ),
  Extension: sd(
    { type: 'Extension', kind: 'complex-type' },
    {
      'Extension.url': { min: 1, max: '1', type: [{ code: 'uri' }] },
      'Extension.value[x]': { min: 0, max: '1', type: [{ code: 'string' }] },
    },
  ),
  Flag: sd(
    {
      type: 'Extension',
      url: 'http://example.org/ext/flag',
      name: 'Flag',
      kind: 'complex-type',
      base: 'Extension',
    },
    {
      'Extension.url': { fixedUri: 'http://example.org/ext/flag' },
      'Extension.value[x]': { type: [{ code: 'string' }], maxLength: 3 },
    },
  ),
  Bundle: sd(
    { type: 'Bundle', base: 'Resource' },
    {
      'Bundle.type': { min: 0, max: '1', type: [{ code: 'code' }] },
      'Bundle.entry': { min: 0, max: '*' },
      'Bundle.entry.resource': { min: 0, max: '1', type: [{ code: 'Resource' }] },
    },
  ),
};
// Ten more profiles of Thing, to exceed the limit on listed paths.
for (let i = 0; i < 10; i++) definitions[`P${i}`] = profileOfThing(`P${i}`);

const VALUE_SETS: Record<string, string[]> = {
  'urn:vs:letters': ['a', 'b'],
  'urn:vs:kinds': ['main', 'side'],
};

type Run = {
  failing?: string[];
  settings?: ValidateSettings;
  profiles?: string[];
  extra?: StructureDefinition[];
  /** Definitions of the model left out. */
  without?: string[];
};

async function run(
  data: unknown,
  { failing = [], settings, profiles, extra = [], without = [] }: Run = {},
) {
  const ran: string[] = [];
  const asked: string[] = [];
  const fhirpath: FHIRPathEvaluator = {
    evaluate(expression) {
      ran.push(expression);
      return [!failing.includes(expression)];
    },
  };
  const model = Object.entries(definitions)
    .filter(([name]) => !without.includes(name))
    .map(([, definition]) => definition);
  const ctx = await testContext([...model, ...extra], {
    fhirpath,
    ...(settings ? { settings } : {}),
    terminology: {
      validateCode(valueSet, value) {
        asked.push(valueSet);
        return VALUE_SETS[valueSet]?.includes(String(value)) ? 'in' : 'not-in';
      },
    },
  });
  const r = await resolveDeferred(ctx, await validate(ctx, data, profiles ? { profiles } : {}));
  return {
    /** "<code> <data path>", then one line per schema path. */
    issues: r.issues.map((i) => [
      `${i.code} ${i.path.join('.') || '(root)'}`,
      ...(i.schemaPaths ?? []).map(formatSchemaPath),
    ]),
    ran: [...ran].sort(),
    asked,
    raw: r,
  };
}

const thing = (more: Record<string, unknown> = {}) => ({
  resourceType: 'Thing',
  code: 'a',
  ...more,
});
const profiled = (more: Record<string, unknown> = {}) =>
  thing({ meta: { profile: [PROFILE] }, low: 1, ...more });

// ─── the steps ─────────────────────────────────────────────────────────────

describe('steps of a schema path', () => {
  it('root (resourceType) → element', async () => {
    const r = await run(thing({ low: 'x' }));
    expect(r.issues).toEqual([['fs102 low', 'Thing (resourceType) → low']]);
    expect(r.raw.issues[0]?.schemaPaths).toEqual([
      [
        { step: 'root', schema: THING, via: 'resourceType' },
        { step: 'element', name: 'low' },
      ],
    ]);
  });

  it('nested elements: one step per level, no array indexes', async () => {
    const r = await run(thing({ contact: { address: { state: ' padded' } } }));
    expect(r.issues).toEqual([
      ['fs106 contact.address.state', 'Thing (resourceType) → contact → address → state'],
    ]);
  });

  it('base: a rule written in a base schema', async () => {
    const r = await run(thing(), { failing: ['res-1'] });
    expect(r.issues).toEqual([['fs601 (root)', 'Thing (resourceType) → base Resource']]);
  });

  it('type: a rule written in the schema of the element type', async () => {
    const r = await run(
      thing({ title: { kind: 'zzz' }, names: [{ kind: 'main' }, { kind: 'q' }] }),
    );
    expect(r.issues).toEqual([
      ['fs501 title.kind', 'Thing (resourceType) → title → type Label → kind'],
      ['fs501 names.1.kind', 'Thing (resourceType) → names → type Label → kind'],
    ]);
    expect(r.raw.issues[0]?.schemaPaths?.[0]).toEqual([
      { step: 'root', schema: THING, via: 'resourceType' },
      { step: 'element', name: 'title' },
      { step: 'type', schema: LABEL },
      { step: 'element', name: 'kind' },
    ]);
  });

  it('slice: a rule written inside the slice the item matched', async () => {
    const r = await run(thing({ tags: [{ kind: 'main', text: 'X' }] }));
    expect(r.issues).toEqual([
      ['fs205 tags.0.text', 'Thing (resourceType) → tags → slice main → text'],
    ]);
    expect(r.raw.issues[0]?.schemaPaths?.[0]?.[2]).toEqual({ step: 'slice', name: 'main' });
  });

  it('elementReference: a recursive element', async () => {
    const r = await run(thing({ part: [{ size: 1, part: [{ size: 'x' }] }] }));
    expect(r.issues).toEqual([
      ['fs102 part.0.part.0.size', 'Thing (resourceType) → part → part → ref Thing part → size'],
    ]);
    expect(r.raw.issues[0]?.schemaPaths?.[0]?.[3]).toEqual({
      step: 'elementReference',
      schema: THING,
      path: 'part',
    });
  });

  it('the rule is the last thing a path leads to: an invariant on a type', async () => {
    const r = await run(thing({ title: { text: 'a' } }), { failing: ['lbl-1'] });
    expect(r.issues).toEqual([['fs601 title', 'Thing (resourceType) → title → type Label']]);
    expect(r.raw.issues[0]?.rule).toEqual({
      rule: 'constraint',
      schema: LABEL,
      key: 'lbl-1',
    });
  });
});

// ─── where a path starts ───────────────────────────────────────────────────

describe('root: why the schema is in the set', () => {
  it('meta.profile, then base', async () => {
    const r = await run(thing({ meta: { profile: [PROFILE] } }));
    expect(r.issues).toEqual([['fs301 low', 'ThingProfile (meta.profile)']]);
  });

  it('a profile named by validate(ctx, data, { profiles }) is an argument', async () => {
    const r = await run(thing(), { profiles: [PROFILE] });
    expect(r.issues).toEqual([['fs301 low', 'ThingProfile (argument)']]);
  });

  it('an extension definition looked up by url starts its own path', async () => {
    const r = await run(
      thing({ extension: [{ url: 'http://example.org/ext/flag', valueString: 'too long' }] }),
    );
    expect(r.issues).toEqual([['fs210 extension.0.valueString', 'flag (extension) → valueString']]);
  });

  it('a Bundle entry starts from its own resourceType', async () => {
    const bundle = {
      resourceType: 'Bundle',
      type: 'collection',
      entry: [{ resource: thing({ low: 'x' }) }],
    };
    const r = await run(bundle);
    expect(r.issues).toEqual([['fs102 entry.0.resource.low', 'Thing (resourceType) → low']]);
  });

  it('a `_field` payload is walked with the definition of Element', async () => {
    const r = await run(thing({ _low: { id: 'bad id!' } }));
    expect(r.issues).toEqual([['fs110 _low.id', 'Element (_field) → id']]);
  });

  it('without a definition of Element only the shape is checked, and the result says so', async () => {
    const r = await run(thing({ _low: { id: 'bad id!' } }), { without: ['Element'] });
    expect(r.issues).toEqual([]);
    expect(r.raw.notChecked).toEqual([
      {
        rule: 'primitive-extension',
        schema: THING,
        path: 'low',
        count: 1,
        reason: 'Element is not defined: only the shape of the `_field` payload is checked',
      },
    ]);
    const shape = await run(thing({ _low: 'x' }), { without: ['Element'] });
    expect(shape.issues.map((i) => i[0])).toEqual(['fs401 _low']);
  });

  // The rules a profile writes on the `_field` of its element are the profile's own: they do
  // not need the definition of Element, only that of Extension.
  const lowExtension = profileOfThing('LowExtension', THING, {
    'Thing.low.extension': { min: 1, max: '*', type: [{ code: 'Extension' }] },
  });
  const withLowExtension = (data: Record<string, unknown>, without: string[]) =>
    run(thing(data), { extra: [lowExtension], profiles: [`${U}LowExtension`], without });

  it("without Element the profile's own rules on `_field` are still checked", async () => {
    const none = await withLowExtension({ low: 1 }, ['Element']);
    expect(none.issues.map((i) => i[0])).toEqual(['fs301 _low.extension']);
    const empty = await withLowExtension({ low: 1, _low: { id: 'x' } }, ['Element']);
    expect(empty.issues.map((i) => i[0])).toEqual(['fs301 _low.extension']);
    // What only Element says (`id` is an id) is not checked, and the result says so.
    expect(empty.raw.notChecked).toEqual([
      {
        rule: 'primitive-extension',
        schema: THING,
        path: 'low',
        count: 1,
        reason: 'Element is not defined: only the shape of the `_field` payload is checked',
      },
    ]);
    const given = await withLowExtension(
      { low: 1, _low: { extension: [{ url: 'urn:x', valueString: 'a' }] } },
      ['Element'],
    );
    // The required extension is there: no fs301. `urn:x` is an absolute url (FHIR-108) with
    // no definition, so it is an unknown extension — not a relative part left unchecked.
    expect(given.issues.map((i) => i[0])).toEqual(['fs1101 _low.extension.0']);
  });

  it('with Element but without Extension an extension in `_field` is fs701', async () => {
    const r = await run(thing({ _low: { extension: [{ url: 'urn:x', valueString: 'a' }] } }), {
      without: ['Extension'],
    });
    expect(r.issues[0]?.[0]).toBe('fs701 _low.extension.0');
    expect(r.raw.issues[0]?.rule).toEqual({ rule: 'profile', key: 'Extension' });
  });
});

// ─── one rule, several paths ───────────────────────────────────────────────

describe('a schema reached by several routes is one node', () => {
  it('its rule runs once and reports one issue with every path', async () => {
    const r = await run(profiled({ title: { kind: 'zzz' } }), { failing: ['thing-1'] });
    expect(r.issues).toEqual([
      ['fs601 (root)', 'Thing (resourceType)', 'ThingProfile (meta.profile) → base Thing'],
      [
        'fs501 title.kind',
        'Thing (resourceType) → title → type Label → kind',
        'ThingProfile (meta.profile) → base Thing → title → type Label → kind',
      ],
    ]);
    // Evaluated once each, although Thing and Resource are reached twice.
    expect(r.ran).toEqual(['lbl-1', 'prof-1', 'res-1', 'thing-1']);
    // Three bindings — Thing.code, ThingProfile.code, Label.kind — and two questions:
    // the first two ask the same thing.
    expect(r.asked).toEqual(['urn:vs:letters', 'urn:vs:kinds']);
  });

  it('paths multiply along the base chain', async () => {
    const r = await run(thing({ meta: { profile: [`${U}Narrower`] }, low: 1 }), {
      failing: ['res-1'],
    });
    expect(r.issues).toEqual([
      [
        'fs601 (root)',
        'Thing (resourceType) → base Resource',
        'Narrower (meta.profile) → base ThingProfile → base Thing → base Resource',
      ],
    ]);
  });

  it('the same profile claimed twice is still one route', async () => {
    const r = await run(thing({ meta: { profile: [PROFILE, PROFILE] } }));
    expect(r.issues).toEqual([['fs301 low', 'ThingProfile (meta.profile)']]);
  });

  it('rules that are merely alike stay separate: each has its own address and path', async () => {
    const r = await run(profiled({ code: 'zzz' }));
    expect(r.issues).toEqual([
      [
        'fs501 code',
        'Thing (resourceType) → code',
        'ThingProfile (meta.profile) → base Thing → code',
      ],
      ['fs501 code', 'ThingProfile (meta.profile) → code'],
    ]);
    expect(r.raw.issues.map((i) => i.rule?.schema)).toEqual([THING, PROFILE]);
  });

  it('a Bundle entry: Resource is reached by resourceType and by the type of the slot', async () => {
    const bundle = { resourceType: 'Bundle', type: 'collection', entry: [{ resource: thing() }] };
    const r = await run(bundle, { failing: ['res-1'] });
    expect(r.issues).toEqual([
      ['fs601 (root)', 'Bundle (resourceType) → base Resource'],
      [
        'fs601 entry.0.resource',
        'Thing (resourceType) → base Resource',
        'Bundle (resourceType) → entry → resource → type Resource',
      ],
    ]);
    // Once for the Bundle, once for the entry — not twice for the entry.
    expect(r.ran.filter((k) => k === 'res-1')).toHaveLength(2);
  });

  it('issue.schema is the root of the first path', async () => {
    const r = await run(profiled({ code: 'zzz' }));
    expect(r.raw.issues.map((i) => i.schema)).toEqual([THING, PROFILE]);
  });
});

// ─── which nodes an issue reports ──────────────────────────────────────────

describe('which paths an issue gets', () => {
  it('required: every schema that lists the element', async () => {
    const r = await run({ resourceType: 'Thing', meta: { profile: [PROFILE] }, low: 1 });
    expect(r.issues).toEqual([
      [
        'fs301 code',
        'Thing (resourceType)',
        'ThingProfile (meta.profile) → base Thing',
        'ThingProfile (meta.profile)',
      ],
    ]);
  });

  it('required: a skipped copy contributes no path', async () => {
    const r = await run(
      { resourceType: 'Thing', meta: { profile: [PROFILE] }, low: 1 },
      { settings: { skip: [{ rule: 'required', schema: THING, path: 'code' }] } },
    );
    expect(r.issues).toEqual([['fs301 code', 'ThingProfile (meta.profile)']]);
  });

  it('a rule with no place in a schema has no schemaPaths', async () => {
    const r = await run(thing({ bogus: 1, extension: [{ url: 'http://example.org/ext/none' }] }));
    expect(r.issues).toEqual([['fs201 bogus'], ['fs1101 extension.0']]);
    expect('schemaPaths' in (r.raw.issues[0] as object)).toBe(false);
  });

  it('a type that does not resolve: the path of the element that names it', async () => {
    const broken = sd(
      {
        type: 'Thing',
        url: `${U}Broken`,
        name: 'Broken',
        base: 'Resource',
        derivation: 'specialization',
      },
      { 'Thing.ghost': { min: 0, max: '1', type: [{ code: 'NoSuchType' }] } },
    );
    const r = await run(
      { resourceType: 'Thing', code: 'a', ghost: {} },
      { profiles: [`${U}Broken`], extra: [broken] },
    );
    expect(r.issues[0]).toEqual(['fs701 ghost', 'Broken (argument) → ghost']);
    expect(r.raw.issues[0]?.rule).toEqual({ rule: 'profile', key: 'NoSuchType' });
  });
});

// ─── limits ────────────────────────────────────────────────────────────────

describe('limit on listed paths', () => {
  it('at most 8 paths; schemaPathsOmitted says how many more there are', async () => {
    const profiles = Array.from({ length: 10 }, (_, i) => `${U}P${i}`);
    const r = await run(thing({ meta: { profile: profiles }, low: 'x' }));
    const issue = r.raw.issues[0];
    expect(issue?.code).toBe('fs102');
    // 1 route by resourceType + 10 through the profiles.
    expect(issue?.schemaPaths).toHaveLength(8);
    expect(issue?.schemaPathsOmitted).toBe(3);
    expect(formatSchemaPath(issue?.schemaPaths?.[0] ?? [])).toBe('Thing (resourceType) → low');
    expect(formatSchemaPath(issue?.schemaPaths?.[1] ?? [])).toBe(
      'P0 (meta.profile) → base Thing → low',
    );
  });

  it('no schemaPathsOmitted when everything is listed', async () => {
    const r = await run(profiled({ low: 'x' }));
    expect(r.raw.issues[0]?.schemaPaths).toHaveLength(2);
    expect('schemaPathsOmitted' in (r.raw.issues[0] as object)).toBe(false);
  });
});

describe('formatSchemaPath', () => {
  it('prints every kind of step, cutting canonicals to their last segment', () => {
    expect(
      formatSchemaPath([
        { step: 'root', schema: 'http://x/StructureDefinition/prof', via: 'meta.profile' },
        { step: 'base', schema: 'http://x/StructureDefinition/Base' },
        { step: 'element', name: 'item' },
        { step: 'elementReference', schema: 'http://x/StructureDefinition/Base', path: 'item' },
        { step: 'element', name: 'tags' },
        { step: 'slice', name: 'main' },
        { step: 'type', schema: 'http://x/StructureDefinition/Label' },
        { step: 'element', name: 'text' },
      ]),
    ).toBe(
      'prof (meta.profile) → base Base → item → ref Base item → tags → slice main → type Label → text',
    );
  });

  it('a schema named without a slash is printed as is', () => {
    expect(formatSchemaPath([{ step: 'root', schema: 'Element', via: '_field' }])).toBe(
      'Element (_field)',
    );
  });
});

// ─── real schemas: R4 core + US Core ───────────────────────────────────────

const REAL_PACKAGES = ['hl7.fhir.r4.core', 'hl7.fhir.us.core'];
const REAL = REAL_PACKAGES.every(packageAvailable);

describe.skipIf(!REAL)('on real schemas (R4 core + US Core)', () => {
  const USB = 'http://hl7.org/fhir/us/core/StructureDefinition/';

  async function check(data: unknown, fhirpath: false | undefined = false) {
    const asked: string[] = [];
    const ctx = await packageContext(REAL_PACKAGES, [], {
      ...(fhirpath === false ? { fhirpath: false as const } : {}),
      terminology: {
        validateCode(valueSet) {
          asked.push(valueSet);
          return 'not-in';
        },
      },
    });
    const r = await resolveDeferred(ctx, await validate(ctx, data));
    return {
      asked,
      issues: r.issues.map((i) => [
        `${i.code} ${i.path.join('.') || '(root)'}`,
        ...(i.schemaPaths ?? []).map(formatSchemaPath),
      ]),
    };
  }

  it('us-core-patient: rules of base Patient run once and show both routes', async () => {
    const r = await check({
      resourceType: 'Patient',
      meta: { profile: [`${USB}us-core-patient`] },
      identifier: [{ system: 'urn:x', value: '1' }],
      name: [{ family: 'A', use: 'official' }],
      gender: 'M',
      address: [{ state: 'XX' }],
    });
    expect(r.issues).toEqual([
      [
        'fs501 name.0.use',
        'Patient (resourceType) → name → type HumanName → use',
        'us-core-patient (meta.profile) → base Patient → name → type HumanName → use',
      ],
      [
        'fs501 gender',
        'Patient (resourceType) → gender',
        'us-core-patient (meta.profile) → base Patient → gender',
      ],
      ['fs501 gender', 'us-core-patient (meta.profile) → gender'],
      ['fs503 address.0.state', 'us-core-patient (meta.profile) → address → state'],
    ]);
    // HumanName.use, Patient.gender, us-core-patient.gender, us-core-patient.address.state.
    expect(r.asked).toHaveLength(4);
  });

  it('the example issue in docs/validator-schema-paths.md is what the validator returns', async () => {
    const doc = readFileSync(join(import.meta.dir, '../../docs/validator-schema-paths.md'), 'utf8');
    const example = JSON.parse(
      (/```jsonc\n([\s\S]*?)```/.exec(doc) as RegExpExecArray)[1] as string,
    );
    const ctx = await packageContext(REAL_PACKAGES, [], {
      fhirpath: false,
      terminology: { validateCode: (vs) => (vs.includes('name-use') ? 'not-in' : 'in') },
    });
    const r = await resolveDeferred(
      ctx,
      await validate(ctx, {
        resourceType: 'Patient',
        meta: { profile: [`${USB}us-core-patient`] },
        identifier: [{ system: 'urn:x', value: '1' }],
        name: [{ family: 'A', use: 'official' }],
        gender: 'male',
      }),
    );
    expect(r.issues).toHaveLength(1);
    const { code, path, rule, schemaPaths } = r.issues[0] as (typeof r.issues)[number];
    expect({ code, path, rule, schemaPaths }).toEqual(example);
  });

  it('a rule inherited through two profiles, and a rule inside a slice', async () => {
    const r = await check({
      resourceType: 'Observation',
      meta: { profile: [`${USB}us-core-pulse-oximetry`] },
      status: 'final',
      code: { coding: [{ system: 'http://loinc.org', code: '59408-5' }] },
      subject: { reference: 'Patient/1' },
      effectiveDateTime: '2020-01-01',
      category: [{ coding: [{ system: 'x', code: 'y' }] }],
      component: [
        {
          code: { coding: [{ system: 'http://loinc.org', code: '3151-8' }] },
          valueQuantity: {
            value: 1,
            unit: 'L/min',
            system: 'http://unitsofmeasure.org',
            code: 'mm',
          },
        },
      ],
    });
    const paths = Object.fromEntries(r.issues.map(([head, ...rest]) => [head, rest]));
    expect(paths['fs902 category']).toEqual([
      'us-core-pulse-oximetry (meta.profile) → base us-core-vital-signs → category',
    ]);
    expect(paths['fs206 component.0.valueQuantity.code']).toEqual([
      'us-core-pulse-oximetry (meta.profile) → component → slice FlowRate → valueQuantity → code',
    ]);
  });

  it('a recursive element of a real resource', async () => {
    const r = await check({
      resourceType: 'Questionnaire',
      status: 'draft',
      item: [{ linkId: '1', type: 'group', item: [{ linkId: '2', type: 5 }] }],
    });
    expect(r.issues).toContainEqual([
      'fs101 item.0.item.0.type',
      'Questionnaire (resourceType) → item → item → ref Questionnaire item → type',
    ]);
  });
});
