# Converter and snapshot status

Measured state of `StructureDefinition -> FHIRSchema -> StructureDefinition` and of
`generateSnapshot`. Every number below is produced by a script in `scripts/`; nothing
here is estimated. Sections marked **not measured** say so.

- Baseline commit: `7cb8141` (`CONVERTER_VERSION = 1`). No converter code was changed
  for this baseline. On it `bunx tsc --noEmit` exits 0 and `bun run test` reports
  870 pass / 114 skip / 0 fail.
- Later sections of this file ("After", "Open questions") are added by the tasks that
  change the converter; the baseline tables stay as the "before" numbers.
- **The current state, as one table by cause, is [discrepancies.md](discrepancies.md)** —
  rewritten by `bun run discrepancies`, with the counts of the previous run next to the
  new ones. This file is where each cause is explained.
- **The file is a log, oldest first.** For the current state read §10.3 (totals at
  `CONVERTER_VERSION = 7`), §11–§14 (the changes of versions 8 to 11), §15 (the type as a
  base, in the snapshot generator), §16 (modes `minimal` / `all`, the whole binding —
  version 12; it also says what `SD → schema → SD` still loses), §17 (one binding shape
  for every FHIR version, `fhirVersion` on the way back — version 13), §18 (the root
  row — version 14), §19 (system types — version 15), §20 (the order of
  reference targets — version 16), §21 (reference targets as objects, the marks of a type
  entry — version 17), §22 (a choice row and a row of its variant — version 18), §23 (a slice
  name stops at the first step that differs — version 19), §24 (the STU3 shape of an
  element — version 20), §25 (a restated `contentReference` leads to the type — version 21), §10.4 (what is still wrong). `preserveSource` in the sections above is the old name of mode `all`
  and §10.5 (open questions). §2–§5 describe the converter as it was before any of the
  changes.

## 1. How it is measured

```
bun run scripts/measure-roundtrip.ts      --json /tmp/rt.json     [--samples] [--only <pkg>]
bun run scripts/measure-snapshot.ts       --json /tmp/snap.json   [--samples] [--only <pkg>]
bun run scripts/measure-snapshot-steps.ts --json /tmp/steps.json
bun run scripts/measure-report.ts /tmp/rt.json /tmp/snap.json /tmp/steps.json   # the tables below
```

`--samples` prints up to three example elements per cause. The three measuring runs take
about 11 seconds together (0.8 s + 2.0 s + 8.2 s on the machine they were run on).

**Packages.** Read from `.cache/ig-packages/*.ndjson.gz` (the cache
`test/integration/ig-snapshot-packages.test.ts` and `scripts/compare-*.ts` already use):

| target | base chains resolve into |
| --- | --- |
| hl7.fhir.r4.core 4.0.1 | itself |
| hl7.fhir.us.core 8.0.0-ballot | r4.core, uv.sdc 3.0.0 |
| hl7.fhir.us.core 6.1.0 | r4.core, uv.sdc 3.0.0 |
| hl7.fhir.us.mcode 4.0.0 | r4.core, us.core 6.1.0, uv.genomics-reporting 2.0.0, uv.extensions.r4 5.2.0 |
| hl7.fhir.us.davinci-hrex 1.1.0 | r4.core, us.core 8.0.0-ballot, uv.sdc 3.0.0, r5.core 5.0.0 |
| hl7.fhir.us.davinci-cdex 2.1.0 | r4.core, us.core 8.0.0-ballot, us.core 7.0.0 (a base is pinned to it), davinci-hrex, uv.sdc, r5.core |

Checked that the cache is the published content: for `hl7.fhir.r4.core#4.0.1` in
`~/.fhir/packages`, 655 of 658 StructureDefinition files have an identical
`differential` + `snapshot` in the cache (JSON compared after sorting keys) (the 3 others — `structuredefinition-xml-type`,
`-json-type`, `-rdf-type` — are not in the cache); `hl7.fhir.us.core#6.1.0`: 59 of 59;
`.cache/fhir-packages/hl7.fhir.us.core@8.0.0-ballot.tgz`: 67 of 67.
R4B, R5 and R6 core are **not measured** by these scripts (only by the integration test,
which passes its thresholds).

**Element identity.** A row is identified by its slice-aware id
(`Observation.component:systolic.code`), not by `path|sliceName`: the latter is the same
string for `component:systolic.code`, `component:diastolic.code` and `component.code`.
Converter output carries no `id`, so the id is derived from row order — a row with a
`sliceName` opens that slice at its path, and the rows under that path belong to it until
a sibling row replaces it. This is how a consumer reads an element list. Method check: on
the shipped content the derived id equals `ElementDefinition.id` for all 9588
differential rows and all 23120 snapshot rows (tables below, "method check" lines).

**Field groups.**
- *documentation*: `id`, `definition`, `comment`, `requirements`, `alias`, `mapping`,
  `example`, `condition`, `extension` — dropped by `translate` by design, kept only under
  `preserveSource`.
- *snapshot bookkeeping* (snapshot only): `base`, `isModifier`, `isSummary`.
- *semantic*: everything else (`min`, `max`, `type`, `binding`, `constraint`, `slicing`,
  `fixed[x]`, `pattern[x]`, `mustSupport`, `short`, `contentReference`, …).
  `fixed[x]`/`pattern[x]`/`defaultValue[x]`/`minValue[x]`/`maxValue[x]` are one logical
  field each; `min` + `max` are counted as two field differences in the totals and as one
  "cardinality" cause per row in the cause tables.

**Existing scripts** (all three run):

| script | result on this commit | note |
| --- | --- | --- |
| `scripts/compare-uscore-snapshots.ts` | 67 profiles, 67 generated, 67 exact key-set, avg 1.75 element mismatches per profile | downloads 3 packages from fs.get-ig.org into `/tmp/uscore-snapshot-compare` on first run |
| `scripts/compare-ig-snapshots.ts --target hl7.fhir.r4.core@4.0.1 --tmp .cache/ig-packages` | 653 profiles, 649 generated, 4 failed, 624 exact key-set | offline when `--tmp` points at the cache; writes its report into that directory |
| `scripts/field-fidelity-compare.ts` | 786 profiles (r4 + sdc + us-core 8), 18326 official / 17664 generated rows, 17653 matched keys | hard-coded absolute cache path |
| `bun test ./test/integration/ig-snapshot-packages.test.ts` | 5 pass | |

All of them identify a row by `path|sliceName`. The "exact key-set" figures of the first
two (67 and 624) agree with the "same set of `path|sliceName` keys" line in §3.1; the
slice-aware lines below that line are new in this measurement.

## 2. Roundtrip: SD.differential -> translate -> toStructureDefinition

`toStructureDefinition(translate(sd))` with default options, compared with
`sd.differential.element`.

### 2.1 Totals

| metric | r4.core@4.0.1 | us.core@8.0.0-ballot | us.core@6.1.0 | us.mcode@4.0.0 | us.davinci-hrex@1.1.0 | us.davinci-cdex@2.1.0 | total |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| SDs with a differential | 651 | 67 | 59 | 53 | 14 | 8 | 852 |
| SDs where translate or the reverse threw | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| source differential rows | 7420 | 733 | 593 | 501 | 148 | 193 | 9588 |
| rows after the roundtrip | 8348 | 929 | 750 | 476 | 151 | 225 | 10879 |
| source rows found again (same slice-aware id) | 7234 | 715 | 581 | 448 | 134 | 190 | 9302 |
| source rows lost | 185 | 9 | 5 | 52 | 14 | 2 | 267 |
| source rows re-attached to another slice | 1 | 9 | 7 | 1 | 0 | 1 | 19 |
| output rows the source does not have | 1113 | 205 | 162 | 27 | 17 | 34 | 1558 |
| SDs with the same row set | 415 | 34 | 33 | 24 | 5 | 3 | 514 |
| SDs with the same row set in the same order | 130 | 31 | 32 | 13 | 4 | 3 | 213 |
| SDs with the same row set and no semantic field difference | 1 | 0 | 0 | 0 | 0 | 0 | 1 |
| SDs identical (rows, order, every field) | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| SDs where SD -> FS -> SD -> FS gives the same FHIRSchema | 435 | 31 | 30 | 26 | 4 | 2 | 528 |
| matched rows with at least one semantic field difference | 4843 | 344 | 275 | 185 | 81 | 98 | 5826 |
| semantic field differences on matched rows | 8578 | 540 | 443 | 327 | 113 | 117 | 10118 |
| documentation field differences on matched rows | 19844 | 1043 | 1355 | 575 | 183 | 270 | 23270 |

No StructureDefinition roundtrips to an identical differential; one (of 852) has the
same rows and no semantic field difference. 9302 of 9588 source rows (97.0%) are found
again; 5826 of those (62.6%) differ in at least one semantic field.

With `preserveSource` the same run changes only in these lines. The sidecar restores
most documentation. The 513 additional extra rows are all typed choice variant rows
(R-E1 goes from 1457 to 1970): a variant that carries only documentation now counts as
"has fields" and is emitted.

| metric | r4.core@4.0.1 | us.core@8.0.0-ballot | us.core@6.1.0 | us.mcode@4.0.0 | us.davinci-hrex@1.1.0 | us.davinci-cdex@2.1.0 | total |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| rows after the roundtrip | 8783 | 948 | 764 | 518 | 152 | 227 | 11392 |
| output rows the source does not have | 1548 | 224 | 176 | 69 | 18 | 36 | 2071 |
| SDs with the same row set | 132 | 25 | 26 | 2 | 4 | 3 | 192 |
| SDs with the same row set in the same order | 129 | 25 | 26 | 2 | 4 | 3 | 189 |
| SDs where SD -> FS -> SD -> FS gives the same FHIRSchema | 429 | 31 | 30 | 23 | 4 | 2 | 519 |
| documentation field differences on matched rows | 2268 | 116 | 191 | 93 | 32 | 12 | 2712 |

### 2.2 Rows lost or added, by cause

| category | r4.core@4.0.1 | us.core@8.0.0-ballot | us.core@6.1.0 | us.mcode@4.0.0 | us.davinci-hrex@1.1.0 | us.davinci-cdex@2.1.0 | total |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| R-E1 typed choice variant rows emitted next to `value[x]` (extra) | 1059 | 193 | 156 | 15 | 6 | 28 | 1457 |
| R-E2 prohibited row (`max=0`) lost | 136 | 5 | 3 | 5 | 0 | 0 | 149 |
| R-E3 extension-slot / slicing base row synthesized (extra) | 51 | 9 | 5 | 4 | 0 | 4 | 73 |
| R-E4 `value[x]` declaration or type-slice row lost | 14 | 3 | 1 | 41 | 3 | 0 | 62 |
| R-E5 primitive-type `.value` row lost (by design, DESIGN §3.5) | 20 | 0 | 0 | 0 | 0 | 0 | 20 |
| R-E6 row re-attached to another slice / emitted twice | 1 | 10 | 7 | 1 | 0 | 3 | 22 |
| R-E7 cardinality-only row lost (`min`/`max` and nothing else) | 6 | 0 | 0 | 5 | 4 | 2 | 17 |
| R-E8 root or intermediate parent row synthesized (extra) | 0 | 2 | 1 | 8 | 4 | 0 | 15 |
| R-E9 row with documentation only lost | 1 | 1 | 1 | 1 | 0 | 0 | 4 |
| R-E10 same rows, different order: prohibited (`max=0`) row emitted at the end of its level | 285 | 3 | 1 | 11 | 1 | 0 | 301 |
| other (9 labels) | 11 | 0 | 0 | 0 | 14 | 0 | 25 |
|   · extra: element row inside a slice | 0 | 0 | 0 | 0 | 7 | 0 | 7 |
|   · lost: slice row inside a slice (with children; fields: isModifier,max,min,short,type) | 4 | 0 | 0 | 0 | 0 | 0 | 4 |
|   · lost: element row inside a slice (fields: fixed[x],type) | 4 | 0 | 0 | 0 | 0 | 0 | 4 |
|   · extra: value[x] declaration row synthesized | 3 | 0 | 0 | 0 | 0 | 0 | 3 |
|   · lost: element row (fields: max,min,short,type) | 0 | 0 | 0 | 0 | 3 | 0 | 3 |
|   · lost: element row inside a slice (fields: min,mustSupport,pattern[x]) | 0 | 0 | 0 | 0 | 1 | 0 | 1 |
|   · lost: element row inside a slice (fields: min,mustSupport) | 0 | 0 | 0 | 0 | 1 | 0 | 1 |
|   · lost: root row | 0 | 0 | 0 | 0 | 1 | 0 | 1 |
|   · lost: element row (fields: binding,max,min,short,type) | 0 | 0 | 0 | 0 | 1 | 0 | 1 |

What each category is, with one measured example:

- **R-E1** — the reverse emits one row per typed variant besides the `value[x]` row
  (`emitChoiceVariants` defaults to `'all'`): source `Immunization.occurrence[x]` comes
  back as `occurrence[x]` + `occurrenceDateTime` + `occurrenceString`.
- **R-E2** — `max = 0` rows disappear. Two different places: (a) a prohibited `value[x]`
  (`Extension.value[x] 0..0`, 49 rows, plus 1 inside a slice) — `translate` emits nothing
  for it (checked on a synthetic SD: the schema has neither `excluded` nor the element);
  (b) a prohibited child inside a slice (`Extension.extension:substance.extension 0..0`,
  98 rows) — the schema has `excluded: ["extension"]` on the slice, the reverse does not
  emit it. The remaining 1 is `xhtml.extension` (a primitive type, see R-E5).
- **R-E3** — the reverse adds an `extension` (or sliced element) base row that the source
  differential does not have. Across all output rows, 86 carry an empty `slicing: {}`
  (§2.5).
- **R-E4** — `value[x]` rows that only carry `mustSupport` / `binding` / `short`, and
  `value[x]:valueX` type-slice rows, are not re-emitted (mCODE: 41).
- **R-E5** — `string.value` etc. Primitive types translate to a header-only schema
  (DESIGN §3.5), so the row cannot come back. By design.
- **R-E6** — rows change owner: `Provenance.agent.type` (declared before the slices) comes
  back after `agent:ProvenanceTransmitter` and therefore reads as that slice's child.
- **R-E7** — a row that only states cardinality (`GuidanceResponse.identifier 1..1`):
  the name is in `required[]`, the element node is empty, the reverse emits no row.
- **R-E10** — same rows, other order: prohibited rows are appended at the end of their
  level (`Extension.extension 0..0` moves from position 1 to the end).

### 2.3 Semantic field differences on matched rows, by cause

| category | r4.core@4.0.1 | us.core@8.0.0-ballot | us.core@6.1.0 | us.mcode@4.0.0 | us.davinci-hrex@1.1.0 | us.davinci-cdex@2.1.0 | total |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| R-F1 base definition: optional scalar `0..1` not restored | 2520 | 0 | 0 | 0 | 0 | 0 | 2520 |
| R-F2 reverse adds a `max` the source did not state (`1..` -> `1..1`) | 453 | 76 | 66 | 27 | 35 | 51 | 708 |
| R-F3 reverse adds a `min` the source did not state (`..N` -> `0..N`) | 358 | 8 | 6 | 12 | 9 | 0 | 393 |
| R-F4 root row cardinality not stored (synthesized `0..*` / `0..1`) | 163 | 57 | 51 | 49 | 10 | 8 | 338 |
| R-F5 explicit `0..1` / `..1` / `0..` restated by a profile is dropped | 98 | 41 | 36 | 6 | 11 | 5 | 197 |
| R-F6 required array loses `min` (`1..` / `2..` -> `0..*`) | 0 | 4 | 3 | 2 | 0 | 0 | 9 |
| R-F7 other cardinality change | 0 | 1 | 1 | 16 | 2 | 6 | 26 |
| R-F8 root row fields not stored (`short`, `isModifier`, `mustSupport`, `binding`) | 686 | 69 | 62 | 15 | 3 | 1 | 836 |
| R-F9 `binding.description` / binding extensions dropped | 958 | 46 | 40 | 5 | 2 | 1 | 1052 |
| R-F10 binding on a `value[x]` declaration dropped | 135 | 19 | 16 | 15 | 0 | 5 | 190 |
| R-F11 binding without `valueSet` dropped | 20 | 2 | 2 | 0 | 0 | 0 | 24 |
| R-F12 `type.targetProfile` order changed (sorted) | 195 | 50 | 15 | 7 | 4 | 0 | 271 |
| R-F13 `type.targetProfile` moved off the `value[x]` row | 161 | 4 | 3 | 4 | 1 | 4 | 177 |
| R-F14 `type.profile` dropped (non-Extension types) | 61 | 2 | 0 | 3 | 4 | 5 | 75 |
| R-F15 `type.extension` / `aggregation` / `_targetProfile` dropped | 12 | 31 | 28 | 16 | 0 | 3 | 90 |
| R-F16 `type` added by the reverse (inferred from pattern / sliced element) | 3 | 31 | 25 | 45 | 15 | 16 | 135 |
| R-F17 `type` lost | 19 | 0 | 0 | 0 | 0 | 0 | 19 |
| R-F18 constraint `xpath` / `source` / `requirements` / extension dropped | 132 | 18 | 17 | 7 | 3 | 0 | 177 |
| R-F19 slicing: `description` dropped, empty `slicing: {}` added, type slicing lost | 5 | 2 | 1 | 20 | 3 | 1 | 32 |
| R-F20 `mustSupport: false` / `isModifier: false` dropped | 4 | 0 | 0 | 0 | 0 | 0 | 4 |
| R-F21 `mustSupport: true` lost | 0 | 0 | 0 | 10 | 0 | 0 | 10 |
| R-F22 `patternUri` added on an extension slice row (from `match.url`) | 0 | 11 | 8 | 0 | 0 | 0 | 19 |
| R-F23 `short` lost on a non-root row | 2 | 0 | 0 | 0 | 0 | 1 | 3 |
| other (1 labels) | 0 | 0 | 0 | 1 | 0 | 0 | 1 |
|   · semantic / pattern[x] lost / value[x] row | 0 | 0 | 0 | 1 | 0 | 0 | 1 |

- **R-F1** — base definitions state `0..1` on every optional scalar; FHIRSchema keeps no
  cardinality for a scalar, and the reverse emits none. The schema's own meaning is
  unchanged (no `array`, not in `required` = optional scalar, DESIGN §3.4); the SD text
  is not restored.
- **R-F2** — the source states only `min: 1`; the reverse writes `1..1`. A separate check
  (§2.5) takes every non-root row where the source has no `max` and the output has
  `max: "1"` and looks up the inherited max in the shipped snapshot of the same SD: in
  638 cases it is `1` (same meaning), in **49 cases it is `*` or greater than 1** — the
  roundtrip narrows an inherited array to one item (`DocumentReference.category 1..` ->
  `1..1` in US Core), in 19 cases there is no shipped row to compare with.
- **R-F3** — source `max: "0"` without `min`; the reverse writes `0..0`. Same meaning.
- **R-F4 / R-F8** — nothing on the root row survives except constraints: cardinality,
  `short`, `isModifier`, `mustSupport`, `binding` are not in the IR; the reverse
  synthesizes `0..*` (`0..1` for extensions).
