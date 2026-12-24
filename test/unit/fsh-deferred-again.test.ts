// What a walk leaves for an engine is answered in every run (FHIR-109, hack 24): the FSH
// validator keeps the walk of an Instance between runs, never what a terminology server said.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFshValidator } from '../../src/fsh/index';
import type { TerminologyEvaluator } from '../../src/index';

const C = 'http://hl7.org/fhir/StructureDefinition/';
const VS = 'http://terms.example/ValueSet/colors';

describe('FSH: the checks left for an engine are answered in every run', () => {
  let home: string;
  const def = (url: string, type: string, rows: object[], extra: object = {}) => ({
    resourceType: 'StructureDefinition',
    url,
    name: type,
    id: type.toLowerCase(),
    type,
    kind: 'resource',
    abstract: false,
    derivation: 'specialization',
    status: 'active',
    differential: { element: [{ id: type, path: type }, ...rows] },
    ...extra,
  });
  const write = (id: string, sds: object[]) => {
    const [name, version] = id.split('#');
    const root = join(home, id, 'package');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name, version, dependencies: {} }));
    sds.forEach((sd, i) => {
      writeFileSync(join(root, `StructureDefinition-${i}.json`), JSON.stringify(sd));
    });
  };
  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), 'fsh-again-'));
    write('core.local#1.0.0', [
      def(`${C}string`, 'string', [], { kind: 'primitive-type' }),
      def(`${C}code`, 'code', [], { kind: 'primitive-type' }),
      def('http://lib/Thing', 'Thing', [
        { id: 'Thing.id', path: 'Thing.id', min: 0, max: '1', type: [{ code: 'string' }] },
        {
          id: 'Thing.color',
          path: 'Thing.color',
          min: 0,
          max: '1',
          type: [{ code: 'code' }],
          binding: { strength: 'required', valueSet: VS },
        },
      ]),
    ]);
  });
  afterAll(() => rmSync(home, { recursive: true, force: true }));

  const FSH = 'Instance: t\nInstanceOf: http://lib/Thing\n* color = #red\n';
  const validator = (terminology: TerminologyEvaluator) =>
    createFshValidator({
      packagesDir: home,
      cacheDir: false,
      fhirVersion: '4.0.1',
      terminology,
      settings: { defaultPackages: { '4.0': ['core.local#1.0.0'] } },
    });
  const brief = (r: Awaited<ReturnType<Awaited<ReturnType<typeof validator>>['validate']>>) => ({
    valid: r.valid,
    issues: r.instances[0]?.result.issues.map((i) => `${i.code} ${i.path.join('.')}`),
    notChecked: r.instances[0]?.result.notChecked?.map((n) => `${n.rule} ${String(n.path)}`),
    revalidated: r.revalidated,
  });

  test('a server that was down is asked again in the next run, though nothing of the FSH changed', async () => {
    const answers: unknown[] = [
      { verdict: 'unknown', reason: 'the server is down' },
      'in',
      'not-in',
    ];
    let asked = 0;
    const v = await validator({
      validateCode: async () => answers[asked++] as never,
    });

    const first = brief(await v.validate(FSH));
    expect(first.issues).toEqual([]);
    expect(first.notChecked).toEqual(['binding color']);
    expect(first.revalidated).toBe(1);

    // The same FSH: the walk is taken from the run before, the code is asked again.
    const second = brief(await v.validate(FSH));
    expect(asked).toBe(2);
    expect(second).toEqual({ valid: true, issues: [], notChecked: undefined, revalidated: 0 });

    // And an answer is not kept either: what the server says now is what the run says.
    const third = brief(await v.validate(FSH));
    expect(asked).toBe(3);
    expect(third.valid).toBe(false);
    expect(third.issues).toEqual(['fs501 color']);
    expect(third.revalidated).toBe(0);
  });

  test('the settings are those the validator was created with: changing the object later changes no run', async () => {
    const settings = { defaultPackages: { '4.0': ['core.local#1.0.0'] } } as Record<
      string,
      unknown
    >;
    const v = await createFshValidator({
      packagesDir: home,
      cacheDir: false,
      fhirVersion: '4.0.1',
      terminology: { validateCode: async () => 'not-in' as never },
      settings: settings as never,
    });
    const codes = (r: Awaited<ReturnType<typeof v.validate>>) =>
      r.instances.map((i) => `${i.name} ${i.result.issues.map((x) => x.code).join(',')}`);
    expect(codes(await v.validate(FSH))).toEqual(['t fs501']);

    // The caller switches the rule off in its own object, and adds a copy of the Instance:
    // one walk is kept, one is new — both are judged by the same settings.
    settings.skip = [{ rule: 'binding' }];
    const both = `${FSH}\nInstance: u\nInstanceOf: http://lib/Thing\n* color = #red\n`;
    const second = await v.validate(both);
    expect(codes(second)).toEqual(['t fs501', 'u fs501']);
    expect(second.revalidated).toBe(1);
  });

  test('the walk that is kept is not changed by the answers: a fresh validator says the same', async () => {
    let asked = 0;
    const answers: unknown[] = ['not-in', 'in'];
    const v = await validator({ validateCode: async () => answers[asked++] as never });
    expect(brief(await v.validate(FSH)).issues).toEqual(['fs501 color']);
    const again = brief(await v.validate(FSH));
    const fresh = brief(
      await (await validator({ validateCode: async () => 'in' as never })).validate(FSH),
    );
    expect({ ...again, revalidated: 1 }).toEqual(fresh);
  });
});
