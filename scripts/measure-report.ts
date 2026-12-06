// Turns the JSON reports of measure-roundtrip / measure-snapshot / measure-snapshot-steps
// into the markdown tables of docs/converter-status.md. Usage:
//   bun run scripts/measure-roundtrip.ts      --json /tmp/rt.json
//   bun run scripts/measure-snapshot.ts       --json /tmp/snap.json
//   bun run scripts/measure-snapshot-steps.ts --json /tmp/steps.json
//   bun run scripts/measure-report.ts /tmp/rt.json /tmp/snap.json /tmp/steps.json
//
// Cause labels (one per differing row/field) are grouped into the categories below by
// the first matching pattern; anything unmatched is listed under "other".

// No imports here: mark the file as a module so top-level await typechecks.
export {};

type Row = { key: string; count: number };
type Report = Record<string, Record<string, any>>;
type Group = [label: string, pattern: RegExp];

const ROUNDTRIP_ROWS: Group[] = [
  ['R-E1 typed choice variant rows emitted next to `value[x]` (extra)', /^extra: typed choice variant/],
  ['R-E2 prohibited row (`max=0`) lost', /^lost: prohibited/],
  ['R-E3 extension-slot / slicing base row synthesized (extra)', /^extra: (extension slot|slicing) base row/],
  ['R-E4 `value[x]` declaration or type-slice row lost', /^lost: value\[x\]/],
  ['R-E5 primitive-type `.value` row lost (by design, DESIGN §3.5)', /^lost: primitive-type/],
  ['R-E6 row re-attached to another slice / emitted twice', /^(moved:|extra: duplicate)/],
  ['R-E7 cardinality-only row lost (`min`/`max` and nothing else)', /^lost: cardinality-only/],
  ['R-E8 root or intermediate parent row synthesized (extra)', /^extra: (root row|intermediate parent)/],
  ['R-E9 row with documentation only lost', /^lost: row with documentation only/],
  ['R-E10 same rows, different order: prohibited (`max=0`) row emitted at the end of its level', /^order only: a prohibited/],
  ['R-E11 same rows, different order: other', /^order only:/],
];

const ROUNDTRIP_FIELDS: Group[] = [
  ['R-F1 base definition: optional scalar `0..1` not restored', /cardinality \| (element|value\[x\]) row, base definition: 0\.\.1 -> \(none\)/],
  ['R-F2 reverse adds a `max` the source did not state (`1..` -> `1..1`)', /cardinality \| .*: (\d+)\.\. -> \1\.\.1$/],
  ['R-F3 reverse adds a `min` the source did not state (`..N` -> `0..N`)', /cardinality \| (element|slice|value\[x\]) row.*: \.\.(\S+) -> 0\.\.\2$/],
  ['R-F4 root row cardinality not stored (synthesized `0..*` / `0..1`)', /cardinality \| root row/],
  ['R-F5 explicit `0..1` / `..1` / `0..` restated by a profile is dropped', /cardinality \| .*profile: (0\.\.1|\.\.1|0\.\.|0\.\.\*|\.\.\*) -> (\(none\)|\.\.1)$/],
  ['R-F6 required array loses `min` (`1..` / `2..` -> `0..*`)', /cardinality \| .*: \d+\.\.\*? -> 0\.\.\*$/],
  ['R-F7 other cardinality change', /cardinality \|/],
  ['R-F8 root row fields not stored (`short`, `isModifier`, `mustSupport`, `binding`)', /\| (short|isModifier|isModifierReason|mustSupport|binding) (lost|changed) \| root row/],
  ['R-F9 `binding.description` / binding extensions dropped', /binding changed \|/],
  ['R-F10 binding on a `value[x]` declaration dropped', /binding lost \| value\[x\]/],
  ['R-F11 binding without `valueSet` dropped', /binding lost \|.*no valueSet/],
  ['R-F12 `type.targetProfile` order changed (sorted)', /type changed \| [^:]*: (_targetProfile lost; )?targetProfile\[\] order changed/],
  ['R-F13 `type.targetProfile` moved off the `value[x]` row', /type changed \| value\[x\] row: .*targetProfile lost/],
  ['R-F14 `type.profile` dropped (non-Extension types)', /type changed \|.*profile lost/],
  ['R-F15 `type.extension` / `aggregation` / `_targetProfile` dropped', /type changed \|/],
  ['R-F16 `type` added by the reverse (inferred from pattern / sliced element)', /type added \|/],
  ['R-F17 `type` lost', /type lost \|/],
  ['R-F18 constraint `xpath` / `source` / `requirements` / extension dropped', /constraint changed \|/],
  ['R-F19 slicing: `description` dropped, empty `slicing: {}` added, type slicing lost', /slicing (lost|added|changed) \|/],
  ['R-F20 `mustSupport: false` / `isModifier: false` dropped', /(mustSupport|isModifier|isSummary) lost \| .*false -> \(absent\)/],
  ['R-F21 `mustSupport: true` lost', /mustSupport lost \|/],
  ['R-F22 `patternUri` added on an extension slice row (from `match.url`)', /pattern\[x\] added \| slice row/],
  ['R-F23 `short` lost on a non-root row', /short (lost|changed) \|/],
];

