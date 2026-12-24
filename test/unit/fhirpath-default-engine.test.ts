import { describe, expect, it } from 'bun:test';
import { join } from 'node:path';
import type { FHIRSchema } from '../../src/converter/types';
import { type Context, createContext, type ResolveReference, validate } from '../../src/index';
import { createAtomicFhirpath } from '../../src/validator/fhirpath-atomic';
import { DEFAULT_CONFIG, type ValidateSettings } from '../../src/validator/index';
import {
  CORE,
  packageAvailable,
  packageContext,
  type SdRows,
  sd,
  testContext,
} from '../support/sd';

// The default FHIRPath engine (@atomic-ehr/fhirpath) as the validator drives it: the type
// of the value comes from the validator's own schemas, an expression the engine refuses
// is reported and never evaluated another way, `trace()` prints nothing.

const rule = (key: string, expression: string) => ({
  key,
  expression,
  human: expression,
  severity: 'error',
});
const one = { min: 0, max: '1' };
const many = { min: 0, max: '*' };
const t = (code: string) => [{ code }];

// Types are asked for by the core url of their code.
const backbone = sd({ type: 'BackboneElement', kind: 'complex-type' });
const thing = sd({ type: 'Thing' }, {
  Thing: {
    constraint: [
      rule('thing-1', 'notes or name'),
      // `length()` of a backbone element: the engine refuses it when it knows the type,
      // and answers `true` when it does not (nothing matches the first condition).
      rule('thing-2', "stays.where(kind = 'none' and $this.length() > 0).empty()"),
    ],
  },
  'Thing.name': {
    ...one,
    type: t('string'),
    constraint: [rule('name-1', "trace('name').length() <= 3")],
  },
  'Thing.when': { ...one, type: t('dateTime'), constraint: [rule('when-1', WHEN())] },
  'Thing.notes': { ...many, type: t('string') },
  'Thing.stays': {
    ...many,
    type: t('BackboneElement'),
    constraint: [rule('stay-1', 'nights > 0')],
  },
  'Thing.stays.kind': { ...one, type: t('code') },
  'Thing.stays.nights': { ...one, type: t('integer') },
} as SdRows);
function WHEN() {
  return '$this is dateTime implies ($this as dateTime).toString().length() >= 10';
}
const thingContext = (settings?: ValidateSettings) =>
  testContext([backbone, thing], settings ? { settings } : {});
// What the engine is given as its type model: the resolver of a context, asked by a type
// name or a url.
const lookupOf =
  (ctx: Context) =>
  (ref: string): Promise<FHIRSchema | undefined> =>
    ctx.fhirschema.resolve(ref.includes('/') ? ref : `${CORE}${ref}`);
const things = thingContext();
const resolve = async (ref: string) => lookupOf(await things)(ref);
const brief = (r: {
  issues: Array<{
    code: string;
    severity?: string;
    path: (string | number)[];
    rule?: { key?: string };
  }>;
}) => r.issues.map((i) => `${i.code} ${i.severity} ${i.path.join('.') || '(root)'} ${i.rule?.key}`);
const check = async (data: Record<string, unknown>, settings?: ValidateSettings) =>
  brief(
    await validate(await thingContext(settings), {
      resourceType: 'Thing',
      name: 'a',
      ...data,
    }),
  );
const SKIP_2: ValidateSettings = { skip: [{ rule: 'constraint', key: 'thing-2' }] };

