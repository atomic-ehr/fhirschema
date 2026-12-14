import { describe, expect, it } from 'bun:test';
import type { FHIRSchema } from '../../src/converter/types';
import { type ValidateSettings, validate, fromSchemas } from '../../src/index';
import { buildResolverMap, loadPackageFixtures, packageFixturesAvailable } from '../test-helpers';

// An element with `elementReference` (FHIR `contentReference`) has the CONTENT of another
// element and its own place. The content — type, children, invariants — is the target's;
// how many there may be, and the invariants written on the element itself, are its own.
// DESIGN.md §5.15. The reference validator (Java 7.0.10) was run on the R4 shapes at the
// end; its answers are in the comments.

const U = 'http://example.org/StructureDefinition/';
const THING = `${U}Thing`;
const rule = (expression: string) => ({ expression, human: expression, severity: 'error' });
const to = (...path: string[]) => ({ schema: THING, path: path.join('.') });

const Thing = {
  url: THING,
  name: 'Thing',
  type: 'Thing',
  kind: 'resource',
  class: 'resource',
  elements: {
    resourceType: { type: 'code' },
    // One node; its children are a LIST of the same.
    node: {
      type: 'BackboneElement',
      required: ['name'],
      constraint: { 'node-1': rule('name.empty() or name.length() < 5') },
      elements: {
        name: { type: 'string' },
        child: {
          array: true,
          elementReference: to('node'),
          constraint: { 'child-1': rule("name.empty() or name != 'x'") },
        },
      },
    },
    // A list of at most two; `first` is ONE of the same, `several` at least two.
    items: {
      type: 'BackboneElement',
      array: true,
      max: 2,
      elements: { code: { type: 'code' } },
    },
    first: { elementReference: to('items') },
    several: { array: true, min: 2, elementReference: to('items') },
    many: { array: true, elementReference: to('items') },
    // At least two; `some` is a list of the same with no minimum of its own.
    pairs: { type: 'BackboneElement', array: true, min: 2, elements: { code: { type: 'code' } } },
    some: { array: true, elementReference: to('pairs') },
    // Points nowhere: no content, but what the element states itself still holds.
    lost: { elementReference: to('nope'), constraint: { 'lost-1': rule('false') } },
  },
} as unknown as FHIRSchema;
const BackboneElement = {
  url: `${U}BackboneElement`,
  name: 'BackboneElement',
  type: 'BackboneElement',
  kind: 'complex-type',
  class: 'type',
  elements: {},
} as unknown as FHIRSchema;

const byRef: Record<string, FHIRSchema> = {
  Thing,
  [THING]: Thing,
  BackboneElement,
  [`${U}BackboneElement`]: BackboneElement,
};
const check = (data: Record<string, unknown>, settings?: ValidateSettings) =>
  validate({ resolve: fromSchemas((ref) => byRef[ref]), settings }, [], {
    resourceType: 'Thing',
    ...data,
  });
// Without FHIRPath: the shape alone, no invariant in the way.
const shape = async (data: Record<string, unknown>) =>
  (
    await validate(
      { resolve: fromSchemas((ref) => byRef[ref]) },
      [],
      { resourceType: 'Thing', ...data },
      {
        fhirpath: false,
      },
    )
  ).issues.map((i) => `${i.code} ${i.path.join('.')}`);
const run = async (data: Record<string, unknown>, settings?: ValidateSettings) =>
  (await check(data, settings)).issues.map(
    (i) => `${i.code} ${i.path.join('.')}${i.rule?.key ? ` ${i.rule.key}` : ''}`,
  );

