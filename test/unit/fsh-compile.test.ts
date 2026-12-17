// The FSH compiler against SUSHI. test/fsh/expected/<case>.json is what SUSHI made of
// test/fsh/cases/<case>.fsh (StructureDefinitions with a differential, ValueSets,
// CodeSystems, Instances and the verdict of each Instance); it is written by
// `bun test/fsh/make-expected.ts`. The compiler must give StructureDefinitions that read
// (translate) the same as SUSHI's, the same resources and the same verdicts.
import { beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { translate } from '../../src/converter/index';
import { createFshValidator, type FshResult, type FshValidator } from '../../src/fsh/index';
import { defaultPackagesFor } from '../../src/validator/config';

type Json = Record<string, unknown>;

interface Expected {
  sushiErrors: string[];
  structureDefinitions: Json[];
  terminology: Json[];
  instances: Array<{ name: string; resource: Json; valid: boolean; issues: string[] }>;
}

const CASES = join(import.meta.dir, '..', 'fsh', 'cases');
const EXPECTED = join(import.meta.dir, '..', 'fsh', 'expected');
const cases = readdirSync(CASES)
  .filter((f) => f.endsWith('.fsh'))
  .map((f) => f.replace(/\.fsh$/, ''));

// Documentation and bookkeeping that SUSHI and the compiler may write differently.
const SKIP = new Set([
  'index',
  'short',
  'description',
  'version',
  'package_name',
  'package_version',
]);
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

// The core is read from ~/.fhir/packages; a machine without it skips.
const offline = defaultPackagesFor('4.0.1').every((p) =>
  existsSync(join(homedir(), '.fhir', 'packages', p, 'package', 'package.json')),
);

const read = (sd: Json) => translate(sd as never);

// Documentation SUSHI copies into rows; the compiler leaves it out.
const DOC = new Set(['short', 'definition', 'comment', 'requirements', 'alias']);
const rowsOf = (sd: Json) => ((sd.differential as Json | undefined)?.element ?? []) as Json[];
const choiceRows = (sd: Json) =>
  rowsOf(sd)
    .filter((r) => String(r.id).includes('[x]'))
    .map((r) => normal(Object.fromEntries(Object.entries(r).filter(([k]) => !DOC.has(k)))))
    .sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));

describe.skipIf(!offline)('FSH compiler = SUSHI', () => {
  let validator: FshValidator;
  beforeAll(async () => {
    validator = await createFshValidator({ canonical: 'http://example.org', cacheDir: false });
  }, 120_000);

  for (const name of cases) {
    describe(name, () => {
      const expected = JSON.parse(readFileSync(join(EXPECTED, `${name}.json`), 'utf8')) as Expected;
      let result: FshResult;
      beforeAll(async () => {
        const content = readFileSync(join(CASES, `${name}.fsh`), 'utf8');
        result = await validator.validate([{ path: `${name}.fsh`, content }]);
      });

      // SUSHI also checks the cardinality of Instances; here the validator does that.
      test('the same compile errors', () => {
        const sushi = expected.sushiErrors.filter((m) => !/has minimum cardinality/.test(m));
        expect(result.errors.map((e) => e.message)).toEqual(sushi);
      });

      test("StructureDefinitions that read as SUSHI's", () => {
        for (const sd of expected.structureDefinitions) {
          const mine = result.structureDefinitions.find((s) => s.url === sd.url);
          expect(mine).toBeDefined();
          if (!mine) continue;
          expect(mine.differential).toBeDefined();
          expect(mine.snapshot).toBeUndefined();
          expect(normal(read(mine))).toEqual(normal(read(sd)));
        }
        expect(result.structureDefinitions.length).toBe(expected.structureDefinitions.length);
      });

      test('one differential row per element id', () => {
        for (const sd of result.structureDefinitions) {
          const ids = rowsOf(sd).map((r) => r.id);
          expect(ids).toEqual([...new Set(ids)]);
        }
      });

      // Rows of choice elements are compared with SUSHI's as rows, not only through
      // translate: they are where a rule on the choice and a rule on a variant meet.
      test("choice rows are SUSHI's rows", () => {
        for (const sd of expected.structureDefinitions) {
          const mine = result.structureDefinitions.find((s) => s.url === sd.url);
          if (!mine) continue;
          expect(choiceRows(mine)).toEqual(choiceRows(sd));
        }
      });

      test('the same value sets and code systems', () => {
        for (const resource of expected.terminology) {
          const mine = result.terminology.find((t) => t.url === resource.url);
          expect(normal(mine)).toEqual(normal(resource));
        }
      });

      for (const instance of expected.instances) {
        test(`Instance ${instance.name}: the same resource and verdict`, () => {
          const mine = result.instances.find((i) => i.name === instance.name);
          expect(mine).toBeDefined();
          if (!mine) return;
          expect(normal(mine.resource)).toEqual(normal(instance.resource));
          const issues = mine.result.issues
            .filter((i) => (i.severity ?? 'error') === 'error')
            .map((i) => `${i.code} ${i.path.join('.')}`);
          expect(issues).toEqual(instance.issues);
          expect(mine.result.valid).toBe(instance.valid);
        });
      }
    });
  }
});
