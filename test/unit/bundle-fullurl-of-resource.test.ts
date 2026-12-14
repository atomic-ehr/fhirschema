import { describe, expect, it } from 'bun:test';
import type { FHIRSchema } from '../../src/converter/types';
import { toOperationOutcome, type ValidateSettings, validate, fromSchemas } from '../../src/index';
import { buildResolverMap, loadPackageFixtures, packageFixturesAvailable } from '../test-helpers';

// `Bundle.entry.fullUrl` that reads as the address of a resource on a REST server —
// `http(s)://…/<resource type>/<id>` — has to end with the type and id of the resource
// in the entry: fs1008. The reference validator (Java 7.0.10) was run on every shape
// below — 44 Bundles on R4, three more on R5 — and reports the same entries ("The
// fullUrl … looks like a RESTful server URL, so it must end with the correct type and
// id" / "… but the resource has no id"). DESIGN.md §5.14.

const H = 'http://hl7.org/fhir/StructureDefinition/';
const def = (name: string, more: Record<string, unknown>) =>
  ({ url: `${H}${name}`, name, type: name, ...more }) as unknown as FHIRSchema;
const primitive = (name: string) => def(name, { kind: 'primitive-type' });
const resource = (name: string, more: Record<string, unknown> = {}) =>
  def(name, { kind: 'resource', derivation: 'specialization', base: `${H}Resource`, ...more });

// A registry written by hand: the rule reads nothing but the names of resource types.
const model = (resourceHasBase: boolean): Record<string, FHIRSchema> => {
  const list = [
    def('Resource', {
      kind: 'resource',
      abstract: true,
      ...(resourceHasBase ? { base: `${H}Base`, derivation: 'specialization' } : {}),
      elements: { resourceType: { type: 'code' }, id: { type: 'id' } },
    }),
    resource('Patient', { elements: { active: { type: 'boolean' } } }),
    resource('Organization'),
    resource('Person'),
    resource('RelatedPerson'),
    resource('Bundle', {
      elements: {
        type: { type: 'code' },
        entry: {
          array: true,
          elements: { fullUrl: { type: 'uri' }, resource: { type: 'Resource' } },
        },
      },
    }),
    resource('Parameters', {
      elements: {
        parameter: {
          array: true,
          elements: { name: { type: 'string' }, resource: { type: 'Resource' } },
        },
      },
    }),
    def('HumanName', { kind: 'complex-type', base: `${H}Element` }),
    // A profile: it has a name, yet no server has `/slimpatient/<id>`.
    {
      url: 'http://test/slimpatient',
      name: 'slimpatient',
      type: 'Patient',
      kind: 'resource',
      derivation: 'constraint',
      base: `${H}Patient`,
    } as unknown as FHIRSchema,
    primitive('code'),
    primitive('id'),
    primitive('uri'),
    primitive('string'),
    primitive('boolean'),
  ];
  const out: Record<string, FHIRSchema> = {};
  for (const schema of list) {
    out[schema.url as string] = schema;
    out[schema.name as string] = schema;
  }
  return out;
};

type Res = Record<string, unknown>;
const patient = (id?: unknown, more: Res = {}): Res => ({
  resourceType: 'Patient',
  ...(id === undefined ? {} : { id }),
  ...more,
});
const bundle = (...entries: Array<[string, unknown] | Res>): Res => ({
  resourceType: 'Bundle',
  type: 'collection',
  entry: entries.map((e) => (Array.isArray(e) ? { fullUrl: e[0], resource: e[1] } : e)),
});

const runner =
  (resolve: (ref: string) => FHIRSchema | undefined) =>
  async (data: unknown, settings?: ValidateSettings) => {
    const result = await validate({ resolve: fromSchemas(resolve), settings }, [], data, {
      fhirpath: false,
    });
    return {
      result,
      issues: result.issues
        .filter((i) => i.code === 'fs1008')
        .map((i) => `${i.severity} ${i.path.join('.')} ${i.expected}`),
      all: result.issues.map((i) => `${i.code} ${i.path.join('.')}`),
    };
  };

