import { beforeAll, describe, expect, it } from 'bun:test';
import { withCurrentShapes } from '../../src/converter/legacy-shapes';
import type { FHIRSchema, StructureDefinition } from '../../src/converter/types';
import { translate, validate } from '../../src/index';
import { packageAvailable, packageContext, packageDefinitions } from '../support/sd';

// STU3 writes the type profile, the reference targets and the value set of a binding in
// another shape than R4 and later. The converter reads both (src/converter/legacy-shapes.ts,
// docs/converter-status.md §24).

const CORE = 'http://hl7.org/fhir/StructureDefinition/';
const sd = (element: unknown[]): StructureDefinition =>
  ({
    resourceType: 'StructureDefinition',
    url: 'http://example.org/StructureDefinition/my-thing',
    name: 'MyThing',
    status: 'draft',
    fhirVersion: '3.0.2',
    kind: 'resource',
    abstract: false,
    type: 'Basic',
    baseDefinition: `${CORE}Basic`,
    derivation: 'constraint',
    differential: { element },
  }) as unknown as StructureDefinition;
const rows = (definition: StructureDefinition) =>
  definition.differential?.element as unknown as Array<Record<string, unknown>>;

describe('withCurrentShapes: the STU3 shape of an element', () => {
  it('a type profile and a target profile written as one uri become lists', () => {
    const out = withCurrentShapes(
      sd([
        { path: 'Basic.extension', type: [{ code: 'Extension', profile: `${CORE}birthPlace` }] },
        { path: 'Basic.subject', type: [{ code: 'Reference', targetProfile: `${CORE}Patient` }] },
      ]),
    );
    expect(rows(out).map((row) => row.type)).toEqual([
      [{ code: 'Extension', profile: [`${CORE}birthPlace`] }],
      [{ code: 'Reference', targetProfile: [`${CORE}Patient`] }],
    ]);
  });

  it('`Reference` once per target is one Reference with the targets, in order', () => {
    const out = withCurrentShapes(
      sd([
        {
          path: 'Basic.product[x]',
          type: [
            { code: 'Reference', targetProfile: `${CORE}Medication` },
            { code: 'Reference', targetProfile: `${CORE}Substance` },
            { code: 'CodeableConcept' },
          ],
        },
      ]),
    );
    expect(rows(out)[0]?.type).toEqual([
      { code: 'Reference', targetProfile: [`${CORE}Medication`, `${CORE}Substance`] },
      { code: 'CodeableConcept' },
    ]);
  });

  it('entries that differ in more than the target stay apart', () => {
    const out = withCurrentShapes(
      sd([
        {
          path: 'Basic.subject',
          type: [
            { code: 'Reference', targetProfile: `${CORE}Patient` },
            { code: 'Reference', targetProfile: `${CORE}Group`, aggregation: ['contained'] },
            { code: 'Reference', profile: `${CORE}my-reference`, targetProfile: `${CORE}Device` },
          ],
        },
      ]),
    );
    expect(rows(out)[0]?.type).toEqual([
      { code: 'Reference', targetProfile: [`${CORE}Patient`] },
      { code: 'Reference', aggregation: ['contained'], targetProfile: [`${CORE}Group`] },
      {
        code: 'Reference',
        profile: [`${CORE}my-reference`],
        targetProfile: [`${CORE}Device`],
      },
    ]);
  });

  it('the value set of a binding: `valueSetReference.reference` or `valueSetUri`', () => {
    const out = withCurrentShapes(
      sd([
        {
          path: 'Basic.code',
          binding: {
            strength: 'required',
            valueSetReference: { reference: 'http://example.org/ValueSet/a' },
          },
        },
        {
          path: 'Basic.language',
          binding: { strength: 'extensible', valueSetUri: 'http://example.org/ValueSet/b' },
        },
      ]),
    );
    expect(rows(out).map((row) => row.binding)).toEqual([
      { strength: 'required', valueSet: 'http://example.org/ValueSet/a' },
      { strength: 'extensible', valueSet: 'http://example.org/ValueSet/b' },
    ]);
  });

  it('a reference that says more than the url is kept next to `valueSet`', () => {
    const reference = { reference: 'http://example.org/ValueSet/a', display: 'Codes' };
    const out = withCurrentShapes(
      sd([{ path: 'Basic.code', binding: { strength: 'required', valueSetReference: reference } }]),
    );
    expect(rows(out)[0]?.binding).toEqual({
      strength: 'required',
      valueSet: 'http://example.org/ValueSet/a',
      valueSetReference: reference,
    });
  });

  it('a binding that names no value set, or names it the current way, is left alone', () => {
    const none = { strength: 'example', description: 'anything' };
    const both = {
      strength: 'required',
      valueSet: 'http://example.org/ValueSet/now',
      valueSetUri: 'x',
    };
    const input = sd([
      { path: 'Basic.code', binding: none },
      { path: 'Basic.language', binding: both },
    ]);
    const out = withCurrentShapes(input);
    expect(out).toBe(input);
    expect(rows(out).map((row) => row.binding)).toEqual([none, both]);
  });

  it('a definition in the current shape is returned as it is — the same object', () => {
    const current = sd([
      { path: 'Basic.subject', type: [{ code: 'Reference', targetProfile: [`${CORE}Patient`] }] },
      { path: 'Basic.code', binding: { strength: 'required', valueSet: 'http://example.org/v' } },
    ]);
    expect(withCurrentShapes(current)).toBe(current);
    const bare = {
      resourceType: 'StructureDefinition',
      url: 'x',
    } as unknown as StructureDefinition;
    expect(withCurrentShapes(bare)).toBe(bare);
  });

  it('the input is not changed', () => {
    const input = sd([
      { path: 'Basic.subject', type: [{ code: 'Reference', targetProfile: `${CORE}Patient` }] },
    ]);
    const before = JSON.stringify(input);
    expect(withCurrentShapes(input)).not.toBe(input);
    expect(JSON.stringify(input)).toBe(before);
  });
});

