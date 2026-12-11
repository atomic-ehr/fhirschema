// Roundtrip measurement: SD.differential -> translate -> toStructureDefinition -> compare
// with the source differential. Usage:
//   bun run scripts/measure-roundtrip.ts [--json out.json] [--samples] [--only <pkg id>]
// Numbers land in docs/converter-status.md.

import { toStructureDefinition, translate } from '../src/index';
import type { StructureDefinition, StructureDefinitionElement } from '../src/converter/types';
import {
  DOC_FIELDS,
  selectedTargets,
  Tally,
  deepEqual,
  hasPackage,
  loadStructureDefinitions,
  logicalField,
  orderIds,
  refName,
  short,
} from './lib/measure';
import { classifyCardinality, classifyRoundtripField } from './lib/roundtrip-causes';

type Mode = 'default' | 'preserveSource';

interface ModeTotals {
  sds: number;
  failed: number;
  sourceElements: number;
  outputElements: number;
  lostElements: number;
  movedElements: number;
  extraElements: number;
  matchedElements: number;
  sameElementSet: number;
  sameElementSetAndOrder: number;
  sameSemanticFields: number;
  sameAllFields: number;
  schemaFixpoint: number;
  semanticFieldDiffs: number;
  docFieldDiffs: number;
  matchedElementsWithSemanticDiff: number;
}

const newTotals = (): ModeTotals => ({
  sds: 0,
  failed: 0,
  sourceElements: 0,
  outputElements: 0,
  lostElements: 0,
  movedElements: 0,
  extraElements: 0,
  matchedElements: 0,
  sameElementSet: 0,
  sameElementSetAndOrder: 0,
  sameSemanticFields: 0,
  sameAllFields: 0,
  schemaFixpoint: 0,
  semanticFieldDiffs: 0,
  docFieldDiffs: 0,
  matchedElementsWithSemanticDiff: 0,
});

function fieldsOf(el: StructureDefinitionElement): Map<string, unknown> {
  const out = new Map<string, unknown>();
  for (const [key, value] of Object.entries(el)) {
    if (value === undefined || key === 'path' || key === 'sliceName') continue;
    out.set(logicalField(key), { key, value });
  }
  return out;
}

function stripIndex(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripIndex);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) if (k !== 'index') out[k] = stripIndex(v);
    return out;
  }
  return value;
}

