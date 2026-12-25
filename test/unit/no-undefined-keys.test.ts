// What is handed out has no key without a value: `toEqual` and JSON do not tell a missing
// key from one that is `undefined`, a caller's `'version' in options` or `Object.keys` does.

import { describe, expect, it } from 'bun:test';
import { createMemoryManager } from '@atomic-ehr/fhir-canonical-manager';
import { toStructureDefinition, translate } from '../../src/converter';
import { withCurrentShapes } from '../../src/converter/legacy-shapes';
import { generateSnapshot } from '../../src/converter/snapshot';
import type { FHIRSchema, StructureDefinition } from '../../src/converter/types';
import { createContext, validate } from '../../src/index';
import { settle } from '../../src/validator/deferred';
import { type PackageManager, packageRefOf } from '../../src/validator/source';
import { sd } from '../support/sd';

const T = 'http://example.org/StructureDefinition/';

/** The places of the keys whose value is `undefined`, anywhere inside. */
const undefinedKeys = (value: unknown, at = ''): string[] =>
  Array.isArray(value)
    ? value.flatMap((item, i) => undefinedKeys(item, `${at}[${i}]`))
    : value && typeof value === 'object'
      ? Object.entries(value).flatMap(([key, inner]) =>
          inner === undefined ? [`${at}.${key}`] : undefinedKeys(inner, `${at}.${key}`),
        )
      : [];

describe('a result has no key without a value', () => {
  it('translate: a constraint that states no `suppress`', () => {
    const schema = translate(
      sd(
        { type: 'Thing', url: `${T}Thing` },
        {
          'Thing.note': {
            type: [{ code: 'string' }],
            constraint: [{ key: 'inv-1', expression: 'true', human: 'h', severity: 'error' }],
          } as never,
        },
      ),
    );
    const constraint = (schema.elements?.note?.constraint as Record<string, object>)['inv-1'];
    expect(Object.keys(constraint).sort()).toEqual(['expression', 'human', 'severity']);
  });

  it('toStructureDefinition: a slicing that states only its rules', () => {
    const definition = toStructureDefinition({
      url: `${T}sliced`,
      name: 'sliced',
      type: 'Thing',
      kind: 'resource',
      derivation: 'constraint',
      class: 'profile',
      base: `${T}Thing`,
      elements: { part: { slicing: { rules: 'open', slices: { a: { min: 1 } } } } },
    } as unknown as FHIRSchema);
    const row = definition.differential?.element.find((e) => e.path === 'Thing.part' && e.slicing);
    expect(row?.slicing).toEqual({ rules: 'open' });
    expect(Object.keys(row?.slicing ?? {})).toEqual(['rules']);
  });

  it('withCurrentShapes: a row whose binding is rewritten and that has no type', () => {
    const definition = withCurrentShapes({
      ...sd(
        { type: 'Basic' },
        { 'Basic.code': { binding: { strength: 'required', valueSetUri: 'http://vs' } } as never },
      ),
      fhirVersion: '3.0.2',
    } as StructureDefinition);
    const row = definition.differential?.element.find((e) => e.path === 'Basic.code');
    expect(row?.binding).toEqual({ strength: 'required', valueSet: 'http://vs' });
    expect(Object.keys(row ?? {}).sort()).toEqual(['binding', 'id', 'path']);
  });

  it('generateSnapshot: the row of a choice slice the profile only names', async () => {
    const base = sd(
      { type: 'Thing', url: `${T}Thing` },
      { 'Thing.value[x]': { min: 0, max: '1', type: [{ code: 'string' }, { code: 'integer' }] } },
    );
    const profile = sd(
      { type: 'Thing', url: `${T}named`, base: `${T}Thing` },
      { 'Thing.valueString': { short: 'a text' } },
    );
    const out = await generateSnapshot(profile, { resolver: { [`${T}Thing`]: base } });
    const slice = out.snapshot?.element.find((e) => e.sliceName === 'valueString');
    expect(slice).toEqual({
      path: 'Thing.value[x]',
      sliceName: 'valueString',
      type: [{ code: 'string' }],
      min: 0,
      max: '1',
    });
    expect(undefinedKeys(out.snapshot)).toEqual([]);
  });
});

describe('a question has no key without a value', () => {
  it('generateSnapshot: a base written `url|` is asked without a version', async () => {
    const base = sd({ type: 'Thing', url: `${T}Thing` });
    const profile = {
      ...sd({ type: 'Thing', url: `${T}pinned`, base: `${T}Thing` }),
      baseDefinition: `${T}Thing|`,
    } as StructureDefinition;
    const versions: unknown[] = [];
    await generateSnapshot(profile, {
      resolver: ((input: { canonical: string; version?: string }) => {
        versions.push(input.version);
        return base;
      }) as never,
    });
    expect(versions).toEqual([undefined]);
  });

  it('validate: the package manager is asked with the options there are', async () => {
    const memory = createMemoryManager([
      sd({ type: 'Thing', url: `${T}Thing` }, { 'Thing.name': { type: [{ code: 'string' }] } }),
      sd({ type: 'string', kind: 'primitive-type' }),
    ] as unknown as Record<string, unknown>[]);
    await memory.init();
    const asked: unknown[] = [];
    const fcm: PackageManager = {
      resolveEntry: (url, options) => {
        asked.push([url, options]);
        return memory.resolveEntry(url, options as never) as never;
      },
      read: (entry) => memory.read(entry as never),
    };
    const result = await validate(createContext({ fcm }), { resourceType: 'Thing', name: 'x' });
    expect(result.issues).toEqual([]);
    expect(asked.length).toBeGreaterThan(0);
    expect(undefinedKeys(asked)).toEqual([]);
  });

  it('resolveDeferred: the bases of a claimed profile are asked with the options there are', async () => {
    const asked: Array<[string, object | undefined]> = [];
    await settle(
      [
        {
          type: 'reference',
          path: ['subject'],
          reference: 'Patient/1',
          targetProfiles: [['http://example.org/required']],
          rule: { rule: 'reference', schema: 'http://example.org/T', path: 'subject' },
        } as never,
      ],
      {
        referenceResolver: {
          resolve: () => ({
            verdict: 'resolved',
            profiles: ['http://example.org/other|2', 'http://example.org/plain'],
          }),
        },
        resolve: async (url, options) => {
          asked.push([url, options]);
          return url.endsWith('/other')
            ? ({
                url,
                version: '2',
                base: 'http://example.org/base',
                package_name: 'p',
                package_version: '1',
              } as FHIRSchema)
            : undefined;
        },
      },
    );
    expect(asked).toEqual([
      ['http://example.org/other', { version: '2' }],
      ['http://example.org/base', { sourceContext: { package: { name: 'p', version: '1' } } }],
      ['http://example.org/plain', {}],
    ]);
    expect(asked.map(([, options]) => Object.keys(options ?? {}))).toEqual([
      ['version'],
      ['sourceContext'],
      [],
    ]);
  });

  it('the package of a schema: both its name and its version, or none', () => {
    expect(packageRefOf(undefined)).toBeUndefined();
    expect(packageRefOf({ package_name: 'a' } as FHIRSchema)).toBeUndefined();
    expect(packageRefOf({ package_version: '1' } as FHIRSchema)).toBeUndefined();
    expect(packageRefOf({ package_name: 'a', package_version: '1' } as FHIRSchema)).toEqual({
      name: 'a',
      version: '1',
    });
  });
});