describe('elementReference: how many there may be is the element’s own', () => {
  it('a list of what the target is one of', async () => {
    const nested = { node: { name: 'a', child: [{ name: 'b', child: [{ name: 'c' }] }] } };
    expect(await run(nested)).toEqual([]);
    // One value where the element is a list.
    expect(await run({ node: { name: 'a', child: { name: 'b' } } })).toEqual(['fs203 node.child']);
    // …at any depth.
    expect(
      await run({ node: { name: 'a', child: [{ name: 'b', child: { name: 'c' } }] } }),
    ).toEqual(['fs203 node.child.0.child']);
  });

  it('one of what the target is a list of', async () => {
    expect(await run({ first: { code: 'a' } })).toEqual([]);
    expect(await run({ first: [{ code: 'a' }] })).toEqual(['fs203 first']);
  });

  it('`fs203` is addressed to the element, and says what it expects', async () => {
    const one = (await check({ node: { name: 'a', child: { name: 'b' } } })).issues[0];
    expect([one?.expected, one?.got]).toEqual(['array', 'object']);
    const list = (await check({ first: [{ code: 'a' }] })).issues[0];
    expect([list?.expected, list?.got]).toEqual(['scalar', 'array']);
  });

  it('its own `min` counts; the `max` of the target does not', async () => {
    const three = [{ code: 'a' }, { code: 'b' }, { code: 'c' }];
    expect(await run({ items: three })).toEqual(['fs302 items']);
    expect(await run({ many: three })).toEqual([]);
    expect(await run({ several: [{ code: 'a' }] })).toEqual(['fs303 several']);
    expect(await run({ several: three })).toEqual([]);
    // The `min` of the target is not the element's either.
    expect(await run({ pairs: [{ code: 'a' }] })).toEqual(['fs303 pairs']);
    expect(await run({ some: [{ code: 'a' }] })).toEqual([]);
    const few = (await check({ several: [{ code: 'a' }] })).issues[0];
    expect(few?.rule).toEqual({ rule: 'cardinality', schema: THING, path: 'several' });
  });
});

describe('elementReference: the content is the target’s', () => {
  it('children, types and required elements', async () => {
    const unnamed = { node: { name: 'a', child: [{ child: [{ name: 'b' }] }] } };
    expect(await run(unnamed)).toEqual(['fs301 node.child.0.name']);
    expect(await shape({ node: { name: 'a', child: [{ name: 1 }] } })).toEqual([
      'fs101 node.child.0.name',
    ]);
    expect(await shape({ node: { name: 'a', child: [{ name: 'b', other: 1 }] } })).toEqual([
      'fs201 node.child.0.other',
    ]);
    expect(await shape({ first: { code: 1 } })).toEqual(['fs101 first.code']);
  });

  it('a rule of the content is addressed where the target is written', async () => {
    const unnamed = { node: { name: 'a', child: [{ child: [{ name: 'b' }] }] } };
    const issue = (await check(unnamed)).issues[0];
    expect(issue?.rule).toEqual({ rule: 'required', schema: THING, path: 'node.name' });
  });

  it('a reference that leads nowhere gives the element no content', async () => {
    expect(await shape({ lost: { anything: 1 } })).toEqual(['fs201 lost.anything']);
    // …and the element keeps what it states itself.
    expect(await run({ lost: { anything: 1 } })).toEqual([
      'fs601 lost lost-1',
      'fs201 lost.anything',
    ]);
  });
});

describe('elementReference: invariants', () => {
  it('both apply — the target’s and the element’s own', async () => {
    // The target itself: only its own invariant.
    expect(await run({ node: { name: 'x' } })).toEqual([]);
    expect(await run({ node: { name: 'toolong' } })).toEqual(['fs601 node node-1']);
    // The element that refers to it: the invariant of the target…
    expect(await run({ node: { name: 'a', child: [{ name: 'toolong' }] } })).toEqual([
      'fs601 node.child.0 node-1',
    ]);
    // …and its own.
    expect(await run({ node: { name: 'a', child: [{ name: 'x' }] } })).toEqual([
      'fs601 node.child.0 child-1',
    ]);
  });

  it('each at its own address, so each can be switched off', async () => {
    const data = { node: { name: 'a', child: [{ name: 'x' }, { name: 'toolong' }] } };
    const issues = (await check(data)).issues;
    expect(issues.map((i) => i.rule)).toEqual([
      { rule: 'constraint', schema: THING, path: 'node.child', key: 'child-1' },
      { rule: 'constraint', schema: THING, path: 'node', key: 'node-1' },
    ]);
    const own = { rule: 'constraint', schema: THING, path: 'node.child', key: 'child-1' } as const;
    expect(await run(data, { skip: [own] })).toEqual(['fs601 node.child.1 node-1']);
    const target = { rule: 'constraint', schema: THING, path: 'node', key: 'node-1' } as const;
    expect(await run(data, { skip: [target] })).toEqual(['fs601 node.child.0 child-1']);
  });
});

