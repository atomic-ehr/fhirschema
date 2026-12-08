# Snapshot generation

`generateSnapshot(sd, { resolver })` produces a FHIR `StructureDefinition.snapshot`
from a profile's **differential**, by going *through* FHIRSchema:

```
SD.differential ──translate──▶ FHIRSchema ──merge chain──▶ merged FHIRSchema
                                                                  │
   SD.snapshot ◀──reverse + expand──────────────────────────────┘
```

The idea: FHIRSchema is a clean, normalized overlay format, so "apply a base then a
derived profile" becomes a simple recursive merge of FHIRSchema nodes. We translate
every link of the base chain, merge, then translate the result back to a snapshot
element list.

> **Self-contained.** `generateSnapshot` derives the snapshot **purely** from the
> input's `differential.element` plus the resolved base chain (each resolved through
> `ctx.resolve`). It **never reads the input SD's own `snapshot`** — feeding a bogus
> one changes nothing (guarded by `test/unit/snapshot-ignores-input-snapshot.test.ts`).
> This mirrors the validator's snapshot-less property: everything inherited is resolved
> structurally at generation time, not copied from an answer key.

## The merged schema: `snapshotSchema`

The merge is public API on its own (`src/converter/merge.ts`, exported from the package
root). It works on FHIRSchemas, with the same `resolve` the validator takes:

```ts
import { snapshotSchema, translate } from '@atomic-ehr/fhirschema';

const schemas = new Map(structureDefinitions.map((sd) => [sd.url, translate(sd)]));
const merged = snapshotSchema(schemas.get(profileUrl), { resolve: (url) => schemas.get(url) });
// merged.elements: every element of the base chain, with the profile's constraints on top
```

| function | what it does |
| --- | --- |
| `mergeFHIRSchema(base, overlay, options?)` | one step: `overlay` constrains `base` |
| `mergeFHIRSchemaChain([root, …, leaf])` | folds a base→leaf list with `mergeFHIRSchema` |
| `resolveFHIRSchemaChain(schema, { resolve })` | the `base` chain, root first; throws on an unresolved or circular base |
| `snapshotSchema(schema, { resolve })` | `mergeFHIRSchemaChain(resolveFHIRSchemaChain(...))` |

Merge rules (each has a test in `test/unit/merge-fhirschema.test.ts` /
`test/unit/snapshot-schema.test.ts`):

| part of a node | rule |
| --- | --- |
| scalar fields (`type`, `min`, `max`, `binding`, `pattern`, `choices`, flags, …) | the overlay's value replaces the base's; absent in the overlay = inherited |
| `elements`, `extensions` | merged by name, recursively |
| `required`, `excluded` | union (`unionArrays: false` = overlay replaces) |
| `constraint` | merged by key; the overlay wins for a key both declare |
| `binding` | the overlay's replaces the base's, except that an overlay binding with no `valueSet` (a profile that restates only the strength) keeps the base's value set. `bindingName` is not inherited |
| `profiles` (profiles of the type) | they belong to `type`: an overlay that restates `type` without `profiles` drops the inherited ones; an overlay that does not restate `type` inherits both |
| `slicing` | `discriminator` / `rules` / `ordered` inherited unless restated; `slices` merged by name. A slice whose `match` is empty (the discriminator was in another layer) gets it computed from the discriminator in effect — not on an extension slot |
| a slice declared in both layers | fields merged; an empty overlay `match` keeps the inherited one; the slice `schema` is the overlay's (not merged — see docs/converter-status.md §8) |
| header (`url`, `name`, `base`, `derivation`, …) | the leaf's |

It is a pure merge: nothing is expanded. `type` stays a reference to another schema, as in
every FHIRSchema; `Patient.name` has only the children the chain itself constrains.
The input schemas are not modified.

`max` and narrowing: a profile row that states `max = 1` keeps `max: 1` in plain
`translate()` output, so a profile that narrows an inherited array to one item
(`Coverage.payor ..1`) merges to `{ array: true, max: 1 }`. A base definition stays sparse:
its scalars have no `max`. `translate(sd, { explicitMaxCardinality: true })` writes
`max: 1` on those too, and `generateSnapshot` translates that way. Measured on the 641
profiles of the six packages: `snapshotSchema` over plain `translate()` output and over
`explicitMaxCardinality` output differ in the `max` key and in nothing else.

## Pipeline

`generateSnapshot` is implemented in `src/converter/snapshot.ts`. Steps 1–3a produce the
merged schema; step 4 is the reverse conversion; steps 5–10 are what a FHIR snapshot needs
beyond that (docs/converter-status.md §4 and §8 say how often each one changes the output
and why it is still there):

