import { describe, expect, it } from 'bun:test';
import type { FHIRSchema, StructureDefinition } from '../../src/converter/types';
import {
  type Context,
  formatSchemaPath,
  mergeFHIRSchema,
  toOperationOutcome,
  toStructureDefinition,
  translate,
  type ValidateSettings,
  validate,
} from '../../src/index';
import { ruleOfCode } from '../../src/validator/config';
import {
  CORE,
  sd as def,
  packageAvailable,
  packageContext,
  type SdRows,
  testContext,
} from '../support/sd';

// The value of contentReferenceProfile as the schema keeps it: `url#Type.a.b` → { schema, path: 'a.b' }.
const ref = (value: string): { schema: string; path?: string } => {
  const parts = value.split('#');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return { schema: value };
  const path = parts[1].split('.').slice(1).join('.');
  return path ? { schema: parts[0], path } : { schema: parts[0] };
};

// The FHIR extension `contentReferenceProfile` on a row of a profile — value
// `<profile url>#<element id>` — says: validate this element against that element of that
// profile as well. It is how a profile carries a rule to every depth of a nested element
// (a section in a section). In a schema it is `elementReference.profile` (DESIGN.md §5.15).
//
// Java 7.0.10 was run on the shapes of the last two blocks; its answers are in the comments.

const EXT = 'http://hl7.org/fhir/StructureDefinition/contentReferenceProfile';
const U = 'http://example.org/StructureDefinition/';
// A type is asked by the core url of its code.
const THING = `${CORE}Thing`;

// ─── converter ───────────────────────────────────────────────────────────────

const COMPOSITION = 'http://hl7.org/fhir/StructureDefinition/Composition';
const SECTIONS = `${U}sections`;
const profileOf = (row: Record<string, unknown>): StructureDefinition =>
  ({
    resourceType: 'StructureDefinition',
    url: SECTIONS,
    version: '0.1.0',
    name: 'Sections',
    status: 'active',
    kind: 'resource',
    abstract: false,
    type: 'Composition',
    baseDefinition: COMPOSITION,
    derivation: 'constraint',
    differential: {
      element: [
        { id: 'Composition.section.title', path: 'Composition.section.title', min: 1 },
        { id: 'Composition.section.section', path: 'Composition.section.section', ...row },
      ],
    },
  }) as unknown as StructureDefinition;
type Row = Record<string, unknown> & { elementReference?: { profile?: unknown } };
const nestedRow = (schema: FHIRSchema) =>
  schema.elements?.section?.elements?.section as Row | undefined;
// Without `index`, the converter's note of the order of rows.
const nested = (schema: FHIRSchema): Row | undefined => {
  const row = nestedRow(schema);
  if (!row) return row;
  const { index: _index, ...rest } = row;
  return rest;
};
const held = (value: string, key = 'valueUri') => ({ extension: [{ url: EXT, [key]: value }] });

