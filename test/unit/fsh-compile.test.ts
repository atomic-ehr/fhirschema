// The FSH compiler against SUSHI. test/fsh/expected/<case>.json is what SUSHI made of
// test/fsh/cases/<case>.fsh (StructureDefinitions translated to FHIRSchemas, ValueSets,
// CodeSystems, Instances and the verdict of each Instance); it is written by
// `bun test/fsh/make-expected.ts`. The compiler must give the same schemas, the same
// resources and the same verdicts.
import { resolveDeferred, validate, fromSchemas } from '../support/legacy-validate';
import { beforeAll, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { compileFsh } from '../../src/fsh/compile';
import { createFshParser, type FshParser } from '../../src/fsh/parse';

import { localTerminology } from '../../src/validator/local-terminology';
import { createRegistry } from '../../src/validator/registry';
import { loadRegistryPackage, registryPackageAvailable } from '../test-helpers';

type Json = Record<string, unknown>;

interface Expected {
  sushiErrors: string[];
  schemas: Json[];
  terminology: Json[];
  instances: Array<{ name: string; resource: Json; valid: boolean; issues: string[] }>;
}

const CASES = join(import.meta.dir, '..', 'fsh', 'cases');
const EXPECTED = join(import.meta.dir, '..', 'fsh', 'expected');
const cases = readdirSync(CASES)
  .filter((f) => f.endsWith('.fsh'))
  .map((f) => f.replace(/\.fsh$/, ''));

// Documentation and bookkeeping that SUSHI and the compiler may write differently.
const SKIP = new Set(['index', 'short', 'description', 'version']);
const normal = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(normal);
  if (!v || typeof v !== 'object') return v;
  return Object.fromEntries(
    Object.entries(v)
      .filter(([k]) => !SKIP.has(k))
      .map(([k, x]) => [
        k,
        (k === 'required' || k === 'excluded') && Array.isArray(x) ? [...x].sort() : normal(x),
      ])
      .sort(([a], [b]) => (a < b ? -1 : 1)),
  );
};

const core = registryPackageAvailable('hl7.fhir.r4.core');

describe.skipIf(!core)('FSH compiler = SUSHI', () => {
  let parser: FshParser;
  let corePackage: ReturnType<typeof loadRegistryPackage>;
  beforeAll(async () => {
    parser = await createFshParser();
    corePackage = loadRegistryPackage('hl7.fhir.r4.core');
  });

  for (const name of cases) {
    describe(name, () => {
      const expected = JSON.parse(readFileSync(join(EXPECTED, `${name}.json`), 'utf8')) as Expected;
      let compiled: ReturnType<typeof compileFsh>;
      let resolve: (ref: string) => ReturnType<ReturnType<typeof createRegistry>['resolve']>;

      beforeAll(() => {
        const { docs, errors } = parser.parse([
          { path: `${name}.fsh`, content: readFileSync(join(CASES, `${name}.fsh`), 'utf8') },
        ]);
        expect(errors).toEqual([]);
        const base = createRegistry({ packages: [corePackage] });
        compiled = compileFsh(docs, { canonical: 'http://example.org', resolve: base.resolve });
        const registry = createRegistry({
          packages: [
            {
              name: 'fsh',
              version: '0.0.0',
              dependencies: { [corePackage.name]: corePackage.version },
              schemas: compiled.schemas,
            },
            corePackage,
          ],
          root: ['fsh#0.0.0'],
        });
        resolve = registry.resolve;
      });

      // SUSHI also checks the cardinality of Instances; here the validator does that.
      test('the same compile errors', () => {
        const sushi = expected.sushiErrors.filter((m) => !/has minimum cardinality/.test(m));
        expect(compiled.errors.map((e) => e.message)).toEqual(sushi);
      });

      test('the same schemas', () => {
        for (const schema of expected.schemas) {
          const mine = compiled.schemas.find((s) => s.url === schema.url);
          expect(normal(mine)).toEqual(normal(schema));
        }
        expect(compiled.schemas.length).toBe(expected.schemas.length);
      });

      test('the same value sets and code systems', () => {
        for (const resource of expected.terminology) {
          const mine = compiled.terminology.find((t) => t.url === resource.url);
          expect(normal(mine)).toEqual(normal(resource));
        }
      });

      for (const instance of expected.instances) {
        test(`Instance ${instance.name}: the same resource and verdict`, async () => {
          const mine = compiled.instances.find((i) => i.name === instance.name);
          expect(mine).toBeDefined();
          if (!mine) return;
          expect(normal(mine.resource)).toEqual(normal(instance.resource));
          const profile = mine.instanceOf ? resolve(mine.instanceOf) : undefined;
          let result = await validate(
            { resolve: fromSchemas(resolve) },
            profile ? [profile] : [],
            mine.resource,
          );
          if (result.deferred?.length) {
            result = await resolveDeferred(result, {
              terminology: localTerminology(compiled.terminology),
              resolve,
            });
          }
          const issues = result.issues
            .filter((i) => (i.severity ?? 'error') === 'error')
            .map((i) => `${i.code} ${i.path.join('.')}`);
          expect(issues).toEqual(instance.issues);
          expect(result.valid).toBe(instance.valid);
        });
      }
    });
  }
});
