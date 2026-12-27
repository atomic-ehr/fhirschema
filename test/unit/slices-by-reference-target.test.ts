import { describe, expect, it } from 'bun:test';
import type { StructureDefinition } from '../../src/converter/types';
import { type ValidateSettings, validate } from '../../src/index';
import { type SdRows, sd, testContext } from '../support/sd';

// Slices told apart by the resource a reference leads to — a discriminator that goes
// through `resolve()`:
//   - `type` + `item.resolve()`: by the type of the target;
//   - `profile` + `item.resolve()`: by a profile the target conforms to;
//   - `value` / `pattern` + `item.resolve().code`: by a value the target holds — the one
//     the target profile of the slice fixes there.
// The target is looked at when it is part of what is validated: a contained resource, an
// entry of the root Bundle. A reference to a resource elsewhere leaves the item unplaced.
// DESIGN.md §10.1.

const H = 'http://hl7.org/fhir/StructureDefinition/';
const T = 'http://test/';
const P = `${T}P`;

const TYPES = ['Condition', 'Observation', 'Patient'];
const DEFINITIONS: StructureDefinition[] = [
  sd(
    { type: 'Box', base: 'Resource' },
    {
      'Box.meta': { min: 0, max: '1' },
      'Box.meta.profile': { min: 0, max: '*', type: [{ code: 'canonical' }] },
      'Box.contained': { min: 0, max: '*', type: [{ code: 'Resource' }] },
      'Box.entry': { min: 0, max: '*' },
      'Box.entry.item': { min: 0, max: '1', type: [{ code: 'Reference' }] },
      'Box.entry.note': { min: 0, max: '1', type: [{ code: 'string' }] },
      'Box.member': { min: 0, max: '*', type: [{ code: 'Reference' }] },
    },
  ),
  sd(
    { type: 'Bundle', base: 'Resource' },
    {
      'Bundle.type': { min: 0, max: '1', type: [{ code: 'code' }] },
      'Bundle.entry': { min: 0, max: '*' },
      'Bundle.entry.fullUrl': { min: 0, max: '1', type: [{ code: 'uri' }] },
      'Bundle.entry.resource': { min: 0, max: '1', type: [{ code: 'Resource' }] },
    },
  ),
  sd(
    { type: 'Resource', abstract: true },
    { 'Resource.id': { min: 0, max: '1', type: [{ code: 'string' }] } },
  ),
  sd(
    { type: 'Reference', kind: 'complex-type' },
    {
      'Reference.reference': { min: 0, max: '1', type: [{ code: 'string' }] },
      'Reference.display': { min: 0, max: '1', type: [{ code: 'string' }] },
    },
  ),
  sd(
    { type: 'Coding', kind: 'complex-type' },
    {
      'Coding.system': { min: 0, max: '1', type: [{ code: 'string' }] },
      'Coding.code': { min: 0, max: '1', type: [{ code: 'string' }] },
      'Coding.display': { min: 0, max: '1', type: [{ code: 'string' }] },
    },
  ),
  ...TYPES.map((type) =>
    sd(
      { type, base: 'Resource' },
      {
        [`${type}.active`]: { min: 0, max: '1', type: [{ code: 'boolean' }] },
        [`${type}.code`]: { min: 0, max: '1', type: [{ code: 'string' }] },
        [`${type}.tag`]: { min: 0, max: '1', type: [{ code: 'Coding' }] },
        [`${type}.about`]: { min: 0, max: '1', type: [{ code: 'Reference' }] },
      },
    ),
  ),
  // `Active<Type>`: the resource has to state `active`.
  ...TYPES.map((type) =>
    sd({ type, url: `${T}Active${type}`, base: type }, { [`${type}.active`]: { min: 1 } }),
  ),
  // `AboutActive`: a Condition about an Observation that states `active`.
  sd(
    { type: 'Condition', url: `${T}AboutActive`, base: 'Condition' },
    {
      'Condition.about': {
        min: 1,
        type: [{ code: 'Reference', targetProfile: [`${T}ActiveObservation`] }],
      },
    },
  ),
  // `Coded<X>`: an Observation whose `code` is fixed.
  ...['A', 'B'].map((code) =>
    sd(
      { type: 'Observation', url: `${T}Coded${code}`, base: 'Observation' },
      {
        'Observation.code': { fixedString: code } as SdRows[string],
        'Observation.tag': { patternCoding: { system: 'http://s', code } } as SdRows[string],
      },
    ),
  ),
];

