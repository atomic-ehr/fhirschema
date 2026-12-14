import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FHIRSchema, StructureDefinition } from '../../src/converter/types';
import {
  formatSchemaPath,
  toStructureDefinition,
  translate,
  type ValidateSettings,
  fromSchemas,
  validate,
} from '../../src/index';
import { fhirXmlToJson } from '../support/fhir-xml';
import {
  buildResolverMap,
  fhirTestCasesAvailable,
  loadPackageFixtures,
  loadProfileSchema,
  packageFixturesAvailable,
} from '../test-helpers';

// An element without a type of its own — a backbone element — can be said to be built like
// an element of another profile: `type.profile` names the profile, and the extension
// `elementdefinition-profile-element` on that entry (in `_profile`) names the element by its
// id. A library of sections is written once and used by many document profiles this way.
// In a schema the entry of `profiles` is `<profile>#<element id>` (DESIGN.md §5.3).
//
// Java 7.0.10 was run on the shapes of the blocks marked so; its answers are in the comments.

const PE = 'http://hl7.org/fhir/StructureDefinition/elementdefinition-profile-element';
const U = 'http://example.org/StructureDefinition/';
const THING = `${U}Thing`;
const COMPOSITION = 'http://hl7.org/fhir/StructureDefinition/Composition';

const named = (id: unknown, key = 'valueString') => ({ extension: [{ url: PE, [key]: id }] });

// ─── converter ───────────────────────────────────────────────────────────────

const profileOf = (rows: unknown[]): StructureDefinition =>
  ({
    resourceType: 'StructureDefinition',
    url: `${U}p`,
    name: 'P',
    status: 'active',
    kind: 'resource',
    abstract: false,
    type: 'Composition',
    baseDefinition: COMPOSITION,
    derivation: 'constraint',
    differential: { element: [{ id: 'Composition', path: 'Composition' }, ...rows] },
  }) as unknown as StructureDefinition;
const section = (type: unknown) => ({
  id: 'Composition.section',
  path: 'Composition.section',
  type,
});
const backbone = (profile: string[], _profile?: unknown[]) => [
  { code: 'BackboneElement', profile, ...(_profile && { _profile }) },
];
const profilesOf = (rows: unknown[]) => translate(profileOf(rows)).elements?.section?.profiles;
const typeBack = (rows: unknown[]) =>
  toStructureDefinition(translate(profileOf(rows))).differential?.element?.find(
    (e) => e.path === 'Composition.section' && e.type,
  )?.type;

describe('profile-element: translate()', () => {
  it('the entry of `profiles` names the element: <profile>#<id>', () => {
    const rows = [section(backbone([`${U}lib`], [named('Composition.section:codeA')]))];
    expect(profilesOf(rows)).toEqual([{ schema: `${U}lib`, path: 'section:codeA' }]);
    expect(translate(profileOf(rows)).elements?.section?.type).toBe('BackboneElement');
  });

  it('each entry has its own: by position', () => {
    const rows = [
      section(backbone([`${U}a`, `${U}lib`], [null, named('Composition.section:codeB')])),
    ];
    expect(profilesOf(rows)).toEqual([
      { schema: `${U}a` },
      { schema: `${U}lib`, path: 'section:codeB' },
    ]);
  });

  it('two entries of one profile, two elements', () => {
    const rows = [
      section(
        backbone(
          [`${U}lib`, `${U}lib`],
          [named('Composition.section:codeA'), named('Composition.section:codeB')],
        ),
      ),
    ];
    expect(profilesOf(rows)).toEqual([
      { schema: `${U}lib`, path: 'section:codeA' },
      { schema: `${U}lib`, path: 'section:codeB' },
    ]);
  });

  it('without the extension the entry is the profile', () => {
    expect(profilesOf([section(backbone([`${U}lib`]))])).toEqual([{ schema: `${U}lib` }]);
  });

  it('an empty id, a value that is not a string, another extension: the profile alone', () => {
    for (const entry of [
      named(''),
      named(5, 'valueInteger'),
      { extension: [{ url: 'http://example.org/other', valueString: 'Composition.section' }] },
    ]) {
      expect(profilesOf([section(backbone([`${U}lib`], [entry]))])).toEqual([
        { schema: `${U}lib` },
      ]);
    }
  });

  it('a canonical that already has a fragment keeps it; the id is the path', () => {
    const rows = [section(backbone([`${U}lib#x`], [named('Composition.section:codeA')]))];
    expect(profilesOf(rows)).toEqual([{ schema: `${U}lib#x`, path: 'section:codeA' }]);
  });

  it('on a slice the entry is in the schema of the slice', () => {
    const schema = translate(
      profileOf([
        {
          id: 'Composition.section',
          path: 'Composition.section',
          slicing: { discriminator: [{ type: 'value', path: 'title' }], rules: 'open' },
        },
        {
          id: 'Composition.section:one',
          path: 'Composition.section',
          sliceName: 'one',
          min: 1,
          type: backbone([`${U}lib`], [named('Composition.section:codeA')]),
        },
      ]),
    );
    expect(schema.elements?.section?.slicing?.slices?.one?.schema?.profiles).toEqual([
      { schema: `${U}lib`, path: 'section:codeA' },
    ]);
  });

  it('on a Reference, next to its targets', () => {
    const schema = translate(
      profileOf([
        {
          id: 'Composition.subject',
          path: 'Composition.subject',
          type: [
            {
              code: 'Reference',
              profile: [`${U}ref`],
              _profile: [named('Reference.identifier')],
              targetProfile: ['http://hl7.org/fhir/StructureDefinition/Patient'],
            },
          ],
        },
      ]),
    );
    expect(schema.elements?.subject).toMatchObject({
      type: 'Reference',
      profiles: [{ schema: `${U}ref`, path: 'identifier' }],
      refers: [{ profile: 'http://hl7.org/fhir/StructureDefinition/Patient' }],
    });
  });

  it('on one type of a choice: on that variant only', () => {
    const schema = translate(
      profileOf([
        {
          id: 'Composition.relatesTo.target[x]',
          path: 'Composition.relatesTo.target[x]',
          type: [
            { code: 'Identifier', profile: [`${U}lib`], _profile: [named('X.y')] },
            { code: 'Reference' },
          ],
        },
      ]),
    );
    const relatesTo = schema.elements?.relatesTo?.elements;
    expect(relatesTo?.targetIdentifier?.profiles).toEqual([{ schema: `${U}lib`, path: 'y' }]);
    expect(relatesTo?.targetReference?.profiles).toBeUndefined();
  });
});