const r4like = model(false);
const run = runner((ref) => r4like[ref]);
const found = async (fullUrl: string, res: unknown) => (await run(bundle([fullUrl, res]))).issues;
const AT = 'error entry.0.fullUrl';

describe('fullUrl that reads as the address of a resource on a server', () => {
  it('the address of the resource in the entry is fine', async () => {
    expect(await found('http://acme.com/Patient/pat1', patient('pat1'))).toEqual([]);
    expect(await found('https://acme.com/fhir/r4/Patient/pat1', patient('pat1'))).toEqual([]);
    expect(await found('http://acme.com/Patient/pat.1', patient('pat.1'))).toEqual([]);
  });

  it('another id: fs1008, and `expected` is the type and id of the resource', async () => {
    const r = await run(bundle(['http://acme.com/Patient/pat1', patient('pat2')]));
    expect(r.issues).toEqual([`${AT} Patient/pat2`]);
    expect(r.all).toEqual(['fs1008 entry.0.fullUrl']);
    const issue = r.result.issues[0];
    expect(issue?.got).toBe('http://acme.com/Patient/pat1');
    expect(issue?.rule).toEqual({ rule: 'bundle' });
    expect(issue?.message).toBe(
      'fullUrl is the address of a resource on a server, so it has to end with /Patient/pat2',
    );
    expect(r.result.valid).toBe(false);
  });

  it('another type', async () => {
    expect(
      await found('http://acme.com/Patient/pat1', { resourceType: 'Organization', id: 'pat1' }),
    ).toEqual([`${AT} Organization/pat1`]);
    // the address names a Bundle, the entry holds a Patient
    expect(await found('http://acme.com/Bundle/pat1', patient('pat1'))).toEqual([
      `${AT} Patient/pat1`,
    ]);
  });

  it('a type whose name only ends the same way is another type', async () => {
    expect(
      await found('http://acme.com/RelatedPerson/1', { resourceType: 'Person', id: '1' }),
    ).toEqual([`${AT} Person/1`]);
  });

  it('an id that only ends the same way is another id', async () => {
    expect(await found('http://acme.com/Patient/xpat1', patient('pat1'))).toEqual([
      `${AT} Patient/pat1`,
    ]);
  });

  it('the resource has no id', async () => {
    const r = await run(bundle(['http://acme.com/Patient/pat1', patient()]));
    expect(r.issues).toEqual([`${AT} Patient/<id>`]);
    expect(r.result.issues[0]?.message).toBe(
      'fullUrl is the address of a resource on a server, but the Patient in the entry has no id',
    );
  });

  it('whatever the base: a port, a path, an empty segment, no host at all', async () => {
    for (const fullUrl of [
      'http://acme.com:8080/fhir/Patient/pat1',
      'http://acme.com/fhir/r4/Patient/pat1',
      'https://acme.com/Patient/pat1',
      'http://acme.com//Patient/pat1',
      'http:///Patient/pat1',
      'http://Patient/pat1',
      'http://acme.com/a\\b/Patient/pat1',
    ]) {
      expect(await found(fullUrl, patient('pat2'))).toEqual([`${AT} Patient/pat2`]);
    }
  });

  it('with a version the address does not end with the type and id', async () => {
    // (bdl-8 forbids such a fullUrl as well; Java reports both.)
    expect(await found('http://acme.com/Patient/pat1/_history/2', patient('pat1'))).toEqual([
      `${AT} Patient/pat1`,
    ]);
    expect(await found('http://acme.com/Patient/pat1/_history/2', patient('pat2'))).toEqual([
      `${AT} Patient/pat2`,
    ]);
  });

  it('each entry is judged by itself', async () => {
    const r = await run(
      bundle(
        ['http://acme.com/Patient/pat1', patient('pat2')],
        ['http://acme.com/Patient/pat3', patient('pat3')],
        ['http://acme.com/Patient/pat4', patient()],
      ),
    );
    expect(r.issues).toEqual([
      'error entry.0.fullUrl Patient/pat2',
      'error entry.2.fullUrl Patient/<id>',
    ]);
  });
});