- **R-F5** — a profile restates `0..1` or `..1` on an element; nothing is kept. When the
  base element is an array (`Coverage.payor ..1`) this is a lost narrowing; the snapshot
  path keeps it through `explicitMaxCardinality`, plain `translate` does not.
- **R-F6** — a required array loses `min`. All 9 rows are `Extension.extension` in
  complex extensions: `1..` (US Core race, ethnicity, tribal-affiliation; two mCODE
  radiotherapy extensions) and `2..` (US Core medication-adherence) come back as `0..*`,
  because the extension slot base row is always written as `0..* Extension`.
- **R-F9 – R-F11** — bindings: `description` and binding extensions are dropped
  (extensions lost on matched rows: `isCommonBinding` 161, `bindingName` 160 — all 160 on
  rows whose whole binding is dropped —, `maxValueSet` 32, `additional-binding` 7,
  `minValueSet` 5); a binding declared on a `value[x]` row is dropped
  (`us-core-birthsex Extension.value[x]`: required binding in, no binding on `valueCode`
  out); a binding without `valueSet` is dropped.
- **R-F12 / R-F13** — `targetProfile` is sorted, and on a `value[x]` row it moves to the
  typed variant row.
- **R-F14** — `type.profile` on a non-Extension type is dropped by `translate`
  (`Quantity` + `SimpleQuantity`; `Bundle.entry.resource` typed `Patient` with an mCODE
  profile). Checked on a synthetic SD: the schema keeps only `type: "HumanName"`.
- **R-F15** — `type.extension` (in the sources: `elementdefinition-type-must-support`
  106, `structuredefinition-hierarchy` 8), `aggregation`, `_targetProfile` are dropped.
- **R-F16** — the reverse writes a `type` the source did not state (slice rows get the
  sliced element's type; rows with a pattern get the pattern's type).
- **R-F18** — constraint `xpath`, `source`, `requirements`, extensions are dropped.
- **R-F19 / R-F22** — slicing `description` dropped; `slicing: {}` added; type slicing on
  `value[x]` not restored; `patternUri` invented on extension slice rows.

Documentation fields, default translate (dropped by design):

| category | r4.core@4.0.1 | us.core@8.0.0-ballot | us.core@6.1.0 | us.mcode@4.0.0 | us.davinci-hrex@1.1.0 | us.davinci-cdex@2.1.0 | total |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| doc lost: id | 7234 | 715 | 581 | 448 | 134 | 190 | 9302 |
| doc lost: definition | 5586 | 55 | 90 | 121 | 8 | 38 | 5898 |
| doc lost: mapping | 2858 | 119 | 120 | 0 | 0 | 0 | 3097 |
| doc lost: comment | 2102 | 43 | 78 | 6 | 25 | 14 | 2268 |
| doc lost: requirements | 1332 | 8 | 8 | 0 | 14 | 6 | 1368 |
| doc lost: extension | 199 | 35 | 433 | 0 | 0 | 0 | 667 |
| doc lost: alias | 339 | 8 | 8 | 0 | 0 | 0 | 355 |
| doc lost: condition | 159 | 44 | 37 | 0 | 2 | 22 | 264 |
| doc lost: example | 35 | 16 | 0 | 0 | 0 | 0 | 51 |

Still differing with `preserveSource` (rows matched by id):

| category | r4.core@4.0.1 | us.core@8.0.0-ballot | us.core@6.1.0 | us.mcode@4.0.0 | us.davinci-hrex@1.1.0 | us.davinci-cdex@2.1.0 | total |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| doc lost: id | 1052 | 73 | 63 | 79 | 20 | 9 | 1296 |
| doc lost: definition | 625 | 14 | 56 | 14 | 5 | 3 | 717 |
| doc lost: mapping | 281 | 18 | 18 | 0 | 0 | 0 | 317 |
| doc lost: comment | 235 | 5 | 49 | 0 | 0 | 0 | 289 |
| doc lost: extension | 43 | 0 | 0 | 0 | 0 | 0 | 43 |
| doc lost: alias | 31 | 5 | 5 | 0 | 0 | 0 | 41 |
| doc lost: requirements | 0 | 0 | 0 | 0 | 7 | 0 | 7 |
| doc lost: condition | 1 | 1 | 0 | 0 | 0 | 0 | 2 |

### 2.4 Schema fixpoint: SD -> FS -> SD -> FS

`translate(toStructureDefinition(translate(sd)))` equals `translate(sd)` (ignoring
`index`) for 528 of 852 SDs. For the others, the FHIRSchema keys that differ (number of
SDs; one SD can appear in several lines):

| category | r4.core@4.0.1 | us.core@8.0.0-ballot | us.core@6.1.0 | us.mcode@4.0.0 | us.davinci-hrex@1.1.0 | us.davinci-cdex@2.1.0 | total |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| choiceOf disappears | 91 | 21 | 18 | 2 | 1 | 0 | 133 |
| refers disappears | 83 | 1 | 0 | 4 | 1 | 2 | 91 |
| min appears | 47 | 9 | 5 | 18 | 2 | 4 | 85 |
| array appears | 41 | 9 | 7 | 18 | 1 | 4 | 80 |
| short disappears | 45 | 8 | 4 | 3 | 0 | 0 | 60 |
| required disappears | 27 | 2 | 1 | 4 | 5 | 2 | 41 |
| max appears | 2 | 13 | 12 | 3 | 3 | 5 | 38 |
| extensions disappears | 36 | 0 | 0 | 1 | 0 | 0 | 37 |
| excluded disappears | 36 | 0 | 0 | 1 | 0 | 0 | 37 |
| url disappears | 11 | 8 | 4 | 3 | 0 | 2 | 28 |
| type appears | 0 | 4 | 3 | 18 | 1 | 1 | 27 |
| min disappears | 11 | 7 | 2 | 3 | 0 | 2 | 25 |
| mustSupport disappears | 1 | 8 | 4 | 10 | 0 | 0 | 23 |
| max disappears | 5 | 6 | 4 | 0 | 0 | 2 | 17 |
| elements: entry disappears | 4 | 2 | 1 | 5 | 4 | 0 | 16 |
| elements disappears | 1 | 4 | 3 | 4 | 2 | 2 | 16 |
| description disappears | 2 | 1 | 1 | 6 | 0 | 1 | 11 |
| required changes | 0 | 4 | 3 | 1 | 1 | 0 | 9 |
| isModifier disappears | 8 | 0 | 0 | 0 | 0 | 0 | 8 |
| pattern appears | 0 | 4 | 3 | 0 | 0 | 0 | 7 |
| min changes | 0 | 4 | 3 | 0 | 0 | 0 | 7 |
| elements appears | 0 | 2 | 2 | 0 | 0 | 1 | 5 |
| elements: entry appears | 0 | 2 | 1 | 0 | 1 | 0 | 4 |
| required appears | 0 | 1 | 1 | 0 | 0 | 1 | 3 |
| pattern disappears | 1 | 0 | 0 | 1 | 0 | 0 | 2 |
| slicing disappears | 1 | 0 | 0 | 0 | 0 | 0 | 1 |
| type disappears | 1 | 0 | 0 | 0 | 0 | 0 | 1 |
| binding appears | 1 | 0 | 0 | 0 | 0 | 0 | 1 |
| short changes | 0 | 1 | 0 | 0 | 0 | 0 | 1 |

`test/golden/roundtrip.test.ts` asserts this property on 4 inputs (string, boolean,
unsignedInt, address).

### 2.5 Other checks on translate() output

| category | r4.core@4.0.1 | us.core@8.0.0-ballot | us.core@6.1.0 | us.mcode@4.0.0 | us.davinci-hrex@1.1.0 | us.davinci-cdex@2.1.0 | total |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| source differential rows | 7420 | 733 | 593 | 501 | 148 | 193 | 9588 |
| … whose shipped id equals the id derived from row order | 7420 | 733 | 593 | 501 | 148 | 193 | 9588 |
| source rows with fixed[x] | 546 | 58 | 46 | 17 | 10 | 22 | 699 |
| … fixed[x] restored with the same key and value | 542 | 58 | 46 | 17 | 10 | 22 | 695 |
| reverse adds max="1" to a row without max: inherited max is 1 (same meaning) | 447 | 52 | 42 | 24 | 30 | 43 | 638 |
| … leaked _required flags | 115 | 25 | 18 | 5 | 7 | 12 | 182 |
| source rows with pattern[x] | 5 | 49 | 40 | 28 | 15 | 20 | 157 |
| … pattern[x] restored with the same key and value | 5 | 49 | 40 | 27 | 14 | 20 | 155 |
| roundtrip output rows with an empty slicing {} (no discriminator, no rules) | 51 | 9 | 5 | 16 | 1 | 4 | 86 |
| schemas that leak the internal _required flag | 40 | 15 | 13 | 4 | 3 | 4 | 79 |
| reverse adds max="1" to a row without max: inherited max is * or >1 (ARRAY NARROWED) | 0 | 17 | 16 | 3 | 5 | 8 | 49 |
| schemas whose translate() output changes when sd.snapshot is removed | 21 | 0 | 0 | 0 | 0 | 0 | 21 |
| reverse adds max="1" to a row without max: inherited max unknown (no shipped row) | 6 | 6 | 7 | 0 | 0 | 0 | 19 |
| differential rows with min >= 2 (not slices) | 2 | 4 | 2 | 0 | 2 | 3 | 13 |
| … of them NOT in parent.required[] | 2 | 4 | 2 | 0 | 2 | 3 | 13 |
| … fixed[x] NOT restored | 4 | 0 | 0 | 0 | 0 | 0 | 4 |
| … pattern[x] NOT restored | 0 | 0 | 0 | 1 | 1 | 0 | 2 |

Read as:

- **`min >= 2` is never `required`.** All 13 differential rows with `min >= 2` produce
  `array: true, min: N` and no entry in the parent's `required[]`
  (`us-core-blood-pressure Observation.component min=2`,
  `cdex-parameters-submit-attachment Parameters.parameter min=5`).
- **`_required` leaks into the output.** 79 schemas contain the internal `_required`
  flag (182 occurrences): 123 on slice schemas, 59 on `extensions` map entries.
- **`translate` reads the input snapshot on 21 R4 SDs.** Removing `sd.snapshot` changes
  the output: the binding of typed choice variants is looked up in `snapshot.element`
  (50 schema nodes, all `binding`; e.g. `ActivityDefinition.subjectCodeableConcept`).
  This contradicts the "differential only" rule in CLAUDE.md and DESIGN §3.1. In the
  other five packages the output does not depend on the snapshot.
- **`fixed[x]` / `pattern[x]` keep their kind.** 695 of 699 `fixed[x]` and 155 of 157
  `pattern[x]` rows come back under the same key with the same value. (The statements in
  `docs/reverse-converter-corner-cases.md` item 7 and in the DESIGN §3.4 table that both
  collapse into `pattern` do not match this commit.) The 6 failures: 4 `url` rows under nested extension slices of `codesystem-history`
  and 1 row under a `value[x]:valueIdentifier` type slice (the row itself is lost), and
  1 `patternQuantity` on a `value[x]` row inside an extension slice (row present, pattern
  gone).

## 3. Snapshot: generateSnapshot against the shipped snapshot

### 3.1 Totals

| metric | r4.core@4.0.1 | us.core@8.0.0-ballot | us.core@6.1.0 | us.mcode@4.0.0 | us.davinci-hrex@1.1.0 | us.davinci-cdex@2.1.0 | total |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| SDs with a shipped snapshot | 653 | 67 | 59 | 53 | 14 | 8 | 854 |
| snapshots generated | 649 | 67 | 59 | 53 | 14 | 8 | 850 |
| generateSnapshot threw | 4 | 0 | 0 | 0 | 0 | 0 | 4 |
| rows in the shipped snapshots (generated SDs only) | 12927 | 3283 | 2906 | 2757 | 562 | 685 | 23120 |
| rows generated | 12620 | 3152 | 2806 | 2119 | 472 | 521 | 21690 |
| SDs with the same set of `path|sliceName` keys | 624 | 67 | 59 | 51 | 12 | 6 | 819 |
| SDs with the same number of rows per `path|sliceName` | 589 | 57 | 51 | 46 | 6 | 5 | 754 |
| shipped rows with no generated row (by count per key) | 314 | 131 | 100 | 638 | 103 | 168 | 1454 |
| generated rows with no shipped row (by count per key) | 7 | 0 | 0 | 0 | 13 | 4 | 24 |
| SDs with the same set of slice-aware ids | 577 | 43 | 38 | 40 | 6 | 3 | 707 |
| shipped ids missing from the generated list | 557 | 307 | 260 | 675 | 118 | 196 | 2113 |
| generated ids not in the shipped snapshot | 250 | 176 | 160 | 37 | 28 | 32 | 683 |
| SDs with the same ids in the same order | 70 | 7 | 7 | 1 | 3 | 0 | 88 |
| rows matched by id | 12370 | 2976 | 2646 | 2082 | 444 | 489 | 21007 |
| matched rows with at least one semantic field difference | 11583 | 2781 | 2472 | 1957 | 406 | 442 | 19641 |
| semantic field differences on matched rows | 26461 | 6465 | 5612 | 4633 | 852 | 890 | 44913 |
| SDs with the same ids and no semantic field difference | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| bookkeeping + documentation field differences on matched rows | 70812 | 18867 | 17367 | 13603 | 2570 | 2707 | 125926 |
| generated rows without `min` or `max` | 4813 | 1106 | 991 | 816 | 143 | 153 | 8022 |
| shipped rows whose `id` equals the id derived from row order (method check) | 12927 | 3283 | 2906 | 2757 | 562 | 685 | 23120 |
| SDs whose output changes when every shipped `snapshot` is removed from the input and the chain (default mode only) | 0 | 0 | 0 | 0 | 0 | 0 | 0 |

- The 4 failures are R4 logical models without a differential (`Definition`, `Event`,
  `FiveWs`, `Request`): `generateSnapshot` throws "has no differential.element". (Still so after §10: they have no base to derive from. A definition with a base and an empty differential now gets the snapshot of its base.)
- By the `path|sliceName` key set 819 of 850 snapshots match (US Core: 67/67 and 59/59,
  as the existing scripts report). That key does not see slices: by number of rows per
  key 754 match, by slice-aware id 707, and with the same order 88.
- No profile has all semantic fields equal on its matched rows.
- Self-containment holds: for 0 of 850 profiles does the output change when every
  shipped `snapshot` is removed from the input SD and from every SD the resolver returns.

With `preserveSource` only these lines change:

| metric | r4.core@4.0.1 | us.core@8.0.0-ballot | us.core@6.1.0 | us.mcode@4.0.0 | us.davinci-hrex@1.1.0 | us.davinci-cdex@2.1.0 | total |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| semantic field differences on matched rows | 26296 | 6353 | 5589 | 4619 | 830 | 867 | 44554 |
| bookkeeping + documentation field differences on matched rows | 6596 | 2009 | 1801 | 1643 | 279 | 286 | 12614 |

### 3.2 Rows missing or extra, by cause

| category | r4.core@4.0.1 | us.core@8.0.0-ballot | us.core@6.1.0 | us.mcode@4.0.0 | us.davinci-hrex@1.1.0 | us.davinci-cdex@2.1.0 | total |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| S-E1 rows under a slice not materialized (`component:systolic.code`) | 490 | 276 | 234 | 621 | 84 | 172 | 1877 |
| S-E2 rows emitted after a slice get attributed to it (order) | 252 | 207 | 186 | 76 | 44 | 45 | 810 |
| S-E3 datatype children not expanded | 54 | 0 | 0 | 15 | 0 | 7 | 76 |
| S-E4 children expanded that the official snapshot does not expand | 7 | 0 | 0 | 0 | 13 | 4 | 24 |
| S-E5 slice row / whole subtree missing | 4 | 0 | 0 | 0 | 5 | 0 | 9 |

- **S-E1** — children of a slice are not produced per slice. The shipped
  `us-core-blood-pressure` snapshot has 94 rows, the generated one 71: `component:systolic`
  and `component:diastolic` are single rows, their `code`, `value[x]`, … children exist
  once under `Observation.component`. This is the largest category (1877 ids). The
  order-independent count of shipped rows with no generated row, over all causes, is 1454
  (§3.1).
- **S-E2** — the same gap seen through row order: the one shared set of children is
  emitted right after the first or last slice row and therefore reads as belonging to it
  (extra id), while the unsliced id (`Observation.component.code`) is missing.
- **S-E3** — datatype children not expanded: `string.value` and other primitive `.value`
  rows; children of a slice of a datatype (`coding:SBPCode.version`).
- **S-E4** — rows the shipped snapshot does not have (`hrex`, `catalog`).
- **S-E5** — nested extension slices (`extension:revision.extension:date`) and one
  logical model (`HRexWellknownDefinition`, 5 rows).

Order is **not classified** beyond the count (88 of 850 in shipped order). One observed
cause: expanded datatype children are appended at the end of the list instead of under
their parent (in `us-core-blood-pressure`, `Observation.category` is generated row 14 and
its child `Observation.category.id` is row 55 of 71).

### 3.3 Semantic field differences on rows matched by id, by cause

| category | r4.core@4.0.1 | us.core@8.0.0-ballot | us.core@6.1.0 | us.mcode@4.0.0 | us.davinci-hrex@1.1.0 | us.davinci-cdex@2.1.0 | total |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| S-F1 inherited constraints absent (`ele-1`, `ext-1`, `dom-*`) | 10344 | 2683 | 2387 | 1881 | 386 | 422 | 18103 |
| S-F2 constraint `xpath` / `source` dropped | 154 | 13 | 12 | 6 | 2 | 2 | 189 |
| S-F3 row has no cardinality (`0..1` scalar left sparse) | 4764 | 1083 | 970 | 777 | 131 | 135 | 7860 |
| S-F4 other cardinality difference | 227 | 30 | 25 | 57 | 18 | 22 | 379 |
| S-F5 `binding.description` / binding extensions dropped | 1560 | 539 | 468 | 396 | 49 | 31 | 3043 |
| S-F6 binding absent | 192 | 100 | 91 | 46 | 9 | 13 | 451 |
| S-F7 FHIRPath `System.*` type code replaced by the FHIR type | 1043 | 80 | 69 | 67 | 14 | 9 | 1282 |
| S-F8 `type.targetProfile` order / `type.profile` / type extensions | 592 | 338 | 272 | 242 | 13 | 19 | 1476 |
| S-F9 `type` absent | 370 | 7 | 6 | 12 | 1 | 3 | 399 |
| S-F10 `slicing` added on `extension` rows the official leaves unsliced | 567 | 111 | 100 | 77 | 21 | 16 | 892 |
| S-F11 `slicing` absent or its `discriminator` / `rules` / `description` dropped | 464 | 45 | 38 | 41 | 7 | 8 | 603 |
| S-F12 `short` absent or different | 1314 | 249 | 113 | 167 | 50 | 66 | 1959 |
| S-F13 `mustSupport` absent | 48 | 45 | 43 | 32 | 7 | 3 | 178 |
| S-F14 `contentReference` written as `#X.y` instead of the absolute form | 1 | 29 | 25 | 26 | 4 | 4 | 89 |
| S-F15 `representation` / `orderMeaning` / `maxLength` / `meaningWhenMissing` dropped | 36 | 10 | 9 | 13 | 6 | 1 | 75 |
| S-F16 `pattern[x]` / `fixed[x]` differs | 0 | 12 | 9 | 7 | 0 | 0 | 28 |
| other (9 labels) | 2 | 8 | 5 | 9 | 3 | 1 | 28 |
|   · semantic / isModifierReason lost / element row | 0 | 3 | 3 | 4 | 0 | 0 | 10 |
|   · semantic / mustSupport added / element row: (absent) -> true | 0 | 3 | 2 | 2 | 2 | 0 | 9 |
|   · semantic / isModifierReason lost / root row | 2 | 0 | 0 | 0 | 0 | 0 | 2 |
|   · semantic / orderMeaning added / element row | 0 | 0 | 0 | 2 | 0 | 0 | 2 |
|   · semantic / code added / element row | 0 | 1 | 0 | 0 | 0 | 0 | 1 |
|   · semantic / code added / slice row | 0 | 1 | 0 | 0 | 0 | 0 | 1 |
|   · semantic / isModifierReason added / value[x] row | 0 | 0 | 0 | 1 | 0 | 0 | 1 |
|   · semantic / mustSupport added / value[x] row: (absent) -> true | 0 | 0 | 0 | 0 | 1 | 0 | 1 |
|   · semantic / binding added / slice row: added | 0 | 0 | 0 | 0 | 0 | 1 | 1 |

