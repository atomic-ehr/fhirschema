import { describe, expect, it } from 'bun:test';
import { generateSnapshot } from '../../src/converter/snapshot';
import type { StructureDefinition, StructureDefinitionElement } from '../../src/converter/types';

// Two slices of one element constrain the same child path. `component:a.code` and
// `component:b.code` share (path, sliceName) and are different elements: both must be in
// the snapshot, each with its own constraint.

function sd(args: {
  url: string;
  type: string;
  baseDefinition?: string;
  derivation?: string;
  elements: StructureDefinitionElement[];
}): StructureDefinition {
  return {
    resourceType: 'StructureDefinition',
    url: args.url,
    name: args.url.split('/').pop() as string,
    status: 'active',
    kind: 'resource',
    type: args.type,
    ...(args.baseDefinition ? { baseDefinition: args.baseDefinition } : {}),
    ...(args.derivation ? { derivation: args.derivation } : {}),
    differential: { element: [{ path: args.type }, ...args.elements] },
  } as StructureDefinition;
}

// Slice-aware id of every row, read off the row order.
function ids(elements: StructureDefinitionElement[]): string[] {
  const stack: Array<{ path: string; sliceName?: string }> = [];
  return elements.map((el) => {
    while (stack.length > 0 && !el.path.startsWith(`${stack[stack.length - 1].path}.`)) stack.pop();
    stack.push({ path: el.path, sliceName: el.sliceName });
    const segments = el.path.split('.');
    return segments
      .map((segment, i) => {
        const entry = stack.find((s) => s.path === segments.slice(0, i + 1).join('.'));
        return entry?.sliceName ? `${segment}:${entry.sliceName}` : segment;
      })
      .join('.');
  });
}

const observation = sd({
  url: 'http://example.org/StructureDefinition/Observation',
  type: 'Observation',
  elements: [
    { path: 'Observation.component', min: 0, max: '*', type: [{ code: 'BackboneElement' }] },
    { path: 'Observation.component.code', min: 1, max: '1', type: [{ code: 'CodeableConcept' }] },
    { path: 'Observation.component.note', min: 0, max: '1', type: [{ code: 'string' }] },
  ],
});

const pattern = (code: string) => ({ coding: [{ system: 'urn:s', code }] });

const profile = sd({
  url: 'http://example.org/StructureDefinition/bp',
  type: 'Observation',
  baseDefinition: observation.url,
  derivation: 'constraint',
  elements: [
    {
      path: 'Observation.component',
      slicing: { discriminator: [{ type: 'pattern', path: 'code' }], rules: 'open' },
    },
    { path: 'Observation.component', sliceName: 'a', min: 1, max: '1' },
    { path: 'Observation.component.code', patternCodeableConcept: pattern('a') },
    { path: 'Observation.component', sliceName: 'b', min: 1, max: '1' },
    { path: 'Observation.component.code', patternCodeableConcept: pattern('b') },
  ],
});

describe('generateSnapshot: rows under different slices are different rows', () => {
  it('keeps the constrained child of every slice', async () => {
    const out = await generateSnapshot(profile, { resolver: { [observation.url]: observation } });
    const elements = out.snapshot?.element ?? [];
    const byId = new Map(ids(elements).map((id, i) => [id, elements[i]]));

    const a = byId.get('Observation.component:a.code') as Record<string, unknown> | undefined;
    const b = byId.get('Observation.component:b.code') as Record<string, unknown> | undefined;
    expect(a?.patternCodeableConcept).toEqual(pattern('a'));
    expect(b?.patternCodeableConcept).toEqual(pattern('b'));
  });

  it('still emits one row per id', async () => {
    const out = await generateSnapshot(profile, { resolver: { [observation.url]: observation } });
    const all = ids(out.snapshot?.element ?? []);
    expect(new Set(all).size).toBe(all.length);
  });
});

