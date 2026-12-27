# The official validator test suite

[github.com/FHIR/fhir-test-cases](https://github.com/FHIR/fhir-test-cases) is the
suite the reference validators are tested with: `validator/manifest.json` lists the
cases, `validator/outcomes/java/` holds what the Java validator answers for each.
`scripts/official-suite.ts` runs every case through this validator and compares.

- [Running it](#running-it)
- [What is compared](#what-is-compared)
- [Where we are](#where-we-are)
- [What is not run](#what-is-not-run)
- [What the runner does not do yet](#what-the-runner-does-and-does-not-do-yet)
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

fhir-test-cases at `bde5d079` (2026-12-10): 28 suites, 1340 cases, 1548 runs. Measured on
fhirschema 0.2.0 with the rule `unique-id` (fs217) and the references between carried
resources (DESIGN.md §5.10) added, with `--tx` and `--fetch-canonicals`.

| | Runs |
|---|---|
| All | 1548 |
| Not run | 67 |
| No recorded Java outcome | 1 |
| **Compared** | **1480** |
| **Agree** | **1188 — 80.3 %** |
| Match | 1034 — 69.9 % |
| Both clean | 788 |
| Both with errors | 400 (the same number in 246) |
| We report an error, Java none | 14 |
| Java reports an error, we none | 278 |

| Run | Compared | Agree | We miss | Only we report |
|---|---|---|---|---|
| the resource against its type (`base`) | 1291 | 1031 | 250 | 10 |
| against the profile of the case (`profile`) | 189 | 157 | 28 | 4 |

**The runner sets the validator up as the Java suite does.** An unknown extension is an
error (`errorOnUnknownExtension`), except under the domains a case allows
(`allowed-extension-domain`) and on example hosts unless the case says `examples: false`.
The packages of a run are those of `DEFAULT_CONFIG.defaultPackages` for the FHIR version —
the core and the HL7 extensions package — with the version of the extensions package
the manifest names (`versions.extensions`, `5.3.0-ballot`), as the Java suite does; then
the packages of the case. No domain is let through by the runner: an extension of HL7 is
checked against its definition. A cross-version extension
(`http://hl7.org/fhir/5.0/StructureDefinition/extension-…`) gets its definition from fcm
`createXverResolver` over the tables of `crossVersionPackage` (fixture
`hl7.fhir.xver-extensions@0.1.0`, folder `other/`), as Java builds it from the same package
(FHIR-83: `patient-xver`, `patient-xver-bad`, `ext-xver-modifier-2` match now). Before,
such an extension without a definition was not judged (FHIR-80:
13 runs agree now, among them `bundle-urn`, `contained-canonical`, `obs-vs-1`, the
`xver` runs and `signatures-parameters-example`).

**Cases the suite itself does not use are not compared.** 17 cases of the manifest
carry `"use-test": false`; the Java suite returns before validating such a case, so the
outcome recorded for it is nobody's answer. Until FHIR-62 the runner compared with it:
9 runs, of which 7 agreed and 2 counted as misses (`AuditEvent-slice23-second`, both
runs). They are listed under "not run" now — the numbers above went down by that much,
and the validator did not change.

**Until this run the numbers for `profile` runs were wrong, and the runner was at
fault**: it handed `validate()` the url of the profile where a schema is expected, so
the profile was never applied — 184 of the 190 runs gave the findings of the `base`
run. 96 of them agreed then; 147 of 189 do now.

| FHIR version | Compared | Agree |
|---|---|---|
| R4 (4.0) | 934 | 759 |
| R5 (5.0) | 482 | 379 |
| STU3 (3.0) | 55 | 41 |
| R4B (4.3) | 9 | 9 |

| Suite | Compared | Agree |
|---|---|---|
| profile | 422 | 360 |
| general | 203 | 195 |
| tx | 136 | 107 |
| questionnaire | 119 | 50 |
| tx-knowledge | 95 | 95 |
| sd | 57 | 27 |
| extensions | 54 | 49 |
| xhtml | 52 | 43 |
| bundle | 51 | 44 |
| references | 48 | 43 |
| matchetype | 41 | 40 |
| fmt | 36 | 25 |
| measure | 34 | 25 |
| dsig | 23 | 21 |
| cdshooks | 20 | 0 |
| xver | 17 | 16 |
| invariants | 15 | 11 |
| package-versioning | 12 | 12 |
| api | 11 | 5 |
| security, shc | 7 each | 4, 5 |
| logical, tx-advanced | 5 each | 2, 2 |
| v2, cda, versions, scoring | 4, 3, 2, 1 | 4, 0, 2, 1 |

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

**The 14 errors only we report** — none in STU3 or R4B, and none of them a fault of the validator's own code:

| Runs | Why | Whose |
|---|---|---|
| `fhirpath-good`, `matchetype-pattern-1`, `contained-resource-bad-id-ignore`, `type-ref-unchecked` | the case runs with a setting the validator does not have: `matchetype`, `validateContains: IGNORE`; and Java checks the type in the text of a relative reference only with `assumeValidRestReferences`, we always do (`fs1001` — the one finding left in `fhirpath-good` and in `type-ref-unchecked`) | a setting |
| `narrative-binary`, `narrative-binary-bad` (`fs104`) | `data` is `MEKH....SD/Z`. Java counts letters, digits and `/ = +`, passes over anything else and asks only for a multiple of four. We hold base64 to RFC 4648 | on purpose |
| `ext-target-version-specific-media-r5` (`fs1006`) | a target profile that does not exist in this FHIR version: an error by decision | on purpose |
| `custom-resource` (`fs201`) | the definition of the new resource type comes as a snapshot only, with no differential — the one such definition of the 277 in the suite. The converter reads the differential | a limit |
| `multi-profile-same-resource` (`fs1006`) | the target profiles of the reference are `#pract1` / `#pract2` — profiles contained in the profile itself. Such a target is not found | a limit |
| `viewdefinition-profile-definition` (base), `-derived` (base and profile) (`fs201`) | a resource of an additional type (package sql-on-fhir, built on R6) names its definition in a property `resourceDefinition`; we do not know that property | a limit |
| `patient-translated-codes` (profile, `fs504`) | the base binding still applies, and the server reports the display the profile's own value set accepts | a known difference |
| `standards-status-r4` (`fs1103`) | Java takes the definition of the extension from the R4 core, we from the extensions package, whose contexts differ | a known difference |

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
| **the runner applies the profile of the case** (it passed a url where a schema is expected) | 37 more `profile` runs agree; 4 became errors only we report (see the table above) |
| the runner loads the packages a case ships as a file, their dependencies by `package-map`, and answers bindings from the ValueSets of the case | all 12 `package-versioning` runs agree, in the number of errors too (6 of them were a false `fs701`, 6 a coincidence) |
| fixtures for cqm, crmi, davinci-pas, mcode 1.0.0, US Core 4.0.0, dental-data-exchange, sql-on-fhir | the cases that name them run against them |
| a resource slot a profile narrows to several types is not read as a choice (DESIGN.md §9.5) | `profile-parameters-complex` agrees now: 3 false `fs301` gone. No other run changed |
| a `contentReference` a profile restates leads to the definition of the type, not to the profile (DESIGN.md §5.15) | no run changed: no case of the suite has such a profile without the extension below |
| the extension `contentReferenceProfile` is read: the element is held to the named element of a profile as well, and a value that leads nowhere is `fs703` (DESIGN.md §5.15) | 5 more runs agree: `questionnaire-missing-text`, `composition-missing-title`, `cyclic-missing-title`, `unresolvable-references` of `content-reference-profile`, and `sdc-instance-bad`, whose profile uses the extension. `cyclic-missing-title-with-entry` now has the same number of errors. No other run changed |
| a row of a profile that names a child its type does not have is not applied (DESIGN.md §5.16) | no run changed. One case has such a profile (`parameters-profiled-resource-multiple`: a candidate requires `Patient.dateOfBirth`); it agreed before because none of several profiles of a type was applied |
| an element that allows several profiles of its type is checked: the value has to conform to at least one, none is `fs704` (DESIGN.md §5.3) | 4 more `profile` runs agree: `profile-choice-1`, `no/Person-test-bad`, `inv-checks` — with the same number of errors as Java — and `bundle-alternative-guides` of `content-reference-profile` (Java 4 errors, we 2: it reports the unmatched entry twice and a finding once per candidate) |
| slices told apart by the target of a reference — a discriminator through `resolve()` — are recognised when the target is a contained resource or an entry of the Bundle (DESIGN.md §10.1) | 3 more `profile` runs agree, with the same number of errors as Java: `profile-slicing-type-example-bad` (by type), `profile-slicing-bad-1` (by profile), `value-slicing-bad-1` (by value) |
| a slice that states its value as a whole (`fixedContactPoint: { use: 'home' }`) is recognised by what that value holds at the discriminator path (DESIGN.md §10.1) | 1 more `profile` run agrees: `ad-practitioner-resource` — the item is in the slice and breaks its fixed value. Java reports the two extra children (2 errors), we the value as a whole (`fs206`, 1) |
| the extension `minLength` on a row of a profile is kept and checked: a shorter value is `fs214` (DESIGN.md §5.11) | 1 more `profile` run agrees, with the same number of errors as Java: `patient-min-length` |
| `mustHaveValue` and `valueAlternatives` are read (in R4 from the cross-version extensions) and checked on an element without a value: `fs404`, `fs405` (DESIGN.md §7) | 2 more `profile` runs agree, with the same number of errors as Java: `patient-value-present-bad`, `patient-value-alternative-bad` |
| an entry of `type.profile` with the extension `profile-element` names one element of the profile: the value is held to that element, and a slice built like it is recognised by what it fixes (DESIGN.md §5.3) | 1 more `profile` run agrees, with the same number of errors as Java: `document-bad-bad-sections` |
| a `fullUrl` that reads as the address of a resource on a server has to end with the type and id of the resource in the entry: `fs1008` (DESIGN.md §5.14) | 9 more runs agree: `bundle-with-contained`, `document-css`, `entry-resource-bad1`, `bundle-ihe-good`, `azatadha/example-params-1` (both runs) and three of `relative_reference_to_fullUrl.*`. In four of them Java reports more than that one error (a display, a narrative link, an entry out of reach of the Composition), so the number of errors differs |
| `Attachment.size` and `Attachment.hash` are compared with `Attachment.data`: `fs215`, `fs216` (DESIGN.md §5.17) | 9 more runs agree: `attachment-with-wrong-size`, `base64-ws-wrong-size` and `base64-ws-wrong-hash` (R4 and R5), `dr-bad-att-hash`, `attachment-inconsistent-size-qr` — with the same number of errors as Java — and both runs of `ch/mixed-valueset-dr` (Java has more there: a display, a binding, and the size limit of the profile, `maxSize`, which is not read) |
| The XHTML of a narrative is checked: `fs123`–`fs127` (DESIGN.md §5.19) | 30 runs change, all towards Java: 24 more agree. The same number of errors as Java in 15 (`ab-list-slicing`, `ex-pat`, `extension-slice` base and profile, `list-xhtml-empty`, `-wrongns1` / `-wrongns2` and their `-json`, `-wrongns3`, `-xxe2`, `narrative-empty`, `patient-url-bad`, `xhtml-escaped-fragments`, `xhtml-url-attributes`); in the others Java counts more — `txt-1` next to its own message, one error per link |
| an extension is checked against the `context`, `contextInvariant` and FHIR versions of its definition: `fs1103`, `fs1104`, `fs1105` (DESIGN.md §5.18) | 10 more `base` runs agree, with the same number of errors as Java: `ext-ctxt-bad-active`, `-rtype`, `-address`, `-ext`, `exta-ctxt-bad-name`, `extb-ctxt-bad`, `maiden-name-extension`, `ext-ctxt-resource-bad`, `extension-version-restriction-range-r5`, `extension-version-restriction-range-ctxt-r5`. Two more runs come closer: `bug824/bug824-resource` (profile) and `q-coepi`. Not reached: the two `-r3` cases of the version range (the FHIR version of an STU3 resource is not known) and `standards-status-r3` / `-r4b` (the definition is in a package the runner does not load) |

## What is not run

| Why | Runs |
|---|---|
| the file is not JSON or XML we parse (JSON with comments, broken JSON or XML on purpose, CDA) | 25 |
| the case is marked `"use-test": false`: the Java suite does not run it | 20 |
| the profile of the case does not read as a StructureDefinition | 14 |
| `.txt`, `.fml`, `.ndjson`, `.jwt` | 7 |
| FHIR 1.4: no schemas of this version | 1 |

Packages some cases name that have no fixtures — those cases run without them:
`hl7.fhir.uv.tools` (2 cases; named without a version), `hl7.fhir.uv.xver-r5.r4`
0.1.0 (2), `us.nlm.vsac` 0.7.0 (1). Dependencies of the packages that are loaded are
mostly not as such: the extensions and terminology packages (`hl7.fhir.uv.extensions.r4`,
`hl7.terminology.r4`) are loaded for every run from `defaultPackages`, in the versions the
manifest names (`versions.extensions`, `versions.terminology`), as ValidationTests does;
`hl7.fhir.uv.cql`, and the US Core releases davinci-pas builds
on. A run lists them in `missingDependencies`.

## What the runner does, and does not do yet

It does:

- load the packages of a case — from fixtures, or from the `.tgz` the case ships in
  the suite, with the dependencies its `package.json` names (found through the
  `package-map` of the case, or among the fixtures);
- apply the profile of the case in the `profile` run;
- answer the deferred bindings from the ValueSets and CodeSystems of the case itself —
  its `supporting` files and the packages it names: one the suite ships as a `.tgz`, and
  one loaded from fixtures, whose ValueSets and CodeSystems are read from its tarball in
  `.cache/fhir-packages` (a fixture holds the StructureDefinitions only), with the
  dependencies of both — and from nothing else. The packages loaded for every run
  (`defaultPackages`) give none. A package named by a case whose tarball is not there is
  listed in `missingTerminology` of the run (`hl7.fhir.test.verA`, 6 runs)
  (`src/validator/local-terminology.ts`: a value set that is whole code systems or lists
  of codes; anything else stays unanswered — also a value set or a code system given in
  several versions when the reference names none);
- read a `supporting5` file with the R5 schemas;
- follow `no-tx` of a case (32 cases): with `--tx` the server is not asked for it, as the
  Java tests run it with no terminology server; the value sets and code systems of the
  case still answer;
- give `resolve()` of an invariant the files of the suite, for every case: the FHIRPath
  host of Java, when a reference is not found inside the resource, asks the fetcher of
  its tests whatever `validateReference` says, and that fetcher answers with the file the
  reference names (`Practitioner/1` → `practitioner-1.json` or `.xml`, `Patient/test` → an
  empty Patient). The runner passes the same answer as `resolveReference` of the context;
- leave out a finding whose invariant key the case names in `suppress`;
- follow `validateReference` of a case (26 cases), as far as existence goes: whether the
  target of a reference exists is answered as the fetcher of the Java suite answers it —
  a file of the suite named by the reference is there (`Patient/x` → `patient-x.json` or
  `.xml`, then the same for what follows the first `/`), `Patient/test` always is, anything
  else is not — and a missing target is an error, as in Java (`severity` of the rule
  `reference`). What Java does not judge is not judged: a conditional reference
  (`Type?…`), an example host unless the case says `examples: false`, and a target that is
  not found under `CHECK_TYPE_IF_EXISTS`. A reference Java resolves inside the resource —
  contained, an entry of the Bundle, the resource of another parameter — is resolved by
  the validator itself and never reaches this.

It does not:

| Setting of a case | Cases | What Java does with it |
|---|---|---|
| `fetcher` | 80 | fetches what a reference points at — from the network, or from a file of the suite |
| `matchetype` | 39 | reads the resource as a pattern with wildcards |
| `logical` | 27 | a third run, with its own packages and its own expected outcome |
| `validateReference`, beyond existence | 26 | checks that the fetched target has the right type (`CHECK_EXISTS_AND_TYPE`) or is valid against the profile required of it (`CHECK_VALID`). The resolver of fhirschema says whether a target exists and which profiles it claims, not what it is |
| `assumeValidRestReferences` | 11 | takes the type of the target from the text of a relative reference |
| `validateContains` | 2 | checks contained resources, or ignores them |

- **A binding a derived profile states again.** The validator asks the binding of every
  profile in the chain (DESIGN.md §5.4: "both report"); Java reads the snapshot, where
  the derived profile's binding is the only one. They differ when the value set of the
  derived profile is not within the one of its base: in `no.gastronet`
  `colonoscopyreport-current-medication-gastronet` binds `medication[x]` to
  `no-colonoscopy-current-medication`, its base to `no-colonoscopy-medication`; the only
  code they share is NullFlavor `OTH`, and neither medication in the example is in the
  base value set — two `fs501` Java does not report. The verdict of the run agrees.
- **A code a value set of a package lists.** With the value sets of a package answered
  locally, a concept whose code the value set lists is `in`, and its codings are not
  asked about their code system (DESIGN.md §5.21, the limit). Java asks and reports
  `Unknown code` and `Wrong Display Name` for SNOMED codes the package lists and the
  server does not have: three findings of `no.gastronet` the runner had before it read
  the package and has no more. The verdict of the run agrees.
- **`standards-status` in R4.** The R4 core has its own definition of
  `structuredefinition-standards-status` (context `Element`); the extensions package
  `5.3.0-ballot` has a newer one whose contexts do not include `CodeSystem`. Java takes
  the core one in R4 (no error) and the package one in R4B (an error); we take the
  package one in both, so `standards-status-r4` is an error only we report. Why Java
  differs between R4 and R4B is not found yet.
- **Missing profiles: fetched only with `--fetch-canonicals`.** A case with
  `"fetch-canonicals": true` (one: `patient-auto-profile`) names a profile that is in none of
  its files; Java downloads it. With `--fetch-canonicals [<dir>]` the runner does the same
  through the package manager: `@atomic-ehr/fhir-canonical-manager` with
  `resolveMissing` (catalog `https://packages2.fhir.org/packages`, one manager per FHIR
  version, working directory `<dir>/<version>`) installs what the catalog names; for that case the runner's source of definitions is
  the case's own packages, then fcm, and the validator asks it where the walk needs a definition (DESIGN.md §11.2). The case then
  has Java's three errors (`gender` and `identifier` required by `us-quality-core-patient`,
  `us-core-6` on `name`). Without the flag nothing goes to the network and the case is a
  miss. The numbers above are with `--tx` and `--fetch-canonicals`.
- **A profile is validated as any other resource.** Java has checks of a
  StructureDefinition of its own; 7 `sd-*` runs of `content-reference-profile` are
  misses for one of them (a `contentReferenceProfile` that leads nowhere, reported on
  the profile). We report it on the data the profile is applied to (`fs703`).
- **A terminology server only with `--tx`.** Without it a binding to a value set that
  is not among the files of the case stays deferred and the case is a miss. With
  `--tx https://tx-dev.fhir.org` (the server of the Java tests) the case files are asked
  first, then the server (`r3`, `r4` — also for R4B —, `r5`), through an answer cache on
  disk (`--tx-cache <dir>`, default `.cache/tx`; or `--tx-cache <file.json>` — one file per FHIR version, read into memory): the numbers above are with it (a `Coding` no binding asks about is checked against its code system as well — DESIGN.md §5.21).
  Two known differences: `patient-translated-codes` (profile) — the base binding
  still applies and the server reports the display the profile's own value set accepts;
  `ext-context1` — a code system version the server does not have is unknown here, an
  error in Java.
- **Our expected outcome is always Java's.** The suite also records Firely's.

## The other suite: `test/cases/validator`

`test/cases/validator/*.yaml` is this repository's own suite, and part of
`bun run test`: each case states the issues we must report, by code and path. Many of
its cases were imported from an older fhir-test-cases (`06c1488`, 974 cases) and
reviewed by hand — `test/cases/imports/FHIR-TEST-CASES.md`. The official run above is
the wider, unreviewed measure: every case of the current manifest, verdict only.
