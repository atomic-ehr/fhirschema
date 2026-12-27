import { describe, expect, it } from 'bun:test';
import {
  createTerminology,
  resolveDeferred,
  type TerminologyEvaluator,
  validate,
} from '../../src/index';
import { ruleOfCode } from '../../src/validator/config';
import { localTerminology } from '../../src/validator/local-terminology';
import { CORE, sd, testContext } from '../support/sd';

// The terminology engine the official-suite runner uses: it knows the value sets a case
// brings, and says "in" / "not in" only when the value set leaves no doubt.

const VS = 'http://example.org/ValueSet/';
const A = 'http://example.org/a';
const B = 'http://example.org/b';
const valueSet = (name: string, compose: unknown, version?: string) => ({
  resourceType: 'ValueSet',
  url: `${VS}${name}`,
  ...(version ? { version } : {}),
  compose,
});
const ask = (resources: unknown[], name: string, value: unknown) =>
  localTerminology(resources as never).validateCode(`${VS}${name}`, value, {
    strength: 'required',
  });
// The answer about a code of a system whose codes were not given: not a guess, and why.
const notKnown = (system: string) => ({
  verdict: 'unknown',
  reason: `the codes of ${system} are not known here: no CodeSystem of it with content complete was given`,
});

describe('localTerminology', () => {
  const whole = valueSet('whole', { include: [{ system: A }] });
  const listed = valueSet('listed', {
    include: [{ system: A, concept: [{ code: 'x' }, { code: 'y' }] }],
  });

  it('a whole system whose codes were not given: a coding of it is not judged, and why', () => {
    expect(ask([whole], 'whole', { system: A, code: 'anything' })).toEqual(notKnown(A));
    expect(ask([whole], 'whole', { system: B, code: 'x' })).toBe('not-in');
    // LOINC is on a server, not in a package: a made-up code of it is not accepted.
    const loinc = valueSet('loinc', { include: [{ system: 'http://loinc.org' }] });
    expect(ask([loinc], 'loinc', { system: 'http://loinc.org', code: 'NOT-A-CODE' })).toEqual(
      notKnown('http://loinc.org'),
    );
  });

  it('a list of concepts: in the list or not', () => {
    expect(ask([listed], 'listed', { system: A, code: 'x' })).toBe('in');
    expect(ask([listed], 'listed', { system: A, code: 'z' })).toBe('not-in');
    expect(ask([listed], 'listed', { system: B, code: 'x' })).toBe('not-in');
  });

  it('a whole system with its CodeSystem given complete is the concepts of it, nested ones too', () => {
    const codeSystem = {
      resourceType: 'CodeSystem',
      url: A,
      content: 'complete',
      concept: [{ code: 'top', concept: [{ code: 'child' }] }],
    };
    expect(ask([whole, codeSystem], 'whole', { system: A, code: 'child' })).toBe('in');
    expect(ask([whole, codeSystem], 'whole', { system: A, code: 'nope' })).toBe('not-in');
    // Not complete: the codes of the system are not known, as without it — not even the
    // ones the fragment has, for a fragment is not what the value set takes.
    const fragment = { ...codeSystem, content: 'fragment' };
    expect(ask([whole, fragment], 'whole', { system: A, code: 'nope' })).toEqual(notKnown(A));
    expect(ask([whole, fragment], 'whole', { system: A, code: 'child' })).toEqual(notKnown(A));
  });

  it('a code system that is not case sensitive is compared without case', () => {
    const loose = { resourceType: 'CodeSystem', url: A, content: 'complete', caseSensitive: false };
    expect(ask([listed, loose], 'listed', { system: A, code: 'X' })).toBe('in');
    expect(ask([listed], 'listed', { system: A, code: 'X' })).toBe('not-in');
  });

  it('a bare code: in a list — in; every system a list and none has it — not in', () => {
    expect(ask([listed], 'listed', 'x')).toBe('in');
    expect(ask([listed], 'listed', 'z')).toBe('not-in');
    // A whole system could hold any code: the first such system is the reason.
    expect(ask([whole], 'whole', 'z')).toEqual(notKnown(A));
    const two = valueSet('two', {
      include: [{ system: B, concept: [{ code: 'x' }] }, { system: A }, { system: `${A}2` }],
    });
    expect(ask([two], 'two', 'x')).toBe('in');
    expect(ask([two], 'two', 'z')).toEqual(notKnown(A));
  });

  it('a CodeableConcept is in when one coding is, out when all are out', () => {
    const cc = (...codings: unknown[]) => ({ coding: codings });
    expect(ask([listed], 'listed', cc({ system: B, code: 'q' }, { system: A, code: 'y' }))).toBe(
      'in',
    );
    expect(ask([listed], 'listed', cc({ system: B, code: 'q' }, { system: A, code: 'z' }))).toBe(
      'not-in',
    );
    expect(ask([listed], 'listed', cc())).toBe('unknown');
    expect(ask([listed], 'listed', { text: 'words only' })).toBe('unknown');
    // A coding that names no system cannot be judged.
    expect(ask([listed], 'listed', cc({ code: 'z' }))).toBe('unknown');
    // A coding of a system whose codes were not given leaves the whole undecided, for its
    // reason; one that is proven in still decides; all out is out.
    const mixed = valueSet('mixed', {
      include: [{ system: A, concept: [{ code: 'x' }] }, { system: B }],
    });
    expect(ask([mixed], 'mixed', cc({ system: A, code: 'z' }, { system: B, code: 'q' }))).toEqual(
      notKnown(B),
    );
    expect(ask([mixed], 'mixed', cc({ system: B, code: 'q' }, { system: A, code: 'x' }))).toBe(
      'in',
    );
    expect(
      ask([mixed], 'mixed', cc({ system: A, code: 'z' }, { system: `${A}2`, code: 'q' })),
    ).toBe('not-in');
    // No reason among the undecided: plain unknown.
    expect(ask([mixed], 'mixed', cc({ system: A, code: 'z' }, { code: 'q' }))).toBe('unknown');
  });

  it('what it cannot decide is unknown: a filter, an import, an exclude, no compose', () => {
    const cases = {
      filter: {
        include: [{ system: A, filter: [{ property: 'concept', op: 'is-a', value: 'x' }] }],
      },
      imported: { include: [{ valueSet: [`${VS}whole`] }] },
      exclude: { include: [{ system: A }], exclude: [{ system: A, concept: [{ code: 'x' }] }] },
    };
    for (const [name, compose] of Object.entries(cases)) {
      expect(ask([valueSet(name, compose)], name, { system: B, code: 'x' })).toBe('unknown');
    }
    expect(ask([{ resourceType: 'ValueSet', url: `${VS}bare` }], 'bare', 'x')).toBe('unknown');
    expect(ask([], 'missing', 'x')).toBe('unknown');
  });

  it('several includes of one system add up', () => {
    const both = valueSet('both', {
      include: [
        { system: A, concept: [{ code: 'x' }] },
        { system: A, concept: [{ code: 'y' }] },
        { system: B },
      ],
    });
    expect(ask([both], 'both', { system: A, code: 'y' })).toBe('in');
    expect(ask([both], 'both', { system: A, code: 'z' })).toBe('not-in');
    expect(ask([both], 'both', { system: B, code: 'z' })).toEqual(notKnown(B));
  });

  it('a list and the whole of one system: a listed code is in, any other is not judged', () => {
    for (const include of [
      [{ system: A, concept: [{ code: 'x' }] }, { system: A }],
      [{ system: A }, { system: A, concept: [{ code: 'x' }] }],
    ]) {
      const sum = valueSet('sum', { include });
      expect(ask([sum], 'sum', { system: A, code: 'x' })).toBe('in');
      expect(ask([sum], 'sum', { system: A, code: 'z' })).toEqual(notKnown(A));
      expect(ask([sum], 'sum', 'x')).toBe('in');
      expect(ask([sum], 'sum', 'z')).toEqual(notKnown(A));
    }
  });

  it('a value set in several versions: a named version is that one, a bare url is not picked', () => {
    const one = valueSet('v', { include: [{ system: A, concept: [{ code: 'x' }] }] }, '1.0.0');
    const two = valueSet('v', { include: [{ system: B, concept: [{ code: 'x' }] }] }, '2.0.0');
    const value = { system: B, code: 'x' };
    const options = { strength: 'required' };
    // The order the resources are given in decides nothing.
    for (const given of [
      [one, two],
      [two, one],
    ]) {
      const engine = localTerminology(given as never);
      expect(engine.validateCode(`${VS}v`, value, options)).toBe('unknown');
      expect(engine.validateCode(`${VS}v|1.0.0`, value, options)).toBe('not-in');
      expect(engine.validateCode(`${VS}v|2.0.0`, value, options)).toBe('in');
      expect(engine.validateCode(`${VS}v|3.0.0`, value, options)).toBe('unknown');
    }
    // One version given: the bare url is it.
    expect(localTerminology([two] as never).validateCode(`${VS}v`, value, options)).toBe('in');
  });

  it('an empty version names nothing: `url|` is `url`', () => {
    const one = valueSet('one', { include: [{ system: A, concept: [{ code: 'x' }] }] });
    const engine = localTerminology([one] as never);
    const at = (ref: string) =>
      engine.validateCode(ref, { system: A, code: 'x' }, { strength: 'required' });
    expect(at(`${VS}one`)).toBe('in');
    expect(at(`${VS}one|`)).toBe('in');
    // A coding that writes an empty version names none: the include of version 1 judges it.
    const pinned = valueSet('pinned', {
      include: [{ system: A, version: '1', concept: [{ code: 'x' }] }],
    });
    expect(ask([pinned], 'pinned', { system: A, version: '', code: 'x' })).toBe('in');
    expect(ask([pinned], 'pinned', { system: A, version: '2', code: 'x' })).toBe('unknown');
    // An include that writes an empty version names none: the code system given is its system.
    const codeSystem = {
      resourceType: 'CodeSystem',
      url: A,
      content: 'complete',
      concept: [{ code: 'x' }],
    };
    const empty = valueSet('empty', { include: [{ system: A, version: '' }] });
    expect(ask([empty, codeSystem], 'empty', { system: A, code: 'x' })).toBe('in');
    expect(ask([empty, codeSystem], 'empty', { system: A, code: 'y' })).toBe('not-in');
  });

  it('the same url in the same version given twice is the first given', () => {
    const own = valueSet('v', { include: [{ system: A, concept: [{ code: 'x' }] }] }, '1.0.0');
    const packaged = valueSet('v', { include: [{ system: B, concept: [{ code: 'x' }] }] }, '1.0.0');
    expect(ask([own, packaged], 'v', { system: A, code: 'x' })).toBe('in');
    expect(ask([packaged, own], 'v', { system: A, code: 'x' })).toBe('not-in');
  });

  describe('the version of a code system', () => {
    const system = (version: string, ...codes: string[]) => ({
      resourceType: 'CodeSystem',
      url: A,
      version,
      content: 'complete',
      concept: codes.map((code) => ({ code })),
    });
    const v1 = system('1', 'old');
    const v2 = system('2', 'new');
    const pinned = valueSet('pinned', { include: [{ system: A, version: '1' }] });
    const open = valueSet('open', { include: [{ system: A }] });

    it('an include that names a version is the codes of that version, in any order', () => {
      for (const given of [
        [pinned, v1, v2],
        [pinned, v2, v1],
      ]) {
        expect(ask(given, 'pinned', { system: A, code: 'old' })).toBe('in');
        expect(ask(given, 'pinned', { system: A, code: 'new' })).toBe('not-in');
      }
    });

    it('an include without a version over a system given in several versions is undecided', () => {
      for (const given of [
        [open, v1, v2],
        [open, v2, v1],
      ]) {
        expect(ask(given, 'open', { system: A, code: 'old' })).toBe('unknown');
        expect(ask(given, 'open', { system: A, code: 'new' })).toBe('unknown');
      }
      // One version given: the include is of it.
      expect(ask([open, v2], 'open', { system: A, code: 'new' })).toBe('in');
      expect(ask([open, v2], 'open', { system: A, code: 'old' })).toBe('not-in');
    });

    it('a version named and not given: the listed codes are judged, the whole system is not known', () => {
      const listed = valueSet('listed3', {
        include: [{ system: A, version: '3', concept: [{ code: 'x' }] }],
      });
      expect(ask([listed, v1], 'listed3', { system: A, code: 'x' })).toBe('in');
      expect(ask([listed, v1], 'listed3', { system: A, code: 'old' })).toBe('not-in');
      // The codes of version 1 are not the codes of version 3.
      const whole = valueSet('whole3', { include: [{ system: A, version: '3' }] });
      expect(ask([whole, v1], 'whole3', { system: A, code: 'old' })).toEqual(notKnown(A));
      expect(ask([whole, v1], 'whole3', { system: A, code: 'never' })).toEqual(notKnown(A));
    });

    it('a coding that names another version of the system is not judged by the include', () => {
      const given = [pinned, v1, v2];
      expect(ask(given, 'pinned', { system: A, version: '1', code: 'old' })).toBe('in');
      expect(ask(given, 'pinned', { system: A, version: '2', code: 'old' })).toBe('unknown');
      expect(ask(given, 'pinned', { system: A, version: '2', code: 'new' })).toBe('unknown');
      // In a CodeableConcept another coding still decides.
      expect(
        ask(given, 'pinned', {
          coding: [
            { system: A, version: '2', code: 'new' },
            { system: A, code: 'old' },
          ],
        }),
      ).toBe('in');
      // The include is of the only version given: a coding of another version is not judged.
      expect(ask([open, v2], 'open', { system: A, version: '1', code: 'new' })).toBe('unknown');
      // No version known on the side of the include: the coding is judged as it was.
      const bare = valueSet('bare', { include: [{ system: B, concept: [{ code: 'x' }] }] });
      expect(ask([bare], 'bare', { system: B, version: '7', code: 'x' })).toBe('in');
      expect(ask([bare], 'bare', { system: B, version: '7', code: 'y' })).toBe('not-in');
    });

    it('a coding that names a version is not judged by the concepts of a code system that states none', () => {
      const unversioned = {
        resourceType: 'CodeSystem',
        url: A,
        content: 'complete',
        concept: [{ code: 'x' }],
      };
      const given = [valueSet('whole', { include: [{ system: A }] }), unversioned];
      expect(ask(given, 'whole', { system: A, version: '2', code: 'x' })).toBe('unknown');
      expect(ask(given, 'whole', { system: A, version: '2', code: 'y' })).toBe('unknown');
      // No version named: the list given is the list.
      expect(ask(given, 'whole', { system: A, code: 'x' })).toBe('in');
      expect(ask(given, 'whole', { system: A, code: 'y' })).toBe('not-in');
      // A list the value set writes itself is its own, whatever version the coding names.
      const own = [
        valueSet('listed', { include: [{ system: A, concept: [{ code: 'x' }] }] }),
        unversioned,
      ];
      expect(ask(own, 'listed', { system: A, version: '2', code: 'x' })).toBe('in');
      expect(ask(own, 'listed', { system: A, version: '2', code: 'y' })).toBe('not-in');
      // A whole system added to such a list: the sum is of the code system again.
      const both = [
        valueSet('both', { include: [{ system: A, concept: [{ code: 'z' }] }, { system: A }] }),
        unversioned,
      ];
      expect(ask(both, 'both', { system: A, version: '2', code: 'z' })).toBe('unknown');
      expect(ask(both, 'both', { system: A, code: 'z' })).toBe('in');
    });

    it('two includes of one system in two versions do not add up', () => {
      const mixed = valueSet('mixed', {
        include: [
          { system: A, version: '1' },
          { system: A, version: '2' },
        ],
      });
      expect(ask([mixed, v1, v2], 'mixed', { system: A, code: 'old' })).toBe('unknown');
    });
  });
});