1. **`buildResolvedBaseChain`** — walk `baseDefinition` from leaf to root. Returns
   base→leaf order. A `baseDefinition` that pins a version (`url|7.0.0`) resolves only to
   that version: when the resolver has another one, the walk throws instead of using it. A link with a base and no differential rows constrains nothing and
   counts as an empty differential; a link with neither throws (`ensureDifferential`).
   An SD that is itself an interface (`structuredefinition-interface`) also gets the
   chain of the interface it names in `structuredefinition-implements` (R5
   `MetadataResource` implements `CanonicalResource`). A concrete resource that
   implements an interface does **not**: it declares the elements it has in its own
   differential.
2. **`translate`** (`src/converter/index.ts`) — each SD differential → FHIRSchema, with
   `{ explicitMaxCardinality: true }` (see "max and narrowing" above).
3. **`mergeFHIRSchemaChain(schemas, { materializeSlices: true })`**
   (`src/converter/merge.ts`) — the fold described above, in snapshot mode: a slice a
   layer introduces starts from the sliced element as the layers *below* have it, and a
   slice two layers declare has its schema merged. So every slice carries its own full
   set of children (`component:systolic.code`, `component:diastolic.code`).
   3a. **`mergeTypesIntoReachedElements`** — the data type of an element is one more base
   of it. For every element the profile reaches into (it has `elements` of its own) and
   that has one type, the type's schema — its own base chain merged, `HumanName` →
   `Element` — is merged under the element with the same `mergeFHIRSchema`:
   `merge(type, element)`. So a child the profile only marks
   (`Patient.name.given: mustSupport`) keeps what the type says about it: cardinality
   (`0..*`), binding, `isModifier`, invariants, `required`. It has to happen here, in the
   schema, where what the profile did not say is simply absent; in a row (step 6) an
   unsaid `max` is already `1` and cannot be told from a stated one.
   Only the children the profile **names** are merged, and their `type` is not taken:
   the other children, and the exact type entry, are copied from the type's rows in
   step 6 — a schema does not carry everything a row has (documentation, a type entry
   with extensions). The walk goes into slices and into children of children
   (`name.period.start`: the type of `period` is known from `HumanName`). A choice with
   several types has no single type and is left alone.
4. **`toStructureDefinition`** (`src/converter/to-structure-definition.ts`) — merged FHIRSchema → SD
   differential-style element list (the reverse converter), with
   `emitChoiceVariants: 'strict'` (the merged schema lists every type of every `value[x]`,
   and only variants that have children become rows) and `completeCardinality: true`
   (a merged schema describes its elements completely, so every row gets `min` and `max`).
5. **`fillChoiceVariantTypes`** — a typed choice-variant row may omit its type
   (`component.valueQuantity` with no `type`); infer it from the variant name so the
   next step can expand it.