// Shared fixtures for the cases below: a resource with a datatype element and a
// recursive backbone, and the types they use.
const element = sd({
  url: 'http://hl7.org/fhir/StructureDefinition/Element',
  type: 'Element',
  elements: [
    { path: 'Element.id', min: 0, max: '1', type: [{ code: 'string' }] },
    { path: 'Element.extension', min: 0, max: '*', type: [{ code: 'Extension' }] },
  ],
});
const backbone = sd({
  url: 'http://hl7.org/fhir/StructureDefinition/BackboneElement',
  type: 'BackboneElement',
  baseDefinition: element.url,
  derivation: 'specialization',
  elements: [
    { path: 'BackboneElement.modifierExtension', min: 0, max: '*', type: [{ code: 'Extension' }] },
  ],
});
const coding = sd({
  url: 'http://hl7.org/fhir/StructureDefinition/Coding',
  type: 'Coding',
  baseDefinition: element.url,
  derivation: 'specialization',
  elements: [
    { path: 'Coding.system', min: 0, max: '1', type: [{ code: 'uri' }] },
    { path: 'Coding.code', min: 0, max: '1', type: [{ code: 'code' }] },
    { path: 'Coding.display', min: 0, max: '1', type: [{ code: 'string' }] },
  ],
});
const codeableConcept = sd({
  url: 'http://hl7.org/fhir/StructureDefinition/CodeableConcept',
  type: 'CodeableConcept',
  baseDefinition: element.url,
  derivation: 'specialization',
  elements: [
    { path: 'CodeableConcept.coding', min: 0, max: '*', type: [{ code: 'Coding' }] },
    { path: 'CodeableConcept.text', min: 0, max: '1', type: [{ code: 'string' }] },
  ],
});
const thing = sd({
  url: 'http://example.org/StructureDefinition/Thing',
  type: 'Thing',
  elements: [
    { path: 'Thing.code', min: 0, max: '1', type: [{ code: 'CodeableConcept' }] },
    { path: 'Thing.part', min: 0, max: '*', type: [{ code: 'BackboneElement' }] },
    { path: 'Thing.part.name', min: 1, max: '1', type: [{ code: 'string' }] },
    { path: 'Thing.part.part', min: 0, max: '*', contentReference: '#Thing.part' },
    { path: 'Thing.note', min: 0, max: '1', type: [{ code: 'string' }] },
  ],
});
const types = {
  [element.url]: element,
  [backbone.url]: backbone,
  [coding.url]: coding,
  [codeableConcept.url]: codeableConcept,
  [thing.url]: thing,
};
const snapshotIds = async (profileSd: StructureDefinition): Promise<string[]> =>
  ids((await generateSnapshot(profileSd, { resolver: types })).snapshot?.element ?? []);