describe('profile-element: toStructureDefinition()', () => {
  const entry = (id: string) => ({ extension: [{ url: PE, valueString: id }] });

  it('the element goes back into the extension of `_profile`', () => {
    const rows = [section(backbone([`${U}lib`], [named('Composition.section:codeA')]))];
    expect(typeBack(rows)).toEqual([
      {
        code: 'BackboneElement',
        profile: [`${U}lib`],
        _profile: [entry('Composition.section:codeA')],
      },
    ]);
  });

  it('`_profile` is parallel to `profile`: null where an entry names no element', () => {
    const rows = [
      section(backbone([`${U}a`, `${U}lib`], [null, named('Composition.section:codeB')])),
    ];
    expect(typeBack(rows)).toEqual([
      {
        code: 'BackboneElement',
        profile: [`${U}a`, `${U}lib`],
        _profile: [null, entry('Composition.section:codeB')],
      },
    ]);
  });

  it('no `_profile` when no entry names an element', () => {
    expect(typeBack([section(backbone([`${U}lib`]))])).toEqual([
      { code: 'BackboneElement', profile: [`${U}lib`] },
    ]);
  });

  it('a schema entry written by hand is split at the #', () => {
    const schema = {
      url: `${U}p`,
      name: 'P',
      type: 'Composition',
      kind: 'resource',
      derivation: 'constraint',
      base: COMPOSITION,
      elements: {
        section: { type: 'BackboneElement', profiles: [{ schema: `${U}lib`, path: 'section' }] },
      },
    } as unknown as FHIRSchema;
    const type = toStructureDefinition(schema).differential?.element?.find(
      (e) => e.path === 'Composition.section',
    )?.type;
    expect(type).toEqual([
      { code: 'BackboneElement', profile: [`${U}lib`], _profile: [entry('Composition.section')] },
    ]);
  });

  it('a # at either end is not a named element', () => {
    for (const profile of [`${U}lib#`, '#Composition.section']) {
      const schema = {
        url: `${U}p`,
        name: 'P',
        type: 'Composition',
        kind: 'resource',
        derivation: 'constraint',
        base: COMPOSITION,
        elements: { section: { type: 'BackboneElement', profiles: [{ schema: profile }] } },
      } as unknown as FHIRSchema;
      const type = toStructureDefinition(schema).differential?.element?.find(
        (e) => e.path === 'Composition.section',
      )?.type;
      expect(type).toEqual([{ code: 'BackboneElement', profile: [profile] }]);
    }
  });

  it('on a Reference the element goes back next to the targets', () => {
    const back = toStructureDefinition(
      translate(
        profileOf([
          {
            id: 'Composition.subject',
            path: 'Composition.subject',
            type: [
              {
                code: 'Reference',
                profile: [`${U}ref`],
                _profile: [named('Reference.identifier')],
                targetProfile: ['http://hl7.org/fhir/StructureDefinition/Patient'],
              },
            ],
          },
        ]),
      ),
    ).differential?.element?.find((e) => e.path === 'Composition.subject');
    expect(back?.type).toEqual([
      {
        code: 'Reference',
        profile: [`${U}ref`],
        _profile: [entry('Reference.identifier')],
        targetProfile: ['http://hl7.org/fhir/StructureDefinition/Patient'],
      },
    ]);
  });

  it('in mode `all` the type is written once', () => {
    const rows = [section(backbone([`${U}lib`], [named('Composition.section:codeA')]))];
    const back = toStructureDefinition(translate(profileOf(rows), { mode: 'all' })).differential
      ?.element;
    expect(back?.filter((e) => e.path === 'Composition.section').map((e) => e.type)).toEqual([
      [
        {
          code: 'BackboneElement',
          profile: [`${U}lib`],
          _profile: [entry('Composition.section:codeA')],
        },
      ],
    ]);
  });
});