// The whole way: a resource whose element is bound to a value set that takes all of LOINC,
// and no CodeSystem of LOINC — it is on a server, not in a package.
describe('a binding to a value set over a system whose codes were not given', () => {
  const LOINC = 'http://loinc.org';
  const t = (code: string) => ({ min: 0, max: '1', type: [{ code }] });
  const Thing = sd(
    {
      type: 'Thing',
      url: 'http://example.org/StructureDefinition/Thing',
      derivation: 'specialization',
    },
    {
      'Thing.id': t('id'),
      'Thing.bound': { ...t('Coding'), binding: { strength: 'required', valueSet: `${VS}loinc` } },
    },
  );
  const Coding = sd(
    { type: 'Coding', url: `${CORE}Coding`, kind: 'complex-type' },
    { 'Coding.system': t('uri'), 'Coding.code': t('code') },
  );
  const loinc = valueSet('loinc', { include: [{ system: LOINC }] });
  const resource = { resourceType: 'Thing', bound: { system: LOINC, code: 'NOT-A-CODE' } };
  const why = notKnown(LOINC).reason;
  const run = async (terminology: TerminologyEvaluator) => {
    const ctx = await testContext([Thing, Coding], { fhirpath: false, terminology });
    return resolveDeferred(ctx, await validate(ctx, resource, { profiles: [Thing.url] }));
  };
  const server = (answer: 'in' | 'not-in' | 'unknown', asked: unknown[] = []) => ({
    asked,
    engine: {
      validateCode(_valueSet: string | undefined, value: unknown) {
        asked.push(value);
        return answer;
      },
    } satisfies TerminologyEvaluator,
  });

  it('alone: not checked, and the reason names the system — never a silent pass', async () => {
    const r = await run(localTerminology([loinc] as never));
    expect(r.issues).toEqual([]);
    expect(r.notChecked?.map((n) => [n.rule, n.count, n.reason])).toEqual([['binding', 1, why]]);
  });

  it('with a server after it: the server is asked once and its answer is the verdict', async () => {
    const said = server('not-in');
    const r = await run(
      createTerminology({
        servers: [localTerminology([loinc] as never), said.engine],
        cache: false,
      }),
    );
    expect(said.asked).toEqual([resource.bound]);
    expect(r.valid).toBe(false);
    expect(r.issues.map((i) => i.path.join('.'))).toEqual(['bound']);
    expect(r.notChecked).toBeUndefined();
  });

  it('with a server that cannot tell either: not checked, both reasons kept', async () => {
    const said = server('unknown');
    const r = await run(
      createTerminology({
        servers: [localTerminology([loinc] as never), said.engine],
        cache: false,
      }),
    );
    expect(said.asked).toEqual([resource.bound]);
    expect(r.issues).toEqual([]);
    expect(r.notChecked?.map((n) => n.reason)).toEqual([`${why}; engine: cannot tell`]);
  });
});

