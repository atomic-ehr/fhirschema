import { describe, expect, it } from 'bun:test';
import type { FHIRSchema } from '../../src/converter/types';
import {
  type FHIRPathEvaluator,
  type FHIRPathNode,
  type ValidateContext,
  fromSchemas,
  validate,
} from '../../src/validator/index';
import { buildResolverMap, loadPackageFixtures, packageFixturesAvailable } from '../test-helpers';

// The validator tells the FHIRPath engine what the value of an invariant is: without
// that a date is a string to the engine. A tiny self-contained model first, the
// published R4 / R5 definitions at the end.

const U = 'http://example.org/StructureDefinition/';
const ORDER = 'start.hasValue().not() or end.hasValue().not() or (start <= end)';
const BOUNDS =
  'start.hasValue().not() or end.hasValue().not() or (start.lowBoundary() <= end.highBoundary())';
const rule = (expression: string) => ({ expression, human: expression, severity: 'error' });

const schemas: Record<string, FHIRSchema> = {
  BackboneElement: {
    url: `${U}BackboneElement`,
    name: 'BackboneElement',
    type: 'BackboneElement',
    kind: 'complex-type',
    class: 'type',
    elements: {},
  } as unknown as FHIRSchema,
  Period: {
    url: `${U}Period`,
    name: 'Period',
    type: 'Period',
    kind: 'complex-type',
    class: 'type',
    elements: { start: { type: 'dateTime' }, end: { type: 'dateTime' } },
    constraint: { order: rule(ORDER), bounds: rule(BOUNDS) },
  } as unknown as FHIRSchema,
  Thing: {
    url: `${U}Thing`,
    name: 'Thing',
    type: 'Thing',
    kind: 'resource',
    class: 'resource',
    elements: {
      resourceType: { type: 'code' },
      period: { type: 'Period' },
      notes: { type: 'string', array: true },
      // A nested element without a type name of its own, repeating.
      stays: {
        type: 'BackboneElement',
        array: true,
        elements: {
          start: { type: 'dateTime' },
          end: { type: 'dateTime' },
          kind: { type: 'code' },
          rooms: {
            type: 'BackboneElement',
            array: true,
            elements: { from: { type: 'dateTime' }, to: { type: 'dateTime' } },
            constraint: { 'room-1': rule('from <= to') },
          },
          // Typed by reference to another place, like Questionnaire.item.item.
          inner: { elementReference: { schema: `${U}Thing`, path: 'stays' }, array: true },
        },
        constraint: {
          'stay-1': rule('start <= end'),
          'stay-2': rule('inner.empty() and (start <= end)'),
          // `$this` as an operand: refused by the engine when the input is typed as a list.
          'stay-3': rule('(start <= end) and $this'),
        },
        slicing: {
          slices: {
            night: {
              match: { kind: 'night' },
              schema: {
                constraint: { 'night-1': rule('kind.exists()') },
                // An element only the slice describes.
                elements: {
                  shift: {
                    type: 'BackboneElement',
                    elements: { from: { type: 'dateTime' } },
                    constraint: { 'shift-1': rule('from.exists()') },
                  },
                },
              },
            },
          },
        },
      },
    },
    constraint: { 'thing-1': rule('notes or period') },
  } as unknown as FHIRSchema,
  ThingProfile: {
    url: `${U}ThingProfile`,
    name: 'ThingProfile',
    type: 'Thing',
    kind: 'resource',
    class: 'profile',
    derivation: 'constraint',
    base: `${U}Thing`,
    elements: { stays: { constraint: { 'prof-1': rule('true') } } },
  } as unknown as FHIRSchema,
};
const byUrl = new Map(Object.values(schemas).map((s) => [s.url, s]));
const ctx: ValidateContext = { resolve: fromSchemas((ref) => schemas[ref] ?? byUrl.get(ref)) };

const failed = (r: {
  issues: Array<{ code: string; path: (string | number)[]; expected?: unknown }>;
}) => r.issues.map((i) => `${i.code} ${i.path.join('.') || '(root)'} ${String(i.expected)}`);

// 23:00 UTC is four hours AFTER midnight +05:00 of the next day. As text the first
// string sorts before the second one.
const LATER = '2020-01-01T23:00:00+00:00';
const EARLIER = '2020-01-02T00:00:00+05:00';

describe('the engine is told what the value is', () => {
  async function nodes(data: unknown, input: FHIRSchema[] = []) {
    const seen: Record<string, FHIRPathNode | undefined> = {};
    const engine: FHIRPathEvaluator = {
      evaluate(expression, _root, _context, node) {
        seen[expression] = node;
        return [true];
      },
    };
    await validate(ctx, input, data, { fhirpath: engine });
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
      schemas.ThingProfile as FHIRSchema,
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
    expect(failed(await validate(ctx, [], thing({ start: LATER, end: EARLIER })))).toEqual([
      'fs601 period order',
      'fs601 period bounds',
    ]);
    expect(failed(await validate(ctx, [], thing({ start: EARLIER, end: LATER })))).toEqual([]);
  });

  it('lowBoundary() / highBoundary() answer for a date read from JSON', async () => {
    const ok = thing({ start: '2020-01-01', end: '2021-01-01' });
    expect(failed(await validate(ctx, [], ok))).toEqual([]);
    expect(
      failed(await validate(ctx, [], thing({ start: '2022-01-01', end: '2021-01-01' }))),
    ).toEqual(['fs601 period order', 'fs601 period bounds']);
  });

  // FHIRPath: dates of different precision that overlap are not comparable, `<=` is
  // empty — and an empty invariant is a violation. `bounds` (the R5 text) is written
  // to survive that; `order` (the R4 text) is not.
  it('`<=` on dates of different precision is empty, the boundaries are not', async () => {
    expect(failed(await validate(ctx, [], thing({ start: '2020', end: '2020-05' })))).toEqual([
      'fs601 period order',
    ]);
  });

  it('a repeating nested element is typed too, one value at a time', async () => {
    const r = await validate(ctx, [], {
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
    const r = await validate(ctx, [], { resourceType: 'Thing', notes: ['a'] });
    expect(failed(r)).toEqual([]);
    expect(failed(await validate(ctx, [], { resourceType: 'Thing' }))).toEqual([
      'fs601 (root) thing-1',
    ]);
  });

  // The engine asks the resolver for the type of an element that has none
  // (`elementReference`) with `undefined`. A resolver need not put up with that.
  it('a resolver that takes only strings keeps the type', async () => {
    const strict: ValidateContext = {
      resolve: fromSchemas((ref) => {
        if (typeof ref !== 'string') throw new Error('resolve: a string, please');
        return schemas[ref] ?? byUrl.get(ref);
      }),
    };
    const r = await validate(strict, [], {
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

const REAL = ['hl7.fhir.r4.core', 'hl7.fhir.r5.core'].every(packageFixturesAvailable);

describe.skipIf(!REAL)('on the published definitions (per-1)', () => {
  const load = (pkg: string): ValidateContext => {
    const map = REAL ? buildResolverMap(loadPackageFixtures(pkg)) : new Map<string, FHIRSchema>();
    return { resolve: fromSchemas((ref) => map.get(ref)) };
  };
  const r4 = load('hl7.fhir.r4.core');
  const r5 = load('hl7.fhir.r5.core');
  const errors = async (c: ValidateContext, data: unknown) =>
    failed({ issues: (await validate(c, [], data)).issues.filter((i) => i.severity === 'error') });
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
