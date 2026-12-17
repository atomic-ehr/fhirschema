import { createMemoryManager } from '@atomic-ehr/fhir-canonical-manager';
import { describe, expect, it } from 'bun:test';
import { createContext, validate } from '../../src/index';
import type { FHIRPathEvaluator, FHIRPathNode } from '../../src/validator/index';
import { packageAvailable, packageContext, type SdRows, sd, testContext } from '../support/sd';

// The validator tells the FHIRPath engine what the value of an invariant is: without
// that a date is a string to the engine. A tiny self-contained model first, the
// published R4 / R5 definitions at the end.

const U = 'http://example.org/StructureDefinition/';
const ORDER = 'start.hasValue().not() or end.hasValue().not() or (start <= end)';
const BOUNDS =
  'start.hasValue().not() or end.hasValue().not() or (start.lowBoundary() <= end.highBoundary())';
const rule = (expression: string) => ({ expression, human: expression, severity: 'error' });

const c = (key: string, expression: string) => ({ key, ...rule(expression) });
const one = { min: 0, max: '1' };
const many = { min: 0, max: '*' };
const t = (code: string) => [{ code }];

// Types are asked for by the core url of their code.
const backbone = sd({ type: 'BackboneElement', kind: 'complex-type' });
const period = sd({ type: 'Period', kind: 'complex-type' }, {
  Period: { constraint: [c('order', ORDER), c('bounds', BOUNDS)] },
  'Period.start': { ...one, type: t('dateTime') },
  'Period.end': { ...one, type: t('dateTime') },
} as SdRows);
const thing = sd({ type: 'Thing' }, {
  Thing: { constraint: [c('thing-1', 'notes or period')] },
  'Thing.period': { ...one, type: t('Period') },
  'Thing.notes': { ...many, type: t('string') },
  // A nested element without a type name of its own, repeating.
  'Thing.stays': {
    ...many,
    type: t('BackboneElement'),
    constraint: [
      c('stay-1', 'start <= end'),
      c('stay-2', 'inner.empty() and (start <= end)'),
      // `$this` as an operand: refused by the engine when the input is typed as a list.
      c('stay-3', '(start <= end) and $this'),
    ],
    slicing: { discriminator: [{ type: 'value', path: 'kind' }], rules: 'open' },
  },
  'Thing.stays.start': { ...one, type: t('dateTime') },
  'Thing.stays.end': { ...one, type: t('dateTime') },
  'Thing.stays.kind': { ...one, type: t('code') },
  'Thing.stays.rooms': {
    ...many,
    type: t('BackboneElement'),
    constraint: [c('room-1', 'from <= to')],
  },
  'Thing.stays.rooms.from': { ...one, type: t('dateTime') },
  'Thing.stays.rooms.to': { ...one, type: t('dateTime') },
  // Typed by reference to another place, like Questionnaire.item.item.
  'Thing.stays.inner': { ...many, contentReference: '#Thing.stays' },
  'Thing.stays:night': {
    path: 'Thing.stays',
    sliceName: 'night',
    ...many,
    constraint: [c('night-1', 'kind.exists()')],
  },
  'Thing.stays:night.kind': { path: 'Thing.stays.kind', fixedCode: 'night' },
  // An element only the slice describes.
  'Thing.stays:night.shift': {
    path: 'Thing.stays.shift',
    ...one,
    type: t('BackboneElement'),
    constraint: [c('shift-1', 'from.exists()')],
  },
  'Thing.stays:night.shift.from': { path: 'Thing.stays.shift.from', ...one, type: t('dateTime') },
} as SdRows);
const thingProfile = sd({ type: 'Thing', url: `${U}ThingProfile`, base: 'Thing' }, {
  'Thing.stays': { constraint: [c('prof-1', 'true')] },
} as SdRows);
const definitions = [backbone, period, thing, thingProfile];
const ctx = (fhirpath?: FHIRPathEvaluator) =>
  testContext(definitions, fhirpath ? { fhirpath } : {});

