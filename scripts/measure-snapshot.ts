// Snapshot measurement: generateSnapshot(differential) against the snapshot shipped in the
// package. Usage:
//   bun run scripts/measure-snapshot.ts [--json out.json] [--samples] [--only <pkg id>]
//
// Three element identities are reported, from loosest to strictest:
//   key   = path|sliceName          (what compare-*.ts and the integration test use; it
//                                    cannot tell component:systolic.code from component.code)
//   id    = slice-aware element id  (ElementDefinition.id; for the generated list it is
//                                    derived from row order, the way a consumer reads it)
//   rows  = number of rows per path|sliceName (order-independent: a slice subtree that
//           was not materialized shows up here as absent rows even though `key` matches)
//   order = the id list, in order
// Field comparison runs on rows matched by id, in the default mode and with preserveSource.

import { generateSnapshot } from '../src/index';
import type { StructureDefinition, StructureDefinitionElement } from '../src/converter/types';
import {
  DOC_FIELDS,
  TARGETS,
  selectedTargets,
  Tally,
  buildResolver,
  deepEqual,
  hasPackage,
  loadStructureDefinitions,
  logicalField,
  orderIds,
  refName,
  short,
} from './lib/measure';
import { classifyRoundtripField, rowPosition } from './lib/roundtrip-causes';

// Snapshot-only bookkeeping fields: present on every official row, never in a differential.
const SNAPSHOT_FIELDS = new Set(['base', 'isModifier', 'isSummary']);

interface Totals {
  profiles: number;
  generated: number;
  failed: number;
  officialElements: number;
  generatedElements: number;
  sameKeySet: number;
  sameRowCounts: number;
  rowsAbsent: number;
  rowsOnlyGenerated: number;
  sameKeySequence: number;
  sameIdSet: number;
  sameIdOrder: number;
  missingIds: number;
  extraIds: number;
  matchedIds: number;
  semanticFieldDiffs: number;
  matchedRowsWithSemanticDiff: number;
  profilesSameSemanticFields: number;
  docFieldDiffs: number;
  profilesSameAllFields: number;
  generatedRowsWithoutCardinality: number;
  shippedIdsEqualOrderIds: number;
  outputChangesWithoutShippedSnapshots: number;
}

const keyOf = (el: StructureDefinitionElement) => `${el.path}|${el.sliceName ?? ''}`;
const card = (el: StructureDefinitionElement): string =>
  el.min === undefined && el.max === undefined ? '(none)' : `${el.min ?? ''}..${el.max ?? ''}`;

function fieldsOf(el: StructureDefinitionElement): Map<string, { key: string; value: unknown }> {
  const out = new Map<string, { key: string; value: unknown }>();
  for (const [key, value] of Object.entries(el)) {
    if (value === undefined || key === 'path' || key === 'sliceName') continue;
    out.set(logicalField(key), { key, value });
  }
  return out;
}

function missingCause(
  id: string,
  el: StructureDefinitionElement,
  generatedKeys: Set<string>,
  generatedIds: Set<string>,
): string {
  const parentId = id.slice(0, id.lastIndexOf('.'));
  const inSlice = parentId.includes(':');
  if (generatedKeys.has(keyOf(el))) {
    return inSlice
      ? 'row exists once by path, but not under this slice (slice subtree not materialized)'
      : 'row exists by path|sliceName under another id';
  }
  if (el.path.endsWith('[x]') && el.sliceName) return 'value[x] type-slice row missing';
  if (el.sliceName) return `slice row missing${inSlice ? ' (inside a slice)' : ''}`;
  if (!generatedIds.has(parentId) && !generatedKeys.has(`${el.path.slice(0, el.path.lastIndexOf('.'))}|`)) {
    return 'whole subtree missing (parent row missing too)';
  }
  const name = el.path.slice(el.path.lastIndexOf('.') + 1);
  if (name === 'id' || name === 'extension' || name === 'modifierExtension') {
    return `inherited ${name} child not expanded${inSlice ? ' (inside a slice)' : ''}`;
  }
  return `child of a present parent not expanded${inSlice ? ' (inside a slice)' : ''}`;
}