- **S-F1** — the shipped snapshot repeats the constraints of an element's type on every
  row (`ele-1` from Element, `ext-1` from Extension) and the inherited resource
  invariants on the root (`dom-2` … `dom-6`). Generated rows carry only constraints
  declared for that path in the chain. Keys that are missing:

| category | r4.core@4.0.1 | us.core@8.0.0-ballot | us.core@6.1.0 | us.mcode@4.0.0 | us.davinci-hrex@1.1.0 | us.davinci-cdex@2.1.0 | total |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| ele-1 | 9852 | 2629 | 2340 | 1834 | 377 | 417 | 17449 |
| ext-1 | 2129 | 411 | 361 | 310 | 71 | 85 | 3367 |
| ele-1 (root row) | 412 | 13 | 10 | 14 | 3 | 1 | 453 |
| dom-2 (root row) | 81 | 41 | 37 | 33 | 6 | 4 | 202 |
| dom-3 (root row) | 81 | 41 | 37 | 33 | 6 | 4 | 202 |
| dom-4 (root row) | 81 | 41 | 37 | 33 | 6 | 4 | 202 |
| dom-5 (root row) | 81 | 41 | 37 | 33 | 6 | 4 | 202 |
| dom-6 (root row) | 81 | 41 | 37 | 33 | 6 | 4 | 202 |
| obs-6 (root row) | 11 | 18 | 17 | 9 | 0 | 0 | 55 |
| obs-7 (root row) | 11 | 18 | 17 | 9 | 0 | 0 | 55 |
| inv-1 | 0 | 0 | 0 | 0 | 6 | 9 | 15 |
| vs-3 | 2 | 4 | 4 | 0 | 0 | 0 | 10 |
| bdl-5 | 0 | 0 | 0 | 9 | 0 | 0 | 9 |
| bdl-8 | 0 | 0 | 0 | 9 | 0 | 0 | 9 |
| … 26 more labels | | |

- **S-F3** — 8022 of 21690 generated rows have no `min`/`max`: an optional scalar stays
  sparse through translate -> merge -> reverse.
- **S-F4** — the other cardinality differences (379), among them the root row of
  extension definitions (shipped `0..*`, generated `0..1`: 161) and `0..0` in the shipped
  snapshot vs `0..*` generated (26: `Group.characteristic` in `actualgroup`).
- **S-F5 / S-F6** — as R-F9 – R-F11.
- **S-F7** — `Element.id`, `Extension.url` and primitive `.value` use
  `http://hl7.org/fhirpath/System.String` plus a `structuredefinition-fhir-type`
  extension in R4; the generator writes the FHIR type code.
- **S-F10 / S-F11** — the generator writes `slicing` where the shipped snapshot has none
  on 892 rows, all of them `extension` rows (`Account.coverage.extension`). The opposite
  (603): `slicing` only in the shipped snapshot on 493 rows — 387 `extension` rows of
  extension definitions, 48 other `extension` rows, 1 `modifierExtension`, 57 other
  elements — and present on both sides with different content on the rest.
- **S-F14** — `Observation.component.referenceRange`: shipped
  `http://hl7.org/fhir/StructureDefinition/Observation#Observation.referenceRange`,
  generated `#Observation.referenceRange`.

Bookkeeping and documentation, default mode (not produced by design):

| category | r4.core@4.0.1 | us.core@8.0.0-ballot | us.core@6.1.0 | us.mcode@4.0.0 | us.davinci-hrex@1.1.0 | us.davinci-cdex@2.1.0 | total |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `base` absent | 12370 | 2976 | 2646 | 2082 | 444 | 489 | 21007 |
| `isModifier` absent | 11208 | 2678 | 2374 | 1884 | 393 | 450 | 18987 |
| `isSummary` absent | 7586 | 1759 | 1575 | 1195 | 246 | 276 | 12637 |
| documentation fields absent (`id`, `definition`, `comment`, `mapping`, …) | 39648 | 11454 | 10772 | 8440 | 1486 | 1492 | 73292 |
| other (2 labels) | 0 | 0 | 0 | 2 | 1 | 0 | 3 |
|   · snapshot bookkeeping / isSummary changed / element row: false -> true | 0 | 0 | 0 | 1 | 1 | 0 | 2 |
|   · snapshot bookkeeping / isModifier changed / value[x] row: false -> true | 0 | 0 | 0 | 1 | 0 | 0 | 1 |

The same with `preserveSource` (what the opt-in mode still gets wrong):

| category | r4.core@4.0.1 | us.core@8.0.0-ballot | us.core@6.1.0 | us.mcode@4.0.0 | us.davinci-hrex@1.1.0 | us.davinci-cdex@2.1.0 | total |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `base` absent or different | 3 | 1 | 1 | 0 | 0 | 4 | 9 |
| `isModifier` absent or different | 649 | 70 | 62 | 58 | 13 | 8 | 860 |
| `isSummary` absent or different | 244 | 76 | 64 | 78 | 11 | 19 | 492 |
| `id` differs (slice-aware id not synthesized for rows under a slice) | 2108 | 525 | 482 | 332 | 85 | 51 | 3583 |
| `definition` / `comment` / `requirements` / `alias` | 2511 | 912 | 801 | 838 | 113 | 145 | 5320 |
| `mapping` | 506 | 239 | 222 | 213 | 26 | 37 | 1243 |
| `extension` / `condition` / `example` | 575 | 186 | 169 | 124 | 31 | 22 | 1107 |

## 4. What generateSnapshot does that is not a merge of schemas

The pipeline is `chain -> translate each -> fold with mergeFHIRSchema -> toStructureDefinition
-> five post-steps`. `scripts/measure-snapshot-steps.ts` runs an instrumented copy of
`snapshot.ts` (identical output on all 850 generated profiles) with each step switchable.

| | r4.core@4.0.1 | us.core@8.0.0-ballot | us.core@6.1.0 | us.mcode@4.0.0 | us.davinci-hrex@1.1.0 | us.davinci-cdex@2.1.0 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| profiles with a shipped snapshot | 653 | 67 | 59 | 53 | 14 | 8 |
| instrumented copy identical to generateSnapshot | 649 | 67 | 59 | 53 | 14 | 8 |
| chain extended by structuredefinition-implements | 0 | 0 | 0 | 0 | 0 | 0 |

### 4.1 Steps, why they exist, how often they fire

| # | step | why it is there | fires |
| --- | --- | --- | --- |
| 1 | chain: `baseDefinition` + `structuredefinition-implements` | profiles that implement another profile get its constraints | implements: 0 of 850 generated profiles |
| 2 | `translate(..., { explicitMaxCardinality: true })` | keep `max: 1` on a non-array row so that a base `array: true` + derived `..1` gives `0..1` | changes output on 25 profiles |
| 3 | `mergeFHIRSchema(..., { unionArrays: true })` | `required` / `excluded` of the base must survive a derived layer | changes output on 546 profiles (field level only; key and id sets do not move) |
| 4 | reverse with `emitChoiceVariants: 'strict'` | the merged schema lists every type of every `value[x]`; without it each becomes a row | changes output on 688 profiles (26174 typed variants not emitted) |
| 5 | reverse special cases for a merged schema | see §4.4 | see §4.4 |
| 6 | `fillChoiceVariantTypes` | a typed variant row without `type` cannot be expanded | 3 profiles |
| 7 | `expandInheritedTypeElements` | a snapshot lists the children of a datatype / contentReference once a profile constrains one of them; FHIRSchema keeps types by reference | 365 profiles, +3930 rows |
| 8 | `normalizeChoicePathsToXStyle` | snapshots write `value[x]:valueQuantity`, the reverse writes `valueQuantity` | 38 profiles |
| 9 | `rehydrateChoiceSliceMarkers` | re-add `value[x]:valueX` rows the reverse dropped; reads the chain **differentials**, not the merged schema | 19 profiles, +30 rows |
| 10 | `dedupeElements` | steps 4 and 8 can produce two rows with one `path|sliceName` | 83 profiles, −425 rows |
| 11 | `synthesizeSnapshotFields` + `buildBaseMap` (`preserveSource` only) | `id`, `base`, `isModifier`/`isSummary` defaults; `base` is read from the chain differentials | every row when the option is on; effect in §3.3 last two tables |

Rows per package for steps 6 – 10 (profiles; rows added / removed / modified):

| step | r4.core@4.0.1 | us.core@8.0.0-ballot | us.core@6.1.0 | us.mcode@4.0.0 | us.davinci-hrex@1.1.0 | us.davinci-cdex@2.1.0 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| fillChoiceVariantTypes | 1 (+0 −0 ~1) | 1 (+0 −0 ~2) | 1 (+0 −0 ~2) | 0 (+0 −0 ~0) | 0 (+0 −0 ~0) | 0 (+0 −0 ~0) |
| expand | 201 (+2018 −0 ~11) | 57 (+678 −0 ~46) | 51 (+596 −0 ~37) | 39 (+320 −0 ~26) | 9 (+128 −0 ~17) | 8 (+190 −0 ~35) |
|   · rowsFromDatatype | 2018 | 678 | 596 | 320 | 128 | 186 |
|   · rowsFromContentReference | 0 | 0 | 0 | 0 | 0 | 4 |
|   · typeFilledOnExistingRow | 11 | 46 | 37 | 26 | 17 | 35 |
| normalizeChoicePaths | 10 (+86 −86 ~0) | 14 (+128 −128 ~0) | 13 (+115 −115 ~0) | 0 (+0 −0 ~0) | 1 (+9 −9 ~0) | 0 (+0 −0 ~0) |
| rehydrateChoiceSliceMarkers | 6 (+8 −0 ~0) | 5 (+9 −0 ~0) | 5 (+8 −0 ~0) | 2 (+3 −0 ~0) | 1 (+2 −0 ~0) | 0 (+0 −0 ~0) |
| dedupe | 50 (+0 −168 ~31) | 10 (+0 −48 ~12) | 8 (+0 −36 ~10) | 6 (+0 −75 ~9) | 6 (+0 −39 ~17) | 3 (+0 −59 ~12) |
|   · foldedRowsSameSliceContext | 48 | 2 | 2 | 0 | 13 | 1 |
|   · foldedRowsOtherSliceContext | 120 | 46 | 34 | 75 | 26 | 58 |

`dedupe` detail: of the 425 rows it folds away, 359 sat in a slice context different
from the row that is kept — it merges `component:diastolic.code` into
`component:systolic.code` because both have the key `Observation.component.code|`.

### 4.2 What happens without each step

Cells: profiles with the same key set / same id set / missing ids / extra ids; after the
semicolon, profiles whose output differs from the full pipeline.

| variant | r4.core@4.0.1 | us.core@8.0.0-ballot | us.core@6.1.0 | us.mcode@4.0.0 | us.davinci-hrex@1.1.0 | us.davinci-cdex@2.1.0 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| full pipeline | 624 / 577 / 557 / 250; 0 | 67 / 43 / 307 / 176; 0 | 59 / 38 / 260 / 160; 0 | 51 / 40 / 675 / 37; 0 | 12 / 6 / 118 / 28; 0 | 6 / 3 / 196 / 32; 0 |
| merge + reverse only (no steps after) | 427 / 426 / 2277 / 112; 203 | 10 / 10 / 868 / 98; 57 | 8 / 8 / 755 / 87; 51 | 13 / 13 / 894 / 8; 39 | 4 / 4 / 214 / 33; 9 | 0 / 0 / 309 / 14; 8 |
| without explicitMax | 624 / 577 / 557 / 250; 9 | 67 / 43 / 307 / 176; 4 | 59 / 38 / 260 / 160; 4 | 49 / 40 / 678 / 28; 5 | 12 / 6 / 118 / 28; 2 | 6 / 3 / 196 / 32; 1 |
| without unionArrays | 624 / 577 / 557 / 250; 402 | 67 / 43 / 307 / 176; 48 | 59 / 38 / 260 / 160; 41 | 51 / 40 / 675 / 37; 46 | 12 / 6 / 118 / 28; 4 | 6 / 3 / 196 / 32; 5 |
| without strictChoiceVariants | 106 / 106 / 557 / 21696; 523 | 10 / 8 / 307 / 1546; 57 | 9 / 7 / 260 / 1288; 50 | 4 / 1 / 675 / 1413; 49 | 7 / 4 / 118 / 88; 5 | 3 / 3 / 196 / 97; 4 |
| without fillChoiceVariantTypes | 624 / 577 / 557 / 250; 1 | 66 / 43 / 307 / 173; 1 | 58 / 38 / 260 / 157; 1 | 51 / 40 / 675 / 37; 0 | 12 / 6 / 118 / 28; 0 | 6 / 3 / 196 / 32; 0 |
| without expand | 428 / 428 / 2332 / 7; 201 | 10 / 10 / 813 / 4; 57 | 8 / 8 / 700 / 4; 51 | 13 / 13 / 958 / 0; 39 | 4 / 4 / 228 / 10; 9 | 0 / 0 / 355 / 1; 8 |
| without normalizeChoicePaths | 615 / 577 / 597 / 301; 10 | 53 / 43 / 363 / 247; 14 | 46 / 38 / 312 / 226; 13 | 51 / 40 / 675 / 37; 0 | 11 / 6 / 118 / 29; 1 | 6 / 3 / 196 / 32; 0 |
| without rehydrateChoiceSliceMarkers | 619 / 572 / 565 / 250; 6 | 62 / 39 / 316 / 176; 5 | 54 / 34 / 268 / 160; 5 | 50 / 40 / 678 / 37; 2 | 11 / 6 / 119 / 27; 1 | 6 / 3 / 196 / 32; 0 |
| without dedupe | 624 / 568 / 439 / 300; 50 | 67 / 43 / 271 / 188; 10 | 59 / 38 / 234 / 170; 8 | 51 / 40 / 608 / 45; 6 | 12 / 6 / 103 / 52; 6 | 6 / 3 / 150 / 45; 3 |

- Merge + reverse alone reaches the shipped key set on 462 of 850 profiles (id set: 461).
- `expand` carries most of the distance (without it: 463 key-set matches).
- `explicitMax` and `unionArrays` do not move the key or id sets on r4.core and us.core
  (they change fields; `explicitMax` moves the key set of 2 mCODE profiles).
  `fillChoiceVariantTypes` matters for one profile in each US Core version.
- Without `dedupe` the missing-id count goes **down** (2113 -> 1805) and extra ids go up
  (683 -> 800): part of S-E1 is `dedupe` deleting per-slice rows.

### 4.3 What the merge itself drops

Measured by walking base and overlay in parallel at every fold step
(profiles / occurrences):

| case | r4.core@4.0.1 | us.core@8.0.0-ballot | us.core@6.1.0 | us.mcode@4.0.0 | us.davinci-hrex@1.1.0 | us.davinci-cdex@2.1.0 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| constraint map replaced: inherited constraint keys dropped | 492 / 845 | 54 / 269 | 47 / 242 | 47 / 237 | 9 / 34 | 5 / 23 |
| slice re-declared: base slice schema keys dropped | 0 / 0 | 1 / 2 | 1 / 1 | 7 / 78 | 0 / 0 | 1 / 10 |
| slice re-declared: base slice child elements dropped | 0 / 0 | 0 / 0 | 0 / 0 | 2 / 39 | 0 / 0 | 0 / 0 |
| slicing re-declared without discriminator: base discriminator dropped | 0 / 0 | 1 / 1 | 1 / 1 | 6 / 9 | 1 / 1 | 0 / 0 |
| slicing re-declared without rules: base rules dropped | 0 / 0 | 1 / 1 | 1 / 1 | 6 / 9 | 1 / 1 | 0 / 0 |
| binding replaced by a weaker or valueSet-less overlay binding | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |
| pattern/fixed replaced by the overlay value | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |

`constraint` is replaced as a whole map, so `Consent` loses `dom-2` … `dom-6` when its own
root constraints are merged over DomainResource's. A slice re-declared in a derived
profile replaces the base slice's `schema` (mCODE: 78 schema keys, 39 child elements).

### 4.4 Special cases inside toStructureDefinition that a merged schema triggers

| case | r4.core@4.0.1 | us.core@8.0.0-ballot | us.core@6.1.0 | us.mcode@4.0.0 | us.davinci-hrex@1.1.0 | us.davinci-cdex@2.1.0 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| extension slot with slices: base row forced to 0..* Extension | 47 / 47 | 12 / 15 | 7 / 10 | 21 / 25 | 1 / 1 | 3 / 6 |
| excluded extension slot: inherited row skipped, 0..0 row appended | 357 / 357 | 3 / 3 | 1 / 1 | 12 / 12 | 1 / 1 | 0 / 0 |
| slice row: type copied from the sliced element | 3 / 4 | 15 / 22 | 13 / 19 | 28 / 80 | 6 / 17 | 4 / 27 |
| slice row: cardinality defaulted to the sliced array range | 16 / 23 | 18 / 26 | 15 / 20 | 33 / 69 | 4 / 8 | 4 / 6 |
| slice row: patternUri rebuilt from match.url | 0 / 0 | 4 / 11 | 3 / 8 | 0 / 0 | 0 / 0 | 0 / 0 |
| value[x] prohibited (max=0): typed variants not emitted | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |
| value[x]: typed variant without children not emitted (strict) | 523 / 21564 | 57 / 1435 | 50 / 1177 | 50 / 1438 | 8 / 264 | 5 / 296 |
| value[x]: typed variant with children emitted | 9 / 9 | 11 / 11 | 11 / 11 | 0 / 0 | 1 / 1 | 0 / 0 |

## 5. Summary of the baseline