describe('contentReferenceProfile: translate()', () => {
  it('the value of the extension becomes elementReference.profile', () => {
    const value = `${SECTIONS}#Composition.section`;
    expect(nested(translate(profileOf(held(value))))).toEqual({
      elementReference: { profile: ref(value) },
    });
  });

  it('next to what the row states itself', () => {
    const value = `${SECTIONS}#Composition.section`;
    const row = { ...held(value), max: '3', contentReference: '#Composition.section' };
    expect(nested(translate(profileOf(row)))).toEqual({
      array: true,
      max: 3,
      elementReference: { schema: COMPOSITION, path: 'section', profile: ref(value) },
    });
  });

  it('a value that is not `url#id` is kept as written: the validator reports it', () => {
    for (const value of [
      'Composition.section',
      '#Composition.section',
      `${SECTIONS}#`,
      `${SECTIONS}#Composition.section#x`,
    ]) {
      expect(nested(translate(profileOf(held(value))))?.elementReference).toEqual({
        profile: { schema: value },
      });
    }
  });

  it('any primitive value is read, as the reference validator does', () => {
    const value = `${SECTIONS}#Composition.section`;
    for (const key of ['valueUri', 'valueCanonical', 'valueString']) {
      expect(nested(translate(profileOf(held(value, key))))?.elementReference).toEqual({
        profile: ref(value),
      });
    }
  });

  it('another extension on the row is not one', () => {
    const row = { extension: [{ url: `${U}other`, valueUri: `${SECTIONS}#Composition.section` }] };
    expect(nested(translate(profileOf(row)))).toEqual({});
  });

  it('the reverse writes the extension back', () => {
    const value = `${SECTIONS}#Composition.section`;
    const back = toStructureDefinition(translate(profileOf(held(value))));
    const row = back.differential?.element.find((e) => e.path === 'Composition.section.section');
    expect(row?.extension).toEqual([{ url: EXT, valueUri: value }]);
  });

  it('mode `all`: the extensions of the row come back as they were, once', () => {
    const value = `${SECTIONS}#Composition.section`;
    const extension = [
      { url: `${U}other`, valueString: 'x' },
      { url: EXT, valueUri: value },
    ];
    const schema = translate(profileOf({ extension }), { mode: 'all' });
    expect(nested(schema)?.elementReference).toEqual({ profile: ref(value) });
    const back = toStructureDefinition(schema);
    const row = back.differential?.element.find((e) => e.path === 'Composition.section.section');
    expect(row?.extension).toEqual(extension);
  });

  it('a schema written by hand, with other extensions kept: the extension is added', () => {
    const value = `${SECTIONS}#Composition.section`;
    const schema = translate(profileOf({ extension: [{ url: `${U}other`, valueString: 'x' }] }), {
      mode: 'all',
    });
    (nestedRow(schema) as Row).elementReference = { profile: ref(value) };
    const back = toStructureDefinition(schema);
    const row = back.differential?.element.find((e) => e.path === 'Composition.section.section');
    expect(row?.extension).toEqual([
      { url: EXT, valueUri: value },
      { url: `${U}other`, valueString: 'x' },
    ]);
  });
});

// ─── validator: hand-written schemas ─────────────────────────────────────────

const rule = (key: string, expression: string) => ({
  key,
  expression,
  human: expression,
  severity: 'error' as const,
});

// `node` is a list; `node.child` is a list of the same (`contentReference`).
const definitions: StructureDefinition[] = [
  def({ type: 'BackboneElement', kind: 'complex-type' }),
  def({ type: 'Thing' }, {
    'Thing.meta': { min: 0, max: '1' },
    'Thing.meta.profile': { min: 0, max: '*', type: [{ code: 'canonical' }] },
    'Thing.node': { min: 0, max: '*', type: [{ code: 'BackboneElement' }] },
    'Thing.node.name': { min: 0, max: '1', type: [{ code: 'string' }] },
    'Thing.node.text': { min: 0, max: '1', type: [{ code: 'string' }] },
    'Thing.node.kind': { min: 0, max: '1', type: [{ code: 'string' }] },
    'Thing.node.child': { min: 0, max: '*', contentReference: '#Thing.node' },
  } as SdRows),
];

// The value of the extension on a row: `<profile url>#<element id>`.
const heldTo = (value: string) => ({ extension: [{ url: EXT, valueUri: value }] });
const profile = (name: string, rows: SdRows, base = THING): StructureDefinition =>
  def({ type: 'Thing', url: `${U}${name}`, version: '0.1.0', base }, rows);
const to = (name: string, id = 'Thing.node') => ref(`${U}${name}#${id}`);
// The key of the rule `profile` for an entry: `<schema>#<path>`, or the schema alone.
const keyOf = (r: { schema: string; path?: string }) =>
  r.path ? `${r.schema}#${r.path}` : r.schema;

