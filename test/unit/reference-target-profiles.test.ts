import { describe, expect, it } from 'bun:test';
import {
  type Context,
  type FHIRPathEvaluator,
  type ReferenceAnswer,
  type ReferenceResolver,
  resolveDeferred,
  type StructureDefinition,
  type ValidateSettings,
  validate,
} from '../../src/index';
import type { FHIRSchema } from '../../src/converter/types';
import { CORE, packageAvailable, packageContext, sd, testContext } from '../support/sd';

// A reference whose element allows the type of the target only through profiles
// (`us-core-patient`, not `Patient`): the target has to conform to one of them.
//  - The target is part of what is validated (contained, an entry of the same Bundle):
//    it is validated against the profiles, whatever it claims in `meta.profile` — what
//    the Java validator does ("Unable to find a profile match for … among choices").
//  - The target is elsewhere: the check is deferred with the profiles required, and a
//    resolver that says what the target claims gets it answered.
// DESIGN.md §5.10, docs/deferred-checks.md.

const U = 'http://example.org/StructureDefinition/';
// The types are found by their name (`resourceType`, contained, entries): core urls.
const THING = `${CORE}Thing`;
const NAMED = `${U}named-thing`;
const LINKED = `${U}linked-thing`;
type DefinitionResolver = Context['fhirschema']['resolve'];
const t = (code: string, max = '1') => ({ type: [{ code }], max });
const to = (...profiles: string[]) => ({
  type: [{ code: 'Reference', targetProfile: profiles }],
  max: '1',
});

const DEFINITIONS: StructureDefinition[] = [
  sd(
    { type: 'Resource', abstract: true },
    {
      'Resource.id': t('id'),
      'Resource.meta': { max: '1' },
      'Resource.meta.profile': t('canonical', '*'),
    },
  ),
  sd(
    { type: 'Thing', base: 'Resource' },
    {
      'Thing.name': t('string'),
      // only through a profile
      'Thing.owner': to(NAMED),
      'Thing.also': to(NAMED),
      // the type itself
      'Thing.any': to(THING),
      // a profile of this type, or another type
      'Thing.either': to(NAMED, `${CORE}Other`),
      // the schema of one target is not loaded
      'Thing.lost': to(NAMED, `${U}not-loaded`),
      'Thing.loose': to(THING),
      // one of two profiles
      'Thing.pick': to(NAMED, LINKED),
      // a version of the profile
      'Thing.pinned': to(`${NAMED}|1.0.0`),
      // a profile with a rule, or one with none
      'Thing.second': to(NAMED, `${U}tight-thing`),
      // narrowed by the profile LINKED to a Thing of that profile
      'Thing.partner': to(THING),
      'Thing.contained': t('Resource', '*'),
    },
  ),
  sd({ type: 'Other', base: 'Resource' }),
  sd({ type: 'Reference', kind: 'complex-type' }, { 'Reference.reference': t('string') }),
  sd(
    { type: 'Bundle', base: 'Resource' },
    {
      'Bundle.entry': { max: '*' },
      'Bundle.entry.fullUrl': t('uri'),
      'Bundle.entry.resource': t('Resource'),
    },
  ),
  // a Thing with a name
  sd({ type: 'Thing', url: NAMED, base: THING, version: '1.0.0' }, {
    Thing: {
      constraint: [
        { key: 'named-1', expression: 'name.exists()', human: 'named', severity: 'error' },
      ],
    },
    'Thing.name': { min: 1 },
  } as never),
  // derived from it
  sd({ type: 'Thing', url: `${U}very-named-thing`, base: NAMED }),
  // narrows `loose` of the base: its list is a rule of its own
  sd({ type: 'Thing', url: `${U}tight-thing`, base: THING }, { 'Thing.loose': to(NAMED) }),
  // profiles of Thing that are not based on NAMED: their bases are all here
  sd({ type: 'Thing', url: `${U}other-profile`, base: THING }),
  sd({ type: 'Thing', url: `${U}unrelated`, base: THING }),
  // its base is not loaded; two whose bases go in a circle
  sd({ type: 'Thing', url: `${U}cut`, base: `${U}cut-base` }),
  sd({ type: 'Thing', url: `${U}loop-a`, base: `${U}loop-b` }),
  sd({ type: 'Thing', url: `${U}loop-b`, base: `${U}loop-a` }),
  // a Thing with a name whose owner is such a Thing too
  sd(
    { type: 'Thing', url: LINKED, base: THING },
    { 'Thing.name': { min: 1 }, 'Thing.partner': to(LINKED) },
  ),
];

interface CheckOptions {
  referenceResolver?: ReferenceResolver;
  fhirpath?: FHIRPathEvaluator | false;
}
const context = (options: CheckOptions = {}, settings?: ValidateSettings, without: string[] = []) =>
  testContext(
    DEFINITIONS.filter((d) => !without.includes(d.url)),
    { fhirpath: false, ...options, ...(settings ? { settings } : {}) },
  );