| | measured |
| --- | --- |
| SDs that roundtrip to an identical differential | 0 of 852 |
| SDs with the same rows after the roundtrip | 514 of 852 (same order: 213) |
| source rows found again | 9302 of 9588 |
| SD -> FS -> SD -> FS fixpoint | 528 of 852 |
| snapshots generated | 850 of 854 |
| snapshots with the shipped `path|sliceName` key set | 819 of 850 |
| snapshots with the shipped slice-aware id set | 707 of 850 (same order: 88) |
| snapshots with equal semantic fields | 0 of 850 |
| snapshot reachable by merge + reverse alone (key set) | 462 of 850 |

Most frequent causes, in order: per-slice children are not materialized (S-E1/S-E2,
2687 ids); typed choice variants emitted as extra rows (R-E1, 1457); type-level
constraints not repeated on rows (S-F1, 18103 fields); optional scalars without
cardinality (R-F1 2520, S-F3 7860); binding `description` (R-F9 1052, S-F5 3043);
prohibited rows lost (R-E2, 149); `1..` written back as `1..1` (R-F2, 708 rows; the
separate check in §2.5 finds 49 rows where an added `max: 1` narrows an inherited array).

## 6. Change: required at any min > 0 (`CONVERTER_VERSION = 2`)

Decision (user): `translate` puts an element into its parent's `required[]` for **any**
`min > 0`, not only `min === 1`. Before, an array with `min: 2` kept `min` on the element
only; the validator walks the keys present in the data, so an absent array passed.

What changed in the code:

- `src/converter/element-transformer.ts` — an element row with `min > 0` is marked
  required (also an Extension-typed element row that carries a profile). The array bound
  stays on the element (`array: true, min: 2`), so the element is both `required` and
  `min: 2`.
- `src/converter/to-structure-definition.ts` — the generic extension-slot base row was
  always written `0..*`; a required slot with `min >= 2` now gets its `min` back
  (`Extension.extension 2..*`). All other rows already came back with the source `min`.
- Slice rows are **not** covered by the new rule (see open question Q1).

"Before" below is the same script run on the tree of commit `e95d2f5`, "after" on this
change. Columns: r4.core, us.core 8.0.0-ballot, us.core 6.1.0, mcode, hrex, cdex.

| check (`measure-roundtrip.ts`, "translate() output checks") | before | after |
| --- | --- | --- |
| differential rows with `min >= 2` (not slices) | 2 4 2 0 2 3 (13) | same |
| … not in the parent's `required[]` | 2 4 2 0 2 3 (13) | 0 0 0 0 0 0 (0) |
| … the reverse restores the same `min` | 2 3 2 0 2 3 (12) | 2 4 2 0 2 3 (13) |
| slices with `min > 0` | 68 20 15 5 7 12 (127) | same |
| … whose sliced array is not in the parent's `required[]` | 23 8 4 0 5 7 (47) | 18 0 0 0 1 0 (19) |

The one row whose `min` was not restored before is
`us-core-medication-adherence Extension.extension 2..` (came back as `0..*`).

Roundtrip and snapshot totals of §2.1 and §3.1 — everything that moved:

| metric | before | after |
| --- | --- | --- |
| roundtrip, us.core 8.0.0-ballot: semantic field differences on matched rows | 540 | 539 |
| snapshot, us.core 8.0.0-ballot: semantic field differences on matched rows | 6465 | 6464 |
| snapshot, same, `preserveSource` | 6353 | 6352 |

No other total and no other cause count changed in either report (rows lost / extra /
matched, same-row-set counts, fixpoint count, key-set and id-set counts are identical).
In the steps report only the "without unionArrays" ablation moved (r4.core: 402 -> 403
profiles, us.core 8: 48 -> 49), because `required` now carries more.

Effect on the cached fixtures (`test/fixtures`, 26 package directories, all rebuilt at
version 2), compared file by file with a copy of the version-1 fixtures:

| | |
| --- | --- |
| schema files | 1717 |
| files that changed | 47 |
| `required` lists that changed | 58 — each gained exactly one name, none lost a name |
| differences in any other key | 0 |
| added name is an array element with `min` 2 / 3 / 5 / 6 | 46 / 3 / 1 / 1 (51 lists) |
| added name sits on an `extensions` map entry | 7 — copies of a slice schema whose `extension` array has `min: 2` (6 checked by script, 1 nested one by hand) |

Tests:

- `test/unit/required-min.test.ts` (19 tests; 7 of them fail on the tree before the
  change): translate, roundtrip, and translate -> validate (`fs301` for an absent array
  with min 2, `fs303` for one item, valid for two).
- `test/cases/translator/cardinality.yaml`: one case (min 2 without max).
- `test/cases/validator/us-core.yaml`: `us-core-blood-pressure` without `component` ->
  `fs301` (with the version-1 fixtures the same resource produced no issue), and the
  valid counterpart.
- `test/cases/validator/structure.yaml`: three IR-level cases for a required array with
  `min: 2` (absent / one item / two items). These document validator behaviour and pass
  before the change as well.
- `test/cases/translator/golden/us-core-blood-pressure.fs.json` regenerated: one added
  `required: ["component"]`.
- No existing expectation in `test/cases/validator/*.yaml` had to change.
  `bun run test`: 895 pass / 114 skip / 0 fail (870 before, +25 new).

## 7. Open questions

**Q1. Should a slice with `min > 0` make the sliced array required?**
A slice row states the slice's own bound (`slicing.slices[name].min`); the new rule is
about element rows and leaves slice rows as they were. Whether the array ends up in the
parent's `required[]` depends today on how the differential is written (checked on a
synthetic profile): a `1..1` slice of `category` with no base row before it gives
`required: [category]`; the same slice after a base row without `min` does not; a `2..*`
slice with no base row does not either.

Measured after this change: 19 of 127 slices with `min > 0` sit in an array that is not
required — 18 in r4.core, 1 in hrex. 14 of them follow a base row that states no `min`
(`bmi Observation.code.coding:BMICode 1..1` and the other R4 vital-signs profiles,
`example-composition`, `hrex-consent Consent.category:disclosure`); 5 are `extension`
slices with no base row (`catalog`, the two `cdshooks*` profiles,
`observation-geneticsPhaseSet`, `valueset-expand-group`). For such a schema an absent
array is not reported (checked on the IR: with a `min: 1` slice and no `required`, a
resource without the array validates without issues; with the array present and no
matching item the validator reports `fs902`).

Options: (a) leave as is; (b) `translate` adds the array to `required[]` whenever one of
its slices has `min > 0`; (c) the validator checks slice minimums for an absent array.
(b) changes validator results on real profiles and makes the reverse write `1..` on a
base row where the source has none, so it was not done without a decision.

**Q2. Extension slot `1..*` is not restored.**
`Extension.extension 1..` (US Core race / ethnicity / tribal-affiliation in both
versions, two mCODE extensions: 8 rows) still comes back as `0..*`. The schema keeps
only `required: ["extension"]` for it — no `min` on the node, because `1..` without a
`max` does not look like an array in isolation. 21 extension slots in r4.core carry the
same `required: ["extension"]` for another reason (a required slice declared without a
base row), and their shipped slot is `0..*`. So `required` alone cannot decide the slot
`min`. A variant that took the slot `min` from the node whenever present (also `1`) was
measured and dropped: it did not fix these 8 rows and it made two rows of the r4.core
snapshot comparison worse (`capabilitystatement-search-parameter-combination`: slot
`0..*` shipped, `1..*` generated). Only `min >= 2` is restored. Telling the cases apart needs Q1 settled
or one more fact in the IR.

*Closed (FHIR-108, review).* translate() now puts `min` / `max` on the slot node only
from the slot's own row — a required slice leaves only a name in `required`. So the
reverse writes the slot row's `min` / `max` whenever the node states them
(`Patient.extension 1..2`, `1..*`, `1..`); a slot whose min comes only from a required
slice stays without one. In the six packages: us.core 8.0.0-ballot and 6.1.0 round trip
−3 fields each, `us-core-race` / `-ethnicity` / `-tribal-affiliation` are fixpoints now;
no number got worse.

## 8. Change: snapshot through a merge of schemas

Goal (user): get a snapshot by a simple merge of schemas, as an explicit and tested
capability. Commits `96b6789` … `1db3907`.

### 8.1 What exists now

- `snapshotSchema(schema, { resolve })` — the schema merged with its whole `base` chain —
  is public API, together with `mergeFHIRSchema`, `mergeFHIRSchemaChain`,
  `resolveFHIRSchemaChain` (docs/snapshoting.md, "The merged schema").
- `generateSnapshot` folds its chain with the same `mergeFHIRSchemaChain`.
- Tests: `test/unit/snapshot-schema.test.ts` (20: inheritance, `required` / `excluded`
  union, cardinality narrowing, choice, binding, constraint, slicing including a slice
  re-declared with and without `sliceIsConstraining`, and `us-core-patient`,
  `us-core-blood-pressure`, `us-core-observation-lab` from the fixtures);
  `test/unit/merge-fhirschema.test.ts` (18).
- None of the six packages uses `sliceIsConstraining` in a differential (0 rows), so that
  case is covered by handmade schemas only. The merge does not read the flag: a slice
  re-declared under an inherited name is merged the same way with or without it.

### 8.2 What the merge used to drop, and drops now

Measured by `measure-snapshot-steps.ts` while folding every chain (occurrences over the
six packages; the counter compares the base node with the merged node):

| loss | before | after | commit |
| --- | ---: | ---: | --- |
| inherited constraint keys dropped (a derived layer with own invariants replaced the map) | 1650 | 0 | `73e0632` |
| inherited `slicing.discriminator` dropped by a re-declared slicing block | 12 | 0 | `56918cd` |
| inherited `slicing.rules` dropped likewise | 12 | 0 | `56918cd` |
| non-empty inherited slice `match` replaced by `{}` | 3 | 0 | `6de28f1` |
| profiles losing inherited `extensions` map entries | 6 (12 entries) | 0 | `1db3907` |
| nested nodes losing an inherited extension `url` | 8 (in 4 SDs) | 0 | `1db3907` |
| keys of a re-declared slice's `schema` lost | 69 | 69 | open, below |
| child elements of a re-declared slice's `schema` lost | 39 | 39 | open, below |

Effect on the comparison with the shipped snapshots (§3), six packages, before -> after:

| | before | after |
| --- | ---: | ---: |
| constraint keys of the shipped row missing on the generated row, root rows | 1590 | 1 |
| … all rows | 22479 | 20884 |
| constraint keys on the generated row that the shipped row lacks | 1 | 1 |
| semantic field differences on matched rows | 44912 | 44907 |
| every other total of §3.1 (rows, key sets, id sets, order) | | unchanged |
| roundtrip report (§2) | | unchanged, 0 values moved |

The remaining 20884 missing keys are `ele-1` / `ext-1` on non-root rows: constraints of
the element's *type*, which a merge of the base chain does not see (§8.4, step 6).

**R5 / R6 core** (measured with `--extra`; not part of the tables above). The constraint
merge has a cost there. In R5 and R6 the shipped root row of every resource that declares
`structuredefinition-implements` (36 / 30 SDs), and of the 27 R5 profiles derived from
them, does not carry DomainResource's `dom-2` … `dom-6`; the merged schema does.
Before = `96b6789`, after = `1db3907`:

| root rows, constraint keys | r5.core before -> after | r6.core before -> after |
| --- | ---: | ---: |
| shipped key missing on the generated row | 274 -> 1 | 293 -> 0 |
| generated key the shipped row lacks | 17 -> 316 | 8 -> 151 |

(After the constraint commit alone the second line was 317 and 154; the `implements`
change below took off 1 and 3.) In r4.core and r4b.core the second line is 0 before and
after.

Why the shipped snapshots omit them was not investigated. The keys are inherited by the
`base` chain in the SDs themselves, so the merge was not changed to imitate it.

The same run shows the `implements` change (`3436568`): a concrete resource no longer
gets the elements of the interface it implements.

| | r5.core before -> after | r6.core before -> after |
| --- | ---: | ---: |
| generated rows with no shipped row | 55 -> 1 | 36 -> 0 |
| generated ids not in the shipped list | 283 -> 229 | 36 -> 0 |
| SDs with the shipped key set | 260 -> 271 | 196 -> 206 |
| SDs with the shipped id set | 236 -> 247 | 189 -> 199 |
| shipped ids missing | 1032 | 760 (both unchanged) |

### 8.3 Is the snapshot a reverse conversion of the merged schema?

Partly. Measured (ablation of §4.2, re-run after these changes, unchanged):

| | profiles with the shipped key set (of 850) |
| --- | ---: |
| reverse conversion of the merged schema, nothing else | 462 |
| + the five steps after it (the full `generateSnapshot`) | 819 |

So merge + reverse alone gives the shipped element set for a little over half of the
profiles: those where no datatype has to be opened and no choice is narrowed.

### 8.4 Each step beyond the merge: decision

| step (§4.1) | decision | reason |
| --- | --- | --- |
| chain also follows `structuredefinition-implements` | **narrowed** to interface definitions (`3436568`) | numbers in §8.2; rests on one interface SD per package for the "do inherit" half |
| `unionArrays: true` passed by the caller | **moved into the merge** as its default (`215b0b8`) | dropping an inherited requirement is never right for a schema merge; reports identical |
| `translate(…, { explicitMaxCardinality })` | **kept** | plain `translate()` drops `max: 1` on a non-array row, so an array narrowed to one item would merge to unbounded. Removing it needs `max` kept by `translate()` itself — an IR decision, Q3 |
| reverse with `emitChoiceVariants: 'strict'` | **kept** | without it 26174 typed variants become rows (key set: 819 -> 139 profiles). It is a property of the reverse converter's default, addressed with R-E1 |
| `fillChoiceVariantTypes` (3 profiles, 5 rows) | **kept** | two causes, both in what the reverse emits. `us-core-pulse-oximetry` (both versions, 4 rows): `component:FlowRate.valueQuantity` is declared without a type inside a *slice schema*, where the node has neither `type` nor `choiceOf`. R4 `bp` (1 row): the prohibited variant `Observation.valueQuantity 0..0` is re-emitted from `excluded[]` as a bare `max=0` row. Removing the step means fixing those two in the reverse converter |
| `expandInheritedTypeElements` (365 profiles, +3930 rows) | **kept — cannot be a merge** | FHIRSchema keeps a type by reference; a snapshot lists the type's children inline once a profile constrains one of them. This is the one step that is inherent to the SD snapshot format |
| `normalizeChoicePathsToXStyle` (38 profiles) | **kept** | SD spelling of a narrowed choice (`value[x]:valueQuantity`); no schema content involved |
| `rehydrateChoiceSliceMarkers` (19 profiles, +30 rows) | **kept; reads the chain differentials, not the merged schema** | the reverse cannot tell a variant a profile declared from one the base definition lists. Tried: reverse mode `'constrained'` instead of `'strict'` and no rehydrate — same-key-set profiles 819 -> 138 (25469 rows with no shipped row). See Q4 |
| `dedupeElements` (83 profiles, −425 rows) | **kept; known to be wrong for slices** | 359 of the 425 rows it folds away belong to another slice than the row it keeps (§4.1). Replacing it is part of S-E1 |

Not simplified, with the numbers that would have got worse: a variant of
`mergeFHIRSchema` that also merges the `schema` of a re-declared slice (the two open rows
of §8.2) was measured and not committed. All of its row changes are in one mCODE profile,
`mcode-genomic-variant`: 11 more generated rows, of which 7 fill shipped rows that were
absent and 4 are in no shipped row (`Observation.component.value[x].coding` / `.text` /
`.low` / `.high`: children of the `value[x]` types of two different slices end up under
one path). Ids not in the shipped list go from 37 to 47; semantic field differences drop
by 33 over the six packages (mcode 28, cdex 4, us.core 8.0.0-ballot 1). It needs per-slice
rows first (S-E1).

### 8.5 Open questions added by this task

**Q3. Should `translate()` keep `max: 1` when a profile states it?**
Today only `generateSnapshot` keeps it (`explicitMaxCardinality`). In the fixtures and in
`snapshotSchema` over plain `translate()` output the narrowing is absent, and the
validator does not report a second item: checked on a synthetic profile
(`Coverage.payor ..1` over an array) — two payors validate without issues; with
`explicitMaxCardinality` the same data gives `fs302`. Profile rows that narrow an
inherited array to `max 1`: 16 in r4.core, 4 + 4 in us.core, 5 in mcode, 3 in hrex, 1 in
cdex (33 rows, 26 profiles). Keeping `max: 1` for every stated `max = 1` would put
`max: 1` on every scalar of every base definition (2520 rows in r4.core state `0..1`);
keeping it only for `derivation: constraint` changes the fixture output of profiles
only. Either is a change of the canonical FHIRSchema output, so it was not made.

**Q4. Which typed variants of a choice did a profile declare?**
A snapshot has a `value[x]:valueQuantity` row when some profile in the chain declared
that variant (as a `value[x]` slice row — 9 of the 30 rows step 8 adds — or as a
`valueQuantity` row — 21). In the merged schema every variant of the base definition is
an element too, so "declared by a profile" is a question about *which layer* set a
field, and a merged schema has no layers. Measured: removing the declaring row from the
chain changes the merged schema in all 30 cases (`mustSupport`, `binding`, `short`,
`required`, …), so the information is not absent — but the reverse converter's rules
cannot use it: `'strict'` emits none of the 30, `'constrained'` emits them together with
about 25 000 variants of the base definitions. Today step 8 answers the question from the
chain differentials. Options: (a) keep it; (b) `translate()` marks a variant element that
its own differential declares (one boolean in the IR, merged like any field), and the
reverse emits marked variants. With (b) the snapshot becomes a function of the merged
schema and `snapshotSchema()` output can be turned into it without the SDs.

## 9. Change: closing the most frequent gaps

Commits `1ab6ede` … `8cb35df`. "Before" is the baseline of §2–§3 (commit `7cb8141`),
"after" is commit `8cb35df` (`CONVERTER_VERSION = 6`); both measured with the same
scripts on the six packages. The tables of §2–§4 stay as the baseline.

### 9.1 Totals, before -> after

Roundtrip (`SD.differential -> translate -> toStructureDefinition`), 852 SDs, 9588 rows:

| | before | after |
| --- | ---: | ---: |
| source rows found again | 9302 | 9475 |
| source rows lost | 267 | 113 |
| source rows re-attached to another slice | 19 | 0 |
| output rows the source does not have | 1558 | 106 |
| SDs with the same rows | 514 | 732 |
| SDs with the same rows in the same order | 213 | 726 |
| SDs with the same rows and no semantic field difference | 1 | 8 |
| SDs identical (rows, order, every field) | 0 | 0 |
| SD -> FS -> SD -> FS gives the same schema | 528 | 740 |
| matched rows with a semantic field difference | 5826 | 3006 |
| semantic field differences on matched rows | 10118 | 3796 |

Snapshot (`generateSnapshot` against the shipped snapshot), 850 generated profiles:

| | before | after |
| --- | ---: | ---: |
| same `path|sliceName` key set | 819 | 822 |
| same number of rows per key | 754 | 822 |
| same slice-aware id set | 707 | 821 |
| same ids in the same order | 88 | 797 |
| shipped ids missing | 2113 | 77 |
| generated ids not in the shipped list | 683 | 45 |
| rows matched by id | 21007 | 23043 |
| semantic field differences on matched rows | 44913 | 31511 |
| generated rows without `min` or `max` | 8022 | 190 |
| profiles with no semantic field difference | 0 | 0 |

The field-difference total is over more rows after than before (2036 more rows are
matched). On the 21007 rows matched both before and after the slice change alone, the
differences went 44907 -> 44732 (166 rows better, 2 worse).

Per package, snapshot (key set / id set / same order, of generated):

| package | generated | key set | id set | same order |
| --- | ---: | ---: | ---: | ---: |
| hl7.fhir.r4.core 4.0.1 | 649 | 625 | 625 | 619 |
| hl7.fhir.us.core 8.0.0-ballot | 67 | 67 | 67 | 60 |
| hl7.fhir.us.core 6.1.0 | 59 | 59 | 59 | 52 |
| hl7.fhir.us.mcode 4.0.0 | 53 | 52 | 52 | 49 |
| hl7.fhir.us.davinci-hrex 1.1.0 | 14 | 12 | 11 | 11 |
| hl7.fhir.us.davinci-cdex 2.1.0 | 8 | 7 | 7 | 6 |
| hl7.fhir.r4b.core 4.3.0 (`--extra`) | 645 | 622 | 622 | 616 |
| hl7.fhir.r5.core 5.0.0 (`--extra`) | 295 | 271 | 271 | 256 |
| hl7.fhir.r6.core 6.0.0-ballot4 (`--extra`) | 229 | 206 | 205 | 195 |

Checks of §2.5:

| | before | after |
| --- | ---: | ---: |
| schemas with the internal `_required` flag | 79 | 0 |
| schemas whose `translate()` output depends on `sd.snapshot` | 21 | 0 |
| rows with `min >= 2` not in `required[]` | 13 | 0 |
| reverse adds `max = 1` that narrows an inherited array | 49 | 0 |

### 9.2 What was fixed, one commit per cause

| commit | cause (baseline category) | measured effect |
| --- | --- | --- |
| `1ab6ede` | `_required` / `_excluded` leaked into the output | schemas with a leaked mark 79 -> 0 |
| `6e6972d` | reverse row order; prohibited rows inside slices lost (R-E2, R-E6, R-E10) | rows lost 267 -> 173; same rows in order 213 -> 519 |
| `dad2e03` | snapshot rows under a slice shared, deduped by `path|sliceName`, expanded children appended at the end (S-E1, S-E2, order) | id set 707 -> 821; same order 88 -> 797; missing ids 2113 -> 77 |
| `0eb7a82` | reverse repeats a `value[x]` row once per type (R-E1, R-F13) | extra rows 1558 -> 156; same rows 522 -> 700; fixpoint 533 -> 695 |
| `803254b` | profile row loses `max = 1`; reverse invents `max = 1`; base definitions get no `0..1` back (R-F1, R-F2, S-F3) | roundtrip field differences 10068 -> 4219; snapshot 47751 -> 31616; `us-core-careteam` with two `participant.role`: no issue -> `fs302` |
| `3cc8f51` | reverse invents `min = 0` on a prohibited row (R-F3) | field differences 4219 -> 3786 |
| `1ba4fe9` | binding on a `value[x]` row dropped; `translate()` read `sd.snapshot` (R-F10) | binding lost on `value[x]` 184 -> 0; snapshot 322 -> 16 |
| `8cb35df` | prohibited `value[x]` without a type list dropped (R-E2) | 50 rows restored; a value under such a profile: no issue -> `fs801` |

`CONVERTER_VERSION` went 2 -> 6. What each bump changed in the 1717 fixture schemas
(compared file by file with a copy of the previous fixtures):

| version | files changed | the only differences |
| --- | ---: | --- |
| 3 | 297 | 1083 `_required` and 92 `_excluded` keys removed |
| 4 | 376 (all profiles) | 1835 × `max: 1` added |
| 5 | 242 | `binding` on choice variants: 273 added, 44 removed |
| 6 | 139 | 171 choice declarations `{ choices: [] }` added (170 at the place of a prohibited `value[x]`, 1 as a new nested `elements` map); 570 `index` values shifted by them |

No existing expectation in `test/cases/validator/*.yaml` was changed by any of these.
Added: `us-core.yaml` — blood pressure without `component` (`fs301`) and its valid
counterpart; careteam with one / two `participant.role` (valid / `fs302`);
`structure.yaml` — three cases for a required array with `min: 2`.

Decided by the user and done here: **Q3** (a profile row keeps `max: 1`, commit
`803254b`). `explicitMaxCardinality` is still passed by `generateSnapshot`: without it
23 `value[x]` type-slice rows of base definitions lose their `max` (measured on nine
packages), because base definitions stay sparse.

Known regression of `dad2e03`: 6 shipped ids of R6 core that were matched before are not
matched now (`bp` `Observation.component.value[x]:valueQuantity`; five
`Parameters.parameter.part.*` rows of `fhirpath-patch`).

### 9.3 What is left

Snapshot, by slice-aware id — 29 of 850 profiles differ, all listed:

| SDs | what | example |
| ---: | --- | --- |
| 20 | primitive types: the `.value` row (by design, DESIGN §3.5) | `string.value` |
| 3 | nested extension slices / children of a slice not expanded | `codesystem-history` (20 ids), `elementdefinition-de` (8), `mcode-radiotherapy-modality-and-technique` (8) |
| 3 | children expanded that the shipped snapshot does not list | `familymemberhistory-genetic` (14), `hrex-organization` (16), `catalog` (1) |
| 1 | type-sliced `value[x]` inside a slice | `hrex-parameters-member-match-out` (9 missing, 9 extra) |
| 1 | logical model, root path is the url | `HRexWellknownDefinition` (5) |
| 1 | datatype children under a slice of a slice | `cdex-task-data-request` (7) |

Roundtrip rows (after): lost 113, extra 106.

| rows | category | status |
| ---: | --- | --- |
| 73 | R-E3 extension-slot / slicing base row added by the reverse | follows from Q5 below |
| 62 | R-E4 `value[x]` row without a type list that only carries `mustSupport` / `binding` / `short`, or a type-slice row | `translate()` keeps nothing for it (99 such rows; the 50 prohibited ones are fixed). Needs a choice declaration without `choices`; touches how the validator reads a declaration — not done |
| 20 | R-E5 primitive `.value` | by design |
| 7 + 15 + 4 | cardinality-only row / parent row added / documentation-only row | single SDs |

Field differences (after), the categories above 100:

| count | category | why it stays |
| ---: | --- | --- |
| 1200 (snapshot 3590) | binding `description` and binding extensions | not in the IR |
| 836 | root row: `short`, `isModifier`, `mustSupport`, `binding` | the schema root has no element fields |
| 338 | root row cardinality | same |
| 297 (snapshot 1331 with `profile`) | `type.targetProfile` order | `refers` is sorted by `translate()` |
| 177 (snapshot 842) | constraint `xpath` / `source` / `requirements` | dropped by `translate()` (DESIGN §3.4) |
| 173 | a profile restates `0..1` / `0..` | `min: 0` is not kept; `..1` is |
| 135 | `type` written by the reverse where the source had none | slice rows and rows with a pattern |
| 118 | other cardinality | 91 are `0..0` in the source and `..0` after the roundtrip |
| snapshot 18961 | type-level constraints not repeated on rows (`ele-1`, `ext-1`) | Q6 |
| snapshot 2132 | `short` | inherited `short` of datatype children and slices |
| snapshot 1288 | FHIRPath `System.*` type codes | docs/snapshoting.md, "not reproduced" |
| snapshot 1036 + 693 | `slicing` on `extension` rows | the shipped rule is not uniform: of 2974 `extension` / `modifierExtension` rows without slices in resources, 253 carry `slicing` and 2721 do not |

Each of these is a decision about what the IR keeps (documentation, root-row fields,
order of `targetProfile`), not a defect of one code path. They were not changed.

### 9.4 Open questions added by this task

**Q5. The first slice of an extension slot leaks onto the slot.**
`Patient.extension:race` declared with no `Patient.extension` row before it puts the
slice's `url`, `max`, `type`, `mustSupport` on `elements.extension` itself. In the
fixtures `us-core-patient` has `elements.extension = { max: 1, url: …us-core-race, … }`,
and a Patient with two different US Core extensions gets `fs302` at `extension` (this is
the `skip: true` case `rh/extension_test::test_multiple_extensions` in `us-core.yaml`).
Sliced paths opened by a slice row: 76 in the six packages, 67 of them extension slots
(r4.core 47, us.core 8 + 4, mcode 4, cdex 4); on 59 of the 76 the first slice has
`max = 1`. A change that leaves the slot empty was built and measured: 125 of 1717
fixture files change (fields removed from slots) and the `fs302` disappears (an `fs206`
on the second extension's `url` is reported before and after). It was **not committed**: three tests in
`test/unit/converter.test.ts` ("extension cardinality", added 2026-10-20) assert the
current behaviour on purpose (`elements.extension.max` is 1 / 5, `array` is true). The
two cannot both hold; which one is intended needs an answer.

**Q6. Should a snapshot repeat the constraints of an element's type on every row?**
Shipped rows carry `ele-1` (from Element) and, when typed Extension, `ext-1`. A merge of
the base chain does not produce them. Measured rule — "own keys + root constraints of
Element + root constraints of Extension for Extension-typed rows": the key set equals the
shipped one on 18953 of 22194 matched non-root rows (today 3234). Most misses are rows
whose shipped row has no `ele-1`: 2768 rows with a FHIRPath `System.*` type and 508
other typed rows (counted over all shipped rows). In R6 the shipped rows also omit
`ext-1` on 1697 of 1722 Extension-typed rows. The field
would still differ (`xpath` / `source` are not kept), so no field-difference count moves;
it only changes which keys are listed. Not done: the default snapshot is documented as
lean.

**Q4** (which typed variants a profile declared — a new boolean in the IR) is not done.
`rehydrateChoiceSliceMarkers` still reads the chain differentials.
**Q1** and **Q2** are unchanged.

## 10. Example suites, package baselines, and a third pass of fixes

Added after §9. Two things: tests that hold the state of §2–§9 in place, and six
fixes that those tests pointed at.

### 10.1 The tests

| suite | what it holds |
| --- | --- |
| `test/roundtrip.test.ts` + `test/cases/roundtrip/*.yaml` | 70 small StructureDefinitions through SD -> FHIRSchema -> SD: the expected schema, the rows that come back, the header; and for every case, that the result is a fixpoint and that a second roundtrip changes nothing |
| `test/snapshot.test.ts` + `test/cases/snapshot/*.yaml` | 38 chains of small StructureDefinitions over a self-contained model (`test/cases/snapshot-world.yaml`, differentials only): snapshot rows by slice-aware id, and the merged schema from `snapshotSchema()` |
| `test/integration/roundtrip-packages.test.ts` | the six packages of §1: per package, WHICH definitions do not come back with the same rows / order / as a fixpoint / stable, and how far the rows are apart |
| `test/integration/snapshot-packages.test.ts` | the same packages against their shipped snapshots: which are not generated, have other rows, another order, a repeated id, a row without min / max |

- **A case that is wrong today is marked** `knownGap: <why>` in its YAML file and must
  fail. When a fix makes it pass, the test says the mark has to be removed.
  `SHOW_GAPS=1 bun test ./test/roundtrip.test.ts ./test/snapshot.test.ts` prints what
  exactly differs in each marked case. The marked cases are the list of open gaps —
  `grep -n knownGap test/cases/roundtrip test/cases/snapshot -r`.
- **The package baselines** (`test/integration/baselines/*.json`) describe the converter
  as it is. A change that moves one, either way, fails the test until the file is
  regenerated with `UPDATE_BASELINE=1` and committed; the diff of the file names the
  definitions that were fixed and the ones that were broken. Every number and every list
  only shrinks when the output gets closer to the source: a lost or an extra row counts
  every field it carries (`fieldDistance`, `detailDistance`), so restoring a row never
  reads as "more differences".
- These baselines and the tables of §2–§3 are two measurements of the same thing by
  separate code (`test/support/sd-rows.ts` and `scripts/lib/measure.ts`). They agree on
  rows: 113 lost / 106 extra rows after the roundtrip, 77 missing / 45 extra ids in the
  snapshots, before this section's fixes.

### 10.2 What was fixed

Each fix has a case that failed before it (`CONVERTER_VERSION` 6 -> 7: the order of
`elements` in `translate()` output changes for the second fix).

| fix | where | cases unmarked |
| --- | --- | --- |
| A profile row that states only `min: 1` leaves an empty element and a name in `required`; the reverse dropped the row, and with it the requirement | `to-structure-definition.ts` | roundtrip "making an element required and nothing else"; snapshot "a child of a complex type made required and nothing else" |
| An element with no row of its own (`Provenance.target` when only `target.reference` is constrained) was sorted to the end of `elements`; it now takes the place of its first descendant | `index.ts` (`sortElementsByIndex`) | new roundtrip case "a nested element without a row for its parent keeps its place" |
| A slice row of a snapshot that states no cardinality of its own gets `min 0` and the maximum of the element it slices | `snapshot.ts` (`completeSliceCardinality`) | snapshot "a slice row states its full cardinality" |
| The type-slice row for a typed variant constrained without children (`valueCoding` + `mustSupport`) came out empty; it now has the type the name implies and the flag | `snapshot.ts` (`rehydrateChoiceSliceMarkers`) | snapshot "a constraint on one typed variant and nothing inside it" |
| A prohibited extension slot keeps its type in a snapshot | `to-structure-definition.ts` | snapshot "a prohibited extension slot keeps its type" |
| A definition with a base and an empty differential has the snapshot of its base (it used to throw) | `snapshot.ts` (`ensureDifferential`) | snapshot "a profile with an empty differential has the snapshot of its base" |

### 10.3 Before -> after

Package baselines, totals over the six packages (before = commit `f0a7cb0`):

| roundtrip | before | after |
| --- | ---: | ---: |
| rows lost | 113 | 106 |
| rows the source does not have | 106 | 106 |
| definitions with other rows | 120 | 118 |
| definitions with another order of the paired rows | 9 | 9 |
| definitions that are not a fixpoint | 112 | 107 |
| definitions a second roundtrip still changes | 11 | 10 |
| field distance / leaf distance | 4650 / 5164 | 4636 / 5150 |

| snapshot | before | after |
| --- | ---: | ---: |
| not generated | 4 | 4 |
| shipped rows missing (including the 94 rows of the 4 not generated) | 171 | 164 |
| generated rows the shipped snapshot does not have | 45 | 45 |
| definitions with other rows | 29 | 28 |
| definitions with another order of the paired rows | 27 | 27 |
| definitions with a row without min or max | 99 | 0 |
| field distance / leaf distance | 32840 / 167500 | 32201 / 166857 |

No number and no list of any package grew. The same change measured by the scripts of
§1 (`measure-roundtrip.ts`, `measure-snapshot.ts`, default mode): source rows lost
113 -> 106, schema fixpoint 740 -> 745 of 852; snapshot ids missing 77 -> 70, semantic
field differences 31511 -> 30914, generated rows without cardinality 190 -> 0.

Marked cases: 36 of 106 when the suites were added (27 roundtrip, 9 snapshot); 30 of
108 now (26 and 4).

### 10.4 What the marked cases say is still open

Roundtrip (26; 25 after §11): fields FHIRSchema does not carry or the reverse does not
write — `binding.description`, `constraint.xpath` / `source`, `type.profile` (kept since
§11),
`slicing.description`, `short` and documentation of the root row, header metadata
(`status`, `abstract: false`, `id`, `title`, `date`, `publisher`, `fhirVersion`,
`experimental`, `context`); rows the reverse adds — the parent of a nested row, the
extension slot, the sliced element of a re-declared slice; rows it changes —
`max: '*'` added to `min: 2`, `min: 0` added to a slice that states only `max`, a `type`
added next to `pattern[x]`, a prohibited row moved to the end of its parent; a type
slice of a choice comes back as a typed variant; the `.value` row of a primitive type;
a logical model whose `type` is a url; the first slice of an extension leaking onto the
slot (Q5).

Snapshot (4): the minimum stated on a typed variant does not reach its type-slice row;
the slicing stated on a `value[x]` row is not in the snapshot; `min` / `mustSupport` of
a re-declared slice also land on the sliced element; the constrained child of a
single-typed choice is written after the other children of the type.

Closed since (FHIR-103, cases no longer `knownGap`): `slicing.description`; a logical model
whose `type` is a url; the slicing row of extension that gained `min 0`, `max *` and a type;
the slicing stated on a `value[x]` row (snapshot).

### 10.5 Open questions: status

| | question | status at `871ef78` | where |
| --- | --- | --- | --- |
| Q1 | Should a slice with `min > 0` make the sliced array required? | **open.** 18 sliced arrays in the six packages have a slice with `min > 0` and are not in `required` | §7 |
| Q2 | `Extension.extension 1..*` is not restored | **closed** (FHIR-108 review): the slot row gets its stated `min` / `max` back | §7 |
| Q3 | Should `translate()` keep `max: 1` when a profile states it? | **decided and done** (`803254b`, `CONVERTER_VERSION` 4) | §8.5, §9.2 |
| Q4 | Which typed variants of a choice did a profile declare? | **open, not done.** `generateSnapshot` still reads the chain differentials for it, so a snapshot is not yet a function of the merged schema alone | §8.5 |
| Q5 | The first slice of an extension slot leaks onto the slot | **decided and done** (§13, `CONVERTER_VERSION` 10): the slot is left empty; the three tests that asserted the old behaviour were declared obsolete by the user and rewritten | §9.4, §13 |
| Q6 | Should a snapshot repeat `ele-1` / `ext-1` on every row? | **open, not done.** The default snapshot is documented as lean | §9.4 |

The counts for Q1 and Q2 were re-measured at `871ef78`.

## 11. Change: the profile of a type is kept (`CONVERTER_VERSION = 8`)

`ElementDefinition.type.profile` on a type other than Extension (R-F14 of §2.3: 75 rows
in the six packages, 60 of them `Quantity` with `SimpleQuantity`) was dropped by
`translate()`. It is now kept next to the type name: `{ type: "Quantity", profiles:
["…/SimpleQuantity"] }`. `type` still names the FHIR type. Design: DESIGN.md §3.4, §5.3.

| where | what changed |
| --- | --- |
| `translate()` | writes `profiles`; on a `value[x]` row each profile goes to the variant of its own type; a Reference keeps both `profiles` and `refers` |
| `toStructureDefinition()` | writes it back to `type[].profile` |
| `mergeFHIRSchema` | `profiles` follows `type`: a layer that restates the type without profiles drops the inherited ones. `us-core-medicationdispense` re-types `MedicationDispense.quantity` as a plain `Quantity`, and its shipped snapshot has no `SimpleQuantity` (the one such row in the six packages) |
| validator | the profile's schema joins the set at that node; a missing profile is `fs701` as a warning (error with `strict`) and the node is still validated by its type; of several profiles on one type the ones the value conforms to are applied, and a value that conforms to none is `fs704` (DESIGN.md §5.3); a profile of a primitive type is not applied and is listed in `result.notChecked` |

Measured, before (`871ef78`) -> after:

| | before | after |
| --- | ---: | ---: |
| roundtrip: semantic field differences (`measure-roundtrip.ts`) | 3796 | 3726 |
| roundtrip: matched rows with a semantic difference | 3006 | 2936 |
| snapshot: semantic field differences (`measure-snapshot.ts`) | 30914 | 30635 |
| package baseline, roundtrip field distance | 4636 | 4566 |
| package baseline, snapshot field distance | 32201 | 31922 |
| snapshot rows whose `type.profile` differs from the shipped one | 284 | 4 |

Rows, ids and order are unchanged; no number and no list of any package baseline grew.
The 4 rows left are older causes: three extension slices that lose the extension's url
(`mcode-cancer-patient` `Patient.extension:birthsex`, two in
`cdex-sdc-questionnaireresponse`) and one type-sliced `value[x]`
(`hrex-parameters-member-match-out`).

Fixtures: 137 of 1717 schema files gain the key (384 elements; 61 of them in 27 schemas of
R4 core). One element has several profiles on a type.

Validator results on real schemas change: with R4 core, a `comparator` in
`Observation.referenceRange.low` is `fs207` and a violation of `sqty-1`. One imported
case changed its expectation: `fhir-tests/parameters-profiled-resource-invalid` now
reports the missing `name` at `parameter[0].resource`, where the Java validator reports
it (before, the case had to apply the Patient profile to the Parameters root by hand).

Tests: `test/unit/type-profiles.test.ts` (23), four roundtrip cases and three snapshot
cases; the `knownGap` mark "type.profile is lost" is removed (29 marks of 114 cases).
Checked by mutation: undoing each of the changes fails a test.

Not done:

- ~~"At least one of several profiles" is not checked~~ — done later: the value is
  walked on the side with each candidate, the ones it conforms to are applied, none is
  `fs704` (DESIGN.md §5.3, `test/unit/type-profile-choice.test.ts`). In the 17 packages
  of `.cache/ig-packages` one element out of 355 typed with a profile has several (SDC
  3.0.0, `Parameters.parameter:in.resource`).
- **A profile of a primitive type** is not applied (a primitive value is checked in code).
  In the fixtures the 20 such elements all name the type's own definition (a German
  logical model writes `code` with profile `…/StructureDefinition/code`), which adds
  nothing.

