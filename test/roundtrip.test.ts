// StructureDefinition → FHIRSchema → StructureDefinition, by example.
//
// Cases live in test/cases/roundtrip/*.yaml:
//
//   suite: <name>
//   defaults:
//     sd: { ...merged under every case's sd... }
//   tests:
//     - desc: what the case shows
//       sd:                      # the source StructureDefinition (deep-merged over defaults.sd)
//         differential: { element: [ ...real ElementDefinition rows... ] }
//       schema: { ... }          # optional: what translate() must produce (subset match)
//       back:                    # optional: the differential rows after the roundtrip, as
//         - T.a: { min: 1 }      #   `<slice-aware id>: { fields }`. Omitted: the source rows,
//                                #   minus the documentation fields translate() drops.
//       header: { ... }          # optional: the whole StructureDefinition header after the roundtrip
//       preserveSource: true     # optional: translate with the documentation sidecar; then the
//                                #   default `back` is the source rows with every field
//       knownGap: <why>          # the case is wrong today and MUST fail; remove when fixed
//
// Every case also checks, without being asked:
//   - fixpoint:  translate(back) is the same schema as translate(sd);
//   - stability: a second roundtrip gives the same rows as the first.

import { describe, it } from 'bun:test';
import { join, relative } from 'node:path';
import { toStructureDefinition, translate } from '../src/converter';
import type { StructureDefinition } from '../src/converter/types';
import {
  check,
  compareRows,
  DOCUMENTATION,
  type Fields,
  fromYamlRows,
  same,
  toIdRows,
  withoutIndex,
} from './support/sd-rows';
import { deepMerge, loadSuites, subsetMatch } from './test-helpers';

type RoundtripCase = {
  desc: string;
  sd: Fields;
  schema?: Fields;
  back?: Array<Record<string, Fields | null>>;
  header?: Fields;
  preserveSource?: boolean;
  knownGap?: string;
  skip?: boolean;
  only?: boolean;
};
type RoundtripSuite = { suite: string; defaults?: { sd?: Fields }; tests: RoundtripCase[] };

function problemsOf(t: RoundtripCase, sd: StructureDefinition): string | null {
  const context = t.preserveSource ? { preserveSource: true } : undefined;
  const problems: string[] = [];

  const schema = translate(sd, context);
  if (t.schema) {
    const mismatch = subsetMatch(t.schema, schema);
    if (mismatch)
      problems.push(`schema: ${mismatch}\n  got ${JSON.stringify(withoutIndex(schema))}`);
  }

  const back = toStructureDefinition(schema);
  const backRows = toIdRows(back.differential?.element ?? []);
  const expectedRows = t.back
    ? fromYamlRows(t.back)
    : toIdRows(sd.differential?.element ?? [], t.preserveSource ? undefined : DOCUMENTATION);
  const rowProblem = compareRows(expectedRows, backRows, 'exact');
  if (rowProblem) problems.push(`rows after the roundtrip:\n${rowProblem}`);

  if (t.header) {
    const { differential: _rows, ...header } = back;
    if (!same(t.header, header)) {
      problems.push(
        `header: expected ${JSON.stringify(t.header)}\n        got ${JSON.stringify(header)}`,
      );
    }
  }

  const again = translate(back, context);
  if (!same(withoutIndex(again), withoutIndex(schema))) {
    problems.push(
      `not a fixpoint: translate(back) differs from translate(sd)\n  first  ${JSON.stringify(withoutIndex(schema))}\n  second ${JSON.stringify(withoutIndex(again))}`,
    );
  }
  const secondRows = toIdRows(toStructureDefinition(again).differential?.element ?? []);
  const stability = compareRows(backRows, secondRows, 'exact');
  if (stability) problems.push(`a second roundtrip changes the rows:\n${stability}`);

  return problems.length > 0 ? problems.join('\n') : null;
}

const CASES_DIR = join(import.meta.dir, 'cases', 'roundtrip');

for (const file of loadSuites<RoundtripSuite>(CASES_DIR)) {
  const { suite, defaults, tests } = file.suite;
  const focused = tests.some((t) => t.only);

  describe(`${relative(import.meta.dir, file.path)} — ${suite}`, () => {
    for (const t of tests) {
      if (t.skip) {
        it.skip(t.desc, () => {});
        continue;
      }
      if (focused && !t.only) continue;
      const title = t.knownGap ? `${t.desc} [known gap: ${t.knownGap}]` : t.desc;
      it(title, () => {
        const sd = deepMerge(defaults?.sd ?? {}, t.sd ?? {}) as unknown as StructureDefinition;
        // A case that throws is a failing case, not a broken test.
        let problem: string | null;
        try {
          problem = problemsOf(t, sd);
        } catch (error) {
          problem = `threw: ${(error as Error).message}`;
        }
        check(t.knownGap, problem);
      });
    }
  });
}