describe('default engine: the value has a type', () => {
  const context = { resource: {}, rootResource: {}, context: {} };

  it('a nested element is typed by its place in the type', async () => {
    const engine = await createAtomicFhirpath(resolve);
    const stay = { kind: 'night', nights: 2 };
    const node = { type: 'Thing', path: 'stays' };
    expect(await engine.evaluate('nights > 1', stay, context, node)).toEqual([true]);
    expect(await engine.evaluate('nights is integer', stay, context, node)).toEqual([true]);
    // Without the node the engine sees JSON: a number, not a FHIR integer.
    expect(await engine.evaluate('nights is integer', stay, context)).toEqual([false]);
  });

  it('a primitive value is typed too: `is` and `as` see the FHIR type', async () => {
    const engine = await createAtomicFhirpath(resolve);
    const node = { type: 'dateTime' };
    expect(await engine.evaluate('$this is dateTime', '2023', context, node)).toEqual([true]);
    expect(
      await engine.evaluate('($this as dateTime).toString().length()', '2023', context, node),
    ).toEqual([4]);
    expect(await engine.evaluate('$this is dateTime', '2023', context)).toEqual([false]);
  });

  it('so an invariant that tests the type of a primitive can fail', async () => {
    expect(await check({ when: '2023' }, SKIP_2)).toEqual(['fs601 error when when-1']);
    expect(await check({ when: '2023-06-21' }, SKIP_2)).toEqual([]);
  });

  it('a place the model does not know is evaluated untyped, not refused', async () => {
    const engine = await createAtomicFhirpath(resolve);
    const node = { type: 'Thing', path: 'nowhere.at.all' };
    expect(await engine.evaluate('nights > 1', { nights: 2 }, context, node)).toEqual([true]);
    expect(await engine.evaluate('nights > 1', { nights: 2 }, context, { type: 'Nope' })).toEqual([
      true,
    ]);
  });
});

describe('default engine: its type model is the schemas of the validation', () => {
  const context = { resource: {}, rootResource: {}, context: {} };
  // `Tree.part.part` has no type of its own: it is `Tree.part` again (contentReference).
  const tree = sd({ type: 'Tree' }, {
    'Tree.part': { ...many, type: t('BackboneElement') },
    'Tree.part.count': { ...one, type: t('integer') },
    'Tree.part.part': { ...many, contentReference: '#Tree.part' },
  } as SdRows);
  const trees = testContext([backbone, tree]);
  const asked: string[] = [];
  const lookup = async (ref: string) => {
    asked.push(ref);
    return lookupOf(await trees)(ref);
  };

  it('an element defined by reference to another is typed as that element, at any depth', async () => {
    const engine = await createAtomicFhirpath(lookup);
    const part = { count: 2 };
    for (const path of ['part', 'part.part', 'part.part.part']) {
      expect(
        await engine.evaluate('count is integer', part, context, { type: 'Tree', path }),
      ).toEqual([true]);
    }
  });

  it('an expression that walks through such a reference is typed on the way too', async () => {
    const engine = await createAtomicFhirpath(lookup);
    const root = {
      resourceType: 'Tree',
      part: [{ count: 1, part: [{ count: 2, part: [{ count: 3 }] }] }],
    };
    for (const path of ['part.count', 'part.part.count', 'part.part.part.count']) {
      expect(await engine.evaluate(`${path} is integer`, root, context, { type: 'Tree' })).toEqual([
        true,
      ]);
    }
  });

  it('the engine asks for a reference as it is written, and for nothing else', async () => {
    asked.length = 0;
    const engine = await createAtomicFhirpath(lookup);
    await engine.evaluate('count', { count: 2 }, context, { type: 'Tree', path: 'part.part' });
    // The type by its name, the base of an element by its name, the target of the
    // reference by the url the schema writes — never the name of an element.
    expect([...new Set(asked)].sort()).toEqual(['BackboneElement', 'Tree', `${CORE}Tree`]);
  });

  it('a function of a resource knows a resource by its schema: getResourceKey()', async () => {
    const engine = await createAtomicFhirpath(lookup);
    const resource = { resourceType: 'Tree', id: 't1' };
    expect(await engine.evaluate('getResourceKey()', resource, context, { type: 'Tree' })).toEqual([
      't1',
    ]);
  });
});

describe('default engine: a resolver that throws', () => {
  it('the error is thrown, not evaluated untyped; the failure is not kept', async () => {
    let down = true;
    const engine = await createAtomicFhirpath((ref) => {
      if (ref === 'Broken' && down) throw new Error('registry is down');
      return resolve(ref);
    });
    const context = { resource: {}, rootResource: {}, context: {} };
    await expect(
      engine.evaluate('nights > 1', { nights: 2 }, context, { type: 'Broken' }),
    ).rejects.toThrow('registry is down');
    down = false;
    expect(await engine.evaluate('nights > 1', { nights: 2 }, context, { type: 'Broken' })).toEqual(
      [true],
    );
  });
});