// Validated, and the deferred checks answered when a resolver is given.
const check = async (data: unknown, options: CheckOptions = {}, settings?: ValidateSettings) => {
  const ctx = await context(options, settings);
  const result = await validate(ctx, data);
  return options.referenceResolver ? resolveDeferred(ctx, result) : result;
};
const brief = (r: { issues: Array<Record<string, unknown>> }) =>
  r.issues.map(
    (i) =>
      `${i.code} ${i.severity} ${(i.path as unknown[]).join('.')} expected ${JSON.stringify(i.expected)} got ${JSON.stringify(i.got)}`,
  );
const refs = (r: { deferred?: Array<Record<string, unknown>> }) =>
  (r.deferred ?? [])
    .filter((d) => d.type === 'reference')
    .map((d) => `${d.reference} ${JSON.stringify(d.targetProfiles ?? null)}`);
const short = (s: string) => s.replaceAll(U, '…/');
const notChecked = (r: { notChecked?: Array<Record<string, unknown>> }) =>
  (r.notChecked ?? []).map((n) => short(`${n.rule} ${n.path} x${n.count}: ${n.reason}`));
const NOT_KNOWN = 'whether the target has a required profile is not known';

const thing = (more: Record<string, unknown> = {}) => ({ resourceType: 'Thing', ...more });
const ref = (reference: string) => ({ reference });
const bundle = (...entries: Array<[string, unknown]>) => ({
  resourceType: 'Bundle',
  entry: entries.map(([fullUrl, r]) => ({ fullUrl, resource: r })),
});
const FAILS = (path: string, reference: string) =>
  `fs1007 error ${path} expected ["…/named-thing"] got "${reference}"`;

describe('a contained target', () => {
  const holder = (target: unknown, element = 'owner') =>
    thing({ [element]: ref('#t'), contained: [target] });

  it('conforms to the profile: nothing', async () => {
    const r = await check(holder(thing({ id: 't', name: 'A' })));
    expect(brief(r)).toEqual([]);
    expect(refs(r)).toEqual([]);
  });

  it('does not conform: an error on the reference', async () => {
    const r = await check(holder(thing({ id: 't' })));
    expect(brief(r).map(short)).toEqual([FAILS('owner.reference', '#t')]);
    expect(r.issues[0]?.rule).toEqual({ rule: 'reference', schema: THING, path: 'owner' });
  });

  it('what it claims in meta.profile is not what is asked', async () => {
    // Conforms and claims another profile only.
    const other = thing({ id: 't', name: 'A', meta: { profile: [`${U}tight-thing`] } });
    expect(brief(await check(holder(other)))).toEqual([]);
    // Claims and does not conform: the claim is an error of the target, and the reference
    // is an error too.
    const claims = thing({ id: 't', meta: { profile: [NAMED] } });
    expect(brief(await check(holder(claims))).map(short)).toEqual([
      FAILS('owner.reference', '#t'),
      'fs301 error contained.0.name expected "name" got undefined',
    ]);
  });

  it('the element allows the type itself: any resource of the type will do', async () => {
    expect(brief(await check(holder(thing({ id: 't' }), 'any')))).toEqual([]);
  });

  it('the type is that of the target, not of the text of the reference', async () => {
    const r = await check(holder({ resourceType: 'Other', id: 't' }));
    expect(brief(r)).toEqual(['fs1001 error owner.reference expected ["Thing"] got "Other"']);
  });

  it('a profile of the type or another type: another type passes, the type needs the profile', async () => {
    expect(brief(await check(holder({ resourceType: 'Other', id: 't' }, 'either')))).toEqual([]);
    expect(brief(await check(holder(thing({ id: 't' }), 'either'))).map(short)).toEqual([
      FAILS('either.reference', '#t'),
    ]);
  });

  it('a target of the list has no schema: fs1006 — it may conform to that one', async () => {
    expect(brief(await check(holder(thing({ id: 't', name: 'A' }), 'lost')))).toEqual([]);
    expect(brief(await check(holder(thing({ id: 't' }), 'lost'))).map(short)).toEqual([
      'fs1006 error lost.reference expected ["…/not-loaded"] got "Thing"',
    ]);
  });

  it('a contained resource refers to its sibling: found in the resource that holds both', async () => {
    const data = (target: unknown) =>
      thing({ contained: [thing({ id: 'a', name: 'A', owner: ref('#t') }), target] });
    expect(brief(await check(data(thing({ id: 't', name: 'T' }))))).toEqual([]);
    expect(brief(await check(data(thing({ id: 't' })))).map(short)).toEqual([
      FAILS('contained.0.owner.reference', '#t'),
    ]);
  });

  it('referred to twice and not conforming: an error on each reference', async () => {
    const r = await check(
      thing({ owner: ref('#t'), also: ref('#t'), contained: [thing({ id: 't' })] }),
    );
    expect(brief(r).map(short)).toEqual([
      FAILS('owner.reference', '#t'),
      FAILS('also.reference', '#t'),
    ]);
  });

  it('one profile of the list is enough — whichever', async () => {
    // No name: not a `named-thing`, but a `tight-thing` (which asks nothing of it).
    expect(brief(await check(holder(thing({ id: 't' }), 'second')))).toEqual([]);
  });

  it('the error names the profiles as the list writes them', async () => {
    expect(brief(await check(holder(thing({ id: 't' }), 'pinned'))).map(short)).toEqual([
      'fs1007 error pinned.reference expected ["…/named-thing|1.0.0"] got "#t"',
    ]);
  });

  it('no contained resource with that id: nothing is validated', async () => {
    const r = await check(thing({ owner: ref('#nope'), contained: [thing({ id: 't' })] }));
    expect(brief(r)).toEqual([]);
  });

  it('the invariants of the profile count when a FHIRPath engine is given', async () => {
    const calls: string[] = [];
    const fhirpath = {
      evaluate(expression: string, root: unknown) {
        calls.push(expression);
        return [typeof (root as { name?: unknown }).name === 'string'];
      },
    };
    // `name` is there but is not a string: required passes, the invariant does not.
    const bad = holder({ resourceType: 'Thing', id: 't', name: 5 });
    const r = await check(bad, { fhirpath });
    expect(brief(r).map(short)).toContain(FAILS('owner.reference', '#t'));
    expect(calls).toEqual(['name.exists()']);
  });
});