type Options = {
  settings?: ValidateSettings;
  drop?: string[];
  bundle?: unknown[];
  // Entries written as they are, after the ones made of the references.
  entries?: unknown[];
};

const report = (result: Awaited<ReturnType<typeof validate>>) => ({
  issues: result.issues.map((i) =>
    `${i.code} ${i.path.join('.')} ${i.rule.key ?? ''} ${i.got === undefined ? '' : `got ${JSON.stringify(i.got)}`}`
      .replace(/\s+/g, ' ')
      .trim(),
  ),
  notChecked: (result.notChecked ?? [])
    .filter((n) => n.rule === 'slicing')
    .map((n) => `${n.path ?? ''} ${n.key ?? ''} x${n.count}`),
});

// A Box with `contained` resources and one entry per reference.
async function context(rows: SdRows, options: Pick<Options, 'drop' | 'settings'> = {}) {
  const definitions = [...DEFINITIONS, sd({ type: 'Box', url: P, base: 'Box' }, rows)].filter(
    (d) => !(options.drop ?? []).includes(d.url),
  );
  return testContext(definitions, {
    fhirpath: false,
    ...(options.settings ? { settings: options.settings } : {}),
  });
}

async function run(profile: SdRows, contained: unknown[], refs: unknown[], options: Options = {}) {
  const ctx = await context(profile, options);
  const box = {
    resourceType: 'Box',
    // In a Bundle the entry is `…/Box/1`: the resource is that one.
    ...(options.bundle ? { id: '1' } : {}),
    meta: { profile: [P] },
    ...(contained.length > 0 ? { contained } : {}),
    entry: [
      ...refs.map((ref) => ({ item: typeof ref === 'string' ? { reference: ref } : ref })),
      ...(options.entries ?? []),
    ],
  };
  const data = options.bundle
    ? {
        resourceType: 'Bundle',
        type: 'collection',
        entry: [{ fullUrl: 'http://x.org/Box/1', resource: box }, ...options.bundle],
      }
    : box;
  return report(await validate(ctx, data));
}

const res = (resourceType: string, id: string, more: object = {}) => ({
  resourceType,
  id,
  ...more,
});
const C = (id: string, more: object = {}) => res('Condition', id, more);
const O = (id: string, more: object = {}) => res('Observation', id, more);

type Slice = (element: string, name: string) => SdRows;
const sliced = (
  by: string,
  path: string,
  slices: Record<string, Slice>,
  rules: 'open' | 'closed' = 'closed',
  element = 'entry',
): SdRows => {
  const rows: SdRows = {
    [`Box.${element}`]: {
      slicing: { discriminator: [{ type: by, path }], rules },
    } as SdRows[string],
  };
  for (const [name, slice] of Object.entries(slices))
    Object.assign(rows, slice(`Box.${element}`, name));
  return rows;
};
// A slice of `entry` whose `item` refers to the targets; `required` — its other elements
// the slice demands.
const to =
  (targets: string[], more: SdRows[string] = {}, required: string[] = []): Slice =>
  (element, name) => ({
    [`${element}:${name}`]: { path: element, sliceName: name, ...more },
    [`${element}:${name}.item`]: {
      path: `${element}.item`,
      type: [{ code: 'Reference', ...(targets.length > 0 ? { targetProfile: targets } : {}) }],
    },
    ...Object.fromEntries(
      required.map((e) => [`${element}:${name}.${e}`, { path: `${element}.${e}`, min: 1 }]),
    ),
  });
// A slice of an element that is itself a reference, or holds a resource of `type`.
const self =
  (type: SdRows[string]['type'], more: SdRows[string] = {}): Slice =>
  (element, name) => ({
    [`${element}:${name}`]: { path: element, sliceName: name, type, ...more },
  });