describe('an address of another shape says nothing about the resource', () => {
  const quiet = async (fullUrl: string, res: unknown = patient('pat2')) =>
    expect(await found(fullUrl, res)).toEqual([]);

  it('not http(s)', async () => {
    await quiet('urn:uuid:0d6a1c3c-0d1b-4f0a-9a2b-3c4d5e6f7a8b');
    await quiet('urn:uuid:0d6a1c3c-0d1b-4f0a-9a2b-3c4d5e6f7a8b', patient());
    await quiet('ftp://acme.com/Patient/pat1');
    await quiet('urn:oid:1.2.3');
  });

  it('the segment before the id is not the name of a resource type', async () => {
    await quiet('http://acme.com/things/pat1');
    await quiet('http://acme.com/things/pat1', patient());
    await quiet('http://acme.com/Thing/pat1');
    // names are case sensitive
    await quiet('http://acme.com/patient/pat1');
    // a datatype
    await quiet('http://acme.com/HumanName/pat1');
    // a profile, though the registry knows it by name
    await quiet('http://acme.com/slimpatient/pat1');
  });

  it('the whole value has to fit: a query, a slash at the end, more segments', async () => {
    await quiet('http://acme.com/Patient/pat1?x=1');
    await quiet('http://acme.com/Patient/pat1/');
    await quiet('http://acme.com/Patient/pat1/_history/2/_history/3');
    await quiet('http://acme.com/Patient/pat1/extra');
    await quiet('http://acme.com/Patient/pat1#frag');
  });

  it('what a server does not use as an id: `_`, more than 64 characters, `_history`', async () => {
    await quiet('http://acme.com/Patient/pat_1');
    await quiet(`http://acme.com/Patient/${'a'.repeat(65)}`);
    expect(await found(`http://acme.com/Patient/${'a'.repeat(64)}`, patient('pat2'))).toEqual([
      `${AT} Patient/pat2`,
    ]);
    // `Patient/_history/pat2`: `_history` is not an id, and `_history/pat2` is not a type
    await quiet('http://acme.com/Patient/_history/pat2');
  });

  it('characters a base cannot hold: `~`, `+`', async () => {
    await quiet('http://acme.com/~me/Patient/pat1');
    await quiet('http://acme.com/a+b/Patient/pat1');
  });

  it('the last `<type>/<id>` is what counts', async () => {
    await quiet('http://acme.com/Patient/Patient/pat1', patient('pat1'));
    await quiet('http://acme.com/x/Patient/pat2');
  });

  it('an entry without a resource, or without a fullUrl', async () => {
    expect(
      (await run(bundle({ fullUrl: 'http://acme.com/Patient/pat1' }, { resource: patient('p') })))
        .issues,
    ).toEqual([]);
  });

  it('what is in `resource` is not a resource: reported as that, not here', async () => {
    await quiet('http://acme.com/Patient/pat1', { id: 'pat2' });
    await quiet('http://acme.com/Patient/pat1', 'Patient/pat2');
  });

  it('an id that is not a string, or is empty, is its own finding', async () => {
    await quiet('http://acme.com/Patient/pat1', patient(7));
    const empty = await run(bundle(['http://acme.com/Patient/pat1', patient('')]));
    expect(empty.issues).toEqual([`${AT} Patient/<id>`]);
  });

  it('a fullUrl that is not absolute is fs1003 only', async () => {
    const r = await run(bundle(['Patient/pat1', patient('pat2')]));
    expect(r.all).toEqual(['fs1003 entry.0.fullUrl']);
  });
});

describe('`Resource` as a name', () => {
  // The reference validator takes the names from the definitions of the version: in R4
  // `Resource` is not among them, from R5 on it is — it has a base there.
  it('is not a type a server has where it has no base (R4)', async () => {
    expect(await found('http://acme.com/Resource/pat1', patient('pat2'))).toEqual([]);
  });

  it('is one where it has (R5)', async () => {
    const r5like = model(true);
    const r = await runner((ref) => r5like[ref])(
      bundle(['http://acme.com/Resource/pat1', patient('pat2')]),
    );
    expect(r.issues).toEqual([`${AT} Patient/pat2`]);
  });
});

