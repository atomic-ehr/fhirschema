# The official validator test suite

[github.com/FHIR/fhir-test-cases](https://github.com/FHIR/fhir-test-cases) is the
suite the reference validators are tested with: `validator/manifest.json` lists the
cases, `validator/outcomes/java/` holds what the Java validator answers for each.
`scripts/official-suite.ts` runs every case through this validator and compares.

- [Running it](#running-it)
- [What is compared](#what-is-compared)
- [Where we are](#where-we-are)
- [What is not run](#what-is-not-run)
- [What the runner does not do yet](#what-the-runner-does-not-do-yet)
- [The other suite: `test/cases/validator`](#the-other-suite-testcasesvalidator)

## Running it

```bash
git clone --depth 1 https://github.com/FHIR/fhir-test-cases ../fhir-test-cases
bun run prepare-fixtures
bun run official-suite --out /tmp/official.json
```

| Option | Meaning |
|---|---|
| `--root <dir>` | the checkout of fhir-test-cases; default `../fhir-test-cases` |
| `--out <file>` | every run as JSON: ours and Java's error counts and messages |
| `--only <name,…>` | only these cases |
| `--versions <3.0,4.3,…>` | only the cases of these FHIR versions |
| `--skip <suite/version/name/run,…>` | leave these runs out |
| `--progress <file>` | the run being started is appended here — tells which case hung |

It prints the totals and the agreement per suite. It is a measurement, not a test:
it never fails the build.

## What is compared

A manifest entry is one or two **runs**: the resource against its own type (`base`),
and — when the entry has `profile` — against that profile (`profile`). Each run has
its own recorded Java outcome.

| Word | Meaning |
|---|---|
| **agree** | both sides say "no errors", or both say "errors" |
| **match** | the number of errors is the same too |

Errors are our issues of severity `error` against Java's `error` and `fatal`.
Warnings are not compared. Messages and paths are not compared: an agreement says
the verdict is the same, not that the reason is.

## Where we are

fhir-test-cases at `bde5d079` (2026-12-10): 28 suites, 1340 cases, 1548 runs.

| | Runs |
|---|---|
| All | 1548 |
| Not run | 49 |
| No recorded Java outcome | 10 |
| **Compared** | **1489** |
| **Agree** | **1001 — 67 %** |
| Match | 897 — 60 % |
| Both clean | 792 |
| Both with errors | 209 (the same number in 105) |
| We report an error, Java none | 16 |
| Java reports an error, we none | 472 |

| FHIR version | Compared | Agree |
|---|---|---|
| R4 (4.0) | 942 | 637 |
| R5 (5.0) | 483 | 321 |
| STU3 (3.0) | 55 | 35 |
| R4B (4.3) | 9 | 8 |

| Suite | Compared | Agree |
|---|---|---|
| profile | 427 | 293 |
| general | 204 | 178 |
| tx | 136 | 86 |
| questionnaire | 122 | 46 |
| tx-knowledge | 95 | 94 |
| sd | 57 | 24 |
| extensions | 54 | 34 |
| xhtml | 52 | 26 |
| bundle | 51 | 27 |
| references | 48 | 36 |
| matchetype | 41 | 40 |
| fmt | 36 | 25 |
| measure | 34 | 22 |
| dsig | 23 | 18 |
| cdshooks | 20 | 0 |
| xver | 17 | 13 |
| invariants | 15 | 11 |
| package-versioning | 12 | 6 |
| api | 11 | 5 |
| security, shc | 7 each | 4, 3 |
| logical, tx-advanced | 5 each | 2, 2 |
| v2, cda, versions, scoring | 4, 3, 2, 1 | 3, 0, 2, 1 |

**The errors we do not report.** Sorted by the text of Java's messages — a rough sort
by pattern, not a reviewed one — for the 443 of R4 and R5 as they were at the first
run:

| Kind | Runs |
|---|---|
| terminology: a code not in a value set, a wrong display, an unknown code system | about 114, and part of 26 mixed ones |
| profile: slices, cardinality, fixed values | 78 |
| other (20 of them the whole `cdshooks` suite: not FHIR resources) | 70 |
| references and Bundle | 37 |
| Questionnaire and QuestionnaireResponse | 24 |
| StructureDefinition, CapabilityStatement checked as definitions | 21 |
| narrative (xhtml) | about 17 |
| format | 9 |
| invariants | 4 |

The 20 of STU3: terminology and displays 10, extensions (a version in the url, the
context, an unknown extension as an error) 4, slices of a profile 2, definitions 2,
Questionnaire and a document Bundle 1 each. R4B: 1.

**The 16 errors only we report** — none in STU3 or R4B:

| Runs | Why | Whose |
|---|---|---|
| 6 `package-versioning-*` (`fs701`) | the local test packages `hl7.fhir.test.versions` are not loaded | the runner |
| `viewdefinition-profile-definition-derived` (`fs201`) | no fixtures for `hl7.fhir.uv.sql-on-fhir` | the runner |
| `fhirpath-good`, `matchetype-pattern-1`, `contained-resource-bad-id-ignore` | the case runs with a setting the runner ignores (a fetcher for `resolve()`, `matchetype`, `validateContains: IGNORE`) | the runner |
| `narrative-binary`, `narrative-binary-bad` (`fs104`) | `data` is `MEKH....SD/Z`. Java counts letters, digits and `/ = +`, passes over anything else and asks only for a multiple of four: dots, `=` in the middle, `T===` are valid there. We hold to RFC 4648 | on purpose |
| `ext-target-version-specific-media-r5` (`fs1006`) | a target profile that does not exist in this FHIR version: an error by decision | on purpose |
| `custom-resource` (`fs201`) | the definition of the new resource type comes as a snapshot only, with no differential — the one such definition of the 277 in the suite. The converter reads the differential, never the snapshot | a limit |
| `v2-structure` (`Structure-profile-2`) | the FHIRPath engine evaluates the argument of a function from the focus of the function, not from `$this`: `path.substring(path.indexOf('.')+1)` is empty | the engine |
| `bundle-resolve-deep` | an invariant of a Bundle profile that resolves `#id` written in an entry (DESIGN.md §5.13) | the engine, fixed in its next release |

**Since the first run** (1425 compared, 956 agree — R4 and R5 only):

| Change | Effect |
|---|---|
| STU3 and R4B have fixtures | 64 more runs compared, 45 of them agree |
| the profile of a reference target is checked (`fs1007`) | `bundle-conformsto` agrees now |
| `dom-3` is checked in code (DESIGN.md §5.12) | 5 false `dom-3` errors gone, and `patient-duplicate-contained` agrees now. 4 agreements were a coincidence and are gone with the false error: Java reports something else there (a profile that does not comply, an extension that is not allowed) |
| `%rootResource` of an entry is the entry's resource, not the Bundle (DESIGN.md §5.13) | the false `ref-1` on `#id` in an entry is gone from 12 runs: `parameters-reference` agrees now. In 7 runs that false error was the only one of ours where Java reports something else — a code or a display (terminology), a link in the narrative, a `fullUrl` that does not match the resource, a target not in the Bundle — so they are misses now: `bundle-ref`, `bundle-ref-2`, `message`, `bundle-with-contained`, `sig-bundle.json`, `bundle-ihe-good`, `parameters-reference-bad` |
| references between the entries of a Bundle follow the rules of Bundle (DESIGN.md §5.14) | `bnd-ambiguous-refs` agrees now (one `Type/id` under two `fullUrl`s is no error), and so does `bundle-document-versioned-references-bad` (a reference that several versions answer is an error) |
| an element with `elementReference` keeps its own cardinality and invariants (DESIGN.md §5.15) | `ext-recursion` agrees now. `sig-xhtml-example` agreed by coincidence — a false `fs203` on `Consent.provision.provision` where Java reports extensions that are not allowed — and does not any more |
| a required binding with no value but a cross-version extension is a warning | `xver-valueset-4_5` agrees now |
| the test XML reader takes the prefix off a prefixed XHTML narrative (`<n:div>`) | `list-xhtml-correct2` agrees now |
| the engine reads `extension` on a complex value | `primitive-good` lost 16 false `inv-1` errors — and with them an agreement that was a coincidence: Java reports 3 errors there, we none |

## What is not run

| Why | Runs |
|---|---|
| the file is not JSON or XML we parse (JSON with comments, broken JSON or XML on purpose, CDA) | 25 |
| the profile of the case does not read as a StructureDefinition | 14 |
| `.txt`, `.fml`, `.ndjson`, `.jwt` | 8 |
| FHIR 1.4: no schemas of this version | 1 |
| the file of the case is not in the suite | 1 |

Packages some cases name that have no fixtures — those cases run without them:
`hl7.fhir.uv.cqm` and `crmi` 1.0.0 (17 cases), `sql-on-fhir` 3.0.0-ballot (9),
`davinci-pas` 2.1.0 (8), `hl7.fhir.test.versions` (12), `mcode` 1.0.0 (3),
`hl7.fhir.uv.tools`, `swiss.mednet.fhir`, `us.core` 4.0.0 (2 each).

## What the runner does not do yet

- **Case settings are ignored**: `fetcher`, `validateReference`,
  `assumeValidRestReferences`, `allowed-extension-domain`, `matchetype`, `logical`,
  `no-tx` and the rest. A case that depends on one is run with our defaults.
- **No terminology server.** Every case whose error is a terminology one is a miss.
  The validator defers those checks ([deferred-checks.md](deferred-checks.md));
  the runner gives it no engine to answer them.
- **Our expected outcome is always Java's.** The suite also records Firely's.

## The other suite: `test/cases/validator`

`test/cases/validator/*.yaml` is this repository's own suite, and part of
`bun run test`: each case states the issues we must report, by code and path. Many of
its cases were imported from an older fhir-test-cases (`06c1488`, 974 cases) and
reviewed by hand — `test/cases/imports/FHIR-TEST-CASES.md`. The official run above is
the wider, unreviewed measure: every case of the current manifest, verdict only.