describe('slices by the type of the target: `type` + `item.resolve()`', () => {
  const profile = sliced('type', 'item.resolve()', {
    cond: to([`${H}Condition`], { min: 1, max: '1' }),
    obs: to([`${H}Observation`], { min: 1, max: '3' }),
  });

  it('each item is in the slice of the type it refers to', async () => {
    const r = await run(profile, [C('c'), O('o')], ['#c', '#o']);
    expect(r).toEqual({ issues: [], notChecked: [] });
  });

  it('the items of a slice are counted: too many of one, none of the other', async () => {
    const r = await run(profile, [C('c1'), C('c2')], ['#c1', '#c2']);
    expect(r.issues).toEqual(['fs902 entry cond got 2', 'fs902 entry obs got 0']);
    expect(r.notChecked).toEqual([]);
  });

  it('the maximum of a slice with several items', async () => {
    const all = ['o1', 'o2', 'o3', 'o4'];
    const r = await run(
      profile,
      [C('c'), ...all.map((id) => O(id))],
      ['#c', ...all.map((id) => `#${id}`)],
    );
    expect(r.issues).toEqual(['fs902 entry obs got 4']);
  });

  it('a target of a type no slice names: closed slicing says so', async () => {
    const r = await run(profile, [C('c'), O('o'), res('Patient', 'p')], ['#c', '#o', '#p']);
    expect(r.issues).toEqual(['fs901 entry.2']);
  });

  it('… and open slicing does not', async () => {
    const open = sliced(
      'type',
      'item.resolve()',
      { cond: to([`${H}Condition`], { min: 1 }), obs: to([`${H}Observation`], { min: 1 }) },
      'open',
    );
    const r = await run(open, [C('c'), O('o'), res('Patient', 'p')], ['#c', '#o', '#p']);
    expect(r).toEqual({ issues: [], notChecked: [] });
  });

  it('a reference to no contained resource leads to nothing: the item is in no slice', async () => {
    const r = await run(profile, [C('c'), O('o')], ['#c', '#o', '#nope']);
    expect(r.issues).toEqual(['fs901 entry.2']);
  });

  it('an item without a reference is in no slice', async () => {
    const r = await run(profile, [], [{ display: 'a condition' }, { display: 'an observation' }]);
    expect(r.issues).toEqual([
      'fs901 entry.0',
      'fs901 entry.1',
      'fs902 entry cond got 0',
      'fs902 entry obs got 0',
    ]);
  });

  it('an entry without the reference element is in no slice', async () => {
    const r = await run(profile, [C('c'), O('o')], ['#c', '#o'], { entries: [{ note: 'x' }] });
    expect(r.issues).toEqual(['fs901 entry.2']);
    expect(r.notChecked).toEqual([]);
  });

  it('a slice may allow several targets: the item is in it when it refers to one of them', async () => {
    const either = sliced('type', 'item.resolve()', {
      clinical: to([`${H}Condition`, `${H}Observation`], { max: '1' }),
      who: to([`${H}Patient`], { min: 1 }),
    });
    const r = await run(either, [C('c'), O('o')], ['#c', '#o']);
    expect(r.issues).toEqual(['fs902 entry clinical got 2', 'fs902 entry who got 0']);
  });

  it('the rules of the slice hold for its items only', async () => {
    const noted = sliced('type', 'item.resolve()', {
      cond: to([`${H}Condition`], {}, ['note']),
      obs: to([`${H}Observation`]),
    });
    const r = await run(noted, [C('c'), O('o')], ['#c', '#o']);
    expect(r.issues).toEqual(['fs301 entry.0.note']);
  });

  it('the element itself may be the reference: `resolve()`, `$this.resolve()`', async () => {
    for (const path of ['resolve()', '$this.resolve()']) {
      const direct = sliced(
        'type',
        path,
        {
          cond: self([{ code: 'Reference', targetProfile: [`${H}Condition`] }], { max: '1' }),
          obs: self([{ code: 'Reference', targetProfile: [`${H}Observation`] }], { min: 1 }),
        },
        'closed',
        'member',
      );
      const result = await validate(await context(direct), {
        resourceType: 'Box',
        meta: { profile: [P] },
        contained: [C('c1'), C('c2')],
        member: [{ reference: '#c1' }, { reference: '#c2' }],
      });
      expect(report(result).issues).toEqual(['fs902 member cond got 2', 'fs902 member obs got 0']);
    }
  });
});