function extraCause(
  id: string,
  el: StructureDefinitionElement,
  officialKeys: Set<string>,
): string {
  if (officialKeys.has(keyOf(el))) return 'row belongs to a slice in the official snapshot (id differs)';
  if (el.path.endsWith('[x]') && el.sliceName) return 'value[x] type-slice row not in official';
  if (el.sliceName) return 'slice row not in official';
  if (el.max === '0') return 'prohibited (max=0) row not in official';
  void id;
  return 'child expanded that the official snapshot does not expand';
}

async function measure(
  target: (typeof TARGETS)[number],
  preserveSource: boolean,
): Promise<{
  totals: Totals;
  elementCauses: Tally;
  fieldCauses: Tally;
  missingConstraintKeys: Tally;
  extraConstraintKeys: Tally;
  failures: string[];
  worst: Array<{ url: string; missing: number; extra: number }>;
}> {
  const resolver = buildResolver([target.target, ...target.deps]);
  // Same resolver with every `snapshot` removed: generateSnapshot must not notice.
  const withoutSnapshots = {
    resolve: (canonical: string, options?: { version?: string }) => {
      const sd = resolver.resolve(canonical, options);
      if (!sd) return sd;
      const { snapshot: _snapshot, ...rest } = sd;
      return rest as StructureDefinition;
    },
  };
  const totals: Totals = {
    profiles: 0,
    generated: 0,
    failed: 0,
    officialElements: 0,
    generatedElements: 0,
    sameKeySet: 0,
    sameRowCounts: 0,
    rowsAbsent: 0,
    rowsOnlyGenerated: 0,
    sameKeySequence: 0,
    sameIdSet: 0,
    sameIdOrder: 0,
    missingIds: 0,
    extraIds: 0,
    matchedIds: 0,
    semanticFieldDiffs: 0,
    matchedRowsWithSemanticDiff: 0,
    profilesSameSemanticFields: 0,
    docFieldDiffs: 0,
    profilesSameAllFields: 0,
    generatedRowsWithoutCardinality: 0,
    shippedIdsEqualOrderIds: 0,
    outputChangesWithoutShippedSnapshots: 0,
  };
  const elementCauses = new Tally();
  const fieldCauses = new Tally();
  const missingConstraintKeys = new Tally();
  const extraConstraintKeys = new Tally();
  const failures: string[] = [];
  const worst: Array<{ url: string; missing: number; extra: number }> = [];

  for (const sd of loadStructureDefinitions(target.target)) {
    const official = sd.snapshot?.element;
    if (!official || official.length === 0) continue;
    totals.profiles += 1;

    let generated: StructureDefinitionElement[];
    try {
      const out = await generateSnapshot(sd as StructureDefinition, {
        resolver,
        mode: preserveSource ? 'all' : 'minimal',
      });
      generated = out.snapshot?.element ?? [];
      totals.generated += 1;
    } catch (error) {
      totals.failed += 1;
      failures.push(`${sd.url}: ${(error as Error).message}`);
      continue;
    }

    totals.officialElements += official.length;
    totals.generatedElements += generated.length;
    // The method rests on this: ids derived from row order reproduce the shipped ids.
    const derived = orderIds(official);
    totals.shippedIdsEqualOrderIds += official.filter(
      (el, i) => (el as { id?: string }).id === derived[i],
    ).length;
    if (!preserveSource) {
      const { snapshot: _snapshot, ...bare } = sd;
      const blind = await generateSnapshot(bare as StructureDefinition, {
        resolver: withoutSnapshots,
      });
      if (!deepEqual(blind.snapshot?.element, generated)) {
        totals.outputChangesWithoutShippedSnapshots += 1;
      }
    }
    totals.generatedRowsWithoutCardinality += generated.filter(
      (el) => el.min === undefined || el.max === undefined,
    ).length;

    const officialIds = official.map((el) => (el as { id?: string }).id ?? el.path);
    const generatedIds = orderIds(generated);
    const officialKeys = new Set(official.map(keyOf));
    const generatedKeys = new Set(generated.map(keyOf));
    const officialIdSet = new Set(officialIds);
    const generatedIdSet = new Set(generatedIds);

    const sameKeys =
      officialKeys.size === generatedKeys.size && [...officialKeys].every((k) => generatedKeys.has(k));
    if (sameKeys) totals.sameKeySet += 1;

    // Order-independent row count per path|sliceName: how many official rows have no
    // generated row at all, whatever slice they would be attributed to.
    const countByKey = (list: StructureDefinitionElement[]) => {
      const m = new Map<string, number>();
      for (const el of list) m.set(keyOf(el), (m.get(keyOf(el)) ?? 0) + 1);
      return m;
    };
    const officialCounts = countByKey(official);
    const generatedCounts = countByKey(generated);
    let absent = 0;
    let onlyGenerated = 0;
    for (const key of new Set([...officialCounts.keys(), ...generatedCounts.keys()])) {
      const x = officialCounts.get(key) ?? 0;
      const y = generatedCounts.get(key) ?? 0;
      if (x > y) absent += x - y;
      else onlyGenerated += y - x;
    }
    totals.rowsAbsent += absent;
    totals.rowsOnlyGenerated += onlyGenerated;
    if (absent === 0 && onlyGenerated === 0) totals.sameRowCounts += 1;
    if (
      official.length === generated.length &&
      official.every((el, i) => keyOf(el) === keyOf(generated[i]))
    ) {
      totals.sameKeySequence += 1;
    }

    let missing = 0;
    let extra = 0;
    officialIds.forEach((id, i) => {
      if (generatedIdSet.has(id)) return;
      missing += 1;
      elementCauses.add(
        `missing: ${missingCause(id, official[i], generatedKeys, generatedIdSet)}`,
        `${sd.url} @ ${id}`,
      );
    });
    const seenGenerated = new Set<string>();
    generatedIds.forEach((id, i) => {
      if (seenGenerated.has(id)) {
        extra += 1;
        elementCauses.add('extra: duplicate id', `${sd.url} @ ${id}`);
        return;
      }
      seenGenerated.add(id);
      if (officialIdSet.has(id)) return;
      extra += 1;
      elementCauses.add(`extra: ${extraCause(id, generated[i], officialKeys)}`, `${sd.url} @ ${id}`);
    });
    totals.missingIds += missing;
    totals.extraIds += extra;
    if (missing > 0 || extra > 0) worst.push({ url: sd.url, missing, extra });

    const sameIds = missing === 0 && extra === 0;
    if (sameIds) totals.sameIdSet += 1;
    const sameOrder = sameIds && officialIds.every((id, i) => generatedIds[i] === id);
    if (sameOrder) totals.sameIdOrder += 1;

    const generatedById = new Map<string, StructureDefinitionElement>();
    generatedIds.forEach((id, i) => {
      if (!generatedById.has(id)) generatedById.set(id, generated[i]);
    });

    let semantic = 0;
    let doc = 0;
    officialIds.forEach((id, i) => {
      const gen = generatedById.get(id);
      if (!gen) return;
      totals.matchedIds += 1;
      // Which constraint keys the official row has and the generated row does not.
      const generatedKeys = new Set((gen.constraint ?? []).map((c) => c.key));
      for (const c of official[i].constraint ?? []) {
        if (!generatedKeys.has(c.key)) {
          missingConstraintKeys.add(
            `${c.key}${official[i].path.includes('.') ? '' : ' (root row)'}`,
            `${sd.url} @ ${id}`,
          );
        }
      }
      // …and the reverse: keys the generated row has and the official row does not.
      const officialKeys = new Set((official[i].constraint ?? []).map((c) => c.key));
      for (const c of gen.constraint ?? []) {
        if (!officialKeys.has(c.key)) {
          extraConstraintKeys.add(
            `${c.key}${official[i].path.includes('.') ? '' : ' (root row)'}`,
            `${sd.url} @ ${id}`,
          );
        }
      }
      const a = fieldsOf(official[i]);
      const b = fieldsOf(gen);
      let rowSemantic = 0;
      let cardinalityCounted = false;
      for (const field of new Set([...a.keys(), ...b.keys()])) {
        const av = a.get(field);
        const bv = b.get(field);
        if (av && bv && av.key === bv.key && deepEqual(av.value, bv.value)) continue;
        const kind = !bv ? 'lost' : !av ? 'added' : 'changed';
        const group = DOC_FIELDS.has(field)
          ? 'doc'
          : SNAPSHOT_FIELDS.has(field)
            ? 'snapshot bookkeeping'
            : 'semantic';
        if (group === 'semantic') {
          semantic += 1;
          rowSemantic += 1;
        } else doc += 1;
        // min and max are one fact (the cardinality): one cause entry per row.
        if (field === 'min' || field === 'max') {
          if (cardinalityCounted) continue;
          cardinalityCounted = true;
          fieldCauses.add(
            `semantic | cardinality | ${rowPosition(official[i])}: ${card(official[i])} -> ${card(gen)}`,
            `${sd.url} @ ${id}`,
          );
          continue;
        }
        const cause = classifyRoundtripField({ field, kind, source: official[i], output: gen, sd });
        fieldCauses.add(
          `${group} | ${field} ${kind} | ${cause}`,
          `${sd.url} @ ${id}: ${short(av?.value, 90)} -> ${short(bv?.value, 90)}`,
        );
      }
      if (rowSemantic > 0) totals.matchedRowsWithSemanticDiff += 1;
    });
    totals.semanticFieldDiffs += semantic;
    totals.docFieldDiffs += doc;
    if (sameIds && semantic === 0) totals.profilesSameSemanticFields += 1;
    if (sameOrder && semantic === 0 && doc === 0) totals.profilesSameAllFields += 1;
  }

  worst.sort((x, y) => y.missing + y.extra - (x.missing + x.extra));
  return {
    totals,
    elementCauses,
    fieldCauses,
    missingConstraintKeys,
    extraConstraintKeys,
    failures,
    worst: worst.slice(0, 10),
  };
}