function measure(
  sds: StructureDefinition[],
  mode: Mode,
): {
  totals: ModeTotals;
  elementCauses: Tally;
  fieldCauses: Tally;
  fieldKinds: Tally;
  fixpointCauses: Tally;
  failures: string[];
} {
  const totals = newTotals();
  const elementCauses = new Tally();
  const fieldCauses = new Tally();
  const fieldKinds = new Tally();
  const fixpointCauses = new Tally();
  const failures: string[] = [];
  const context = mode === 'preserveSource' ? ({ mode: 'all' } as const) : undefined;

  for (const sd of sds) {
    const source = sd.differential?.element;
    if (!source || source.length === 0) continue;
    totals.sds += 1;

    let output: StructureDefinitionElement[];
    try {
      const schema = translate(sd, context);
      const back = toStructureDefinition(schema, {
        fhirVersion: (sd as { fhirVersion?: string }).fhirVersion,
      });
      output = back.differential?.element ?? [];
      const again = translate(back, context);
      if (deepEqual(stripIndex(schema), stripIndex(again))) totals.schemaFixpoint += 1;
      else {
        const found = new Set<string>();
        schemaDiff(stripIndex(schema), stripIndex(again), '', found);
        for (const label of found) fixpointCauses.add(label, sd.url);
      }
    } catch (error) {
      totals.failed += 1;
      failures.push(`${sd.url}: ${(error as Error).message}`);
      continue;
    }

    const sourceIds = orderIds(source);
    const outputIds = orderIds(output);
    totals.sourceElements += source.length;
    totals.outputElements += output.length;

    const outputByIdQueue = new Map<string, number[]>();
    outputIds.forEach((id, i) => {
      const queue = outputByIdQueue.get(id) ?? [];
      queue.push(i);
      outputByIdQueue.set(id, queue);
    });

    const lostRows: number[] = [];
    let semanticDiffs = 0;
    let docDiffs = 0;
    const matchedOutputOrder: number[] = [];

    source.forEach((el, i) => {
      const id = sourceIds[i];
      const queue = outputByIdQueue.get(id);
      const outIndex = queue?.shift();
      if (outIndex === undefined) {
        lostRows.push(i);
        return;
      }
      matchedOutputOrder.push(outIndex);
      totals.matchedElements += 1;
      const out = output[outIndex];
      const a = fieldsOf(el);
      const b = fieldsOf(out);
      let elementSemanticDiffs = 0;
      let cardinalityCounted = false;
      for (const field of new Set([...a.keys(), ...b.keys()])) {
        const av = a.get(field) as { key: string; value: unknown } | undefined;
        const bv = b.get(field) as { key: string; value: unknown } | undefined;
        if (av && bv && av.key === bv.key && deepEqual(av.value, bv.value)) continue;
        const kind = !bv ? 'lost' : !av ? 'added' : 'changed';
        const isDoc = DOC_FIELDS.has(field);
        if (isDoc) docDiffs += 1;
        else {
          semanticDiffs += 1;
          elementSemanticDiffs += 1;
        }
        fieldKinds.add(`${isDoc ? 'doc' : 'semantic'} ${kind}: ${field}`);
        const sample = `${sd.url} @ ${id}: ${short(av?.value, 90)} -> ${short(bv?.value, 90)}`;
        // min and max are one fact (the cardinality): one cause entry per row.
        if (field === 'min' || field === 'max') {
          if (cardinalityCounted) continue;
          cardinalityCounted = true;
          fieldCauses.add(`semantic | cardinality | ${classifyCardinality(el, out, sd)}`, `${sd.url} @ ${id}`);
          continue;
        }
        const cause = classifyRoundtripField({ field, kind, source: el, output: out, sd });
        fieldCauses.add(`${isDoc ? 'doc' : 'semantic'} | ${field} ${kind} | ${cause}`, sample);
      }
      if (elementSemanticDiffs > 0) totals.matchedElementsWithSemanticDiff += 1;
    });

    // A source row that reappears with the same path + sliceName under ANOTHER slice
    // context was not dropped: it was re-attached (emission order changed its owner).
    const extraRows: number[] = [...outputByIdQueue.values()].flat().sort((x, y) => x - y);
    const rowKey = (el: StructureDefinitionElement) => `${el.path}|${el.sliceName ?? ''}`;
    let moved = 0;
    let lost = 0;
    for (const i of lostRows) {
      const at = extraRows.findIndex((o) => rowKey(output[o]) === rowKey(source[i]));
      if (at >= 0) {
        const [o] = extraRows.splice(at, 1);
        moved += 1;
        elementCauses.add(
          'moved: row re-attached to another slice context',
          `${sd.url} @ ${sourceIds[i]} -> ${outputIds[o]}`,
        );
        continue;
      }
      lost += 1;
      elementCauses.add(`lost: ${lostElementCause(source[i], sourceIds, i)}`, `${sd.url} @ ${sourceIds[i]}`);
    }
    const extra = extraRows.length;
    for (const o of extraRows) {
      elementCauses.add(
        `extra: ${extraElementCause(output[o], outputIds[o], sourceIds, output)}`,
        `${sd.url} @ ${outputIds[o]}: ${short(output[o], 120)}`,
      );
    }

    totals.lostElements += lost;
    totals.movedElements += moved;
    totals.extraElements += extra;
    totals.semanticFieldDiffs += semanticDiffs;
    totals.docFieldDiffs += docDiffs;

    const sameSet = lost === 0 && extra === 0 && moved === 0;
    const inOrder = matchedOutputOrder.every((v, i) => i === 0 || matchedOutputOrder[i - 1] < v);
    if (sameSet) totals.sameElementSet += 1;
    if (sameSet && inOrder) totals.sameElementSetAndOrder += 1;
    if (sameSet && !inOrder) {
      // Same rows, different order: what kind of row sits at the first diverging position.
      const at = sourceIds.findIndex((id, i) => id !== outputIds[i]);
      const displaced = source[at];
      const cause =
        displaced.max === '0'
          ? 'a prohibited (max=0) row is emitted at the end of its level'
          : displaced.path.endsWith('[x]')
            ? 'a value[x] row is emitted elsewhere'
            : displaced.sliceName
              ? 'a slice row is emitted elsewhere'
              : 'another row is emitted elsewhere';
      elementCauses.add(
        `order only: ${cause}`,
        `${sd.url}: source[${at}]=${sourceIds[at]}, output[${at}]=${outputIds[at]}`,
      );
    }
    if (sameSet && semanticDiffs === 0) totals.sameSemanticFields += 1;
    if (sameSet && inOrder && semanticDiffs === 0 && docDiffs === 0) totals.sameAllFields += 1;
  }

  return { totals, elementCauses, fieldCauses, fieldKinds, fixpointCauses, failures };
}

