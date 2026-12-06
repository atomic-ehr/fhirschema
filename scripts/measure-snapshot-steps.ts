// What generateSnapshot does beyond "merge the schemas": for every step around the merge,
// on how many profiles it changes the output and what happens to the result without it.
// Usage: bun run scripts/measure-snapshot-steps.ts [--json out.json]
//
// The steps are private to src/converter/snapshot.ts, so this script builds an
// instrumented COPY of that file under .cache/measure/ (verbatim source +
// lib/snapshot-steps-harness.ts.txt) and imports it. It reports on how many profiles the
// copy reproduces generateSnapshot exactly ("identical to generateSnapshot").

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mergeFHIRSchema } from '../src/converter/merge';
import { generateSnapshot } from '../src/index';
import type {
  FHIRSchema,
  StructureDefinition,
  StructureDefinitionElement,
} from '../src/converter/types';
import {
  selectedTargets,
  buildResolver,
  deepEqual,
  hasPackage,
  loadStructureDefinitions,
  orderIds,
  refName,
} from './lib/measure';

type StepName =
  | 'explicitMax'
  | 'unionArrays'
  | 'strictChoiceVariants'
  | 'fillChoiceVariantTypes'
  | 'expand'
  | 'normalizeChoicePaths'
  | 'rehydrateChoiceSliceMarkers'
  | 'dedupe';

interface StepStats {
  changed: boolean;
  added: number;
  removed: number;
  modified: number;
  detail?: Record<string, number>;
}

type Instrumented = (
  sd: StructureDefinition,
  options: { resolver: unknown },
  off: Set<StepName>,
) => Promise<{
  elements: StructureDefinitionElement[];
  steps: Record<string, StepStats>;
  implementsLinks: number;
  schemas: FHIRSchema[];
  merged: FHIRSchema;
}>;

async function loadInstrumented(): Promise<Instrumented> {
  const converterDir = join(import.meta.dir, '..', 'src', 'converter');
  const outDir = join(import.meta.dir, '..', '.cache', 'measure');
  mkdirSync(outDir, { recursive: true });
  const source = readFileSync(join(converterDir, 'snapshot.ts'), 'utf8').replace(
    /from '\.\/([a-z-]+)\.js'/g,
    (_match, name) => `from '${converterDir}/${name}'`,
  );
  const harness = [
    // snapshot.ts imports only the chain fold; the harness needs the pairwise merge too.
    `import { mergeFHIRSchema } from '${converterDir}/merge';`,
    readFileSync(join(import.meta.dir, 'lib', 'snapshot-steps-harness.ts.txt'), 'utf8'),
  ].join('\n');
  const path = join(outDir, 'snapshot-instrumented.ts');
  writeFileSync(path, `${source}\n${harness}`);
  return ((await import(path)) as { instrumented: Instrumented }).instrumented;
}

// Options passed INTO translate / merge / reverse for snapshot mode, then the steps run
// AFTER the reverse conversion.
const AROUND_MERGE: StepName[] = ['explicitMax', 'unionArrays', 'strictChoiceVariants'];
const AFTER_MERGE: StepName[] = [
  'fillChoiceVariantTypes',
  'expand',
  'normalizeChoicePaths',
  'rehydrateChoiceSliceMarkers',
  'dedupe',
];

interface VariantTotals {
  ok: number;
  failed: number;
  sameKeySet: number;
  sameIdSet: number;
  missingIds: number;
  extraIds: number;
  profilesDifferFromFull: number;
  rowsDifferFromFull: number;
}

const keyOf = (e: StructureDefinitionElement): string => `${e.path}|${e.sliceName ?? ''}`;

function rowsByKey(elements: StructureDefinitionElement[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const e of elements) {
    const list = out.get(keyOf(e)) ?? [];
    list.push(JSON.stringify(e));
    out.set(keyOf(e), list);
  }
  return out;
}

function rowsDiffering(a: StructureDefinitionElement[], b: StructureDefinitionElement[]): number {
  const am = rowsByKey(a);
  const bm = rowsByKey(b);
  let n = 0;
  for (const key of new Set([...am.keys(), ...bm.keys()])) {
    const x = am.get(key) ?? [];
    const y = bm.get(key) ?? [];
    for (let i = 0; i < Math.max(x.length, y.length); i += 1) if (x[i] !== y[i]) n += 1;
  }
  return n;
}

type Node = Record<string, any>;