describe('default engine: an expression it refuses', () => {
  it('an expression is evaluated as written, once: as() on several values is not retried as ofType()', async () => {
    const engine = await createAtomicFhirpath(async () => undefined);
    const patient = { resourceType: 'Patient', name: [{ family: 'a' }, { family: 'b' }] };
    await expect(engine.evaluate('name.as(HumanName)', patient, {})).rejects.toThrow(
      'as() can only be used on single values',
    );
  });

  it('one value that is not a Boolean is true — with the type as well', async () => {
    expect(await check({ notes: ['x'] }, SKIP_2)).toEqual([]);
    const neither = await validate(await thingContext(SKIP_2), {
      resourceType: 'Thing',
    });
    expect(brief(neither)).toEqual(['fs601 error (root) thing-1']);
  });

  it('several values where one is expected: fs602, a warning', async () => {
    expect(await check({ notes: ['x', 'y'] }, SKIP_2)).toEqual(['fs602 warning (root) thing-1']);
  });

  it('refused for the typed value: fs602 — it is not evaluated again without the type', async () => {
    const data = { stays: [{ kind: 'night', nights: 1 }] };
    const result = await validate(await thingContext(), {
      resourceType: 'Thing',
      name: 'a',
      ...data,
    });
    expect(brief(result)).toEqual(['fs602 warning (root) thing-2']);
    expect(result.issues[0]?.message).toContain('Cannot apply length() to BackboneElement');
    expect(result.valid).toBe(true);
  });

  it('the answer does not depend on what was validated before', async () => {
    const ctx = await thingContext();
    const run = async (data: Record<string, unknown>) =>
      brief(await validate(ctx, { resourceType: 'Thing', name: 'a', ...data }));
    const first = await run({ stays: [{ kind: 'night', nights: 0 }] });
    expect(first).toEqual(['fs602 warning (root) thing-2', 'fs601 error stays.0 stay-1']);
    expect(await run({ stays: [{ kind: 'night', nights: 0 }] })).toEqual(first);
    expect(await run({})).toEqual(['fs602 warning (root) thing-2']);
  });
});

// The engine itself prints nothing under `bun test`, so this runs in a process of its own
// (test/support/trace-probe.ts).
describe('default engine: trace()', () => {
  const traced = (setting: string | undefined, sink = false) => {
    const env: Record<string, string | undefined> = { ...process.env, NODE_ENV: 'production' };
    if (setting === undefined) delete env.FHIRPATH_TRACE;
    else env.FHIRPATH_TRACE = setting;
    if (sink) env.PROBE_SINK = '1';
    else delete env.PROBE_SINK;
    const probe = join(import.meta.dir, '..', 'support', 'trace-probe.ts');
    const run = Bun.spawnSync([process.execPath, probe], { env });
    const lines = run.stdout.toString().split('\n');
    const result = lines.find((line) => line.startsWith('RESULT '));
    return {
      ...(JSON.parse(result?.slice(7) ?? '{}') as {
        issues?: string[];
        setting?: string | null;
        got?: unknown[];
      }),
      printed: lines.filter((line) => line.includes('[FHIRPath trace]')).length,
    };
  };
  const SILENT = { issues: ['fs601 name-1'], got: [], printed: 0 };

  it('prints nothing, and the invariant is evaluated all the same', () => {
    expect(traced(undefined)).toEqual({ ...SILENT, setting: null });
  });

  it('the environment of the process decides nothing: FHIRPATH_TRACE prints nothing', () => {
    expect(traced('false')).toEqual({ ...SILENT, setting: 'false' });
    expect(traced('true')).toEqual({ ...SILENT, setting: 'true' });
    expect(traced('1')).toEqual({ ...SILENT, setting: '1' });
  });

  it('createContext({ onTrace }): the calls go to the sink, and still nothing is printed', () => {
    expect(traced(undefined, true)).toEqual({
      issues: ['fs601 name-1'],
      setting: null,
      got: [{ name: 'name', values: ['abcd'] }],
      printed: 0,
    });
  });

  it('createAtomicFhirpath takes the sink as an option', async () => {
    const got: unknown[] = [];
    const engine = await createAtomicFhirpath(async () => undefined, {
      onTrace: (event) => got.push(event),
    });
    expect(await engine.evaluate("trace('n').length()", 'abc')).toEqual([3]);
    expect(got).toEqual([{ name: 'n', values: ['abc'] }]);
    const silent = await createAtomicFhirpath(async () => undefined);
    expect(await silent.evaluate("trace('n').length()", 'abc')).toEqual([3]);
  });
});