describe('an entry of the same Bundle', () => {
  const pair = (reference: string, fullUrl: string, target: unknown) =>
    bundle(['http://e.org/Thing/a', thing({ id: 'a', owner: ref(reference) })], [fullUrl, target]);

  for (const [how, reference, fullUrl] of [
    ['Type/id', 'Thing/t', 'http://e.org/Thing/t'],
    ['its fullUrl', 'http://e.org/Thing/t', 'http://e.org/Thing/t'],
    ['a urn:uuid fullUrl', 'urn:uuid:2222', 'urn:uuid:2222'],
  ] as const) {
    it(`found by ${how}: validated against the profile`, async () => {
      const good = await check(pair(reference, fullUrl, thing({ id: 't', name: 'A' })));
      expect({ issues: brief(good), deferred: refs(good) }).toEqual({ issues: [], deferred: [] });
      const bad = await check(pair(reference, fullUrl, thing({ id: 't' })));
      expect(brief(bad).map(short)).toEqual([FAILS('entry.0.resource.owner.reference', reference)]);
      expect(refs(bad)).toEqual([]);
    });
  }

  // FHIR, "Resolving references in Bundles": a relative reference is made absolute with
  // the base of the fullUrl of the entry it is written in, and an entry is found by its
  // fullUrl only. Each case below is the verdict of the Java validator as well.
  describe('which entry a relative reference means', () => {
    const from = (
      holderUrl: string | undefined,
      targetUrl: string | undefined,
      target: unknown,
    ) => ({
      resourceType: 'Bundle',
      entry: [
        {
          ...(holderUrl ? { fullUrl: holderUrl } : {}),
          resource: thing({ id: 'a', owner: ref('Thing/t') }),
        },
        { ...(targetUrl ? { fullUrl: targetUrl } : {}), resource: target },
      ],
    });
    const bare = thing({ id: 't' });
    // The target is not in the Bundle: the reference is left to the caller. An entry of
    // that type and id under a fullUrl the reference does not reach is worth a warning
    // (fs1005, test/unit/bundle-references.test.ts).
    const ELSEWHERE = (meant: string | undefined) => ({
      issues: [
        `fs1005 warning entry.0.resource.owner.reference expected ${JSON.stringify(meant)} got "Thing/t"`,
      ],
      deferred: ['Thing/t [["…/named-thing"]]'],
    });
    const outcome = async (data: unknown) => {
      const r = await check(data);
      return { issues: brief(r).map(short), deferred: refs(r).map(short) };
    };

    it('the entry under the same base', async () => {
      expect(
        await outcome(from('http://e.org/fhir/Thing/a', 'http://e.org/fhir/Thing/t', bare)),
      ).toEqual({
        issues: [FAILS('entry.0.resource.owner.reference', 'Thing/t')],
        deferred: [],
      });
    });

    it('the base is that of the fullUrl, whatever the id of the resource', async () => {
      // The fullUrl names another id than the resource has: that is fs1008, by itself.
      expect(
        (await outcome(from('http://e.org/fhir/Thing/zzz', 'http://e.org/fhir/Thing/t', bare)))
          .issues,
      ).toEqual([
        'fs1008 error entry.0.fullUrl expected "Thing/a" got "http://e.org/fhir/Thing/zzz"',
        FAILS('entry.0.resource.owner.reference', 'Thing/t'),
      ]);
    });

    it('an entry under another base is another resource: the target is elsewhere', async () => {
      expect(
        await outcome(from('http://e.org/fhir/Thing/a', 'http://b.org/fhir/Thing/t', bare)),
      ).toEqual(ELSEWHERE('http://e.org/fhir/Thing/t'));
    });

    it('written in an entry with a urn fullUrl, or with none: it means nothing in the Bundle', async () => {
      expect(await outcome(from('urn:uuid:1111', 'urn:uuid:2222', bare))).toEqual(
        ELSEWHERE(undefined),
      );
      expect(await outcome(from(undefined, 'http://e.org/fhir/Thing/t', bare))).toEqual(
        ELSEWHERE(undefined),
      );
    });

    it('a target entry without a fullUrl is not found', async () => {
      expect(await outcome(from('http://e.org/fhir/Thing/a', undefined, bare))).toEqual(
        ELSEWHERE('http://e.org/fhir/Thing/t'),
      );
    });

    it('a reference with a version is not the fullUrl of the entry', async () => {
      const data = from('http://e.org/fhir/Thing/a', 'http://e.org/fhir/Thing/t', bare);
      (data.entry[0]?.resource as { owner: unknown }).owner = ref('Thing/t/_history/1');
      expect((await outcome(data)).deferred).toEqual(['Thing/t/_history/1 [["…/named-thing"]]']);
    });

    it('written in a contained resource: the base is that of the entry that contains it', async () => {
      const data = {
        resourceType: 'Bundle',
        entry: [
          {
            fullUrl: 'http://e.org/fhir/Thing/a',
            resource: thing({ id: 'a', contained: [thing({ id: 'c', owner: ref('Thing/t') })] }),
          },
          { fullUrl: 'http://e.org/fhir/Thing/t', resource: bare },
        ],
      };
      expect(await outcome(data)).toEqual({
        issues: [FAILS('entry.0.resource.contained.0.owner.reference', 'Thing/t')],
        deferred: [],
      });
    });

    it('the entry found is the target, whatever it holds: another type is a type error', async () => {
      const r = await outcome(
        from('http://e.org/fhir/Thing/a', 'http://e.org/fhir/Thing/t', {
          resourceType: 'Other',
          id: 't',
        }),
      );
      // An Other under the address of a Thing is fs1008 as well.
      expect(r).toEqual({
        issues: [
          'fs1008 error entry.1.fullUrl expected "Other/t" got "http://e.org/fhir/Thing/t"',
          'fs1001 error entry.0.resource.owner.reference expected ["Thing"] got "Other"',
        ],
        deferred: [],
      });
    });
  });

  it('an entry of another type: the type error, from the entry itself', async () => {
    const r = await check(pair('urn:uuid:2222', 'urn:uuid:2222', { resourceType: 'Other' }));
    expect(brief(r)).toEqual([
      'fs1001 error entry.0.resource.owner.reference expected ["Thing"] got "Other"',
    ]);
  });

  it('a contained resource of an entry is found from that entry', async () => {
    const r = await check(
      bundle([
        'http://e.org/Thing/a',
        thing({ id: 'a', owner: ref('#t'), contained: [thing({ id: 't' })] }),
      ]),
    );
    expect(brief(r).map(short)).toEqual([FAILS('entry.0.resource.owner.reference', '#t')]);
  });

  it('two resources that require each other: the validation ends', async () => {
    const linked = (id: string, partner: string, name?: string) =>
      thing({ id, ...(name ? { name } : {}), meta: { profile: [LINKED] }, partner: ref(partner) });
    const good = await check(
      bundle(
        ['http://e.org/Thing/a', linked('a', 'Thing/b', 'A')],
        ['http://e.org/Thing/b', linked('b', 'Thing/a', 'B')],
      ),
    );
    expect(brief(good)).toEqual([]);
    const bad = await check(
      bundle(
        ['http://e.org/Thing/a', linked('a', 'Thing/b', 'A')],
        ['http://e.org/Thing/b', linked('b', 'Thing/a')],
      ),
    );
    expect(brief(bad).map(short)).toEqual([
      'fs1007 error entry.0.resource.partner.reference expected ["…/linked-thing"] got "Thing/b"',
      'fs301 error entry.1.resource.name expected "name" got undefined',
    ]);
  });

  it('a target referred to twice is validated against the profile once', async () => {
    const calls: unknown[] = [];
    const fhirpath = {
      evaluate(_expression: string, root: unknown) {
        calls.push((root as { id?: unknown }).id);
        return [true];
      },
    };
    await check(
      bundle(
        ['http://e.org/Thing/a', thing({ id: 'a', owner: ref('Thing/t'), also: ref('Thing/t') })],
        ['http://e.org/Thing/b', thing({ id: 'b', owner: ref('Thing/t') })],
        ['http://e.org/Thing/t', thing({ id: 't', name: 'A' })],
      ),
      { fhirpath },
    );
    expect(calls).toEqual(['t']);
  });
});

