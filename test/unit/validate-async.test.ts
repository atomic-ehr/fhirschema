import { describe, expect, it } from 'bun:test';
import type { FHIRSchema } from '../../src/converter/types';
import {
  type FHIRPathEvaluator,
  type ValidateContext,
  validate,
  fromSchemas,
} from '../../src/validator/index';
import { validateWith } from '../test-helpers';

// A tiny self-contained model: no package fixtures needed.
const schemas: Record<string, FHIRSchema> = {
  Thing: {
    url: 'http://example.org/StructureDefinition/Thing',
    name: 'Thing',
    type: 'Thing',
    kind: 'resource',
    class: 'resource',
    elements: {
      resourceType: { type: 'code' },
      low: { type: 'integer' },
      high: { type: 'integer' },
      code: { type: 'code', binding: { strength: 'required', valueSet: 'urn:vs:letters' } },
      owner: {
        type: 'Reference',
        refers: [{ profile: 'http://example.org/StructureDefinition/Thing' }],
      },
      part: { type: 'Thing', array: true },
    },
    constraint: {
      'thing-1': {
        expression: 'low <= high',
        human: 'low must not exceed high',
        severity: 'error',
      },
    },
  } as FHIRSchema,
  Reference: {
    url: 'http://hl7.org/fhir/StructureDefinition/Reference',
    name: 'Reference',
    type: 'Reference',
    kind: 'complex-type',
    class: 'type',
    elements: { reference: { type: 'string' } },
  } as FHIRSchema,
};
const byUrl = new Map(Object.values(schemas).map((s) => [s.url, s]));
const ctx: ValidateContext = { resolve: fromSchemas((ref) => schemas[ref] ?? byUrl.get(ref)) };

const codes = (r: { issues: Array<{ code: string; severity?: string; expected?: unknown }> }) =>
  r.issues.map((i) =>
    `${i.severity} ${i.code} ${typeof i.expected === 'string' ? i.expected : ''}`.trim(),
  );

describe('validate() is async', () => {
  it('returns a Promise', async () => {
    const p = validate(ctx, [], { resourceType: 'Thing', low: 1, high: 2 });
    expect(p).toBeInstanceOf(Promise);
    expect((await p).valid).toBe(true);
  });
});

describe('default FHIRPath engine (@atomic-ehr/fhirpath)', () => {
  it('evaluates invariants without any options', async () => {
    expect(codes(await validate(ctx, [], { resourceType: 'Thing', low: 1, high: 2 }))).toEqual([]);
    expect(codes(await validate(ctx, [], { resourceType: 'Thing', low: 3, high: 2 }))).toEqual([
      'error fs601 thing-1',
    ]);
  });

  it('answers type tests from the schema resolver', async () => {
    const typed: ValidateContext = {
      resolve: fromSchemas((ref) =>
        ref === 'Thing' || ref === schemas.Thing?.url
          ? ({
              ...schemas.Thing,
              constraint: {
                'thing-2': {
                  expression: 'part.all($this is Thing)',
                  human: 'parts are Things',
                  severity: 'error',
                },
              },
            } as FHIRSchema)
          : (schemas[ref] ?? byUrl.get(ref)),
      ),
    };
    const r = await validate(typed, [], {
      resourceType: 'Thing',
      part: [{ resourceType: 'Thing' }],
    });
    expect(codes(r)).toEqual([]);
  });

  // US Core us-core-13 is written this way: `practitioner or organization or …`. One item
  // that is not a Boolean is true (FHIRPath, Singleton Evaluation of Collections). The
  // engine before 0.2.0 answered empty here — a violation on correct data. This test
  // fails on such an engine.
  it('one non-Boolean operand of `or` / `and` is true (the engine from 0.2.0 on)', async () => {
    const withInvariant = (expression: string): ValidateContext => ({
      resolve: fromSchemas((ref) =>
        ref === 'Thing' || ref === schemas.Thing?.url
          ? ({
              ...schemas.Thing,
              constraint: { 'thing-3': { expression, human: 'has one', severity: 'error' } },
            } as FHIRSchema)
          : (schemas[ref] ?? byUrl.get(ref)),
      ),
    });
    const owner = { reference: 'Thing/1' };
    const one = withInvariant('owner or part');
    expect(codes(await validate(one, [], { resourceType: 'Thing', owner }))).toEqual([]);
    expect(codes(await validate(one, [], { resourceType: 'Thing' }))).toEqual([
      'error fs601 thing-3',
    ]);
    const both = withInvariant('owner and code');
    expect(codes(await validate(both, [], { resourceType: 'Thing', owner, code: 'a' }))).toEqual(
      [],
    );
  });

  it('fhirpath: false turns invariants off', async () => {
    const r = await validate(
      ctx,
      [],
      { resourceType: 'Thing', low: 3, high: 2 },
      { fhirpath: false },
    );
    expect(codes(r)).toEqual([]);
  });

  it('an invariant the engine cannot evaluate is fs602 (warning), reported once, and the resource stays valid', async () => {
    const broken: ValidateContext = {
      resolve: fromSchemas((ref) =>
        ref === 'Thing' || ref === schemas.Thing?.url
          ? ({
              ...schemas.Thing,
              constraint: {
                'thing-3': { expression: 'low.noSuchFunction()', human: 'x', severity: 'error' },
              },
            } as FHIRSchema)
          : (schemas[ref] ?? byUrl.get(ref)),
      ),
    };
    const r = await validate(broken, [], {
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
    expect(codes(await validate(ctx, [], failing, { fhirpath: engine }))).toEqual([
      'error fs601 thing-1',
    ]);
    expect(seen).toEqual(['low <= high']);
  });

  it('custom FHIRPath engine — async', async () => {
    const engine: FHIRPathEvaluator = { evaluate: async () => [true] };
    expect(codes(await validate(ctx, [], failing, { fhirpath: engine }))).toEqual([]);
  });

  it('terminology — async verdict', async () => {
    const r = await validateWith(
      ctx,
      [],
      { resourceType: 'Thing', code: 'z' },
      { fhirpath: false, terminology: { validateCode: async () => 'not-in' } },
    );
    expect(codes(r)).toEqual(['error fs501 urn:vs:letters']);
  });

  it('reference resolver — async verdict', async () => {
    const r = await validateWith(
      ctx,
      [],
      { resourceType: 'Thing', owner: { reference: 'Thing/404' } },
      { fhirpath: false, referenceResolver: { resolve: async () => 'unresolved' } },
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
    const r = await validate(
      ctx,
      [],
      { resourceType: 'Thing', low: 9, part: [{ low: 1 }, { low: 2 }] },
      { fhirpath: slowFirst },
    );
    // Walk order (a node's own invariants, then its children) — not completion order:
    // part.0 answers 20 ms later than part.1 and still comes first.
    expect(r.issues.map((i) => i.path.join('.'))).toEqual(['', 'part.0', 'part.1']);
  });
});
