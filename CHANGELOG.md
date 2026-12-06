# Changelog

What changes for a user of `@atomic-ehr/fhirschema`. Newest first.

## Unreleased (branch `v2`)

Scope: commits `d2cbc78..871ef78` on `v2`. Earlier `v2` work is not listed here.
`package.json` on `v2` says `0.0.5`; npm `latest` is `0.0.15`, published from `main`,
and the two branches have diverged — pick the version number when `v2` is released.

Every "before → after" below was observed by running the same script against a checkout
of `d2cbc78` and of `871ef78`. Reference docs:
[validator-config](docs/validator-config.md),
[validator-schema-paths](docs/validator-schema-paths.md),
[snapshoting](docs/snapshoting.md), [converter-status](docs/converter-status.md).

### Breaking: validator

| what | before | after | what to do |
| --- | --- | --- | --- |
| `ctx.settings` is checked | an unknown key, an unknown rule type, a schema that does not resolve were ignored | `validate()` throws `fhirschema validator config: …` | fix the entry; the message names it (`skip[0]: schema not found: …`) |
| a schema reached by two routes (as the type and through `meta.profile` → `base`) | its rules ran once per route: the same issue twice | its rules run once: one issue, with every route in `issue.schemaPaths` | do not rely on the number of issues; count distinct `rule` + `path` |
| `ele-1`, `ext-1` | never evaluated (hard-coded) | skipped by `DEFAULT_CONFIG.skip`. A `skip` list of your own **replaces** the default, so they start running | write `skip: [...DEFAULT_CONFIG.skip, ...yours]` |

### Breaking: `translate()` output (`CONVERTER_VERSION` 1 → 7)

Schemas produced by an older version must be regenerated. In this repo
`bun run prepare-fixtures` does it: the fixtures record the version they were built with.
`CONVERTER_VERSION` is a constant in `src/converter/index.ts`; it is not exported from
the package.

| version | what | before | after |
| --- | --- | --- | --- |
| 2 | an element with `min > 1` | `{ array: true, min: 2 }`, not in `required` — a missing array passed | also in the parent's `required`; a missing array is `fs301` |
| 3 | internal marks | `_required` / `_excluded` were left inside slice schemas | not in the output |
| 4 | a profile row that states `max = 1` | dropped: `{}` — a second item of an array the base declares passed | `{ max: 1 }`; a second item is `fs302`. Base definitions are unchanged: a scalar has no `max` |
| 5 | a `binding` on a `value[x]` row | lost, unless the input carried a `snapshot` — then read from it | on every variant a binding applies to (`valueCode`, `valueCoding`, …; not `valueInteger`). `translate()` does not read `sd.snapshot` |
| 6 | `value[x]` with `max = 0` and no type list | row dropped: nothing said the value is prohibited | `value: { choices: [] }`; any variant in the data is `fs801` |
| 7 | an element with no row of its own (`contact` when only `contact.name` is constrained) | sorted to the end of `elements` | at the place of its first descendant |

Versions 2, 4 and 6 make the validator report what it used to accept. On a real profile:
with `us-core-careteam` 5.0.1 two `participant.role` are now `fs302` (version 4).

### Breaking: `toStructureDefinition()`

| what | before | after |
| --- | --- | --- |
| cardinality of a profile row | filled in: `min 1` came back as `1..1`, a prohibited row as `0..0` | only what the schema states: `1..`, `..0`. `{ completeCardinality: true }` gives `1..1` / `0..1` / `0..0` on every row; it is the default for a schema that is not a profile |
| a row that states only `min: 1` | lost, and the requirement with it | a row `1..` |
| a `value[x]` row with several types | the row, plus one empty row per type | the row |
| order of rows | the slices of an element, then its own children (which then read as children of the last slice) | the element, its own children, then each slice with its children |
| a prohibited child inside a slice | lost | a row `..0` under its slice |
| a prohibited `value[x]` | lost | a row `value[x] ..0` |
| a `binding` on `value[x]` | lost | on the `value[x]` row |

### Changed: `generateSnapshot()`

- Every row states `min` and `max`. Before, a row the differential did not give a
  cardinality to came out without one (8022 rows in the six packages below; now 0).
- Each slice has its own rows: `component:systolic.code` and `component:diastolic.code`.
  Before, all slices of an element shared one set of children, listed once.
- The type-slice row of a typed variant (`value[x]:valueCoding`) has its type and its
  flags; it used to be an empty row.
