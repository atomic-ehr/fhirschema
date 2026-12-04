# HL7 fhir-test-cases — import registry

Source: [github.com/FHIR/fhir-test-cases/validator/manifest.json](https://github.com/FHIR/fhir-test-cases/tree/master/validator)

Last recount: 2026-12-04 against commit `eb1ae1da29a7` — **1311 test cases**
in 28 suites (the registry was first written against 970). By FHIR version:
R4 831, R5 423, STU3 47, R4B 9, 2016May 1. By input format: JSON 958,
XML 346, other 7 (`.txt` 3, `.fml` 2, `.ndjson` 1, `.jwt` 1).

The manifest is now `suites[] → suites[] (one per FHIR version) → tests[]`.
Each test entry consists of:

- A FHIR resource file (JSON/XML), `file`
- Optional setup: `packages`, `profile`, `profiles`, `supporting`, `logical`,
  `matchetype`, validator settings (`validateReference`, `fetcher`, …)
- Per-implementation expected output — no longer inline text: `java`,
  `firely-sdk-current`, `firely-sdk-wip`, `brianpos` each name an
  OperationOutcome JSON file under `validator/outcomes/<impl>/`

We map the java validator's OperationOutcome `issue.details.text` (severity
`error`/`fatal` only) to our `fsNNN` codes. The mapping is hand-built — see
"Format-mapping table" at the end.

**Legend**: ✅ imported and passing · ⏸ imported with `skip: true` (finding or known gap, see `_skipReason`) · ➖ duplicate of an imported case · ⛔ N/A

## Imported

The sections below describe the first import; the 2026-12 additions are
listed case by case under "Refresh 2026-12", and current totals are in
"Roll-up".

### Hand-curated (fhir-tests-misc.yaml)

| name | module | version | status | notes |
|---|---|---|---|---|
| patient-good | (default) | R5 | ✅ | valid Patient with narrative |
| group-choice-good | (default) | R5 | ✅ | valid Group.characteristic.value[x] |
| group-minimal | (default) | R5 | ✅ | minimal Group |
| list-empty2 | (default) | R5 | ✅ | empty array → fs209 |
| group-choice-bad1 | (default) | R5 | ✅ | bare `value` (no [x]) → fs201+fs301 |
| list-minimal | (default) | R5 | ✅ | `fhir_comments` now tolerated (matches Java) |
| bundle-good | (default) | R5 | ✅ | unblocked by inner-resource walk |
| patient-lang1 | (default) | R5 | ✅ | xhtml-lang warning is out of scope; data is valid for us |
| group-minimal-tiny | general | R5 | ✅ | minimal Group |
| list-unknown-prop | general | R5 | ✅ | unknown `other` → fs201 |
| list-empty1 | (default) | R5 | ✅ | `entry: [{}]` → fs208 + fs301 |
| patient-id-bad-1/2/3 | general | R5 | ✅ | invalid Patient id → fs110 (manifest now names them `patient-id-bad-N / R5`) |
| group-choice-bad3 | (default) | R5 | ✅ | wrong type for valueBoolean → fs103 |

### Bulk-imported good cases (fhir-tests-r4-good.yaml, fhir-tests-r5-good.yaml)

26 zero-error cases from the manifest where the data is plain JSON
(parseable by `js-yaml`) and our validator returns `valid: true`. Both
versions covered:

- **R4** (14): patient-example-ra4, dr-example-org-2, care-plan,
  line-pattern-card-test, resource-invalid-id-0, resource-invalid-eid-0/1,
  document-manifest, params-empty-r4, structureDefinition-11179-objectClass-R4,
  json-good, ai1, ai2, sd-device.
- **R5** (12): custom-resource, list-wrong-order, list-xhtml-correct1/2,
  primitive-good-ws, patient-lang2/3, params-ws, unicode-control-chars-json,
  obs-vital-signs-mdc5, sd-slices-ms, obs-sampled-data.

### Bulk-imported bad cases (fhir-tests-r4-bad.yaml)

5 R4 bad-case cases that map cleanly to fsNNN codes:

- attachment-with-invalid-binary, attachment-tx → fs104 (invalid base64)
- empty-array → fs209 (empty array)
- ai3 → fs201 (unknown property)
- ai4 → fs107 (invalid date)

### Not imported — translator gap

