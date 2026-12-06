# Discrepancies

What `SD → FHIRSchema → SD` and the generated snapshots still get differently, by cause.
Written by `bun run discrepancies` — the counts are measured, do not edit them. The status
and the note of a row are kept by hand in `scripts/discrepancies.ts`.

Six packages: `hl7.fhir.r4.core` 4.0.1, `us.core` 8.0.0-ballot and 6.1.0, `us.mcode` 4.0.0,
`davinci-hrex` 1.1.0, `davinci-cdex` 2.1.0. How each number is counted, and the history of
every cause: [converter-status.md](converter-status.md).

Now: `e307d53`. Was: `095d9b5`.

Status: **open** — to be fixed; **by design** — the format does not carry it on purpose;
**decided** — a deliberate difference from the published result; **notation** — the same
thing written another way; **fixed** — gone since the previous run.

## Totals

| | was | now | change |
| --- | ---: | ---: | ---: |
| definitions with a differential | 852 | 852 |  |
| source rows | 9588 | 9588 |  |
| roundtrip: source rows lost | 106 | 106 |  |
| roundtrip: rows the source does not have | 106 | 106 |  |
| roundtrip: definitions with the same rows and no difference in validator fields | 8 | 258 | +250 |
| roundtrip: differences in validator fields | 3722 | 1813 | −1909 |
| roundtrip: differences in documentation fields, mode `all` | 2806 | 1806 | −1000 |
| roundtrip: definitions identical in every field, mode `all` | 0 | 0 |  |
| snapshot: shipped rows | 23120 | 23120 |  |
| snapshot: shipped rows we do not generate | 70 | 70 |  |
| snapshot: generated rows the shipped one does not have | 45 | 45 |  |
| snapshot: definitions with the same rows in the same order | 797 | 797 |  |
| snapshot: differences in validator fields | 29798 | 25451 | −4347 |
| snapshot: differences in other fields, mode `all` | 8893 | 7654 | −1239 |

## SD → schema → SD: rows lost or added

| code | cause | was | now | change | status | note |
| --- | --- | ---: | ---: | ---: | --- | --- |
| R-E3 | extension-slot / slicing base row synthesized (extra) | 73 | 73 |  | open |  |
| R-E4 | `value[x]` declaration or type-slice row lost | 62 | 62 |  | open |  |
| R-E5 | primitive-type `.value` row lost (by design, DESIGN §3.5) | 20 | 20 |  | by design | a primitive type is its header; DESIGN.md §3.5 |
| R-E8 | root or intermediate parent row synthesized (extra) | 15 | 15 |  | open |  |
| R-E1 | typed choice variant rows emitted next to `value[x]` (extra) | 6 | 6 |  | open |  |
| R-E10 | same rows, different order: prohibited (`max=0`) row emitted at the end of its level | 6 | 6 |  | open |  |
| R-E2 | prohibited row (`max=0`) lost | 5 | 5 |  | open |  |
| R-E9 | row with documentation only lost | 4 | 4 |  | by design | in mode `minimal`; mode `all` keeps the row |
| R-E6 | row re-attached to another slice / emitted twice | 2 | 2 |  | open |  |
| | other, not grouped | | 25 | | open | see converter-status.md |

## SD → schema → SD: fields a validator acts on