const failed = (r: {
  issues: Array<{ code: string; path: (string | number)[]; expected?: unknown }>;
}) => r.issues.map((i) => `${i.code} ${i.path.join('.') || '(root)'} ${String(i.expected)}`);

// 23:00 UTC is four hours AFTER midnight +05:00 of the next day. As text the first
// string sorts before the second one.
const LATER = '2020-01-01T23:00:00+00:00';
const EARLIER = '2020-01-02T00:00:00+05:00';

describe('the engine is told what the value is', () => {
  async function nodes(data: unknown, profiles: string[] = []) {
    const seen: Record<string, FHIRPathNode | undefined> = {};
    const engine: FHIRPathEvaluator = {
      evaluate(expression, _root, _context, node) {
        seen[expression] = node;
        return [true];
      },
    };
    await validate(await ctx(engine), data, profiles.length > 0 ? { profiles } : {});
    return seen;
  }

  it('the root is its resource type; an element of a named type is that type', async () => {
    const seen = await nodes({ resourceType: 'Thing', period: { start: '2020' } });
    expect(seen['notes or period']).toEqual({ type: 'Thing' });
    expect(seen[ORDER]).toEqual({ type: 'Period' });
  });

  it('a nested element is addressed from the type its schema describes', async () => {
    const seen = await nodes({
      resourceType: 'Thing',
      stays: [{ start: '2020', rooms: [{ from: '2020' }] }],
    });
    expect(seen['start <= end']).toEqual({ type: 'Thing', path: 'stays' });
    expect(seen['from <= to']).toEqual({ type: 'Thing', path: 'stays.rooms' });
  });

  it('a profile describes the type it constrains, a slice the element it slices', async () => {
    const seen = await nodes({ resourceType: 'Thing', stays: [{ kind: 'night' }] }, [
      thingProfile.url,
    ]);
    // `prof-1` is written in the profile, `night-1` inside the slice `stays:night`.
    expect(seen.true).toEqual({ type: 'Thing', path: 'stays' });
    expect(seen['kind.exists()']).toEqual({ type: 'Thing', path: 'stays' });
  });

  it('the path names elements only: a slice name is not part of it', async () => {
    const seen = await nodes({
      resourceType: 'Thing',
      stays: [{ kind: 'night', shift: { from: '2020' } }],
    });
    expect(seen['from.exists()']).toEqual({ type: 'Thing', path: 'stays.shift' });
  });
});