describe('a value set that takes only active codes (compose.inactive: false)', () => {
  const PROPERTIES = 'http://hl7.org/fhir/concept-properties#';
  const codeSystem = (more: object = {}) => ({
    resourceType: 'CodeSystem',
    url: A,
    content: 'complete',
    concept: [
      { code: 'active' },
      { code: 'off', property: [{ code: 'inactive', valueBoolean: true }] },
      { code: 'off-as-code', property: [{ code: 'inactive', valueCode: 'true' }] },
      { code: 'on', property: [{ code: 'inactive', valueBoolean: false }] },
      { code: 'retired', property: [{ code: 'status', valueCode: 'retired' }] },
      { code: 'inactive', property: [{ code: 'status', valueCode: 'inactive' }] },
      { code: 'deprecated', property: [{ code: 'status', valueCode: 'deprecated' }] },
      {
        code: 'parent',
        concept: [{ code: 'child-off', property: [{ code: 'inactive', valueBoolean: true }] }],
      },
      { code: 'gone', property: [{ code: 'over', valueBoolean: true }] },
    ],
    ...more,
  });
  const whole = (inactive?: boolean) =>
    valueSet('v', { ...(inactive === undefined ? {} : { inactive }), include: [{ system: A }] });
  const listed = (inactive: boolean, ...codes: string[]) =>
    valueSet('v', { inactive, include: [{ system: A, concept: codes.map((code) => ({ code })) }] });
  const of = (resources: unknown[], code: string) => ask(resources, 'v', { system: A, code });
  const activeNotKnown = {
    verdict: 'unknown',
    reason: `whether the code is active in ${A} is not known here: the value set takes only active codes, and no CodeSystem of it with content complete was given`,
  };

  it('the codes the CodeSystem holds inactive are not in it: inactive true, status inactive or retired', () => {
    const given = [whole(false), codeSystem()];
    for (const code of ['active', 'on', 'deprecated', 'parent', 'gone'])
      expect([code, of(given, code)]).toEqual([code, 'in']);
    for (const code of ['off', 'off-as-code', 'retired', 'inactive', 'child-off'])
      expect([code, of(given, code)]).toEqual([code, 'not-in']);
  });

  it('a code system that does not tell case: an inactive code is out however it is written', () => {
    const given = [
      whole(false),
      codeSystem({
        caseSensitive: false,
        concept: [
          { code: 'Kept' },
          { code: 'Off', property: [{ code: 'inactive', valueBoolean: true }] },
        ],
      }),
    ];
    for (const code of ['Kept', 'kept', 'KEPT'])
      expect([code, of(given, code)]).toEqual([code, 'in']);
    for (const code of ['Off', 'off', 'OFF'])
      expect([code, of(given, code)]).toEqual([code, 'not-in']);
  });

  it('without `inactive`, or with true, an inactive code is in as any other', () => {
    for (const inactive of [undefined, true])
      for (const code of ['active', 'off', 'retired', 'inactive', 'child-off'])
        expect([inactive, code, of([whole(inactive), codeSystem()], code)]).toEqual([
          inactive,
          code,
          'in',
        ]);
  });

  it('a concept the value set lists is not in it either when the CodeSystem holds it inactive', () => {
    const given = [listed(false, 'active', 'off', 'retired'), codeSystem()];
    expect(of(given, 'active')).toBe('in');
    expect(of(given, 'off')).toBe('not-in');
    expect(of(given, 'retired')).toBe('not-in');
    expect(of([listed(true, 'active', 'off'), codeSystem()], 'off')).toBe('in');
  });

  it('the property is the standard one by its uri when the CodeSystem declares it, by its code when not', () => {
    // Declared with another uri: `inactive` and `status` here are not the standard ones.
    const other = codeSystem({
      property: [
        { code: 'inactive', uri: 'http://example.org/other' },
        { code: 'status', uri: 'http://example.org/other' },
      ],
    });
    for (const code of ['off', 'retired', 'inactive'])
      expect([code, of([whole(false), other], code)]).toEqual([code, 'in']);
    // Declared under another code with the standard uri: that code is the property.
    const renamed = codeSystem({ property: [{ code: 'over', uri: `${PROPERTIES}inactive` }] });
    expect(of([whole(false), renamed], 'gone')).toBe('not-in');
    expect(of([whole(false), renamed], 'off')).toBe('not-in');
    // Declared without a uri: the code is the name.
    const bare = codeSystem({ property: [{ code: 'inactive' }] });
    expect(of([whole(false), bare], 'off')).toBe('not-in');
  });

  it('which codes are inactive only the CodeSystem says: not given complete, a listed code is not judged', () => {
    const alone = [listed(false, 'active', 'off')];
    expect(of(alone, 'active')).toEqual(activeNotKnown);
    expect(of(alone, 'other')).toBe('not-in');
    expect(ask(alone, 'v', 'active')).toEqual(activeNotKnown);
    expect(ask(alone, 'v', 'other')).toBe('not-in');
    expect(
      of([listed(false, 'active'), { ...codeSystem(), content: 'fragment' }], 'active'),
    ).toEqual(activeNotKnown);
    // The whole system, not given: its codes are not known, as with any value set.
    expect(of([whole(false)], 'active')).toEqual(notKnown(A));
    // With `inactive` true or absent nothing depends on the CodeSystem.
    expect(of([listed(true, 'active')], 'active')).toBe('in');
  });

  it('two includes of a system: one that cannot tell makes the listed codes of the system unsure', () => {
    const two = valueSet('v', {
      inactive: false,
      include: [
        { system: A, concept: [{ code: 'active' }] },
        { system: B, concept: [{ code: 'b' }] },
      ],
    });
    expect(ask([two, codeSystem()], 'v', { system: A, code: 'active' })).toBe('in');
    expect(ask([two, codeSystem()], 'v', { system: B, code: 'b' })).toEqual({
      ...activeNotKnown,
      reason: activeNotKnown.reason.replace(A, B),
    });
    // A bare code: in for the system that knows, whatever the other cannot tell.
    expect(ask([two, codeSystem()], 'v', 'active')).toBe('in');
    expect(ask([two, codeSystem()], 'v', 'b')).toEqual({
      ...activeNotKnown,
      reason: activeNotKnown.reason.replace(A, B),
    });
  });

  it('a listed code whose being active was read from a CodeSystem that states no version is not judged for a coding that names one', () => {
    const inVersion = (version: string) => ({
      verdict: 'unknown',
      reason: `whether the code is active in version ${version} of ${A} is not known here: the value set takes only active codes, and the CodeSystem given states no version`,
    });
    const at = (resources: unknown[], code: string, version: string) =>
      ask(resources, 'v', { system: A, version, code });
    const given = [listed(false, 'active', 'retired'), codeSystem()];
    // Active or retired in the CodeSystem given — of version 2 neither is known.
    expect(at(given, 'active', '2')).toEqual(inVersion('2'));
    expect(at(given, 'retired', '2')).toEqual(inVersion('2'));
    // Not listed: out whatever the version.
    expect(at(given, 'other', '2')).toBe('not-in');
    // No version named: the CodeSystem given is the one.
    expect(of(given, 'active')).toBe('in');
    expect(of(given, 'retired')).toBe('not-in');
    // The CodeSystem states its version: a coding of it is judged, of another is not.
    const versioned = [listed(false, 'active', 'retired'), codeSystem({ version: '1' })];
    expect(at(versioned, 'active', '1')).toBe('in');
    expect(at(versioned, 'retired', '1')).toBe('not-in');
    expect(at(versioned, 'active', '2')).toBe('unknown');
    // Nothing was read from the CodeSystem: the list is its own, whatever the version.
    expect(at([listed(true, 'active', 'retired'), codeSystem()], 'retired', '2')).toBe('in');
    // However the code is written, when the system does not tell case.
    const folded = [listed(false, 'Active'), codeSystem({ caseSensitive: false })];
    expect(at(folded, 'ACTIVE', '2')).toEqual(inVersion('2'));
    // Two lists of one system: the codes of both were read from it.
    const two = valueSet('v', {
      inactive: false,
      include: [
        { system: A, concept: [{ code: 'active' }] },
        { system: A, concept: [{ code: 'retired' }] },
      ],
    });
    expect(at([two, codeSystem()], 'retired', '2')).toEqual(inVersion('2'));
    expect(at([two, codeSystem()], 'active', '2')).toEqual(inVersion('2'));
    // A list and the whole of the system: of the code system, as without `inactive`.
    const both = valueSet('v', {
      inactive: false,
      include: [{ system: A, concept: [{ code: 'active' }] }, { system: A }],
    });
    expect(at([both, codeSystem()], 'active', '2')).toBe('unknown');
  });
});