describe('generateSnapshot: slices are materialized and expanded', () => {
  it('a slice of a datatype child gets the type and all children of that type', async () => {
    // Like R4 `bmi`: Observation.code.coding:BMICode with only system + code constrained.
    const out = await snapshotIds(
      sd({
        url: 'http://example.org/StructureDefinition/p1',
        type: 'Thing',
        baseDefinition: thing.url,
        derivation: 'constraint',
        elements: [
          { path: 'Thing.code.coding', slicing: { rules: 'open' } },
          { path: 'Thing.code.coding', sliceName: 'main', min: 1, max: '1' },
          { path: 'Thing.code.coding.system', min: 1, fixedUri: 'urn:s' },
        ],
      }),
    );
    expect(out.filter((id) => id.startsWith('Thing.code'))).toEqual([
      'Thing.code',
      'Thing.code.id',
      'Thing.code.extension',
      'Thing.code.coding',
      'Thing.code.coding:main',
      'Thing.code.coding:main.id',
      'Thing.code.coding:main.extension',
      'Thing.code.coding:main.system',
      'Thing.code.coding:main.code',
      'Thing.code.coding:main.display',
      'Thing.code.text',
    ]);
  });

  it('a slice of a contentReference element gets the referenced children', async () => {
    const out = await snapshotIds(
      sd({
        url: 'http://example.org/StructureDefinition/p2',
        type: 'Thing',
        baseDefinition: thing.url,
        derivation: 'constraint',
        elements: [
          { path: 'Thing.part', sliceName: 'a', min: 1, max: '1' },
          { path: 'Thing.part.part', sliceName: 'x', max: '1' },
          { path: 'Thing.part.part.name', fixedString: 'x' },
        ],
      }),
    );
    expect(out.filter((id) => id.startsWith('Thing.part:a.part:x'))).toEqual([
      'Thing.part:a.part:x',
      'Thing.part:a.part:x.id',
      'Thing.part:a.part:x.extension',
      'Thing.part:a.part:x.modifierExtension',
      'Thing.part:a.part:x.name',
      'Thing.part:a.part:x.part',
    ]);
  });

  it('a slice starts from the sliced element as the BASE has it, not as the same profile constrains it', async () => {
    // The profile makes `part.name` mustSupport on the unsliced element and adds a slice.
    // The slice row inherits the base definition's `name`, without that mustSupport.
    const out = await generateSnapshot(
      sd({
        url: 'http://example.org/StructureDefinition/p3',
        type: 'Thing',
        baseDefinition: thing.url,
        derivation: 'constraint',
        elements: [
          { path: 'Thing.part', slicing: { rules: 'open' } },
          { path: 'Thing.part.name', mustSupport: true },
          { path: 'Thing.part', sliceName: 'a', min: 1, max: '1' },
          { path: 'Thing.part.part', max: '0' },
        ],
      }),
      { resolver: types },
    );
    const elements = out.snapshot?.element ?? [];
    const byId = new Map(ids(elements).map((id, i) => [id, elements[i]]));
    expect(byId.get('Thing.part.name')?.mustSupport).toBe(true);
    const sliced = byId.get('Thing.part:a.name');
    expect(sliced).toBeDefined();
    expect(sliced?.mustSupport).toBeUndefined();
    expect(sliced?.type).toEqual([{ code: 'string' }]);
  });
});

describe('generateSnapshot: row order', () => {
  it('children come in the order their type defines them, inherited ones first', async () => {
    const out = await snapshotIds(
      sd({
        url: 'http://example.org/StructureDefinition/p4',
        type: 'Thing',
        baseDefinition: thing.url,
        derivation: 'constraint',
        elements: [
          { path: 'Thing.code.text', mustSupport: true },
          { path: 'Thing.part.name', mustSupport: true },
        ],
      }),
    );
    expect(out).toEqual([
      'Thing',
      'Thing.code',
      'Thing.code.id',
      'Thing.code.extension',
      'Thing.code.coding',
      'Thing.code.text',
      'Thing.part',
      'Thing.part.id',
      'Thing.part.extension',
      'Thing.part.modifierExtension',
      'Thing.part.name',
      'Thing.part.part',
      'Thing.note',
    ]);
  });

  it('a prohibited element keeps its place and becomes 0..0', async () => {
    const out = await generateSnapshot(
      sd({
        url: 'http://example.org/StructureDefinition/p5',
        type: 'Thing',
        baseDefinition: thing.url,
        derivation: 'constraint',
        elements: [{ path: 'Thing.code', max: '0' }],
      }),
      { resolver: types },
    );
    const elements = out.snapshot?.element ?? [];
    // `Thing.code` stays second, before `Thing.part` — not appended after `Thing.note`.
    expect(elements.map((e) => e.path).filter((path) => path.split('.').length === 2)).toEqual([
      'Thing.code',
      'Thing.part',
      'Thing.note',
    ]);
    expect(elements[1]).toMatchObject({ min: 0, max: '0', type: [{ code: 'CodeableConcept' }] });
  });
});