describe('each list of targets is a rule of its own', () => {
  const data = (target: unknown) =>
    thing({
      meta: { profile: [`${U}tight-thing`] },
      loose: ref('#t'),
      contained: [target],
    });

  it('the base allows the type, the profile only a profile of it: the profile decides', async () => {
    expect(brief(await check(data(thing({ id: 't', name: 'A' }))))).toEqual([]);
    const r = await check(data(thing({ id: 't' })));
    expect(brief(r).map(short)).toEqual([FAILS('loose.reference', '#t')]);
    expect(r.issues[0]?.rule).toEqual({
      rule: 'reference',
      schema: `${U}tight-thing`,
      path: 'loose',
    });
  });

  it('skip and severity address it like any reference rule', async () => {
    const rule = { rule: 'reference', schema: `${U}tight-thing`, path: 'loose' } as const;
    const bad = data(thing({ id: 't' }));
    expect(brief(await check(bad, {}, { skip: [rule] }))).toEqual([]);
    const lowered = await check(bad, {}, { severity: [{ ...rule, level: 'warning' }] });
    expect(brief(lowered).map(short)).toEqual([
      'fs1007 warning loose.reference expected ["…/named-thing"] got "#t"',
    ]);
    expect(lowered.valid).toBe(true);
  });
});