// ─── R4B sdf-24 / sdf-25 ──────────────────────────────────────────────────────

// As published in R4B (4.3.0): `$this` inside `where()` is an ElementDefinition, and
// `length()` of it is not defined. R5 rewrote both with `$this.path.length()`.
const SDF_24 =
  "element.where(type.code='Reference' and id.endsWith('.reference') and type.targetProfile.exists() and id.substring(0,$this.length()-10) in %context.element.where(type.code='CodeableReference').id).exists().not()";
const SDF_25 =
  "element.where(type.code='CodeableConcept' and id.endsWith('.concept') and binding.exists() and id.substring(0,$this.length()-8) in %context.element.where(type.code='CodeableReference').id).exists().not()";

// A registry may answer the NAME of a type with a schema derived from that type (a profile
// declared `specialization`: `ad-practitioner-profile` of fhir-test-cases). The engine walks
// `base` by the last segment of its url; until 0.2.2 it had no guard against a cycle and the
// validation never ended. Run in a process of its own so that a hang is a failed test, not a hung run
// (test/support/base-cycle-probe.ts).
describe('default engine: a type name answered with a schema derived from the type', () => {
  it('the validation ends, and the invariant of the derived schema is evaluated', () => {
    const probe = join(import.meta.dir, '..', 'support', 'base-cycle-probe.ts');
    const run = Bun.spawnSync([process.execPath, probe], {
      timeout: 20_000,
      killSignal: 'SIGKILL',
    });
    expect({ exitCode: run.exitCode, out: run.stdout.toString().trim() }).toEqual({
      exitCode: 0,
      out: 'RESULT ["fs601 my-1"]',
    });
  }, 30_000);
});

describe('default replacements: sdf-24 and sdf-25 of R4B', () => {
  const R4B = { version: '4.3.0' };
  const model = [
    sd({ type: 'BackboneElement', kind: 'complex-type', ...R4B }),
    sd({ type: 'ElementDefinition', kind: 'complex-type', ...R4B }, {
      'ElementDefinition.id': { ...one, type: t('string') },
      'ElementDefinition.path': { ...one, type: t('string') },
      'ElementDefinition.type': { ...many, type: t('BackboneElement') },
      'ElementDefinition.type.code': { ...one, type: t('uri') },
      'ElementDefinition.type.targetProfile': { ...many, type: t('canonical') },
      'ElementDefinition.binding': { ...one, type: t('BackboneElement') },
      'ElementDefinition.binding.strength': { ...one, type: t('code') },
    } as SdRows),
    sd({ type: 'StructureDefinition', ...R4B }, {
      'StructureDefinition.snapshot': {
        ...one,
        type: t('BackboneElement'),
        constraint: [rule('sdf-24', SDF_24), rule('sdf-25', SDF_25)],
      },
      'StructureDefinition.snapshot.element': { ...many, type: t('ElementDefinition') },
    } as SdRows),
  ];
  const el = (path: string, code: string, more: Record<string, unknown> = {}) => ({
    id: path,
    path,
    type: [{ code, ...more }],
  });
  const definition = (...element: unknown[]) => ({
    resourceType: 'StructureDefinition',
    snapshot: { element },
  });
  const TARGET = { targetProfile: [`${CORE}Patient`] };
  // The target profile and the binding belong on the CodeableReference itself.
  const wrong = definition(
    el('X.reason', 'CodeableReference'),
    el('X.reason.reference', 'Reference', TARGET),
    { ...el('X.reason.concept', 'CodeableConcept'), binding: { strength: 'example' } },
  );
  const right = definition(
    el('X.reason', 'CodeableReference'),
    el('X.other.reference', 'Reference', TARGET),
    { ...el('X.other.concept', 'CodeableConcept'), binding: { strength: 'example' } },
  );
  // The two default entries alone: this model of ElementDefinition has none of the other
  // invariants the default list names for 4.3.0.
  const SDF: ValidateSettings = {
    replace: DEFAULT_CONFIG.replace.filter((entry) => entry.key.startsWith('sdf-')),
  };
  const run = async (data: unknown, settings: ValidateSettings = SDF) => {
    const result = await validate(await testContext(model, { settings }), data);
    return {
      issues: brief(result),
      replaced: (result.replaced ?? []).map((r) => `${r.key}×${r.count}`),
    };
  };

  it('as published the engine refuses both, whatever the data', async () => {
    const published: ValidateSettings = { replace: [] };
    const refused = ['fs602 warning snapshot sdf-24', 'fs602 warning snapshot sdf-25'];
    expect((await run(wrong, published)).issues).toEqual(refused);
    expect((await run(right, published)).issues).toEqual(refused);
  });

  it('with the text of R5 they are evaluated: a violation is an error', async () => {
    expect(await run(wrong)).toEqual({
      issues: ['fs601 error snapshot sdf-24', 'fs601 error snapshot sdf-25'],
      replaced: ['sdf-24×1', 'sdf-25×1'],
    });
    expect(await run(right)).toEqual({ issues: [], replaced: ['sdf-24×1', 'sdf-25×1'] });
  });
});