const SNAPSHOT_ROWS: Group[] = [
  ['S-E1 rows under a slice not materialized (`component:systolic.code`)', /^missing: row exists once by path/],
  ['S-E2 rows emitted after a slice get attributed to it (order)', /^(extra: row belongs to a slice|missing: row exists by path\|sliceName under another id)/],
  ['S-E3 datatype children not expanded', /^missing: (child of a present parent|inherited (id|extension) child)/],
  ['S-E4 children expanded that the official snapshot does not expand', /^extra: child expanded/],
  ['S-E5 slice row / whole subtree missing', /^missing: (slice row|whole subtree|value\[x\] type-slice)/],
];

const SNAPSHOT_FIELDS: Group[] = [
  ['S-F1 inherited constraints absent (`ele-1`, `ext-1`, `dom-*`)', /constraint lost \||constraint changed \|.*\[\] item lost/],
  ['S-F2 constraint `xpath` / `source` dropped', /constraint changed \|/],
  ['S-F3 row has no cardinality (`0..1` scalar left sparse)', /cardinality \| .*: (0\.\.1|0\.\.\*|1\.\.1|0\.\.0|1\.\.\*) -> \(none\)/],
  ['S-F4 other cardinality difference', /cardinality \|/],
  ['S-F5 `binding.description` / binding extensions dropped', /binding changed \|/],
  ['S-F6 binding absent', /binding lost \|/],
  ['S-F7 FHIRPath `System.*` type code replaced by the FHIR type', /type changed \|.*System\.\*/],
  ['S-F8 `type.targetProfile` order / `type.profile` / type extensions', /type changed \|/],
  ['S-F9 `type` absent', /type lost \|/],
  ['S-F10 `slicing` added on `extension` rows the official leaves unsliced', /slicing added \|/],
  ['S-F11 `slicing` absent or its `discriminator` / `rules` / `description` dropped', /slicing (lost|changed) \|/],
  ['S-F12 `short` absent or different', /short (lost|changed|added) \|/],
  ['S-F13 `mustSupport` absent', /mustSupport lost \|/],
  ['S-F14 `contentReference` written as `#X.y` instead of the absolute form', /contentReference/],
  ['S-F15 `representation` / `orderMeaning` / `maxLength` / `meaningWhenMissing` dropped', /(representation|orderMeaning|maxLength|meaningWhenMissing|minValue\[x\]|maxValue\[x\]|defaultValue\[x\]) (lost|changed)/],
  ['S-F16 `pattern[x]` / `fixed[x]` differs', /(pattern|fixed)\[x\] (lost|added|changed)/],
];