describe('a target that is elsewhere: deferred with the profiles required of it', () => {
  const data = thing({ owner: ref('Thing/1'), any: ref('Thing/2'), either: ref('Other/3') });

  it('the check says which profiles; none when the type itself is allowed', async () => {
    const r = await check(data);
    expect(brief(r)).toEqual([]);
    expect(refs(r).map(short)).toEqual([
      'Thing/1 [["…/named-thing"]]',
      'Thing/2 null',
      'Other/3 null',
    ]);
  });

  it('a list with a target that has no schema is not required', async () => {
    expect(refs(await check(thing({ lost: ref('Thing/1') })))).toEqual(['Thing/1 null']);
  });

  it('two lists: one entry per list, and the target needs a profile of each', async () => {
    const r = await check(
      thing({
        meta: { profile: [`${U}tight-thing`] },
        loose: ref('Thing/1'),
        owner: ref('Thing/1'),
      }),
    );
    expect(refs(r).map(short)).toEqual([
      'Thing/1 [["…/named-thing"]]',
      'Thing/1 [["…/named-thing"]]',
    ]);
  });

  const answered = (answer: ReferenceAnswer) =>
    check(data, { referenceResolver: { resolve: () => answer } });

  it('a resolver that says what the target claims: the profile is checked', async () => {
    expect(brief(await answered({ verdict: 'resolved', profiles: [NAMED] }))).toEqual([]);
    expect(brief(await answered({ verdict: 'resolved', profiles: [] })).map(short)).toEqual([
      'fs1007 error owner.reference expected ["…/named-thing"] got "Thing/1"',
    ]);
    expect(
      brief(await answered({ verdict: 'resolved', profiles: [`${U}other-profile`] })).map(short),
    ).toEqual(['fs1007 error owner.reference expected ["…/named-thing"] got "Thing/1"']);
  });

  it('a profile derived from the required one has it', async () => {
    const derived = { verdict: 'resolved', profiles: [`${U}very-named-thing`] } as const;
    const r = await answered(derived);
    expect({ issues: brief(r), notChecked: notChecked(r) }).toEqual({ issues: [], notChecked: [] });
  });

  // "Not based on it" is told only by bases walked to the one that has no base. Anything
  // else is not a finding against the target: the check is listed as not made, with why.
  it('a claimed profile whose bases cannot be walked to the end is not judged', async () => {
    const claimed = async (...profiles: string[]) => {
      const r = await answered({ verdict: 'resolved', profiles: profiles.map((p) => U + p) });
      return { issues: brief(r).map(short), notChecked: notChecked(r), valid: r.valid };
    };
    expect(await claimed('nowhere')).toEqual({
      issues: [],
      notChecked: [`reference owner x1: ${NOT_KNOWN}: the profile …/nowhere is not found`],
      valid: true,
    });
    expect(await claimed('cut')).toEqual({
      issues: [],
      notChecked: [
        `reference owner x1: ${NOT_KNOWN}: the base …/cut-base of the profile …/cut is not found`,
      ],
      valid: true,
    });
    expect(await claimed('loop-a')).toEqual({
      issues: [],
      notChecked: [
        `reference owner x1: ${NOT_KNOWN}: the bases of the profile …/loop-a go in a circle`,
      ],
      valid: true,
    });
    // One that is told (not based on it) beside one that is not: still not known — the
    // reason is that of the first that could not be told.
    expect(await claimed('unrelated', 'cut', 'nowhere')).toEqual({
      issues: [],
      notChecked: [
        `reference owner x1: ${NOT_KNOWN}: the base …/cut-base of the profile …/cut is not found`,
      ],
      valid: true,
    });
    // One that has it settles it, whatever the others are.
    expect(await claimed('cut', 'very-named-thing')).toEqual({
      issues: [],
      notChecked: [],
      valid: true,
    });
    // Told for every claimed profile: the finding.
    expect(await claimed('unrelated', 'other-profile')).toEqual({
      issues: ['fs1007 error owner.reference expected ["…/named-thing"] got "Thing/1"'],
      notChecked: [],
      valid: false,
    });
  });

  it('a version on one side only means any version; on both — that one', async () => {
    expect(brief(await answered({ verdict: 'resolved', profiles: [`${NAMED}|2.0.0`] }))).toEqual(
      [],
    );
    const pinned = (claimed: string) =>
      check(thing({ pinned: ref('Thing/1') }), {
        referenceResolver: { resolve: () => ({ verdict: 'resolved', profiles: [claimed] }) },
      });
    expect(refs(await check(thing({ pinned: ref('Thing/1') }))).map(short)).toEqual([
      'Thing/1 [["…/named-thing|1.0.0"]]',
    ]);
    expect(brief(await pinned(NAMED))).toEqual([]);
    expect(brief(await pinned(`${NAMED}|1.0.0`))).toEqual([]);
    // Another version is not the required one itself. Whether it is based on it is told by
    // its bases — and 2.0.0 has no definition here: not known, not a finding.
    const other = await pinned(`${NAMED}|2.0.0`);
    expect({ issues: brief(other), notChecked: notChecked(other) }).toEqual({
      issues: [],
      notChecked: [
        `reference pinned x1: ${NOT_KNOWN}: the profile …/named-thing|2.0.0 is not found`,
      ],
    });
  });

  it('one profile of the list is enough', async () => {
    const pick = (...claimed: string[]) =>
      check(thing({ pick: ref('Thing/1') }), {
        referenceResolver: { resolve: () => ({ verdict: 'resolved', profiles: claimed }) },
      });
    expect(brief(await pick(LINKED))).toEqual([]);
    expect(brief(await pick(NAMED, `${U}unrelated`))).toEqual([]);
    expect(brief(await pick(`${U}unrelated`)).map(short)).toEqual([
      'fs1007 error pick.reference expected ["…/named-thing","…/linked-thing"] got "Thing/1"',
    ]);
  });

  it('a resolver that answers with a verdict only: the profile is not checked', async () => {
    const r = await answered('resolved');
    expect({ issues: brief(r), deferred: refs(r) }).toEqual({ issues: [], deferred: [] });
    expect(brief(await answered({ verdict: 'resolved' }))).toEqual([]);
  });

  it('not found: the warning only', async () => {
    const r = await answered({ verdict: 'unresolved', profiles: [] });
    expect(brief(r).map((line) => line.split(' expected')[0])).toEqual([
      'fs1002 warning owner.reference',
      'fs1002 warning any.reference',
      'fs1002 warning either.reference',
    ]);
  });

  it('`unknown` says nothing', async () => {
    expect(brief(await answered({ verdict: 'unknown', profiles: [] }))).toEqual([]);
  });

  it('the level of `severity` travels with the check', async () => {
    const r = await check(
      data,
      { referenceResolver: { resolve: () => ({ verdict: 'resolved', profiles: [] }) } },
      { severity: [{ rule: 'reference', schema: THING, path: 'owner', level: 'information' }] },
    );
    expect(brief(r).map((line) => line.split(' expected')[0])).toEqual([
      'fs1007 information owner.reference',
    ]);
  });
});