// ─── validator: a small model ────────────────────────────────────────────────

// A resource `Thing` with a list of nodes; a library profile that slices the nodes by
// `code` — codeA (code = a, `focus` required, at most one) and codeB (code = b, `title`
// required) — and profiles that say "my node is built like that node of the library".
const Thing = {
  url: THING,
  name: 'Thing',
  type: 'Thing',
  kind: 'resource',
  class: 'resource',
  elements: {
    resourceType: { type: 'code' },
    top: { type: 'string' },
    node: {
      type: 'BackboneElement',
      array: true,
      elements: {
        code: { type: 'string' },
        title: { type: 'string' },
        focus: { type: 'string' },
        text: { type: 'string' },
        child: { array: true, elementReference: { schema: THING, path: 'node' } },
      },
    },
    extra: { type: 'BackboneElement', array: true, elements: {} },
  },
} as unknown as FHIRSchema;
const primitive = (name: string) =>
  ({ url: `${U}${name}`, name, type: name, kind: 'primitive-type' }) as unknown as FHIRSchema;
const Backbone = {
  url: `${U}BackboneElement`,
  name: 'BackboneElement',
  type: 'BackboneElement',
  kind: 'complex-type',
  elements: { modifierExtension: { type: 'string', array: true } },
} as unknown as FHIRSchema;
// A profile of the type that fixes a value inside it (written by hand).
const MarkedCode = {
  url: `${U}marked-code`,
  name: 'MarkedCode',
  type: 'BackboneElement',
  kind: 'complex-type',
  derivation: 'constraint',
  base: `${U}BackboneElement`,
  elements: { code: { fixed: { type: 'string', value: 'm' } } },
} as unknown as FHIRSchema;
// A profile of the type itself, not of a resource.
const Marked = {
  url: `${U}marked`,
  name: 'Marked',
  type: 'BackboneElement',
  kind: 'complex-type',
  derivation: 'constraint',
  base: `${U}BackboneElement`,
  required: ['modifierExtension'],
  elements: {},
} as unknown as FHIRSchema;

const sd = (name: string, rows: unknown[], base = THING) =>
  translate({
    resourceType: 'StructureDefinition',
    url: `${U}${name}`,
    name,
    status: 'active',
    kind: 'resource',
    abstract: false,
    type: 'Thing',
    baseDefinition: base,
    derivation: 'constraint',
    differential: { element: [{ id: 'Thing', path: 'Thing' }, ...rows] },
  } as unknown as StructureDefinition);
const row = (id: string, more: object = {}) => {
  const slice = id.match(/:([^.]+)$/)?.[1];
  return { id, path: id.replace(/:[^.]+/g, ''), ...(slice && { sliceName: slice }), ...more };
};
const like = (lib: string, ...ids: string[]) => [
  {
    code: 'BackboneElement',
    profile: ids.map(() => `${U}${lib}`),
    _profile: ids.map((id) => named(id)),
  },
];
const slicing = { discriminator: [{ type: 'value', path: 'code' }], rules: 'closed' };
const A = 'Thing.node:codeA';
const B = 'Thing.node:codeB';

