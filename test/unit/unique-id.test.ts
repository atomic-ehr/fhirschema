import { describe, expect, it } from 'bun:test';
import type { StructureDefinition } from '../../src/converter/types';
import { DEFAULT_CONFIG, type ValidateSettings, validate } from '../../src/index';
import { type SdRows, sd, testContext } from '../support/sd';

// An id is unique within the resource that holds it (FHIR, "Internal Id Scope"): the ids
// of its elements and of its contained resources are one set, and a resource carried any
// other way — an entry of a Bundle, a parameter — starts a set of its own. fs217, rule
// `unique-id`. DESIGN.md §5.22.
//
// The answers of the Java validator are noted where they differ.

const typed = (code: string, max = '1') => ({ min: 0, max, type: [{ code }] });
const resource = (name: string, rows: SdRows) => sd({ type: name, base: 'DomainResource' }, rows);
const complex = (name: string, rows: SdRows, base = 'Element') =>
  sd({ type: name, kind: 'complex-type', base }, rows);

const NAMED_DOCTOR = 'http://test/StructureDefinition/named-doctor';

// The test's own small model, at the core urls of its types.
const MODEL: StructureDefinition[] = [
  sd({ type: 'Resource', abstract: true }, { 'Resource.id': typed('string') }),
  sd(
    { type: 'DomainResource', abstract: true, base: 'Resource' },
    {
      'DomainResource.contained': typed('Resource', '*'),
      'DomainResource.extension': typed('Extension', '*'),
    },
  ),
  sd(
    { type: 'Element', kind: 'complex-type' },
    { 'Element.id': typed('string'), 'Element.extension': typed('Extension', '*') },
  ),
  complex('BackboneElement', {}),
  complex('Extension', {
    'Extension.url': { min: 1, max: '1', type: [{ code: 'uri' }] },
    'Extension.value[x]': { min: 0, max: '1', type: [{ code: 'string' }] },
  }),
  ...['string', 'uri', 'boolean'].map((name) =>
    sd({ type: name, kind: 'primitive-type', base: 'Element' }),
  ),
  complex('HumanName', { 'HumanName.family': typed('string') }),
  complex('Piece', { 'Piece.path': typed('string') }),
  // An element that happens to be named as the contained resources of a resource are.
  complex('Box', { 'Box.contained': typed('Resource', '*') }),
  resource('Patient', {
    'Patient.box': typed('Box'),
    'Patient.name': typed('HumanName', '*'),
    'Patient.active': typed('boolean'),
    'Patient.nick': typed('string', '*'),
    'Patient.doctor': {
      min: 0,
      max: '1',
      type: [{ code: 'Reference', targetProfile: [NAMED_DOCTOR] }],
    },
  }),
  resource('Doctor', { 'Doctor.name': typed('HumanName', '*') }),
  complex('Reference', { 'Reference.reference': typed('string') }),
  // A profile of Doctor: a reference that allows a Doctor only through it has its target,
  // when the target is at hand, validated against it — a walk of its own.
  sd({ type: 'Doctor', url: NAMED_DOCTOR, base: 'http://hl7.org/fhir/StructureDefinition/Doctor' }),
  // A resource that is not a DomainResource: it has no contained resources.
  sd({ type: 'Bare', base: 'Resource' }, { 'Bare.name': typed('HumanName', '*') }),
  resource('Folder', { 'Folder.item': typed('Resource', '*') }),
  // Shaped as the definition of a structure: the same elements said twice.
  resource('StructureDefinition', {
    'StructureDefinition.snapshot': typed('BackboneElement'),
    'StructureDefinition.snapshot.element': typed('Piece', '*'),
    'StructureDefinition.differential': typed('BackboneElement'),
    'StructureDefinition.differential.element': typed('Piece', '*'),
  }),
];

const run = async (data: unknown, settings?: ValidateSettings) => {
  const ctx = await testContext(MODEL, settings ? { settings } : {});
  return validate(ctx, data);
};
// What the rule says. The model defines no extension, so an extension is unknown as well
// (fs1101): that is not what is looked at here.
const said = async (data: unknown, settings?: ValidateSettings) =>
  (await run(data, settings)).issues
    .filter((i) => i.code === 'fs217')
    .map((i) => `${i.code} @${i.path.join('.')} ${i.got}`);