const PROFILES: StructureDefinition[] = [
  // A name is required at the top, and nowhere else: nothing carries the rule inward.
  profile('plain', { 'Thing.node.name': { min: 1 } }),
  // …and at every depth: the nested row is held to the outer element of this profile.
  profile('titled', {
    'Thing.node.name': { min: 1 },
    'Thing.node.child': heldTo(`${U}titled#Thing.node`),
  } as SdRows),
  // The rule lives in another profile; the row adds one of its own (no `text` there).
  profile('guide', {
    'Thing.node.child': heldTo(`${U}titled#Thing.node`),
    'Thing.node.child.text': { max: '0' },
  } as SdRows),
  // The element is stated by what the named profile is based on.
  profile('derived', {}, `${U}titled`),
  profile('through-base', { 'Thing.node.child': heldTo(`${U}derived#Thing.node`) } as SdRows),
  // The named element is `1..1` at its own place and sliced there.
  profile('placed', {
    'Thing.node': {
      min: 1,
      max: '1',
      // the slice is told by `kind`, which the data never has: a fixed `name` would be a
      // rule of the slice too, and a value held to the slice would have to carry it
      slicing: { discriminator: [{ type: 'value', path: 'kind' }], rules: 'closed' },
    },
    'Thing.node.name': { min: 1 },
    'Thing.node:main': {
      path: 'Thing.node',
      sliceName: 'main',
      min: 1,
      constraint: [rule('main-1', "text.empty() or text != 'no'")],
    },
    'Thing.node:main.kind': { path: 'Thing.node.kind', fixedString: 'main' },
    'Thing.node:main.text': { path: 'Thing.node.text', min: 1 },
  } as SdRows),
  profile('to-placed', { 'Thing.node.child': heldTo(`${U}placed#Thing.node`) } as SdRows),
  profile('to-slice', { 'Thing.node.child': heldTo(`${U}placed#Thing.node:main`) } as SdRows),
  // Two profiles that hold their rows to each other.
  profile('cyc-a', {
    'Thing.node': heldTo(`${U}cyc-b#Thing.node.child`),
    'Thing.node.name': { min: 1 },
    'Thing.node.child': heldTo(`${U}cyc-a#Thing.node`),
  } as SdRows),
  profile('cyc-b', {
    'Thing.node.child': heldTo(`${U}cyc-a#Thing.node`),
    'Thing.node.child.text': { max: '0' },
  } as SdRows),
  // A version in the reference.
  profile('versioned', { 'Thing.node.child': heldTo(`${U}titled|0.1.0#Thing.node`) } as SdRows),
  profile('own-version', {
    'Thing.node.name': { min: 1 },
    'Thing.node.child': heldTo(`${U}own-version|0.1.0#Thing.node`),
  } as SdRows),
  // A sliced row whose reference leads nowhere.
  profile('no-profile-sliced', {
    'Thing.node.child': {
      ...heldTo(`${U}missing#Thing.node`),
      slicing: { discriminator: [{ type: 'value', path: 'name' }], rules: 'open' },
    },
    'Thing.node.child:a': { path: 'Thing.node.child', sliceName: 'a' },
    'Thing.node.child:a.name': { path: 'Thing.node.child.name', fixedString: 'a' },
  } as SdRows),
  // What cannot be followed: the value of the extension as it is written.
  ...(
    [
      ['no-hash', 'Thing.node'],
      ['hash-first', '#Thing.node'],
      ['hash-last', `${U}titled#`],
      ['no-profile', `${U}missing#Thing.node`],
      ['other-version', `${U}titled|9.9.9#Thing.node`],
      ['no-element', `${U}titled#Thing.nope`],
      ['no-slice', `${U}placed#Thing.node:nope`],
      ['root', `${U}titled#Thing`],
      ['choice', `${U}titled#Thing.value[x]`],
      ['root-empty', `${U}titled`],
    ] as const
  ).map(([name, written]) =>
    profile(name, {
      'Thing.node.child': {
        ...heldTo(written),
        constraint: [rule('own-1', "name.empty() or name != 'x'")],
      },
    } as SdRows),
  ),
];

const context = (settings?: ValidateSettings) =>
  testContext([...definitions, ...PROFILES], { settings });
const check = async (name: string, node: unknown, settings?: ValidateSettings) =>
  validate(
    await context(settings),
    { resourceType: 'Thing', node: [node] },
    {
      profiles: [`${U}${name}`],
    },
  );
const run = async (name: string, node: unknown, settings?: ValidateSettings) =>
  (await check(name, node, settings)).issues.map(
    (i) => `${i.code} ${i.path.join('.')}${i.rule?.rule === 'constraint' ? ` ${i.rule.key}` : ''}`,
  );

// name ── child (no name) ── child (no name)
const untitledInside = { name: 'a', child: [{ text: 't', child: [{ text: 't' }] }] };

