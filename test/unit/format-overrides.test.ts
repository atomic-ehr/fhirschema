// formatOverrides (DEFAULT_CONFIG): an element whose value is checked by another format than
// the type its definition states — Resource.id of R4 (a string that is an id) and
// ElementDefinition.id (an id that is a path with slice names). Settings replace the list.
import { describe, expect, it } from 'bun:test';
import { validate } from '../../src/index.js';
import type { ValidateSettings } from '../../src/validator/index.js';
import { sd, testContext } from '../support/sd.js';

const t = (code: string) => [{ code }];
const one = { min: 0, max: '1' };

const definitions = [
  sd({ type: 'string', kind: 'primitive-type' }),
  sd({ type: 'id', kind: 'primitive-type' }),
  sd(
    { type: 'Element', kind: 'complex-type', abstract: true },
    { 'Element.id': { ...one, type: t('id') } },
  ),
  sd(
    { type: 'ElementDefinition', kind: 'complex-type', base: 'Element' },
    { 'ElementDefinition.path': { ...one, type: t('string') } },
  ),
  sd({ type: 'uri', kind: 'primitive-type' }),
  sd(
    { type: 'Resource', abstract: true },
    {
      'Resource.id': { ...one, type: t('string') },
      'Resource.note': { ...one, type: t('string') },
    },
  ),
  sd(
    { type: 'Thing', base: 'Resource' },
    { 'Thing.def': { ...one, type: t('ElementDefinition') } },
  ),
];

const codes = async (data: Record<string, unknown>, settings?: ValidateSettings) => {
  const ctx = await testContext(definitions, {
    fhirpath: false,
    ...(settings ? { settings } : {}),
  });
  const result = await validate(ctx, { resourceType: 'Thing', ...data });
  return result.issues.map((i) => `${i.code} ${i.path.join('.')}`);
};

describe('formatOverrides', () => {
  it('Resource.id stated as a string is checked as an id', async () => {
    expect(await codes({ id: 'a b' })).toEqual(['fs110 id']);
    expect(await codes({ id: 'a-b.1' })).toEqual([]);
  });

  it('ElementDefinition.id stated as an id is checked as a string: a path with slice names', async () => {
    expect(await codes({ def: { id: 'Patient.name:official.given' } })).toEqual([]);
  });

  it('formatOverrides: [] — each value is checked by the type it states', async () => {
    const none = { formatOverrides: [] };
    expect(await codes({ id: 'a b' }, none)).toEqual([]);
    expect(await codes({ def: { id: 'Patient.name:official.given' } }, none)).toEqual([
      'fs110 def.id',
    ]);
  });
});

describe('formatOverrides: only the element and the type the entry names', () => {
  it('another string element of the same type keeps its own format', async () => {
    expect(await codes({ note: 'a b' })).toEqual([]);
  });

  it('an element stated with another type than `declared` is checked by its own type', async () => {
    const own = definitions.map((d) =>
      d.type === 'Resource'
        ? sd({ type: 'Resource', abstract: true }, { 'Resource.id': { ...one, type: t('uri') } })
        : d,
    );
    const ctx = await testContext(own, { fhirpath: false });
    const result = await validate(ctx, { resourceType: 'Thing', id: 'a:b' });
    expect(result.issues.map((i) => i.code)).toEqual([]);
  });
});