const schemas = [
  sd('lib', [
    row('Thing.top', { min: 1 }),
    row('Thing.node', { slicing }),
    row(A, { max: '1' }),
    row(`${A}.code`, { min: 1, fixedString: 'a' }),
    row(`${A}.focus`, { min: 1 }),
    row(B),
    row(`${B}.code`, { min: 1, fixedString: 'b' }),
    row(`${B}.title`, { min: 1 }),
  ]),
  sd('plain', [row('Thing.node', { max: '1' }), row('Thing.node.title', { min: 1 })]),
  sd('lib2', [], `${U}lib`),
  sd('s', [
    row('Thing.node', { slicing }),
    row('Thing.node:one', { min: 1, type: like('lib', A) }),
    row('Thing.node:two', { type: like('lib', B) }),
  ]),
  sd('s2', [
    row('Thing.node', { slicing }),
    row('Thing.node:one', { min: 1, type: like('lib2', A) }),
  ]),
  sd('el', [row('Thing.node', { type: like('lib', A) })]),
  sd('elplain', [row('Thing.node', { type: like('plain', 'Thing.node') })]),
  sd('elown', [row('Thing.node', { type: like('lib', B) }), row('Thing.node.text', { max: '0' })]),
  sd('nested', [row('Thing.node.child', { type: like('lib', B) })]),
  sd('noel', [row('Thing.node', { type: like('lib', 'Thing.node:nope') })]),
  sd('noprof', [row('Thing.node', { type: like('missing', A) })]),
  sd('choice', [row('Thing.node', { type: like('lib', 'Thing.value[x]') })]),
  sd('root', [row('Thing.node', { type: like('lib', 'Thing') })]),
  sd('whole', [row('Thing.node', { type: [{ code: 'BackboneElement', profile: [`${U}plain`] }] })]),
  sd('whole-type', [
    row('Thing.node', { type: [{ code: 'BackboneElement', profile: [`${U}marked`] }] }),
  ]),
  // Based on the library, and states the value of codeA again.
  sd('lib3', [row(A), row(`${A}.code`, { fixedString: 'a3' })], `${U}lib`),
  sd('s3', [row('Thing.node', { slicing }), row('Thing.node:one', { type: like('lib3', A) })]),
  sd('whole-in-slice', [
    row('Thing.node', { slicing }),
    row('Thing.node:one', { type: [{ code: 'BackboneElement', profile: [`${U}marked-code`] }] }),
  ]),
  // Based on the library: states codeA again, without a word about its `code`.
  sd('lib4', [row(A), row(`${A}.title`, { min: 1 })], `${U}lib`),
  sd('s4', [row('Thing.node', { slicing }), row('Thing.node:one', { type: like('lib4', A) })]),
  // A profile that fixes `Thing.top`, and a slice that names its root.
  sd('libtop', [row('Thing.top', { fixedString: 't' })]),
  sd('root-in-slice', [
    row('Thing.node', {
      slicing: { discriminator: [{ type: 'value', path: 'top' }], rules: 'closed' },
    }),
    row('Thing.node:one', { type: like('libtop', 'Thing') }),
  ]),
  // The element it names is itself sliced, closed.
  sd('elsliced', [row('Thing.node', { type: like('lib', 'Thing.node') })]),
  sd('two', [row('Thing.node', { type: like('lib', A, B) })]),
  sd('two-one-missing', [
    row('Thing.node', {
      type: [
        {
          code: 'BackboneElement',
          profile: [`${U}missing`, `${U}lib`],
          _profile: [named(A), named(B)],
        },
      ],
    }),
  ]),
  sd('own-match', [
    row('Thing.node', { slicing }),
    row('Thing.node:one', { type: like('lib', A) }),
    row('Thing.node:one.code', { fixedString: 'z' }),
  ]),
  sd('two-in-slice', [
    row('Thing.node', { slicing }),
    row('Thing.node:one', { type: like('lib', A, B) }),
  ]),
  sd('like-child', [row('Thing.extra', { type: like('lib', 'Thing.node.child') })]),
];
const registry = new Map<string, FHIRSchema>([
  [THING, Thing],
  ['Thing', Thing],
  ['BackboneElement', Backbone],
  [`${U}BackboneElement`, Backbone],
  [`${U}marked`, Marked],
  [`${U}marked-code`, MarkedCode],
  ['string', primitive('string')],
  ['code', primitive('code')],
  ...schemas.map((s) => [s.url as string, s] as [string, FHIRSchema]),
]);

const byHand = (name: string, profiles: string[]) => {
  const schema = {
    url: `${U}${name}`,
    name,
    type: 'Thing',
    kind: 'resource',
    derivation: 'constraint',
    base: THING,
    elements: { node: { type: 'BackboneElement', profiles } },
  } as unknown as FHIRSchema;
  registry.set(schema.url as string, schema);
};
byHand('hash-last', [{ schema: `${U}plain#` }]);
byHand('hash-first', [{ schema: '#Thing.node' }]);

type Options = { strict?: boolean; settings?: ValidateSettings; drop?: string };
async function run(profile: string, data: object, options: Options = {}) {
  const result = await validate(
    {
      resolve: fromSchemas((ref) =>
        ref === options.drop ? undefined : registry.get(ref as string),
      ),
      settings: options.settings,
    },
    [registry.get(`${U}${profile}`) as FHIRSchema],
    { resourceType: 'Thing', ...data },
    { strict: options.strict },
  );
  return {
    valid: result.valid,
    issues: result.issues.map(
      (i) => `${i.code}${i.severity === 'error' ? '' : `/${i.severity}`} ${i.path.join('.')}`,
    ),
    rules: result.issues.map((i) => i.rule),
    paths: result.issues.map((i) => (i.schemaPaths ?? []).map(formatSchemaPath)),
    messages: result.issues.map((i) => i.message),
    expected: result.issues.map((i) => i.expected),
    notChecked: (result.notChecked ?? []).map((n) => ({ ...n })),
  };
}
const issues = async (profile: string, data: object, options?: Options) =>
  (await run(profile, data, options)).issues;

const a = { code: 'a', focus: 'f' };
const b = { code: 'b', title: 'B' };