// ─── published packages ───────────────────────────────────────────────────────

const R4 = packageAvailable('hl7.fhir.r4.core');
const US_CORE_3 = R4 && packageAvailable('hl7.fhir.us.core@3.1.0');

describe.skipIf(!R4)('default engine on R4: invariants that test the type of a value', () => {
  const core = ['hl7.fhir.r4.core'];
  const observation = (profile: string, effectiveDateTime: string) => ({
    resourceType: 'Observation',
    meta: { profile: [profile] },
    status: 'final',
    category: [
      {
        coding: [
          {
            system: 'http://terminology.hl7.org/CodeSystem/observation-category',
            code: profile.endsWith('vitalsigns') ? 'vital-signs' : 'laboratory',
          },
        ],
      },
    ],
    code: { text: 'x' },
    subject: { reference: 'Patient/1' },
    effectiveDateTime,
    valueString: 'x',
  });
  const failed = async (packages: string[], data: unknown, key: string) => {
    const result = await validate(await packageContext(packages), data);
    return brief(result).filter((line) => line.endsWith(` ${key}`));
  };

  // vs-1: `($this as dateTime).toString().length() >= 8`.
  it('vs-1 (vital signs): a year alone is an error, a day is not', async () => {
    const VS = `${CORE}vitalsigns`;
    expect(await failed(core, observation(VS, '2023'), 'vs-1')).toEqual([
      'fs601 error effectiveDateTime vs-1',
    ]);
    expect(await failed(core, observation(VS, '2023-06-21'), 'vs-1')).toEqual([]);
  });

  it.skipIf(!US_CORE_3)('us-core-1 (US Core 3.1.0): the same', async () => {
    const all = [...core, 'hl7.fhir.us.core@3.1.0'];
    const LAB = 'http://hl7.org/fhir/us/core/StructureDefinition/us-core-observation-lab';
    expect(await failed(all, observation(LAB, '2023'), 'us-core-1')).toEqual([
      'fs601 error effectiveDateTime us-core-1',
    ]);
    expect(await failed(all, observation(LAB, '2023-06-21'), 'us-core-1')).toEqual([]);
  });
});

// ─── resolve() ────────────────────────────────────────────────────────────────

