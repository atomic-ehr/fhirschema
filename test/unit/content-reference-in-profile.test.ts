import { describe, expect, it } from 'bun:test';
import type { FHIRSchema, StructureDefinition } from '../../src/converter/types';
import { translate, validate, fromSchemas } from '../../src/index';
import { buildResolverMap, loadPackageFixtures, packageFixturesAvailable } from '../test-helpers';

// A profile may restate a row with `contentReference` (`Questionnaire.item.item` →
// `#Questionnaire.item`). The nested element holds what the TYPE says; the rules the
// profile puts on the outer element do not travel inward with it. So `elementReference`
// leads to the definition of the type, not to the profile (DESIGN.md §5.15).
//
// Java 7.0.10 was run on each shape (R4 and R5); its answers are in the comments.

const QUESTIONNAIRE = 'http://hl7.org/fhir/StructureDefinition/Questionnaire';
const PROFILE = 'http://example.org/StructureDefinition/items-with-text';

const profileOf = (
  contentReference: string | undefined,
  over: Partial<StructureDefinition> = {},
): StructureDefinition =>
  ({
    resourceType: 'StructureDefinition',
    url: PROFILE,
    version: '0.1.0',
    name: 'ItemsWithText',
    status: 'active',
    kind: 'resource',
    abstract: false,
    type: 'Questionnaire',
    baseDefinition: QUESTIONNAIRE,
    derivation: 'constraint',
    differential: {
      element: [
        { id: 'Questionnaire.item.text', path: 'Questionnaire.item.text', min: 1 },
        ...(contentReference
          ? [{ id: 'Questionnaire.item.item', path: 'Questionnaire.item.item', contentReference }]
          : []),
      ],
    },
    ...over,
  }) as unknown as StructureDefinition;

const nestedReference = (schema: FHIRSchema) =>
  (schema.elements?.item?.elements?.item as { elementReference?: unknown } | undefined)
    ?.elementReference;

describe('contentReference restated in a profile: where elementReference leads', () => {
  it('the local form leads to the definition of the type, not to the profile', () => {
    expect(nestedReference(translate(profileOf('#Questionnaire.item')))).toEqual({
      schema: QUESTIONNAIRE,
      path: 'item',
    });
  });

  it('the full form leads to the definition it names', () => {
    expect(nestedReference(translate(profileOf(`${QUESTIONNAIRE}#Questionnaire.item`)))).toEqual({
      schema: QUESTIONNAIRE,
      path: 'item',
    });
  });

  it('a full form naming another definition is kept as written', () => {
    const other = 'http://example.org/StructureDefinition/other';
    expect(nestedReference(translate(profileOf(`${other}#Questionnaire.item`)))).toEqual({
      schema: other,
      path: 'item',
    });
  });

  it('a profile of a type named by a canonical leads to that canonical', () => {
    const view = 'https://sql-on-fhir.org/ig/StructureDefinition/ViewDefinition';
    const schema = translate({
      resourceType: 'StructureDefinition',
      url: 'http://example.org/StructureDefinition/my-view',
      name: 'MyView',
      status: 'active',
      kind: 'logical',
      abstract: false,
      type: view,
      baseDefinition: view,
      derivation: 'constraint',
      differential: {
        element: [
          {
            id: 'ViewDefinition.select.select',
            path: 'ViewDefinition.select.select',
            contentReference: '#ViewDefinition.select',
          },
        ],
      },
    } as unknown as StructureDefinition);
    expect(
      (schema.elements?.select?.elements?.select as { elementReference?: unknown })
        .elementReference,
    ).toEqual({ schema: view, path: 'select' });
  });

  it('in the definition of a type the local form still leads to that definition', () => {
    const schema = translate({
      resourceType: 'StructureDefinition',
      url: QUESTIONNAIRE,
      name: 'Questionnaire',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'Questionnaire',
      baseDefinition: 'http://hl7.org/fhir/StructureDefinition/DomainResource',
      derivation: 'specialization',
      differential: {
        element: [
          { id: 'Questionnaire', path: 'Questionnaire' },
          {
            id: 'Questionnaire.item',
            path: 'Questionnaire.item',
            min: 0,
            max: '*',
            type: [{ code: 'BackboneElement' }],
          },
          {
            id: 'Questionnaire.item.item',
            path: 'Questionnaire.item.item',
            min: 0,
            max: '*',
            contentReference: '#Questionnaire.item',
          },
        ],
      },
    } as unknown as StructureDefinition);
    expect(nestedReference(schema)).toEqual({ schema: QUESTIONNAIRE, path: 'item' });
  });

  it('a type defined outside FHIR: the local form leads to its own address', () => {
    // Not `http://hl7.org/fhir/StructureDefinition/Thing`: the definition is the home.
    const thing = 'http://example.org/StructureDefinition/Thing';
    const schema = translate({
      resourceType: 'StructureDefinition',
      url: thing,
      name: 'Thing',
      status: 'active',
      kind: 'logical',
      abstract: false,
      type: 'Thing',
      baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Base',
      derivation: 'specialization',
      differential: {
        element: [
          { id: 'Thing', path: 'Thing' },
          {
            id: 'Thing.part',
            path: 'Thing.part',
            min: 0,
            max: '*',
            type: [{ code: 'BackboneElement' }],
          },
          {
            id: 'Thing.part.part',
            path: 'Thing.part.part',
            min: 0,
            max: '*',
            contentReference: '#Thing.part',
          },
        ],
      },
    } as unknown as StructureDefinition);
    expect(
      (schema.elements?.part?.elements?.part as { elementReference?: unknown }).elementReference,
    ).toEqual({ schema: thing, path: 'part' });
  });

  it('a reference with no element part is refused', () => {
    expect(() => translate(profileOf('Questionnaire.item'))).toThrow('Invalid content reference');
  });
});

