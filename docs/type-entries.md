# Type entries

What `ElementDefinition.type` says beyond the code of the type — the targets of a
reference and the `type-must-support` marks — and how a FHIRSchema keeps it. The research
behind the decisions is at the end, with links.

Numbers below are measured on the packages in `.cache/ig-packages` (17 packages) and, for
the roundtrip and the snapshots, on the six packages of `bun run measure`.

## What a type entry holds

`type` of an element is a list of entries. In the differentials of the six packages there
are 7547 of them:

| in the entry | entries | in a schema |
| --- | ---: | --- |
| `code` | 7547 | `type` |
| `targetProfile` — what a Reference / canonical / CodeableReference may point at | 1160 | `refers` |
| `profile` — a profile of the type itself | 168 | `profiles` (an Extension: `url`) |
| extension `type-must-support` on the entry | 107 | `typeMustSupport` |
| the same extension on one target, in `_targetProfile` | 341 values in 77 entries | `mustSupport` of the target |
| extensions `fhir-type`, `regex` (system types) | 23, 19 | `fhirType`, `regex` — [system-types.md](system-types.md) |
| extension `structuredefinition-hierarchy` | 8 | not carried |
| `aggregation` | 2 | not carried |
| extension `profile-element` in `_profile` — which element of the profile is meant | 3 | `path` of the entry of `profiles`: `{ schema, path }` |

## `refers`: the targets of a reference

```json
"type": [{
  "code": "Reference",
  "targetProfile":  ["…/us-core-patient", "…/Practitioner", "…/Group"],
  "_targetProfile": [
    { "extension": [{ "url": "…/elementdefinition-type-must-support", "valueBoolean": true }] },
    { "extension": [{ "url": "…/elementdefinition-type-must-support", "valueBoolean": false }] },
    null
  ]
}]
```

```yaml
subject:
  type: Reference
  refers:
    - { profile: …/us-core-patient, mustSupport: true }
    - { profile: …/Practitioner,    mustSupport: false }
    - { profile: …/Group }
```

- One object per target. `profile` is the canonical FHIR calls `targetProfile`: of a
  resource definition (`…/Patient`) or of a profile (`…/us-core-patient`).
- The order is the order of the source. It means nothing to a validator — a target is in
  the list or it is not — but it is what the definition says: in the six packages, of 403
  lists with two or more targets 103 are alphabetical; `Account.subject` lists Patient,
  Device, Practitioner, …
- `mustSupport` of a target is its `type-must-support` mark, with three states: `true`,
  `false`, and absent — the definition does not say. The three are different in the
  data: 134 marks are `true`, 368 `false`, and in 13 lists every target is marked `false`.
- A target named twice is one target (`Media.device` of R4: Device, DeviceMetric,
  Device); it takes the first mark stated.
- `mustSupport` of the element (`subject.mustSupport`) is another thing and stays where
  it was.

Until `CONVERTER_VERSION` 16 `refers` was a list of strings, sorted alphabetically, and
the marks were lost.

## `typeMustSupport`: a type of a `value[x]`

```json
{ "path": "Observation.effective[x]", "mustSupport": true,
  "type": [
    { "code": "dateTime" },
    { "code": "Period",
      "extension": [{ "url": "…/elementdefinition-type-must-support", "valueBoolean": true }] } ] }
```

```yaml
effective:         { choices: [effectiveDateTime, effectivePeriod], mustSupport: true }
effectiveDateTime: { type: dateTime, choiceOf: effective, mustSupport: true }
effectivePeriod:   { type: Period,   choiceOf: effective, mustSupport: true, typeMustSupport: true }
```

`typeMustSupport` is the mark of the element's type entry. A `value[x]` has one variant
element per type, so the mark of a type is on the variant of that type. Three states, as
for a target.

It is not `mustSupport`, and the two are kept apart:

- `mustSupport` of a variant is the flag of a row: of the `value[x]` row (copied to every
  variant, as before), or of the variant's own row (`Observation.valueQuantity
  mustSupport: true`), which becomes the `mustSupport` of the type-slice row in a
  snapshot.
- A type may be marked where the element is not must-support in that definition: 16 of
  the 107 `value[x]` rows with a marked type in the 17 packages (mCODE `BodySurfaceArea`,
  `Observation.value[x]`).
- A mark may be `false` (8 of the 157 marks on those rows).

A type slice (`value[x]:valueQuantity`) that names its type again without a mark takes the
mark the `value[x]` row of the same definition put on that type; a mark of its own wins.

An element that is not a choice keeps the mark of its type entry in the same field. No
package has one: every element with a marked type is a `value[x]`.

## Back to a StructureDefinition

`toStructureDefinition()` writes both back as FHIR does:

- `refers` → `targetProfile`, and `_targetProfile` only when a target is marked (`null`
  where one is not).
- `typeMustSupport` → the extension on the type entry of the `value[x]` row, once. The
  variant's own row, when there is one, repeats the type without it.

On the six packages, in mode `all`: 6361 of 6391 rows with a type come back with the type
entry as written (was 5980 with the sort, 6208 without it). The 30 left:

| rows | what |
| ---: | --- |
| 19 | a prohibited element (`max: 0`) that states its type: a schema keeps the prohibition as a name in `excluded`, not the element |
| 8 | `structuredefinition-hierarchy` |
| 2 | `aggregation` |
| 1 | `Media.device`, the repeated target |

## In a snapshot

The marks are part of the type entry and are merged like the rest of it:

- a derived profile that does not restate the type inherits the entry with its marks;
- a derived profile that restates the types of a `value[x]` without a mark keeps the
  inherited mark of each type (in the research: losing it was reported as a defect of the
  IG publisher in 2023 and answered "fixed next release");
- the type-slice row of a variant (`value[x]:valueQuantity`) repeats the entry of its
  type from the `value[x]` row, mark included.

Of 328 snapshot rows with a mark (shipped or generated) 288 have the type entry of the
shipped row. Before, none of the rows the packages ship with a mark did. The 40 left:

| rows | what |
| ---: | --- |
| 23 | the shipped row repeats the same mark twice on one type (mCODE 4.0.0) — a known defect of the tooling, see the research |
| 13 | US Core 6.1.0 ships the row of a single type of a choice (11 type-slice rows, 2 `component:….value[x]` rows) without the mark of that type; US Core 8.0.0-ballot ships the same rows with it. We write it |
| 3 | the type entry differs without the marks too (an older cause) |
| 1 | CDex `QuestionnaireResponse.subject`: its snapshot was built on US Core 7.0.0, the measure resolves 8.0.0-ballot, where the second target is marked `false` |

13 of these rows were equal to the shipped ones before, when no mark was written at all;
288 became equal.

## In the validator

A mark is a requirement for an implementation, not for the data, and is not checked:

- `fs1001` checks the type of a reference against every entry of `refers`, whatever its
  mark;
- a variant with `typeMustSupport: false` is as valid as any other.

How the targets are checked — every list is a rule of its own, a target allows the
resource type of its schema, `fs1006` when that schema is not found — is in DESIGN.md
§5.10.

A schema whose `refers` holds strings was made by an older converter: `validate()` throws
`` fhirschema: `refers` is a list of { profile, mustSupport? } — regenerate the schema ``
when it meets one, instead of skipping the check.

## `profiles`: one element of a profile

A backbone element has no type of its own to profile. A row can still say "this element
is built like that element of that profile": `type.profile` names the profile and the
extension `elementdefinition-profile-element` on that entry, in the parallel `_profile`,
names the element by its id. A library of sections is written once this way and used by
many document profiles.

```json
"type": [{
  "code": "BackboneElement",
  "profile": ["http://hl7.org/fhir/StructureDefinition/example-section-library"],
  "_profile": [{ "extension": [{
    "url": "http://hl7.org/fhir/StructureDefinition/elementdefinition-profile-element",
    "valueString": "Composition.section:procedure" }] }]
}]
```

```json
{ "type": "BackboneElement",
  "profiles": [{ "schema": "http://hl7.org/fhir/StructureDefinition/example-section-library",
                 "path": "section:procedure" }] }