describe('default engine: resolve() and `resolveReference`', () => {
  const model = [
    sd({ type: 'Reference', kind: 'complex-type' }, {
      'Reference.reference': { ...one, type: t('string') },
      // A group of children without a type of its own (BackboneElement has no SD here).
      'Reference.identifier': { ...one },
      'Reference.identifier.system': { ...one, type: t('uri') },
      'Reference.identifier.value': { ...one, type: t('string') },
    } as SdRows),
    sd({ type: 'Note' }, {
      'Note.id': { ...one, type: t('id') },
      'Note.author': {
        ...one,
        type: t('Reference'),
        // "Signed by a practitioner": decided by what the reference points to.
        constraint: [rule('by-1', "resolve().empty() or resolve().resourceType = 'Practitioner'")],
      },
    } as SdRows),
  ];
  const noteContext = (resolveReference?: ResolveReference) =>
    testContext(model, resolveReference ? { resolveReference } : {});
  const note = (author: unknown, more: Record<string, unknown> = {}) => ({
    resourceType: 'Note',
    author,
    ...more,
  });
  // (`contained` is not in this model: only the invariant is looked at.)
  const run = async (data: unknown, resolveReference?: ResolveReference) =>
    brief(await validate(await noteContext(resolveReference), data)).filter((line) =>
      line.endsWith('by-1'),
    );
  const ERROR = ['fs601 error author by-1'];
  const AUTHOR = { reference: 'Organization/1' };

  it('without it a reference to another resource resolves to nothing', async () => {
    expect(await run(note(AUTHOR))).toEqual([]);
  });

  it('with it the invariant sees the target', async () => {
    expect(await run(note(AUTHOR), () => ({ resourceType: 'Organization' }))).toEqual(ERROR);
    expect(await run(note(AUTHOR), () => ({ resourceType: 'Practitioner' }))).toEqual([]);
    // The answer may be a Promise.
    expect(await run(note(AUTHOR), async () => ({ resourceType: 'Organization' }))).toEqual(ERROR);
  });

  it('is told the reference, the value and the resources around it', async () => {
    const asked: unknown[] = [];
    const data = note(AUTHOR, { id: 'n1' });
    await run(data, (request) => {
      asked.push(request);
      return undefined;
    });
    expect(asked).toEqual([
      { reference: 'Organization/1', item: AUTHOR, resource: data, rootResource: data },
    ]);
  });

  it('a Reference with an identifier only is asked for too', async () => {
    const asked: unknown[] = [];
    const identifier = { system: 'urn:x', value: '7' };
    const issues = await run(note({ identifier }), (request) => {
      asked.push(request.identifier);
      return { resourceType: 'Organization' };
    });
    // Once for each `resolve()` the expression gets to: nothing is remembered between them.
    expect(asked).toEqual([identifier, identifier]);
    expect(issues).toEqual(ERROR);
  });

  it('not found — `undefined`, `null` or an exception — is nothing, not an error', async () => {
    expect(await run(note(AUTHOR), () => undefined)).toEqual([]);
    expect(await run(note(AUTHOR), () => null)).toEqual([]);
    expect(
      await run(note(AUTHOR), () => {
        throw new Error('the server is down');
      }),
    ).toEqual([]);
  });

  it('a contained resource is found by the engine itself', async () => {
    let asked = 0;
    const contained = { contained: [{ resourceType: 'Organization', id: 'o' }] };
    const issues = await run(note({ reference: '#o' }, contained), () => {
      asked++;
      return undefined;
    });
    expect(issues).toEqual(ERROR);
    expect(asked).toBe(0);
  });

  it('belongs to one validation: the next one without it resolves nothing again', async () => {
    // A resolver of its own, so the shared engine is built by the first call below.
    const fcm = (await noteContext()).fcm;
    const ctx = createContext({ fcm });
    const withIt = { ...ctx, resolveReference: () => ({ resourceType: 'Organization' }) };
    expect(brief(await validate(withIt, note(AUTHOR)))).toEqual(ERROR);
    expect(brief(await validate(ctx, note(AUTHOR)))).toEqual([]);
    const other = { ...ctx, resolveReference: () => ({ resourceType: 'Practitioner' }) };
    expect(brief(await validate(other, note(AUTHOR)))).toEqual([]);
  });

  it('createAtomicFhirpath takes it as an option; withReferences gives another view', async () => {
    const data = note(AUTHOR);
    const expression = 'author.resolve().resourceType';
    const variables = { resource: data, rootResource: data };
    const engine = await createAtomicFhirpath(lookupOf(await noteContext()) as never, {
      resolveReference: () => ({ resourceType: 'Organization' }),
    });
    expect(await engine.evaluate(expression, data, variables)).toEqual(['Organization']);
    const practitioner = engine.withReferences(() => ({ resourceType: 'Practitioner' }));
    expect(await practitioner.evaluate(expression, data, variables)).toEqual(['Practitioner']);
    expect(await engine.withReferences(undefined).evaluate(expression, data, variables)).toEqual(
      [],
    );
  });
});