describe('resolveDeferred: the same answers, later', () => {
  const data = thing({ owner: ref('Thing/1') });
  const claims = (...claimed: string[]) => ({
    referenceResolver: { resolve: () => ({ verdict: 'resolved' as const, profiles: claimed }) },
  });
  // Answered later, with the engines of a context; `resolve` stands in for its definitions.
  const later = async (
    result: Awaited<ReturnType<typeof check>>,
    engines: CheckOptions,
    resolve?: DefinitionResolver,
  ) => {
    const ctx = await context(engines);
    return resolveDeferred(resolve ? { ...ctx, fhirschema: { resolve } } : ctx, result);
  };

  it('the profile is checked', async () => {
    const result = await check(data);
    const bad = await later(result, claims());
    expect(brief(bad).map(short)).toEqual([
      'fs1007 error owner.reference expected ["…/named-thing"] got "Thing/1"',
    ]);
    expect(bad.valid).toBe(false);
    expect(brief(await later(result, claims(NAMED)))).toEqual([]);
  });

  it('a derived profile needs the schema registry: the definitions of the context', async () => {
    const result = await check(data);
    const derived = claims(`${U}very-named-thing`);
    expect(brief(await later(result, derived))).toEqual([]);
    // Without them it is not known what a claimed profile is based on: not a finding.
    const without = await later(result, derived, async () => undefined);
    expect({ issues: brief(without), notChecked: notChecked(without) }).toEqual({
      issues: [],
      notChecked: [`reference owner x1: ${NOT_KNOWN}: the profile …/very-named-thing is not found`],
    });
    // The required profile itself needs no definition.
    expect(brief(await later(result, claims(NAMED), async () => undefined))).toEqual([]);
  });
});