// Which FHIRSchema keys differ between translate(sd) and translate(toSD(translate(sd))).
// One label per (key, kind) per SD; element names are abstracted away.
function schemaDiff(a: unknown, b: unknown, key: string, out: Set<string>): void {
  if (deepEqual(a, b)) return;
  if (a === undefined || b === undefined) {
    out.add(`${key} ${a === undefined ? 'appears' : 'disappears'}`);
    return;
  }
  const isObject = (v: unknown): v is Record<string, unknown> =>
    Boolean(v) && typeof v === 'object' && !Array.isArray(v);
  if (isObject(a) && isObject(b)) {
    // Maps keyed by element / slice / constraint name: report the container, not the name.
    const isNameMap = ['elements', 'slices', 'extensions', 'constraint'].includes(key);
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (isNameMap) {
        if (a[k] === undefined) out.add(`${key}: entry appears`);
        else if (b[k] === undefined) out.add(`${key}: entry disappears`);
        else schemaDiff(a[k], b[k], `${key}.*`, out);
      } else schemaDiff(a[k], b[k], k, out);
    }
    return;
  }
  out.add(`${key.replace(/\.\*$/, '')} changes`);
}

// Why a source differential row has no counterpart after the roundtrip.
function lostElementCause(
  el: StructureDefinitionElement,
  sourceIds: string[],
  index: number,
): string {
  const semanticKeys = Object.keys(el)
    .filter((k) => k !== 'path' && k !== 'sliceName' && !DOC_FIELDS.has(logicalField(k)))
    .map(logicalField)
    .sort();
  const id = sourceIds[index];
  if (!el.path.includes('.')) return 'root row';
  const hasChildren = sourceIds.some((other, i) => i !== index && other.startsWith(`${id}.`));
  const where = id.replace(/\.[^.]*$/, '').includes(':') ? ' inside a slice' : '';
  const leaf = hasChildren ? 'with children' : 'leaf';
  if (el.path.endsWith('[x]') && el.sliceName) return `value[x] type-slice row${where} (${leaf})`;
  if (el.max === '0') {
    return el.path.endsWith('[x]')
      ? `prohibited value[x] row (max=0)${where}`
      : `prohibited row (max=0)${where}`;
  }
  if (el.path.endsWith('[x]')) return `value[x] row${where} (fields: ${semanticKeys.join(',')})`;
  if (semanticKeys.length === 0) return `row with documentation only${where} (${leaf})`;
  if (semanticKeys.every((k) => k === 'min' || k === 'max')) {
    return `cardinality-only row${where} (${el.min ?? ''}..${el.max ?? ''}, ${leaf})`;
  }
  if (el.sliceName) return `slice row${where} (${leaf}; fields: ${semanticKeys.join(',')})`;
  if (/^[a-z][A-Za-z0-9]*\.value$/.test(el.path)) return 'primitive-type .value row';
  return `element row${where} (fields: ${semanticKeys.join(',')})`;
}

// Why the roundtrip emitted a row the source differential does not have.
function extraElementCause(
  el: StructureDefinitionElement,
  id: string,
  sourceIds: string[],
  output: StructureDefinitionElement[],
): string {
  if (!el.path.includes('.')) return 'root row';
  const where = id.replace(/\.[^.]*$/, '').includes(':') ? ' inside a slice' : '';
  const name = el.path.slice(el.path.lastIndexOf('.') + 1);
  const parent = el.path.slice(0, el.path.lastIndexOf('.'));
  if (sourceIds.includes(id)) return `duplicate row${where} (same id emitted twice)`;
  if (el.path.endsWith('[x]') && !el.sliceName) return `value[x] declaration row synthesized${where}`;
  const isTypedVariant = output.some(
    (o) =>
      o.path.endsWith('[x]') &&
      o.path.startsWith(`${parent}.`) &&
      !o.path.slice(parent.length + 1).includes('.') &&
      name.startsWith(o.path.slice(parent.length + 1, -3)) &&
      /^[A-Z]/.test(name.slice(o.path.length - 3 - parent.length - 1)),
  );
  if (isTypedVariant) return `typed choice variant row emitted next to value[x]${where}`;
  if ((name === 'extension' || name === 'modifierExtension') && !el.sliceName) {
    return `extension slot base row synthesized${where}`;
  }
  if (el.slicing && !el.sliceName) return `slicing base row synthesized${where}`;
  if (el.sliceName) return `slice row synthesized${where}`;
  if (sourceIds.some((other) => other.startsWith(`${id}.`))) {
    return `intermediate parent row synthesized${where}`;
  }
  if (el.max === '0') return `prohibited row (max=0)${where}`;
  return `element row${where}`;
}