| code | cause | was | now | change | status | note |
| --- | --- | ---: | ---: | ---: | --- | --- |
| R-F4 | root row cardinality not stored (synthesized `0..*` / `0..1`) | 338 | 338 |  | open | next: keep what the root row says |
| R-F12 | `type.targetProfile` order changed (sorted) | 297 | 297 |  | open |  |
| R-F18 | constraint `xpath` / `source` / `requirements` / extension dropped | 177 | 177 |  | open | the schema constraint has expression, human, severity only |
| R-F5 | explicit `0..1` / `..1` / `0..` restated by a profile is dropped | 173 | 173 |  | open | a stated default cannot be told from an unstated one |
| R-F8 | root row fields not stored (`short`, `isModifier`, `mustSupport`, `binding`) | 836 | 153 | −683 | open | `short` is kept since v12; `isModifier`, `mustSupport`, `binding` are not |
| R-F16 | `type` added by the reverse (inferred from pattern / sliced element) | 135 | 135 |  | open |  |
| R-F7 | other cardinality change | 118 | 118 |  | open |  |
| R-F15 | `type.extension` / `aggregation` / `_targetProfile` dropped | 93 | 93 |  | open |  |
| R-F19 | slicing: `description` dropped, empty `slicing: {}` added, type slicing lost | 32 | 32 |  | open |  |
| R-F17 | `type` lost | 19 | 19 |  | open |  |
| R-F22 | `patternUri` added on an extension slice row (from `match.url`) | 19 | 19 |  | open |  |
| R-F3 | reverse adds a `min` the source did not state (`..N` -> `0..N`) | 10 | 10 |  | open |  |
| R-F21 | `mustSupport: true` lost | 10 | 10 |  | open |  |
| R-F6 | required array loses `min` (`1..` / `2..` -> `0..*`) | 8 | 8 |  | open |  |
| R-F20 | `mustSupport: false` / `isModifier: false` dropped | 4 | 4 |  | open |  |
| R-F14 | `type.profile` dropped (non-Extension types) | 3 | 3 |  | open |  |
| R-F23 | `short` lost on a non-root row | 3 | 3 |  | open |  |
| R-F2 | reverse adds a `max` the source did not state (`1..` -> `1..1`) | 2 | 2 |  | open |  |
| R-F13 | `type.targetProfile` moved off the `value[x]` row | 2 | 2 |  | open |  |
| R-F9 | `binding.description` / binding extensions dropped | 1226 | 0 | −1226 | fixed | |

## SD → schema → SD: documentation fields, mode `all`

| code | cause | was | now | change | status | note |
| --- | --- | ---: | ---: | ---: | --- | --- |
|  | id | 1390 | 1390 |  | open | mode `all` is meant to carry it |
|  | mapping | 317 | 317 |  | open | mode `all` is meant to carry it |
|  | extension | 43 | 43 |  | open | mode `all` is meant to carry it |
|  | alias | 41 | 41 |  | open | mode `all` is meant to carry it |
|  | requirements | 7 | 7 |  | open | mode `all` is meant to carry it |
|  | definition | 717 | 3 | −714 | open | mode `all` is meant to carry it |
|  | comment | 289 | 3 | −286 | open | mode `all` is meant to carry it |
|  | condition | 2 | 2 |  | open | mode `all` is meant to carry it |

## SD → schema → SD: documentation fields, mode `minimal`

| code | cause | was | now | change | status | note |
| --- | --- | ---: | ---: | ---: | --- | --- |
|  | id | 9482 | 9482 |  | by design | mode `minimal` carries no documentation but `short` |
|  | definition | 5899 | 5899 |  | by design | mode `minimal` carries no documentation but `short` |
|  | mapping | 3097 | 3097 |  | by design | mode `minimal` carries no documentation but `short` |
|  | comment | 2269 | 2269 |  | by design | mode `minimal` carries no documentation but `short` |
|  | requirements | 1369 | 1369 |  | by design | mode `minimal` carries no documentation but `short` |
|  | extension | 670 | 670 |  | by design | mode `minimal` carries no documentation but `short` |
|  | alias | 355 | 355 |  | by design | mode `minimal` carries no documentation but `short` |
|  | condition | 265 | 265 |  | by design | mode `minimal` carries no documentation but `short` |
|  | example | 51 | 51 |  | by design | mode `minimal` carries no documentation but `short` |

## Generated snapshot against the shipped one: rows