describe('resolveDeferred: a derived profile, asked as the walk asks', () => {
  const claims = (...claimed: string[]) => ({
    referenceResolver: { resolve: () => ({ verdict: 'resolved' as const, profiles: claimed }) },
  });
  // Answered later, with the engines of a context; `resolve` stands in for its definitions.
  const later = async (
    result: Awaited<ReturnType<typeof check>>,
    engines: CheckOptions,
    resolve?: DefinitionResolver,
  ) => {
    const ctx = await context(engines);
    return resolveDeferred(resolve ? { ...ctx, fhirschema: { resolve } } : ctx, result);
  };
  const P = `${U}derived-p`;
  const B = `${U}between-b`;

  it('the base of an answer is asked in the package of that answer', async () => {
    const result = await check(thing({ owner: ref('Thing/1') }));
    const asked: string[] = [];
    // B derives from named-thing only in the package of P (ig#1); elsewhere from another.
    const inPackages: DefinitionResolver = async (url, options) => {
      const pkg = options?.sourceContext?.package;
      asked.push(`${url} ${pkg ? `${pkg.name}#${pkg.version}` : '-'}`);
      if (url === P)
        return { url: P, base: B, package_name: 'ig', package_version: '1' } as FHIRSchema;
      if (url === B)
        return { url: B, base: pkg?.name === 'ig' ? NAMED : `${U}other-profile` } as FHIRSchema;
      return undefined;
    };
    expect(brief(await later(result, claims(P), inPackages))).toEqual([]);
    expect(asked).toEqual([`${P} -`, `${B} ig#1`]);
  });

  it('another version of the required profile: its bases tell, as those of any profile', async () => {
    const result = await check(thing({ pinned: ref('Thing/1') }));
    const asked: string[] = [];
    const versions =
      (baseOfSecond: string): DefinitionResolver =>
      async (url, options) => {
        asked.push(`${url} ${options?.version ?? '-'}`);
        if (url === NAMED && options?.version === '2.0.0')
          return { url: NAMED, version: '2.0.0', base: baseOfSecond } as FHIRSchema;
        if (url === THING) return { url: THING, base: `${CORE}Resource` } as FHIRSchema;
        if (url === `${CORE}Resource`) return { url: `${CORE}Resource` } as FHIRSchema;
        return undefined;
      };
    const second = claims(`${NAMED}|2.0.0`);
    // 2.0.0 is based on 1.0.0, the one required: the target has it.
    const based = await later(result, second, versions(`${NAMED}|1.0.0`));
    expect({ issues: brief(based), notChecked: notChecked(based) }).toEqual({
      issues: [],
      notChecked: [],
    });
    expect(asked).toEqual([`${NAMED} 2.0.0`]);
    // 2.0.0 is based on the type: walked to the definition that has no base — told.
    const apart = await later(result, second, versions(THING));
    expect({ issues: brief(apart).map(short), notChecked: notChecked(apart) }).toEqual({
      issues: ['fs1007 error pinned.reference expected ["…/named-thing|1.0.0"] got "Thing/1"'],
      notChecked: [],
    });
  });

  it('a base answered in another version is not the version required', async () => {
    const result = await check(thing({ pinned: ref('Thing/1') }));
    const versions: DefinitionResolver = async (url) => {
      // P names its base with the version: B|2 is asked, and B|2 is what comes back.
      if (url === P) return { url: P, base: `${NAMED}|2.0.0` } as FHIRSchema;
      if (url === NAMED) return { url: NAMED, version: '2.0.0' } as FHIRSchema;
      return undefined;
    };
    expect(brief(await later(result, claims(P), versions)).map(short)).toEqual([
      'fs1007 error pinned.reference expected ["…/named-thing|1.0.0"] got "Thing/1"',
    ]);
  });

  it('an answer that names no version is not the version asked for', async () => {
    const result = await check(thing({ pinned: ref('Thing/1') }));
    // The base is asked as B|1.0.0 — the version the target requires. An answer that says
    // no version (and is of no package) is not B|1.0.0: the chain ends there.
    const noVersion: DefinitionResolver = async (url) => {
      if (url === P) return { url: P, base: `${U}middle|1.0.0` } as FHIRSchema;
      if (url === `${U}middle`) return { url: `${U}middle`, base: `${NAMED}|1.0.0` } as FHIRSchema;
      return undefined;
    };
    const cut = await later(result, claims(P), noVersion);
    expect({ issues: brief(cut), notChecked: notChecked(cut) }).toEqual({
      issues: [],
      notChecked: [
        `reference pinned x1: ${NOT_KNOWN}: the base …/middle|1.0.0 of the profile …/derived-p is not found`,
      ],
    });
    // The same chain with the version said: it is followed, and the target is reached.
    const versioned: DefinitionResolver = async (url) => {
      if (url === P) return { url: P, base: `${U}middle|1.0.0` } as FHIRSchema;
      if (url === `${U}middle`)
        return { url: `${U}middle`, version: '1.0.0', base: `${NAMED}|1.0.0` } as FHIRSchema;
      return undefined;
    };
    expect(brief(await later(result, claims(P), versioned))).toEqual([]);
    // The version of its package is its version too.
    const ofPackage: DefinitionResolver = async (url) => {
      if (url === P) return { url: P, base: `${U}middle|1.0.0` } as FHIRSchema;
      if (url === `${U}middle`)
        return {
          url: `${U}middle`,
          package_name: 'ig',
          package_version: '1.0.0',
          base: `${NAMED}|1.0.0`,
        } as FHIRSchema;
      return undefined;
    };
    expect(brief(await later(result, claims(P), ofPackage))).toEqual([]);
  });
});

// ─── real packages ────────────────────────────────────────────────────────────

const REAL = ['hl7.fhir.r4.core', 'hl7.fhir.us.core'];
describe.skipIf(!REAL.every(packageAvailable))('on R4 + US Core 5.0.1', () => {
  const UC = 'http://hl7.org/fhir/us/core/StructureDefinition/';
  const run = async (data: unknown) => {
    const r = await validate(await packageContext(REAL, []), data);
    return r.issues
      .filter((i) => i.severity === 'error')
      .map((i) => `${i.code} ${i.path.join('.')}${i.rule?.key ? ` ${i.rule.key}` : ''}`);
  };
  // us-core-observation-lab: `subject` is a Reference(us-core-patient).
  const lab = (subject: string, more: Record<string, unknown> = {}) => ({
    resourceType: 'Observation',
    id: 'o1',
    meta: { profile: [`${UC}us-core-observation-lab`] },
    status: 'final',
    category: [
      {
        coding: [
          {
            system: 'http://terminology.hl7.org/CodeSystem/observation-category',
            code: 'laboratory',
          },
        ],
      },
    ],
    code: { coding: [{ system: 'http://loinc.org', code: '718-7' }] },
    subject: { reference: subject },
    effectiveDateTime: '2024-01-01',
    valueString: 'x',
    ...more,
  });
  const bare = { resourceType: 'Patient', id: 'p1', gender: 'male' };
  const usCore = {
    ...bare,
    identifier: [{ system: 'http://e.org', value: '1' }],
    name: [{ family: 'A' }],
  };
  const two = (
    observation: unknown,
    patient: unknown,
    patientUrl = 'http://e.org/fhir/Patient/p1',
  ) => ({
    resourceType: 'Bundle',
    type: 'collection',
    entry: [
      { fullUrl: 'http://e.org/fhir/Observation/o1', resource: observation },
      { fullUrl: patientUrl, resource: patient },
    ],
  });
  const SUBJECT = 'fs1007 entry.0.resource.subject.reference';

  // Every expectation here is the verdict of the Java validator on the same file
  // (validator_cli 6.x, -version 4.0 -ig hl7.fhir.us.core#5.0.1 -tx n/a).
  it('a Bundle: the Patient entry has to be a US Core patient', async () => {
    expect(await run(two(lab('Patient/p1'), bare))).toEqual([SUBJECT]);
    expect(await run(two(lab('Patient/p1'), usCore))).toEqual([]);
    // It conforms and claims nothing: fine. It claims and does not conform: its own
    // errors, and the reference.
    const claimsBadly = { ...bare, meta: { profile: [`${UC}us-core-patient`] } };
    expect(await run(two(lab('Patient/p1'), claimsBadly))).toEqual([
      SUBJECT,
      'fs601 entry.1.resource us-core-6',
      'fs301 entry.1.resource.identifier',
      'fs301 entry.1.resource.name',
    ]);
  });

  it('found by fullUrl and by urn:uuid as well', async () => {
    expect(await run(two(lab('http://e.org/fhir/Patient/p1'), bare))).toEqual([SUBJECT]);
    const urn = 'urn:uuid:22222222-2222-4222-8222-222222222222';
    expect(await run(two(lab(urn), bare, urn))).toEqual([SUBJECT]);
    expect(await run(two(lab(urn), usCore, urn))).toEqual([]);
  });

  it('contained', async () => {
    expect(await run(lab('#p1', { contained: [bare] }))).toEqual(['fs1007 subject.reference']);
    expect(await run(lab('#p1', { contained: [usCore] }))).toEqual([]);
  });

  it('an Observation with no profile: any Patient will do', async () => {
    const { meta: _meta, ...plain } = lab('Patient/p1');
    expect(await run(two(plain, bare))).toEqual([]);
  });

  it('the type of the entry, not of the text: an Organization under `urn:uuid`', async () => {
    const urn = 'urn:uuid:22222222-2222-4222-8222-222222222222';
    const org = { resourceType: 'Organization', id: 'p1', name: 'Acme' };
    // Once per list of targets: the base Observation and the profile.
    expect(await run(two(lab(urn), org, urn))).toEqual([
      'fs1001 entry.0.resource.subject.reference',
      'fs1001 entry.0.resource.subject.reference',
    ]);
  });

  it('a target that is elsewhere: deferred with the profile required', async () => {
    const r = await validate(await packageContext(REAL, []), lab('Patient/p1'));
    expect(r.issues.filter((i) => i.severity === 'error')).toEqual([]);
    expect(
      (r.deferred ?? []).filter((d) => d.type === 'reference').map((d) => d.targetProfiles),
    ).toEqual([[[`${UC}us-core-patient`]]]);
  });
});