for (const [label, pkg] of [
  ['R4', 'hl7.fhir.r4.core'],
  ['R5', 'hl7.fhir.r5.core'],
] as const) {
  const available = packageFixturesAvailable(pkg);
  describe.skipIf(!available)(
    `contentReference restated in a profile: validation (${label})`,
    () => {
      const core = buildResolverMap(available ? loadPackageFixtures(pkg) : []);
      const errors = async (profile: FHIRSchema, data: unknown) => {
        const result = await validate(
          { resolve: fromSchemas((ref) => (ref === PROFILE ? profile : core.get(ref))) },
          [profile],
          data,
        );
        return result.issues
          .filter((i) => (i.severity ?? 'error') === 'error')
          .map((i) => `${i.code} ${i.path.join('.')}`);
      };
      const questionnaire = (item: unknown) => ({
        resourceType: 'Questionnaire',
        status: 'active',
        item: [item],
      });
      const nestedWithoutText = questionnaire({
        linkId: 'root',
        text: 'Root',
        type: 'group',
        item: [{ linkId: 'child', type: 'display' }],
      });
      const topWithoutText = questionnaire({
        linkId: 'root',
        type: 'group',
        item: [{ linkId: 'child', text: 'Child', type: 'display' }],
      });

      for (const [form, reference] of [
        ['local form', '#Questionnaire.item'],
        ['full form', `${QUESTIONNAIRE}#Questionnaire.item`],
        ['row not restated', undefined],
      ] as const) {
        it(`${form}: the rule of the profile holds for the outer item only`, async () => {
          const profile = translate(profileOf(reference));
          // Java: nothing. (Before, for a restated row: fs301 on item.0.item.0.text.)
          expect(await errors(profile, nestedWithoutText)).toEqual([]);
          // Java: "Questionnaire.item.text: minimum required = 1, but only found 0".
          expect(await errors(profile, topWithoutText)).toEqual(['fs301 item.0.text']);
        });
      }

      it('the nested item is still an item: what the type requires of it holds', async () => {
        const profile = translate(profileOf('#Questionnaire.item'));
        const nestedWithoutLinkId = questionnaire({
          linkId: 'root',
          text: 'Root',
          type: 'group',
          item: [{ type: 'display' }],
        });
        expect(await errors(profile, nestedWithoutLinkId)).toContain('fs301 item.0.item.0.linkId');
      });
    },
  );
}