function printTally(title: string, tally: Tally, limit: number, samples: boolean): void {
  console.log(`\n${title}`);
  for (const row of tally.sorted().slice(0, limit)) {
    console.log(`  ${String(row.count).padStart(6)}  ${row.key}`);
    if (samples) for (const sample of row.samples) console.log(`            e.g. ${sample}`);
  }
}

const args = Bun.argv.slice(2);
const samples = args.includes('--samples');
const jsonIndex = args.indexOf('--json');
const onlyIndex = args.indexOf('--only');
const only = onlyIndex >= 0 ? args[onlyIndex + 1] : undefined;
const report: Record<string, unknown> = {};

for (const target of selectedTargets()) {
  const name = refName(target.target);
  if (only && !name.startsWith(only)) continue;
  const absent = [target.target, ...target.deps].filter((ref) => !hasPackage(ref));
  if (absent.length > 0) {
    console.log(`\n=== ${name}: skipped, not in .cache/ig-packages: ${absent.map(refName).join(', ')}`);
    continue;
  }
  for (const preserveSource of [false, true]) {
    const mode = preserveSource ? 'preserveSource' : 'default';
    const result = await measure(target, preserveSource);
    console.log(`\n=== ${name} [${mode}]`);
    console.log(JSON.stringify(result.totals));
    if (result.failures.length > 0) console.log(`  failures: ${result.failures.join('; ')}`);
    printTally('element rows missing / extra (by id), by cause:', result.elementCauses, 30, samples);
    printTally('field differences on rows matched by id, by cause:', result.fieldCauses, 60, samples);
    printTally(
      'constraint keys present on the official row and absent on the generated row:',
      result.missingConstraintKeys,
      20,
      samples,
    );
    printTally(
      'constraint keys present on the generated row and absent on the official row:',
      result.extraConstraintKeys,
      20,
      samples,
    );
    report[`${name} [${mode}]`] = {
      totals: result.totals,
      elementCauses: result.elementCauses.sorted(),
      fieldCauses: result.fieldCauses.sorted(),
      missingConstraintKeys: result.missingConstraintKeys.sorted(),
      extraConstraintKeys: result.extraConstraintKeys.sorted(),
      failures: result.failures,
      worst: result.worst,
    };
  }
}

if (jsonIndex >= 0) {
  await Bun.write(args[jsonIndex + 1], JSON.stringify(report, null, 2));
  console.log(`\nJSON report: ${args[jsonIndex + 1]}`);
}
