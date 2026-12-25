// An Instance given as the value of an element: what is written depends on whether the type
// of the element is the type of a resource — told by the definition of the type (`kind`),
// not by its name.
import { beforeAll, describe, expect, test } from 'bun:test';
import type { FHIRSchema } from '../../src/converter/types';
import { compileFsh } from '../../src/fsh/compile';
import { createFshParser, type FshParser } from '../../src/fsh/parse';

const X = 'http://x.org/StructureDefinition/';
const type = (name: string, kind: string, more: object = {}): FHIRSchema =>
  ({
    url: `${X}${name}`,
    name,
    type: name,
    kind,
    class: kind === 'resource' ? 'resource' : 'type',
    derivation: 'specialization',
    ...more,
  }) as FHIRSchema;

const SCHEMAS: FHIRSchema[] = [
  type('Root', 'resource', { abstract: true }),
  type('Note', 'resource', { base: `${X}Root`, elements: { text: { type: 'string' } } }),
  type('Part', 'complex-type', { elements: { text: { type: 'string' } } }),
  type('integer', 'primitive-type'),
  type('string', 'primitive-type'),
  type('Holder', 'resource', {
    base: `${X}Root`,
    elements: { count: { type: 'integer' }, inner: { type: 'Root' }, part: { type: 'Part' } },
  }),
];
const resolve = (ref: string): FHIRSchema | undefined =>
  SCHEMAS.find((s) => s.name === ref || s.url === ref);

describe('FSH: an Instance as the value of an element', () => {
  let parser: FshParser;
  beforeAll(async () => {
    parser = await createFshParser();
  });
  // Two Instances of Note — one named like a number — and a Holder with one rule.
  const holder = (rule: string) => {
    const { instances, errors } = compileFsh(
      parser.parse([
        {
          path: 'input.fsh',
          content: `Instance: 39252\nInstanceOf: Note\n* text = "t"\n\nInstance: N\nInstanceOf: Note\n* text = "n"\n\nInstance: H\nInstanceOf: Holder\n${rule}\n`,
        },
      ]).docs,
      { canonical: 'http://example.org', resolve },
    );
    return { resource: instances.at(-1)?.resource, errors: errors.map((e) => e.message) };
  };

  test('an element of a resource type takes the Instance whole', () => {
    expect(holder('* inner = N')).toEqual({
      resource: {
        resourceType: 'Holder',
        id: 'H',
        inner: { resourceType: 'Note', id: 'N', text: 'n' },
      },
      errors: [],
    });
  });

  test('a number that names an Instance is the Instance only where a resource stands', () => {
    expect(holder('* inner = 39252')).toEqual({
      resource: {
        resourceType: 'Holder',
        id: 'H',
        inner: { resourceType: 'Note', id: '39252', text: 't' },
      },
      errors: [],
    });
    // `integer` has a definition and is not a resource: the number stays a number.
    expect(holder('* count = 39252')).toEqual({
      resource: { resourceType: 'Holder', id: 'H', count: 39252 },
      errors: [],
    });
  });

  test('an element of a type that is not a resource takes its content, not what makes it a resource', () => {
    expect(holder('* part = N')).toEqual({
      resource: { resourceType: 'Holder', id: 'H', part: { text: 'n' } },
      errors: [],
    });
  });
});
