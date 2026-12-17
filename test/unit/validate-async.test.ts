import { describe, expect, it } from 'bun:test';
import type { StructureDefinition } from '../../src/converter/types';
import { type CreateContextOptions, resolveDeferred, validate } from '../../src/index';
import type { FHIRPathEvaluator } from '../../src/validator/index';
import { sd, testContext } from '../support/sd';

// A tiny self-contained model: no package fixtures needed.
// A resource type is asked by the core url of its name: Thing is defined there.
const THING = 'http://hl7.org/fhir/StructureDefinition/Thing';
type Constraint = { key: string; expression: string; human: string; severity: 'error' };
const thing = (constraint: Constraint[]): StructureDefinition =>
  sd({ type: 'Thing' }, {
    Thing: { path: 'Thing', constraint } as never,
    'Thing.low': { max: '1', type: [{ code: 'integer' }] },
    'Thing.high': { max: '1', type: [{ code: 'integer' }] },
    'Thing.code': {
      max: '1',
      type: [{ code: 'code' }],
      binding: { strength: 'required', valueSet: 'urn:vs:letters' },
    },
    'Thing.owner': { max: '1', type: [{ code: 'Reference', targetProfile: [THING] }] },
    'Thing.part': { max: '*', type: [{ code: 'Thing' }] },
  } as never);
const reference = sd(
  { type: 'Reference', kind: 'complex-type' },
  { 'Reference.reference': { max: '1', type: [{ code: 'string' }] } },
);
const THING_1: Constraint = {
  key: 'thing-1',
  expression: 'low <= high',
  human: 'low must not exceed high',
  severity: 'error',
};
const context = (
  constraint: Constraint[] = [THING_1],
  options: Omit<CreateContextOptions, 'fcm'> = {},
) => testContext([thing(constraint), reference], options);

const codes = (r: { issues: Array<{ code: string; severity?: string; expected?: unknown }> }) =>
  r.issues.map((i) =>
    `${i.severity} ${i.code} ${typeof i.expected === 'string' ? i.expected : ''}`.trim(),
  );

describe('validate() is async', () => {
  it('returns a Promise', async () => {
    const ctx = await context();
    const p = validate(ctx, { resourceType: 'Thing', low: 1, high: 2 });
    expect(p).toBeInstanceOf(Promise);
    expect((await p).valid).toBe(true);
  });
});

describe('default FHIRPath engine (@atomic-ehr/fhirpath)', () => {
  it('evaluates invariants without any options', async () => {
    const ctx = await context();
    expect(codes(await validate(ctx, { resourceType: 'Thing', low: 1, high: 2 }))).toEqual([]);
    expect(codes(await validate(ctx, { resourceType: 'Thing', low: 3, high: 2 }))).toEqual([
      'error fs601 thing-1',
    ]);
  });

  it('answers type tests from the definitions of the package manager', async () => {
    const typed = await context([
      {
        key: 'thing-2',
        expression: 'part.all($this is Thing)',
        human: 'parts are Things',
        severity: 'error',
      },
    ]);
    const r = await validate(typed, { resourceType: 'Thing', part: [{ resourceType: 'Thing' }] });
    expect(codes(r)).toEqual([]);
  });

  // US Core us-core-13 is written this way: `practitioner or organization or …`. One item
  // that is not a Boolean is true (FHIRPath, Singleton Evaluation of Collections). The
  // engine before 0.2.0 answered empty here — a violation on correct data. This test
  // fails on such an engine.
  it('one non-Boolean operand of `or` / `and` is true (the engine from 0.2.0 on)', async () => {
    const withInvariant = (expression: string) =>
      context([{ key: 'thing-3', expression, human: 'has one', severity: 'error' }]);
    const owner = { reference: 'Thing/1' };
    const one = await withInvariant('owner or part');
    expect(codes(await validate(one, { resourceType: 'Thing', owner }))).toEqual([]);
    expect(codes(await validate(one, { resourceType: 'Thing' }))).toEqual(['error fs601 thing-3']);
    const both = await withInvariant('owner and code');
    expect(codes(await validate(both, { resourceType: 'Thing', owner, code: 'a' }))).toEqual([]);
  });

  it('fhirpath: false turns invariants off', async () => {
    const ctx = await context([THING_1], { fhirpath: false });
    expect(codes(await validate(ctx, { resourceType: 'Thing', low: 3, high: 2 }))).toEqual([]);
  });

  it('an invariant the engine cannot evaluate is fs602 (warning), reported once, and the resource stays valid', async () => {
    const broken = await context([
      { key: 'thing-3', expression: 'low.noSuchFunction()', human: 'x', severity: 'error' },
    ]);
    const r = await validate(broken, {
      resourceType: 'Thing',
      low: 1,
      part: [
        { resourceType: 'Thing', low: 1 },
        { resourceType: 'Thing', low: 2 },
      ],
    });
    expect(r.valid).toBe(true);
    expect(codes(r)).toEqual(['warning fs602 thing-3']);
    expect(r.issues[0]?.message).toContain('noSuchFunction');
  });
});

describe('pluggable collaborators may be sync or async', () => {
  const failing = { resourceType: 'Thing', low: 3, high: 2 };

  it('custom FHIRPath engine — sync', async () => {
    const seen: string[] = [];
    const engine: FHIRPathEvaluator = {
      evaluate: (expr) => {
        seen.push(expr);
        return [false];
      },
    };
    const ctx = await context([THING_1], { fhirpath: engine });
    expect(codes(await validate(ctx, failing))).toEqual(['error fs601 thing-1']);
    expect(seen).toEqual(['low <= high']);
  });

  it('custom FHIRPath engine — async', async () => {
    const engine: FHIRPathEvaluator = { evaluate: async () => [true] };
    const ctx = await context([THING_1], { fhirpath: engine });
    expect(codes(await validate(ctx, failing))).toEqual([]);
  });

  it('terminology — async verdict', async () => {
    const ctx = await context([THING_1], {
      fhirpath: false,
      terminology: { validateCode: async () => 'not-in' },
    });
    const r = await resolveDeferred(ctx, await validate(ctx, { resourceType: 'Thing', code: 'z' }));
    expect(codes(r)).toEqual(['error fs501 urn:vs:letters']);
  });

  it('reference resolver — async verdict', async () => {
    const ctx = await context([THING_1], {
      fhirpath: false,
      referenceResolver: { resolve: async () => 'unresolved' },
    });
    const r = await resolveDeferred(
      ctx,
      await validate(ctx, { resourceType: 'Thing', owner: { reference: 'Thing/404' } }),
    );
    expect(codes(r)).toEqual(['warning fs1002']);
  });

  it('issues keep document order although the walk awaits', async () => {
    const slowFirst: FHIRPathEvaluator = {
      evaluate: async (_e, root) => {
        const low = (root as { low?: number }).low ?? 0;
        // The first node answers last.
        await new Promise((res) => setTimeout(res, low === 1 ? 20 : 0));
        return [false];
      },
    };
    const ctx = await context([THING_1], { fhirpath: slowFirst });
    const r = await validate(ctx, {
      resourceType: 'Thing',
      low: 9,
      part: [{ low: 1 }, { low: 2 }],
    });
    // Walk order (a node's own invariants, then its children) — not completion order:
    // part.0 answers 20 ms later than part.1 and still comes first.
    expect(r.issues.map((i) => i.path.join('.'))).toEqual(['', 'part.0', 'part.1']);
  });
});