const US_CORE = R4 && packageAvailable('hl7.fhir.us.core');
describe.skipIf(!US_CORE)('resolveReference on US Core 5.0.1: provenance-1', () => {
  // "An agent that is a practitioner or a device acts on behalf of an organization."
  const provenance = (onBehalfOf?: unknown) => ({
    resourceType: 'Provenance',
    meta: { profile: ['http://hl7.org/fhir/us/core/StructureDefinition/us-core-provenance'] },
    target: [{ reference: 'Patient/1' }],
    recorded: '2024-01-01T00:00:00Z',
    agent: [
      {
        type: {
          coding: [
            {
              system: 'http://terminology.hl7.org/CodeSystem/provenance-participant-type',
              code: 'author',
            },
          ],
        },
        who: { reference: 'Practitioner/1' },
        ...(onBehalfOf ? { onBehalfOf } : {}),
      },
    ],
  });
  const run = async (data: unknown, target?: unknown) => {
    const result = await validate(
      await packageContext(
        ['hl7.fhir.us.core', 'hl7.fhir.r4.core'],
        [],
        target ? { resolveReference: () => target } : {},
      ),
      data,
    );
    return brief(result).filter((line) => line.endsWith('provenance-1'));
  };

  it('the invariant depends on the target: it needs the target to be checked', async () => {
    const practitioner = { resourceType: 'Practitioner', id: '1' };
    expect(await run(provenance())).toEqual([]);
    expect(await run(provenance(), practitioner)).toEqual(['fs601 error agent.0 provenance-1']);
    expect(await run(provenance({ reference: 'Organization/1' }), practitioner)).toEqual([]);
    expect(await run(provenance(), { resourceType: 'Organization', id: '1' })).toEqual([]);
  });
});

describe('default engine: %extension of a contextInvariant', () => {
  // FHIR: in a contextInvariant `%extension` is the extension, the focus is the element it
  // is on. The validator gives it to the engine as a variable — the engine reads it itself.
  const A = 'http://t/a';
  const definitions = (contextInvariant: string[]) => [
    sd({ type: 'Thing', version: '4.0.1' }, {
      'Thing.name': { ...many, type: t('Name') },
    } as SdRows),
    sd({ type: 'Name', kind: 'complex-type' }, {
      'Name.extension': { ...many, type: t('Extension') },
      'Name.family': { ...one, type: t('string') },
    } as SdRows),
    sd({ type: 'string', kind: 'primitive-type' }),
    sd({ type: 'uri', kind: 'primitive-type' }),
    sd({ type: 'Extension', kind: 'complex-type' }, {
      'Extension.url': { min: 1, max: '1', type: t('uri') },
      'Extension.value[x]': { ...one, type: t('string') },
    } as SdRows),
    sd(
      {
        type: 'Extension',
        url: A,
        kind: 'complex-type',
        base: 'Extension',
        extra: { context: [{ type: 'element', expression: 'Thing.name' }], contextInvariant },
      },
      {},
    ),
  ];
  const run = async (invariant: string, value?: string) => {
    const result = await validate(await testContext(definitions([invariant])), {
      resourceType: 'Thing',
      name: [{ family: 'A', extension: [{ url: A, ...(value && { valueString: value }) }] }],
    });
    expect(result.notChecked ?? []).toEqual([]);
    return result.issues.map((i) => `${i.code} ${i.severity} ${i.path.join('.')}`);
  };
  const broken = ['fs1104 error name.0.extension.0'];

  it('is the extension itself: its url and its value are read', async () => {
    expect(await run(`%extension.url = '${A}'`)).toEqual([]);
    expect(await run("%extension.url = 'http://t/b'")).toEqual(broken);
    expect(await run('%extension.value.exists()', 'v')).toEqual([]);
    expect(await run('%extension.value.exists()')).toEqual(broken);
    expect(await run("%extension.value = 'w'", 'v')).toEqual(broken);
  });

  it('the focus stays the element the extension is on', async () => {
    expect(await run("%extension.value = 'v' and family = 'A'", 'v')).toEqual([]);
    expect(await run("%extension.value = 'v' and family = 'B'", 'v')).toEqual(broken);
  });
});
