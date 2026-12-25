import { describe, expect, it } from 'bun:test';
import type { StructureDefinition } from '../../src/converter/types';
import { validate } from '../../src/index';
import { packageAvailable, packageContext } from '../support/sd';

// The modifier slot (fs1108, DESIGN.md §5.18 "Modifier slot"): the root `isModifier` of an
// extension definition must match where the extension stands — for every extension with a
// definition, a nested one with an absolute url too. A profile of an extension that does
// not restate `isModifier` keeps the one of its base.

const T = 'http://t/StructureDefinition/';

function definition(id: string, base: string, root: Record<string, unknown>): StructureDefinition {
  return {
    resourceType: 'StructureDefinition',
    id,
    url: `${T}${id}`,
    name: id,
    status: 'active',
    fhirVersion: '4.0.1',
    kind: 'complex-type',
    abstract: false,
    context: [{ type: 'element', expression: 'Element' }],
    type: 'Extension',
    baseDefinition: base,
    derivation: 'constraint',
    differential: {
      element: [
        { id: 'Extension', path: 'Extension', ...root },
        { id: 'Extension.url', path: 'Extension.url', fixedUri: `${T}${id}` },
        { id: 'Extension.value[x]', path: 'Extension.value[x]', type: [{ code: 'string' }] },
      ],
    },
  } as unknown as StructureDefinition;
}

const DEFINITIONS = [
  definition('mod', 'http://hl7.org/fhir/StructureDefinition/Extension', {
    isModifier: true,
    isModifierReason: 'test',
  }),
  // A profile of `mod` that does not restate isModifier: still a modifier.
  definition('mod-profile', `${T}mod`, { short: 'a profile of mod' }),
  // One that states it itself: the nearest statement is the one that counts.
  definition('restated', `${T}mod`, { isModifier: false }),
];

async function codes(data: Record<string, unknown>): Promise<string[]> {
  const ctx = await packageContext(['hl7.fhir.r4.core'], DEFINITIONS);
  const r = await validate(ctx, data);
  return r.issues
    .filter((i) => i.code === 'fs1108')
    .map((i) => `${i.code} ${i.severity} ${i.path.join('.')}`);
}

describe.skipIf(!packageAvailable('hl7.fhir.r4.core'))('fs1108: the modifier slot', () => {
  it('a profile of a modifier extension is a modifier: in extension it is fs1108', async () => {
    expect(
      await codes({
        resourceType: 'Patient',
        extension: [{ url: `${T}mod-profile`, valueString: 'x' }],
      }),
    ).toEqual(['fs1108 error extension.0']);
    expect(
      await codes({
        resourceType: 'Patient',
        modifierExtension: [{ url: `${T}mod-profile`, valueString: 'x' }],
      }),
    ).toEqual([]);
  });

  it('the nearest definition that states isModifier decides, not a base behind it', async () => {
    expect(
      await codes({
        resourceType: 'Patient',
        extension: [{ url: `${T}restated`, valueString: 'x' }],
      }),
    ).toEqual([]);
    expect(
      await codes({
        resourceType: 'Patient',
        modifierExtension: [{ url: `${T}restated`, valueString: 'x' }],
      }),
    ).toEqual(['fs1108 error modifierExtension.0']);
  });

  it('a nested extension with an absolute url is judged too', async () => {
    expect(
      await codes({
        resourceType: 'Patient',
        extension: [
          {
            url: 'http://example.org/outer',
            extension: [{ url: `${T}mod`, valueString: 'x' }],
          },
        ],
      }),
    ).toEqual(['fs1108 error extension.0.extension.0']);
  });

  it('a broken base chain: not known whether a modifier — no fs1108, the rule is not checked', async () => {
    const ctx = await packageContext(
      ['hl7.fhir.r4.core'],
      [definition('derived', `${T}missing`, {})],
    );
    const r = await validate(ctx, {
      resourceType: 'Patient',
      modifierExtension: [{ url: `${T}derived`, valueString: 'x' }],
    });
    const found = r.issues.map((i) => i.code);
    expect(found).toContain('fs701');
    expect(found).not.toContain('fs1108');
    expect(r.notChecked).toContainEqual({
      rule: 'extension',
      key: `${T}derived`,
      reason: 'the base of the extension is not found',
      count: 1,
    });
  });

  it('a base chain that loops: not known whether a modifier — no fs1108, the reason says it loops', async () => {
    const ctx = await packageContext(
      ['hl7.fhir.r4.core'],
      [definition('loop-a', `${T}loop-b`, {}), definition('loop-b', `${T}loop-a`, {})],
    );
    const r = await validate(ctx, {
      resourceType: 'Patient',
      modifierExtension: [{ url: `${T}loop-a`, valueString: 'x' }],
    });
    expect(r.issues.map((i) => i.code)).not.toContain('fs1108');
    expect(r.notChecked).toContainEqual({
      rule: 'extension',
      key: `${T}loop-a`,
      reason: 'the base chain of the extension loops',
      count: 1,
    });
  });
});