```

- Every entry of `profiles` is `{ schema, path? }`; the id becomes `path` without its first
  segment (`Composition.section:procedure` → `section:procedure`). An entry without the
  extension, with an empty id, the root id or a value that is not a string has no `path`.
- `toStructureDefinition()` writes `_profile` only when an entry has a `path` (`null` where
  one does not), the id being `<code>.<path>` — the code of the type entry; for
  `BackboneElement` / `Element`, the type of the schema written.
- What the validator does with it: DESIGN.md §5.3, "An entry that names an element".

In the 17 measured packages: 15 entries, all of them the `example-composition` profile of
the core (R4, R4B, R5, the two R6 builds). The R4 one names
`…/document-section-library`, which the R4 package does not ship.

## Not carried yet

| what | where | meaning |
| --- | --- | --- |
| `structuredefinition-hierarchy` | base definitions only: R4 8, R4B 8, R5 29, the two R6 builds 46 entries; `true` 76, `false` 15 | a reference to the same resource type must be a strict hierarchy |
| `aggregation` | 2 entries, both CDex (`Task.for`: `contained`) | the referenced resource must be contained / referenced / in the same Bundle |
| a mark in `_profile` (a profile of the type) | none in 17 packages | the extension allows it |
| the type of a prohibited element | 19 rows | no meaning for data |

## Research

### The specification

- `elementdefinition-type-must-support`, extensions pack 5.2.0: "If true indicates that
  the specified type, profile or targetProfile must be supported by implementations."
  Context of use: `ElementDefinition.type`, `ElementDefinition.type.profile`,
  `ElementDefinition.type.targetProfile` —
  <https://hl7.org/fhir/extensions/5.2.0/StructureDefinition-elementdefinition-type-must-support.html>.
- `structuredefinition-hierarchy`: "For circular references (references back to the same
  type of resource): whether they are allowed to transitively point back to the same
  instance (false), or whether the relationship must be a strict one-way hierarchy
  (true)." —
  <https://hl7.org/fhir/extensions/5.2.0/StructureDefinition-structuredefinition-hierarchy.html>.
- `elementdefinition-profile-element`: "The specific element to use in the referenced
  profile, identified by the ElementDefinition.id. This is used when a backbone element is
  being profiled, rather than an established type." —
  <https://hl7.org/fhir/extensions/5.2.0/StructureDefinition-elementdefinition-profile-element.html>.
- `ElementDefinition.type.aggregation`, R4: "If the type is a reference to another
  resource, how the resource is or can be aggregated - is it a contained resource, or a
  reference, and if the context is a bundle, is it included in the bundle." —
  <https://hl7.org/fhir/R4/elementdefinition-definitions.html>.
- Must Support, R4 profiling: "The meaning of 'support' is not defined by the base FHIR
  specification" — <https://hl7.org/fhir/R4/profiling.html>.

### chat.fhir.org

- What the mark means. Sarah Gaunt, 2021-06-23, quoting the comment of the extension: "An
  element may be labelled as must support. This extension clarifies which
  types/profiles/targetProfiles are must-support. It has no meaning if the element itself
  is not must-support. If the element is labelled must-support, and none of the options
  are labelled as must support, then an application must support at least one of the
  possible options, but is not required to support all of them." —
  [IG creation › Resource reference Must Support](https://chat.fhir.org/#narrow/stream/IG.20creation/topic/Resource%20reference%20Must%20Support).
  (The 16 marked rows on an element that is not must-support are kept as written.)
- Where it came from. Eric Haas, 2020-11-05, for US Core, on tracker FHIR-28539: the
  resolution "Allows control of which types and target profiles for an element must be
  supported in situations where multiple profiles are possible." —
  [fhir/infrastructure-wg › FHIR-28539](https://chat.fhir.org/#narrow/stream/fhir%2Finfrastructure-wg/topic/FHIR-28539).
- The marks are bound to a target by position. Mint Thompson, 2023-03-07: "This is
  unfortunately sensitive to the ordering on that targetProfile array, so if elements ever
  get moved around, you might get into trouble." —
  [shorthand › MS on specific profile choices](https://chat.fhir.org/#narrow/stream/shorthand/topic/MS%20on%20specific%20profile%20choices).
  One more reason not to sort the targets, and to keep the mark on the target itself.
- Inheritance. Eric Haas, 2023-08-03: a derived profile that marks one more type loses
  the mark its base put on another: "I think it should inherit … I checked the snapshot
  source and indeed the base DateTime type and MS extension is missing." Grahame Grieve,
  2023-08-04: "fixed next release" —
  [IG creation › must support type extension not inherited](https://chat.fhir.org/#narrow/stream/IG.20creation/topic/must%20support%20type%20extension%20not%20inherited).
  So an inherited mark stays. (The US Core 6.1.0 package is dated 2023-06-30, before that
  message; that its 13 rows have no mark for this reason is likely, not checked.)
- The repeated mark. Lloyd McKenzie, 2025-07-15: "I'm seeing this in the snapshot" — the
  same extension twice on one type; Chris Moesel: "it would be better for SUSHI not to
  propagate the inherited type-must-support extension to types in the differential"
  (SUSHI-1575); Lloyd McKenzie, 2025-12-05: "it's happening again" —
  [IG creation › type-must-support is getting repeated](https://chat.fhir.org/#narrow/stream/IG.20creation/topic/type-must-support%20is%20getting%20repeated).
  The 23 rows of mCODE 4.0.0 show the same thing.
- What is next. Grahame Grieve, 2024-11-14, to a rule about must-support targets:
  "really, you should be using obligations" —
  [IG creation › Must Support Target Error for Reference type Element](https://chat.fhir.org/#narrow/stream/IG.20creation/topic/Must%20Support%20Target%20Error%20for%20Reference%20type%20Element).

The pages of the specification were downloaded and the quoted text found in them. The
chat quotes are from a local mirror of chat.fhir.org; the links are built from the stream
and topic names and were not opened.

### Who uses the marks

Of 17 packages four: US Core (252 marked entries over three versions), mCODE (19), PDex
(5), CDex (1).

## Decisions

Taken with the user while this was done:

1. The targets are not sorted.
2. `refers` is a list of objects, always — not strings with a parallel field, and not
   "a string or an object".
3. The key of the canonical is `profile`, after `targetProfile`.
4. The mark of a target is `mustSupport` of its object, with three states.
5. The mark of a type is a field of its own, `typeMustSupport`, on the variant. Using the
   variant's `mustSupport` for it was tried first and dropped: that field is already the
   flag of the variant's own row, a marked type may belong to an element that is not
   must-support, and a mark may be `false`.

## Code and tests

- `src/converter/type-must-support.ts` — the extension, read and written.
- `src/converter/element-transformer.ts` (`buildReferenceTargets`, `transformElement`),
  `src/converter/choice-handler.ts` (`withDeclaredMark`),
  `src/converter/to-structure-definition.ts` (`buildType`, `writeTargets`),
  `src/converter/snapshot.ts` (the type-slice row of a variant).
- `src/validator/references.ts` — `checkTargetList`.
- `test/unit/type-entries.test.ts` (27 tests); `test/cases/translator/types.yaml` and
  `test/cases/roundtrip/profiles.yaml` (two cases each).