describe('every Bundle is checked, wherever it is', () => {
  const inner = bundle(['http://acme.com/Patient/pat1', patient('pat2')]);

  it('an entry of another Bundle', async () => {
    const r = await run(bundle(['http://acme.com/Bundle/inner', { ...inner, id: 'inner' }]));
    expect(r.issues).toEqual(['error entry.0.resource.entry.0.fullUrl Patient/pat2']);
  });

  it('… whose own address is judged too', async () => {
    const r = await run(bundle(['http://acme.com/Bundle/outer', { ...inner, id: 'inner' }]));
    expect(r.issues).toEqual([
      'error entry.0.fullUrl Bundle/inner',
      'error entry.0.resource.entry.0.fullUrl Patient/pat2',
    ]);
  });

  it('a parameter', async () => {
    const r = await run({
      resourceType: 'Parameters',
      parameter: [{ name: 'b', resource: inner }],
    });
    expect(r.issues).toEqual(['error parameter.0.resource.entry.0.fullUrl Patient/pat2']);
  });
});

describe('the rule is `bundle`', () => {
  const data = bundle(['http://acme.com/Patient/pat1', patient('pat2')]);

  it('skipped with it', async () => {
    const r = await run(data, { skip: [{ rule: 'bundle' }] });
    expect(r.all).toEqual([]);
    expect(r.result.valid).toBe(true);
  });

  it('reported at the level the settings give', async () => {
    const r = await run(data, { severity: [{ rule: 'bundle', level: 'warning' }] });
    expect(r.issues).toEqual(['warning entry.0.fullUrl Patient/pat2']);
    expect(r.result.valid).toBe(true);
  });

  it('in an OperationOutcome it is `invalid`, at the fullUrl', async () => {
    const outcome = toOperationOutcome((await run(data)).result);
    expect(outcome.issue?.map((i) => `${i.severity} ${i.code} ${i.expression?.join()}`)).toEqual([
      'error invalid entry[0].fullUrl',
    ]);
  });
});

// The published definitions: which names are resource types is read from them.
for (const [version, pkg] of [
  ['R4', 'hl7.fhir.r4.core'],
  ['R5', 'hl7.fhir.r5.core'],
] as const) {
  const available = packageFixturesAvailable(pkg);
  const map = buildResolverMap(available ? (loadPackageFixtures(pkg) as FHIRSchema[]) : []);
  const core = runner((ref) => map.get(ref));
  const at = async (fullUrl: string, res: unknown) => (await core(bundle([fullUrl, res]))).issues;

  describe.skipIf(!available)(`on the core definitions of ${version}`, () => {
    it('the address of the resource, and of another one', async () => {
      expect(await at('http://acme.com/Patient/pat1', patient('pat1'))).toEqual([]);
      expect(await at('http://acme.com/Patient/pat1', patient('pat2'))).toEqual([
        `${AT} Patient/pat2`,
      ]);
      expect(await at('http://acme.com/Patient/pat1', patient())).toEqual([`${AT} Patient/<id>`]);
    });

    it('an abstract type with a base is a name; a datatype and a profile are not', async () => {
      expect(await at('http://acme.com/DomainResource/pat1', patient('pat2'))).toEqual([
        `${AT} Patient/pat2`,
      ]);
      expect(await at('http://acme.com/HumanName/pat1', patient('pat2'))).toEqual([]);
      expect(await at('http://acme.com/vitalsigns/pat1', patient('pat2'))).toEqual([]);
    });

    it('`Resource`, and a type that only R5 has, are names from R5 on', async () => {
      const expected = version === 'R5' ? [`${AT} Patient/pat2`] : [];
      expect(await at('http://acme.com/Resource/pat1', patient('pat2'))).toEqual(expected);
      expect(await at('http://acme.com/ActorDefinition/pat1', patient('pat2'))).toEqual(expected);
    });

    it('a contained Bundle', async () => {
      const r = await core(
        patient('host', {
          contained: [{ ...bundle(['http://acme.com/Patient/pat1', patient('pat2')]), id: 'c' }],
        }),
      );
      expect(r.issues).toEqual(['error contained.0.entry.0.fullUrl Patient/pat2']);
    });
  });
}