describe('elementReference.profile: the rules of the named element hold on the value', () => {
  it('without it a rule of the profile holds for the outer element only', async () => {
    expect(await run('plain', untitledInside)).toEqual([]);
    expect(await run('plain', { text: 't' })).toEqual(['fs301 node.0.name']);
  });

  it('with it the rule holds at every depth', async () => {
    expect(await run('titled', untitledInside)).toEqual([
      'fs301 node.0.child.0.name',
      'fs301 node.0.child.0.child.0.name',
    ]);
    expect(
      await run('titled', { name: 'a', child: [{ name: 'b', child: [{ name: 'c' }] }] }),
    ).toEqual([]);
  });

  it('the named element may be in another profile; the outer element is not held to it', async () => {
    expect(await run('guide', { text: 't', child: [{ child: [{ text: 't' }] }] })).toEqual([
      'fs301 node.0.child.0.name',
      'fs301 node.0.child.0.child.0.name',
    ]);
  });

  it('what the row states itself holds where the row is, not further in', async () => {
    const data = { child: [{ name: 'b', text: 't', child: [{ name: 'c', text: 't' }] }] };
    expect(await run('guide', data)).toEqual(['fs207 node.0.child.0.text']);
  });

  it('the element as the named profile AND what it is based on state it', async () => {
    expect(await run('through-base', { child: [{ text: 't' }] })).toEqual([
      'fs301 node.0.child.0.name',
    ]);
  });

  it('the value keeps its own place: neither the cardinality nor the slices of the named element', async () => {
    // `placed` says 1..1 and a closed slicing with a required slice — about ITS list.
    const two = { child: [{ name: 'x' }, { name: 'y' }] };
    expect(await run('to-placed', two)).toEqual([]);
    expect(await run('to-placed', { child: [{ text: 't' }] })).toEqual([
      'fs301 node.0.child.0.name',
    ]);
    // …while the profile itself applies them at the place they are written for.
    expect(await run('placed', { name: 'x' })).toEqual(
      expect.arrayContaining(['fs901 node.0', 'fs902 node']),
    );
  });

  it('a reference that names a slice: the rules of that slice', async () => {
    expect(await run('to-slice', { child: [{ name: 'Other' }] })).toEqual([
      'fs301 node.0.child.0.text',
    ]);
    expect(await run('to-slice', { child: [{ name: 'Other', text: 'no' }] })).toEqual([
      'fs601 node.0.child.0 main-1',
    ]);
    expect(await run('to-slice', { child: [{ text: 'yes' }] })).toEqual([]);
  });

  it('profiles that hold their rows to each other: every rule once, and it ends', async () => {
    const data = { name: 'a', child: [{ text: 't', child: [{ text: 't' }] }] };
    expect(await run('cyc-a', data)).toEqual([
      'fs301 node.0.child.0.name',
      'fs207 node.0.child.0.text',
      'fs301 node.0.child.0.child.0.name',
      'fs207 node.0.child.0.child.0.text',
    ]);
    // The outer element is held to `cyc-b#Thing.node.child`: no `text` there either.
    expect(await run('cyc-a', { name: 'a', text: 't' })).toEqual(['fs207 node.0.text']);
  });

  it('a version in the reference', async () => {
    expect(await run('versioned', { child: [{ text: 't' }] })).toEqual([
      'fs301 node.0.child.0.name',
    ]);
    // The profile itself, named with its version: not looked up.
    expect(await run('own-version', { name: 'a', child: [{ child: [{ text: 't' }] }] })).toEqual([
      'fs301 node.0.child.0.name',
      'fs301 node.0.child.0.child.0.name',
    ]);
  });

  it('the profile that names itself is not looked up — it need not be in the registry', async () => {
    for (const name of ['titled', 'own-version']) {
      // the profile is given to validate as a definition of the package, and the resolver
      // answers nothing for its url
      const ctx = await context();
      const url = `${U}${name}`;
      const resolve = ctx.fhirschema.resolve;
      let asked = 0;
      const result = await validate(
        {
          ...ctx,
          fhirschema: {
            resolve: (ref: string) => (ref === url && asked++ > 0 ? undefined : resolve(ref)),
          },
        },
        { resourceType: 'Thing', node: [{ name: 'a', child: [{ text: 't' }] }] },
        { profiles: [url] },
      );
      expect(result.issues.map((i) => `${i.code} ${i.path.join('.')}`)).toEqual([
        'fs301 node.0.child.0.name',
      ]);
    }
  });

  it('the issue says how the rule was reached', async () => {
    const result = await check('guide', { child: [{ text: 't' }] });
    const missing = result.issues.find((i) => i.code === 'fs301');
    expect(missing?.rule).toEqual({ rule: 'required', schema: `${U}titled`, path: 'node.name' });
    expect((missing?.schemaPaths ?? []).map(formatSchemaPath)).toEqual([
      'guide (argument) → node → child → held to titled node',
    ]);
    expect(missing?.schemaPaths?.[0]?.at(-1)).toEqual({
      step: 'elementReferenceProfile',
      schema: `${U}titled`,
      path: 'node',
    });
  });
});

