import { describe, expect, it } from 'bun:test';
import { translate } from '../../src/converter/index';
import { toStructureDefinition } from '../../src/converter/to-structure-definition';
import type { StructureDefinition } from '../../src/converter/types';

// Mode `all`: translate keeps the documentation of an element — `definition` and
// `comment` as fields of the element, the fields that have no field of their own yet
// under `fhir` — and the reverse restores them. The default (`minimal`) schema has none.

const profile: StructureDefinition = {
  resourceType: 'StructureDefinition',
  url: 'http://example.org/Obs',
  name: 'Obs',
  status: 'active',
  kind: 'resource',
  type: 'Observation',
  derivation: 'constraint',
  baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Observation',
  differential: {
    element: [
      { path: 'Observation' },
      {
        path: 'Observation.status',
        short: 'the status',
        definition: 'The status of the observation.',
        comment: 'Carefully consider the status.',
        requirements: 'Needed for workflow.',
        alias: ['state'],
        mapping: [{ identity: 'v2', map: 'OBX-11' }],
      } as any,
    ],
  },
};

describe('mode all: the documentation of an element', () => {
  it('default (no flag) does NOT add a fhir sidecar — schema stays clean', () => {
    const fs = translate(profile);
    const status = fs.elements?.status as Record<string, unknown>;
    expect(status.fhir).toBeUndefined();
    // dropped doc fields are simply absent (definition/comment/mapping)
    expect(status.definition).toBeUndefined();
    expect(status.comment).toBeUndefined();
    expect(status.mapping).toBeUndefined();
  });

  it('definition and comment are fields; the rest is under `fhir`', () => {
    const fs = translate(profile, { mode: 'all' });
    const status = fs.elements?.status as Record<string, unknown>;
    expect(status.definition).toBe('The status of the observation.');
    expect(status.comment).toBe('Carefully consider the status.');
    expect(status.fhir).toEqual({
      requirements: 'Needed for workflow.',
      alias: ['state'],
      mapping: [{ identity: 'v2', map: 'OBX-11' }],
    });
  });

  it('reverse restores the metadata from the sidecar', () => {
    const sd = toStructureDefinition(translate(profile, { mode: 'all' }), {
      status: 'active',
    });
    const status = sd.differential?.element.find((e) => e.path === 'Observation.status') as Record<
      string,
      unknown
    >;
    expect(status.definition).toBe('The status of the observation.');
    expect(status.comment).toBe('Carefully consider the status.');
    expect(status.mapping).toEqual([{ identity: 'v2', map: 'OBX-11' }]);
    // no raw `fhir` key leaks into the SD output
    expect(status.fhir).toBeUndefined();
  });
});