## 12. Change: what a profile leaves to its base (`CONVERTER_VERSION = 9`)

A profile states only what it changes. Two rules have two parts that may be written in
different definitions of a chain; `translate()` sees one definition and used to drop or
blank the half it could not complete. Design: DESIGN.md §5.9.

| | the profile states | its base states | before | now |
| --- | --- | --- | --- | --- |
| binding | `binding: { strength: extensible }` | the value set | `translate()` dropped the binding; the base's `example` binding is never checked | kept as stated; completed with the value set of the nearest ancestor that has one |
| slice | the slice and its fixed / pattern values | the `slicing` row (discriminator) | the slice got `match: {}`; the validator then guessed `{ url: <slice name> }` and matched nothing | `match` is computed from the inherited discriminator |

Who completes: the validator (walking `base` from the node that states the incomplete
rule) and `mergeFHIRSchema` (so a merged schema and a generated snapshot have it).
`translate()` gained two things only: it keeps a binding without a value set, and it
keeps a `slicing` row that has no slice in the same differential (not on an extension
slot — `DomainResource.extension` would hand a slicing block to every extension slot).

Measured in the six packages:

| | count |
| --- | ---: |
| differential rows whose binding states a strength and no value set | 30 |
| … with a value set in the base chain (the rule becomes checkable) | 4 — `Observation.code` in two US Core profiles, two versions |
| … in a base definition with no value set anywhere (`example` 22, nothing to check) | 26 |
| slices (not on an extension slot) with an empty `match` in the profile's own schema | 90 |
| … that get a `match` from the chain | 25 |
| … discriminator of type `type` / `profile` (no `match` is computed) | 14 |
| … `value` / `pattern` discriminator, no value at its path in the slice | 33 |
| … no discriminator anywhere in the chain | 18 |

On real schemas (US Core 8.0.0, checked by running): `us-core-observation-lab` with a
`laboratory` category used to get `fs902` for the required slice `category:us-core` and
now does not; a code outside `observation-codes` in `Observation.code` used to pass
unasked and is now `fs503` (warning), `fs502` (information) under
`us-core-simple-observation`.

Before (`b20a29a`) -> after:

| | before | after |
| --- | ---: | ---: |
| package baseline, roundtrip field distance | 4566 | 4562 |
| package baseline, snapshot field distance | 31922 | 31911 |
| snapshot rows where the binding strength differs from the shipped one | 19 | 8 |

Rows, ids and order unchanged; no number and no list of any package baseline grew. The
8 rows left are another cause: a binding on a `value[x]` row of an mCODE profile that is
not merged onto the row (S-F of §3.3).

Fixtures: 119 elements in 71 of 1717 schemas now carry a binding without a value set
(most are `example` bindings of base definitions that never had one); 242 `slicing`
blocks without slices in 86 schemas.

Tests: `test/unit/inherited-parts.test.ts` (21), three roundtrip and two snapshot example
cases. Checked by mutation: undoing each change fails a test.

Pinned as known gaps (four tests marked `it.failing` in
`test/unit/inherited-parts.test.ts`, two on a small model and two on the published
profiles): a correct blood pressure under R4 `bp` gets `fs902` twice, and
`us-core-observation-lab` with a second category gets `fs205` — there the pattern of the
slice row `category:us-core` also lands on `category` itself, a translator fault older
than this work (2 elements in the six packages).

Not done — the 47 slices that still have no `match` (rows 4 and 5 of the table). A
minimum on such a slice is reported as `fs902` on correct data. They need a classifier
that reads the discriminator directly (`type`, `profile`, `exists`) and one that follows
a discriminator path through a nested slice; both are validator work, not converter.

## 13. Change: a slice row that opens its element (`CONVERTER_VERSION = 10`)

A differential may state a slice with no row for the element it slices:
`Patient.extension:race` with no `Patient.extension` row, `Observation.category:us-core`
with no `Observation.category` row. `translate()` wrote what that row states onto the
element itself as well as into the slice — so the slice's `max`, `url`, `type`, `pattern`
and flags held for every item of the array. This is Q5 of §9.4, and the same fault outside
extension slots.

Now the row goes into the slice only. The element entry keeps its place among the rows
(`index`) and nothing else; a slice row with `min: 1` still puts the element into the
parent's `required` (unchanged — Q1 is about the other cases). A slice row of a choice
(`born[x]:BornAge`) is left as it was: `choices` / `choiceOf` are what makes the element a
choice.

A second, smaller thing came out of the same code path: a child row that repeats the name
of its slice (`path: Patient.telecom.system, sliceName: phone` under `telecom:phone` — one
imported case writes rows this way, and one row in the 17 cached packages) used to rely on
that leak to reach the slice. It is now recognised as a plain child of the slice; a real
nested slice of the same name is told apart by its element id.

Measured in the 17 cached packages (3138 definitions): 355 slice rows open their element,
327 of them on an extension slot; 117 state `min > 0`.

On real schemas, checked by running:

| data | before | now |
| --- | --- | --- |
| `us-core-patient` 5.0.1 with race and ethnicity | `fs302` at `extension` | valid |
| … with race twice | `fs302` at `extension` | `fs902` for the slice `race` |
| `us-core-observation-lab` 8.0.0, categories `laboratory` + `vital-signs` | `fs205` on the second | valid |

Before (`af34f6b`) -> after, package baselines: roundtrip field distance 4562 -> 4546,
snapshot 31911 -> 31901; rows, ids and order unchanged; nothing got worse. Snapshot rows
with an invented `pattern[x]`: 24 -> 19. In the fixtures one extension slot still carries
a `max` — `KBV_PR_MIO_DIGA_Composition`, where the profile itself writes
`Composition.extension 1..1`.

Tests: `test/unit/slice-row-opens-element.test.ts` (15); the three "extension
cardinality" tests of `test/unit/converter.test.ts` rewritten to the new behaviour (they
asserted the slice's bound on `elements.extension`); the case
`rh/extension_test::test_multiple_extensions` in `us-core.yaml` is no longer skipped; the
`it.failing` mark for the second category is removed. Checked by mutation.

## 14. Change: slices that were not recognised (`CONVERTER_VERSION = 11`)

After §12 and §13 a slice with an empty `match` was still matched by a guess,
`{ url: <slice name> }` — a convention that holds for extensions — so no item was ever
counted for it and a minimum on it was reported as `fs902` on correct data. Three changes;
the first is in the translator, the other two in the validator. Design: DESIGN.md §10.1.

| | what | who |
| --- | --- | --- |
| a value under a nested slice | a `value` / `pattern` discriminator whose path leads through an element that is itself sliced: the value is taken from the one required slice (min ≥ 1) of that element. R4 `bp`: `component` sliced by `code.coding.code`, the code stated under `coding:SBPCode` 1..1 | `translate()`, `mergeFHIRSchema`, validator — all through `buildSliceMatch` |
| a resource slot sliced by `type` | `Bundle.entry` sliced by `resource`: the slice is recognised by the resource type its schema names. Only with `type` as the single discriminator and no two slices of the same type | validator (needs `ctx.resolve`) |
| a slice that cannot be recognised | its cardinality is not checked, closed slicing does not reject an item that may belong to it, and the slice is listed in `result.notChecked` | validator |

Non-extension slices of the 641 profiles of the six packages, in the merged schema:

| | before (§12) | now |
| --- | ---: | ---: |
| recognised by a computed `match` | 147 | 149 |
| recognised by resource type (validator) | 0 | 11 |
| no `match`: matched by a guess, so a required one was reported as missing | 65 | 0 |
| no `match`: not checked, listed in `notChecked` | 0 | 52 |

The 52: a `value` / `pattern` discriminator with no value at its path (27), one whose path
goes through `resolve()` / `ofType()` (4), no discriminator anywhere in the chain (18),
`profile` (3). They need the operation "does this node conform to profile X".
(Since then the ones that go through `resolve()` are recognised by the target of the
reference, when the target is at hand — DESIGN.md §10.1.)

On real schemas, checked by running: a correct blood pressure under R4 `bp` got `fs902`
twice and is valid now (without a systolic component it is still `fs902`);
`mcode-patient-bundle` with a Patient entry got `fs902` for `entry:cancerPatient` and is
valid now (without one it is still `fs902`). The imported case `fhir-tests/bnd-slicing-cgm`
(ten slices of type Observation, two discriminators) is why the type rule is limited to a
single discriminator: with it applied there, one Observation fell into all ten slices.

Package baselines: unchanged (the `match` is not part of a snapshot row).

Tests: `test/unit/slices-not-recognised.test.ts` (13); the two `it.failing` marks for the
nested slice are removed and the tests assert both directions. Checked by mutation:
undoing each of nine parts of the change fails a test.

## 15. Change: the type of an element is one more base (snapshot generator)

Not a change of `translate()`: `CONVERTER_VERSION` stays 11.

A profile that reaches into an element of a complex type states only what it changes:
US Core says `mustSupport` about `Patient.name.given` and nothing else. The generator
built that row from what the profile said and took from the type only the type entry and
the documentation — not cardinality, binding, flags, invariants. The row came out with the
defaults: `0..1` for an array, no binding on `name.use`, `0..1` and no `txt-1` / `txt-2` on
`CarePlan.text.div`. A child the profile did not name was right: its row is copied from
the type whole.

The fix is the merge that already folds the base chain (docs/snapshoting.md, step 3a):
the type's schema is merged under the element, `merge(type, element)`, before the schema
becomes rows. In a schema what the profile did not say is absent, so nothing has to be
guessed; in a row an unsaid `max` is already `1`.

Measured, generated snapshot against the shipped one, 23120 rows, fields a validator acts
on:

| | before | now |
| --- | ---: | ---: |
| rows that differ because of us | 643 | 483 |
| … a named child of a type without the type's `min` | 120 | 20 |
| … without the type's `max` (an array as `0..1`) | 36 | 0 |
| … without the type's binding | 26 | 3 |
| … without the type's `isModifier` / `mustSupport` | 25 | 15 |
| … without the type's invariants | 7 | 5 |
| package baselines, field distance | 31901 | 31089 |
| package baselines, detail distance | 166399 | 165506 |

No field of any row that was right became wrong (checked row by row against the previous
generator, with and without `preserveSource`). 19 rows changed and are still not equal to
the shipped ones: 17 now have the binding but not its `description`, 2 have `txt-1`,
`txt-2` but not `ele-1` — both are things a schema does not carry (§10.4).

Two things tried and dropped, both measured:

- **Merging every child of the type, not only the named ones.** Then the rows of the
  unnamed children come from the schema too, and a schema does not carry what a row has:
  `definition` wrong on 3260 rows, `mapping` on 3245, `comment` on 2150, the type entry on
  1027. So the unnamed children stay rows copied from the type (step 6), and the two
  mechanisms stay: the merge for what the profile names, the copy for the rest.
- **Taking the child's `type` from the type's schema.** `Extension.url` is written as
  `System.String` with a fhir-type extension; a schema keeps `uri`. The type entry is
  filled from the type's row in step 6, as before.

The group as a whole (rows whose shipped value is the one the type states) went from 193
rows in 85 definitions to 35 in 13. Not all of the 35 were examined. Seen among them: the
child comes not from the type but from a **profile of the type** —
`Specimen.identifier:bodyStructureIdentifier.value` is `1..1` because the slice is typed
`Identifier(mcode-body-structure-identifier)`; and a `value[x]` narrowed to one type
(§10.4). The same merge with the profile as the base would cover the first; not done
here.

Tests: `test/unit/snapshot-type-merge.test.ts` (11). Checked by mutation: undoing each of
seven parts of the change fails a test.

## 16. Change: modes `minimal` / `all`, the whole binding (`CONVERTER_VERSION = 12`)

The goal this starts: a schema that carries **everything** an ElementDefinition says, so
that the snapshot generator can work on schemas alone (§15 had to keep copying rows of
the type because a schema did not carry what a row has). Done field by field; this is the
first step.

**Modes.** `translate(sd, { mode })`, and the same option on `generateSnapshot`:

| | `minimal` (default) | `all` |
| --- | --- | --- |
| what a validator acts on | yes | yes |
| `short` | yes | yes |
| `binding`, whole | yes | yes |
| `definition`, `comment` | no | fields of the element |
| `requirements`, `alias`, `mapping`, `condition`, `example`, `id`, element extensions | no | under `fhir`, to be moved to fields one by one |

`{ preserveSource: true }` is gone: it is `{ mode: 'all' }`.

**Binding** (`src/converter/binding.ts`). The schema had `strength`, `valueSet` and the
name; `description` and every other extension were dropped. Now nothing is: native fields
are copied (`description`, R5 `additional`), two extensions become fields — `bindingName`,
`isCommonBinding` — and any other extension stays under `binding.extension` as written
(the build tools' `definition`). Further value sets (`maxValueSet`, `minValueSet`, R4
`additional-binding`): §17.
Fields are written in the order of the source and read back in that order, so the
extensions come back in their original order.

Inheritance is left **as in published snapshots**, measured on 17 packages, 331 bindings a
profile restates: the profile's binding replaces the base's whole (325 of 325 that state a
value set: the base's name, description, `isCommonBinding`, `maxValueSet` are all gone
from the shipped snapshot); a profile that states only the strength takes the value set
from the base and nothing else (6 of 6). That is what the merge already did.
Considered and not done: merging by key (a profile would inherit name, description and
`maxValueSet`), and "the stricter strength wins". Both are closer to what a profile may
legally do — it cannot loosen its base — and both differ from the published snapshots.
The validator is not affected either way: it checks the binding of every layer as a rule
of its own (DESIGN.md §5.5). It does not read `maxValueSet` / `additional` yet.

**The root row.** Only its invariants reached the schema. Its `short` is now at the top of
the schema, and `definition`, `comment` in mode `all`; a primitive type too. A new type
(`derivation: specialization`) does not take these three from the type it is derived
from — `code` has no comment in its published snapshot, `string` has one; a profile
inherits them.

Measured, six packages. `SD → schema → SD`, 9588 source elements, how many lose or change
the field:

| field | `minimal` before → now | `all` before → now |
| --- | ---: | ---: |
| `binding` | 1229 → 3 | 1229 → 3 |
| `short` | 688 → 5 | 688 → 5 |
| `definition` | (dropped by design) | 717 → 3 |
| `comment` | (dropped by design) | 289 → 3 |
| elements that come back exactly as written | 0 → 0 | 6049 → 7262 |

Package baselines: roundtrip field distance 4546 → 2638, snapshot 31089 → 26740; nothing
got worse. Row by row against the previous generator, no field that was right became
wrong; in the generated snapshots `binding` is now equal to the shipped one on 3064 more
rows (`minimal`) / 3519 (`all`), `short` on 831.

What `all` still loses, same measure (elements of 9588) — the list to go through next:

| what | elements |
| --- | ---: |
| `id` of a non-root element | 549 |
| root row: cardinality changed (`Group 1..1` → `0..*`); `mapping`, `isModifier`, `mustSupport`, `alias`, extensions | 186; 317, 78, 70, 41, 43 |
| extensions inside `type`; order of `targetProfile` | 161; 226 |
| inside `constraint`: `xpath`, `source`, extensions, `requirements` | 167, 10, 6, 3 |
| a stated default: `min: 0`, `mustSupport: false` | 266, 14 |
| `slicing.description`; the `slicing` block of an extension slot | 14; 8 |
| the element as a whole | 102 |
| fields that come back and were not in the source: `min`, `max`, `type` | 200, 208, 135 |

The 3 bindings and the 5 / 3 / 3 `short` / `definition` / `comment` left: bindings on the
root row of `Age`, `Distance`, `Duration`, and rows of `Composition.subject` and
`Observation.valueQuantity.comparator` that are lost as a whole.

Still different from the shipped snapshot in a binding, 182 rows (`minimal`): 133 have an
`isCommonBinding` the shipped row does not (the base definitions state it in their
differential, their own snapshot row has it, a profile's snapshot row does not — not
examined further); 39 are a profile's binding without the name the shipped row has
(§10.4, an older cause). Not fixed here: 5 rows where a profile binds `value[x]` without
listing types and the generated snapshot keeps the base's binding (14 such rows in the
differentials; mCODE `Observation.value[x]`).

Tests: `test/unit/binding.test.ts` (17); the two `preserve-source-*` test files are
`mode-all-element` / `mode-all-header`; roundtrip cases for a binding with a description
and for `short` on the root row are no longer known gaps. Checked by mutation: undoing each
of twelve parts of the change fails a test.

## 17. Change: one binding shape for every FHIR version (`CONVERTER_VERSION = 13`)

A further value set of a binding is written differently in each FHIR version:

