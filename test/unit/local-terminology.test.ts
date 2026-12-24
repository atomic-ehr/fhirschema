import { describe, expect, it } from 'bun:test';
import { localTerminology } from '../../src/validator/local-terminology';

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

describe('localTerminology', () => {
  const whole = valueSet('whole', { include: [{ system: A }] });
  const listed = valueSet('listed', {
    include: [{ system: A, concept: [{ code: 'x' }, { code: 'y' }] }],
  });

  it('a whole system: its codings are in, a coding of another system is not', () => {
    expect(ask([whole], 'whole', { system: A, code: 'anything' })).toBe('in');
    expect(ask([whole], 'whole', { system: B, code: 'x' })).toBe('not-in');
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
    // Not complete: any code of the system, as without it.
    const fragment = { ...codeSystem, content: 'fragment' };
    expect(ask([whole, fragment], 'whole', { system: A, code: 'nope' })).toBe('in');
  });

  it('a code system that is not case sensitive is compared without case', () => {
    const loose = { resourceType: 'CodeSystem', url: A, content: 'complete', caseSensitive: false };
    expect(ask([listed, loose], 'listed', { system: A, code: 'X' })).toBe('in');
    expect(ask([listed], 'listed', { system: A, code: 'X' })).toBe('not-in');
  });

  it('a bare code: in a list — in; every system a list and none has it — not in', () => {
    expect(ask([listed], 'listed', 'x')).toBe('in');
    expect(ask([listed], 'listed', 'z')).toBe('not-in');
    // A whole system could hold any code.
    expect(ask([whole], 'whole', 'z')).toBe('unknown');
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
    expect(ask([both], 'both', { system: B, code: 'z' })).toBe('in');
  });

  it('a value set in several versions: a named version is that one, a bare url is not picked', () => {
    const one = valueSet('v', { include: [{ system: A }] }, '1.0.0');
    const two = valueSet('v', { include: [{ system: B }] }, '2.0.0');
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
    const own = valueSet('v', { include: [{ system: A }] }, '1.0.0');
    const packaged = valueSet('v', { include: [{ system: B }] }, '1.0.0');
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

    it('a version named and not given: the listed codes are judged, the whole system is any code', () => {
      const listed = valueSet('listed3', {
        include: [{ system: A, version: '3', concept: [{ code: 'x' }] }],
      });
      expect(ask([listed, v1], 'listed3', { system: A, code: 'x' })).toBe('in');
      expect(ask([listed, v1], 'listed3', { system: A, code: 'old' })).toBe('not-in');
      // The codes of version 1 are not the codes of version 3.
      const whole = valueSet('whole3', { include: [{ system: A, version: '3' }] });
      expect(ask([whole, v1], 'whole3', { system: A, code: 'old' })).toBe('in');
      expect(ask([whole, v1], 'whole3', { system: A, code: 'never' })).toBe('in');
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
      const bare = valueSet('bare', { include: [{ system: B }] });
      expect(ask([bare], 'bare', { system: B, version: '7', code: 'x' })).toBe('in');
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