- `resource-invalid-id-3`: R4 SD has `Resource.id.type = string` (with
  a typeCode extension carrying the actual `id` constraint that our
  translator doesn't lift). R5 normalized this and the equivalent
  R5 case works. Translator follow-up.

### Skipped — by design

- `list-contained` (references): scalar `subject` where R5 cardinality is
  0..*. Java permissive default; we are spec-strict (see "Java permissive
  defaults" below).

## Java permissive defaults — when our spec-strict behavior diverges

The HL7 Java reference validator is **permissive by default** on some JSON
shape questions, and surfaces strictness only under specific modules /
config flags. We choose **spec-strict by default**. Cases where Java's
default differs from FHIR JSON spec are skipped with reasons, not imported.

| Concern | FHIR JSON spec | Java default | Java strict trigger | Our default |
|---|---|---|---|---|
| Scalar in 0..* field (e.g. `subject: {ref}` for `0..*`) | array required | accepts scalar | `fmt` module → "must be JSON Array" | spec-strict (fs203) |
| Empty arrays (`field: []`) | not allowed | not allowed | always strict | spec-strict (fs303) |
| Unknown profile in `meta.profile` | not specified | silent | `-strict` flag | permissive (matches Java); `options.strict: true` to opt in |
| `fhir_comments` JSON5 extension | not valid FHIR JSON | accepts (filters out) | always permissive (Java treats as extension) | tolerated (matches Java; see DESIGN §15) |

When Java permissive default would force us to either weaken our spec
compliance or rewrite a test's data, we skip with an explicit comment
referencing this section.

If/when we need to match Java's permissive defaults (e.g. for FHIR-server
compatibility), the validator can grow opt-in flags symmetric to
`options.strict` — see DESIGN §15.

## Stats by suite

Recounted from the manifest on 2026-12-04. "Imported" counts YAML cases in
`test/cases/validator/fhir-tests-*.yaml` by the suite the manifest puts them
in today (cases were moved between suites upstream since the first import).

| Suite | Total | R4 | R5 | other ver. | JSON | XML | Plain* | Imported (active) | Imported (skip) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| api | 11 | 5 | 6 | 0 | 11 | 0 | 9 | 1 | 2 |
| bundle | 51 | 40 | 6 | 5 | 31 | 20 | 36 | 5 | 8 |
| cda | 7 | 3 | 4 | 0 | 0 | 7 | 0 | 0 | 0 |
| cdshooks | 20 | 20 | 0 | 0 | 20 | 0 | 0 | 0 | 0 |
| dsig | 13 | 13 | 0 | 0 | 10 | 3 | 13 | 0 | 0 |
| extensions | 54 | 31 | 13 | 10 | 29 | 25 | 21 | 9 | 7 |
| fmt | 47 | 18 | 24 | 5 | 25 | 21 | 46 | 8 | 4 |
| general | 194 | 84 | 96 | 14 | 150 | 44 | 145 | 61 | 21 |
| invariants | 10 | 6 | 4 | 0 | 8 | 2 | 4 | 3 | 2 |
| json5 | 8 | 8 | 0 | 0 | 8 | 0 | 8 | 0 | 0 |
| logical | 6 | 5 | 1 | 0 | 1 | 5 | 0 | 0 | 0 |
| matchetype | 41 | 40 | 1 | 0 | 41 | 0 | 0 | 0 | 0 |
| measure | 34 | 31 | 3 | 0 | 27 | 7 | 5 | 0 | 0 |
| package-versioning | 12 | 12 | 0 | 0 | 12 | 0 | 0 | 0 | 0 |
| profile | 262 | 139 | 112 | 11 | 164 | 98 | 12 | 55 | 37 |
| questionnaire | 123 | 112 | 5 | 6 | 109 | 14 | 14 | 0 | 0 |
| references | 48 | 27 | 20 | 1 | 26 | 22 | 45 | 10 | 9 |
| scoring | 1 | 1 | 0 | 0 | 1 | 0 | 0 | 0 | 1 |
| sd | 57 | 19 | 35 | 3 | 38 | 19 | 32 | 5 | 4 |
| security | 7 | 6 | 1 | 0 | 4 | 3 | 7 | 3 | 0 |
| shc | 12 | 9 | 3 | 0 | 5 | 3 | 4 | 0 | 0 |
| tx | 128 | 73 | 53 | 2 | 108 | 18 | 71 | 1 | 0 |
| tx-advanced | 5 | 5 | 0 | 0 | 5 | 0 | 4 | 0 | 0 |
| tx-knowledge | 95 | 95 | 0 | 0 | 95 | 0 | 92 | 0 | 0 |
| v2 | 4 | 0 | 4 | 0 | 4 | 0 | 0 | 0 | 0 |
| versions | 2 | 1 | 1 | 0 | 0 | 2 | 2 | 0 | 0 |
| xhtml | 39 | 15 | 24 | 0 | 14 | 25 | 30 | 2 | 0 |
| xver | 20 | 13 | 7 | 0 | 12 | 8 | 17 | 0 | 0 |
| **all** | **1311** | **831** | **423** | **57** | **958** | **346** | **617** | **163** | **95** |

\* "Plain" = no `packages` / `profile` / `profiles` / `supporting` /
`supporting5` / `logical` / `matchetype` / `package-map` — the minimum-setup
cases.

## Refresh 2026-12: JSON cases that need no new infrastructure

Filter: version R4 or R5, JSON input, suite ∈ {general, extensions, bundle,
references, invariants, fmt, sd}, not imported yet, `use-test` not false, and
no setup keys (no packages / profiles / supporting files / terminology or
validator switches). **112 manifest cases** pass the filter; every one is
listed below, plus `obs-temp` from the `profile` suite (picked up because it
shows a FHIRPath finding).

Result: **46 imported** (25 passing, 21 `skip: true`), 16 duplicates,
48 N/A, 3 already imported under an older name.

Cases whose Java outcome contains `Constraint failed: <key>` went to two new
files that wire FHIRPath (`defaults.useFhirpath: true`):
[fhir-tests-fhirpath-r4.yaml](../validator/fhir-tests-fhirpath-r4.yaml) and
[fhir-tests-fhirpath-r5.yaml](../validator/fhir-tests-fhirpath-r5.yaml). The
existing good/bad files run without a FHIRPath engine, and adding one there
would change what their existing cases assert.

`expected` is what the Java outcome asserts, mapped to our codes. A ⏸ case
keeps that expectation and is skipped because the validator answers
differently — the note says how.

| name | suite | ver | status | file (fhir-tests-…) | expected | note |
|---|---|---|---|---|---|---|
| mr-covid-bnd1 | bundle | R4 | ⛔ N/A | — | — | 43 KB, 26 errors, mostly terminology (display/code) checks |
| mni-patientOverview-bundle-example1 | bundle | R4 | ⛔ N/A | — | — | needs terminology (wrong display); its 3 fullUrl errors are the fs1003 check already covered by bundle-duplicate-id and bundle-fullurl.yaml |
| mni-patientOverview-bundle-example1b | bundle | R4 | ⛔ N/A | — | — | document-bundle reachability rules ("entry isn't reachable from the Composition") — no fsNNN code |
| bundle-duplicate-ids-not | bundle | R4 | ⛔ N/A | — | — | 109 KB, 50 errors, mostly terminology |
| bundle-id-2 | bundle | R4 | ⛔ N/A | — | — | Bundle.link relation uniqueness — Java-only rule, no fsNNN code |
| bundle-id-3 | bundle | R4 | ⛔ N/A | — | — | searchset rules (ids, matching resource type) + terminology display — no fsNNN code |
| bundle-id-4 | bundle | R4 | ⛔ N/A | — | — | searchset rules + terminology display — no fsNNN code |
| bundle-id-5 | bundle | R4 | ⛔ N/A | — | — | only error is a terminology display check |
| bundle-with-contained | bundle | R4 | ⛔ N/A | — | — | narrative hyperlink resolution + terminology display |
| ips-htmlrefs-backwards | bundle | R4 | ⛔ N/A | — | — | narrative-link resolution inside a Bundle — no fsNNN code. Side observation: we emit fs801 ×2 for narrativeLink valueUri (allowed: valueUrl), the same 2 errors Java reports; the other 2 Java errors are not expressible |
| bundle-relative-ref-no-fullurl | bundle | R4 | ⛔ N/A | — | — | Bundle reference-resolution rules (relative reference vs fullUrl, entry without fullUrl) — no fsNNN code; we return no issue |
| bundle-bad-empty | bundle | R5 | ⏸ skip | r5-bad | fs120 | FINDING: Java reports one problem (empty value) at Bundle.entry[0].fullUrl; we report it twice — fs120 and fs1003 (fullurl-not-absolute) at the same path. |
| pat-dob-ext | extensions | R4 | ⏸ skip | r4-bad | fs1101 | FINDING (by-design divergence): Java reports "The extension … could not be found so is not allowed here" as an ERROR; we emit fs1101 at the same path with severity WARNING (DESIGN §13 fs11xx). |
| versioned-extension | extensions | R4 | ⏸ skip | r4-bad | fs206 + fs301 | FINDING: Java reports the extension URL with a version suffix (`…/patient-congregation\|4.0.0`) twice ("must not contain a version" + "Value is … but is fixed to …"); we only emit fs301 for the extension without url and nothing for the versioned url. |
| maiden-name-extension | extensions | R4 | ⛔ N/A | — | — | extension context rule ("not allowed to be used at this point") — not implemented, no fsNNN code; we return no issue |
| list-extension2 | extensions | R5 | ⏸ skip | r5-bad | fs201 + fs201 + fs201 + fs601(ext-1) | Same as list-extension1: fhir_comments is tolerated by us (Java: 2 errors). ext-1 needs FHIRPath, which this suite does not wire. We emit only fs201 for valueCodeX. (DESIGN §15 → "fhir_comments non-string entries") |
| xml-bad-entities-json | fmt | R4 | ⛔ N/A | — | — | XHTML entity check; needs an XHTML parser |
| json-empty-primitive-array | fmt | R4 | ✅ | r4-bad | fs209 | empty array of primitives (given: []) → fs209 |
| json-empty-primitive-array-ext | fmt | R4 | ⏸ skip | r4-bad | fs209 | FINDING: Java reports "Array cannot be empty" (error) at Patient.name[0].given; an empty `_given` array is not checked by us — no issue. |
| json-empty-primitive-array-both | fmt | R4 | ✅ | r4-bad | fs209 | given: [] and _given: [] → one fs209 (Java reports one error at name[0].given) |
| json-empty-primitive-array-ext-only | fmt | R4 | ⏸ skip | r4-bad | fs209 | FINDING: Java reports "Array cannot be empty" (error) at Patient.name[0].given; an empty `_given` array next to a populated `given` is not checked by us — no issue. |
| Observation-ex-pain.json | fmt | R4 | ✅ | r4-bad | fs301 + fs201 | `value` inside a primitive extension object (_valueInteger: {value: 0}) → fs201, plus missing code → fs301 |
| bad-json-close | fmt | R4 | ⛔ N/A | — | — | malformed JSON — tests the JSON parser, we validate parsed values |
| bad-json-close-2 | fmt | R4 | ⛔ N/A | — | — | malformed JSON (parser test) |
| bad-json-close-3 | fmt | R4 | ⛔ N/A | — | — | malformed JSON (parser test) |
| group-choice-empty-json | fmt | R5 | ⛔ N/A | — | — | malformed JSON (missing comma, parser test) |
| list-bad-syntax-json | fmt | R5 | ⛔ N/A | — | — | malformed JSON (missing comma, parser test) |
| list-contained-bad-json | fmt | R5 | ⛔ N/A | — | — | 4 Java errors: array shape (we: fs203 at [subject]), dom-3 (we: fs601 at [] with FHIRPath), ref-1 and "unable to resolve #pat" (we: nothing — the scalar `subject` is not walked after fs203). Not imported: one of the four has no fsNNN code |
| observation-with-trailing-dot | fmt | R5 | ⛔ N/A | — | — | `925.` is not valid JSON — lexical decimal check happens in the parser |
| patient-duplicate | fmt | R5 | ⛔ N/A | — | — | duplicate JSON property — lost by JSON.parse before validation |
| json-empty-primitive-array-r5 | fmt | R5 | ➖ duplicate | — | — | R5 twin of R4 json-empty-primitive-array (same data, same check) |
| json-empty-primitive-array-ext-r5 | fmt | R5 | ➖ duplicate | — | — | R5 twin of R4 json-empty-primitive-array-ext |
| obs-decimal | fmt | R5 | ⏸ skip | r5-bad | fs109 + fs109 + fs109 | FINDING: Java rejects 1000000000000000000, 1.000000000000000000E-24 and -1.000000000000000000E+245 against the decimal regex (max 18 digits, bounded exponent); we validate the parsed JSON number, where the lexical form is gone, and return no issue. |
| attachment-with-wrong-size | general | R4 | ⛔ N/A | — | — | Attachment.size vs decoded data length — no fsNNN code, not implemented; we return no issue |
| synthea | general | R4 | ⏸ skip | r4-bad | fs203 + fs501 | Needs a terminology evaluator: Encounter.status = "completed" is not in the required EncounterStatus value set (Java error); this suite has no terminology wired, so we only emit fs203 for reasonCode. |
| patient-meta-profile-no-value | general | R4 | ✅ | r4-good | valid | meta.profile repetition with only a data-absent-reason extension (null + _profile) must not crash |
| structuremap-import-no-value | general | R4 | ✅ | r4-good | valid | StructureMap.import repetition with only an extension must not crash |
| structuremap-dependent-input-no-mode | general | R4 | ⛔ N/A | — | — | 1 of 3 Java errors maps (fs301 group.input.mode, which we do emit); the other 2 are StructureMap semantic rules with no fsNNN code |
| resource-invalid-eid-2 | general | R4 | ⛔ N/A | — | — | 1.2 MB input (element id longer than 1 MB) — too large to inline |
| risk-assessment-probability-range | general | R4 | ✅ | fhirpath-r4 | fs601(ras-2) | probabilityDecimal 101 → ras-2 |
| contained-resource-duplicate | general | R4 | ⛔ N/A | — | — | duplicate id among contained resources — no fsNNN code, not implemented; we return no issue (and a false dom-3 with FHIRPath, see hakan-se-2) |
| base64-ws-clean | general | R4 | ✅ | r4-good | valid | Attachment.data without whitespace |
| base64-ws-linebreaks | general | R4 | ✅ | r4-good | valid | line-wrapped base64 (CRLF inside the value) is accepted; Java warns only |
| base64-ws-spaces | general | R4 | ✅ | r4-good | valid | base64 with spaces is accepted; Java warns only |
| base64-ws-wrong-size | general | R4 | ⛔ N/A | — | — | Attachment.size vs decoded data length — no fsNNN code, not implemented |
| base64-ws-wrong-hash | general | R4 | ⛔ N/A | — | — | Attachment.hash vs SHA-1 of data — no fsNNN code, not implemented |
| base64-ws-bad-char | general | R4 | ✅ | r4-bad | fs104 | illegal character inside line-wrapped base64 → fs104 |
| base64-ws-bad-padding | general | R4 | ⏸ skip | r4-bad | fs104 | FINDING: Java reports "not valid base64: incorrect ending byte" (error); we accept padding in the middle of the value and return no issue. |
| base64-ws-bad-length | general | R4 | ⏸ skip | r4-bad | fs104 | FINDING: Java reports "not a valid Base64 value" (error); once whitespace is removed the length is not a multiple of 4, we return no issue. |
| patient-id-bad-1 / R4 | general | R4 | ⏸ skip | r4-bad | fs110 | R4 translator gap: Resource.id typed `string` (typeCode extension not lifted), so the id regex is not applied; the R5 twin in fhir-tests-misc.yaml passes. We return no issue. (DESIGN §15 → "R4 Resource.id typing") |
| patient-id-bad-3 / R4 | general | R4 | ⏸ skip | r4-bad | fs110 | Same R4 Resource.id typing gap as patient-id-bad-1 / R4; we return no issue. (DESIGN §15 → "R4 Resource.id typing") |
| patient-id-bad-2 / R4 | general | R4 | ➖ duplicate | — | — | same check as patient-id-bad-1 / R4 (invalid character in id) |
| ai8 | general | R4 | ➖ duplicate | — | — | 3 of 6 Java errors are the fs301 ×3 already asserted by ai7; the other 3 are snapshot-generation errors with no fsNNN code |
| pat-ms-3.0.0 | general | R4 | ⛔ N/A | — | — | checks CodeSystem version handling — terminology server |
| pat-ms-1.0.0 | general | R4 | ⛔ N/A | — | — | terminology server (CodeSystem version) |
| pat-ms-2018-08-12 | general | R4 | ⛔ N/A | — | — | terminology server (CodeSystem version) |
| valueset-expansion-parameter-no-name | general | R4 | ✅ | r4-bad | fs301 | expansion.parameter without name → fs301 |
| valueset-expansion-parameter-empty | general | R4 | ✅ | r4-bad | fs208 + fs301 | expansion.parameter: [{}] → fs208 + fs301 (Java: "Object must have some content" + ele-1 + minimum required) |
| valueset-expansion-parameter-name-ok | general | R4 | ✅ | r4-good | valid | ValueSet.expansion.parameter with name + value[x] |
| valueset-parameter-extension-name-no-value | general | R4 | ✅ | r4-good | valid | nested extension whose value is extension-only (_valueCode) must not crash |
| ws-json | general | R4 | ✅ | r4-good | valid | string of a single whitespace: Java reports a warning only |
| issue-2771-red-description | general | R4 | ✅ | r4-good | valid | participantEffectiveDescription is a plain element, not a participantEffective[x] variant |
| issue-2771-red-description-period | general | R4 | ✅ | r4-good | valid | participantEffectiveDescription next to participantEffectivePeriod (choice) is not a double choice |
| issue-2771-red-period-description | general | R4 | ➖ duplicate | — | — | same data as issue-2771-red-description-period with JSON keys swapped — key order is invisible to us |
| parameters-no-name | general | R4 | ✅ | r4-bad | fs301 | Parameters.parameter without name → fs301 |
| params-resource | general | R4 | ✅ | r4-good | valid | Parameters.parameter.resource carrying a Patient |
| patient-hs-1 | general | R4 | ⏸ skip | r4-bad | fs402 | FINDING: Java reports "The JSON array is invalid at index 1 - must have at least one valid value" (error) at Patient.name[0].given; we return no issue. fs402 (misaligned-arrays) is declared in DESIGN §13 but never emitted by the validator. |
| patient-id-extensions | general | R4 | ⏸ skip | r4-bad | fs401 | FINDING: Java reports "Extensions are not allowed on Resource.id" (error) at Patient.id; we accept `_id.extension` and return no issue. There is no dedicated fsNNN code — fs401 (invalid-primitive-extension) is the nearest one. |
| patient-lang2a | general | R5 | ➖ duplicate | — | — | XHTML lang attribute warning only; same as imported patient-lang2/3 |
| patient-lang2b | general | R5 | ➖ duplicate | — | — | XHTML xml:lang attribute warning only; same as imported patient-lang2/3 |
| base64-ws-clean | general | R5 | ✅ | r5-good | valid | R5 Attachment: size is integer64 (JSON string), data without whitespace |
| base64-ws-linebreaks | general | R5 | ➖ duplicate | — | — | R5 twin of the R4 case of the same name (same data, same check) |
| base64-ws-spaces | general | R5 | ➖ duplicate | — | — | R5 twin of the R4 case of the same name (same data, same check) |
| base64-ws-wrong-size | general | R5 | ⛔ N/A | — | — | Attachment.size vs decoded data length — no fsNNN code, not implemented |
| base64-ws-wrong-hash | general | R5 | ⛔ N/A | — | — | Attachment.hash vs SHA-1 of data — no fsNNN code, not implemented |
| base64-ws-bad-char | general | R5 | ➖ duplicate | — | — | R5 twin of the R4 case of the same name (same data, same check) |
| base64-ws-bad-padding | general | R5 | ➖ duplicate | — | — | R5 twin of the R4 case of the same name (same data, same check) |
| base64-ws-bad-length | general | R5 | ➖ duplicate | — | — | R5 twin of the R4 case of the same name (same data, same check) |
| patient-id-bad-1 / R5 | general | R5 | ✅ (earlier) | — | — | already imported as `patient-id-bad-1` in fhir-tests-misc.yaml (the manifest renamed it) |
| patient-id-bad-3 / R5 | general | R5 | ✅ (earlier) | — | — | already imported as `patient-id-bad-3` in fhir-tests-misc.yaml |
| patient-id-bad-2 / R5 | general | R5 | ✅ (earlier) | — | — | already imported as `patient-id-bad-2` in fhir-tests-misc.yaml |
| patient-ig-ig | general | R5 | ⏸ skip | r5-bad | fs105 | FINDING: Java reports "The canonical URL cannot end in '\|'" (error) at ImplementationGuide.dependsOn[0]; we accept the canonical and return no error. |
| dr-bad-att-hash | general | R5 | ⛔ N/A | — | — | Attachment.size / hash checks — no fsNNN code, not implemented |
| issue-2771-cm-valueset-first | general | R5 | ⏸ skip | fhirpath-r5 | fs601(cmd-6) | FINDING: Java fails cmd-6 ("One of value[x] or valueSet must exist, but not both"); the runner's fhirpath.js engine is called without a FHIR model, so `value` does not resolve to `valueString`, the invariant evaluates to true and we return no error. |
| issue-2771-cm-valuestring-first | general | R5 | ➖ duplicate | — | — | same data as issue-2771-cm-valueset-first with JSON keys swapped |
| issue-2771-cm-valueset-only | general | R5 | ✅ | fhirpath-r5 | valid | dependsOn with only valueSet satisfies cmd-6 (valueSet is not a value[x] variant) |
| parameters-no-name | general | R5 | ➖ duplicate | — | — | R5 twin of R4 parameters-no-name (same data, same check) |
| encounter-period | invariants | R4 | ⏸ skip | fhirpath-r4 | fs601(per-1) | FINDING: Java fails per-1 (start "2023-06-21" and end "2023-06-21T06:20:00Z" have different precision, so `start <= end` is empty, not true). The runner calls fhirpath.js without a FHIR model, start/end are compared as plain strings, the result is true and we return no error. |
| fhirpath-bad | invariants | R5 | ✅ | fhirpath-r5 | fs601(ctm-1) | onBehalfOf with a member that is not a Practitioner → ctm-1 |
| fhirpath-null | invariants | R5 | ✅ | fhirpath-r5 | fs601(ctm-1) | member cannot be resolved → ctm-1 |
| bundle-document-versioned-references-bad | references | R4 | ⛔ N/A | — | — | Bundle versioned-reference resolution. Observed divergence, not imported: Java reports 3 errors (multiple matches / cannot find `_history/3`); we emit 2 fs1004 WARNINGS and no error. One of the three has no fsNNN code |
| parameters-reference-bad | references | R4 | ⛔ N/A | — | — | needs `validateReference: CHECK_EXISTS_AND_TYPE` (reference fetching policy) |
| hakan-se | references | R4 | ➖ duplicate | — | — | same file as hakan-se-nofetch (imported); differs only by `fetcher: standalone` |
| hakan-se-nofetch | references | R4 | ✅ | fhirpath-r4 | fs301 + fs108 + fs601(ref-1) | local reference (#id) with no contained resource → ref-1, plus fs301 medication[x] and fs108 authoredOn |
| hakan-se-2 | references | R4 | ⏸ skip | fhirpath-r4 | fs301 + fs108 | FINDING: Java reports exactly 2 errors (medication[x] missing, dateTime without timezone). With FHIRPath wired we add a third: fs601 dom-3 at [] although requester.reference points at the contained Practitioner. dom-3 uses `.as(canonical)`, which needs a FHIR model; the runner calls fhirpath.js without one, the engine throws (model.availableTypes) and a throwing invariant is reported as violated — so dom-3 fires for every resource that has `contained`, in R4 and R5. |
| target-ref-profile-empty | references | R4 | ⛔ N/A | — | — | `fetcher: standalone` (network) + 8 unknown-extension errors |
| contained-resource-bad-id | references | R4 | ⏸ skip | fhirpath-r4 | fs110 + fs601(dom-3) | R4 Resource.id typing gap: the 65-char contained id is not rejected, we only emit fs601 dom-3 at []. (DESIGN §15 → "R4 Resource.id typing") |
| bundle-conditional-reference-bad | references | R5 | ⛔ N/A | — | — | conditional-reference query syntax — no fsNNN code, not implemented |
| contained-canonical | references | R5 | ➖ duplicate | — | — | only Java error is "extension could not be found so is not allowed here" — same divergence as pat-dob-ext (fs1101 is a warning for us) |
| patient-duplicate-contained | references | R5 | ⛔ N/A | — | — | duplicate / missing id on contained resources — no fsNNN code, not implemented |
| obs-unit-profile | sd | R4 | ⛔ N/A | — | — | StructureDefinition authoring checks (invalid differential path, snapshot generation) |
| ext-ccuk | sd | R4 | ⛔ N/A | — | — | StructureDefinition authoring checks (slicing at root, snapshot generation) |
| obs-mz | sd | R4 | ⛔ N/A | — | — | snapshot generation error |
| sd-xml-namespace | sd | R4 | ⏸ skip | fhirpath-r4 | valid | FINDING: Java reports no errors; with FHIRPath wired we emit fs601 eld-19 as an ERROR on every differential.element (4×). The eld-19 expression contains a regex that the JS engine rejects ("invalid escaped character for Unicode pattern"), fhirpath.js throws, and the validator reports a throwing invariant as violated — so eld-19 fires for every ElementDefinition, in R4 and R5. |
| ext-stds-status-normative | sd | R5 | ⛔ N/A | — | — | StructureDefinition authoring checks (standards-status, extension context) |
| ext-stds-status-deprecated | sd | R5 | ⛔ N/A | — | — | StructureDefinition authoring checks |
| sd-logical-no-derivation | sd | R5 | ✅ | fhirpath-r5 | fs601(sdf-4) + fs601(sdf-6) | logical model without baseDefinition/differential → sdf-4 + sdf-6 (a third Java message, "must have a baseDefinition and a derivation", is a Java-only rule with no fsNNN code) |
| sd-range-element | sd | R5 | ⛔ N/A | — | — | profile consistency ("no value can meet the rules") — authoring check |
| sd-range-slice | sd | R5 | ⛔ N/A | — | — | profile consistency — authoring check |
| sd-card-slice | sd | R5 | ⛔ N/A | — | — | slice cardinality consistency — authoring check |
| sd-card-child | sd | R5 | ⛔ N/A | — | — | cardinality consistency — authoring check |
| sd-canonical-implements-wrong-target | sd | R5 | ⛔ N/A | — | — | `implements` canonical target type — authoring check |
| obs-temp | profile | R4 | ⏸ skip | fhirpath-r4 | valid | FINDING: Java reports no errors. With FHIRPath wired we emit fs601 ref-1 at [subject]: the R4 ref-1 expression evaluates to empty (not true) when Reference.reference is absent, and an empty result is reported as a violation. R5 changed the expression to `reference.exists() implies …`, which is true for this data. |

### Findings from this refresh (all ⏸ above)

Validator answers differently from the Java outcome:

- **Throwing FHIRPath invariant = violation.** `evaluate()` errors are
  reported as a failed constraint. With the runner's `fhirpath.js` (called
  without a FHIR model) this makes `dom-3` fire for every resource that has
  `contained` (`.as(canonical)` needs a model), and `eld-19` fire for every
  ElementDefinition (its regex is rejected by the JS engine). Cases:
  `hakan-se-2`, `sd-xml-namespace`.
- **Empty FHIRPath result = violation.** R4 `ref-1` yields empty for a
  Reference without `reference`. Case: `obs-temp`.
- **FHIRPath without a model**: `value` does not resolve to `valueString`,
  so `cmd-6` passes. Case: `issue-2771-cm-valueset-first`. Date/dateTime
  precision comparison in `per-1` also differs from Java: `encounter-period`.
- **Primitive extension arrays**: an empty `_given: []` is not reported
  (`json-empty-primitive-array-ext`, `-ext-only`); `given`/`_given` of
  different length is not reported, fs402 is never emitted (`patient-hs-1`).
- **base64**: padding in the middle and a length that is not a multiple of 4
  are accepted (`base64-ws-bad-padding`, `base64-ws-bad-length`).
- **Extension URL with `|version`** is not reported (`versioned-extension`);
  **extensions on `Resource.id`** are accepted (`patient-id-extensions`).
- **Canonical ending in `|`** is accepted (`patient-ig-ig`).
- **Decimal lexical limits** are not checked on parsed numbers (`obs-decimal`).
- **Empty `fullUrl`** is reported twice, fs120 + fs1003 (`bundle-bad-empty`).
- **Unknown extension** is an error for Java, fs1101 warning for us
  (`pat-dob-ext`) — by design, DESIGN §13.

Known gaps hit again: R4 `Resource.id` typing (`patient-id-bad-1/3 / R4`,
`contained-resource-bad-id`), `fhir_comments` (`list-extension2`), terminology
not wired (`synthea`).

## Blocked by feature gaps

| Module | Required feature |
|---|---|
| invariants, profile (most) | FHIRPath constraint engine — available (`useFhirpath`), but see "Findings from this refresh" |
| tx, tx-advanced, tx-knowledge | Terminology server (`fs5xx`) |
| references | Reference resolver (`fs10xx`) |
| bundle (bad), profile (with bundles) | Inner-resource walk per Bundle entry |
| xhtml | XHTML parser |
| cdshooks, cda, logical, v2 | Custom logical-model support |
| questionnaire, measure | Questionnaire / QuestionnaireResponse / Measure semantic rules |
| package-versioning | Package loading by version |
| sd, api (most) | StructureDefinition / SearchParameter authoring checks, snapshot generation |
| general: attachment size/hash, duplicate contained ids; bundle: link/searchset/reachability rules | Java-only rules with no fsNNN code |
| shc | Smart Health Cards JWT/signature |
| dsig | Digital signature validation |
| json5 | JSON5 / fhir_comments tolerance |
| matchetype | FHIRPath-based "matchetype" feature |
| xver | Cross-version conversion |

## Roll-up

Counted from the YAML files on 2026-12-04 (258 cases, of 1311 in the manifest):

| file | cases | active | `skip: true` |
|---|---:|---:|---:|
| [fhir-tests-fhirpath-r4.yaml](../validator/fhir-tests-fhirpath-r4.yaml) | 7 | 2 | 5 |
| [fhir-tests-fhirpath-r5.yaml](../validator/fhir-tests-fhirpath-r5.yaml) | 5 | 4 | 1 |
| [fhir-tests-ig-r4.yaml](../validator/fhir-tests-ig-r4.yaml) | 23 | 10 | 13 |
| [fhir-tests-misc.yaml](../validator/fhir-tests-misc.yaml) | 17 | 17 | 0 |
| [fhir-tests-profile-r4.yaml](../validator/fhir-tests-profile-r4.yaml) | 62 | 41 | 21 |
| [fhir-tests-profile-r5.yaml](../validator/fhir-tests-profile-r5.yaml) | 43 | 14 | 29 |
| [fhir-tests-r4-bad.yaml](../validator/fhir-tests-r4-bad.yaml) | 29 | 15 | 14 |
| [fhir-tests-r4-good.yaml](../validator/fhir-tests-r4-good.yaml) | 43 | 40 | 3 |
| [fhir-tests-r5-bad.yaml](../validator/fhir-tests-r5-bad.yaml) | 6 | 1 | 5 |
| [fhir-tests-r5-good.yaml](../validator/fhir-tests-r5-good.yaml) | 23 | 19 | 4 |
| **total** | **258** | **163** | **95** |

"Active" cases run only when their fixtures are prepared
(`bun run prepare-fixtures` + a sibling `fhir-test-cases` checkout for
`_loadProfile` cases); on a clean checkout the runner skips them.

Not imported: 1053 manifest cases — XML input (346), other FHIR
versions (57), and the suites listed under "Blocked by feature gaps".

Each skipped test keeps its data and expectation, so re-enabling is
mechanical once the validator changes.

## Format-mapping table

For future imports, the java validator's text messages map roughly to:

| java text | our code |
|---|---|
| `Unrecognized property 'X'` | `fs201` unknown-element |
| `minimum required = N, but only found M` | `fs301` required (if M=0) / `fs303` too-few |
| `Array cannot be empty` | `fs209` unexpected-empty-array |
| `Object must have some content` (+ `ele-1` on the same element) | `fs208` unexpected-empty-object (one issue) |
| `must be a boolean` / `must be a number` | `fs101`/`fs102`/`fs103` |
| `is too short` / `Invalid date` etc. | `fs104..fs123` invalid-{primitive} |
| `Slice 'X' is not matched` | `fs901` slice-not-matched |
| `cardinality of slice X is N..M but observed K` | `fs902` slice-cardinality |
| `Profile X not found` | `fs701` profile-not-found |
| `Pattern not satisfied` | `fs205` pattern-mismatch |
| `Constraint failed: <key>: …` | `fs601` with `expected: <key>` (needs `useFhirpath`) |
| `The property X must be a JSON Array, not an Object` | `fs203` expected-array |
| `The fullUrl must be an absolute URL` | `fs1003` |
| `The base64 content … is not valid base64` / `not a valid Base64 value` | `fs104` |
| `Invalid Resource id: …` | `fs110` |
| `If a date has a time, it must have a timezone` | `fs108` |
| `The extension X could not be found so is not allowed here` | `fs1101` (warning for us, error for Java) |
| `Stated Attachment Size …`, `The hash of the data did not match`, `Duplicate ID for contained resource`, `The link relationship type … can only occur once` | no code — not imported |

This table is a guideline — aidbox has been the primary source of cases
because its `matcho` format is machine-readable, while the upstream HL7
text output requires hand-mapping per case.
