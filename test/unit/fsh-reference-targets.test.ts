// The targets of a reference in an Instance: a target that is an abstract type
// (`Reference(Resource)`) allows the Instances of the types based on it — told by the
// definitions, not by the name of the type.
import { beforeAll, describe, expect, test } from 'bun:test';
import type { FHIRSchema } from '../../src/converter/types';
import { compileFsh } from '../../src/fsh/compile';
import { createFshParser, type FshParser } from '../../src/fsh/parse';

const X = 'http://x.org/StructureDefinition/';
const type = (name: string, base: string | undefined, more: object = {}): FHIRSchema =>
  ({
    url: `${X}${name}`,
    name,
    type: name,
    kind: 'resource',
    class: 'resource',
    derivation: 'specialization',
    ...(base ? { base: `${X}${base}` } : {}),
    ...more,
  }) as FHIRSchema;
const to = (...names: string[]) => ({
  type: 'Reference',
  refers: names.map((name) => ({ profile: `${X}${name}` })),
});

const SCHEMAS: FHIRSchema[] = [
  type('Root', undefined, { abstract: true }),
  type('Narrated', 'Root', { abstract: true }),
  type('Note', 'Narrated'),
  type('Plain', 'Root'),
  // A profile on the abstract type: as a target it allows what the type allows.
  type('AnyNarrated', 'Narrated', { type: 'Narrated', derivation: 'constraint' }),
  type('Orphan', undefined, { type: 'Lost', derivation: 'constraint' }),
  // bases that cannot be walked to the end: one is not found, one is its own base
  type('Cut', 'Missing'),
  type('Loop', 'Loop'),
  type('Reference', undefined, {
    kind: 'complex-type',
    elements: { reference: { type: 'string' } },
  }),
  type('string', undefined, { kind: 'primitive-type' }),
  type('Holder', 'Root', {
    elements: {
      any: to('Root'),
      narrated: to('Narrated'),
      profiled: to('AnyNarrated'),
      note: to('Note'),
      unknown: to('Nowhere'),
      orphan: to('Orphan'),
    },
  }),
];
const resolve = (ref: string): FHIRSchema | undefined =>
  SCHEMAS.find((s) => s.name === ref || s.url === ref);

describe('FSH: a reference to an Instance, by the targets of the element', () => {
  let parser: FshParser;
  beforeAll(async () => {
    parser = await createFshParser();
  });
  const compiled = (element: string, target: string) =>
    compileFsh(
      parser.parse([
        {
          path: 'input.fsh',
          content: `Instance: N\nInstanceOf: Note\n\nInstance: P\nInstanceOf: Plain\n\nInstance: H\nInstanceOf: Holder\n* ${element} = Reference(${target})\n`,
        },
      ]).docs,
      { canonical: 'http://example.org', resolve },
    );
  const errors = (element: string, target: string) =>
    compiled(element, target).errors.map((e) => `${e.line} ${e.message}`);
  const refused = (target: string, ...allowed: string[]) => [
    `9 The type "Reference(${target})" does not match any of the allowed types: ${allowed.map((a) => `Reference(${X}${a})`).join(', ')}`,
  ];

  test('an abstract type allows the types based on it, and no other', () => {
    expect(errors('any', 'N')).toEqual([]);
    expect(errors('any', 'P')).toEqual([]);
    expect(errors('narrated', 'N')).toEqual([]);
    expect(errors('narrated', 'P')).toEqual(refused('Plain', 'Narrated'));
    expect(compiled('narrated', 'N').instances.at(-1)?.resource).toEqual({
      resourceType: 'Holder',
      id: 'H',
      narrated: { reference: 'Note/N' },
    });
  });

  test('a profile on an abstract type allows what the type allows', () => {
    expect(errors('profiled', 'N')).toEqual([]);
    expect(errors('profiled', 'P')).toEqual(refused('Plain', 'AnyNarrated'));
  });

  test('a type that is not abstract allows itself only', () => {
    expect(errors('note', 'N')).toEqual([]);
    expect(errors('note', 'P')).toEqual(refused('Plain', 'Note'));
  });

  test('a target without a definition is not judged', () => {
    expect(errors('unknown', 'P')).toEqual([]);
  });

  const about = (instanceOf: string, element: string) =>
    compileFsh(
      parser.parse([
        {
          path: 'input.fsh',
          content: `Instance: U\nInstanceOf: ${instanceOf}\n\nInstance: H\nInstanceOf: Holder\n* ${element} = Reference(U)\n`,
        },
      ]).docs,
      { canonical: 'http://example.org', resolve },
    ).errors.map((e) => `${e.line} ${e.message}`);

  test('an Instance whose type is not found has its own error, and no other', () => {
    const notFound = ['1 InstanceOf Missing is not found'];
    expect(about('Missing', 'narrated')).toEqual(notFound);
    expect(about('Missing', 'note')).toEqual(notFound);
  });

  // `Orphan` is a profile of `Lost`, and `Lost` has no definition: its bases are not known.
  test('a type without a definition: an abstract target cannot tell, a type of its own refuses', () => {
    expect(about('Orphan', 'narrated')).toEqual([]);
    expect(about('Orphan', 'profiled')).toEqual([]);
    expect(about('Orphan', 'note')).toEqual([
      `6 The type "Reference(Lost)" does not match any of the allowed types: Reference(${X}Note)`,
    ]);
  });

  test('bases not walked to the end — one is not found, they go in a circle — refuse nothing', () => {
    for (const of of ['Cut', 'Loop']) {
      const own = about(of, 'any');
      expect(own).toHaveLength(1);
      expect(own[0]).toStartWith(`1 InstanceOf ${of} cannot be built on: `);
      expect(about(of, 'narrated')).toEqual(own);
      expect(about(of, 'profiled')).toEqual(own);
      expect(about(of, 'orphan')).toEqual(own);
      // a type that is not abstract allows itself only, whatever the bases
      expect(about(of, 'note')).toEqual([
        ...own,
        `6 The type "Reference(${of})" does not match any of the allowed types: Reference(${X}Note)`,
      ]);
    }
  });

  // Whether `Lost` is abstract is not known; `Plain` is based on `Root` alone, and that is told.
  test('a target that is a profile of a type without a definition: bases walked to the end tell', () => {
    expect(errors('orphan', 'P')).toEqual(refused('Plain', 'Orphan'));
  });
});
