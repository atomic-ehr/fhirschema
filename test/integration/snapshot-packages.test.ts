// Snapshot generation through FHIRSchema on real packages.
//
// For every StructureDefinition of six packages that ships a snapshot,
// generateSnapshot() builds one from the differential and the base chain, and the rows
// are compared with the shipped snapshot by slice-aware id. The result is compared with
// test/integration/baselines/snapshot-packages.json: per package, WHICH definitions do
// not get the shipped rows or the shipped order, have a repeated id or a row without
// min / max, and how far the rows are apart in total
// (`fieldDistance` counts a field once, `detailDistance` goes down to the leaves; a
// missing or an extra row counts everything it carries). Every number and every list
// only shrinks when the generated snapshots get closer to the shipped ones.
//
// The baseline is the state of the converter, not a target. A change that moves it —
// in either direction — fails the test until the file is regenerated:
//
//   UPDATE_BASELINE=1 bun test ./test/integration/snapshot-packages.test.ts
//
// and committed with the change.
//
// The older test/integration/ig-snapshot-packages.test.ts checks coarse thresholds by
// `path|sliceName`; this one names the definitions and uses slice-aware ids.

import { describe, expect, it } from 'bun:test';
import type { StructureDefinition } from '../../src/converter/types';
import { generateSnapshot } from '../../src/index';
import {
  againstBaseline,
  loadStructureDefinitions,
  refName,
  resolverFor,
  shortNames,
  TARGETS,
} from '../support/packages';
import {
  DOCUMENTATION,
  distance,
  matchRows,
  SNAPSHOT_BOOKKEEPING,
  same,
  toIdRows,
} from '../support/sd-rows';

// Compared: everything but documentation and the bookkeeping fields a snapshot row
// carries (`base`, `isModifier`, `isSummary`), which are produced only on request.
const NOT_COMPARED = new Set([...DOCUMENTATION, ...SNAPSHOT_BOOKKEEPING]);

// A package may have to be downloaded first, and the machine may be busy.
const TIMEOUT_MS = 120_000;

describe('snapshot through FHIRSchema on packages', () => {
  for (const { target, deps } of TARGETS) {
    it(
      refName(target),
      async () => {
        const all = await loadStructureDefinitions(target);
        const sds = all.filter((sd) => (sd.snapshot?.element?.length ?? 0) > 0);
        const names = shortNames(all);
        const resolve = await resolverFor([target, ...deps]);
        const resolver = (input: string | { canonical: string; version?: string }) =>
          typeof input === 'string' ? resolve(input) : resolve(input.canonical, input);
        // The same packages with every shipped snapshot removed.
        const blind = (input: string | { canonical: string; version?: string }) => {
          const sd = resolver(input);
          return sd && ({ ...sd, snapshot: undefined } as StructureDefinition);
        };

        const notGenerated: string[] = [];
        const rowsDiffer: string[] = [];
        const orderDiffers: string[] = [];
        const repeatedIds: string[] = [];
        const incompleteRows: string[] = [];
        const readsShippedSnapshot: string[] = [];
        let missingRows = 0;
        let extraRows = 0;
        let fieldDistance = 0;
        let detailDistance = 0;

        for (const sd of sds) {
          const name = names.get(sd) as string;
          let generated: StructureDefinition;
          try {
            generated = await generateSnapshot(sd, { resolver });
          } catch (error) {
            notGenerated.push(`${name}: ${(error as Error).message.replace(sd.url, name)}`);
            // Nothing was produced: every shipped row is missing.
            const shippedRows = toIdRows(sd.snapshot?.element ?? [], NOT_COMPARED);
            missingRows += shippedRows.length;
            const apart = distance([], shippedRows);
            fieldDistance += apart.fields;
            detailDistance += apart.details;
            continue;
          }
          const rows = toIdRows(generated.snapshot?.element ?? [], NOT_COMPARED);
          const shipped = toIdRows(sd.snapshot?.element ?? [], NOT_COMPARED);
          const { matched, missing, extra, sameOrder } = matchRows(shipped, rows);
          missingRows += missing.length;
          extraRows += extra.length;
          if (missing.length > 0 || extra.length > 0) rowsDiffer.push(name);
          if (!sameOrder) orderDiffers.push(name);
          const apart = distance(matched, [...missing, ...extra]);
          fieldDistance += apart.fields;
          detailDistance += apart.details;

          const ids = rows.map(([id]) => id);
          if (new Set(ids).size !== ids.length) repeatedIds.push(name);
          // A snapshot row states its full cardinality.
          if (rows.some(([, fields]) => fields.min === undefined || fields.max === undefined)) {
            incompleteRows.push(name);
          }

          const withoutShipped = await generateSnapshot(
            { ...sd, snapshot: undefined } as StructureDefinition,
            { resolver: blind },
          );
          if (!same(withoutShipped.snapshot, generated.snapshot)) readsShippedSnapshot.push(name);
        }

        // The snapshot is derived from differentials only: removing every shipped snapshot
        // from the input and from the resolver must change nothing.
        expect(readsShippedSnapshot).toEqual([]);

        const problem = againstBaseline('snapshot-packages.json', refName(target), {
          definitions: sds.length,
          missingRows,
          extraRows,
          fieldDistance,
          detailDistance,
          notGenerated: notGenerated.sort(),
          rowsDiffer: rowsDiffer.sort(),
          orderDiffers: orderDiffers.sort(),
          repeatedIds: repeatedIds.sort(),
          incompleteRows: incompleteRows.sort(),
        });
        if (problem) throw new Error(problem);
      },
      TIMEOUT_MS,
    );
  }
});