describe('a target that is not at hand', () => {
  const profile = sliced('type', 'item.resolve()', {
    cond: to([`${H}Condition`], { min: 1, max: '1' }),
    obs: to([`${H}Observation`], { min: 1, max: '3' }),
  });

  it('nothing is said about the item: no closed-slicing error, no minimum; the result lists the slices', async () => {
    const r = await run(profile, [], ['Condition/1', 'Observation/2']);
    expect(r.issues).toEqual([]);
    expect(r.notChecked).toEqual(['entry cond x1', 'entry obs x1']);
  });

  it('listed once however many such items there are', async () => {
    const r = await run(profile, [], ['Condition/1', 'Condition/2', 'Observation/2']);
    expect(r.issues).toEqual([]);
    expect(r.notChecked).toEqual(['entry cond x1', 'entry obs x1']);
  });

  it('the items that were placed still count against the maximum', async () => {
    const r = await run(profile, [C('c1'), C('c2')], ['#c1', '#c2', 'Observation/2']);
    expect(r.issues).toEqual(['fs902 entry cond got 2']);
    expect(r.notChecked).toEqual(['entry cond x1', 'entry obs x1']);
  });

  it('… and an item that leads to nothing is still in no slice', async () => {
    const r = await run(profile, [C('c')], ['#c', 'Observation/2', '#nope']);
    expect(r.issues).toEqual(['fs901 entry.2']);
  });

  it('an entry of the Bundle being validated is at hand', async () => {
    const bundle = [
      { fullUrl: 'http://x.org/Condition/1', resource: C('1') },
      { fullUrl: 'http://x.org/Condition/2', resource: C('2') },
    ];
    const r = await run(profile, [], ['Condition/1', 'Condition/2'], { bundle });
    expect(r.issues).toEqual([
      'fs902 entry.0.resource.entry cond got 2',
      'fs902 entry.0.resource.entry obs got 0',
    ]);
    expect(r.notChecked).toEqual([]);
  });

  it('… a reference out of that Bundle is not', async () => {
    const bundle = [{ fullUrl: 'http://x.org/Condition/1', resource: C('1') }];
    const r = await run(profile, [], ['Condition/1', 'Observation/9'], { bundle });
    expect(r.issues).toEqual([]);
    expect(r.notChecked).toEqual(['entry cond x1', 'entry obs x1']);
  });
});

describe('slices by a profile of the target: `profile` + `item.resolve()`', () => {
  const profile = sliced(
    'profile',
    'item.resolve()',
    {
      active: to([`${T}ActiveCondition`], { min: 1, max: '1' }),
      obs: to([`${H}Observation`], { max: '1' }),
    },
    'open',
  );

  it('the item is in the slice when the target conforms to the profile', async () => {
    const r = await run(profile, [C('c', { active: true })], ['#c']);
    expect(r).toEqual({ issues: [], notChecked: [] });
  });

  it('a target that does not conform is outside: the slice is short of its minimum', async () => {
    const r = await run(profile, [C('c')], ['#c']);
    expect(r.issues).toEqual(['fs902 entry active got 0']);
  });

  it('what the trial against the profile finds is not reported', async () => {
    const r = await run(profile, [C('c1', { active: true }), C('c2')], ['#c1', '#c2']);
    expect(r.issues).toEqual([]);
  });

  it('two that conform are two items of the slice', async () => {
    const both = [C('c1', { active: true }), C('c2', { active: false })];
    const r = await run(profile, both, ['#c1', '#c2']);
    expect(r.issues).toEqual(['fs902 entry active got 2']);
  });

  it('a slice that names a resource type and no profile is recognised by the type', async () => {
    const r = await run(
      profile,
      [C('c', { active: true }), O('o1'), O('o2')],
      ['#c', '#o1', '#o2'],
    );
    expect(r.issues).toEqual(['fs902 entry obs got 2']);
  });

  it('… whatever else is wrong with the target: no trial against the type', async () => {
    const data = [C('c', { active: true }), O('o1', { bogus: 1 }), O('o2', { bogus: 1 })];
    const r = await run(profile, data, ['#c', '#o1', '#o2']);
    expect(r.issues).toEqual([
      'fs201 contained.1.bogus got "bogus"',
      'fs201 contained.2.bogus got "bogus"',
      'fs902 entry obs got 2',
    ]);
  });

  it('a target elsewhere: the slices it may be in are not checked', async () => {
    const r = await run(profile, [], ['Condition/1']);
    expect(r.issues).toEqual([]);
    expect(r.notChecked).toEqual(['entry active x1', 'entry obs x1']);
  });

  it('the target is judged where it was found: its own fragments are those of its container', async () => {
    const about = sliced(
      'profile',
      'item.resolve()',
      { about: to([`${T}AboutActive`], { min: 1, max: '1' }) },
      'open',
    );
    const data = (active: boolean) => [
      C('c', { about: { reference: '#o' } }),
      O('o', active ? { active: true } : {}),
    ];
    expect((await run(about, data(true), ['#c'])).issues).toEqual([]);
    expect((await run(about, data(false), ['#c'])).issues).toEqual(['fs902 entry about got 0']);
  });
});