describe('a code against its own code system (no value set)', () => {
  const codeSystem = (more: object = {}) => ({
    resourceType: 'CodeSystem',
    url: A,
    content: 'complete',
    concept: [{ code: 'top', concept: [{ code: 'child' }] }, { code: 'Mixed' }],
    ...more,
  });
  const about = (resources: unknown[], value: unknown) =>
    localTerminology(resources as never).validateCode(undefined, value, { strength: 'required' });
  const displayNotJudged = {
    verdict: 'unknown',
    reason: `the code is in ${A}; whether its display is one of the system is not judged here`,
  };

  it('a code of a system given complete is in; one it does not have is not', () => {
    expect(about([codeSystem()], { system: A, code: 'top' })).toBe('in');
    expect(about([codeSystem()], { system: A, code: 'child' })).toBe('in');
    expect(about([codeSystem()], { system: A, code: 'other' })).toBe('not-in');
    // Case is told unless the system says it is not.
    expect(about([codeSystem()], { system: A, code: 'mixed' })).toBe('not-in');
    expect(about([codeSystem({ caseSensitive: false })], { system: A, code: 'mixed' })).toBe('in');
    expect(about([codeSystem({ caseSensitive: false })], { system: A, code: 'CHILD' })).toBe('in');
    expect(about([codeSystem({ caseSensitive: false })], { system: A, code: 'other' })).toBe(
      'not-in',
    );
  });

  it('with a display the code is found, and the display is left to the next engine', () => {
    expect(about([codeSystem()], { system: A, code: 'top', display: 'Top' })).toEqual(
      displayNotJudged,
    );
    // A code that is not there is not there, display or not.
    expect(about([codeSystem()], { system: A, code: 'other', display: 'Top' })).toBe('not-in');
  });

  it('a supplement is never the system of a Coding: by `supplements` or by content', () => {
    const supplement = { verdict: 'not-in', supplementAsSystem: A };
    const bySupplements = codeSystem({ supplements: B });
    const byContent = codeSystem({ content: 'supplement' });
    // Whether the code is one of the supplement or not.
    expect(about([bySupplements], { system: A, code: 'top' })).toEqual(supplement);
    expect(about([bySupplements], { system: A, code: 'other' })).toEqual(supplement);
    expect(about([byContent], { system: A, code: 'top' })).toEqual(supplement);
    expect(about([byContent], { system: A, code: 'top', display: 'Top' })).toEqual(supplement);
    // The system it supplements is judged by its own codes: those of the supplement are not its.
    const base = {
      resourceType: 'CodeSystem',
      url: B,
      content: 'complete',
      concept: [{ code: 'b' }],
    };
    expect(about([bySupplements, base], { system: B, code: 'b' })).toBe('in');
    expect(about([bySupplements, base], { system: B, code: 'top' })).toBe('not-in');
  });

  it('no guess: a system not given, not given complete, or a value that is not a Coding', () => {
    expect(about([], { system: A, code: 'top' })).toBe('unknown');
    expect(about([codeSystem()], { system: B, code: 'top' })).toBe('unknown');
    for (const content of ['not-present', 'example', 'fragment', undefined]) {
      expect(about([codeSystem({ content })], { system: A, code: 'top' })).toBe('unknown');
      expect(about([codeSystem({ content })], { system: A, code: 'other' })).toBe('unknown');
    }
    expect(about([codeSystem()], { code: 'top' })).toBe('unknown');
    expect(about([codeSystem()], { system: A })).toBe('unknown');
    expect(about([codeSystem()], 'top')).toBe('unknown');
    expect(about([codeSystem()], null)).toBe('unknown');
  });

  it('the version of the Coding names the code system; several without one named is no verdict', () => {
    const one = codeSystem({ version: '1', concept: [{ code: 'old' }] });
    const two = codeSystem({ version: '2', concept: [{ code: 'new' }] });
    expect(about([one, two], { system: A, code: 'old' })).toBe('unknown');
    expect(about([one, two], { system: A, code: 'old', version: '1' })).toBe('in');
    expect(about([one, two], { system: A, code: 'old', version: '2' })).toBe('not-in');
    expect(about([one, two], { system: A, code: 'new', version: '2' })).toBe('in');
    expect(about([one, two], { system: A, code: 'old', version: '3' })).toBe('unknown');
    // One version given and none named: that one.
    expect(about([one], { system: A, code: 'old' })).toBe('in');
    // A supplement of one version only.
    const supplement = codeSystem({ version: '2', supplements: B });
    expect(about([one, supplement], { system: A, code: 'old', version: '1' })).toBe('in');
    expect(about([one, supplement], { system: A, code: 'old', version: '2' })).toEqual({
      verdict: 'not-in',
      supplementAsSystem: A,
    });
  });

  describe('through validate', () => {
    const t = (code: string) => ({ min: 0, max: '1', type: [{ code }] });
    const Thing = sd(
      {
        type: 'Thing',
        url: 'http://example.org/StructureDefinition/Thing',
        derivation: 'specialization',
      },
      { 'Thing.id': t('id'), 'Thing.coded': t('Coding') },
    );
    const Coding = sd(
      { type: 'Coding', url: `${CORE}Coding`, kind: 'complex-type' },
      {
        'Coding.system': t('uri'),
        'Coding.version': t('string'),
        'Coding.code': t('code'),
        'Coding.display': t('string'),
      },
    );
    const run = async (terminology: TerminologyEvaluator, coded: unknown) => {
      const ctx = await testContext([Thing, Coding], { fhirpath: false, terminology });
      const resource = { resourceType: 'Thing', coded };
      return resolveDeferred(ctx, await validate(ctx, resource, { profiles: [Thing.url] }));
    };
    const brief = (r: { issues: Array<{ code: string; severity?: string; path: unknown[] }> }) =>
      r.issues.map((i) => `${i.code} ${i.severity} ${i.path.join('.')}`);
    const local = (...resources: unknown[]) => localTerminology(resources as never);

    it('a code the system does not have is fs505 at the Coding', async () => {
      const r = await run(local(codeSystem()), { system: A, code: 'other' });
      expect(brief(r)).toEqual(['fs505 error coded']);
      expect(r.issues[0]).toMatchObject({ expected: A, got: 'other', rule: { rule: 'code' } });
      expect(brief(await run(local(codeSystem()), { system: A, code: 'child' }))).toEqual([]);
    });

    it('a supplement as the system is fs508 at the system', async () => {
      const r = await run(local(codeSystem({ supplements: B })), { system: A, code: 'top' });
      expect(brief(r)).toEqual(['fs508 error coded.system']);
      expect(r.issues[0]).toMatchObject({
        expected: 'the url of a code system',
        got: A,
        rule: { rule: 'code' },
      });
    });

    it('skip of the rule `code` drops both', async () => {
      const ctx = await testContext([Thing, Coding], {
        fhirpath: false,
        terminology: local(codeSystem({ supplements: B })),
        settings: { skip: [{ rule: 'code' }] },
      });
      const resource = { resourceType: 'Thing', coded: { system: A, code: 'top' } };
      const r = await resolveDeferred(
        ctx,
        await validate(ctx, resource, { profiles: [Thing.url] }),
      );
      expect(r.issues).toEqual([]);
    });

    it('a display goes to the next engine of the chain; without one it is not asked', async () => {
      const asked: unknown[] = [];
      const next: TerminologyEvaluator = {
        validateCode(_valueSet, value) {
          asked.push(value);
          return { verdict: 'in', displayMismatch: { provided: 'Wrong', canonical: 'Top' } };
        },
      };
      const chain = () => createTerminology({ servers: [local(codeSystem()), next], cache: false });
      expect(brief(await run(chain(), { system: A, code: 'top' }))).toEqual([]);
      expect(asked).toEqual([]);
      const withDisplay = { system: A, code: 'top', display: 'Wrong' };
      const r = await run(chain(), withDisplay);
      expect(asked).toEqual([withDisplay]);
      expect(r.issues.map((i) => i.code)).toEqual(['fs504']);
      // A code that is not there is said here: the next engine is not asked.
      asked.length = 0;
      expect(brief(await run(chain(), { system: A, code: 'other', display: 'x' }))).toEqual([
        'fs505 error coded',
      ]);
      expect(asked).toEqual([]);
    });

    it('an answer kept in the cache still says the system is a supplement', async () => {
      let asked = 0;
      const counted: TerminologyEvaluator = {
        validateCode(valueSet, value, options) {
          asked++;
          return local(codeSystem({ supplements: B })).validateCode(valueSet, value, options);
        },
      };
      const terminology = createTerminology({ servers: [counted] });
      const coded = { system: A, code: 'top' };
      expect(brief(await run(terminology, coded))).toEqual(['fs508 error coded.system']);
      expect(brief(await run(terminology, coded))).toEqual(['fs508 error coded.system']);
      expect(asked).toBe(1);
    });

    it('fs508 is of the rule `code`', () => {
      expect(ruleOfCode('fs508')).toBe('code');
    });
  });
});