function table(
  title: string,
  report: Report,
  keys: string[],
  section: string,
  groups: Group[],
  filter: (key: string) => boolean,
  limit = 12,
): void {
  const names = keys.map((k) => k.split(' ')[0].replace('hl7.fhir.', ''));
  const totals = new Map<string, number[]>();
  const other = new Map<string, number[]>();
  keys.forEach((key, column) => {
    for (const row of (report[key]?.[section] ?? []) as Row[]) {
      if (!filter(row.key)) continue;
      const group = groups.find(([, pattern]) => pattern.test(row.key));
      const target = group ? totals : other;
      const label = group ? group[0] : row.key;
      const counts = target.get(label) ?? keys.map(() => 0);
      counts[column] += row.count;
      target.set(label, counts);
    }
  });
  const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);
  console.log(`\n### ${title}\n`);
  console.log(`| category | ${names.join(' | ')} | total |`);
  console.log(`| --- | ${names.map(() => '---:').join(' | ')} | ---: |`);
  for (const [label] of groups) {
    const counts = totals.get(label);
    if (counts) console.log(`| ${label} | ${counts.join(' | ')} | ${sum(counts)} |`);
  }
  const rest = [...other.entries()].sort((a, b) => sum(b[1]) - sum(a[1]));
  const clean = (label: string) => label.replace(/\|/g, '/');
  if (groups.length === 0) {
    for (const [label, counts] of rest.slice(0, limit)) {
      console.log(`| ${clean(label)} | ${counts.join(' | ')} | ${sum(counts)} |`);
    }
    if (rest.length > limit) console.log(`| … ${rest.length - limit} more labels | | |`);
    return;
  }
  if (rest.length > 0) {
    const all = keys.map((_, i) => rest.reduce((n, [, c]) => n + c[i], 0));
    console.log(`| other (${rest.length} labels) | ${all.join(' | ')} | ${sum(all)} |`);
    for (const [label, counts] of rest.slice(0, limit)) {
      console.log(`|   · ${clean(label)} | ${counts.join(' | ')} | ${sum(counts)} |`);
    }
  }
}

// Metrics as rows, packages as columns.
function totalsTable(
  title: string,
  report: Report,
  keys: string[],
  metrics: Array<[field: string, label: string]>,
): void {
  const names = keys.map((k) => k.split(' ')[0].replace('hl7.fhir.', ''));
  console.log(`\n### ${title}\n`);
  console.log(`| metric | ${names.join(' | ')} | total |`);
  console.log(`| --- | ${names.map(() => '---:').join(' | ')} | ---: |`);
  for (const [field, label] of metrics) {
    const values: number[] = keys.map((k) => report[k].totals[field]);
    const total = values.reduce((x, y) => x + y, 0);
    console.log(`| ${label} | ${values.join(' | ')} | ${total} |`);
  }
}

const ROUNDTRIP_METRICS: Array<[string, string]> = [
  ['sds', 'SDs with a differential'],
  ['failed', 'SDs where translate or the reverse threw'],
  ['sourceElements', 'source differential rows'],
  ['outputElements', 'rows after the roundtrip'],
  ['matchedElements', 'source rows found again (same slice-aware id)'],
  ['lostElements', 'source rows lost'],
  ['movedElements', 'source rows re-attached to another slice'],
  ['extraElements', 'output rows the source does not have'],
  ['sameElementSet', 'SDs with the same row set'],
  ['sameElementSetAndOrder', 'SDs with the same row set in the same order'],
  ['sameSemanticFields', 'SDs with the same row set and no semantic field difference'],
  ['sameAllFields', 'SDs identical (rows, order, every field)'],
  ['schemaFixpoint', 'SDs where SD -> FS -> SD -> FS gives the same FHIRSchema'],
  ['matchedElementsWithSemanticDiff', 'matched rows with at least one semantic field difference'],
  ['semanticFieldDiffs', 'semantic field differences on matched rows'],
  ['docFieldDiffs', 'documentation field differences on matched rows'],
];

