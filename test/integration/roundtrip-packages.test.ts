// StructureDefinition → FHIRSchema → StructureDefinition on real packages.
//
// Every StructureDefinition of six packages goes through the roundtrip. The result is
// compared with test/integration/baselines/roundtrip-packages.json: per package, WHICH
// definitions do not come back with the same rows, the same order, as a fixpoint, and
// how far the rows are apart in total (`fieldDistance` counts a field once,
// `detailDistance` goes down to the leaves — `binding.description`; a lost or an extra
// row counts everything it carries). Every number and every list only shrinks when the
// converter gets closer to the source.
//
// The baseline is the state of the converter, not a target. A change that moves it —
// in either direction — fails the test until the file is regenerated:
//
//   UPDATE_BASELINE=1 bun test ./test/integration/roundtrip-packages.test.ts
//
// and committed with the change. The diff of the file then shows which definitions
// were fixed and which were broken.

import { describe, expect, it } from 'bun:test';
import { toStructureDefinition, translate } from '../../src/converter';
import {
  againstBaseline,
  loadStructureDefinitions,
  refName,
  shortNames,
  TARGETS,
} from '../support/packages';
import {
  DOCUMENTATION,
  distance,
  matchRows,
  same,
  toIdRows,
  withoutIndex,
} from '../support/sd-rows';

// A package may have to be downloaded first, and the machine may be busy.
const TIMEOUT_MS = 120_000;

describe('SD → FHIRSchema → SD on packages', () => {
  for (const { target } of TARGETS) {
    it(
      refName(target),
      async () => {
        const all = await loadStructureDefinitions(target);
        const sds = all.filter((sd) => (sd.differential?.element?.length ?? 0) > 0);
        const names = shortNames(all);

        const threw: string[] = [];
        const rowsDiffer: string[] = [];
        const orderDiffers: string[] = [];
        const notFixpoint: string[] = [];
        const notStable: string[] = [];
        let lostRows = 0;
        let extraRows = 0;
        let fieldDistance = 0;
        let detailDistance = 0;

        for (const sd of sds) {
          const name = names.get(sd) as string;
          try {
            const schema = translate(sd);
            const back = toStructureDefinition(schema, { fhirVersion: sd.fhirVersion });
            const again = translate(back);

            const source = toIdRows(sd.differential?.element ?? [], DOCUMENTATION);
            const output = toIdRows(back.differential?.element ?? [], DOCUMENTATION);
            const { matched, missing, extra, sameOrder } = matchRows(source, output);
            lostRows += missing.length;
            extraRows += extra.length;
            if (missing.length > 0 || extra.length > 0) rowsDiffer.push(name);
            if (!sameOrder) orderDiffers.push(name);
            const apart = distance(matched, [...missing, ...extra]);
            fieldDistance += apart.fields;
            detailDistance += apart.details;

            if (!same(withoutIndex(schema), withoutIndex(again))) notFixpoint.push(name);
            const second = toIdRows(
              toStructureDefinition(again, { fhirVersion: sd.fhirVersion }).differential?.element ??
                [],
            );
            if (!same(toIdRows(back.differential?.element ?? []), second)) notStable.push(name);
          } catch (error) {
            threw.push(`${name}: ${(error as Error).message}`);
          }
        }

        // No definition of any package may make the converter throw.
        expect(threw).toEqual([]);

        const problem = againstBaseline('roundtrip-packages.json', refName(target), {
          definitions: sds.length,
          lostRows,
          extraRows,
          fieldDistance,
          detailDistance,
          rowsDiffer: rowsDiffer.sort(),
          orderDiffers: orderDiffers.sort(),
          notFixpoint: notFixpoint.sort(),
          notStable: notStable.sort(),
        });
        if (problem) throw new Error(problem);
      },
      TIMEOUT_MS,
    );
  }
});
