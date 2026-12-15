import { describe, expect, it } from 'bun:test';
import { join } from 'node:path';
import type { FHIRSchema } from '../../src/converter/types';
import { createAtomicFhirpath } from '../../src/validator/fhirpath-atomic';
import {
  DEFAULT_CONFIG,
  type ValidateContext,
  type ValidateSettings,
  fromSchemas,
  validate,
} from '../../src/validator/index';
import { buildResolverMap, loadPackageFixtures, packageFixturesAvailable } from '../test-helpers';

// The default FHIRPath engine (@atomic-ehr/fhirpath) as the validator drives it: the type
// of the value comes from the validator's own schemas, an expression the engine refuses
// is reported and never evaluated another way, `trace()` prints nothing.

const U = 'http://example.org/StructureDefinition/';
const CORE = 'http://hl7.org/fhir/StructureDefinition/';
const rule = (expression: string) => ({ expression, human: expression, severity: 'error' });
const type = (name: string, more: Record<string, unknown>) =>
  ({ url: `${U}${name}`, name, type: name, kind: 'complex-type', class: 'type', ...more }) as never;

const schemas: Record<string, FHIRSchema> = {
  BackboneElement: type('BackboneElement', { elements: {} }),
  Thing: type('Thing', {
    kind: 'resource',
    class: 'resource',
    elements: {
      resourceType: { type: 'code' },
      name: { type: 'string', constraint: { 'name-1': rule("trace('name').length() <= 3") } },
      when: { type: 'dateTime', constraint: { 'when-1': rule(WHEN()) } },
      notes: { type: 'string', array: true },
      stays: {
        type: 'BackboneElement',
        array: true,
        elements: { kind: { type: 'code' }, nights: { type: 'integer' } },
        constraint: { 'stay-1': rule('nights > 0') },
      },
    },
    constraint: {
      'thing-1': rule('notes or name'),
      // `length()` of a backbone element: the engine refuses it when it knows the type,
      // and answers `true` when it does not (nothing matches the first condition).
      'thing-2': rule("stays.where(kind = 'none' and $this.length() > 0).empty()"),
    },
  }),
};
function WHEN() {
  return '$this is dateTime implies ($this as dateTime).toString().length() >= 10';
}
const byUrl = new Map(Object.values(schemas).map((s) => [s.url, s]));
const resolve: (ref: string) => FHIRSchema | undefined = (ref) => schemas[ref] ?? byUrl.get(ref);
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
    await validate({ resolve: fromSchemas(resolve), settings }, [], {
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

describe('default engine: a resolver that throws', () => {
  it('the value is evaluated untyped', async () => {
    const engine = await createAtomicFhirpath((ref) => {
      if (ref === 'Broken') throw new Error('registry is down');
      return resolve(ref);
    });
    const context = { resource: {}, rootResource: {}, context: {} };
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
    const neither = await validate({ resolve: fromSchemas(resolve), settings: SKIP_2 }, [], {
      resourceType: 'Thing',
    });
    expect(brief(neither)).toEqual(['fs601 error (root) thing-1']);
  });

  it('several values where one is expected: fs602, a warning', async () => {
    expect(await check({ notes: ['x', 'y'] }, SKIP_2)).toEqual(['fs602 warning (root) thing-1']);
  });

  it('refused for the typed value: fs602 — it is not evaluated again without the type', async () => {
    const data = { stays: [{ kind: 'night', nights: 1 }] };
    const result = await validate({ resolve: fromSchemas(resolve) }, [], {
      resourceType: 'Thing',
      name: 'a',
      ...data,
    });
    expect(brief(result)).toEqual(['fs602 warning (root) thing-2']);
    expect(result.issues[0]?.message).toContain('Cannot apply length() to BackboneElement');
    expect(result.valid).toBe(true);
  });

  it('the answer does not depend on what was validated before', async () => {
    const ctx: ValidateContext = { resolve: fromSchemas((ref) => resolve(ref)) };
    const run = async (data: Record<string, unknown>) =>
      brief(await validate(ctx, [], { resourceType: 'Thing', name: 'a', ...data }));
    const first = await run({ stays: [{ kind: 'night', nights: 0 }] });
    expect(first).toEqual(['fs602 warning (root) thing-2', 'fs601 error stays.0 stay-1']);
    expect(await run({ stays: [{ kind: 'night', nights: 0 }] })).toEqual(first);
    expect(await run({})).toEqual(['fs602 warning (root) thing-2']);
  });
});

// The engine itself prints nothing under `bun test`, so this runs in a process of its own
// (test/support/trace-probe.ts).
describe('default engine: trace()', () => {
  const traced = (setting: string | undefined) => {
    const env: Record<string, string | undefined> = { ...process.env, NODE_ENV: 'production' };
    if (setting === undefined) delete env.FHIRPATH_TRACE;
    else env.FHIRPATH_TRACE = setting;
    const probe = join(import.meta.dir, '..', 'support', 'trace-probe.ts');
    const run = Bun.spawnSync([process.execPath, probe], { env });
    const lines = run.stdout.toString().split('\n');
    const result = lines.find((line) => line.startsWith('RESULT '));
    return {
      ...(JSON.parse(result?.slice(7) ?? '{}') as { issues?: string[]; setting?: string | null }),
      printed: lines.filter((line) => line.includes('[FHIRPath trace]')).length,
    };
  };

  it('prints nothing, and the invariant is evaluated all the same', () => {
    expect(traced(undefined)).toEqual({ issues: ['fs601 name-1'], setting: null, printed: 0 });
  });

  it('FHIRPATH_TRACE=false: nothing either', () => {
    expect(traced('false')).toEqual({ issues: ['fs601 name-1'], setting: 'false', printed: 0 });
  });

  it('FHIRPATH_TRACE set by the caller turns the printing on', () => {
    expect(traced('true')).toEqual({ issues: ['fs601 name-1'], setting: 'true', printed: 1 });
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
  const core = (name: string, more: Record<string, unknown>) =>
    ({ ...(type(name, more) as object), url: `${CORE}${name}`, version: '4.3.0' }) as never;
  const model: Record<string, FHIRSchema> = {
    BackboneElement: core('BackboneElement', { elements: {} }),
    ElementDefinition: core('ElementDefinition', {
      elements: {
        id: { type: 'string' },
        path: { type: 'string' },
        type: {
          type: 'BackboneElement',
          array: true,
          elements: { code: { type: 'uri' }, targetProfile: { type: 'canonical', array: true } },
        },
        binding: { type: 'BackboneElement', elements: { strength: { type: 'code' } } },
      },
    }),
    StructureDefinition: core('StructureDefinition', {
      kind: 'resource',
      class: 'resource',
      elements: {
        resourceType: { type: 'code' },
        snapshot: {
          type: 'BackboneElement',
          elements: { element: { type: 'ElementDefinition', array: true } },
          constraint: { 'sdf-24': rule(SDF_24), 'sdf-25': rule(SDF_25) },
        },
      },
    }),
  };
  const urls = new Map(Object.values(model).map((s) => [s.url, s]));
  const find: (ref: string) => FHIRSchema | undefined = (ref) => model[ref] ?? urls.get(ref);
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
    const result = await validate({ resolve: fromSchemas(find), settings }, [], data);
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

const R4 = packageFixturesAvailable('hl7.fhir.r4.core');
const US_CORE_3 = R4 && packageFixturesAvailable('hl7.fhir.us.core@3.1.0');

describe.skipIf(!R4)('default engine on R4: invariants that test the type of a value', () => {
  const core = R4 ? loadPackageFixtures('hl7.fhir.r4.core') : [];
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
  const failed = async (schemas: FHIRSchema[], data: unknown, key: string) => {
    const map = buildResolverMap(schemas);
    const result = await validate({ resolve: fromSchemas((ref) => map.get(ref)) }, [], data);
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
    const all = [...core, ...(US_CORE_3 ? loadPackageFixtures('hl7.fhir.us.core@3.1.0') : [])];
    const LAB = 'http://hl7.org/fhir/us/core/StructureDefinition/us-core-observation-lab';
    expect(await failed(all, observation(LAB, '2023'), 'us-core-1')).toEqual([
      'fs601 error effectiveDateTime us-core-1',
    ]);
    expect(await failed(all, observation(LAB, '2023-06-21'), 'us-core-1')).toEqual([]);
  });
});

// ─── resolve() ────────────────────────────────────────────────────────────────

describe('default engine: resolve() and `resolveReference`', () => {
  const ref = {
    type: 'Reference',
    constraint: {
      // "Signed by a practitioner": decided by what the reference points to.
      'by-1': rule(
        'resolve().empty() or resolve().resourceType = "Practitioner"'.replace(/"/g, "'"),
      ),
    },
  };
  const model: Record<string, FHIRSchema> = {
    Reference: type('Reference', {
      elements: {
        reference: { type: 'string' },
        identifier: { elements: { system: { type: 'uri' }, value: { type: 'string' } } },
      },
    }),
    Note: type('Note', {
      kind: 'resource',
      class: 'resource',
      elements: { resourceType: { type: 'code' }, id: { type: 'id' }, author: ref },
    }),
  };
  const urls = new Map(Object.values(model).map((s) => [s.url, s]));
  const find: (ref: string) => FHIRSchema | undefined = (r) => model[r] ?? urls.get(r);
  const note = (author: unknown, more: Record<string, unknown> = {}) => ({
    resourceType: 'Note',
    author,
    ...more,
  });
  type Options = NonNullable<Parameters<typeof validate>[3]>;
  // (`contained` is not in this model: only the invariant is looked at.)
  const run = async (data: unknown, resolveReference?: Options['resolveReference']) =>
    brief(await validate({ resolve: fromSchemas(find) }, [], data, { resolveReference })).filter(
      (line) => line.endsWith('by-1'),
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
    const ctx: ValidateContext = { resolve: fromSchemas((r) => find(r)) };
    const options: Options = { resolveReference: () => ({ resourceType: 'Organization' }) };
    expect(brief(await validate(ctx, [], note(AUTHOR), options))).toEqual(ERROR);
    expect(brief(await validate(ctx, [], note(AUTHOR)))).toEqual([]);
    const other: Options = { resolveReference: () => ({ resourceType: 'Practitioner' }) };
    expect(brief(await validate(ctx, [], note(AUTHOR), other))).toEqual([]);
  });

  it('createAtomicFhirpath takes it as an option; withReferences gives another view', async () => {
    const data = note(AUTHOR);
    const expression = 'author.resolve().resourceType';
    const variables = { resource: data, rootResource: data };
    const engine = await createAtomicFhirpath(find as never, {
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

const US_CORE = R4 && packageFixturesAvailable('hl7.fhir.us.core');
describe.skipIf(!US_CORE)('resolveReference on US Core 5.0.1: provenance-1', () => {
  const map = US_CORE
    ? buildResolverMap([
        ...loadPackageFixtures('hl7.fhir.us.core'),
        ...loadPackageFixtures('hl7.fhir.r4.core'),
      ])
    : new Map<string, FHIRSchema>();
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
      { resolve: fromSchemas((r) => map.get(r)) },
      [],
      data,
      target ? { resolveReference: () => target } : {},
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