// Java 7.0.10 was run on each resource (R4).
const R4 = 'hl7.fhir.r4.core';
const available = packageFixturesAvailable(R4);
describe.skipIf(!available)('elementReference on R4 core', () => {
  const map = buildResolverMap(available ? loadPackageFixtures(R4) : []);
  const errors = async (data: unknown, fhirpath = true) => {
    const result = await validate(
      { resolve: fromSchemas((ref) => map.get(ref)) },
      [],
      data,
      fhirpath ? {} : { fhirpath: false },
    );
    return result.issues
      .filter((i) => i.severity === 'error')
      .map((i) => `${i.code} ${i.path.join('.')}${i.rule?.key ? ` ${i.rule.key}` : ''}`);
  };

  const consent = (inner: unknown) => ({
    resourceType: 'Consent',
    status: 'active',
    scope: { text: 'x' },
    category: [{ text: 'x' }],
    policyRule: { text: 'x' },
    provision: { type: 'permit', provision: inner },
  });

  it('Consent.provision.provision is a list of provisions', async () => {
    // Java: nothing. (Before: fs203, "expected scalar" — the cardinality of the target.)
    const nested = [{ type: 'deny', provision: [{ type: 'permit' }] }];
    expect(await errors(consent(nested), false)).toEqual([]);
    // Java: "The property provision must be a JSON Array, not an Object".
    expect(await errors(consent({ type: 'deny' }), false)).toEqual(['fs203 provision.provision']);
  });

  const scenario = (request: unknown) => ({
    resourceType: 'ExampleScenario',
    status: 'draft',
    process: [{ title: 'p', step: [{ operation: { number: '1', request } }] }],
  });

  it('ExampleScenario…operation.request is ONE contained instance', async () => {
    const REQUEST = 'process.0.step.0.operation.request';
    // Java: nothing. (Before: fs203, "expected array".)
    expect(await errors(scenario({ resourceId: 'x' }), false)).toEqual([]);
    // Java: "The property request must be an Object, not an Array".
    expect(await errors(scenario([{ resourceId: 'x' }]), false)).toEqual([`fs203 ${REQUEST}`]);
    // Java: "…containedInstance.resourceId: minimum required = 1, but only found 0".
    expect(await errors(scenario({ versionId: '1' }), false)).toEqual([
      `fs301 ${REQUEST}.resourceId`,
    ]);
  });

  const script = (more: Record<string, unknown>) => ({
    resourceType: 'TestScript',
    url: 'http://example.org/TestScript/t',
    name: 'T',
    status: 'draft',
    ...more,
  });
  const empty = { operation: { encodeRequestUrl: true } };

  it('TestScript: the operation of a test has tst-7 of the setup operation and its own tst-8', async () => {
    const only = async (data: unknown) =>
      (await errors(data)).filter((line) => line.includes(' tst-'));
    // Java: tst-7.
    expect(await only(script({ setup: { action: [empty] } }))).toEqual([
      'fs601 setup.action.0.operation tst-7',
    ]);
    // Java: tst-7 and tst-8. (Before: tst-7 alone.)
    expect(await only(script({ test: [{ action: [empty] }] }))).toEqual([
      'fs601 test.0.action.0.operation tst-7',
      'fs601 test.0.action.0.operation tst-8',
    ]);
    // Java: tst-7 and tst-9.
    expect(await only(script({ teardown: { action: [empty] } }))).toEqual([
      'fs601 teardown.action.0.operation tst-7',
      'fs601 teardown.action.0.operation tst-9',
    ]);
    // Java: nothing.
    const fine = { operation: { encodeRequestUrl: true, url: '/Patient' } };
    expect(await only(script({ test: [{ action: [fine] }] }))).toEqual([]);
  });
});