| | R4, R4B | R5 | R6 |
| --- | --- | --- | --- |
| maximum | extension `elementdefinition-maxValueSet` | `additional { purpose: maximum }` | same |
| minimum | extension `elementdefinition-minValueSet` | `additional { purpose: minimum }` | same |
| any other purpose | tools extension `additional-binding` (parts `purpose`, `valueSet`, `documentation`, `usage`, `any`, `key`) | `additional { purpose, valueSet, documentation, shortDoco, usage, any }` | the same plus `key` |

Counted in the cached base definitions (snapshots): `maxValueSet` on 162 elements of R4
and 158 of R4B, 0 of R5 and R6; `additional` with `maximum` 0 / 0 / 4 / 4. (Most R4
elements with a maximum were rewritten rather than moved: `Account.language` is
`preferred languages` + max `all-languages` in R4 and `required all-languages` +
`starter: languages` in R5. Seen on four `language` elements; the rest not examined.)

The schema now has **one** shape, R6's: `binding.additional: [{ key?, purpose, valueSet,
documentation?, shortDoco?, usage?, any? }]`. translate() turns the R4 extensions into
entries; an extension written in a way an entry cannot hold (an unknown part, an `id`,
another value type) is left under `binding.extension` as it is. So an R4 and an R6
definition that say the same give the same schema binding.

The way back needs the version: `toStructureDefinition(schema, { fhirVersion })`. From 5
on `additional` is written natively; before, as extensions — a bare maximum / minimum as
the HL7 extension, anything else as the tools extension. With no version given, the
`fhirVersion` kept by mode `all` is used, else the R4 way, which every version accepts.
`generateSnapshot()` passes the version of the definition it is given.

Measured, bindings of non-root elements that come back equal, with the version passed /
without:

| package | bindings | with version | without |
| --- | ---: | ---: | ---: |
| r4.core 4.0.1 | 1130 | 1129 | 1129 |
| r4b.core 4.3.0 | 1294 | 1292 | 1292 |
| us.core 8.0.0-ballot | 114 | 112 | 112 |
| r5.core 5.0.0 | 1491 | 1491 | 1465 |
| r6.core 6.0.0-ballot4 | 1390 | 1387 | 1359 |

The ones that do not come back are bindings on rows that are lost as a whole (a
`value[x]` row without types, a `value[x]:valueQuantity` slice row) — not this change.
Package baselines: unchanged.

**From chat.fhir.org** (statements of people, not the specification; local mirror):

- `binding.additional.key` exists from R6 ballot 3; R5 to R6 ballot 2 have `additional`
  without a key; R4 needs an extension (Chris Moesel, #shorthand, 2025-08-01). The cached
  R6 ballot4 `ElementDefinition` has the element: "Unique identifier so additional
  bindings to be matched across profiles". None of the 33 additional bindings of R6
  ballot4 core states a key.
- The tools `additional-binding` extension is the one to use in R4; it was not moved to
  the extensions pack and replaces the cross-version extension (Grahame Grieve,
  #IG creation, 2025-10-06). Its `key` part is `valueId` (seen in an R4 profile quoted in
  #tooling, 2026-07-20). The cross-version extension
  (`…/5.0/StructureDefinition/extension-ElementDefinition.binding.additional`) is not
  turned into an entry here; it is in none of the 17 cached packages.
- `elementdefinition-maxValueSet` is deprecated from version 5.2.0 of the extensions pack
  (#IG creation, 2025-02).
- **Inheritance of additional bindings goes by key**: "Additional binding has a 'key'. If
  you're constraining a binding, leave the key the same and your binding will override the
  one there. … Beyond that, all bindings continue to apply", and an inherited one cannot
  be removed (Lloyd McKenzie, #IG creation, 2026-03-12).

The last point is implemented in the merge (`mergeAdditionalBindings`, decided with the
user: follow the meaning, not the published snapshot). A binding a profile states still
replaces the name, the description and `isCommonBinding` of its base (§16), but the
`additional` entries of the base continue to apply:

- an entry with the `key` of an inherited one overrides it, in its place;
- a keyless entry with the purpose and the value set of an inherited keyless one replaces
  it (so restating is not listing twice);
- any other entry is added. Nothing is withdrawn.

Since R4 `maxValueSet` is an `additional` entry now, this reaches R4 profiles too. In the
six packages three generated snapshot rows change, all the same element:
`Patient.communication.language` of US Core 6.1.0, US Core 8.0.0-ballot and mCODE. The
base has `preferred languages` + max `all-languages`; the profile states `extensible
simple-language`; the generated row now keeps `maxValueSet: all-languages`, the published
one does not. This is a **deliberate difference** from the published snapshots (package
baseline, snapshot field distance 26740 → 26743). No other row of the six packages
changes, in either mode. The R5 / R6 key rule itself has nothing to be measured on: no
profile in the cached packages restates a binding whose base has a keyed `additional`.
The validator does not read `additional` yet.

Tests: `test/unit/binding.test.ts` (32). Checked by mutation: undoing each of eleven
parts of the shape change and each of seven parts of the inheritance rule fails a test.

## 18. Change: the root row (`CONVERTER_VERSION = 14`)

The root row of a definition is the first row of the differential, the one whose path has
no dot: `Patient`, `Extension`. It describes the type itself. Of it only the invariants
(and, since version 12, `short` / `definition` / `comment`) reached the schema; the
reverse converter invented the rest — `0..1` for every extension, `0..*` for anything
else.

### What the root row means

Its cardinality is **not** "how many times the type occurs". It bounds every *use* of the
type. From chat.fhir.org — statements of people, not the text of the specification:

- "the cardinality on the root element of an extension is called the 'base cardinality'.
  the cardinality where an extension is used — either in an instance, or in a profile
  referencing the extension — must be consistent with the extension's base cardinality.
  e.g if the extension is 0..1, it can't appear more than once on an instance"; for a
  resource "it doesn't really mean anything" — Grahame Grieve, 2023-11-17,
  [fhir/infrastructure-wg › Functional meaning of the cardinality of the resource name](https://chat.fhir.org/#narrow/stream/fhir%2Finfrastructure-wg/topic/Functional%20meaning%20of%20the%20cardinality%20of%20the%20resource%20name%20i).
- "The cardinality of the root element places limits on what the cardinality can be when
  referencing that type. So if you define an extension whose root cardinality is 0..1,
  you're not allowed to reference it with a cardinality of 0..*" — Lloyd McKenzie,
  2018-12-11,
  [implementers › cardinality of root elements](https://chat.fhir.org/#narrow/stream/implementers/topic/cardinality%20of%20root%20elements).
  The same thread shows it was not settled then: the specification said "min/max optional
  (irrelevant)" (Grahame Grieve, who added "but I do agree with Lloyd's interpretation");
  Chris Grenz held that a snapshot generator and a validator are to ignore the root
  cardinality; the .NET snapshot generator applied it as a bound (Michel Rutten); and
  Lloyd McKenzie on instances: "The validator could [complain] but that would mean
  inferring (and possibly locating) the extension profile based on the url."
- "For all resources and data types, the root cardinality is always 0..*. However, some
  extension profiles will tighten the cardinality of the root to 0..1 or 1..1" — Lloyd
  McKenzie, 2018-09-20,
  [implementers › root node min/max](https://chat.fhir.org/#narrow/stream/implementers/topic/root%20node%20min%2Fmax).
- "The definition of the extension sets the maximum (can this extension repeat or not?) as
  well as the minimum (if used in a profile, must it be mandatory?) … It's very rare for
  the minimum to be set to 1" — Lloyd McKenzie, 2017-12-15,
  [implementers › Mandatory Extensions](https://chat.fhir.org/#narrow/stream/implementers/topic/Mandatory%20Extensions).

Measured on the 17 cached packages, 3166 definitions with a snapshot — the root row of the
snapshot:

| kind | root cardinality |
| --- | --- |
| extension (1578) | `0..1` 965, `0..*` 604, `1..1` 8, `1..*` 1 |
| resource (708) | `0..*` 702, `1..1` 6 |
| data type (234), primitive (103) | `0..*` all |
| profile of a resource (480) | `0..*` 407, `1..1` 73 |
| profile of a type (21) | `0..*` all |
| logical model (42) | `0..*` 41, `1..1` 1 |

No root row states a maximum other than `1` or `*`, or a minimum above 1.

The bound holds in practice: of 671 uses of an extension in a profile (a slice of
`extension` whose definition is in the cache) the slice's max is within the root max of
the definition in 665; the 6 that exceed it — the four looked at are in
`hl7.fhir.uv.sdc` 3.0.0 (`Questionnaire.extension:entryMode 0..*` over `EntryMode 0..1`).
A profile that states no cardinality on its root row has the base's in its published
snapshot: 433 of 434.

The other fields of a root row: `isModifier` is `true` on 7 extensions and nowhere else
(a modifier extension); `mustSupport` is `true` 3 times; a `binding` is on the root row
of 15 data types (`Age`, `Distance`, `Duration`, … bind their units there).

### The decision

The top of a schema is its root node, so what the root row says is stored there, **by its
meaning** and **only when the row states it**:

| root row | schema |
| --- | --- |
| `max` `1` | `repeats: false` — the type may be used once |
| `max` `*` | `repeats: true` |
| `min` 1 | `mandatory: true` — where it is used, it must be present |
| `min` 0 | `mandatory: false` |
| no `min` / no `max` | nothing: as the base says |
| `isModifier`, `isModifierReason`, `mustSupport`, `binding` | the same fields, as on any element |

Two flags, not `min` / `max` numbers, because the two questions are the only ones a root
row asks — may it repeat, must it be present — and no root row in the 17 packages says
anything two flags cannot (decided with the user; the alternative was an explicit
`use: { min, max }`). A root `max` of `0` would be `repeats: false`, a maximum such as `3`
`repeats: true`: neither occurs.

Inheritance needs no rule of its own: the top of a schema is merged like any node, so a
profile that states nothing gets `repeats` / `mandatory` from its base.

`toStructureDefinition()` writes the root row from these fields and invents nothing: a
profile whose root row gave no cardinality gets none back; a complete description (a base
definition, a snapshot) gets `0..*` for what no layer said — the cardinality of the root
of every chain. In mode `all` the root row of a generated snapshot states `isModifier`
(`false` unless said), as every published one does (3166 of 3166).

### Measured

`SD → schema → SD`, six packages, 844 root rows, mode `all` — rows that lose or change the
field:

| field | before | now |
| --- | ---: | ---: |
| `max` | 163 of 671 | 0 |
| `min` | 23 of 673 | 0 |
| `isModifier` | 78 of 78 | 0 |
| `mustSupport` | 70 of 70 | 0 |
| `binding` | 3 of 3 | 0 |
| `isModifierReason` | 2 of 2 | 0 |

A repeatable extension came back `0..1` 144 times; a profile with no root cardinality got
an invented one 171 times. Generated snapshots, root row against the shipped one: `max`
180 and `min` 23 differences gone; in mode `all` `isModifier` 849 more rows equal. Package
baselines: roundtrip field distance 2638 → 1939, snapshot 26743 → 26444; nothing got
worse; no field that was right became wrong.

Still lost on the root row in mode `all`: `mapping` (317), `alias` (41), element extensions
(43), `condition` (2), `id` (844), and what a constraint loses anywhere (`xpath`, 92 of 110
root rows with invariants).

### Not done

The validator does not act on any of this yet:

- an extension used more often than its definition allows (`repeats: false`) — the
  definition has to be found by the url, which the validator already does for the
  content of an extension;
- a modifier extension outside `modifierExtension`, or a non-modifier inside it;
- the binding of a root row: checked by running — `Condition.onsetAge` with a unit
  outside `age-units` makes no terminology call, before or after this change.

Tests: `test/unit/root-row.test.ts` (21); three roundtrip cases are no longer known gaps
(a repeatable extension, a root row with no cardinality, a differential with no root
row). Checked by mutation: undoing each of fourteen parts of the change fails a test.

## 19. Change: system types (`CONVERTER_VERSION = 15`)

The whole of it — what a system type is, the schema shape, the validator rule, the
research with links — is in [system-types.md](system-types.md). Here: the numbers.

`translate()` replaced a FHIRPath system type by the FHIR type of its fhir-type extension
(`Extension.url`: `type: 'uri'`), and dropped the `value` row of a primitive type. Now the
system type is the type, the FHIR type is `fhirType` when it is not the obvious one, and
the `value` row of a primitive is kept under `value`.

| measure, six packages | before | now |
| --- | ---: | ---: |
| base definitions: type entries with a system type that come back as written (R4 / R5 / R6) | 0 of 23 / 24 / 24 | 23 / 24 / 24 |
| roundtrip: source rows lost | 106 | 86 |
| roundtrip: definitions whose rows differ | 118 | 99 |
| roundtrip: field distance | 1939 | 1813 |
| snapshot: shipped rows we do not generate | 164 | 144 |
| snapshot: definitions whose rows differ | 28 | 8 |
| snapshot: field distance | 26444 | 25209 |
| snapshot: rows with a system type whose type entry equals the shipped one | 0 of 2329 | 2159 |

The 20 rows are the `value` rows of the 20 primitive types of R4. The 170 system-type rows
that still differ are differences of the packages themselves (system-types.md, "What still
differs").

Validator: nothing changed for data that was valid or invalid before — a value of a
system type is checked as its FHIR type, which is what the schema used to state directly.
New: `fs403` (rule `system-value`), off by default. The FHIRPath engine gives the same
results on 15 expressions over `id` and `extension.url`.

Tests: `test/unit/system-types.test.ts` (22). Checked by mutation: undoing each of sixteen
parts of the change fails a test.

## 20. Change: reference targets keep their order (`CONVERTER_VERSION = 16`)

`translate()` sorted `refers` alphabetically. The sort is in the code since its first
commit (`f992d52`) and comes from the Clojure original, where the targets were a set (the
neighbouring `required` still says so in a comment: "Clojure uses sets which get sorted
when converted"). It was not a design decision — DESIGN.md never mentioned it.

The order means nothing to a validator: a target is in the list or it is not. But it is
what the definition says, and it is not alphabetical: of 403 lists with two or more
targets in the differentials of the six packages 103 are. `Account.subject` lists Patient,
Device, Practitioner, PractitionerRole, Location, HealthcareService, Organization.

Now the order of the source is kept; repeats are still removed.

| measure, six packages | before | now |
| --- | ---: | ---: |
| roundtrip: `type.targetProfile` order changed (R-F12) | 297 | 0 |
| roundtrip: field distance | 1813 | 1585 |
| snapshot: rows whose type entry equals the shipped one | — | 659 more |
| snapshot: field distance | 25209 | 24532 |

Nothing got worse. What was left in a type entry then: the `type-must-support` extension
on a type and on a target (§21), `hierarchy`, `aggregation`, `_profile`.

## 21. Change: reference targets are objects; `type-must-support` (`CONVERTER_VERSION = 17`)

`refers` was a list of canonicals. The `type-must-support` extension — on one target of a
reference (in `_targetProfile`) and on one type of a `value[x]` — had no place in a
schema and was lost: 152 of the 183 type entries that did not come back.

Now ([type-entries.md](type-entries.md)):

- `refers: [{ profile, mustSupport? }]` — the mark of a target is on the target;
- `typeMustSupport` on the variant element of a marked type.

Both have three states (`true`, `false`, absent), as in the source. The validator checks
nothing new; it throws on a `refers` that holds strings.

| measure, six packages | before | now |
| --- | ---: | ---: |
| roundtrip: rows whose type entry does not come back (of 6391) | 183 | 33 |
| roundtrip: field distance | 1585 | 1435 |
| snapshot: rows whose type entry differs from the shipped one (of 19019) | 585 | 345 |
| snapshot: rows the packages ship with a mark, type entry equal to the shipped one (of 315) | 0 | 288 |
| snapshot: field distance | 24532 | 24257 |

13 snapshot rows that were equal are not any more: rows of a single type of a choice in
US Core 6.1.0, shipped without the mark of that type; US Core 8.0.0-ballot ships the same
rows with it.
Not carried yet: `hierarchy`, `aggregation`. (`profile-element` is carried since
`CONVERTER_VERSION` 26 — §29; with it 30 rows of 6391 are left, not 33.)

## 22. Change: a choice row and a row of its variant are one element (`CONVERTER_VERSION = 18`)

A differential may have a row for a choice with its types and a row for one variant:

```
Observation.value[x]       type: Quantity
Observation.valueQuantity  minValueQuantity: 0 kg
```

The first row expands into a declaration (`value`) and a variant per type
(`valueQuantity`); the second names the same element. One replaced the other:

| the choice allows | before | now |
| --- | --- | --- |
| one type | the variant row was lost (`minValueQuantity`, `mustSupport`, …), whatever the order of the rows | one element: `type`, `choiceOf` and what the variant row says |
| several types | the variant kept its own row and lost `type` and `choiceOf` | the same one element |

What the variant row states wins over what the expansion copied from the choice row;
children and `required` of both are kept. `toStructureDefinition` gives back a row for
the choice and a row for the variant.

Measured: `translate()` of the 3176 StructureDefinitions of the 17 cached packages gives
the same schemas before and after — none of them writes a choice this way. The case is
the profile of the `obs-value-min` case of fhir-test-cases, where the limit on the
Quantity was lost before the validator saw it.

## 23. Change: a slice name stops at the first step that differs (`CONVERTER_VERSION = 19`)

A row inherits slice names and slicing from the row before it along the part of the
path they share (`Patient.telecom:phone` then `Patient.telecom.system` is inside the
slice `phone`). The comparison went step by step and did not stop at the first step that
differs, so a later step with the same NAME took the slice of an unrelated element:

```
Questionnaire.item.required.value.extension:requiredExpression
Questionnaire.item.repeats.value.extension                      ← another `extension`
Questionnaire.item.repeats.value.extension:repeatsExpression
```

`item.repeats.value.extension` was read as being in the slice `requiredExpression`, and
that slice was written a second time, under `repeats`.

| profile | element | before | now |
| --- | --- | --- | --- |
| SDC 4.0.0-ballot `sdc-questionnaire-behave` | `item.repeats.value.extension` | `requiredExpression`, `repeatsExpression` | `repeatsExpression` |
| | `item.readOnly.value.extension` | `repeatsExpression`, `readOnlyExpression` | `readOnlyExpression` |
| | `item.answerValueSet.value.extension` | `readOnlyExpression`, `answerValueSetExpression` | `answerValueSetExpression` |
| SDC 4.0.0-ballot `sdc-questionnaire-render` | `item.text.extension` | also `itemLabel-xhtml` (of `item.prefix`) | without it |
| | `item.answerOption.extension` | also `expression` (of `item.text`) | without it |
| SDC 4.0.0-ballot `sdc-valueset` | `…concept.designation.extension` | also `codeDisplay-xhtml` (of `concept.display`) | without it |
| kbv.basis 1.2.0 `KBV_PR_Base_Practitioner` | `birthDate.extension` | also `anzeigenameCode` (of `gender`) | without it |
| kbv.basis 1.2.0 `KBV_PR_Base_Medication` | `form.coding` | also `atcCode` (of `code.coding`) | without it |

The copy was a whole slice — its cardinality and, for a slice with a pattern, its match —
so the validator applied one element's slice to another: a second `cqf-expression` on
`item.repeats` could be counted against the limit written for `item.required`.

It takes a slice row that is the last row of its element, followed by a row whose path
has the same step names after the step that differs. A row for the sibling itself in
between (`Questionnaire.item.repeats`) resets the path, which is why most profiles never
showed it.

Measured: `translate()` of the 1732 StructureDefinitions of the 20 fixture packages —
these 5 schemas change, nothing else; of the 3176 of the 17 cached IG packages — none
(SDC 3.0.0 writes a row for each sibling).

## 24. Change: the STU3 shape of an element is read (`CONVERTER_VERSION = 20`)

STU3 writes three things of an ElementDefinition differently from R4 and later. The
converter read them as if they were R4, without an error and with a wrong schema:

| In a STU3 definition | Was translated to | Now |
| --- | --- | --- |
| `type.profile` is one uri, not a list | the url of an extension slice was its first CHARACTER: `"h"` — the slice never found its extension | the url |
| `binding.valueSetReference { reference }`, `binding.valueSetUri` | kept under those names; the schema had no `binding.valueSet`, so no binding was ever checked | `binding.valueSet` |
| `Reference` once per target: several `type` entries of one code | `choices` with the variant repeated (`productReference` twice) | one variant, the targets in order |

`src/converter/legacy-shapes.ts` brings a differential to the current shape before the
rest of the converter reads it; a definition already in the current shape goes through
as the same object. A `valueSetReference` that says more than `reference` (a display) is
kept next to `valueSet`.

Measured: `translate()` of the 3176 StructureDefinitions of the 17 cached IG packages —
no schema changes; of the 2977 of the 22 fixture packages — 225 of the 581 schemas of
the STU3 core (`hl7.fhir.r3.core` 3.0.2) and 37 of `basisprofil.de` 0.2.40, a STU3
package; nothing else. In the STU3 core after it: 914 of 938 bindings name a value set
(none did), no choice repeats a variant (33 did), no extension slice has the url `"h"`
(29 had).

### Not done

- **The reverse conversion writes the R4 shape.** `toStructureDefinition` of a schema
  made from a STU3 definition gives `type.profile` as a list and `binding.valueSet`.
- **The core definitions of STU3 state no `version`**, and the schema is given none:
  the Java validator knows them without a version too (`…/Patient|3.0.2` in
  `meta.profile` is "no definition found" there). An entry of `settings.replace`
  addresses such a schema as `url|` (docs/validator-config.md).
- STU3 is measured on the official suite only (docs/official-test-suite.md: 37 of 55
  runs agree), not on the examples of the specification.

## 25. Change: a restated `contentReference` leads to the type (`CONVERTER_VERSION = 21`)

A row with `contentReference` says "what this element holds is defined over there".
`translate()` wrote the target as `[<url of the definition being translated>, …path]`,
whatever the reference said:

| In | Written as | Was | Now |
| --- | --- | --- | --- |
| the definition of a type | `#Bundle.link` | `[…/Bundle, elements, link]` | the same |
| the definition of a type | `…/ViewDefinition#ViewDefinition.select` | `[…/ViewDefinition, elements, select]` | the same |
| a profile | `#CodeSystem.concept` (R4) | `[…/shareablecodesystem, elements, concept]` | `[…/CodeSystem, elements, concept]` |
| a profile | `…/CodeSystem#CodeSystem.concept` (R4B, R5) | `[…/shareablecodesystem, elements, concept]` — the part before `#` was dropped | `[…/CodeSystem, elements, concept]` |