describe('profile-element: a slice built like an element of a library', () => {
  it('the converter leaves the slice without a value of its own', () => {
    const slices = registry.get(`${U}s`)?.elements?.node?.slicing?.slices;
    expect(slices?.one).toEqual({
      match: {},
      schema: {
        type: 'BackboneElement',
        profiles: [{ schema: `${U}lib`, path: 'node:codeA' }],
        index: 1,
      },
      min: 1,
    });
  });

  it('items are recognised by what the named element fixes', async () => {
    expect(await issues('s', { node: [a, b] })).toEqual([]);
  });

  it('the rules of the named element hold for the item in the slice', async () => {
    expect(await issues('s', { node: [{ code: 'a' }, b] })).toEqual(['fs301 node.0.focus']);
    expect(await issues('s', { node: [a, { code: 'b' }] })).toEqual(['fs301 node.1.title']);
  });

  it('the issue is addressed in the library, and the path says how it was reached', async () => {
    const r = await run('s', { node: [{ code: 'a' }, b] });
    expect(r.rules).toEqual([{ rule: 'required', schema: `${U}lib`, path: 'node:codeA.focus' }]);
    expect(r.paths).toEqual([['s (argument) → node → slice one → profile lib node:codeA']]);
  });

  it('the cardinality of the slice is its own, not that of the named element', async () => {
    // `one` is 1..* here; codeA is 0..1 in the library.
    expect(await issues('s', { node: [a, a] })).toEqual([]);
    expect(await issues('s', { node: [b] })).toEqual(['fs902 node']);
    expect(await issues('s', {})).toEqual(['fs902 node']);
  });

  it('an item no slice takes is refused by the closed slicing', async () => {
    expect(await issues('s', { node: [a, { code: 'c', title: 'C' }] })).toEqual(['fs901 node.1']);
    expect(await issues('s', { node: [{ title: 'X', focus: 'f' }] })).toEqual([
      'fs901 node.0',
      'fs902 node',
    ]);
  });

  it('the named element is found through the base of the named profile', async () => {
    const r = await run('s2', { node: [{ code: 'a' }] });
    expect(r.issues).toEqual(['fs301 node.0.focus']);
    // The rule is written in the library, though the profile named is the one based on it.
    expect(r.rules).toEqual([{ rule: 'required', schema: `${U}lib`, path: 'node:codeA.focus' }]);
    expect(r.paths).toEqual([['s2 (argument) → node → slice one → profile lib node:codeA']]);
  });

  it('what the profile says outside the named element does not come along', async () => {
    // The library requires `Thing.top`; `s` only borrows two of its nodes.
    expect(await issues('s', { node: [a] })).toEqual([]);
  });

  it('a slice that states a value of its own is recognised by that value', async () => {
    // The slice fixes code = z and is built like codeA, which fixes code = a: no item can be both.
    expect(await issues('own-match', { node: [{ code: 'z', focus: 'f' }] })).toEqual([
      'fs206 node.0.code',
    ]);
    expect(await issues('own-match', { node: [a] })).toEqual(['fs901 node.0']);
  });

  it('the value comes from the latest statement of the named element', async () => {
    // `lib3` is based on the library and states code = a3 where the library says a: the
    // slice is recognised by a3 — and the item then breaks the rule of the library.
    expect(await issues('s3', { node: [{ code: 'a3', focus: 'f' }] })).toEqual([
      'fs206 node.0.code',
    ]);
    expect(await issues('s3', { node: [a] })).toEqual(['fs901 node.0']);
  });

  it('a layer that restates the element without the value leaves the earlier value', async () => {
    // `lib4` restates codeA and adds a required title; code = a is still what the library says.
    expect(await issues('s4', { node: [{ ...a, title: 'T' }] })).toEqual([]);
    expect(await issues('s4', { node: [a] })).toEqual(['fs301 node.0.title']);
  });

  it('a slice that names the root of a profile is not recognised by it', async () => {
    const r = await run('root-in-slice', { node: [a] });
    expect(r.issues).toEqual([]);
    // No item reaches the slice, so the entry itself is never met.
    expect(r.notChecked).toEqual([
      { rule: 'slicing', schema: `${U}root-in-slice`, path: 'node', key: 'one', count: 1 },
    ]);
  });

  it('a slice with a whole profile, no element named, is not recognised by it', async () => {
    // Only a named element lends its values to a slice.
    const r = await run('whole-in-slice', { node: [{ code: 'm' }] });
    expect(r.issues).toEqual([]);
    expect(r.notChecked).toEqual([
      { rule: 'slicing', schema: `${U}whole-in-slice`, path: 'node', key: 'one', count: 1 },
    ]);
  });

  it('a slice built like one of two elements is not recognised: not checked', async () => {
    const r = await run('two-in-slice', { node: [a] });
    expect(r.issues).toEqual([]);
    expect(r.notChecked).toEqual([
      { rule: 'slicing', schema: `${U}two-in-slice`, path: 'node', key: 'one', count: 1 },
    ]);
  });
});