6. **`expandInheritedTypeElements`** — the structural expander. An element's datatype
   children are materialized **iff the profile "reaches into" it** — i.e. some merged
   element is a strict descendant (`reachedParents`). When it does, the type's *full*
   one-level child set is resolved via `ctx.resolve` and added, recursing down the
   touched spine; an untouched inherited datatype element is left unexpanded (matching
   FHIR). The same gate bounds `contentReference` recursion (a nested cref expands only
   if it too is reached into — no depth cap needed) and primitive expansion (a
   primitive's `.value`/`.id` appear only when a child is pinned). A still-multi-typed
   `[x]` is skipped (ambiguous). A child that is already a row (the profile named it,
   step 3a merged the type into it) gets only its type entry and, in mode `all`,
   the documentation of the type's row.
   Rows are identified by their slice-aware id, new children are inserted under their
   parent and ordered as the type defines them (`id`, `extension`, … first).
7. **`normalizeChoicePathsToXStyle`** — FHIR snapshots use canonical `[x]`-style choice
   paths, not typed variants. Rename `valueQuantity[.child]` → `value[x][.child]`; a
   type-narrowed choice at an unsliced position becomes a `value[x]:valueQuantity`
   **slice** with `value[x].*` children, while one narrowed inside a sliced parent
   (`component:systolic`) just gets `value[x].*` children. The mapping comes from the
   `value[x]` base row the reverse converter keeps — no input snapshot needed.
8. **`rehydrateChoiceSliceMarkers`** — re-add `value[x]:variant` markers from the
   **chain differentials** (a childless variant is dropped by the reverse converter),
   with the same sliced-parent suppression. The marker carries the type its name implies
   and the `mustSupport` the row stated.
9. **`dedupeElements`** — collapse rows with the same slice-aware id (choice narrowing
   can produce a base `value[x]` row and a rewritten variant row for the same element).
   Duplicate element ids are invalid FHIR, so this is an output invariant.
10. **`completeSliceCardinality`** — a slice row that states no cardinality of its own
    gets `min 0` and the maximum of the element it slices. After it every row of the
    snapshot states `min` and `max`.

## Parity against official distribution snapshots

The IG packages ship official snapshots, so we generate ours **blind** (the input
snapshot is ignored) and compare with the shipped one:

| package | SDs with a shipped snapshot | generated | same `path|sliceName` key set | same slice-aware id set | same ids in the same order |
| --- | ---: | ---: | ---: | ---: | ---: |
| hl7.fhir.r4.core 4.0.1 | 653 | 649 | 625 | 625 | 619 |
| hl7.fhir.us.core 8.0.0-ballot | 67 | 67 | **67** | **67** | 60 |
| hl7.fhir.us.core 6.1.0 | 59 | 59 | **59** | **59** | 52 |
| hl7.fhir.us.mcode 4.0.0 | 53 | 53 | 52 | 52 | 49 |
| hl7.fhir.us.davinci-hrex 1.1.0 | 14 | 14 | 12 | 11 | 11 |
| hl7.fhir.us.davinci-cdex 2.1.0 | 8 | 8 | **8** | **8** | 6 |
| hl7.fhir.r4b.core 4.3.0 | 649 | 645 | 622 | 622 | 616 |
| hl7.fhir.r5.core 5.0.0 | 305 | 305 | 272 | 272 | 257 |
| hl7.fhir.r6.core 6.0.0-ballot4 | 239 | 239 | 207 | 206 | 196 |

Measured with `bun run scripts/measure-snapshot.ts --extra` at commit `871ef78`.
The id column identifies a row by its slice-aware id (`component:systolic.code`), which
`path|sliceName` cannot do. What is behind the remaining differences, and the field-level
numbers, are in `docs/converter-status.md` §3 (baseline) and §9 (current).
The SDs that are not generated are the four logical models of R4 / R4B (`Definition`,
`Event`, `FiveWs`, `Request`): they ship a snapshot only and have no base to derive from.

### How to reproduce

```bash
# the numbers in this file and in docs/converter-status.md (offline, .cache/ig-packages)
bun run scripts/measure-snapshot.ts --extra [--samples] [--json out.json]
bun run scripts/measure-snapshot-steps.ts          # what each step beyond the merge does

# older report, US Core only (downloads to /tmp, compares by path|sliceName)
bun run scripts/compare-uscore-snapshots.ts

# any package vs its distribution snapshot:
#   npm install --registry https://fs.get-ig.org/pkgs <pkg>@<version>
# packages are also fetched as ndjson.gz from https://fs.get-ig.org/rs/<id>-<ver>.ndjson.gz
# and cached under .cache/ig-packages (gitignored).
bun test test/integration/ig-snapshot-packages.test.ts
```

## Known field-level gaps

The gaps below are at the *field* level. They are not the whole picture: by slice-aware
id the element sets still differ for a few definitions — see the table above and
`docs/converter-status.md` §9.3 and §10.4. Measured counts for every field are in §3.3
there (baseline) and §10.3 (current totals); the notes below explain two of them.

### 1. R4 `System.*` primitive type representation (cosmetic — intentionally not fixed)

R4 encodes the type of "system primitive" positions specially:

```json
"type": [{
  "extension": [{ "url": ".../structuredefinition-fhir-type", "valueUrl": "string" }],
  "code": "http://hl7.org/fhirpath/System.String"
}]
```

`code` holds the FHIRPath **system** type; the real FHIR type sits in the
`structuredefinition-fhir-type` extension (primitive `.value` rows also carry a `regex`
extension). The FHIRSchema forward converter (`element-transformer.buildElementType`)
**normalizes this away** — it lifts the FHIR type out of the extension and stores it
plainly (`type: "string"`), discarding the `System.String` wrapper and `regex`. That is
by design: FHIRSchema stores the usable FHIR type, not the R4 serialization artifact.

So our snapshot emits `type: [{ code: "string" }]` where the official emits
`code: "http://hl7.org/fhirpath/System.String"`. **Semantically identical** — both say
"FHIR string". It affects no element key, no validation, and no consumer that reads the
FHIR type.

Scope (US Core 8.0.0-ballot), all at depth 1:

| position | count | note |
| --- | --- | --- |
| `Type.id` | 67 | one root `id` per profile, `valueUrl: string`, `System.String` |
| `Extension.url` | 12 | extension definitions, `valueUrl: uri`, `System.String` |
| primitive `.value` | 0 | only appear when a profile pins them; none in US Core |

Note: **nested** `.id` rows (`Patient.identifier.id`, …) already match — they come from
`expandInheritedTypeElements`, which clones the *raw* datatype-SD element (System.String
intact). Only the root `id` and `Extension.url` go through the lossy
`translate → merge → reverse` path.

Decision: **not reproduced.** Our representation is cleaner and equivalent. If
byte-identical snapshots are ever required, the cheapest faithful route is a reverse-side
rule that re-emits `System.String` + `fhir-type` for `Type.id` / `Extension.url` (static,
~10 lines, no FHIRSchema-format change, no golden-test impact) — or simply normalize
`System.*` away in the comparison before diffing.

### 2. Extension-definition internals

Measured on the 13 extension definitions of US Core 8.0.0-ballot, generated against
shipped:

| row | same cardinality | the difference |
| --- | ---: | --- |
| `Extension.value[x]` | 13 of 13 | — |
| `Extension.extension` | 10 of 13 | shipped `1..*`, generated `0..*` (race, ethnicity, tribal affiliation — Q2 in `docs/converter-status.md`) |
| root `Extension` | 8 of 13 | shipped `0..*`, generated `0..1` |

### Resolved

- **Array → max narrowing** — when a constraint tightens an inherited `0..*` element
  to max=1, the element looks scalar in isolation (the canonical translate drops
  `array`/`max` for it). Array-ness is hereditary, so this used to keep `array: true`
  with no `max`, emitting `0..*` instead of `0..1`. The snapshot pipeline now translates
  the chain with `explicitMaxCardinality: true`, which preserves the literal `max` on
  such an element; the base's `array: true` is folded in by the merge, yielding "an
  array with max 1" → the reverse emits `0..1`/`1..1`. Since `CONVERTER_VERSION` 4 plain
  `translate` keeps `max: 1` on a profile row as well; base definitions stay sparse.
  Fixed `Coverage.payor` and reduced US Core field-level mismatch.
  (`test/unit/snapshot-array-max-narrowing.test.ts`)
- **Input-snapshot oracle removed** — datatype/primitive/contentReference expansion
  and choice-path styling were previously gated/styled by reading the input SD's own
  `snapshot`. All of that is now derived structurally from the differential + resolved
  base chain (the `reachedParents` "reach-into" rule, full type expansion via
  `ctx.resolve`, deterministic `[x]`-style normalization, slice markers from the chain
  differentials). `generateSnapshot` no longer reads `structureDefinition.snapshot`.
  US Core stays 67/67 exact, fully self-contained.
- **Resliced `value[x]` datatype children** — when a `value[x]` is constrained to
  different types under different parent slices, each *reached-into* variant's datatype
  children expand (the per-anchor expansion key includes the element's type signature,
  so same-path rows don't collapse to the first type).
- **`contentReference` recursion** (recursive backbones like
  `Parameters.parameter.part.part`) — expanded per reference, bounded structurally by
  `reachedParents` (a nested cref expands only if it is itself reached into).

## Tests

- Self-containment (the load-bearing invariant):
  `test/unit/snapshot-ignores-input-snapshot.test.ts` — a bogus input snapshot must not
  change the output.
- Structural expansion (blind, one root cause each):
  `test/unit/snapshot-selfcontained-expansion.test.ts` (reach-into rule),
  `snapshot-datatype-expansion.test.ts` (type-fill, primitive policy),
  `snapshot-type-merge.test.ts` (step 3a: what a named child keeps from its type),
  `snapshot-choice-children.test.ts` / `snapshot-resliced-choice.test.ts` (choice
  normalization), `snapshot-content-reference.test.ts` (cref bound),
  `snapshot-array-max-narrowing.test.ts`,
  `reverse-slice-type.test.ts`, `reverse-slice-cardinality.test.ts`,
  `reverse-extension-slot.test.ts`, `merge-fhirschema.test.ts`.
- Generator/reverse/roundtrip: `test/unit/snapshot-generator.test.ts`,
  `reverse-converter.test.ts`, `test/golden/roundtrip.test.ts`.
- The merge: `test/unit/merge-fhirschema.test.ts`, `test/unit/snapshot-schema.test.ts`;
  rows under slices: `test/unit/snapshot-slice-rows.test.ts`.
- By example: `test/snapshot.test.ts` over `test/cases/snapshot/*.yaml` — chains of small
  definitions, expected rows by slice-aware id. A case that is wrong today is marked
  `knownGap` and must fail. Every case also checks that no id repeats and that every row
  states `min` and `max`.
- Integration parity, blind (cached packages): `test/integration/ig-snapshot-packages.test.ts`.
- Six packages against a committed baseline that names the definitions that differ:
  `test/integration/snapshot-packages.test.ts` (see `docs/converter-status.md` §10.1).

See also `docs/reverse-converter-corner-cases.md`,
`spec/sd-fs-snapshot-generation-algorithm.md`, `spec/fs-to-sd-converter-algorithm.md`.