describe('elementReference.profile: a reference that leads nowhere is fs703', () => {
  const nestedTwice = { child: [{ name: 'b', child: [{ name: 'c' }] }, { name: 'd' }] };

  for (const [name, value, why] of [
    ['no-hash', ref('Thing.node'), 'the profile Thing.node is not found'],
    ['hash-first', ref('#Thing.node'), 'the profile #Thing.node is not found'],
    ['hash-last', ref(`${U}titled#`), `the profile ${U}titled# is not found`],
    ['no-profile', to('missing'), `the profile ${U}missing is not found`],
    [
      'other-version',
      ref(`${U}titled|9.9.9#Thing.node`),
      `the profile ${U}titled|9.9.9 is not found`,
    ],
    ['no-element', to('titled', 'Thing.nope'), `the profile ${U}titled has no element nope`],
    [
      'no-slice',
      to('placed', 'Thing.node:nope'),
      `the profile ${U}placed has no element node:nope`,
    ],
  ] as const) {
    it(`${name}: an error on the first value, once`, async () => {
      const result = await check(name, nestedTwice);
      expect(result.valid).toBe(false);
      expect(result.issues).toHaveLength(1);
      const issue = result.issues[0];
      expect(issue).toMatchObject({
        code: 'fs703',
        path: ['node', 0, 'child', 0],
        expected: keyOf(value),
        rule: { rule: 'profile', key: keyOf(value) },
      });
      expect(issue?.severity ?? 'error').toBe('error');
      expect(issue?.message).toContain(why);
    });
  }

  it('what the row states itself still holds', async () => {
    expect(await run('no-profile', { child: [{ name: 'x' }] })).toEqual([
      'fs703 node.0.child.0',
      'fs601 node.0.child.0 own-1',
    ]);
  });

  it('nothing is said while the element is absent', async () => {
    expect(await run('no-profile', { name: 'a' })).toEqual([]);
    // …also when the row is sliced, and its slices are looked at without a value.
    expect(await run('no-profile-sliced', { name: 'a' })).toEqual([]);
    expect(await run('no-profile-sliced', { child: [{ name: 'a' }] })).toEqual([
      'fs703 node.0.child.0',
    ]);
  });

  it('once per validation, however many values the row left unjudged', async () => {
    const result = await validate(
      await context(),
      { resourceType: 'Thing', node: [{ child: [{ name: 'a' }] }, { child: [{ name: 'b' }] }] },
      { profiles: [`${U}no-profile`] },
    );
    expect(result.issues.map((i) => `${i.code} ${i.path.join('.')}`)).toEqual([
      'fs703 node.0.child.0',
    ]);
  });

  it('a new validation reports it again', async () => {
    expect(await run('no-element', nestedTwice)).toEqual(['fs703 node.0.child.0']);
    expect(await run('no-element', nestedTwice)).toEqual(['fs703 node.0.child.0']);
  });

  it('rule `profile`: skipped by key — not applied, and the result says so', async () => {
    const value = keyOf(to('titled'));
    const skip = [{ rule: 'profile' as const, key: value }];
    const result = await check('titled', untitledInside, { skip });
    expect(result.issues).toEqual([]);
    expect(result.notChecked).toContainEqual({ rule: 'profile', key: value, count: 1 });
    // A broken one is silenced the same way.
    const broken = await check('no-profile', nestedTwice, {
      skip: [{ rule: 'profile', key: keyOf(to('missing')) }],
    });
    expect(broken.issues).toEqual([]);
  });

  it('its level is configurable', async () => {
    const result = await check('no-profile', nestedTwice, {
      severity: [{ rule: 'profile', key: keyOf(to('missing')), level: 'warning' }],
    });
    expect(result.valid).toBe(true);
    expect(result.issues.map((i) => `${i.code} ${i.severity}`)).toEqual(['fs703 warning']);
  });

  it('the code belongs to the rule `profile`', () => {
    expect(ruleOfCode('fs703')).toBe('profile');
  });

  it('in an OperationOutcome it is `not-found`', async () => {
    const outcome = toOperationOutcome(await check('no-profile', nestedTwice));
    expect(outcome.issue.map((i) => i.code)).toEqual(['not-found']);
  });

  it('the root of a profile and an element of a choice are not followed: notChecked', async () => {
    for (const [name, value] of [
      ['root', to('titled', 'Thing')],
      ['choice', to('titled', 'Thing.value[x]')],
      ['root-empty', { schema: `${U}titled`, path: '' }],
    ] as const) {
      const result = await check(name, { child: [{ text: 't' }] });
      expect(result.issues).toEqual([]);
      expect(result.notChecked).toContainEqual({ rule: 'profile', key: keyOf(value), count: 1 });
    }
  });
});