describe('profile-element: an element built like an element of a profile', () => {
  it('every item is held to the rules of the named element', async () => {
    expect(await issues('el', { node: [a] })).toEqual([]);
    expect(await issues('el', { node: [a, b] })).toEqual([
      'fs301 node.1.focus',
      'fs206 node.1.code',
    ]);
    expect(await issues('el', { node: [{ title: 'X' }] })).toEqual([
      'fs301 node.0.code',
      'fs301 node.0.focus',
    ]);
  });

  it('the place of the named element — its cardinality — does not come along', async () => {
    // codeA is 0..1 in the library, `Thing.node` 0..1 in `plain`.
    expect(await issues('el', { node: [a, a] })).toEqual([]);
    expect(await issues('elplain', { node: [{ title: 'X' }, { title: 'Y' }] })).toEqual([]);
    expect(await issues('el', {})).toEqual([]);
  });

  it('the slicing of the named element does not come along either', async () => {
    // `Thing.node` of the library is sliced, closed: a node of neither slice would be refused
    // there. Here the element only borrows what the element holds — and it states nothing.
    expect(await issues('elsliced', { node: [{ code: 'c' }, a, a] })).toEqual([]);
  });

  it('an element that is not a slice can be named', async () => {
    expect(await issues('elplain', { node: [a, b] })).toEqual(['fs301 node.0.title']);
  });

  it('the rules the profile states itself hold next to those of the named element', async () => {
    expect(await issues('elown', { node: [b] })).toEqual([]);
    expect(await issues('elown', { node: [{ ...b, text: 't' }] })).toEqual(['fs207 node.0.text']);
    expect(await issues('elown', { node: [{ ...a, text: 't' }] })).toEqual([
      'fs301 node.0.title',
      'fs206 node.0.code',
      'fs207 node.0.text',
    ]);
  });

  it('on a nested element, at that depth only', async () => {
    expect(await issues('nested', { node: [{ ...a, child: [b] }] })).toEqual([]);
    expect(await issues('nested', { node: [{ ...a, child: [{ code: 'b' }] }] })).toEqual([
      'fs301 node.0.child.0.title',
    ]);
    expect(await issues('nested', { node: [{ ...a, child: [a] }] })).toEqual([
      'fs301 node.0.child.0.title',
      'fs206 node.0.child.0.code',
    ]);
    // The outer node and the node two levels down are not held to it.
    expect(
      await issues('nested', { node: [{ child: [{ ...b, child: [{ code: 'q' }] }] }] }),
    ).toEqual([]);
  });

  it('an element with no children of its own takes those of the named element', async () => {
    // `Thing.extra` defines nothing inside; it is built like `Thing.node.child`.
    expect(await issues('like-child', { extra: [{ code: 'x', title: 't' }] })).toEqual([]);
    expect(await issues('like-child', { extra: [{ nope: 1 }] })).toEqual(['fs201 extra.0.nope']);
  });
});

describe('profile-element: several entries — at least one of them', () => {
  it('an item that is like one of the named elements is fine', async () => {
    expect(await issues('two', { node: [a] })).toEqual([]);
    expect(await issues('two', { node: [b] })).toEqual([]);
    expect(await issues('two', { node: [a, b] })).toEqual([]);
  });

  it('an entry that names an element is tried whatever the value calls itself', async () => {
    // Only a whole profile of another resource type is left out of the candidates.
    expect(await issues('two', { node: [{ resourceType: 'Other', ...a }] })).toEqual([
      'fs201 node.0.resourceType',
    ]);
  });

  it('an item like none is fs704, followed by what each entry found', async () => {
    const r = await run('two', { node: [{ code: 'c' }] });
    expect(r.issues).toEqual([
      'fs704 node.0',
      'fs301 node.0.focus',
      'fs206 node.0.code',
      'fs301 node.0.title',
      'fs206 node.0.code',
    ]);
    expect(r.expected[0]).toEqual([`${U}lib#node:codeA`, `${U}lib#node:codeB`]);
  });
});

describe('profile-element: several entries and the configuration', () => {
  it('an entry skipped by its whole value is not tried, and fs704 is not claimed', async () => {
    const key = `${U}lib#node:codeA`;
    const r = await run(
      'two',
      { node: [{ code: 'c' }] },
      { settings: { skip: [{ rule: 'profile', key }] } },
    );
    expect(r.issues).toEqual([]);
    expect(r.notChecked).toEqual([{ rule: 'profile', key, count: 1 }]);
  });

  it('skipping the profile alone does not skip the entry that names an element of it', async () => {
    const r = await run(
      'two',
      { node: [{ code: 'c' }] },
      { settings: { skip: [{ rule: 'profile', key: `${U}lib` }] } },
    );
    expect(r.issues[0]).toBe('fs704 node.0');
  });
});

describe('profile-element: several entries, one of a profile that is not found', () => {
  it('fs701 names the profile; the value may be like that one, so fs704 is not claimed', async () => {
    const r = await run('two-one-missing', { node: [{ code: 'c' }] });
    expect(r.issues).toEqual(['fs701/warning node.0']);
    expect(r.rules).toEqual([{ rule: 'profile', key: `${U}missing` }]);
  });

  it('the entry that is found still applies when the value is like it', async () => {
    expect(await issues('two-one-missing', { node: [b] })).toEqual(['fs701/warning node.0']);
  });
});