describe('two versions of one profile url are two profiles', () => {
  const SAME = `${T}Same`;
  const versions = [
    sd(
      { type: 'Condition', url: SAME, base: 'Condition', version: '1.0.0' },
      { 'Condition.active': { min: 1 } },
    ),
    sd(
      { type: 'Condition', url: SAME, base: 'Condition', version: '2.0.0' },
      { 'Condition.code': { min: 1 } },
    ),
  ];
  const one = to([`${SAME}|1.0.0`], { min: 1, max: '1' });
  const two = to([`${SAME}|2.0.0`], { min: 1, max: '1' });
  const check = async (slices: Record<string, Slice>) => {
    const rows = sliced('profile', 'item.resolve()', slices, 'open');
    const ctx = await testContext(
      [...DEFINITIONS, ...versions, sd({ type: 'Box', url: P, base: 'Box' }, rows)],
      { fhirpath: false },
    );
    const box = {
      resourceType: 'Box',
      meta: { profile: [P] },
      contained: [C('c', { code: 'a' })],
      entry: [{ item: { reference: '#c' } }],
    };
    return report(await validate(ctx, box)).issues;
  };

  it('the verdict of one version is not the verdict of the other, in either order', async () => {
    // The target states `code` and not `active`: it conforms to 2.0.0 only.
    expect(await check({ one })).toEqual(['fs902 entry one got 0']);
    expect(await check({ two })).toEqual([]);
    expect(await check({ one, two })).toEqual(['fs902 entry one got 0']);
    expect(await check({ two, one })).toEqual(['fs902 entry one got 0']);
  });
});

describe('slices by a value of the target: `value` / `pattern` + `item.resolve().code`', () => {
  const byCode = (by: string, path: string) =>
    sliced(
      by,
      path,
      { a: to([`${T}CodedA`], { min: 1 }), b: to([`${T}CodedB`], { min: 1, max: '1' }) },
      'open',
    );

  it('the value is the one the target profile of the slice fixes', async () => {
    const r = await run(
      byCode('value', 'item.resolve().code'),
      [O('x', { code: 'A' }), O('y', { code: 'B' })],
      ['#x', '#y'],
    );
    expect(r).toEqual({ issues: [], notChecked: [] });
  });

  it('no target with the value of a slice: the slice is missing', async () => {
    const data = [O('x', { code: 'B' }), O('y', { code: 'B' }), O('z', { code: 'other' })];
    const r = await run(byCode('value', 'item.resolve().code'), data, ['#x', '#y', '#z']);
    expect(r.issues).toEqual(['fs902 entry a got 0', 'fs902 entry b got 2']);
  });

  it('a pattern is matched as a pattern', async () => {
    const data = [
      O('x', { tag: { system: 'http://s', code: 'A', display: 'more' } }),
      O('y', { tag: { system: 'http://other', code: 'B' } }),
    ];
    const r = await run(byCode('pattern', 'item.resolve().tag'), data, ['#x', '#y']);
    expect(r.issues).toEqual(['fs902 entry b got 0']);
  });

  // Java 7.0.10 does the same: "Invalid Resource target type. Found Observation, but
  // expected one of ([Basic])" on the item, and the slice is filled.
  it('a target of another type that holds the value is in the slice — and is the wrong target', async () => {
    const r = await run(byCode('value', 'item.resolve().code'), [C('c', { code: 'A' })], ['#c']);
    expect(r.issues).toEqual([
      'fs1001 entry.0.item.reference got "Condition"',
      'fs902 entry b got 0',
    ]);
  });

  it('a target elsewhere leaves the item unplaced', async () => {
    const r = await run(
      byCode('value', 'item.resolve().code'),
      [O('x', { code: 'A' })],
      ['#x', 'Observation/7'],
    );
    expect(r.issues).toEqual([]);
    expect(r.notChecked).toEqual(['entry a x1', 'entry b x1']);
  });
});