const SNAPSHOT_METRICS: Array<[string, string]> = [
  ['profiles', 'SDs with a shipped snapshot'],
  ['generated', 'snapshots generated'],
  ['failed', 'generateSnapshot threw'],
  ['officialElements', 'rows in the shipped snapshots (generated SDs only)'],
  ['generatedElements', 'rows generated'],
  ['sameKeySet', 'SDs with the same set of `path|sliceName` keys'],
  ['sameRowCounts', 'SDs with the same number of rows per `path|sliceName`'],
  ['rowsAbsent', 'shipped rows with no generated row (by count per key)'],
  ['rowsOnlyGenerated', 'generated rows with no shipped row (by count per key)'],
  ['sameIdSet', 'SDs with the same set of slice-aware ids'],
  ['missingIds', 'shipped ids missing from the generated list'],
  ['extraIds', 'generated ids not in the shipped snapshot'],
  ['sameIdOrder', 'SDs with the same ids in the same order'],
  ['matchedIds', 'rows matched by id'],
  ['matchedRowsWithSemanticDiff', 'matched rows with at least one semantic field difference'],
  ['semanticFieldDiffs', 'semantic field differences on matched rows'],
  ['profilesSameSemanticFields', 'SDs with the same ids and no semantic field difference'],
  ['docFieldDiffs', 'bookkeeping + documentation field differences on matched rows'],
  ['generatedRowsWithoutCardinality', 'generated rows without `min` or `max`'],
  ['shippedIdsEqualOrderIds', 'shipped rows whose `id` equals the id derived from row order (method check)'],
  ['outputChangesWithoutShippedSnapshots', 'SDs whose output changes when every shipped `snapshot` is removed from the input and the chain (default mode only)'],
];

const [roundtripPath, snapshotPath, stepsPath] = Bun.argv.slice(2);
const semantic = (key: string) => key.startsWith('semantic');

if (roundtripPath) {
  const report: Report = JSON.parse(await Bun.file(roundtripPath).text());
  const defaults = Object.keys(report).filter((k) => k.endsWith('[default]'));
  const preserved = Object.keys(report).filter((k) => k.endsWith('[preserveSource]'));
  totalsTable('Roundtrip totals (default translate)', report, defaults, ROUNDTRIP_METRICS);
  totalsTable('Roundtrip totals (preserveSource)', report, preserved, ROUNDTRIP_METRICS);
  table('Roundtrip: element rows lost / extra, by cause', report, defaults, 'elementCauses', ROUNDTRIP_ROWS, () => true);
  table('Roundtrip: semantic field differences on matched rows, by cause', report, defaults, 'fieldCauses', ROUNDTRIP_FIELDS, semantic);
  table('Roundtrip: documentation fields dropped (default translate)', report, defaults, 'fieldKinds', [], (k) => k.startsWith('doc'));
  table('Roundtrip: documentation fields still differing with preserveSource', report, preserved, 'fieldKinds', [], (k) => k.startsWith('doc'));
  table('Schema fixpoint failures: FHIRSchema keys that differ after SD -> FS -> SD -> FS (number of SDs)', report, defaults, 'fixpointCauses', [], () => true, 30);
  const checks = Object.keys(report).filter((k) => k.endsWith('[checks]'));
  table('translate() output checks', report, checks, 'checks', [], () => true, 30);
}

if (snapshotPath) {
  const report: Report = JSON.parse(await Bun.file(snapshotPath).text());
  const defaults = Object.keys(report).filter((k) => k.endsWith('[default]'));
  const preserved = Object.keys(report).filter((k) => k.endsWith('[preserveSource]'));
  totalsTable('Snapshot totals (default)', report, defaults, SNAPSHOT_METRICS);
  totalsTable('Snapshot totals (preserveSource)', report, preserved, SNAPSHOT_METRICS);
  table('Snapshot: rows missing / extra by slice-aware id, by cause', report, defaults, 'elementCauses', SNAPSHOT_ROWS, () => true);
  table('Snapshot: semantic field differences on rows matched by id, by cause', report, defaults, 'fieldCauses', SNAPSHOT_FIELDS, semantic);
  table('Snapshot: constraint keys on the official row that the generated row lacks', report, defaults, 'missingConstraintKeys', [], () => true, 14);
  table('Snapshot: constraint keys on the generated row that the official row lacks', report, defaults, 'extraConstraintKeys', [], () => true, 14);
  table('Snapshot: bookkeeping + documentation fields, default mode', report, defaults, 'fieldCauses', [
    ['`base` absent', /bookkeeping \| base lost/],
    ['`isModifier` absent', /bookkeeping \| isModifier lost/],
    ['`isSummary` absent', /bookkeeping \| isSummary lost/],
    ['documentation fields absent (`id`, `definition`, `comment`, `mapping`, …)', /^doc \|/],
  ], (k) => !semantic(k));
  table('Snapshot: bookkeeping + documentation fields, preserveSource', report, preserved, 'fieldCauses', [
    ['`base` absent or different', /bookkeeping \| base/],
    ['`isModifier` absent or different', /bookkeeping \| isModifier/],
    ['`isSummary` absent or different', /bookkeeping \| isSummary/],
    ['`id` differs (slice-aware id not synthesized for rows under a slice)', /^doc \| id/],
    ['`definition` / `comment` / `requirements` / `alias`', /^doc \| (definition|comment|requirements|alias)/],
    ['`mapping`', /^doc \| mapping/],
    ['`extension` / `condition` / `example`', /^doc \| (extension|condition|example)/],
  ], (k) => !semantic(k));
}

