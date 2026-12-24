// A definition that is there but cannot be used — a base of it is not found, is of another
// version, or its bases go in a circle — is an error that says why, not "is not found": the
// definition was found. The rule that names it, or whose path stops at it, is told.
import { beforeAll, describe, expect, test } from 'bun:test';
import type { FHIRSchema } from '../../src/converter/types';
import { compileFsh } from '../../src/fsh/compile';
import { createFshParser, type FshParser } from '../../src/fsh/parse';

const X = 'http://x.org/StructureDefinition/';
const resource = (name: string, base: string, more: object = {}): FHIRSchema =>
  ({
    url: `${X}${name}`,
    name,
    type: name,
    kind: 'resource',
    class: 'resource',
    derivation: 'specialization',
    base,
    ...more,
  }) as FHIRSchema;

const SCHEMAS: FHIRSchema[] = [
  resource('Thing', `${X}Gone`, { elements: { name: { type: 'string' } } }),
  resource('LoopA', `${X}LoopB`),
  resource('LoopB', `${X}LoopA`),
  resource('Pinned', `${X}Root|2.0.0`),
  { ...resource('Root', ''), base: undefined, version: '1.0.0' } as FHIRSchema,
  // A definition that can be built on, with elements of a type that cannot: `part` says
  // nothing of what is inside, `kept` restates `name` itself.
  {
    ...resource('Holder', ''),
    base: undefined,
    elements: {
      part: { type: 'Part' },
      kept: { type: 'Part', elements: { name: { type: 'string' } } },
      shut: { type: 'Part', elements: { name: { type: 'string' } }, excluded: ['name'] },
      // Says itself that `name` repeats, and restates `other` beside it.
      many: {
        type: 'Part',
        elements: {
          name: { type: 'string', array: true },
          one: { type: 'string', array: false },
          other: { type: 'string' },
        },
      },
      // Fixes a value on `name` and does not say whether it repeats.
      fixed: {
        type: 'Part',
        elements: { name: { type: 'string', pattern: { type: 'string', value: 'abc' } } },
      },
      note: { type: 'string' },
    },
  } as FHIRSchema,
  // A required element with a value the profile fixes inside: an Instance has it with no
  // rule of its own, and whether `name` repeats is asked of Part.
  {
    ...resource('Maker', ''),
    base: undefined,
    required: ['made', 'list'],
    elements: {
      made: {
        type: 'Part',
        required: ['name'],
        elements: { name: { type: 'string', pattern: { type: 'string', value: 'p' } } },
      },
      list: {
        type: 'Part',
        array: true,
        required: ['name'],
        elements: { name: { type: 'string', pattern: { type: 'string', value: 'q' } } },
      },
      note: { type: 'string' },
    },
  } as FHIRSchema,
  {
    ...resource('Part', `${X}Gone`),
    kind: 'complex-type',
    elements: { name: { type: 'string' }, other: { type: 'string' } },
  } as FHIRSchema,
  { ...resource('string', ''), base: undefined, kind: 'primitive-type' } as FHIRSchema,
];
const resolve = (ref: string): FHIRSchema | undefined =>
  SCHEMAS.find((s) => s.name === ref || s.url === ref);