| code | cause | was | now | change | status | note |
| --- | --- | ---: | ---: | ---: | --- | --- |
| S-E3 | datatype children not expanded | 52 | 52 |  | open |  |
| S-E4 | children expanded that the official snapshot does not expand | 28 | 28 |  | open |  |
| S-E2 | rows emitted after a slice get attributed to it (order) | 17 | 17 |  | open |  |
| S-E1 | rows under a slice not materialized (`component:systolic.code`) | 9 | 9 |  | open |  |
| S-E5 | slice row / whole subtree missing | 9 | 9 |  | open |  |

## Generated snapshot against the shipped one: fields a validator acts on

| code | cause | was | now | change | status | note |
| --- | --- | ---: | ---: | ---: | --- | --- |
| S-F1 | inherited constraints absent (`ele-1`, `ext-1`, `dom-*`) | 18967 | 18967 |  | by design | the validator checks ele-1 / ext-1 in code; not repeated per row |
| S-F7 | FHIRPath `System.*` type code replaced by the FHIR type | 1288 | 1288 |  | open |  |
| S-F8 | `type.targetProfile` order / `type.profile` / type extensions | 1052 | 1052 |  | open |  |
| S-F10 | `slicing` added on `extension` rows the official leaves unsliced | 1036 | 1036 |  | notation | the same slot, written with its slicing block |
| S-F2 | constraint `xpath` / `source` dropped | 842 | 842 |  | open | same cause as R-F18 |
| S-F12 | `short` absent or different | 1593 | 762 | −831 | open |  |
| S-F11 | `slicing` absent or its `discriminator` / `rules` / `description` dropped | 693 | 693 |  | open |  |
| S-F4 | other cardinality difference | 220 | 220 |  | open |  |
| S-F13 | `mustSupport` absent | 171 | 171 |  | open |  |
| S-F14 | `contentReference` written as `#X.y` instead of the absolute form | 170 | 170 |  | notation | the same reference, local form |
| S-F5 | `binding.description` / binding extensions dropped | 3678 | 162 | −3516 | open | what is left is mostly an `isCommonBinding` the shipped row does not have; §16 |
| S-F6 | binding absent | 30 | 30 |  | open |  |
| S-F16 | `pattern[x]` / `fixed[x]` differs | 27 | 27 |  | open |  |
| S-F9 | `type` absent | 3 | 3 |  | open |  |
| | other, not grouped | | 9 | | open | see converter-status.md |

## Generated snapshot against the shipped one: other fields, mode `all`

| code | cause | was | now | change | status | note |
| --- | --- | ---: | ---: | ---: | --- | --- |
|  | `definition` / `comment` / `requirements` / `alias` | 5357 | 4118 | −1239 | open |  |
|  | `mapping` | 1103 | 1103 |  | open |  |
|  | `extension` / `condition` / `example` | 1066 | 1066 |  | open |  |
|  | `isModifier` absent or different | 850 | 850 |  | open |  |
|  | `isSummary` absent or different | 496 | 496 |  | open |  |
|  | `base` absent or different | 21 | 21 |  | open |  |

## Generated snapshot against the shipped one: other fields, mode `minimal`

| code | cause | was | now | change | status | note |
| --- | --- | ---: | ---: | ---: | --- | --- |
|  | documentation fields absent (`id`, `definition`, `comment`, `mapping`, …) | 78064 | 78064 |  | by design | mode `minimal` |
|  | `base` absent | 23050 | 23050 |  | by design | mode `minimal`; mode `all` writes it |
|  | `isModifier` absent | 20826 | 20826 |  | by design | mode `minimal`; mode `all` writes it |
|  | `isSummary` absent | 13207 | 13207 |  | by design | mode `minimal`; mode `all` writes it |
| | other, not grouped | | 6 | | open | see converter-status.md |

## Decided, not counted as a cause

- A binding a profile states replaces the name, the description and `isCommonBinding` of its base — as in published snapshots (converter-status.md §16).
- The additional bindings of the base are inherited; a published snapshot drops them. 3 rows: `Patient.communication.language` of US Core 6.1 / 8.0 and mCODE (§17).
- Slices the validator cannot recognise are not checked and are listed in `result.notChecked` (52 of 212; DESIGN.md §10.1).