With the profile as the target the validator held every rule of the profile on the
element at every depth; the Java validator holds them on the outer element only
(DESIGN.md §5.15, with the runs).

Measured: `translate()` of the 3176 StructureDefinitions of the 17 cached IG packages —
5 schemas change, nothing else, none throws: `shareablecodesystem` of the R4, R4B and
R5 core, `sdc-questionnaireresponse` and `sdc-questionnaireresponse-adapt` of SDC 3.0.0.
(`artifactassessment-content` restates a reference to `Extension.extension` on a
`value[x]`; its schema does not change.) The 583 published examples and the 1148
resources of the invariant measure give the same answers as before; so does every run
of the official suite (docs/official-test-suite.md).

A reference that is not `…#X.y` — no `#`, or more than one — is refused, as before:
`Invalid content reference`.

### Not done

- **The reverse conversion** writes the local form `#Type.path` whatever the source
  said (docs/reverse-converter-corner-cases.md §6).

### The extension `contentReferenceProfile` (`CONVERTER_VERSION` 22)

The extension that does carry the rules of a profile inward is read: its value becomes
`elementReferenceProfile` on the element, as written (DESIGN.md §3.9, §5.15). None of
the definitions of the 17 measured packages has it — no schema of them changes; the
profiles of the `content-reference-profile` cases of fhir-test-cases do.

## 26. Change: a slice stated as a whole value has a match (`CONVERTER_VERSION = 23`)

A slice may state its value on itself — `fixedContactPoint: { use: 'home' }`,
`patternIdentifier: { system: '…' }` — while the discriminator of the element points
inside that value (`value: use`). The match was computed only from values stated on
the children of the slice, so it stayed empty: `match: {}`. The validator cannot
recognise such a slice — no item is counted for it, its rules are not applied, it is
listed in `notChecked`.

Now the match is what the value holds at the discriminator path:

| Slice | Discriminator | `match` |
|---|---|---|
| `fixedContactPoint: { use: 'home' }` | `value: use` | `{ use: 'home' }` |
| `patternContactPoint: { use: 'home', system: 'phone' }` | `use`, `system` | `{ use: 'home', system: 'phone' }` |
| `patternIdentifier: { type: { coding: [{ system: 's', code: 'MR' }] } }` | `type.coding.code` | `{ type: { coding: [{ code: 'MR' }] } }` |
| the same, with two codings | `type.coding.code` | `{}` — which coding is meant is a guess |
| `fixedContactPoint: { use: 'home' }` | `system` | `{}` — the value says nothing there |

A value stated on the child itself (`telecom:home.use` with `patternCode`) still comes
first. `$this` is unchanged: it always meant the whole value.

Measured on the 35 fixture packages (3188 schemas, 3082 slices): 199 slices state a
value of their own, all of them under a `$this` discriminator — no match changes, no
schema changes. In fhir-test-cases one profile is written this way
(`ad-practitioner-profile`).

Compared with the Java validator: DESIGN.md §10.1, "A value stated as a whole" — Java
does not read the value from the slice and behaves differently when an item has another
value.

The reverse conversion is not touched: the slice row comes back with its `sliceName`,
cardinality and `fixedContactPoint` / `patternContactPoint` as written (checked on the
two profiles above).

## 27. Change: the extension `minLength` is kept (`CONVERTER_VERSION = 24`)

ElementDefinition has `maxLength` as a field; the minimum is the extension
`http://hl7.org/fhir/StructureDefinition/minLength` (`valueInteger`) on the row. The row's
extensions are dropped by `translate()` (mode `all` keeps them under `fhir.extension`,
where the validator does not look), so the limit was lost.

Now it is the field `minLength` of the element:

| Row | Element |
|---|---|
| `Patient.id` with the extension, `valueInteger: 20` | `id: { minLength: 20 }` |
| the same row with `maxLength: 30` | `id: { minLength: 20, maxLength: 30 }` |
| `Patient.multipleBirth[x]` narrowed to `integer`, with the extension | `multipleBirthInteger: { type: 'integer', minLength: 3 }` |
| the extension with a value that is not an integer | no `minLength` |

`toStructureDefinition()` writes the extension back on the row — before the extensions
mode `all` kept, and not a second time when it is among them. A row that states nothing
but the limit is still a row.

Measured: no definition of the 17 cached packages has the extension on a row (it
appears in two example Questionnaires of SDC 3.0.0, on items — data, not definitions),
so no schema of theirs changes. In fhir-test-cases one profile has it
(`patient-min-length-profile`).

The validator: DESIGN.md §5.11, "The length of a value".

## 28. Change: `mustHaveValue` and `valueAlternatives` in every version (`CONVERTER_VERSION = 25`)

Both are fields of an R5 ElementDefinition. A definition written before R5 states them
with the cross-version extensions on the row:

- `http://hl7.org/fhir/5.0/StructureDefinition/extension-ElementDefinition.mustHaveValue`
  (`valueBoolean`);
- `…/extension-ElementDefinition.valueAlternatives` (`valueCanonical`), one extension
  per alternative.

The R5 fields went through `translate()` as they were; the extensions were dropped
with the rest of the row's extensions. Now the schema has one shape for every version:

| Row | Element |
|---|---|
| R4, the extension `mustHaveValue`, `valueBoolean: true` | `active: { mustHaveValue: true }` |
| R4, two `valueAlternatives` extensions | `active: { valueAlternatives: [url1, url2] }`, in the order written |
| R5, `mustHaveValue: true`, `valueAlternatives: [url]` | the same two fields |
| R5, the extensions instead of the fields | neither field: there the fields are the way to say it, and the Java validator does not read the extensions either |
| a definition without `fhirVersion` | read the R4 way |
| `valueBoolean` that is not a boolean; an alternative without `valueCanonical` | left out |

`toStructureDefinition()` writes the fields for R5 and later (`fhirVersion` of the
options, or the one mode `all` kept) and the extensions otherwise — the way of
`binding.additional`. In mode `all` the extensions the row came with are not written a
second time.

Measured: no definition of the 17 cached packages states either, so no schema of
theirs changes. In fhir-test-cases two profiles do
(`patient-profile-value-present`, `patient-profile-value-alternative`).

The validator: DESIGN.md §7, "What a definition may ask of an element without a value".

## 29. Change: `profile-element` names an element of the profile (`CONVERTER_VERSION = 26`)

A row about an element without a type of its own (`Composition.section`, a
BackboneElement) may say it is built like an element of another profile: `type.profile`
names the profile, the extension `elementdefinition-profile-element` on that entry — in
`_profile`, by position — names the element by its id. The converter dropped the
extension, so the schema said "a BackboneElement that conforms to the profile of a
Composition", which means nothing.

| Row | Before | Now |
| --- | --- | --- |
| `profile: [lib]`, `_profile: [{ extension: profile-element = "Composition.section:codeA" }]` | `profiles: [lib]` | `profiles: ["lib#Composition.section:codeA"]` |
| two entries, the second with the extension | `profiles: [a, lib]` | `profiles: [a, "lib#…"]` |
| the extension with an empty id, or a value that is not a string | `profiles: [lib]` | the same |
| a canonical that already has a `#` | as written | the same: nothing is added |
| a Reference with `profile`, `_profile` and `targetProfile` | `_profile` lost | `profiles: ["ref#…"]` next to `refers` |

`toStructureDefinition()` splits each entry at the `#` (not at either end of it) into
`profile` and the extension in `_profile`; `_profile` is written only when an entry names
an element, with `null` where one does not.

Measured: in the 17 cached packages 5 schemas change — `example-composition` of the core
in R4, R4B, R5 and the two R6 builds, three slices each. The roundtrip baseline of R4
core: field distance 706 → 703, detail distance 816 → 813. In fhir-test-cases one profile
does it (`document-structure`, with `document-section-library`).

The validator: DESIGN.md §5.3, "An entry that names an element", and §10.1 for a slice.

## 30. Change: where an extension may be used is kept in the header (`CONVERTER_VERSION = 27`)

`StructureDefinition.context` and `contextInvariant` of an extension definition were kept
only in mode `all`, verbatim under `fhir`; the validator had nothing to read. They are
header fields of the schema now, in both modes and in one shape for every FHIR version.

| Definition | Schema header |
| --- | --- |
| `context: [{ type: 'element', expression: 'Patient.name' }]` | the same |
| STU3: `contextType: 'resource'` (or `'datatype'`), `context: ['Patient']` | `context: [{ type: 'element', expression: 'Patient' }]` |
| STU3: `contextType: 'extension'`, `context: ['<url>']` | `context: [{ type: 'extension', expression: '<url>' }]` |
| STU3: `context: ['*']` | `context: [{ type: 'element', expression: 'Element' }]` |
| `contextInvariant: ['%resource.is(Questionnaire)']` | the same |
| the extension `version-specific-use` on the definition (`startFhirVersion`, `endFhirVersion`) | `startFhirVersion`, `endFhirVersion` |
| the same extension on one `context` entry | the two fields on that entry; other extensions of the entry stay under its `extension` |

`toStructureDefinition()` writes them back: the current shape, or `contextType` and
strings for a definition of STU3 (`extension` when every context is one, else
`resource`; `Element` goes back to `*` — STU3 cannot tell `resource` from `datatype` any
more, both read the same). `fhir.context` and `fhir.contextInvariant` are gone from mode
`all`.

Measured: all 1578 extension definitions of the 17 cached packages have a `context` —
their schemas get the field; no other schema changes. The roundtrip case "the context of
an extension definition" (`test/cases/roundtrip/header.yaml`) passes and is no longer a
known gap.

Not carried back: the other extensions of a definition (only `version-specific-use` is
read from them), as before. In mode `all` the keys of a `context` entry may come back in
another order.

The validator: DESIGN.md §5.18.

## 31. Change: a reference to an element is `{ schema, path }` (`CONVERTER_VERSION = 28`)

Three things in a schema point at an element of another schema, and each had its own
shape: `elementReference` was a list of keys (`[url, 'elements', 'item']`), its profile a
string as written (`elementReferenceProfile: '<url>#Questionnaire.item'`), and an entry of
`profiles` that named an element a string with `#` (`'<url>#Composition.section:codeA'`).
Now all three are one shape, decided with Nikolai Ryzhikov on 11 December ("мы дизайним
начисто" — no compatibility with the old shape):

| FHIR | Schema |
| --- | --- |
| `contentReference: '#Questionnaire.item'` | `elementReference: { schema: …/Questionnaire, path: item }` |
| extension `contentReferenceProfile`, `<url>#Questionnaire.item` | `elementReference: { profile: { schema: <url>, path: item } }` |
| `type.profile` + `_profile` `profile-element` = `Composition.section:codeA` | `profiles: [{ schema: <url>, path: 'section:codeA' }]` |
| `type.profile` alone | `profiles: [{ schema: <url> }]` |

- `path` is the element id without its first segment — the path inside the schema, as in
  the addresses of rules; the root has no `path`.
- The profile of a reference is nested in it and there is one: the extension may stand
  once on an element. A profile that restates the row only to add it has
  `elementReference: { profile }` alone; `merge` adds it to what the type states, key by key.
- A value of the extension that does not parse (no `#`, an empty side) is kept as
  `{ schema: <value> }`: no schema has that url, the validator says fs703, as Java does.
- The reverse writes `#<type>.<path>` and `<schema>#<type>.<path>` with the type of the
  schema written, and `_profile` with the code of the type entry — `BackboneElement` /
  `Element` take the type of the schema. Before, a `profile-element` on a `Reference`
  came back with the resource's name instead of `Reference`.

What the validator does is unchanged: the official suite (1548 runs), the 583 published
examples and the 1148 resources of the invariant measure give the same findings as with
version 27. The key of a rule `profile` for an entry with a path is `<schema>#<path>`.


## 32. Change: extension slices are `elements.extension.slices` (`CONVERTER_VERSION = 29`)

`extension` and `modifierExtension` are always sliced by `url` (FHIR, profiling: "extensions
are always sliced by the url element"). The schema wrote them as any other slicing — a
discriminator, `match`, a `schema` wrapper per slice — and kept a second copy of every
extension in a map `extensions` next to `elements`. Now one form, decided with Nikolai
Ryzhikov on 12 December:

```yaml
# before (us-core-patient, abridged)
elements:
  extension:
    slicing:
      discriminator: [{ type: value, path: url }]
      slices:
        race:
          match: {}
          schema: { type: Extension, url: http://hl7.org/fhir/us/core/StructureDefinition/us-core-race }
          max: 1
extensions:
  race: { url: http://hl7.org/fhir/us/core/StructureDefinition/us-core-race, max: 1 }

# after
elements:
  extension:
    slices:
      race:
        url: http://hl7.org/fhir/us/core/StructureDefinition/us-core-race
        max: 1
```

Measured in the 35 fixture packages: 884 slicings of `extension` and 7 of
`modifierExtension`, every one by `url`; 1855 slices, 347 of them restated by name only
(their `url` comes from the base), 143 nested slicings inside a slice. The roundtrip loses
only defaults — `min: 0`, `mustSupport: false`, `ordered: false` (field distance R4 core
703 → 716, US Core 8.0.0-ballot 183 → 213, US Core 6.1.0 118 → 137, mCODE 249 → 284,
HRex 123 → 125, CDex 54 → 56). The validator turns the form back into slicing by `url`;
the 583 published examples and the official suite give the same findings, plus `fs1107`
where Java reports an undefined sub-extension. DESIGN.md §3.8.

## 33. Change: what the reverse converter lost (no `CONVERTER_VERSION` change)

`translate()` is unchanged; `toStructureDefinition()` writes rows it used to drop. Found by
passing every hand-written schema of the test suite through schema → StructureDefinition →
schema before the validator saw it (FHIR-98): 150 of 3071 tests failed; after these fixes the
rest are schemas a StructureDefinition cannot state (a slice matched without a discriminator,
a schema without a type) and the copies the round trip makes (one schema answered as two
objects).

```yaml
# schema                                   → rows written now
required: [code]                           # Thing.code { min: 1 }
elements: { node: { required: [name] } }   # Thing.node.name { min: 1 }
valueQuantity: { elements: { value: { maxValueDecimal: 5 } } }
                                           # Observation.valueQuantity.value { maxValueDecimal: 5 }
item: { slicing: { discriminator: [{ type: value, path: system }],
                   slices: { a: { match: { system: urn:a } } } } }
                                           # Thing.item:a, Thing.item.system { patternString: urn:a }
extension: { slicing: { slices: { a: { schema: { url: http://test/a } } } } }
                                           # Thing.extension:a { type: [{ code: Extension, profile: [http://test/a] }] }
```

Tests: `test/unit/reverse-schema-rows.test.ts`. The package baselines (roundtrip, snapshot)
do not change.

## 34. Change: a slice of primitives by `$this` (`CONVERTER_VERSION = 30`)

A slicing of primitive values (`code`, `string` …) with the one discriminator `value` (or
`pattern`) on `$this`, whose slices fix or pattern the value, gave every slice
`match: { value: Dr }`. A primitive item is never an object, so no item matched: a closed
slicing rejected every value (`fs901`) and a required slice was reported missing (`fs902`).
Found while moving the validator cases onto StructureDefinitions (FHIR-98).

```yaml
# Thing.tag sliced by value $this; Thing.tag:dr fixedString Dr
before: { slices: { dr: { match: { value: Dr } } } }
after:  { slices: { dr: { match: Dr } } }
```

Next to another discriminator the value has no key to sit under and stays `{ value: Dr }`.
No schema of the 47 fixture packages has such a slice: the package baselines do not change.
Tests: `test/unit/slice-primitive-this.test.ts`.