if (stepsPath) {
  const report: Report = JSON.parse(await Bun.file(stepsPath).text());
  const names = Object.keys(report);
  const head = names.map((n) => n.replace('hl7.fhir.', ''));
  console.log('\n### Snapshot steps: profiles measured\n');
  console.log(`| | ${head.join(' | ')} |`);
  console.log(`| --- | ${head.map(() => '---:').join(' | ')} |`);
  console.log(`| profiles with a shipped snapshot | ${names.map((n) => report[n].profiles).join(' | ')} |`);
  console.log(`| instrumented copy identical to generateSnapshot | ${names.map((n) => report[n].identicalToReal).join(' | ')} |`);
  console.log(`| chain extended by structuredefinition-implements | ${names.map((n) => report[n].profilesWithImplements).join(' | ')} |`);

  console.log('\n### Steps after the merge: profiles where the step changes the row list (rows added / removed / modified)\n');
  console.log(`| step | ${head.join(' | ')} |`);
  console.log(`| --- | ${head.map(() => '---:').join(' | ')} |`);
  for (const step of Object.keys(report[names[0]].fires)) {
    const cells = names.map((n) => {
      const f = report[n].fires[step];
      return `${f.profiles} (+${f.added} −${f.removed} ~${f.modified})`;
    });
    console.log(`| ${step} | ${cells.join(' | ')} |`);
    for (const detail of Object.keys(report[names[0]].fires[step].detail ?? {})) {
      const counts = names.map((n) => report[n].fires[step].detail?.[detail] ?? 0);
      console.log(`|   · ${detail} | ${counts.join(' | ')} |`);
    }
  }

  console.log('\n### Ablation: result against the shipped snapshot with one step switched off (sameKeySet / sameIdSet / missingIds / extraIds; profiles whose output changes)\n');
  console.log(`| variant | ${head.join(' | ')} |`);
  console.log(`| --- | ${head.map(() => '---:').join(' | ')} |`);
  for (const variant of Object.keys(report[names[0]].variants)) {
    const cells = names.map((n) => {
      const t = report[n].variants[variant];
      return `${t.sameKeySet} / ${t.sameIdSet} / ${t.missingIds} / ${t.extraIds}; ${t.profilesDifferFromFull}`;
    });
    console.log(`| ${variant} | ${cells.join(' | ')} |`);
  }

  for (const [section, title] of [
    ['mergeLosses', 'What mergeFHIRSchema drops while folding the chain (profiles / occurrences)'],
    ['reverseCases', 'Special cases in toStructureDefinition hit by the merged schema (profiles / occurrences)'],
  ]) {
    console.log(`\n### ${title}\n`);
    console.log(`| case | ${head.join(' | ')} |`);
    console.log(`| --- | ${head.map(() => '---:').join(' | ')} |`);
    (report[names[0]][section] as Array<{ label: string }>).forEach((row, i) => {
      const cells = names.map((n) => `${report[n][section][i].profiles} / ${report[n][section][i].hits}`);
      console.log(`| ${row.label} | ${cells.join(' | ')} |`);
    });
  }
}