const name = (id?: string, family = 'A') => ({ ...(id === undefined ? {} : { id }), family });
const ext = (id: string) => ({ id, url: 'http://test/ext', valueString: 'x' });
const patient = (more: Record<string, unknown>) => ({ resourceType: 'Patient', ...more });
const doctor = (id: string, more: Record<string, unknown> = {}) => ({
  resourceType: 'Doctor',
  id,
  ...more,
});

describe('an id is unique within its resource (fs217)', () => {
  it('two elements with one id: each later one is reported, with the place of the first', async () => {
    const result = await run(patient({ name: [name('n'), name('n'), name('n')] }));
    expect(result.issues).toEqual([
      expect.objectContaining({
        code: 'fs217',
        path: ['name', 1],
        got: 'n',
        rule: { rule: 'unique-id' },
        message: "The id 'n' is the id of name.0 too",
      }),
      expect.objectContaining({
        code: 'fs217',
        path: ['name', 2],
        message: "The id 'n' is the id of name.0 too",
      }),
    ]);
  });

  it('ids that differ, and elements without one, are fine', async () => {
    expect(
      await said(
        patient({
          id: 'p',
          name: [name('a'), name('b'), name(), name()],
          extension: [ext('c')],
          active: true,
          _active: { id: 'd' },
        }),
      ),
    ).toEqual([]);
  });

  it('what `_field` says of a primitive is the id of that element — alone, and in a list', async () => {
    expect(await said(patient({ name: [name('x')], active: true, _active: { id: 'x' } }))).toEqual([
      'fs217 @active x',
    ]);
    expect(
      await said(patient({ nick: ['a', 'b', 'c'], _nick: [{ id: 'k' }, null, { id: 'k' }] })),
    ).toEqual(['fs217 @nick.2 k']);
    // An extension of the primitive is an element as any other.
    expect(
      await said(patient({ active: true, _active: { id: 'x', extension: [ext('x')] } })),
    ).toEqual(['fs217 @active.extension.0 x']);
  });

  it('an object under a property no schema names is not an element: its id is not compared', async () => {
    const data = patient({ extra: [{ id: 'a' }, { id: 'a' }], name: [name('a')] });
    // The property is reported on its own, and that is all there is to say.
    expect((await run(data)).issues.map((i) => `${i.code} @${i.path.join('.')}`)).toEqual([
      'fs201 @extra',
    ]);
    expect((await run(data, { skip: [{ rule: 'unknown-element' }] })).issues).toEqual([]);
    // Inside a contained resource too.
    expect(
      await said(patient({ contained: [doctor('d', { extra: { id: 'a' } })], name: [name('a')] }), {
        skip: [{ rule: 'unknown-element' }],
      }),
    ).toEqual([]);
    // `contained` of a resource that has none is such a property.
    expect(
      await said(
        { resourceType: 'Bare', contained: [doctor('a'), doctor('a')], name: [name('a')] },
        { skip: [{ rule: 'unknown-element' }] },
      ),
    ).toEqual([]);
  });

  // A resource built in JavaScript may hold one object in two places; one read from JSON
  // never does. The answer is the same for both.
  it('one object in the place of an element and under a property no schema names is one element', async () => {
    const one = name('a');
    const skip = { skip: [{ rule: 'unknown-element' as const }] };
    expect(await said(patient({ name: [one], extra: one }), skip)).toEqual([]);
    expect(await said(patient({ extra: one, name: [one] }), skip)).toEqual([]);
    expect(
      await said(JSON.parse(JSON.stringify(patient({ name: [one], extra: one }))), skip),
    ).toEqual([]);
    // In two places of an element it is two elements with one id.
    expect(await said(patient({ name: [one, one] }))).toEqual(['fs217 @name.1 a']);
    // Under the unknown property of an element that is walked, too.
    const box = { extra: one };
    expect(await said(patient({ name: [one], box }), skip)).toEqual([]);
  });

  it('an object where a primitive is expected is not an element: the shape is the error', async () => {
    const data = patient({ name: [name('a')], active: { id: 'a' } });
    expect(await said(data)).toEqual([]);
    expect((await run(data)).issues.map((i) => i.code)).not.toEqual([]);
  });

  it('`_field` of a primitive is an element also when Element has no definition here', async () => {
    const ctx = await testContext(MODEL.filter((d) => d.type !== 'Element'));
    const result = await validate(
      ctx,
      patient({ name: [name('x')], active: true, _active: { id: 'x' } }),
    );
    expect(result.issues.filter((i) => i.code === 'fs217').map((i) => i.path.join('.'))).toEqual([
      'active',
    ]);
  });

  // Java: the same (general/5.0/patient-dupl-id-2 of its tests).
  it('an id that is not a string is not compared: its type is the error', async () => {
    expect(await said(patient({ name: [{ id: 5 }, { id: 5 }] }))).toEqual([]);
  });

  it("the resource's own id is not the id of an element", async () => {
    expect(await said(patient({ id: 'p', name: [name('p')] }))).toEqual([]);
  });

  describe('contained resources are within the boundary of their container', () => {
    it('two contained resources with one id', async () => {
      expect(await said(patient({ contained: [doctor('d'), doctor('d')] }))).toEqual([
        'fs217 @contained.1 d',
      ]);
    });

    // Java keeps the ids of contained resources apart from those of elements and reports
    // nothing here; the specification says one set: "a contained resource cannot have the
    // same id as any element in the resource that contains it".
    it('a contained resource with the id of an element of the container', async () => {
      expect(await said(patient({ name: [name('n')], contained: [doctor('n')] }))).toEqual([
        'fs217 @contained.0 n',
      ]);
    });

    it('an element of a contained resource with the id of an element of the container, or of another contained resource', async () => {
      expect(
        await said(patient({ name: [name('n')], contained: [doctor('d', { name: [name('n')] })] })),
      ).toEqual(['fs217 @contained.0.name.0 n']);
      expect(
        await said(
          patient({
            contained: [doctor('d1', { name: [name('n')] }), doctor('d2', { name: [name('n')] })],
          }),
        ),
      ).toEqual(['fs217 @contained.1.name.0 n']);
    });

    // The target of a reference that is at hand is validated against the profile the
    // reference asks for: that walk is a trial, and the ids it passes are not counted again.
    it('a contained resource walked once more, as the target of a reference, is counted once', async () => {
      const referred = (own: unknown[]) =>
        patient({
          name: own,
          doctor: { reference: '#d' },
          contained: [doctor('d', { name: [name('a')] })],
        });
      expect(await said(referred([]))).toEqual([]);
      expect(await said(referred([name('b')]))).toEqual([]);
      expect(await said(referred([name('a')]))).toEqual(['fs217 @contained.0.name.0 a']);
    });

    it('a repeat inside one contained resource is said once', async () => {
      expect(
        await said(patient({ contained: [doctor('d', { name: [name('n'), name('n')] })] })),
      ).toEqual(['fs217 @contained.0.name.1 n']);
    });
  });

  describe('a resource carried any other way starts a set of its own', () => {
    const folder = (item: unknown[], more: Record<string, unknown> = {}) => ({
      resourceType: 'Folder',
      item,
      ...more,
    });

    it('the same id in two carried resources, and in the carrier, is no repeat', async () => {
      expect(
        await said(
          folder(
            [patient({ id: 'p', name: [name('n')] }), patient({ id: 'p', name: [name('n')] })],
            {
              extension: [ext('n')],
            },
          ),
        ),
      ).toEqual([]);
    });

    it('contained resources are those at `contained` of a resource: an element of that name elsewhere carries', async () => {
      expect(
        await said(patient({ name: [name('n')], box: { contained: [doctor('n'), doctor('n')] } })),
      ).toEqual([]);
    });

    it('a repeat inside one carried resource is reported there, its contained resources included', async () => {
      expect(
        await said(
          folder([patient({ name: [name('a')] }), patient({ name: [name('n'), name('n')] })]),
        ),
      ).toEqual(['fs217 @item.1.name.1 n']);
      expect(
        await said(folder([patient({ name: [name('n')], contained: [doctor('n')] })])),
      ).toEqual(['fs217 @item.0.contained.0 n']);
    });
  });

  describe('`idScopes`: the content of a place named there has ids of its own', () => {
    const definition = (snapshot: unknown, differential: unknown) => ({
      resourceType: 'StructureDefinition',
      snapshot,
      differential,
    });
    const elements = (...ids: string[]) => ({ element: ids.map((id) => ({ id, path: id })) });

    it('by default the snapshot of a StructureDefinition: its ids are those of the differential again', async () => {
      expect(DEFAULT_CONFIG.idScopes).toEqual(['StructureDefinition.snapshot']);
      expect(await said(definition(elements('a', 'a.b'), elements('a', 'a.b')))).toEqual([]);
    });

    it('a repeat inside the place, and outside it, is still reported', async () => {
      expect(await said(definition(elements('a', 'a'), elements('a')))).toEqual([
        'fs217 @snapshot.element.1 a',
      ]);
      expect(await said(definition(elements('a'), elements('a', 'a')))).toEqual([
        'fs217 @differential.element.1 a',
      ]);
    });

    it('the element at the place is itself outside: only what it holds has ids of its own', async () => {
      expect(
        await said(definition({ id: 's', ...elements('a') }, { id: 's', ...elements('a') })),
      ).toEqual(['fs217 @differential s']);
    });

    it('a place that repeats: each item is outside, and what each holds has ids of its own', async () => {
      const item = (id: string, inner: string) => ({ id, _family: { id: inner } });
      const settings = { idScopes: ['Patient.name'] };
      expect(await said(patient({ name: [item('a', 'x'), item('b', 'x')] }), settings)).toEqual([]);
      expect(await said(patient({ name: [item('a', 'x'), item('a', 'y')] }), settings)).toEqual([
        'fs217 @name.1 a',
      ]);
      // An item is outside, as the rest of the resource is.
      expect(
        await said(patient({ extension: [ext('a')], name: [item('a', 'x')] }), settings),
      ).toEqual(['fs217 @name.0 a']);
    });

    it('a place inside a place: an element belongs to the nearest one above it', async () => {
      const piece = (id: string) => ({ _path: { id } });
      const twice = definition({ element: [piece('x'), piece('x')] }, { element: [] });
      expect(await said(twice)).toEqual(['fs217 @snapshot.element.1.path x']);
      expect(
        await said(twice, {
          idScopes: ['StructureDefinition.snapshot', 'StructureDefinition.snapshot.element'],
        }),
      ).toEqual([]);
    });

    it('two places are two sets', async () => {
      expect(
        await said(definition(elements('a'), elements('a')), {
          idScopes: ['StructureDefinition.snapshot', 'StructureDefinition.differential'],
        }),
      ).toEqual([]);
    });

    it('a place names an element: the type of a resource alone names none', async () => {
      const data = patient({ name: [name('n')], contained: [doctor('n')] });
      expect(await said(data, { idScopes: ['Patient'] })).toEqual(['fs217 @contained.0 n']);
    });

    it('the same place in two contained resources is two sets', async () => {
      expect(
        await said(
          patient({
            contained: [
              definition(elements('a'), elements()),
              definition(elements('a'), elements()),
            ],
          }),
        ),
      ).toEqual([]);
    });

    it('a place is named from the resource the element is in, a contained one too', async () => {
      const inside = (settings?: ValidateSettings) =>
        said(patient({ contained: [definition(elements('a'), elements('a'))] }), settings);
      expect(await inside()).toEqual([]);
      expect(await inside({ idScopes: ['Patient.snapshot'] })).toEqual([
        'fs217 @contained.0.differential.element.0 a',
      ]);
    });

    it('the setting is the list: without the place the ids are one set, with another place that one', async () => {
      const twice = definition(elements('a'), elements('a'));
      expect(await said(twice, { idScopes: [] })).toEqual(['fs217 @differential.element.0 a']);
      expect(await said(twice, { idScopes: ['StructureDefinition.differential'] })).toEqual([]);
      // A place is the type of the resource and the names down to the element.
      expect(await said(twice, { idScopes: ['Patient.snapshot'] })).toEqual([
        'fs217 @differential.element.0 a',
      ]);
    });
  });

  it('`skip` of the rule `unique-id` turns the check off', async () => {
    const twice = patient({ name: [name('n'), name('n')], contained: [doctor('d'), doctor('d')] });
    expect(await said(twice)).toEqual(['fs217 @name.1 n', 'fs217 @contained.1 d']);
    expect(await said(twice, { skip: [{ rule: 'unique-id' }] })).toEqual([]);
  });
});