describe('translate() of a definition in the STU3 shape', () => {
  const schema = translate(
    sd([
      {
        path: 'Basic.extension',
        sliceName: 'place',
        max: '1',
        type: [{ code: 'Extension', profile: `${CORE}birthPlace` }],
      },
      {
        path: 'Basic.subject',
        type: [
          { code: 'Reference', targetProfile: `${CORE}Patient` },
          { code: 'Reference', targetProfile: `${CORE}Group` },
        ],
      },
      {
        path: 'Basic.code',
        binding: {
          strength: 'required',
          valueSetReference: { reference: 'http://example.org/ValueSet/a' },
        },
      },
    ]),
  ) as unknown as {
    elements: Record<
      string,
      { refers?: unknown; binding?: unknown; slices?: Record<string, { url?: string }> }
    >;
  };

  it('a slice of extensions has the url of its extension (it was "h")', () => {
    expect(schema.elements.extension?.slices?.place?.url).toBe(`${CORE}birthPlace`);
  });

  it('the targets of a reference, in order', () => {
    expect(schema.elements.subject?.refers).toEqual([
      { profile: `${CORE}Patient` },
      { profile: `${CORE}Group` },
    ]);
  });

  it('the binding has `valueSet`', () => {
    expect(schema.elements.code?.binding).toEqual({
      strength: 'required',
      valueSet: 'http://example.org/ValueSet/a',
    });
  });
});

const STU3 = 'hl7.fhir.r3.core@3.0.2';
describe.skipIf(!packageAvailable(STU3))('the STU3 core (3.0.2), as translated', () => {
  // Every definition of the package, as the context translates it.
  const map = new Map<string, FHIRSchema>();
  beforeAll(async () => {
    const ctx = await packageContext([STU3]);
    for (const { url } of packageDefinitions(STU3)) {
      const schema = await ctx.fhirschema.resolve(url as string);
      if (schema) map.set(url as string, schema as FHIRSchema);
    }
  });
  const schemaOf = (url: string) => map.get(url);
  const elements = (name: string) =>
    (schemaOf(`${CORE}${name}`) as unknown as { elements: Record<string, Record<string, unknown>> })
      .elements;

  it('every binding with a value set states it as `valueSet`', () => {
    let bindings = 0;
    let legacy = 0;
    const walk = (node: Record<string, unknown>) => {
      const binding = node.binding as Record<string, unknown> | undefined;
      if (binding) {
        bindings++;
        if ('valueSetReference' in binding || 'valueSetUri' in binding) legacy++;
      }
      for (const child of Object.values((node.elements ?? {}) as Record<string, never>))
        walk(child);
    };
    for (const schema of map.values()) walk(schema as never);
    expect(bindings).toBeGreaterThan(900);
    expect(legacy).toBe(0);
    expect(elements('Patient').gender?.binding).toMatchObject({
      strength: 'required',
      valueSet: 'http://hl7.org/fhir/ValueSet/administrative-gender',
    });
  });

  it('a choice lists each type once, and a Reference keeps all its targets', () => {
    const activity = elements('ActivityDefinition');
    expect(activity.product?.choices).toEqual(['productReference', 'productCodeableConcept']);
    expect(activity.productReference?.refers).toEqual([
      { profile: `${CORE}Medication` },
      { profile: `${CORE}Substance` },
    ]);
  });

  it('a slice of extensions in a profile of the core has its url', () => {
    const questionnaire = schemaOf(`${CORE}cqif-questionnaire`) as unknown as {
      elements: { extension: { slices: Record<string, { url?: string }> } };
    };
    expect(questionnaire.elements.extension.slices.library?.url).toBe(`${CORE}cqif-library`);
  });

  it('the validator defers a STU3 binding with its value set', async () => {
    const result = await validate(await packageContext([STU3], [], { fhirpath: false }), {
      resourceType: 'Patient',
      gender: 'male',
    });
    expect(result.issues).toEqual([]);
    expect(
      (result.deferred ?? []).map((d) =>
        d.type === 'terminology' ? `${d.path.join('.')} ${d.strength} ${d.valueSet}` : d.type,
      ),
    ).toEqual(['gender required http://hl7.org/fhir/ValueSet/administrative-gender']);
  });

  it('a resource of STU3 is validated by its own shape of the type', async () => {
    const run = async (data: unknown) =>
      (await validate(await packageContext([STU3], [], { fhirpath: false }), data)).issues.map(
        (i) => `${i.code} ${i.path.join('.')}`,
      );
    // STU3: Observation.context, and `id` typed id on Resource itself.
    expect(
      await run({
        resourceType: 'Observation',
        id: 'ok-1',
        status: 'final',
        code: { text: 'x' },
        context: { reference: 'Encounter/1' },
      }),
    ).toEqual([]);
    expect(
      await run({
        resourceType: 'Observation',
        id: 'not_ok',
        status: 'final',
        code: { text: 'x' },
        encounter: { reference: 'Encounter/1' },
      }),
    ).toEqual(['fs110 id', 'fs201 encounter']);
  });
});