describe('profile-element: an entry that leads nowhere', () => {
  it('the profile has no such element: fs703, once per row and validation', async () => {
    const r = await run('noel', { node: [a, b] });
    expect(r.issues).toEqual(['fs703 node.0']);
    expect(r.valid).toBe(false);
    expect(r.rules).toEqual([{ rule: 'profile', key: `${U}lib#node:nope` }]);
    expect(r.expected).toEqual([`${U}lib#node:nope`]);
    expect(r.messages).toEqual([`the profile ${U}lib has no element node:nope`]);
    expect(r.paths).toEqual([['noel (argument) → node']]);
  });

  it('nothing is said when the element is absent', async () => {
    expect(await issues('noel', {})).toEqual([]);
  });

  it('fs703 follows skip and severity, by the whole entry', async () => {
    const key = `${U}lib#node:nope`;
    const skipped = await run(
      'noel',
      { node: [a] },
      { settings: { skip: [{ rule: 'profile', key }] } },
    );
    expect(skipped.issues).toEqual([]);
    expect(skipped.notChecked).toEqual([{ rule: 'profile', key, count: 1 }]);
    expect(
      await issues(
        'noel',
        { node: [a] },
        { settings: { severity: [{ rule: 'profile', key, level: 'warning' }] } },
      ),
    ).toEqual(['fs703/warning node.0']);
  });

  it('the profile is not found: fs701 by its canonical — a warning, an error with strict', async () => {
    const r = await run('noprof', { node: [a, b] });
    expect(r.issues).toEqual(['fs701/warning node.0', 'fs701/warning node.1']);
    expect(r.valid).toBe(true);
    expect(r.rules[0]).toEqual({ rule: 'profile', key: `${U}missing` });
    expect(r.expected[0]).toBe(`${U}missing`);
    expect(await issues('noprof', { node: [a] }, { strict: true })).toEqual(['fs701 node.0']);
  });

  it('a # at either end names no element: the entry is a canonical, and it is not found', async () => {
    const last = await run('hash-last', { node: [a] });
    expect(last.issues).toEqual(['fs701/warning node.0']);
    expect(last.rules).toEqual([{ rule: 'profile', key: `${U}plain#` }]);
    const first = await run('hash-first', { node: [a] });
    expect(first.issues).toEqual(['fs701/warning node.0']);
    expect(first.rules).toEqual([{ rule: 'profile', key: '#Thing.node' }]);
  });

  it('a profile of the library that is dropped from the registry is fs701 too', async () => {
    expect(await issues('el', { node: [b] }, { drop: `${U}lib` })).toEqual([
      'fs701/warning node.0',
    ]);
  });
});

describe('profile-element: what is not applied is said so', () => {
  const notChecked = async (profile: string) => {
    const r = await run(profile, { node: [a] });
    expect(r.issues).toEqual([]);
    return r.notChecked;
  };

  it('an id that goes through a choice', async () => {
    expect(await notChecked('choice')).toEqual([
      { rule: 'profile', key: `${U}lib#value[x]`, count: 1 },
    ]);
  });

  it('an id that names the root of the profile', async () => {
    expect(await notChecked('root')).toEqual([{ rule: 'profile', key: `${U}lib`, count: 1 }]);
  });

  it('a profile of the type itself, without an id, is applied as before', async () => {
    expect(await issues('whole-type', { node: [a] })).toEqual(['fs301 node.0.modifierExtension']);
    expect(await issues('whole-type', { node: [{ ...a, modifierExtension: ['m'] }] })).toEqual([]);
  });

  it('a profile of a resource on a backbone element, without an id', async () => {
    // `plain` describes a Thing; the node is not a Thing. Its rules for `Thing.node` are not
    // taken either: the entry does not say which element is meant.
    expect(await notChecked('whole')).toEqual([{ rule: 'profile', key: `${U}plain`, count: 1 }]);
  });
});

// ─── the published example: example-composition and its library of sections (R5) ──

const R5 = 'hl7.fhir.r5.core';
const withR5 = packageFixturesAvailable(R5);