// ─── against the published definitions: the shapes Java was run on ────────────

const R5 = 'hl7.fhir.r5.core';
const available = packageAvailable(R5);

describe.skipIf(!available)('contentReferenceProfile on Composition.section (R5)', () => {
  const B = 'http://example.org/t56/StructureDefinition/';
  const sd = (id: string, element: unknown[]): StructureDefinition =>
    ({
      resourceType: 'StructureDefinition',
      id,
      url: `${B}${id}`,
      version: '0.1.0',
      name: id.replace(/-/g, '_'),
      status: 'active',
      fhirVersion: '5.0.0',
      kind: 'resource',
      abstract: false,
      type: 'Composition',
      baseDefinition: COMPOSITION,
      derivation: 'constraint',
      differential: { element },
    }) as unknown as StructureDefinition;
  const row = (id: string, more: Record<string, unknown> = {}) => ({
    id,
    path: id.replace(/:[^.]+/g, ''),
    ...more,
  });
  const heldTo = (value: string) =>
    row('Composition.section.section', { extension: [{ url: EXT, valueUri: value }] });
  const title = row('Composition.section.title', { min: 1 });
  const slicedSection = [
    row('Composition.section', {
      slicing: { discriminator: [{ type: 'value', path: 'title' }], rules: 'open' },
    }),
    row('Composition.section:main', { sliceName: 'main', min: 1 }),
    row('Composition.section:main.title', { min: 1, fixedString: 'Main' }),
    row('Composition.section:main.text', { min: 1 }),
  ];
  const definitions = [
    sd('target', [title, heldTo(`${B}target#Composition.section`)]),
    sd('ver-ok', [heldTo(`${B}target|0.1.0#Composition.section`)]),
    sd('ver-bad', [heldTo(`${B}target|9.9.9#Composition.section`)]),
    sd('card-target', [row('Composition.section', { max: '1' }), title]),
    sd('card', [heldTo(`${B}card-target#Composition.section`)]),
    sd('sliced-target', slicedSection),
    sd('sliced', [heldTo(`${B}sliced-target#Composition.section`)]),
    sd('slice', [heldTo(`${B}sliced-target#Composition.section:main`)]),
    sd('to-base', [heldTo(`${COMPOSITION}#Composition.section`)]),
    sd('own', [
      heldTo(`${B}target#Composition.section`),
      row('Composition.section.section.code', { min: 1 }),
    ]),
  ];
  const context = available ? packageContext([R5], definitions) : undefined;
  const text = { status: 'generated', div: '<div xmlns="http://www.w3.org/1999/xhtml">x</div>' };
  const errors = async (name: string, section: unknown[]) => {
    const result = await validate((await context) as Context, {
      resourceType: 'Composition',
      meta: { profile: [`${B}${name}`] },
      status: 'final',
      type: { text: 'x' },
      date: '2026-10-15T12:00:00Z',
      title: 't',
      author: [{ display: 'a' }],
      section,
    });
    return result.issues
      .filter((i) => (i.severity ?? 'error') === 'error')
      .map(
        (i) =>
          `${i.code} ${i.path.join('.')}${i.rule?.rule === 'constraint' ? ` ${i.rule.key}` : ''}`,
      );
  };
  const untitled = [{ title: 'A', section: [{ text, section: [{ text }] }] }];

  it('a version in the reference — Java: title missing at both depths', async () => {
    expect(await errors('ver-ok', untitled)).toEqual([
      'fs301 section.0.section.0.title',
      'fs301 section.0.section.0.section.0.title',
    ]);
  });

  it('a version that is not loaded — Java: one error on section[0].section[0]', async () => {
    expect(await errors('ver-bad', untitled)).toEqual(['fs703 section.0.section.0']);
  });

  it('the cardinality of the named element does not travel — Java: no error for two', async () => {
    const two = [
      {
        title: 'A',
        section: [
          { title: 'B', text },
          { title: 'C', text },
        ],
      },
    ];
    expect(await errors('card', two)).toEqual([]);
    expect(await errors('card', [{ title: 'A', section: [{ text }] }])).toEqual([
      'fs301 section.0.section.0.title',
    ]);
  });

  it('nor do its slices — Java: no error with or without a member of the required slice', async () => {
    const entry = [{ display: 'x' }];
    expect(await errors('sliced', [{ title: 'A', section: [{ title: 'Main', entry }] }])).toEqual(
      [],
    );
    expect(await errors('sliced', [{ title: 'A', section: [{ title: 'Other', entry }] }])).toEqual(
      [],
    );
  });

  it('a slice named in the reference — Java: its rules on the value, whatever the value is', async () => {
    // cmp-1 is the base definition's: a section with a title only.
    expect(await errors('slice', [{ title: 'A', section: [{ title: 'Main' }] }])).toEqual([
      'fs601 section.0.section.0 cmp-1',
      'fs301 section.0.section.0.text',
    ]);
    expect(await errors('slice', [{ title: 'A', section: [{ title: 'Other' }] }])).toEqual([
      'fs601 section.0.section.0 cmp-1',
      'fs301 section.0.section.0.text',
      'fs206 section.0.section.0.title',
    ]);
  });

  it('held to the element of the base definition — Java: nothing', async () => {
    expect(await errors('to-base', untitled)).toEqual([]);
  });

  it('a rule of the row itself holds one level in — Java: one error, not two', async () => {
    const data = [{ title: 'A', section: [{ title: 'B', text, section: [{ title: 'C', text }] }] }];
    expect(await errors('own', data)).toEqual(['fs301 section.0.section.0.code']);
    expect(await errors('own', [{ title: 'A', section: [{ code: { text: 'c' }, text }] }])).toEqual(
      ['fs301 section.0.section.0.title'],
    );
  });
});