// Counters keyed by label -> { profiles, hits }.
class Counter {
  hits = new Map<string, number>();
  profiles = new Map<string, number>();
  private seen = new Set<string>();
  startProfile(): void {
    this.seen = new Set();
  }
  add(label: string, n = 1): void {
    this.hits.set(label, (this.hits.get(label) ?? 0) + n);
    if (!this.seen.has(label)) {
      this.seen.add(label);
      this.profiles.set(label, (this.profiles.get(label) ?? 0) + 1);
    }
  }
  rows(labels: string[]): Array<{ label: string; profiles: number; hits: number }> {
    return labels.map((label) => ({
      label,
      profiles: this.profiles.get(label) ?? 0,
      hits: this.hits.get(label) ?? 0,
    }));
  }
}

// What one fold step of mergeFHIRSchema throws away. Measured on the RESULT: something
// the base had and the merged node no longer has. (`overlay` is only used to walk the
// part of the tree the overlay touches — nothing else can change.)
const MERGE_LOSSES = [
  'constraint: inherited constraint keys absent from the merged node',
  'slice re-declared: base slice schema keys absent from the merged slice',
  'slice re-declared: base slice child elements absent from the merged slice',
  'slicing re-declared: base discriminator absent from the merged slicing',
  'slicing re-declared: base rules absent from the merged slicing',
  'binding replaced by a weaker or valueSet-less overlay binding',
  'pattern/fixed replaced by the overlay value',
  'slice re-declared: non-empty base match replaced by an empty match',
];

function mergeLosses(
  base: Node | undefined,
  overlay: Node | undefined,
  merged: Node | undefined,
  counter: Counter,
): void {
  if (!base || !overlay || !merged) return;
  if (base.constraint) {
    const lost = Object.keys(base.constraint).filter((k) => !(k in (merged.constraint ?? {})));
    if (lost.length > 0) counter.add(MERGE_LOSSES[0], lost.length);
  }
  if (base.slicing && overlay.slicing) {
    if (base.slicing.discriminator && !merged.slicing?.discriminator) counter.add(MERGE_LOSSES[3]);
    if (base.slicing.rules && !merged.slicing?.rules) counter.add(MERGE_LOSSES[4]);
    for (const name of Object.keys(overlay.slicing.slices ?? {})) {
      const baseSlice: Node | undefined = base.slicing.slices?.[name];
      const mergedSlice: Node | undefined = merged.slicing?.slices?.[name];
      if (!baseSlice || !mergedSlice) continue;
      const lostKeys = [
        ...Object.keys(baseSlice).filter((k) => !(k in mergedSlice)),
        ...Object.keys(baseSlice.schema ?? {}).filter((k) => !(k in (mergedSlice.schema ?? {}))),
      ];
      if (lostKeys.length > 0) counter.add(MERGE_LOSSES[1], lostKeys.length);
      const lostChildren = Object.keys(baseSlice.schema?.elements ?? {}).filter(
        (k) => !(k in (mergedSlice.schema?.elements ?? {})),
      );
      if (lostChildren.length > 0) counter.add(MERGE_LOSSES[2], lostChildren.length);
      const isEmpty = (m: unknown) =>
        m === undefined || (typeof m === 'object' && m !== null && Object.keys(m).length === 0);
      if (!isEmpty(baseSlice.match) && isEmpty(mergedSlice.match)) counter.add(MERGE_LOSSES[7]);
    }
  }
  const strength = ['example', 'preferred', 'extensible', 'required'];
  if (base.binding && overlay.binding) {
    const weaker = strength.indexOf(overlay.binding.strength) < strength.indexOf(base.binding.strength);
    if (weaker || (base.binding.valueSet && !overlay.binding.valueSet)) counter.add(MERGE_LOSSES[5]);
  }
  if ((base.pattern && overlay.pattern) || (base.fixed && overlay.fixed)) counter.add(MERGE_LOSSES[6]);
  for (const [name, child] of Object.entries<Node>(overlay.elements ?? {})) {
    mergeLosses(base.elements?.[name], child, merged.elements?.[name], counter);
  }
}

// Special cases inside toStructureDefinition that only matter for a merged schema
// (the conditions are restated from src/converter/to-structure-definition.ts).
const REVERSE_CASES = [
  'extension slot with slices: base row forced to 0..* Extension',
  'excluded extension slot: inherited row skipped, 0..0 row appended',
  'slice row: type copied from the sliced element',
  'slice row: cardinality defaulted to the sliced array range',
  'slice row: patternUri rebuilt from match.url',
  'value[x] prohibited (max=0): typed variants not emitted',
  'value[x]: typed variant without children not emitted (strict)',
  'value[x]: typed variant with children emitted',
];