// Properties of translate() output that the roundtrip numbers do not show directly.
function converterChecks(sds: StructureDefinition[]): Tally {
  const checks = new Tally();
  for (const sd of sds) {
    const source = sd.differential?.element;
    if (!source || source.length === 0) continue;
    const schema = translate(sd) as unknown as Record<string, unknown>;

    // min >= 2 must make the element required in its parent.
    for (const el of source) {
      if ((el.min ?? 0) < 2 || el.sliceName || el.path.includes('[x]')) continue;
      checks.add('differential rows with min >= 2 (not slices)');
      const names = el.path.split('.').slice(1);
      let parent: Record<string, any> | undefined = schema;
      for (const name of names.slice(0, -1)) parent = parent?.elements?.[name];
      if (!(parent?.required ?? []).includes(names[names.length - 1])) {
        checks.add('… of them NOT in parent.required[]', `${sd.url} @ ${el.path} min=${el.min}`);
      }
    }

    // A slice with min > 0 needs at least one matching item. Is the sliced array itself
    // required in its parent? (If not, an absent array is not reported.)
    const visit = (node: Record<string, any> | undefined, id: string): void => {
      for (const [name, child] of Object.entries<Record<string, any>>(node?.elements ?? {})) {
        for (const [sliceName, slice] of Object.entries<Record<string, any>>(
          child.slicing?.slices ?? {},
        )) {
          if ((slice.min ?? 0) > 0) {
            checks.add('slices with min > 0');
            if (!(node?.required ?? []).includes(name)) {
              checks.add(
                '… whose sliced array is NOT in parent.required[]',
                `${sd.url} @ ${id}.${name}:${sliceName} min=${slice.min}`,
              );
            }
          }
          visit(slice.schema, `${id}.${name}:${sliceName}`);
        }
        visit(child, `${id}.${name}`);
      }
    };
    visit(schema, sd.type);

    const text = JSON.stringify(schema);
    const leaked = (text.match(/"_required"/g) ?? []).length;
    if (leaked > 0) {
      checks.add('schemas that leak the internal _required flag', sd.url);
      checks.add('… leaked _required flags', undefined, leaked);
    }
    const leakedExcluded = (text.match(/"_excluded"/g) ?? []).length;
    if (leakedExcluded > 0) {
      checks.add('schemas that leak the internal _excluded flag', sd.url);
      checks.add('… leaked _excluded flags', undefined, leakedExcluded);
    }

    // translate() must not depend on the input snapshot.
    const { snapshot: _snapshot, ...withoutSnapshot } = sd;
    if (!deepEqual(schema, translate(withoutSnapshot as StructureDefinition))) {
      checks.add('schemas whose translate() output changes when sd.snapshot is removed', sd.url);
    }

    const back = toStructureDefinition(schema as unknown as Parameters<typeof toStructureDefinition>[0]);

    // A row with min >= 2 must come back with the same min (not lost, not doubled).
    {
      const outElements = back.differential?.element ?? [];
      const outIds = orderIds(outElements);
      const srcIds = orderIds(source);
      source.forEach((el, i) => {
        if ((el.min ?? 0) < 2 || el.sliceName || el.path.includes('[x]')) return;
        const out = outElements[outIds.indexOf(srcIds[i])];
        if (out?.min === el.min) checks.add('… of them: the reverse restores the same min');
        else {
          checks.add(
            '… of them: min NOT restored by the reverse',
            `${sd.url} @ ${srcIds[i]} min=${el.min} -> ${out ? out.min : '(row lost)'}`,
          );
        }
      });
    }

    // The reverse writes max="1" on a row whose source gave only `min`. Whether that
    // is harmless depends on the inherited max, which the shipped snapshot of the same
    // SD states (the profile did not restate it, so the snapshot row carries the base's).
    const shippedMax = new Map<string, string | undefined>();
    for (const el of sd.snapshot?.element ?? []) {
      shippedMax.set((el as { id?: string }).id ?? el.path, el.max);
    }
    const backElements = back.differential?.element ?? [];
    const backIds = orderIds(backElements);
    const sourceIds = orderIds(source);

    // Method check: ids derived from row order reproduce ElementDefinition.id.
    checks.add('source differential rows', undefined, source.length);
    checks.add(
      '… whose shipped id equals the id derived from row order',
      undefined,
      source.filter((el, i) => (el as { id?: string }).id === sourceIds[i]).length,
    );

    // fixed[x] and pattern[x] must come back under the same key.
    source.forEach((el, i) => {
      const out = backElements[backIds.indexOf(sourceIds[i])] as Record<string, unknown> | undefined;
      for (const prefix of ['fixed', 'pattern']) {
        const key = Object.keys(el).find((k) => k.startsWith(prefix) && /^[A-Z]/.test(k.slice(prefix.length)));
        if (!key) continue;
        checks.add(`source rows with ${prefix}[x]`);
        if (out && deepEqual(out[key], (el as Record<string, unknown>)[key])) {
          checks.add(`… ${prefix}[x] restored with the same key and value`);
        } else {
          checks.add(`… ${prefix}[x] NOT restored`, `${sd.url} @ ${sourceIds[i]} ${key}`);
        }
      }
    });
    source.forEach((el, i) => {
      if (el.max !== undefined || !el.path.includes('.')) return;
      const at = backIds.indexOf(sourceIds[i]);
      if (at < 0 || backElements[at].max !== '1') return;
      const inherited = shippedMax.get(sourceIds[i]);
      if (inherited === undefined) {
        checks.add('reverse adds max="1" to a row without max: inherited max unknown (no shipped row)');
      } else if (inherited === '1') {
        checks.add('reverse adds max="1" to a row without max: inherited max is 1 (same meaning)');
      } else {
        checks.add(
          'reverse adds max="1" to a row without max: inherited max is * or >1 (ARRAY NARROWED)',
          `${sd.url} @ ${sourceIds[i]} (${el.min ?? ''}..) inherited max ${inherited}`,
        );
      }
    });

    const empty = (back.differential?.element ?? []).filter((el) => {
      const slicing = (el as { slicing?: Record<string, unknown> }).slicing;
      return slicing && slicing.discriminator === undefined && slicing.rules === undefined;
    }).length;
    if (empty > 0) {
      checks.add('roundtrip output rows with an empty slicing {} (no discriminator, no rules)', sd.url, empty);
    }
  }
  return checks;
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

for (const { target } of selectedTargets()) {
  const name = refName(target);
  if (only && !name.startsWith(only)) continue;
  if (!hasPackage(target)) {
    console.log(`\n=== ${name}: not in .cache/ig-packages, skipped`);
    continue;
  }
  const sds = loadStructureDefinitions(target);
  const checks = converterChecks(sds);
  console.log(`\n=== ${name} [checks]`);
  printTally('translate() output checks:', checks, 20, samples);
  report[`${name} [checks]`] = { checks: checks.sorted() };
  for (const mode of ['default', 'preserveSource'] as Mode[]) {
    const result = measure(sds, mode);
    console.log(`\n=== ${name} [${mode}]`);
    console.log(JSON.stringify(result.totals));
    if (result.failures.length > 0) console.log(`  failures: ${result.failures.slice(0, 5).join('; ')}`);
    printTally('element rows lost / extra, by cause:', result.elementCauses, 30, samples);
    printTally('field differences on matched rows, by cause:', result.fieldCauses, 60, samples);
    printTally(
      'schema fixpoint failures: FHIRSchema keys that differ after SD -> FS -> SD -> FS (SDs):',
      result.fixpointCauses,
      30,
      samples,
    );
    report[`${name} [${mode}]`] = {
      totals: result.totals,
      elementCauses: result.elementCauses.sorted(),
      fieldCauses: result.fieldCauses.sorted(),
      fieldKinds: result.fieldKinds.sorted(),
      fixpointCauses: result.fixpointCauses.sorted(),
      failures: result.failures,
    };
  }
}

if (jsonIndex >= 0) {
  await Bun.write(args[jsonIndex + 1], JSON.stringify(report, null, 2));
  console.log(`\nJSON report: ${args[jsonIndex + 1]}`);
}