// ─── layers: the type gives what the element is made like, a profile what it is held to ───

describe('elementReference: layers are put together key by key', () => {
  const T = 'http://example.org/StructureDefinition/T';
  const P = { schema: `${U}p`, path: 'node' };
  const Q = { schema: `${U}q`, path: 'node' };
  const merged = (base: unknown, overlay: unknown) =>
    (
      mergeFHIRSchema(
        { elements: { child: { elementReference: base } } } as unknown as FHIRSchema,
        { elements: { child: { elementReference: overlay } } } as unknown as FHIRSchema,
      ) as FHIRSchema
    ).elements?.child?.elementReference;

  it('a profile adds its part to what the type says', () => {
    expect(merged({ schema: T, path: 'node' }, { profile: P })).toEqual({
      schema: T,
      path: 'node',
      profile: P,
    });
  });

  it('a layer that names its own profile replaces the one below', () => {
    expect(merged({ schema: T, path: 'node', profile: P }, { profile: Q })).toEqual({
      schema: T,
      path: 'node',
      profile: Q,
    });
  });

  it('a layer that restates where the element is made from keeps the profile below', () => {
    expect(merged({ schema: T, path: 'node', profile: P }, { schema: T, path: 'item' })).toEqual({
      schema: T,
      path: 'item',
      profile: P,
    });
  });
});