describe('default engine: dates are dates', () => {
  const thing = (period: unknown) => ({ resourceType: 'Thing', period });

  it('compares instants, not text', async () => {
    expect(failed(await validate(await ctx(), thing({ start: LATER, end: EARLIER })))).toEqual([
      'fs601 period order',
      'fs601 period bounds',
    ]);
    expect(failed(await validate(await ctx(), thing({ start: EARLIER, end: LATER })))).toEqual([]);
  });

  it('lowBoundary() / highBoundary() answer for a date read from JSON', async () => {
    const ok = thing({ start: '2020-01-01', end: '2021-01-01' });
    expect(failed(await validate(await ctx(), ok))).toEqual([]);
    expect(
      failed(await validate(await ctx(), thing({ start: '2022-01-01', end: '2021-01-01' }))),
    ).toEqual(['fs601 period order', 'fs601 period bounds']);
  });

  // FHIRPath: dates of different precision that overlap are not comparable, `<=` is
  // empty — and an empty invariant is a violation. `bounds` (the R5 text) is written
  // to survive that; `order` (the R4 text) is not.
  it('`<=` on dates of different precision is empty, the boundaries are not', async () => {
    expect(failed(await validate(await ctx(), thing({ start: '2020', end: '2020-05' })))).toEqual([
      'fs601 period order',
    ]);
  });

  it('a repeating nested element is typed too, one value at a time', async () => {
    const r = await validate(await ctx(), {
      resourceType: 'Thing',
      notes: ['a'],
      stays: [
        { start: EARLIER, end: LATER, rooms: [{ from: LATER, to: EARLIER }] },
        { start: LATER, end: EARLIER },
      ],
    });
    expect(failed(r)).toEqual([
      'fs601 stays.0.rooms.0 room-1',
      'fs601 stays.1 stay-1',
      'fs601 stays.1 stay-2',
      'fs601 stays.1 stay-3',
    ]);
  });

  // `notes` may repeat, and one value that is not a Boolean is true: the engine takes
  // `notes or period` for the typed value as it is written.
  it('an operand that may repeat is evaluated with the type', async () => {
    const r = await validate(await ctx(), { resourceType: 'Thing', notes: ['a'] });
    expect(failed(r)).toEqual([]);
    expect(failed(await validate(await ctx(), { resourceType: 'Thing' }))).toEqual([
      'fs601 (root) thing-1',
    ]);
  });

  // The engine asks the resolver for the type of an element that has none
  // (`elementReference`) with `undefined`. A resolver need not put up with that.
  it('a resolver that takes only strings keeps the type', async () => {
    const fcm = createMemoryManager(definitions as unknown as Record<string, unknown>[]);
    await fcm.init();
    const only =
      <T>(f: (url: string, ...rest: never[]) => T) =>
      (url: unknown, ...rest: never[]) => {
        if (typeof url !== 'string') throw new Error('resolve: a string, please');
        return f(url, ...rest);
      };
    const strict = createContext({
      fcm: {
        resolveEntry: only((url, ...rest) => fcm.resolveEntry(url, ...rest)),
        resolve: only((url, ...rest) => fcm.resolve(url, ...rest)),
      },
    });
    const r = await validate(strict, {
      resourceType: 'Thing',
      notes: ['a'],
      stays: [{ start: LATER, end: EARLIER }],
    });
    expect(failed(r)).toEqual([
      'fs601 stays.0 stay-1',
      'fs601 stays.0 stay-2',
      'fs601 stays.0 stay-3',
    ]);
  });
});

const REAL = ['hl7.fhir.r4.core', 'hl7.fhir.r5.core'].every(packageAvailable);

describe.skipIf(!REAL)('on the published definitions (per-1)', () => {
  const r4 = 'hl7.fhir.r4.core';
  const r5 = 'hl7.fhir.r5.core';
  const errors = async (pkg: string, data: unknown) =>
    failed({
      issues: (await validate(await packageContext([pkg]), data)).issues.filter(
        (i) => i.severity === 'error',
      ),
    });
  const named = (period: unknown) => ({ resourceType: 'Patient', name: [{ family: 'A', period }] });
  const encounter = (period: unknown) => ({
    resourceType: 'Encounter',
    status: 'finished',
    class: { code: 'AMB' },
    period,
  });

  // R5 writes per-1 with lowBoundary() / highBoundary(): on an untyped string they are
  // empty, so every period with both ends used to be an error.
  it('R5: a period with a start and an end is not an error', async () => {
    expect(await errors(r5, named({ start: '2020-01-01', end: '2021-01-01' }))).toEqual([]);
    expect(await errors(r5, named({ start: '2020', end: '2020-05' }))).toEqual([]);
    expect(await errors(r5, named({ start: '2022-01-01', end: '2021-01-01' }))).toEqual([
      'fs601 name.0.period per-1',
    ]);
  });

  it('R4: a start later than the end is an error whatever the time zones say as text', async () => {
    expect(await errors(r4, encounter({ start: LATER, end: EARLIER }))).toEqual([
      'fs601 period per-1',
    ]);
    expect(await errors(r4, encounter({ start: EARLIER, end: LATER }))).toEqual([]);
  });

  it('R4: a nested element (Bundle.entry) is typed — bdl-8 still reports', async () => {
    const bundle = (fullUrl: string) => ({
      resourceType: 'Bundle',
      type: 'collection',
      entry: [{ fullUrl, resource: { resourceType: 'Patient', id: '1' } }],
    });
    expect(await errors(r4, bundle('http://x.org/Patient/1/_history/2'))).toEqual([
      'fs1008 entry.0.fullUrl Patient/1',
      'fs601 entry.0 bdl-8',
    ]);
    expect(await errors(r4, bundle('http://x.org/Patient/1'))).toEqual([]);
  });
});