describe('FSH: a Parent that cannot be built on', () => {
  let parser: FshParser;
  beforeAll(async () => {
    parser = await createFshParser();
  });
  const errorsOf = (content: string) =>
    compileFsh(parser.parse([{ path: 'input.fsh', content }]).docs, {
      canonical: 'http://example.org',
      resolve,
    }).errors;

  test('a base of the Parent is not found: the error names the base', () => {
    expect(errorsOf('Profile: P\nParent: Thing\n* name 1..1\n')).toEqual([
      {
        message: `P: Parent Thing cannot be built on: Unable to resolve base: ${X}Gone`,
        file: 'input.fsh',
        line: 1,
      },
    ]);
  });

  test('the bases of the Parent go in a circle: the error says where', () => {
    expect(errorsOf('Profile: P\nParent: LoopA\n')).toEqual([
      {
        message: `P: Parent LoopA cannot be built on: Circular base chain detected at ${X}LoopA`,
        file: 'input.fsh',
        line: 1,
      },
    ]);
  });

  test('a base of the Parent is of another version: the error names both versions', () => {
    expect(errorsOf('Profile: P\nParent: Pinned\n')).toEqual([
      {
        message: `P: Parent Pinned cannot be built on: Unable to resolve base: ${X}Root|2.0.0 (the resolver has version 1.0.0)`,
        file: 'input.fsh',
        line: 1,
      },
    ]);
  });

  test('an InstanceOf that cannot be built on says why', () => {
    expect(errorsOf('Instance: I\nInstanceOf: Thing\n* name = "x"\n')).toEqual([
      {
        message: `InstanceOf Thing cannot be built on: Unable to resolve base: ${X}Gone`,
        file: 'input.fsh',
        line: 1,
      },
    ]);
  });

  test('a Parent and an InstanceOf nobody has are "not found", as before', () => {
    expect(errorsOf('Profile: P\nParent: Nothing\n')).toEqual([
      { message: 'P: Parent Nothing is not found', file: 'input.fsh', line: 1 },
    ]);
    expect(errorsOf('Instance: I\nInstanceOf: Nothing\n')).toEqual([
      { message: 'InstanceOf Nothing is not found', file: 'input.fsh', line: 1 },
    ]);
  });

  test('a Parent that can be built on has no error', () => {
    expect(errorsOf('Profile: P\nParent: Root\n')).toEqual([]);
    expect(errorsOf('Profile: P\nParent: Holder\n* note 1..1\n')).toEqual([]);
  });

  const gone = `Unable to resolve base: ${X}Gone`;
  const messages = (content: string) =>
    errorsOf(content).map((e) => `${e.line ?? '-'} ${e.message}`);
  const resourceOf = (content: string) =>
    compileFsh(parser.parse([{ path: 'input.fsh', content }]).docs, {
      canonical: 'http://example.org',
      resolve,
    }).instances[0]?.resource;

  test('a path that stops under a type that cannot be used: the rule is told why, once', () => {
    expect(messages('Profile: P\nParent: Holder\n* part.name 1..1\n')).toEqual([
      `3 part.name: Part cannot be used: ${gone}`,
    ]);
    expect(messages('Profile: P\nParent: Holder\n* part.name 0..0\n')).toEqual([
      `3 part.name: Part cannot be used: ${gone}`,
    ]);
    expect(messages('Instance: I\nInstanceOf: Holder\n* part.name = "x"\n')).toEqual([
      `3 part.name: Part cannot be used: ${gone}`,
    ]);
    // Every rule that stops there is told, each on its line; nothing is added at the end.
    expect(
      messages('Profile: P\nParent: Holder\n* part.name 1..1\n* part.other 1..1\n* note 1..1\n'),
    ).toEqual([
      `3 part.name: Part cannot be used: ${gone}`,
      `4 part.other: Part cannot be used: ${gone}`,
    ]);
  });

  test('a rule that does not go into the type is not told about it', () => {
    // The cardinality of the element itself asks nothing of its type — whether the base
    // restates what is inside or not.
    expect(messages('Profile: P\nParent: Holder\n* part 1..1\n')).toEqual([]);
    expect(messages('Profile: P\nParent: Holder\n* kept 1..1\n')).toEqual([]);
    // What the base restates is enough for a path through it.
    expect(messages('Profile: P\nParent: Holder\n* kept.name 1..1\n')).toEqual([]);
    // What it does not restate is asked of the type.
    expect(messages('Profile: P\nParent: Holder\n* kept.other 1..1\n')).toEqual([
      `3 kept.other: Part cannot be used: ${gone}`,
    ]);
  });

  test('a path that does not exist where the type is fine is "does not exist", as before', () => {
    expect(messages('Profile: P\nParent: Holder\n* nothing 1..1\n')).toEqual([
      '3 The element or path you referenced does not exist: nothing',
    ]);
    expect(messages('Profile: P\nParent: Holder\n* note.nothing 1..1\n')).toEqual([
      '3 The element or path you referenced does not exist: note.nothing',
    ]);
    // An element the profile forbids is there, and an Instance cannot set it: that is not
    // a question to its type.
    expect(
      messages('Instance: I\nInstanceOf: Holder\n* shut.name = "x"\n').filter((m) =>
        m.startsWith('3 '),
      ),
    ).toEqual(['3 The element or path you referenced does not exist: shut.name']);
  });

  test('an Instance sets an element the type would say repeats or not: the rule is told', () => {
    // `kept` restates `name` without saying whether it repeats: Part says that, and cannot.
    expect(messages('Instance: I\nInstanceOf: Holder\n* kept.name = "x"\n')).toEqual([
      `3 kept.name: Part cannot be used: ${gone}`,
    ]);
    // Nothing is set by a rule that was told so.
    expect(resourceOf('Instance: I\nInstanceOf: Holder\n* kept.name = "x"\n')?.kept).toEqual({});
    // The rule says it itself.
    expect(messages('Instance: I\nInstanceOf: Holder\n* kept.name[0] = "x"\n')).toEqual([]);
    expect(resourceOf('Instance: I\nInstanceOf: Holder\n* kept.name[0] = "x"\n')).toEqual({
      resourceType: 'Holder',
      id: 'I',
      kept: { name: ['x'] },
    });
  });

  test('an element that says itself whether it repeats needs no type, nor do those beside it', () => {
    const fsh =
      'Instance: I\nInstanceOf: Holder\n* many.name = "abc"\n* many.one = "o"\n* note = "n"\n';
    expect(messages(fsh)).toEqual([]);
    expect(resourceOf(fsh)).toEqual({
      resourceType: 'Holder',
      id: 'I',
      many: { name: ['abc'], one: 'o' },
      note: 'n',
    });
  });

  test('a list a rule made is a list: the value the profile fixes on it asks no type', () => {
    const fsh = 'Instance: I\nInstanceOf: Holder\n* fixed.name[0] = "abc"\n';
    expect(messages(fsh)).toEqual([]);
    expect(resourceOf(fsh)).toEqual({ resourceType: 'Holder', id: 'I', fixed: { name: ['abc'] } });
    // Each item of the list is checked against the fixed value, not the list as one value.
    const two =
      'Instance: I\nInstanceOf: Holder\n* fixed.name[0] = "abc"\n* fixed.name[1] = "abc"\n';
    expect(messages(two)).toEqual([]);
    expect(resourceOf(two)?.fixed).toEqual({ name: ['abc', 'abc'] });
    // Without an index the rule itself needs the type, and is told on its line.
    expect(messages('Instance: I\nInstanceOf: Holder\n* fixed.name = "abc"\n')).toEqual([
      `3 fixed.name: Part cannot be used: ${gone}`,
    ]);
  });

  test('a definition that was needed and no rule told about is an error of its own, once', () => {
    // No rule names `made.name`: the profile fills it in, and Part cannot say how.
    const one = (name: string) => `Instance: ${name}\nInstanceOf: Maker\n* note = "x"\n`;
    expect(messages(one('I'))).toEqual([`- Part cannot be used: ${gone}`]);
    expect(messages(`${one('I')}\n${one('J')}`)).toEqual([`- Part cannot be used: ${gone}`]);
    // What the profile says itself is filled in as it says: `list` repeats, `made` does not.
    expect(resourceOf(one('I'))).toEqual({
      resourceType: 'Maker',
      id: 'I',
      note: 'x',
      made: { name: 'p' },
      list: [{ name: 'q' }],
    });
  });

  test('a structure of the FSH that did not compile: its error once, and not "not found"', () => {
    const bad = `Bad: Parent Thing cannot be built on: ${gone}`;
    expect(messages('Profile: Bad\nParent: Thing\n\nProfile: P\nParent: Bad\n')).toEqual([
      `1 ${bad}`,
      '4 P: Parent Bad cannot be built on: it did not compile',
    ]);
    // In either order of the two.
    expect(messages('Profile: P\nParent: Bad\n\nProfile: Bad\nParent: Thing\n')).toEqual([
      `4 ${bad}`,
      '1 P: Parent Bad cannot be built on: it did not compile',
    ]);
    expect(
      messages('Profile: Bad\nParent: Thing\n\nInstance: I\nInstanceOf: Bad\n* name = "x"\n'),
    ).toEqual([`1 ${bad}`, '4 InstanceOf Bad cannot be built on: it did not compile']);
    // Named three times, compiled and told once.
    expect(
      messages(
        'Profile: Bad\nParent: Thing\n\nProfile: P\nParent: Bad\n\nProfile: Q\nParent: Bad\n',
      ),
    ).toEqual([
      `1 ${bad}`,
      '4 P: Parent Bad cannot be built on: it did not compile',
      '7 Q: Parent Bad cannot be built on: it did not compile',
    ]);
  });

  test('Parents of the FSH that go in a circle: the one that closes the circle says so', () => {
    expect(messages('Profile: A\nParent: B\n\nProfile: B\nParent: A\n')).toEqual([
      '4 B: Parent A cannot be built on: its Parents go in a circle',
      '1 A: Parent B cannot be built on: it did not compile',
    ]);
    expect(messages('Profile: A\nParent: A\n')).toEqual([
      '1 A: Parent A cannot be built on: its Parents go in a circle',
    ]);
  });

  test('a Parent that was told about is not told again at the end', () => {
    const errors = errorsOf('Profile: P\nParent: Thing\n\nProfile: Q\nParent: Thing\n');
    expect(errors.map((e) => e.message)).toEqual([
      `P: Parent Thing cannot be built on: Unable to resolve base: ${X}Gone`,
      `Q: Parent Thing cannot be built on: Unable to resolve base: ${X}Gone`,
    ]);
  });
});