function reverseCases(elements: Node | undefined, excluded: string[] | undefined, counter: Counter): void {
  if (!elements) return;
  for (const [name, child] of Object.entries<Node>(elements)) {
    if (child.choiceOf) continue;
    const isSlot = name === 'extension' || name === 'modifierExtension';
    if (isSlot && (excluded ?? []).includes(name)) {
      counter.add(REVERSE_CASES[1]);
      continue;
    }
    const variants = [
      ...(child.choices ?? []),
      ...Object.keys(elements).filter(
        (k) => elements[k].choiceOf === name && !(child.choices ?? []).includes(k),
      ),
    ];
    if (variants.length > 0) {
      if (child.max === 0) {
        counter.add(REVERSE_CASES[5]);
        continue;
      }
      for (const variant of variants) {
        const node: Node | undefined = elements[variant];
        if (!node) continue;
        const hasChildren = node.elements && Object.keys(node.elements).length > 0;
        counter.add(hasChildren ? REVERSE_CASES[7] : REVERSE_CASES[6]);
        if (hasChildren) reverseCases(node.elements, node.excluded, counter);
      }
      continue;
    }
    if (isSlot && child.slicing) counter.add(REVERSE_CASES[0]);
    for (const slice of Object.values<Node>(child.slicing?.slices ?? {})) {
      const schema: Node = slice.schema ?? slice;
      if (!schema.type && child.type) counter.add(REVERSE_CASES[2]);
      if (slice.max === undefined && child.array) counter.add(REVERSE_CASES[3]);
      if (slice.match && typeof slice.match === 'object' && 'url' in slice.match) {
        counter.add(REVERSE_CASES[4]);
      }
      reverseCases(schema.elements, schema.excluded, counter);
    }
    reverseCases(child.elements, child.excluded, counter);
  }
}

const instrumented = await loadInstrumented();
const report: Record<string, unknown> = {};

