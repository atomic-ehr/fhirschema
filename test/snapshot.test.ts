// Snapshot generation through FHIRSchema, by example.
//
// Cases live in test/cases/snapshot/*.yaml:
//
//   suite: <name>
//   tests:
//     - desc: what the case shows
//       definitions: [ ...StructureDefinitions of the case, differential only... ]
//                                    # on top of the small model in test/cases/snapshot-world.yaml
//                                    # (Element, Extension, Coding, a resource `Thing`, …)
//       of: http://test/P            # the StructureDefinition to snapshot
//       snapshot:                    # optional: the snapshot rows, ALL of them, in order.
//         - Thing: { min: 0 }        #   `<slice-aware id>: { fields }` — the listed fields
//         - Thing.id                 #   must be on the row (it may have more); a bare id
//                                    #   only says the row is there; `field: ~` says the
//                                    #   row must NOT have that field.
//       rows: [ ... ]                # optional: SOME of the rows, same notation; they must be
//                                    #   there, in this relative order
//       absent: [ids]                # optional: rows that must not be there
//       schema: { ... }              # optional: what snapshotSchema() must produce for `of`
//                                    #   (subset match) — the schema merged with its base chain
//       throws: <text>               # optional: generateSnapshot must reject with this text
//       knownGap: <why>              # the case is wrong today and MUST fail; remove when fixed
//
// Every case that produces a snapshot also checks, without being asked:
//   - every row states min and max (a snapshot row is complete);
//   - no two rows have the same id;
//   - the input is returned unchanged apart from `snapshot`;
//   - a snapshot already present on the input is not read: a bogus one changes nothing.

import { describe, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { load } from 'js-yaml';
import type { FHIRSchema, StructureDefinition } from '../src/converter/types';
import { generateSnapshot, snapshotSchema, translate } from '../src/index';
import { check, compareRows, type Fields, type IdRow, same, toIdRows } from './support/sd-rows';
import { loadSuites, subsetMatch } from './test-helpers';

type SnapshotCase = {
  desc: string;
  definitions?: StructureDefinition[];
  of: string;
  snapshot?: Array<string | Record<string, Fields | null>>;
  rows?: Array<string | Record<string, Fields | null>>;
  absent?: string[];
  schema?: Fields;
  throws?: string;
  knownGap?: string;
  skip?: boolean;
  only?: boolean;
};
type SnapshotSuite = { suite: string; tests: SnapshotCase[] };

const WORLD = load(
  readFileSync(join(import.meta.dir, 'cases', 'snapshot-world.yaml'), 'utf8'),
) as StructureDefinition[];

function expectedRows(rows: NonNullable<SnapshotCase['snapshot']>): IdRow[] {
  return rows.map((entry) => {
    if (typeof entry === 'string') return [entry, {}];
    const [id, ...rest] = Object.keys(entry);
    if (!id || rest.length > 0) throw new Error(`a row is one "id: {fields}" entry`);
    return [id, entry[id] ?? {}];
  });
}

async function problemsOf(t: SnapshotCase): Promise<string | null> {
  // A case's own definition replaces a world definition with the same url.
  const byUrl = new Map([...WORLD, ...(t.definitions ?? [])].map((sd) => [sd.url, sd]));
  const all = [...byUrl.values()];
  const target = byUrl.get(t.of);
  if (!target) throw new Error(`case "${t.desc}": no definition with url ${t.of}`);
  const resolver = (input: string | { canonical: string }) =>
    byUrl.get(typeof input === 'string' ? input : input.canonical);
  const problems: string[] = [];

  if (t.throws !== undefined) {
    try {
      await generateSnapshot(target, { resolver });
      return `expected generateSnapshot to reject with "${t.throws}", it did not`;
    } catch (error) {
      const message = (error as Error).message;
      return message.includes(t.throws) ? null : `rejected with another message: ${message}`;
    }
  }

  const result = await generateSnapshot(target, { resolver });
  const rows = toIdRows(result.snapshot?.element ?? []);

  if (t.snapshot) {
    const rowProblem = compareRows(expectedRows(t.snapshot), rows, 'subset');
    if (rowProblem) problems.push(`snapshot rows:\n${rowProblem}`);
  }
  const ids = rows.map(([id]) => id);
  if (t.rows) {
    // The listed rows, as a sub-list of the snapshot: there, and in this order.
    const wanted = expectedRows(t.rows);
    const wantedIds = new Set(wanted.map(([id]) => id));
    const rowProblem = compareRows(
      wanted,
      rows.filter(([id]) => wantedIds.has(id)),
      'subset',
    );
    if (rowProblem) problems.push(`snapshot rows:\n${rowProblem}`);
  }
  const incomplete = rows.filter(([, f]) => f.min === undefined || f.max === undefined);
  if (incomplete.length > 0) {
    problems.push(`rows without min or max: ${incomplete.map(([id]) => id).join(', ')}`);
  }
  const unwanted = (t.absent ?? []).filter((id) => ids.includes(id));
  if (unwanted.length > 0) problems.push(`rows that must not be there: ${unwanted.join(', ')}`);

  const repeated = ids.filter((id, i) => ids.indexOf(id) !== i);
  if (repeated.length > 0) problems.push(`rows with the same id: ${repeated.join(', ')}`);

  const { snapshot: _made, ...rest } = result;
  const { snapshot: _given, ...input } = target;
  if (!same(rest, input)) problems.push('the result differs from the input outside `snapshot`');

  const bogus = { ...target, snapshot: { element: [{ path: 'Bogus', min: 9, max: '9' }] } };
  const fromBogus = await generateSnapshot(bogus as StructureDefinition, { resolver });
  if (!same(fromBogus.snapshot, result.snapshot)) {
    problems.push('a snapshot present on the input changes the result');
  }

  if (t.schema) {
    const schemas = new Map<string, FHIRSchema>(all.map((sd) => [sd.url, translate(sd)]));
    const merged = snapshotSchema(schemas.get(t.of) as FHIRSchema, {
      resolve: (ref) => schemas.get(ref),
    });
    const mismatch = subsetMatch(t.schema, merged);
    if (mismatch) problems.push(`snapshotSchema: ${mismatch}\n  got ${JSON.stringify(merged)}`);
  }

  return problems.length > 0 ? problems.join('\n') : null;
}

const CASES_DIR = join(import.meta.dir, 'cases', 'snapshot');

for (const file of loadSuites<SnapshotSuite>(CASES_DIR)) {
  const { suite, tests } = file.suite;
  const focused = tests.some((t) => t.only);

  describe(`${relative(import.meta.dir, file.path)} — ${suite}`, () => {
    for (const t of tests) {
      if (t.skip) {
        it.skip(t.desc, () => {});
        continue;
      }
      if (focused && !t.only) continue;
      const title = t.knownGap ? `${t.desc} [known gap: ${t.knownGap}]` : t.desc;
      it(title, async () => {
        // A case that throws where it should not is a failing case, not a broken test.
        const problem = await problemsOf(t).catch((error) => `threw: ${(error as Error).message}`);
        check(t.knownGap, problem);
      });
    }
  });
}