- A prohibited extension slot keeps its type and its place among the rows.
- A definition with a base and an empty differential gets the snapshot of its base; it
  used to throw. A definition with neither still throws `has no differential.element`.
- `structuredefinition-implements` is followed only from a definition that is itself an
  interface. A concrete resource no longer receives the interface's elements.

### Added: validator

- `ctx.settings.skip` — rules that are not run; `ctx.settings.severity` — rules reported
  at another level. Both are lists of rule addresses:
  `{ rule, schema?, path?, key? }`. An issue that is only a warning does not make the
  result invalid.
- `ctx.settings.metaProfiles: false` — do not apply `meta.profile`.
- `issue.rule` — the address of the rule that was broken, in the form `skip` takes.
- `issue.schemaPaths` — every chain of schemas that led to the rule (at most 8;
  `schemaPathsOmitted` counts the rest). `formatSchemaPath(path)` prints one:
  `P (meta.profile) → base T`.
- `result.notChecked` — the rules `skip` kept from running, by address, with a count.
- Exports: `DEFAULT_CONFIG`, `RULE_TYPES` (19 rule types), `formatSchemaPath`, and the
  types `ValidatorConfig`, `RuleAddress`, `RuleSelector`, `RuleType`, `SeverityLevel`,
  `SeverityOverride`, `NotChecked`, `SchemaPath`, `SchemaStep`, `SchemaRootVia`.

### Added: converter

- `snapshotSchema(schema, { resolve })` — a FHIRSchema merged with its base chain.
- `mergeFHIRSchema(base, overlay, options?)`, `mergeFHIRSchemaChain(schemas, options?)`,
  `resolveFHIRSchemaChain(schema, { resolve })` are public, with the types
  `FHIRSchemaMergeOptions` and `SnapshotSchemaContext`. Merge rules that changed on
  the way: `required` / `excluded` are united (`{ unionArrays: false }` = the overlay
  replaces), `constraint` and `extensions` are merged by key, a re-declared `slicing`
  inherits `discriminator` / `rules` / `ordered`, a re-declared slice keeps the inherited
  `match`. The inputs are not modified; an unresolved base throws.

### Measured

Six packages (`hl7.fhir.r4.core` 4.0.1, `us.core` 8.0.0-ballot and 6.1.0, `us.mcode`
4.0.0, `davinci-hrex` 1.1.0, `davinci-cdex` 2.1.0), `scripts/measure-roundtrip.ts` and
`scripts/measure-snapshot.ts`, converter of `d2cbc78` → `871ef78`:

| `SD → FHIRSchema → SD`, 852 definitions, 9588 source rows | before | after |
| --- | ---: | ---: |
| source rows lost | 267 | 106 |
| rows the source does not have | 1558 | 106 |
| definitions with the same rows | 514 | 734 |
| … and in the same order | 213 | 728 |
| definitions where `SD → FS → SD → FS` gives the same schema | 528 | 745 |
| field differences on paired rows (documentation fields aside) | 10118 | 3796 |

| generated snapshot against the shipped one, 850 generated, 23120 shipped rows | before | after |
| --- | ---: | ---: |
| shipped row ids missing | 2113 | 70 |
| generated ids the shipped snapshot does not have | 683 | 45 |
| definitions with the same set of ids | 707 | 822 |
| … and in the same order | 88 | 797 |
| generated rows without `min` or `max` | 8022 | 0 |
| field differences on paired rows (documentation fields aside) | 44913 | 30914 |

No definition comes back identical in every field: FHIRSchema does not carry
`binding.description`, `constraint.xpath`, `type.profile`, most header metadata.
`grep -rn knownGap test/cases` lists what is known to be wrong, one example each.

### Known issues

- `us-core-patient` with two different US Core extensions (race and ethnicity) gets a
  false `fs302` at `extension`: the first slice of the extension slot leaks its `max: 1`
  onto the slot. Present before this work too. `docs/converter-status.md` Q5.
- `Extension.extension 1..*` comes back from `toStructureDefinition()` as `0..*`
  (8 of the 9 rows in the six packages). Q2.
- A slice with `min > 0` does not put its array into `required`, unless the row of the
  array itself states `min` (18 sliced arrays in the six packages). Q1.
- `result.notChecked` lists what `skip` switched off, not what could not be checked:
  with `{ fhirpath: false }` or no terminology hook the invariants and bindings are
  silently not evaluated.
