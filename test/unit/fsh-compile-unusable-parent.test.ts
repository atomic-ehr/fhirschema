// A Parent or an InstanceOf that is there but cannot be built on — a base of it is not
// found, is of another version, or its bases go in a circle — is an error that says why,
// not "is not found": the definition was found.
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
  // A definition that can be built on, with an element of a type that cannot.
  {
    ...resource('Holder', ''),
    base: undefined,
    elements: { part: { type: 'Part' }, note: { type: 'string' } },
  } as FHIRSchema,
  {
    ...resource('Part', `${X}Gone`),
    kind: 'complex-type',
    elements: { name: { type: 'string' } },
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

  test('a type no rule names, read on the way of a path, is an error of its own, once', () => {
    const errors = errorsOf(
      'Profile: P\nParent: Holder\n* part.name 1..1\n\nProfile: Q\nParent: Holder\n* part.name 1..1\n',
    );
    const why = `Part cannot be built on: Unable to resolve base: ${X}Gone`;
    expect(errors.filter((e) => e.message === why)).toEqual([{ message: why }]);
  });

  test('a Parent that was told about is not told again at the end', () => {
    const errors = errorsOf('Profile: P\nParent: Thing\n\nProfile: Q\nParent: Thing\n');
    expect(errors.map((e) => e.message)).toEqual([
      `P: Parent Thing cannot be built on: Unable to resolve base: ${X}Gone`,
      `Q: Parent Thing cannot be built on: Unable to resolve base: ${X}Gone`,
    ]);
  });
});