describe('a slice that cannot be told apart stays not checked', () => {
  const cases: Array<[string, SdRows, string[]]> = [
    [
      'the target is any resource',
      sliced('type', 'item.resolve()', { any: to([`${H}Resource`], { min: 1 }) }),
      [],
    ],
    [
      'the schema of the target is not loaded',
      sliced('type', 'item.resolve()', { cond: to([`${H}Condition`], { min: 1 }) }),
      [`${H}Condition`],
    ],
    [
      'one of the targets is not loaded',
      sliced('type', 'item.resolve()', {
        cond: to([`${H}Condition`, `${H}Observation`], { min: 1 }),
      }),
      [`${H}Condition`],
    ],
    [
      'the target is not a resource',
      sliced('type', 'item.resolve()', { cond: to([`${H}Reference`], { min: 1 }) }),
      [],
    ],
    [
      'by value, on an element that holds a resource',
      sliced(
        'value',
        '$this',
        { cond: self([{ code: 'Condition' }], { min: 1 }) },
        'open',
        'contained',
      ),
      [],
    ],
    [
      'the slice names no target',
      sliced('type', 'item.resolve()', { cond: to([], { min: 1 }) }),
      [],
    ],
    [
      'the target profile fixes no value at the path',
      sliced('value', 'item.resolve().code', { cond: to([`${T}ActiveCondition`], { min: 1 }) }),
      [],
    ],
    [
      'the path goes on through another function',
      sliced('type', 'item.resolve().ofType(Condition)', {
        cond: to([`${H}Condition`], { min: 1 }),
      }),
      [],
    ],
    [
      'by type, with a path beyond the resource',
      sliced('type', 'item.resolve().code', { cond: to([`${H}Condition`], { min: 1 }) }),
      [],
    ],
    [
      'by value, without a path beyond the resource',
      sliced('value', 'item.resolve()', { cond: to([`${T}CodedA`], { min: 1 }) }),
      [],
    ],
  ];
  for (const [name, profile, drop] of cases) {
    it(name, async () => {
      const r = await run(profile, [res('Patient', 'p')], ['#p'], { drop });
      expect(r.issues).toEqual([]);
      expect(r.notChecked).toHaveLength(1);
    });
  }

  it('two slices of one type are not told apart by the type', async () => {
    const twice = sliced('type', 'item.resolve()', {
      one: to([`${H}Condition`], { min: 1 }),
      two: to([`${H}Condition`], { min: 1 }),
    });
    const r = await run(twice, [res('Patient', 'p')], ['#p']);
    expect(r.issues).toEqual([]);
    expect(r.notChecked).toEqual(['entry one x1', 'entry two x1']);
  });
});

describe('settings', () => {
  const profile = sliced('type', 'item.resolve()', {
    cond: to([`${H}Condition`], { min: 1, max: '1' }),
    obs: to([`${H}Observation`], { min: 1 }),
  });

  it('a skipped slice is not reported', async () => {
    const settings: ValidateSettings = {
      skip: [{ rule: 'slicing', schema: P, path: 'entry', key: 'obs' }],
    };
    const r = await run(profile, [C('c1'), C('c2')], ['#c1', '#c2'], { settings });
    expect(r.issues).toEqual(['fs902 entry cond got 2']);
  });

  it('… and a lowered one is a warning', async () => {
    const settings: ValidateSettings = {
      severity: [{ rule: 'slicing', schema: P, path: 'entry', key: 'obs', level: 'warning' }],
    };
    const result = await validate(await context(profile, { settings }), {
      resourceType: 'Box',
      meta: { profile: [P] },
      contained: [C('c')],
      entry: [{ item: { reference: '#c' } }],
    });
    expect(result.valid).toBe(true);
    expect(result.issues.map((i) => `${i.code}/${i.severity}`)).toEqual(['fs902/warning']);
  });
});