describe.skipIf(!withR5)('profile-element: example-composition (R5 core)', () => {
  const map = withR5 ? buildResolverMap(loadPackageFixtures(R5)) : new Map<string, FHIRSchema>();
  const DOCUMENT = 'http://hl7.org/fhir/StructureDefinition/example-composition';
  const LIBRARY = 'http://hl7.org/fhir/StructureDefinition/example-section-library';
  const text = { status: 'generated', div: '<div xmlns="http://www.w3.org/1999/xhtml">x</div>' };
  // The library tells its sections apart by a pattern on `code` that includes the display.
  const DISPLAY: Record<string, string> = {
    '29554-3': 'Procedure Narrative',
    '29549-3': 'Medication administered Narrative',
    '18776-5': 'Plan of treatment (narrative)',
  };
  const sectionOf = (code: string, title?: string) => ({
    ...(title !== undefined && { title }),
    code: {
      coding: [
        { system: 'http://loinc.org', code, ...(DISPLAY[code] && { display: DISPLAY[code] }) },
      ],
    },
    text,
  });
  const procedure = sectionOf('29554-3', 'Procedures Performed');
  const medications = sectionOf('29549-3', 'Medications Administered');
  const plan = sectionOf('18776-5', 'Discharge Treatment Plan');
  const check = async (sections: unknown[]) => {
    const result = await validate(
      { resolve: fromSchemas((ref) => map.get(ref as string)) },
      [map.get(DOCUMENT) as FHIRSchema],
      {
        resourceType: 'Composition',
        status: 'final',
        type: { text: 'x' },
        date: '2026-10-15T12:00:00Z',
        title: 't',
        author: [{ display: 'a' }],
        section: sections,
      },
    );
    return {
      errors: result.issues
        .filter((i) => i.severity === 'error')
        .map((i) => `${i.code} ${i.path.join('.')}`),
      rules: result.issues.filter((i) => i.severity === 'error').map((i) => i.rule),
      notChecked: (result.notChecked ?? []).filter((n) => n.rule === 'slicing'),
    };
  };

  it('the profile names the sections of the library', () => {
    const slices = map.get(DOCUMENT)?.elements?.section?.slicing?.slices;
    expect(Object.keys(slices ?? {})).toEqual(['procedure', 'medications', 'plan']);
    expect(slices?.procedure?.schema?.profiles).toEqual([
      { schema: LIBRARY, path: 'section:procedure' },
    ]);
    expect(slices?.procedure?.match).toEqual({});
  });

  it('the three sections are recognised: a document with them is valid', async () => {
    const r = await check([procedure, medications, plan]);
    expect(r.errors).toEqual([]);
    expect(r.notChecked).toEqual([]);
  });

  it('a required section that is missing is fs902', async () => {
    expect((await check([procedure])).errors).toEqual(['fs902 section']);
  });

  it('a section without the title the library requires is fs301 of the library', async () => {
    const r = await check([sectionOf('29554-3'), medications]);
    expect(r.errors).toEqual(['fs301 section.0.title']);
    expect(r.rules).toEqual([
      { rule: 'required', schema: LIBRARY, path: 'section:procedure.title' },
    ]);
  });

  it('a section with another title is fs206', async () => {
    expect((await check([sectionOf('29554-3', 'Other'), medications])).errors).toEqual([
      'fs206 section.0.title',
    ]);
  });

  it('a section with a code of no slice is refused: the slicing is closed', async () => {
    expect((await check([procedure, medications, sectionOf('11111-1', 'Other')])).errors).toEqual([
      'fs901 section.2',
    ]);
  });
});

// ─── fhir-test-cases: document-* (R4), as the Java validator has them ────────────

const R4 = 'hl7.fhir.r4.core';
const withCases = packageFixturesAvailable(R4) && fhirTestCasesAvailable();

describe.skipIf(!withCases)('profile-element: fhir-test-cases document-* (R4)', () => {
  const core = withCases
    ? buildResolverMap(loadPackageFixtures(R4))
    : new Map<string, FHIRSchema>();
  const structure = withCases
    ? (loadProfileSchema('document-structure.xml') as FHIRSchema)
    : undefined;
  const library = withCases
    ? (loadProfileSchema('document-section-library.xml') as FHIRSchema)
    : undefined;
  const resolve = (ref: string) =>
    structure && ref === structure.url
      ? structure
      : library && ref === library.url
        ? library
        : core.get(ref);
  const errors = async (file: string) => {
    const xml = readFileSync(
      join(import.meta.dir, '..', '..', '..', 'fhir-test-cases', 'validator', file),
      'utf8',
    );
    const result = await validate(
      { resolve: fromSchemas(resolve) },
      [structure as FHIRSchema],
      fhirXmlToJson(xml, resolve),
    );
    return result.issues
      .filter((i) => i.severity === 'error')
      .map((i) => `${i.code} ${i.path.join('.')}${i.rule.key ? ` ${i.rule.key}` : ''}`);
  };

  // Java: no errors.
  it('document-good', async () => {
    expect(await errors('document-good.xml')).toEqual([]);
  });

  // Java: "Composition.section:code-A: minimum required = 1, but only found 0", and the
  // same for code-B.
  it('document-bad-no-sections: the two required sections are missing', async () => {
    expect(await errors('document-bad-no-sections.xml')).toEqual([
      'fs902 section code-A',
      'fs902 section code-B',
    ]);
  });

  // Java: "Composition.section:codeA.focus: minimum required = 1, but only found 0 (from
  // …/document-section-library)", and the same for codeB.title and codeC.mode.
  it('document-bad-bad-sections: each section lacks what the library requires of it', async () => {
    expect(await errors('document-bad-bad-sections.xml')).toEqual([
      'fs301 section.0.focus',
      'fs301 section.1.title',
      'fs301 section.2.mode',
    ]);
  });
});