for (const target of selectedTargets()) {
  const name = refName(target.target);
  if ([target.target, ...target.deps].some((ref) => !hasPackage(ref))) {
    console.log(`\n=== ${name}: skipped (package not in .cache/ig-packages)`);
    continue;
  }
  const resolver = buildResolver([target.target, ...target.deps]);
  const sds = loadStructureDefinitions(target.target).filter((sd) => sd.snapshot?.element?.length);

  const variants: Array<{ label: string; off: StepName[] }> = [
    { label: 'full pipeline', off: [] },
    { label: 'merge + reverse only (no steps after)', off: AFTER_MERGE },
    ...[...AROUND_MERGE, ...AFTER_MERGE].map((step) => ({ label: `without ${step}`, off: [step] })),
  ];
  const totals = new Map<string, VariantTotals>(
    variants.map((v) => [
      v.label,
      {
        ok: 0,
        failed: 0,
        sameKeySet: 0,
        sameIdSet: 0,
        missingIds: 0,
        extraIds: 0,
        profilesDifferFromFull: 0,
        rowsDifferFromFull: 0,
      },
    ]),
  );
  const fires = new Map<string, StepStats & { profiles: number; detail: Record<string, number> }>(
    AFTER_MERGE.map((s) => [
      s,
      { profiles: 0, changed: false, added: 0, removed: 0, modified: 0, detail: {} },
    ]),
  );
  let identicalToReal = 0;
  let profilesWithImplements = 0;
  const losses = new Counter();
  const cases = new Counter();

  for (const sd of sds) {
    const official = sd.snapshot?.element ?? [];
    const officialIds = official.map((e) => (e as { id?: string }).id ?? e.path);
    const officialIdSet = new Set(officialIds);
    const officialKeys = new Set(official.map(keyOf));
    let full: StructureDefinitionElement[] | undefined;

    for (const variant of variants) {
      const t = totals.get(variant.label) as VariantTotals;
      let got: Awaited<ReturnType<Instrumented>>;
      try {
        got = await instrumented(sd, { resolver }, new Set(variant.off));
      } catch {
        t.failed += 1;
        continue;
      }
      t.ok += 1;
      const ids = orderIds(got.elements);
      const idSet = new Set(ids);
      const missing = officialIds.filter((id) => !idSet.has(id)).length;
      const seen = new Set<string>();
      let extra = 0;
      for (const id of ids) {
        if (seen.has(id) || !officialIdSet.has(id)) extra += 1;
        seen.add(id);
      }
      t.missingIds += missing;
      t.extraIds += extra;
      if (missing === 0 && extra === 0) t.sameIdSet += 1;
      const keys = new Set(got.elements.map(keyOf));
      if (keys.size === officialKeys.size && [...officialKeys].every((k) => keys.has(k))) {
        t.sameKeySet += 1;
      }

      if (variant.off.length === 0) {
        full = got.elements;
        if (got.implementsLinks > 0) profilesWithImplements += 1;
        losses.startProfile();
        let folded: Node | undefined;
        for (const schema of got.schemas) {
          const next: Node = folded
            ? (mergeFHIRSchema(folded, schema, { unionArrays: true }) as Node)
            : schema;
          mergeLosses(folded, schema, next, losses);
          folded = next;
        }
        cases.startProfile();
        reverseCases(got.merged.elements, got.merged.excluded, cases);
        for (const step of AFTER_MERGE) {
          const stats = got.steps[step];
          if (!stats.changed) continue;
          const f = fires.get(step) as StepStats & { profiles: number; detail: Record<string, number> };
          f.profiles += 1;
          f.added += stats.added;
          f.removed += stats.removed;
          f.modified += stats.modified;
          for (const [k, n] of Object.entries(stats.detail ?? {})) f.detail[k] = (f.detail[k] ?? 0) + n;
        }
        const realOutput = await generateSnapshot(sd, { resolver });
        if (deepEqual(realOutput.snapshot?.element, got.elements)) identicalToReal += 1;
      } else if (full) {
        const differing = rowsDiffering(full, got.elements);
        t.rowsDifferFromFull += differing;
        if (differing > 0) t.profilesDifferFromFull += 1;
      }
    }
  }

  console.log(
    `\n=== ${name}: ${sds.length} profiles with a shipped snapshot; instrumented copy identical to generateSnapshot on ${identicalToReal}; profiles whose chain adds structuredefinition-implements links: ${profilesWithImplements}`,
  );
  console.log('  variant                                  generated sameKeySet sameIdSet missingIds extraIds | vs full pipeline: profiles changed, rows changed');
  for (const [label, t] of totals) {
    console.log(
      `  ${label.padEnd(40)} ${String(t.ok).padStart(9)} ${String(t.sameKeySet).padStart(10)} ${String(t.sameIdSet).padStart(9)} ${String(t.missingIds).padStart(10)} ${String(t.extraIds).padStart(8)} | ${t.profilesDifferFromFull}, ${t.rowsDifferFromFull}`,
    );
  }
  console.log('  step (after merge)             changes output on N profiles: rows added, removed, modified');
  for (const [step, f] of fires) {
    console.log(
      `  ${step.padEnd(30)} ${String(f.profiles).padStart(4)}: +${f.added} -${f.removed} ~${f.modified} ${Object.keys(f.detail).length > 0 ? JSON.stringify(f.detail) : ''}`,
    );
  }
  console.log('  what the merge itself drops (per fold step base <- overlay): profiles, occurrences');
  for (const row of losses.rows(MERGE_LOSSES)) {
    console.log(`  ${row.label.padEnd(70)} ${String(row.profiles).padStart(4)} ${String(row.hits).padStart(6)}`);
  }
  console.log('  special cases in the reverse converter hit by the merged schema: profiles, occurrences');
  for (const row of cases.rows(REVERSE_CASES)) {
    console.log(`  ${row.label.padEnd(70)} ${String(row.profiles).padStart(4)} ${String(row.hits).padStart(6)}`);
  }
  report[name] = {
    mergeLosses: losses.rows(MERGE_LOSSES),
    reverseCases: cases.rows(REVERSE_CASES),
    profiles: sds.length,
    identicalToReal,
    profilesWithImplements,
    variants: Object.fromEntries(totals),
    fires: Object.fromEntries(fires),
  };
}

const jsonIndex = Bun.argv.indexOf('--json');
if (jsonIndex >= 0) {
  await Bun.write(Bun.argv[jsonIndex + 1], JSON.stringify(report, null, 2));
  console.log(`\nJSON report: ${Bun.argv[jsonIndex + 1]}`);
}
