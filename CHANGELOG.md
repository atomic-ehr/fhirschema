# Changelog

What changes for a user of `@atomic-ehr/fhirschema`. Newest first.

## Unreleased

### Added: validator

- **The codings of a concept whose binding did not pass are checked against their code
  systems.** A `coding` of a `CodeableConcept` under a `required`, `extensible` or
  `preferred` binding was left to that binding alone, so when the binding answered
  `not-in`, or could not tell, nothing said whether the code exists and whether its
  display is right. Such a coding is now asked about its code system after the bindings:
  `fs504` (wrong display) and `fs505` (unknown code) at `….coding.N`, beside the finding of
  the binding — a resource that passed may get these. A concept some binding found in its
  value set is as before: its codings are not asked again. The deferred check carries
  `within`, the path of the concept; an engine with `validateCodes` is called a second
  time when codings waited. DESIGN.md §5.21, `docs/deferred-checks.md`. In the official
  suite 1211 of 1480 runs agree (were 1201): `bad-display` and three
  `discriminator-type-example-*` cases of STU3, four `pas-diagnosis-type-*` cases and
  `obs-hgvs-bad` agree now. Three `pas-diagnosis-type-*-notx` cases stopped agreeing with
  it: the suite says to run them without a terminology server, a flag
  `bun run official-suite` did not read then (it does now, see "Changed: validator"
  below). A code a system describes by a pattern is unknown to the server
  as written (`NNFIN` for `NNxxx` of `v2-0203`) and is `fs505`; the Java validator accepts
  such codes by a rule of its own.
- **The code of a Quantity is checked against its code system.** A `Quantity` (and a type
  based on it: `Age`, `Duration`…) with a `system` and a `code` that no binding judges is
  asked about like a `Coding` no binding judges: a unit the system does not have is
  `fs505` at the Quantity (`fmm[Hg]`, `tbl` in UCUM), a `system` that is not absolute is `fs506`
  at `….system`. The `unit` is not asked as a display. Until now only a `Coding` was
  asked, so a resource that passed may get these findings when a terminology engine is
  given. `skip` and `severity` of the rule `code` apply. DESIGN.md §5.21. In the official
  suite 1201 of 1480 runs agree (were 1198): `bundle-ref`, `bundle-ref-2` and
  `observation-ucum`; `bug824-resource` gets the two unknown units Java reports too.
- **Additional bindings are checked.** An entry of `ElementDefinition.binding.additional`
  with the purpose `maximum`, `required`, `extensible` or `preferred` is asked beside the
  main binding, as a binding of that strength (`maximum` is a required one); until now
  the validator did not read them. A resource that passed may get `fs501` — a code outside
  the max value set of an extensible binding is the common case — or `fs502` / `fs503`.
  The entry is one more deferred check under the rule `binding` of its element. An entry
  with a `usage` context is not asked: nothing tells the validator the context. The
  cross-version extension of R4 / R4B profiles
  (`extension-ElementDefinition.binding.additional`) is read as well. DESIGN.md §5.23.
  A max value set is asked under a `preferred` main binding too, as FHIR says ("for use
  when the binding strength is 'extensible' or 'preferred'"); the Java validator checks it
  under `extensible` only, so here R4 `Patient.communication.language` outside
  `all-languages` — or written as a text with no coding — is an error it does not report.
  In the official suite 1198 of 1480 runs agree (were 1194):
  `additional-bindings-observation-1`, `additional-bindings-observation-2`,
  `observation-maxvs-text`, `observation-maxvs-wrong`; `ips-link` and `ips-link-xml` get
  the finding on `communication.language`.
- **An `id` held twice in one resource is an error: `fs217`, rule `unique-id`.** FHIR says
  the id of an element is unique within its resource, contained resources included
  ("Internal Id Scope"); until now nothing compared them. The ids of the elements of a
  resource (also what `_field` says of a primitive) and of its contained resources are one
  set; a resource carried by a Bundle entry or a parameter has its own; the `id` of the
  resource itself is not counted. **A resource that repeats an id could pass before and does
  not now** — `skip: [{ rule: 'unique-id' }]` turns the check off. New setting `idScopes`:
  places whose content has ids of its own, by default `StructureDefinition.snapshot`,
  which repeats the ids of the differential. DESIGN.md §5.22. Measured: none of the 586
  examples changed; in the official suite five runs changed, the five where the Java
  validator reports a duplicate id — 1186 of 1480 runs agree (were 1183).

- **A code is checked against a code system that was given, without a server; a supplement
  as `Coding.system` is an error: `fs508`, rule `code`.** `localTerminology` answered only
  about value sets. Now a Coding no binding asks about is also judged by the CodeSystem
  given under its `system`: a code a `complete` CodeSystem does not have is `fs505`
  ("unknown code"), and a `system` that is the url of a supplement — content `supplement`,
  or a CodeSystem that names what it `supplements` — is the new `fs508` at `….system`
  (FHIR: "The CodeSystem.url for a supplement SHALL never appear in a Coding.system").
  **A resource that passed with such a code may get these errors now**;
  `skip: [{ rule: 'code' }]` turns them off. A code that is there and has a `display`
  written is left to the next engine, which judges the display. New field of an engine's
  answer: `supplementAsSystem`. DESIGN.md §5.21. In the official suite 1194 of 1480 runs
  agree (were 1190): `supplement-1`, `supplement-1a`, `supplement-1b`, `cs-filter-bad`.
  `bug824-resource` gains the unknown code Java reports there (`13` of a system given
  with the codes 1, 2, 3).

### Changed: validator

- **A concept with no coding under a required binding is an error without a terminology
  engine.** FHIR: under a required binding of a `CodeableConcept` "at least one Coding
  element SHALL be present … text … is not an acceptable substitute for the required
  code". Such a value (`text` alone, an empty `coding`) used to be deferred like any other:
  a server answered `not-in`, `localTerminology` could not tell, and with no engine nothing
  was said. Now it is `fs501` during the walk and the question is not deferred — the same
  for an additional binding of purpose `required` or `maximum`. A resource validated
  without a terminology server may get this error where it had none. `extensible` and
  `preferred` bindings are asked as before. DESIGN.md §5.23.

- **A reference to a resource carried beside is resolved in place.** In a `Parameters` the
  resource of one parameter that refers by `Type/id` to the resource of another used to be
  deferred: the resolver was asked whether `Patient/1` exists, and the target itself was
  never looked at. Now that resource is the target at hand, as a contained resource or a
  Bundle entry is — its type and the profiles required of it are checked by the walk
  (`fs1001`, `fs1006`, `fs1007`) and the resolver is not asked. **A `fs1002` for such a
  reference goes away, and a wrong target that passed before is reported now.** It holds
  for any resource that carries others and is not a Bundle; a Bundle finds its entries by
  `fullUrl`, as before. The target is the one resource of that type and id among those the
  carrier's definition names as resources; with several of them none is, and an entry of
  the Bundle around is looked for next, as it is with none — only then is the reference
  deferred. DESIGN.md §5.10, "A resource carried beside". Measured: none of the 586 examples
  changed.
- `bun run official-suite` follows `validateReference` of a case: whether the target of a
  reference exists is answered as the fetcher of the Java suite answers it (a file of the
  suite named by the reference), and a missing target is an error. With both changes 1188
  of 1480 runs agree (were 1186): `reference-bad` and `parameters-reference-bad`.
  `docs/official-test-suite.md`.
- `bun run official-suite` follows `no-tx` of a case (32 cases): with `--tx` the server is
  not asked for such a case, as the Java tests run it with no terminology server; the
  value sets and code systems of the case still answer. 1213 of 1480 runs agree (were
  1211): `pas-diagnosis-type-a-notx`, `-ab-notx` and `-ba-notx` agree again, where the
  server had reported a code Java never asked about. `pas-diagnosis-type-b-notx` does not
  agree any more: it agreed only by that same finding, and Java's error there is of a
  binding the runner does not reach. `docs/official-test-suite.md`.
- `bun run official-suite` answers bindings from the ValueSets and CodeSystems of the
  packages a case names also when the package is loaded from fixtures: they are read from
  the tarball in `.cache/fhir-packages` (a fixture holds the StructureDefinitions only).
  A named package with no tarball is listed in `missingTerminology` of the run. 1214 of
  1480 runs agree (were 1213): `pas-diagnosis-type-b-notx`, whose value set and code
  system are both in `davinci-pas`. In `no.gastronet` the count of findings changes and
  the verdict does not: two `fs501` of a binding of a base profile Java does not report,
  and three findings of the server fewer, for SNOMED codes a value set of the package
  lists — both described in `docs/official-test-suite.md`.
- `bun run official-suite` gives `resolve()` of an invariant the files of the suite, as
  the fetcher of the Java tests does (`Practitioner/1` → `practitioner-1.json`): it is
  the `resolveReference` of the context of every case. `fhirpath-good` loses the `fs601`
  of `ctm-1` Java does not report; its `fs1001` stays (the type in the text of a relative
  reference, which Java checks only with `assumeValidRestReferences`), so the count of
  runs that agree is the same, 1214 of 1480.

### Fixed: validator

- **A value set that takes only active codes no longer accepts an inactive one.**
  `localTerminology` did not read `ValueSet.compose.inactive`: with `inactive: false` a
  code its CodeSystem marks inactive (the property `inactive` = `true`, or `status` =
  `inactive` / `retired`; `deprecated` is still active) passed the binding. It is
  `not-in` now — `fs501` for a required binding — so a resource that passed may get this
  error. When the CodeSystem is not given with content `complete`, a listed code of such a
  value set is not judged: the next engine is asked, or the binding is in
  `result.notChecked` with the reason. A value set without `compose.inactive`, or with
  `true`, is as before. DESIGN.md §5.21. In the official suite 1190 of 1480 runs agree
  (were 1188): `inactive-inactive-active` and `inactive-retired-active`.

## 0.2.0

> **Migrating from `0.1.0`:** one option is renamed — `createContext({ referenceResolver })` is
> `createContext({ references })` — and the exported types of the converter say `unknown` where
> they said `any`; the table is in [docs/migrating-to-ctx.md](docs/migrating-to-ctx.md),
> "From `0.1.0`".

### Breaking: validator

- **`referenceResolver` is `references`** — the option of `createContext` and of
  `provideValidator`, the field of the context (`ctx.references`) and the field of the
  exported type `DeferredEngines` (what `settle` takes). It is the engine that answers the
  reference checks of `resolveDeferred`, named like its pair `terminology`; the old name read
  like `resolveReference`, which is another thing (what `resolve()` of an invariant finds) and
  keeps its name — it is the name of the shared contract of `@atomic-ehr/core`. The type
  `ReferenceResolver` is the same. The old name given as an option of `createContext` or of
  `provideValidator` is an error that says the new one (`createContext({ referenceResolver })
  was renamed — it is createContext({ references })`), so an engine is not dropped without a
  word. Only the option is refused: reading `ctx.referenceResolver` in JavaScript is
  `undefined`, and TypeScript names the field that is gone. `validate` still refuses its
  removed option `referenceResolver` and now points to `createContext({ references })`;
  `references` was never an option of `validate` and is not read there — move the engine to
  the context instead of renaming the key. The message of a resolver that answers the wrong
  number of verdicts names `references.resolveMany`.

### Breaking: TypeScript types of the converter

- **The exported types of the converter have no `any`** (`src/converter/types.ts`). Nothing
  changes at run time; TypeScript code that read these without saying a type no longer
  compiles. `StructureDefinitionElement`: a key it has no field for (the index signature —
  `pattern[x]`, `fixed[x]` and the rest), `patternCodeableConcept` and the items of `mapping`
  and `example` are `unknown`; so are the items of `StructureDefinition.context`. Say the type
  or check it before reading: `const s: string = el.patternCodeableConcept` was accepted and is
  now `Type 'unknown' is not assignable to type 'string'`. `PathComponent.slicing` and `.slice`
  (and the same two on the `exit-slice` action) have a type — `PathSlicing`, `PathSlice` — so a
  key they do not name is an error. `ConversionContext.package_meta` is a record, as
  `translate` took it.

### Fixed: validator

- **A reference target that claims a profile whose bases cannot be walked to the end is no
  longer said to lack the required profile.** `resolveDeferred` compares the profiles a target
  claims with the profiles required of it by following `base`. A claimed profile that has no
  definition here, one with a base that is not found, and one whose bases go in a circle all
  ended the same way as a profile that is told not to be based on the required one: `fs1007`.
  Now `fs1007` is reported only when it is told for every claimed profile — its bases were
  walked to the definition that has no base. Otherwise the check is listed in `notChecked`
  with the reason (`whether the target has a required profile is not known: the base <url> of
  the profile <url> is not found`), and the result stays as valid as it was. Engines without
  `resolve` (`settle` called directly) get the same answer for a claimed profile that is not a
  required one, instead of `fs1007`.
- **A target that claims another version of the required profile is compared by its bases.**
  `P|2` claimed where `P|1` is required was `fs1007` at once — the definitions were not asked.
  Another version is not the required one itself, but may be based on it (`P|2` with the base
  `P|1`): its bases are walked like those of any other profile, and what cannot be told is
  listed in `notChecked`.

### Changed

- **The validator is nineteen files by topic instead of one of six thousand lines.**
  `src/validator/index.ts` is the entry and lists them (`walk.ts`, `slicing.ts`,
  `references.ts`, `bindings.ts`, …). Every declaration moved as it was — nothing was
  rewritten — and what `src/validator/index.ts` and the package export is the same, so nothing
  changes for a caller.
- **The FSH compiler is functions over one state instead of one function of fourteen hundred
  lines.** What `compileFsh` kept in its closure is the object `createCompilation(docs,
  options)` makes; the functions that were inside and need it take it first (twenty-seven do,
  fifteen need no state). The functions are in eight
  files by topic (`compile-structures.ts`, `compile-elements.ts`, `compile-instances.ts`, …)
  that `src/fsh/compile.ts`, the entry, lists. The text of the functions is the same apart
  from the state they take, and `src/fsh/compile.ts` exports what it did.
- **The bases of a definition are walked in one place** (`src/converter/bases.ts`): the
  converter, the snapshot generator, the validator and FSH used eight walks of their own, each
  with its own end on a missing base, on a circle and on a chain that is too long. The limit
  is one number, `MAX_BASES` (32). The messages of `resolveFHIRSchemaChain` and
  `generateSnapshot` are the same as before. An extension with more bases than the limit is
  listed as not checked (`the extension has more than 32 bases`) instead of being walked
  without end by a resolver that answers with a new definition every time.
- **A type is a resource type when its own definition says so (`kind: resource`)** — the
  validator no longer asks the bases of the type as well, and tells it the way FSH does. A
  specialization and a profile of a resource state the kind themselves; in the 36 packages
  the default replacements were checked against (4519 definitions) the bases would decide
  for three definitions, none of them the type of an element (R4 `MetadataResource`, a
  logical model, and two example profiles of `Composition` published as `complex-type`).
- **The FHIR version a FSH project has when its options name none is in `DEFAULT_FSH_OPTIONS`**
  (`fhirVersion: '4.0.1'`, next to `r5DefinitionsForR4`), read by `createFshValidator` and by
  `toDifferential`; it was written as a string in both. The value is the same.
  `DEFAULT_FSH_OPTIONS` has one more key — code that compared the whole object with
  `{ r5DefinitionsForR4: true }` no longer finds them equal.
- **The pattern of an `id` is written once** (`src/validator/primitives.ts`): the primitive
  `id`, the `Type/id` an engine's `resolve()` looks up in a Bundle and the `Type/id` by which
  FSH finds its own Instances were three copies of the same characters and length. Nothing
  is accepted or refused that was not before.
- **`defined({ … })` leaves out the keys that have no value** (`src/converter/defined.ts`,
  internal) where the code wrote `...(x !== undefined ? { x } : {})` by hand. The package a
  schema says it is from is read by one function (`packageRefOf`), not by three copies.
- **`@atomic-ehr/fhir-canonical-manager` 0.4.0.** Breaking in fcm, for code that makes the
  manager it gives to `createContext`: `CanonicalManager(config)` and `ReferenceManager()` are
  no longer functions — the manager is made with `createCanonicalManager(config)` (the names
  are types only, `TCanonicalManager` is `CanonicalManager`); the options `preprocessPackage`
  and `ignorePackageIndex` are refused with what to give instead (`patches`, `packageIndex`);
  a `null` or a name that is not one in `packageIndex`, `choice` and `packageManager` is
  `INVALID_CONFIG`. The installer fcm starts (bun or npm) no longer reads the user's
  `~/.npmrc` and `~/.bunfig.toml`, keeps its cache under the working directory and runs no
  install scripts; a user name and a password in the address of the registry reach the
  archive with npm too (fcm `CHANGELOG.md`, `docs/migrating-to-ctx.md`, `docs/cli-reference.md`).
  fhirschema itself called none of what was removed. Measured: the unit tests, the 586
  examples and the 1548 runs of the official suite give the same issues as on fcm 0.3.0.
- **`@atomic-ehr/fhir-canonical-manager` 0.4.1.** Inside fcm only: its manager is functions
  over one state, in twelve files by topic; the exports, their types and what the manager does
  are the same. No changes to fhirschema calls are needed. Measured: the unit tests, the 586
  examples and the 1548 runs of the official suite give the same issues as on fcm 0.4.0.

## 0.1.0

> **Migrating:** [docs/migrating-to-ctx.md](docs/migrating-to-ctx.md) says, side by side, what
> code written against `0.0.x` or a commit of `v2` before `0.1.0` writes now. Its examples are
> compiled by `bun run typecheck` (`test/types/migration.types.ts`).

The first release of the `v2` branch. `0.0.1` … `0.0.15` were published from `main`, and the
two branches have diverged: `0.1.0` is not `0.0.15` with changes on top, it is another code
base with the same purpose. `translate(sd)` is still there; the validator API is not backwards
compatible — the migration guide above says what to write. Listed below: commits `d2cbc78..`
on `v2`, up to `CONVERTER_VERSION` 30; earlier `v2` work is not listed.

Every "before → after" below was observed by running the same script against a checkout
of `d2cbc78` and of `871ef78`. Reference docs:
[validator-config](docs/validator-config.md),
[validator-schema-paths](docs/validator-schema-paths.md),
[snapshoting](docs/snapshoting.md), [converter-status](docs/converter-status.md),
[system-types](docs/system-types.md), [type-entries](docs/type-entries.md).

### Breaking: validator

- **A url of the settings is named by its host, not by a piece of its text; default
  replacements name the published text, not a list of versions** (FHIR-111, hack 50).
  - `{ contains }` of `extensionsWithoutDefinition`, `exampleExtensionUrls` and
    `crossVersionExtensions` is gone; `{ host }` takes its place. `{ contains: 'example.org' }`
    matched `https://notexample.org.evil/…` and `https://hl7.org/…?ref=example.org`;
    `{ host: 'example.org' }` is the server of the url — `example.org` and the names under
    it — and nothing else. The defaults are now `{ host: 'nema.org' }`,
    `{ host: 'example.org' }`, `{ host: 'acme.com' }`. What to do: write `host` where the
    settings had `contains` (`contains` is refused with `… must have exactly one of url,
    prefix, host`); for a text that is not a host use `prefix` or `url`.
  - `replace` has an optional `published`: the text the invariant is published with. Such an
    entry is used only where the invariant reads exactly that text, in any version, and is
    not checked against the loaded schemas. `DEFAULT_CONFIG.replace` used to list
    `6.0.0-ballot4`, `6.0.0-snapshot1` and eleven versions of US Core by hand, and the lists
    were short: checked against every package the registry has, four of the six R6
    prereleases (ballot1, ballot2, ballot3, ballot5) and four versions of US Core with the
    broken `pd-1` (1.1.0, 2.0.0, 6.0.0-ballot, 6.1.0-snapshot1) got no replacement. Now
    `per-1` of R5, `exp-2`, `ratrng-2`, `mdd-1`, `eld-16`, `eld-19`, `eld-20` and US Core
    `pd-1` name the text and no version; STU3, 4.0.1 and 4.3.0 are still named by version.
    The table of what is replaced in which package, and the script that prints it
    (`scripts/default-replacements.ts`): docs/validator-config.md, "Default replacements".
    `replacementFor(config, address, version, published)` takes the text as a fourth
    argument.
  - Nothing changes for R4, R4B, R5 and the versions that were listed: the unit tests, the
    586 examples and the 1548 runs of the official suite give the same issues as before.
- **`localTerminology` no longer takes any code of a system it has no codes of** (FHIR-109,
  hack 26). A value set that includes a whole system (`include: [{ system }]`) was "any code of
  that system" unless the CodeSystem was given with content `complete`: `NOT-A-CODE` of
  `http://loinc.org` was `in`, and in a chain `[localTerminology, server]` the server was never
  asked — the made-up code passed silently. Now such a coding is `unknown`, with the reason
  `the codes of <system> are not known here: no CodeSystem of it with content complete was
  given`; the next engine of the chain is asked, and with none the binding is in
  `result.notChecked` with that reason. A code the value set lists itself is still `in`, a
  coding of a system the value set does not include is still `not-in`, and a list plus the
  whole of one system is the list (`in`) and "not known" for the rest. What to do: give the
  CodeSystem complete, or put a terminology server after `localTerminology`
  (`createTerminology({ servers: [local, server] })`; `terminology` of `createFshValidator`).
  The official suite and the 586 examples give the same issues as before.
- **A pinned reference is asked once, and only a definition of that version answers it**
  (FHIR-111, hack 39). `url|version` used to be asked as written and then, on a miss, for the
  url alone; whatever came back was taken when its version matched *or when it stated none*.
  So a profile without a `version` answered `…|1.0.0`, `…|7.7.7` and anything else, and the
  data was checked by it under the name of a version it is not. Now there is one question, and
  the answer is taken only when the version it is of — its own `version`, else the version of
  its package, the rule of fcm — is the one pinned. Otherwise `fs701` (an error with and
  without `strict`), `got` naming what is loaded: the url with that version, or the url alone
  for a definition of no version. The same rule for the bases walked by a deferred
  reference-target check. *To migrate:* give the definition its `version`, or do not pin one;
  a package in memory is `#memory@0`, so its definitions without a version are `…|0`.
  After review (cgnq), four places that still let another version in:
  - an extension in a slice that pins its version (`type.profile: ['…/ext|1.0.0']`) was
    looked up by its url alone, so the version the package manager prefers was applied; now
    the pinned version is asked for, and one that is not loaded is `fs701` at the extension;
  - an extension url was the one lookup that did not check what came back — a package
    manager that ignores versions could answer `ext|2.0.0` with 1.0.0;
  - whether a resource conforms to a profile was remembered by the url of the profile: two
    slices by two versions of one profile got one verdict, whichever was asked first;
  - a base chain was walked by url: a profile whose base is another version of its own url
    lost the rules of that base.
  After the second review, two more:
  - two profiles that do not derive from one another and pin two versions of one extension:
    only one pin was asked for, by the order of the profiles — the other was dropped without
    a word. Every version the slices pin is asked for and applied; one that is not loaded is
    `fs701` in any order;
  - whether a slice stated again belongs to a profile that derives from the one that stated
    it first was judged by url: two versions of one profile url were taken for a base and its
    derived profile, and their slices folded into one. Judged by the definitions themselves
    now — as for two urls, the earlier slice is said not to be checked.

  After the third: two pinned versions of one extension that find the same thing of a place
  (the same contexts — `fs1103`) said it twice; a finding both versions make is said once,
  findings that differ are both said.
- **`jsonTerminologyCache` saves under a lock file, and nothing is kept by a module**
  (FHIR-112). The queue of saves was a `Map` of the module and held for one process only; now
  a save takes `<file>.lock` beside the file (created exclusively, removed when done), so
  several processes recording into one file lose nothing (on Windows a lock that is being
  removed answers `EPERM` — it is waited for like a held one, not an error; when the wait
  runs out on such a code the error says the folder may not be writable, not only "remove the
  lock file"). New option `lockWaitMs` (default
  `TERMINOLOGY_FILE_LOCK_WAIT_MS`, 10 s, exported): a lock that stays longer is an error that
  names it — remove the file when nothing is saving; the answers are saved by the next
  `save()`. The error of a write nobody waited for is thrown by the next `set` or `save()`
  (it was an unhandled rejection) — and the answer of that `set` is kept nowhere, neither by
  the file cache nor by the engine, so the question is asked again and its answer reaches the
  file (after review, cgnq: it stayed in memory and was never written). The snapshot generator keeps its set of narrowed choice
  rows per call, not in the module. A test reads the sources: no module of `src` starts an
  empty `Map` / `Set` at its top.
- **The answers of the terminology engine are in the cache of the context** (FHIR-112).
  `createTerminology({ cache })` now takes a cache of `@atomic-ehr/core/runtime`
  (`createCache()`, `ctx.cache`) or `false`; the store of files moved to `fileCache`:
  `cache: fileTerminologyCache(dir)` → `fileCache: fileTerminologyCache(dir)` (the old form
  is an error that says so; `cache: false` with `fileCache` is an error too). The engine kept
  its answers in a `Map` of its own; now they are in the namespace `fhirschema.terminology`
  (at most `TERMINOLOGY_ANSWERS_KEPT`, exported), under a key of the engine — two engines over
  one cache do not answer for each other — and `cache.clear()` of the application forgets
  them with everything else that can be asked again. New step `provideTerminology(options)`
  for `system()`: `createTerminology` over `ctx.cache`.

- **The default FHIRPath engine is `@atomic-ehr/fhirpath` 0.3.0 (pinned exactly), and it reads
  the schemas of the validation directly (FHIR-107).** Code that calls the engine itself, beside
  fhirschema, moves by the engine's own guide
  ([migrating-to-0.3.md](https://github.com/atomic-ehr/fhirpath/blob/main/docs/migrating-to-0.3.md)).
  From this version on the engine no longer depends on
  `@atomic-ehr/fhirschema` (`^0.0.15`) and `@atomic-ehr/fhir-canonical-manager` (`^0.0.32`):
  they are its optional peers, loaded only when it is given a list of packages instead of
  schemas — an install of fhirschema no longer brings an older fhirschema and an older fcm
  with it. Before, fhirschema subclassed the engine's model provider
  and overrode `getSchema`; the engine read `elementReference` in its old form (an array), so
  an element defined by reference to another (`Questionnaire.item.item`) had no type for it,
  and with an empty list of resource types a typed `getResourceKey()` was refused. Now the
  provider is given `{ schemas: { resolve } }`: it asks for a reference as a schema writes it
  and gets the schema the walk gets. What changes in results: an invariant evaluated on such
  an element, or below it, sees FHIR types (`count is integer` on `item.item` is true, was
  false), and so does an expression that walks through such a reference from above
  (`item.item.count is integer` from the root). Measured: the 586 examples of US Core 6.1.0 /
  8.0.0-ballot and mCODE 4.0.0 give the same issues; of the 1548 runs of the official suite
  one changes — `v2-structure` (R5) no longer reports three `fs601` of `Structure-profile-2`
  the Java validator does not report either (the suite: 1133 runs agree, was 1132). That one
  is the engine's interpreter, not the type model: the argument of a function is evaluated on
  the item the function is called for (`path.substring(path.indexOf('.')+1)` — `path` inside
  the argument is the element's, it was looked for on the string).
- **`@atomic-ehr/fhir-canonical-manager` 0.1.2: the package manager is a step of `system()`
  too.** `provideCanonicals(config)` with `closeCanonicals` makes the manager over `ctx.cache`,
  initializes it and closes it with the system, so every library of a context is one line of
  the chain (README, "One context for several libraries"; `docs/migrating-to-ctx.md`). Nothing
  to change for code that builds the manager itself. Measured: the unit tests, the 586 examples
  and the 1548 runs of the official suite give the same issues as on fcm 0.1.1.
- **`@atomic-ehr/fhir-canonical-manager` 0.2.0.** The manager has `prune()`, which removes from
  its working directory what it no longer names (fcm `docs/cache.md`, "What stays on disk, and
  `prune()`"); nothing prunes by itself. `prune()` is a required member of `CanonicalManager`,
  so a manager written by hand has to add it — one made by `CanonicalManager(config)`,
  `createMemoryManager`, `chainManagers` or a resolver already has it. fhirschema calls nothing
  new and nothing changes for its users. Measured: the unit tests, the 586 examples and the 1548
  runs of the official suite give the same issues as on fcm 0.1.2.
- **`@atomic-ehr/fhir-canonical-manager` 0.2.1.** A package named by an address (`https://…`) or
  by a tag of the registry (`name`, `name@latest`) is in the manager's cache key by what it is,
  not by how it is named: the manager asks once, writes the answer down and asks again only when
  told to (fcm `docs/cache.md`, "An address and a tag are asked once"). Errors of the manager no
  longer hold the user name, the password or the query of an address. No changes to fhirschema
  calls are needed. Measured: the unit tests, the 586 examples and the 1548 runs of the official
  suite give the same issues as on fcm 0.2.0.
- **`@atomic-ehr/fhir-canonical-manager` 0.3.0.** Breaking in fcm for a manager made with
  `resolveMissing`: without `allowCore` it no longer installs any package of the FHIR
  specification itself (`hl7.fhir.r<N>[b].<part>` — `examples`, `corexml` and `search` too, not
  only `core`, `expansions` and `elements`), so a url that only such a package defines is not
  found until the package is listed or `allowCore: true` is set (fcm `docs/migrating-to-ctx.md`).
  A package that depends on `hl7.fhir.r4b.core` is no longer warned about a missing core, and the
  `fcm` CLI has no test mode. No changes to fhirschema calls are needed. Measured: the unit
  tests, the 586 examples and the 1548 runs of the official suite give the same issues as on
  fcm 0.2.1.
- **`@atomic-ehr/fhir-canonical-manager` 0.1.1: one cache for the package manager and
  fhirschema.** fcm keeps what it can compute again (its lists of search parameters, what
  `createXverResolver` reads and builds) in a cache of `@atomic-ehr/core` — the one given to
  it (`Config.cache`, `createXverResolver({ cache })`) or one of its own. Give fcm and
  `createContext({ fcm, cache })` the same `createCache()` and an application has one cache:
  fcm under `fcm.*`, fhirschema under `fhirschema.*`; emptying it changes no answer. Nothing
  to change for a caller that gives no cache. Also from fcm 0.1.1: `resolve`, `search` and the
  list of search parameters answer from one index, whole — a package replaced while a question
  is asked no longer mixes into the answer. Measured: the unit tests, the 586 examples and the
  1548 runs of the official suite give the same issues as on fcm 0.1.0.
- **`@atomic-ehr/fhir-canonical-manager` 0.1.0: which definition answers a url without a
  version is the rule of the HL7 guidance on canonical versions.** fhirschema asks fcm and
  takes its answer, so the rule is fcm's: the package the reference is written in, else every
  package it depends on (transitively — before, the nearest dependency that had the url), else
  everything loaded (before, the first entry of the index, in the order of the disk); among
  those the most recent version of the definition, not the first one met. With the core
  package and the extensions pack both loaded, an extension both define is now the one of the
  extensions pack whenever the question has no package. Measured on what we run: the 586
  examples of US Core 6.1.0 / 8.0.0-ballot and mCODE 4.0.0 and the 1548 runs of the official
  suite give the same issues as on fcm 0.0.38, and the unit tests need no change — their
  questions carry the package they are written in. A resource read from fcm now has its own
  `id` (it used to be the id of the index entry); fhirschema never read it. Also from fcm
  0.1.0: a package reference that is not `name`, `name@version`, an address or a path is an
  error (`name@`, `name#version`, a range), and a `registry` named and empty is an error.
  See [definition-resolve](docs/definition-resolve.md), "Versions and packages".

- **`trace()` of an invariant is an option of the context, not a variable of the process
  (FHIR-107, FHIR-111 hack 42).** `FHIRPATH_TRACE` is no longer read: before, setting it to
  anything but `false` made the validator print every `trace()` call of every invariant to
  stdout — a variable set for another tool broke a CLI that prints JSON. Now the calls are
  dropped unless the context has a sink: `createContext({ onTrace: (event) => … })`, called
  with `{ name?, values, projection? }`; `createAtomicFhirpath(resolve, { onTrace })` takes
  the same option. To print as before: `onTrace: (e) => console.log(e.name, e.values)`.
- **The compiled settings and the default FHIRPath engine are built for each validation
  (FHIR-112, FHIR-111 hack 38).** Before, both were kept in module-level maps keyed by the
  resolver — which is a new function for every validation, so inside `validate` the maps
  never answered: both were built each time anyway. Only a direct caller saw the cache:
  `compileConfig(settings, resolve)` gave the same promise for the same two objects. Now
  nothing is kept: `compileConfig` compiles on each
  call (about 15 µs). Which schemas have had their `replace` addresses checked was written
  on the compiled settings *before* the check ran; it is now the state of the validation,
  marked after the check has passed.

- **The definitions a context keeps are in `ctx.cache`, under the revision of fcm
  (FHIR-112).** Before, the answers of `ctx.fhirschema.resolve` lived in two Maps closed
  over by the resolver and the translations in a third: nothing could drop them, and a
  manager that loaded a package later still got the schema translated before. Now they are
  two namespaces of `ctx.cache` — `fhirschema.schemas` (by the question) and
  `fhirschema.translations` (by the definition) — and every key carries
  `ctx.fcm.revision()`; `await ctx.cache.clear()` forgets them. `PackageManager` gained the
  optional `revision?(): number` (a manager without it counts as 0; an answer that is not a
  number is an error). **`createContext({ translations })` takes a cache (`createCache()`),
  not a `Map`** — a Map is an error that says so; the type `Translations` is gone.
  **`dropTranslations(cache, pkg)` is async.** Each namespace keeps at most 100 000
  definitions (`DEFINITIONS_KEPT`), the least recently used goes first. The revision is read
  before fcm is asked and an answer fcm changed under is given, not kept; the files of
  `fileCache` are neither read nor written once the revision has moved. One definition is one
  object for a whole validation, whatever the cache evicted in between.

- **A trial walk leaves nothing behind (FHIR-112).** A candidate of a list of type profiles,
  or a resource tried against the profile of a slice, marked the values its bindings judged
  in the state of the walk around it; what it deferred was dropped, so when the candidate did
  not fit the code of that value was never asked. A trial now has its own.

- **The context has a cache: `ctx.cache` (FHIR-112).** It is the cache of
  `@atomic-ehr/core/runtime` (a new dependency, `0.2.0`): `createContext` makes one for each
  context, or takes the one an application shares between the libraries
  (`createContext({ cache })`). What can be computed again is kept there and nowhere else.
  **`createContext({ cache: { dir, namespace } })` is now `fileCache: { dir, namespace }`** —
  the old shape under `cache` is an error that says so. A context written by hand
  (`{ fcm, fhirschema }`) needs `cache: createCache()` (exported).

- **Nothing is kept by a module: the state of a validation is its own (FHIR-112).** Before,
  the validator kept in module-level maps what it found out about the objects it was given.
  A `Coding` a binding judged once stayed "judged" for every later validation of the same
  object: with that binding skipped, its code was not asked of its code system (`rule: code`,
  §5.21) — observed in `validator-config.test.ts`, whose answer depended on the tests run
  before it. A Bundle validated, changed and validated again was read by its old index. Now
  this state lives in one validation. What is computed from schema nodes is kept in
  `ctx.cache` (namespace `fhirschema.derived`) and is dropped by `ctx.cache.clear()`.
  **A deferred check has `schemaPaths`** (and `schemaPathsOmitted`): why its rule applied is
  written on the check when it is collected. Before, `resolveDeferred` read it from a
  module-level map by the identity of `rule`, so a result stored as JSON and read back gave
  findings without `schemaPaths`; now it gives the same ones.

- **Cross-version extensions are checked by their definitions (FHIR-83).** Before, an
  extension `http://hl7.org/fhir/<X.Y>/StructureDefinition/extension-…` without a definition
  went to `notChecked` (`crossVersionExtensions`) and was never `fs1101`. Now the definitions
  come from the resolver like any other — fcm `createXverResolver` builds them from the tables
  of the package `settings.crossVersionPackage` (new; `DEFAULT_CONFIG`:
  `hl7.fhir.xver-extensions#0.1.0`, the one Java loads; `crossVersionPackageOf(settings)`
  returns it). Without a resolver, or for an unknown version, an unknown element or an element
  with no change across versions, it is `fs1101`, as Java reports an error there.
  `crossVersionExtensions` stays: it names the urls whose context and required-binding findings
  are warnings. Official suite: `patient-xver` (0 → 1), `patient-xver-bad` (0 → 2),
  `ext-xver-modifier-2` (0 → 2) errors — now as Java; no other run, no change on the 586
  published examples. DESIGN.md §5.18.

- **`fs1108`: an extension in the wrong slot for its definition (FHIR-83).** The root
  `isModifier` of the definition must match where the extension stands: a modifier definition
  in `extension`, or a non-modifier in `modifierExtension`, is an error, rule `extension`, key —
  the url (Java `EXTENSION_EXT_MODIFIER_Y` / `_N`). Before, nothing was said. To silence it,
  `skip` the rule `extension` by the url.

- **An extension url with any scheme is absolute (FHIR-108).** Before, only a url with
  `://` was: an extension named `urn:uuid:…` or `urn:oid:…` was taken for a relative
  part — its definition was not looked up and its nested parts were not checked (no
  `fs1107`). Now the test is the one `fullUrl` uses (a scheme, `:`, the rest): such an
  extension is checked by its definition, and a relative part it does not define is
  `fs1107`.

- **The scheme of an absolute URI is case-insensitive (FHIR-108, review).** RFC 3986 §3.1:
  `HTTPS://example.org/ext` and `URN:uuid:…` are absolute — as an extension url, a
  `fullUrl` and a reference. Before, the validator took only a lower-case scheme (the
  converter already did not care): such an extension was not looked up and such a
  `fullUrl` was `fs1003`. One test, `isAbsoluteUri` (`src/converter/core-url.ts`), for the
  validator, the converter and the FSH compiler.

- **`createContext` takes only its own fields (FHIR-108).** Before, anything else was copied
  into the context — `fhirschema` too, so a caller could put schemas past fcm, and a misspelt
  `terminologi` was dropped without a word. Now the fields are `fcm`, `cache`,
  `translations`, `fhirpath`, `terminology`, `referenceResolver`, `resolveReference`,
  `settings`; any other throws `createContext does not know the field "…"`, and
  `fhirschema` throws `createContext does not take fhirschema`. `createRegistry` and the
  types `Registry`, `RegistryOptions`, `RegistryPackage` are no longer exported (give the
  definitions to fcm); the internal `src/validator/index.ts` no longer re-exports
  `definitionKey`, `firstOf`, `fromFcm`, `fromSchemas`, `withFileCache`, `withMemoryCache`.

- **One search for a definition (FHIR-106).** The package manager behind `ctx.fcm` is
  asked `resolveEntry(url, options)` once, and the definition is `read(entry)` — from the
  layer that found it. `PackageManager` is `{ resolveEntry, read }` (fcm's
  `CanonicalManager` has both); a hand-written one answers `read` instead of `resolve`.
  Only `resolveEntry` says "not found": an error of `read` is an error, and an entry
  with no resource behind it is `DefinitionError` `NOT_A_STRUCTURE_DEFINITION`.

- **`_field` payloads are checked against the definition of `Element`** (FHIR-106). The
  shape written into the validator is gone: `Element` is resolved through the context, in
  the package of the schema asking (schema path `Element (_field) → id`; the `root` step's
  `via` is `_field`, was `built-in`). Without a definition of `Element` the shape of the
  payload and the element's own rules on `id` / `extension` (a required extension, slices)
  are checked, and `notChecked` says what only `Element` would have (rule
  `primitive-extension`, with `reason`); an extension without a definition of `Extension`
  is `fs701` — before, the extensions of the payload were silently not walked when the
  context had no `Extension`. `notChecked` entries of the same rule with different reasons
  are counted apart.

- **FSH: every definition from one fcm** (FHIR-106). The FSH's StructureDefinitions are a
  package of a `createMemoryManager` (`@atomic-ehr/fhir-canonical-manager`, now a
  dependency) next to the dependency packages, depending on them: a url without `|version`
  is picked by fcm's rule, a miss is `FcmError` (`NOT_FOUND`, `NO_MATCH`,
  `INVALID_REFERENCE`). `packageManager`, `definitionsPackage`, `withDefinitions` and the
  classes `NotFound` / `InvalidReference` are gone; `FshPackage` carries `resources` (the
  StructureDefinitions, read when loaded) and `files`. `createContext({ translations })`
  shares translations across contexts (`dropTranslations` forgets one package's).
  The compiler has no made-up `Base` any more: for R4 / R4B the definitions SUSHI takes from
  R5 (`Base`, `ActorDefinition`, …) are the package `sushi-r5forR4#1.0.0`
  (`sushiR5ForR4`), as with SUSHI; otherwise a missing parent is a compile error. IPS: the
  3 `ActorDefinition` Instances compile and are valid, as with SUSHI (were `fs701`).
  The compiler asks for a base in the package of the schema that names it and keeps the
  answers by url, version and package: a profile of a dependency is compiled against the
  version of its base that dependency depends on — the one the validator uses.
  The file cache of translations (`cacheDir`) is keyed by the dependencies of every package
  and the FSH's own roots too, in their order (`packagesKey(packages, own)`): the same
  packages with another dependency no longer get the compiler stale bases from the cache.

- **A failure is not read as "not found" or "fine"** (FHIR-105). A definition fcm answers
  that is not a StructureDefinition, or does not translate, is a `DefinitionError`
  (`code`, `canonical`, `package`, `cause`) — before, it was "not found" and was kept so.
  `%extension` in a `contextInvariant` is the extension, given to the engine as a variable;
  an expression the engine cannot evaluate there is `fs602` with the reason. The
  terminology engine gives every `unknown` a `reason` (HTTP status, connection, engine,
  answer shape); `resolveDeferred` lists a check no engine could answer in `notChecked`
  with that `reason` — before, it vanished. Only `404` / `405` / `501` turn the batch
  operation off; a `400` or an answer of another shape is unknown for that batch. A broken
  cache file (terminology, `createContext({ cache })`) is an error; a missing one is
  empty. The engine's type of a value is not guessed when the model throws.
- **No invariant is named in the code** (FHIR-93, FHIR-95). `dom-3` is checked by the
  named check `contained-referenced` because `DEFAULT_CONFIG.codeChecks` says so
  (`{ schema: …/DomainResource, key: 'dom-3', check }`); `codeChecks: []` evaluates its
  expression. `toStructureDefinition` no longer drops `ele-1` / `ext-1` by their keys when
  it decides whether a variant of `value[x]` is constrained. The FSH parser and validator
  share one default canonical, `DEFAULT_FSH_CANONICAL`; `createFshParser({ canonical })`.
- **Nothing is let through by code** (FHIR-104). `createTerminology` needs `servers`:
  without them it throws — no value is sent to tx.fhir.org unless the caller names it
  (`DEFAULT_TERMINOLOGY_SERVER` is the address, exported). A uri / url / canonical that is
  the sentence of one R4 example (acme) is no longer accepted as valid everywhere: it is
  `fs120` like any value with spaces. The contexts five core extensions are read with, and
  the formats of `Resource.id` / `ElementDefinition.id`, are entries of
  `DEFAULT_CONFIG.extensionContexts` and `DEFAULT_CONFIG.formatOverrides` — a setting of the
  same name replaces them; the stated contexts of a definition now stay and the listed ones
  are added (before, the first was replaced).
- **FSH compiles to StructureDefinitions** (FHIR-101). `compileFsh` returns
  `structureDefinitions` (differential only, as SUSHI writes them before a snapshot) instead
  of `schemas`; `FshResult.schemas` is `FshResult.structureDefinitions`. They reach the
  validator through `createContext({ fcm })` like any definition — no schemas are handed to
  it any more. `loadPackageSchemas` is gone: the packages are offered as a package manager
  (`loadPackages`, `packageManager`, `packageNames`, `definitionsPackage`,
  `withDefinitions`, `packagesKey`); `cacheDir` is the file cache of the context's
  translations. [fsh-validate](docs/fsh-validate.md).
- **No retry with a rewritten expression.** An invariant is evaluated as written, once. The
  default engine no longer catches `as() can only be used on single values` and retries with
  `as(` → `ofType(` (FHIRPath STU1 reading): such an expression is `fs602`. Reading it the
  STU1 way will be a switch of the engine, set up front.

| what | before | after | what to do |
| --- | --- | --- | --- |
| Where `validate()` gets definitions | `ctx.resolve(ref, from?)` — a synchronous lookup the caller built up front; `loadReferenced` / `CanonicalSource` to fetch what was missing before; later one function `ctx.resolve` built from `fromFcm` / `fromSchemas` / `withMemoryCache` / `withFileCache` / `firstOf` | the package manager fcm, the only source: `createContext({ fcm, cache?, fhirpath?, terminology?, referenceResolver?, resolveReference?, settings })` → a context passed first to every call; `ctx.fhirschema` translates what fcm answers and keeps it; asked where the walk needs it (one walk). `ValidateContext`, `fromFcm`, `fromSchemas`, `withMemoryCache`, `withFileCache`, `firstOf`, `definitionKey`, `DefinitionResolver` are no longer public | `createContext({ fcm })`; in tests `createMemoryManager(StructureDefinitions)` of fcm 0.0.33 — DESIGN.md §5.1, §11.2 |
| `validate(ctx, schemas, data, options)` | the schemas to validate against as an argument (with `additionalProfiles`); `options.fhirpath`, `options.resolveReference` | `validate(ctx, resource, { profiles?, now?, strict? })` — profiles by url, answered through `ctx.fhirschema` like any other definition; the FHIRPath engine and `resolveReference` are fields of the context (`createContext({ fhirpath, resolveReference })`); passing them as options throws | `validate(ctx, resource, { profiles: [url] })` |
| `resolveDeferred(result, { terminology, referenceResolver, resolve })` | the engines as a second argument | `resolveDeferred(ctx, result \| results)` — the engines are those of the context | `createContext({ fcm, terminology, referenceResolver })` |
| An extension without a definition whose url names an element of another FHIR version (`http://hl7.org/fhir/5.0/StructureDefinition/extension-…`) | `fs1101` | not judged: `notChecked` `{ rule: extension, key: <url> }`; the list is `DEFAULT_CONFIG.crossVersionExtensions` (was a pattern in code) | `crossVersionExtensions: []` makes it an ordinary unknown extension — DESIGN.md §5.18 |
| Unknown extensions Java knows without a definition (`instance-name`, `instance-description` and eight more of SpecialExtensions.KNOWN_EXTENSIONS) | `fs1101` (an error with `errorOnUnknownExtension`) | a warning, as Java — entries of `DEFAULT_CONFIG.extensionsWithoutDefinition` | replace `extensionsWithoutDefinition` |
| What is let through without a definition (`nema.org`, the tools extensions, `structuredefinition-expression`, `example.org` / `acme.com`), and `xml` / `json` / `ttl` in `CapabilityStatement.format` | written in the code | entries of `DEFAULT_CONFIG` — `extensionsWithoutDefinition`, `exampleExtensionUrls`, `bindingExceptions`; the same behaviour by default | a setting of the same name replaces each list whole — docs/validator-config.md "Default configuration" |
| A `Coding` no binding asks about (no binding, or an `example` one) | not checked | deferred against its code system: a wrong display — `fs504`, a code the system does not have — `fs505` (new). 37 wrong LOINC displays in 8 published US Core examples; Java reports the same | `settings.skip: [{ rule: 'code' }]` — DESIGN.md §5.21 |
| `Coding.system` not absolute (`loinc`), or the url of a value set | not checked | `fs506` / `fs507` at `….system`, rule `code`, as Java | `settings.skip: [{ rule: 'code' }]` — DESIGN.md §5.21 |
| A wrong display of a value two bindings ask about (a profile and its base) | `fs504` twice | once | — |
| `TxFhirOrgAdapter` (`src/validator/tx-adapter.ts`) | a terminology engine that called `curl` synchronously, one server, cache in memory | removed | `createTerminology({ servers: [{ url }] })` — DESIGN.md §5.20 |
| The `div` of a narrative | only "a non-empty string" (`fs123`, rule `format`) | read as XHTML: `fs123`–`fs127`, rule `narrative` (an empty string is `fs123` of that rule). Two published US Core 6.1.0 Bundles get `fs126` — links into the Bundle that lead nowhere; Java reports the same | to keep the old behaviour, `skip: [{ rule: 'narrative' }]` |
| A profile row that names a child its type does not have (`Patient.dateOfBirth` 1..1) | taken at its word: the child was required of every resource (`fs301`), and with a type in the row a value under that name passed | not applied, as in the Java validator: the child is not required (`notChecked` lists the `required` rule), a value under that name is `fs201`. A logical model, a variant of a choice the type has and a profile whose type is not loaded are untouched (DESIGN.md §5.16) | fix the profile: none of the 2089 profiles of the 17 measured packages has such a row |
| An element with `elementReference` (`Consent.provision.provision`, `TestScript.test.action.operation`, `ExampleScenario…operation.request`) | replaced by its target as a whole: the target's `array` / `min` / `max` applied (a false `fs203` on every nested `Consent.provision`), the element's own invariants never evaluated | the content is the target's; how many there may be and the element's own invariants (`tst-8`, `tst-9`, `tst-11`) are its own. DESIGN.md §5.15 | data that was wrongly accepted (one value where the element is a list, a broken `tst-8`) is now reported |
| A reference whose element allows the type of the target only through profiles (`us-core-observation-lab.subject`: `Reference(us-core-patient)`) | the type was checked, the profile never | a target in the same Bundle or contained is validated against those profiles: conforms to none → `fs1007`. The type of such a target is its own `resourceType`, not the text of the reference (`urn:uuid:…` to an Organization is `fs1001`). A target elsewhere is deferred with `targetProfiles` | make the target conform, or `skip: [{ rule: 'reference', schema, path }]` |
| Which entry of a Bundle a reference means | an entry was found by its `fullUrl` or by the `Type/id` of its resource | by `fullUrl` only: a relative reference takes the base of the `fullUrl` of the entry it is written in (FHIR "Resolving references in Bundles"; the Java validator). A reference that used to be "in the Bundle" by `Type/id` alone is deferred to the resolver | give entries a `fullUrl` |
| Two entries of a Bundle with one `Type/id` under different `fullUrl`s | `fs1201`, an error on each | nothing: they are two resources of two servers. The code stays declared and is not emitted | — |
| A reference to an entry of a Bundle that several entries answer | `fs1004`, a warning, whenever two entries had that type and id — also when the reference resolved to one of them | `fs1004`, an **error**, only when the reference resolves to several entries (one `fullUrl`, several versions, no version in the reference); `Type/id/_history/v` picks the entry whose `meta.versionId` is `v` | give such a reference a version |
| A relative reference that resolves to no entry of the Bundle while entries of that type and id are there | nothing | `fs1005`, a warning, one per reference | — |
| A `fullUrl` that reads as the address of a resource on a REST server (`http(s)://…/<resource type>/<id>`) while the entry holds another resource, or one without an id | nothing | the new `fs1008`, an error at `entry.N.fullUrl`, rule `bundle`, as in the Java validator ("looks like a RESTful server URL, so it must end with the correct type and id"). Two published examples of US Core 6.1.0 have such an entry | make the `fullUrl` the address of the resource (or a `urn:uuid:`); `skip` or lower the rule `bundle` to keep the old behaviour |
| An extension used where its definition does not allow it (`patient-mothersMaidenName` on `Patient.contact.name`), where a `contextInvariant` of the definition is not true, or in a resource of a FHIR version the definition is not for | nothing: `context` was not read | the new `fs1103`, `fs1104`, `fs1105` — errors at the extension, rule `extension`, key — its url; warnings for a cross-version extension. What cannot be judged (an interface, a profile, an STU3 resource and a version range, an expression on a primitive element) is listed in `notChecked`. No change on the 583 published examples of US Core and mCODE. DESIGN.md §5.18 | move the extension, or `skip` / `severity` the rule `extension` by the url of the extension |
| An attachment whose `size` or `hash` is not that of its `data` (`size: 100` over 14 bytes; a hash of something else) | nothing | the new `fs215` at `size` and `fs216` at `hash`, errors, rule `attachment` — the 22nd rule type. Whitespace in `data` is not counted; content behind `url` is not fetched. DESIGN.md §5.17 | fix the data; or `skip: [{ rule: 'attachment' }]`, or `severity` |
| `%rootResource` of an invariant on a resource carried by a Bundle or by `Parameters` | the outermost resource — the Bundle | the resource itself; for a contained resource, the resource it is directly in (FHIR: "the container resource"; the Java validator the same). `ref-1` no longer fails on `#id` to a resource contained in an entry. `resolve()` still finds the other entries. An invariant a profile writes ON `contained` / `entry.resource` gets the outer resource as `%resource` and `%rootResource` | an invariant of yours that relied on `%rootResource` being the Bundle: write it on the Bundle |
| `dom-3` (a contained resource nobody refers to) | evaluated as FHIRPath: reported at the root of the resource; a reference from the narrative (`<img src="#b1"/>`), from a `canonical` in a nested resource or from the extension of a primitive was not seen — a false `fs601` | checked in code, as the Java validator does: `fs601`, key `dom-3`, at `contained.N`; those references count. A resource with a contained resource that has no `id` gets `dom-3` on it | expect the issue at `contained.N`. `skip` / `severity` by the address of the invariant work as before; `replace` with an expression of your own brings the evaluation back |
| `validate(…, { terminology })`, `validate(…, { referenceResolver })` | the engines were options of `validate` | removed: `validate` asks no engine and throws when given one. Bindings and references are returned in `result.deferred` and answered by `resolveDeferred` | `const r = await resolveDeferred(await validate(ctx, [], data), { terminology, referenceResolver })` — or validate a batch first and call `resolveDeferred(results, engines)` once. A trial validation made during the walk (a slice by profile, a reference target at hand) no longer counts the bindings inside it |
| Bindings and `fs1002` | checked during the walk: the terminology engine was called once per binding, in the order of the resource; with no engine a binding was passed over in silence | collected by the walk and answered after it (docs/deferred-checks.md). Their findings come **after** the other issues; the same code in the same value set is asked **once**; with no engine the checks are listed in `result.deferred`; a reference to an entry of the same Bundle is not asked | Do not rely on the position of `fs5xx` / `fs1002` among the issues, nor on one engine call per element. Read `result.deferred` if you gave no engine |
| A slice stated again in a derived profile (mCODE `GenomicVariant.component:genomic-hgvs` over genomics-reporting `Variant`; 33 such slices with rules in the 17 cached packages) | the later statement replaced the slice: the rules the base wrote in it — `required`, child elements, patterns, bindings, `max` — were not applied; an extension slice repeated without its url was reported missing (`fs902`) though present | the same slice, constrained further: the rules of every statement apply, each with the address of its own schema; `min` / `max` are the tightest stated; an item has to match every `match` stated. Two unrelated slices that share a name: the earlier one is in `notChecked` | data that breaks a rule of a base slice now gets its error. DESIGN.md §10.5 |
| The default FHIRPath engine | `@atomic-ehr/fhirpath` 0.1.6 | 0.2.4 (0.2.3: `#id` written in an entry of a Bundle is looked for in that entry, not in the Bundle; 0.2.4: two quantities with the same unit that is not UCUM — `1 'TAB' <= 2 'TAB'` — are compared by value, so `rng-2` holds on a dose range of tablets — before, a false `fs601` on four published core examples). 0.2.2: `extension` on a complex value is found (`rat-1` passes a Ratio that holds only an extension, `us-core-6` a name that holds only a data-absent-reason — both failed); the boundaries of a Quantity are computed (`ratrng-2`). One non-Boolean operand of `and` / `or` / `xor` / `implies` is true (`us-core-13` no longer fails on correct data). Several items where one is expected is an error of the engine: the invariant is reported as not evaluated (`fs602`), not as violated. On 583 published examples (US Core 6.1.0, 8.0.0-ballot, mCODE 4.0.0): 44 `fs602` warnings gone (`vs-1`, `ctm-1`, `provenance-1` are evaluated now), no new issue | nothing; an engine of your own is not affected |
| A slice with `min ≥ 1` on an array that is not in the data (`Observation.category:lab`, no `category`) | not checked: the count ran only when the array was there | `fs902` at the place of the array, `got: 0` — also next to `fs301` when the element itself is required | add the item, or `skip: [{ rule: 'slicing', schema, path, key }]` |
| `ref-1` (R4, R4B), `bdl-8` (R4), `per-1`, US Core `pd-1` (before 7.0.0) | evaluated as published: an error on a reference with no `reference`, a Bundle entry with no `fullUrl`, a period with no `start` or no `end`; `pd-1` on a PractitionerRole with two telecoms is not evaluated (`fs602`) | evaluated with the expression of `DEFAULT_CONFIG.replace`: valid. A real violation (a `#id` that is not contained, `start` after `end`) is still an error | nothing; `settings.replace: []` evaluates as published |
| R5 / R6 `per-1`, one end a date and the other a date-time of the same day (`2023-06-21` … `2023-06-21T06:20:00Z`), or a year / month against a day inside it | `fs601`: the boundaries are of different precision, the comparison is empty | valid: the default replacement ends in `.allTrue()`, an empty comparison is not a violation. A gap that can be told (two days apart, two dates in the wrong order) is still `fs601`. R4 is unchanged (`fs601`, as the Java validator) | nothing |
| `eld-16`, `eld-19`, `eld-20` (every FHIR version), `exp-2` with a name (R5, R6) | not evaluated — the engine refuses their regular expressions: an `fs602` warning on every StructureDefinition, nothing checked | replaced by default with the same regular expressions written without meaningless escapes: a bad element path or slice name is `fs601` (`eld-20` a warning), as the Java validator reports | `replace: []` for the published text |
| `exp-2` without a name, `ratrng-2` (R5, R6), `mdd-1` without both dates (R6) | `fs601` on every such Expression, every RatioRange, every such MedicationDispense: `hasValue()` of nothing is empty | replaced by default; valid data passes. `ratrng-2` reports a low numerator above the high one (`5 mg … 2 mg`), which the Java validator does not (docs/validator-config.md) | — |
| `fhir_comments` in the data | passed over in silence, anywhere | `fs201`, like any unknown property — also next to a primitive (`_id.fhir_comments`). The reference validator reports it too ("Unrecognized property"); it was a DSTU2 device | remove it from the data, or `skip: [{ rule: 'unknown-element' }]` (every unknown element) |
| `Bundle.entry.fullUrl` | absolute only as `urn:…` or `scheme://…`; an empty one reported twice (`fs120` and `fs1003`) | absolute as `scheme:rest` — a scheme in lower case, no whitespace after it: `uin:uuid:…`, `mailto:…` pass, as in the reference validator. An empty one is `fs120` only | — |
| `que-12` in R4 (4.0.1) | as published, `enableWhen.count() > 2`: two `enableWhen` without `enableBehavior` passed | replaced by default with the text of R4B and later, `> 1`: `fs601` at the item | add `enableBehavior`, or give `replace` of your own |
| `DEFAULT_CONFIG` | `{ skip, severity }` | `{ skip, severity, replace }` | — |
| `base64Binary` | any mix of the base64 alphabet, `=` and whitespace passed | RFC 4648: whole groups of four, `=` only as the last one or two characters; whitespace inside the value is still passed over. Otherwise `fs104` | fix the data, or `skip: [{ rule: 'format' }]` |
| `uri`, `url`, `canonical` | only "not empty" | no whitespace (the regex of every FHIR version is `\S*`): `fs120` / `fs121` / `fs105` | fix the data |
| `Resource.id` in R4 | a string: `bad_id`, 65 characters passed (R4 writes the type as `string`) | checked as an id in every version: `fs110` | fix the data, or skip `{ rule: 'format', schema: '…/StructureDefinition/Resource', path: 'id' }` |
| `ctx.settings` is checked | an unknown key, an unknown rule type, a schema that does not resolve were ignored | `validate()` throws `fhirschema validator config: …` | fix the entry; the message names it (`skip[0]: schema not found: …`) |
| a schema reached by two routes (as the type and through `meta.profile` → `base`) | its rules ran once per route: the same issue twice | its rules run once: one issue, with every route in `issue.schemaPaths` | do not rely on the number of issues; count distinct `rule` + `path` |
| `ele-1` | never evaluated (hard-coded) | skipped by `DEFAULT_CONFIG.skip`. A `skip` list of your own **replaces** the default, so it starts running | write `skip: [...DEFAULT_CONFIG.skip, ...yours]` |
| `ext-1` (an extension has a value or nested extensions, not both) | never evaluated (hard-coded) | evaluated on every extension: `fs601` for one with neither or with both — also where the definition of the extension is not loaded. Same answers as the Java validator on sixteen shapes | fix the data, or `skip: [...DEFAULT_CONFIG.skip, { rule: 'constraint', key: 'ext-1' }]` |
| the targets of a reference (`refers`), a base and a profile | the lists were united: a profile could not narrow its base (`Group/1` passed where the profile allows Patient and Device); a base that allows any resource switched the check off | every list is a rule of its own, the reference must pass each: `fs1001` for a type the profile removed; two `fs1001` for a type neither allows | fix the data, or `skip: [{ rule: 'reference', schema: '<profile>', path: '<element>' }]` |
| a target that is a profile (`…/us-core-patient`) | compared by the last segment of its canonical (`us-core-patient`): `Patient/1` was `fs1001` when no base named `Patient` | allows the `type` of its schema (`Patient`) | — |
| a target whose schema is not found | compared by the last segment of its canonical | `fs1006` (rule `reference-target`, error) when the type matches no target that is known | load the package the profile refers to, or `skip: [{ rule: 'reference-target' }]` |
| an invariant on a date | the default engine got the value untyped, a date was a string: `start <= end` compared text (a start four hours after the end passed when the time zones differ), `lowBoundary()` / `highBoundary()` answered empty — R5 `per-1` was `fs601` on every period that has both ends | the engine is told the type of the value; dates are compared as dates. Dates of different precision that overlap are not comparable, so R4 `per-1` is `fs601` on `start: "2023-06-21"`, `end: "2023-06-21T06:20:00Z"`, as in the Java validator | — |
| an invariant on an element of a primitive type (`eld-3` on `ElementDefinition.max`, us-core-1 on `effectiveDateTime`, an invariant of your own on a `string`) | never evaluated: invariants ran on objects only | evaluated on the value, each item of a repeating element on its own: `fs601` when it fails, `fs602` (warning) when the engine cannot evaluate it. The value is typed, so `vs-1` of the R4 vital-signs profile (`($this as dateTime).toString().length() >= 8`) is an error on a year alone | skip an invariant by its address if you do not want it |
| `DEFAULT_CONFIG.skip` | `ele-1`, `ext-1`, `system-value` | `ele-1`, `txt-1`, `txt-2`, `system-value`: `txt-*` (on `Narrative.div`) call `htmlChecks()`, which the default engine does not have; `ext-1` is evaluated | nothing, unless you compare with `DEFAULT_CONFIG` literally |
| a canonical with a version (`…/us-core-patient\|6.1.0`) in `meta.profile`, `base`, `profiles`, `additionalProfiles` | looked up as written only: with a registry keyed by url the schema was not found — a profile from `meta.profile` was silently not applied (`fs701` with `strict`), a `base` was `fs701` | asked as written, then by url: the schema is used when its `version` is the one pinned, or when it states none. On 583 published examples 208 pin a version in `meta.profile` (US Core 8.0.0-ballot): with a url-keyed registry none of their profiles was applied, all are now | nothing; the pinned version has to be loaded |
| a pinned version that is not loaded, another version is | `meta.profile`: silently not applied (`fs701` with `strict`); `profiles` of an element: `fs701` warning; a reference target: the loaded version answered | an error everywhere, with or without `strict`: `fs701` with the loaded version in `got`; a reference target is not found (`fs1006` when the list cannot be judged). A registry that answers a pinned reference with another version is not believed | load the version the profile pins, or switch the one reference off: `skip: [{ rule: 'profile', key: '…\|1.0.0' }]` |
| converter: `baseDefinition` / `base` that pins a version (`generateSnapshot`, `resolveFHIRSchemaChain`, `snapshotSchema`) | resolved to whatever version the resolver had | resolves only to that version; with another one it throws (`Unable to resolve …\|7.0.0: the resolver has version 8.0.0-ballot`). Da Vinci CDex 2.1.0 pins `us-core-questionnaireresponse\|7.0.0`: its snapshot needs US Core 7.0.0 in the resolver | add the pinned version to the resolver |
| a repeating primitive with `_field` (`given` + `_given`) | the two arrays were checked apart: an element empty on both sides passed, `min` / `max` counted the values only (`given: ["a"]`, `_given: [null, {…}]` was "too few") | one element per position, the longer array counts; an element with neither half is `fs402` (rule `primitive-extension`). Arrays of different length are still allowed | fix the data, or skip the rule |
| `null` outside those two arrays (`birthDate: null`, `maritalStatus: null`, `contact: [null]`) | accepted silently | `fs213` (rule `empty`, error), as the Java validator does | write an element without a value as `_field` alone; drop the property; or skip the rule |
| an element with extensions only under a required binding | `fs501` at `category` | at the element: `category.0` for a repeating one | — |

A schema made by `CONVERTER_VERSION` 16 or older has strings in `refers`. `validate()`
throws `` fhirschema: `refers` is a list of { profile, mustSupport? } — regenerate the schema ``
when it meets one: regenerate the schemas, or map each string to `{ profile }`.

### Breaking: `translate()` output (`CONVERTER_VERSION` 1 → 30)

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
| 8 | a profile of the type (`type: [{ code: Quantity, profile: […/SimpleQuantity] }]`) | lost: `{ type: "Quantity" }` | `{ type: "Quantity", profiles: ["…/SimpleQuantity"] }` — a new key; `type` still names the FHIR type. In R4 core 61 elements of 27 schemas have it |
| 9 | a binding that states only a strength (`binding: { strength: extensible }`, the value set being in the base) | dropped | kept as stated: `binding: { strength: "extensible" }` |
| 9 | a `slicing` row with no slice in the same differential | dropped | the block is kept (`discriminator`, `rules`), except on an extension slot |
| 10 | a slice row with no row for the element it slices (`Patient.extension:race`, `Observation.category:us-core`) | what the row states — `max`, `url`, `type`, `pattern`, `mustSupport` — was also written onto the element itself | only into the slice; the element entry is empty |
| 11 | a slice whose discriminating value is under a required slice of an element on the discriminator path (R4 `bp`) | `match: {}` | the value of that inner slice: `match: { code: { coding: { code: "8480-6", system: "http://loinc.org" } } }` |
| 12 | `binding` | `{ strength, valueSet, bindingName }`; `description` and every extension but the name dropped | the whole binding: `description`, `isCommonBinding` as fields, R5 `additional` as written, any other extension under `extension` |
| 13 | further value sets of a binding in R4 / R4B (`maxValueSet`, `minValueSet`, tools `additional-binding`) | (12: fields `maxValueSet`, `minValueSet`; the tools extension under `extension`) | entries of `additional`, the R6 shape: `{ purpose: 'maximum', valueSet }`, `{ purpose: 'minimum', valueSet }`, `{ key, purpose, valueSet, documentation, … }` |
| 12 | the root row (`Patient`) | only its invariants reached the schema | its `short` is at the top of the schema (and `definition`, `comment` in mode `all`) |
| 14 | the root row (`Extension 0..*`, `isModifier`, a binding on `Age`) | dropped, except invariants and `short` | at the top of the schema: `repeats` (root max: `false` for `..1`, `true` for `..*`), `mandatory` (root min ≥ 1), `isModifier`, `isModifierReason`, `mustSupport`, `binding` — each only when the row states it |
| 15 | a FHIRPath system type (`Element.id`, `Resource.id`, `Extension.url`: `http://hl7.org/fhirpath/System.String` + a fhir-type extension) | replaced by the FHIR type of the extension: `type: 'string'`, `'id'`, `'uri'` | the system type is the type: `type: 'System.String'`; the FHIR type next to it in `fhirType` when it is not the obvious one (`Extension.url`: `uri`; `Resource.id` in R4B+: `id`), `null` when the source has no extension |
| 15 | a primitive type | header only; its `value` row dropped | the row is kept under `value`: `{ type: 'System.Date', regex, … }` |
| 16 | `refers` (the targets of a Reference / canonical) | sorted alphabetically | in the order of the source (`Account.subject`: Patient, Device, Practitioner, …). The set is the same |
| 27 | `context` and `contextInvariant` of an extension definition; the extension `version-specific-use` on the definition or on one context | mode `all` only, verbatim under `fhir`; the version range dropped | header fields in both modes: `context: [{ type, expression, startFhirVersion?, endFhirVersion? }]`, `contextInvariant`, `startFhirVersion`, `endFhirVersion`. The STU3 form (`contextType` + strings, `*`) is brought to the same shape; `toStructureDefinition()` writes each version its own. All 1578 extension definitions of the 17 measured packages get the field |
| 28 | a reference to an element: `contentReference`, the extension `contentReferenceProfile`, an entry of `type.profile` with `profile-element` | `elementReference: [url, 'elements', 'item']`; `elementReferenceProfile: '<url>#Questionnaire.item'`; `profiles: ['<url>#Composition.section:codeA']` | one shape, `{ schema, path? }` — `path` is the element id without its type (`item`, `section:codeA`); `elementReference: { schema, path, profile? }`, the profile nested and one; `profiles: [{ schema, path? }]`. Layers merge `elementReference` key by key: a profile adds `profile` without restating the reference. A value of the extension that does not parse is `{ schema: <value> }`. The field `elementReferenceProfile` is gone. `toStructureDefinition()` writes `_profile` ids with the code of the type entry (`Reference.identifier` was written `<resource>.identifier`) |
| 29 | the slices of `extension` / `modifierExtension` (sliced by `url` — always, FHIR says) | `slicing: { discriminator: [{ type: value, path: url }], slices: { race: { match: {}, schema: { type: Extension, url: … }, min, max } } }`; a nested extension a `url` row with `fixed`; a copy of every extension in a map `extensions` next to `elements` | `elements.extension.slices.race: { url: …, max: 1 }` — keyed by the slice name, `url` a field; `required` / `excluded` name slices with min ≥ 1 / max 0; `array`, `max`, `min ≥ 2`, `mustSupport: true` as on any element; `rules` only when stated; no `extensions` map (DESIGN.md §3.8). Lost on the way back: the defaults `min: 0`, `mustSupport: false`, `ordered: false` |
| 30 | a slice of primitive values (`code`, `string` …) by the one discriminator `value` / `pattern` on `$this`, the slice fixing or patterning the value | `match: { value: Dr }` — matched no item: a closed slicing rejected every value (`fs901`), a required slice was reported missing (`fs902`) | `match: Dr` — the value itself; next to another discriminator it stays `{ value: Dr }`. No schema of the 47 fixture packages has such a slice |
| 24 | the extension `minLength` on a row (`valueInteger`) | dropped | `minLength: n` on the element, next to `maxLength`; `toStructureDefinition()` writes the extension back. No definition of the 17 measured packages has the extension on a row, so their schemas do not change |
| 26 | the extension `elementdefinition-profile-element` on an entry of `type.profile` (in `_profile`): the element of the profile a backbone element is built like | dropped: `profiles: ['…/library']` | the entry names the element, `profiles: ['…/library#Composition.section:codeA']`; `toStructureDefinition()` writes `profile` and `_profile` back. In the 17 measured packages: `example-composition` of the core (R4, R4B, R5, R6), three slices each |
| 25 | `mustHaveValue` / `valueAlternatives` stated with the cross-version extensions (a definition before R5) | dropped; the R5 fields passed through | the fields `mustHaveValue`, `valueAlternatives` of the element in every version; `toStructureDefinition()` writes the fields for R5 and later and the extensions otherwise. No definition of the 17 measured packages states either |
| 23 | a slice that states its value as a whole while the discriminator points inside it (`Practitioner.telecom:home` with `fixedContactPoint: { use: 'home' }`, discriminator `value: use`) | `match: {}` — the slice was not recognised: no item was counted for it, its rules were not applied, and the validator listed it in `notChecked` | `match: { use: 'home' }`. `patternX` the same. No slice of the 35 fixture packages (3082 slices) is written this way: their schemas do not change |
| 22 | the extension `contentReferenceProfile` on a row of a profile (value `<profile url>#<element id>`) | dropped | `elementReferenceProfile: '<profile url>#<element id>'` on the element, the value as written. No definition of the 17 measured packages has the extension |
| 21 | a profile that restates a row with `contentReference` (`shareablecodesystem`: `CodeSystem.concept.concept`; `sdc-questionnaireresponse`: `item.item`, `item.answer.item`) | `elementReference` led to the profile itself — also when the reference named the base definition in full (`…/CodeSystem#CodeSystem.concept`). The validator then held every rule of the profile on the element at every depth: a nested `Questionnaire.item` without `text` was `fs301` under a profile that requires `text` of `item` | it leads to the definition named before `#`; for the local form `#X.y` in a profile — to the definition of the type. The rules of the profile hold for the outer element only, as in the Java validator. 5 of the 3176 definitions of the 17 cached packages change. DESIGN.md §3.9, §5.15; docs/converter-status.md §25 |
| 20 | a definition of STU3: `type.profile` and `type.targetProfile` as one uri, `binding.valueSetReference` / `valueSetUri`, `Reference` once per target | the url of an extension slice was the first character of the profile (`"h"`); the binding had no `valueSet`; `choices` repeated the variant | the url; `binding.valueSet`; one variant with its targets. Definitions of R4 and later: no change (docs/converter-status.md §24) |
| 19 | a slice row followed by a row of a sibling whose path has the same step names (`item.required.value.extension:requiredExpression`, then `item.repeats.value.extension`) | the slice was written a second time, under the sibling: 5 schemas in SDC 4.0.0-ballot and kbv.basis 1.2.0 | each element has its own slices only. docs/converter-status.md §23 |
| 18 | a choice with its types and a row of one variant in the same differential (`Observation.value[x]`, type Quantity + `Observation.valueQuantity` with `minValueQuantity`) | one row replaced the other: with one type the variant row was lost, with several the variant lost `type` and `choiceOf` | one element with what both rows say; the variant row wins. No schema of the 17 measured packages changes |
| 17 | `refers`; the `type-must-support` extension | `refers: ['…/Patient', '…/Group']`; the marks on a target and on a type of a `value[x]` were lost | `refers: [{ profile: '…/Patient', mustSupport: true }, { profile: '…/Group' }]`; `typeMustSupport: true \| false` on the variant of a marked type ([type-entries](docs/type-entries.md)) |

Versions 2, 4, 6, 8 and 9 make the validator report what it used to accept. On real schemas:
with `us-core-careteam` 5.0.1 two `participant.role` are now `fs302` (version 4); with R4
core a `comparator` in `Observation.referenceRange.low` is now `fs207` plus the invariant
`sqty-1` — the element must be a `SimpleQuantity` (version 8). To keep accepting it, skip
the rules written in that profile:
`skip: [...DEFAULT_CONFIG.skip, { rule: 'excluded', schema: '…/SimpleQuantity' }, { rule: 'constraint', schema: '…/SimpleQuantity' }]`.

Version 9 also removes a false error. With US Core 8.0.0, `us-core-observation-lab`:

| data | before | after |
| --- | --- | --- |
| category `laboratory` (correct) | `fs902` — the required slice `category:us-core` "found 0 times" | no issue |
| a code outside `observation-codes` in `Observation.code` | nothing, the terminology hook is not asked | the hook is asked with strength `extensible`; `fs503` (warning) |

Version 10 removes two more:

| data | before | after |
| --- | --- | --- |
| `us-core-patient` 5.0.1 with race and ethnicity | `fs302` at `extension`: the slot carried `max: 1` of its first slice | no issue; the same extension twice is `fs902` for that slice |
| `us-core-observation-lab` 8.0.0 with categories `laboratory` and `vital-signs` | `fs205` on the second: the pattern of the slice was on `category` itself | no issue |

Version 11 and the validator change that came with it remove the last of this kind:

| data | before | after |
| --- | --- | --- |
| R4 `bp`: a correct blood pressure (systolic + diastolic component) | `fs902` twice — neither slice was recognised | no issue; without a systolic component, `fs902` |
| mCODE `mcode-patient-bundle` with a Patient entry | `fs902` — `entry:cancerPatient` "found 0 times" | no issue; without a Patient entry, `fs902` |

### Breaking: `toStructureDefinition()`

| what | before | after |
| --- | --- | --- |
| cardinality of a profile row | filled in: `min 1` came back as `1..1`, a prohibited row as `0..0` | only what the schema states: `1..`, `..0`. `{ completeCardinality: true }` gives `1..1` / `0..1` / `0..0` on every row; it is the default for a schema that is not a profile |
| a row that states only `min: 1` | lost, and the requirement with it | a row `1..` |
| the root row | invented: `0..1` for every extension, `0..*` for anything else | what the schema states (`repeats`, `mandatory`, flags, binding). A repeatable extension is `0..*` again (144 of them in the six packages came back `0..1`); a profile whose root row gave no cardinality gets none; a complete description gets `0..*` for what no layer said |
| a `value[x]` row with several types | the row, plus one empty row per type | the row |
| order of rows | the slices of an element, then its own children (which then read as children of the last slice) | the element, its own children, then each slice with its children |
| a prohibited child inside a slice | lost | a row `..0` under its slice |
| a prohibited `value[x]` | lost | a row `value[x] ..0` |
| a `binding` on `value[x]` | lost | on the `value[x]` row |
| a profile of the type | lost | back in `type[].profile` |
| a name in `required` with no element of its own (at the root or inside an element) | lost | a row `<path>.<name>` with `min: 1` |
| rules under a variant of a choice (`valueQuantity.value` with only `maxValueDecimal`) | lost | a row of their own |
| the match of a slice by a `value` / `pattern` discriminator | lost | a `pattern[x]` on the child the discriminator names (when the slice does not state that child itself); without a discriminator a StructureDefinition cannot say it |
| the children of a slice when the slice states only `required` | lost | a `min 1` row per name |
| the extension an extension slice is (`schema.url`) | lost | `type[].profile` of the slice row |
| the cardinality of a sliced extension slot (`Patient.extension 1..2`, `1..*`, `1..`) (FHIR-108, review) | `0..*`, or no cardinality at all; only `min >= 2` came back | the slot row's own `min` / `max`; a slot whose min comes only from a required slice stays without one |
| a `value[x]` sliced by type (`slicing` on the choice, SUSHI writes it for every extension value) (FHIR-103) | lost; the binding of the only variant moved onto the `value[x]` row | the `slicing` on the `value[x]` row, the binding on the variant row, as in the source |
| the `description` of a slicing (FHIR-103) | lost | on the slicing row |
| a slice declared without a slicing row (`category` with `min 2` and a slice) (FHIR-103) | an empty `slicing: {}` on the row; read again, the row's `min` became a minimum of the slicing | no slicing on the row |
| an extension slot a profile does not restate (only its slices) (FHIR-103) | a slot row `0..*` of type `Extension` — read again, the schema gained `type` and `array` | the slicing row only, without type or cardinality. A complete description (a base, a snapshot) keeps `0..*` and the type |
| a logical model whose `type` is a url (FHIR-103) | rows under the url (`http://…/Model.code`) | rows under the url's last segment (`Model.code`), as the source writes them |
| `emitChoiceVariants: 'constrained'`: a variant that only repeats its `value[x]` row (FHIR-108) | a row whenever it had a binding, a constraint, `mustSupport` or a `short` other than the text "Value of extension" | a row when it has children or states something the `value[x]` row does not; an invariant of its own under the same key (`ele-1` with another expression) still makes it a row |

### Changed: `generateSnapshot()`

- A pinned `baseDefinition` (`url|1.0.0`) — and a pinned `base` in `resolveFHIRSchemaChain` /
  `snapshotSchema` — is not answered by a definition that states no version: it throws
  `… the resolver has a definition that states no version` (it already threw for another
  version). The version of its package (`package_version`) is its version when it states none.
- Every row states `min` and `max`. Before, a row the differential did not give a
  cardinality to came out without one (8022 rows in the six packages below; now 0).
- Each slice has its own rows: `component:systolic.code` and `component:diastolic.code`.
  Before, all slices of an element shared one set of children, listed once.
- The type-slice row of a typed variant (`value[x]:valueCoding`) has its type and its
  flags; it used to be an empty row.
- A child of a complex type that the profile names keeps what the type says about it.
  `Patient.name.given` marked `mustSupport` is `0..*` (was `0..1`); `CarePlan.text.div`
  is `1..1` with `txt-1`, `txt-2`; `Patient.name.use` has its binding and `isModifier`.
  The type is merged under the element like one more base (docs/snapshoting.md, step 3a).
  In the six packages such rows went from 193 to 35; no row got worse.
- A prohibited extension slot keeps its type and its place among the rows.
- A definition with a base and an empty differential gets the snapshot of its base; it
  used to throw. A definition with neither still throws `has no differential.element`.
- `structuredefinition-implements` is followed only from a definition that is itself an
  interface. A concrete resource no longer receives the interface's elements.

### Changed: FSH

- **A definition that is found but cannot be used says why.** A definition whose base is not
  found, is of another version or goes in a circle was reported as `Parent X is not found` /
  `InstanceOf X is not found`, though it was found: the reason was dropped. Now it is
  `Parent X cannot be built on: <reason>` (`Unable to resolve base: <url>`, `Circular base
  chain detected at <url>`, …). A rule whose path stops under an element of such a type is
  told `<path>: <Type> cannot be used: <reason>` on its line instead of "The element or path
  you referenced does not exist"; a rule that does not go into the type is told nothing, and
  the type is asked only for what is used (not for an element nothing is filled into, nor for
  one a rule with an index already made a list of). A rule of an Instance that sets an element whose
  type alone says whether it repeats is told the same on its line and sets nothing. A
  structure of the same FSH that has errors is compiled, and its errors are told, once: what
  names it gets `Parent Bad cannot be built on: it did not compile` (before: the errors of
  Bad once per mention, and `Parent Bad is not found`). Parents of the FSH that go in a
  circle are `Parent A cannot be built on: its Parents go in a circle` (before:
  `A: circular Parent`). "is not found" is only for a name nobody has
  (`docs/fsh-validate.md`, "A definition that is there but cannot be used").
- **A failure to load SUSHI is not told as "install SUSHI" (FHIR-108).** Before, any error
  of `import('fsh-sushi')` became "Reading FSH needs SUSHI: install the optional dependency
  `fsh-sushi`". Now that message is only for SUSHI not installed (`ERR_MODULE_NOT_FOUND`
  for that module), with the import error as `cause`; any other failure is
  "Reading FSH: SUSHI is installed, but … failed to load: <reason>", with `cause`.

### Added: validator

- **`DEFAULT_TERMINOLOGY_TIMEOUT_MS` (10 s), exported.** How long a terminology server may take
  over a request when its `timeoutMs` is not given. The number was written twice in the engine,
  once for a single question and once for a batch; it is one name and one place now. A request
  that ran out of time says so in the reason of its `unknown` — `<url>: no answer in 10000 ms`
  instead of the runtime's "The operation was aborted".
- **One context for several libraries: `provideSchemas`, `provideFhirpath`, `provideValidator`
  (FHIR-112).** The steps of fhirschema for `system()` of `@atomic-ehr/core/runtime` (`system`
  and `derive` are re-exported): an application builds one context — one cache, one package
  manager — and fhirschema adds `ctx.fhirschema`, `ctx.fhirpath` and `ctx.validator` to it, in
  an order the compiler checks. `ctx.validator.validate(resource, options)` is `validate` and
  `resolveDeferred` in one call. `createContext` stays and builds its schemas in the same place
  (`schemasOver`). README "One context for several libraries", DESIGN.md §5.1.
- **`ctx.fhirschema.resolve` answers a reference as a schema writes it**: a url, `url|version`,
  or the name of a type (`resolve('Patient')` is its core url — it was `undefined`;
  `resolve('Patient|4.0.1')` is that type in that version). A
  reference that names one version asked with another (`resolve('…|1.0.0', { version: '2.0.0' })`)
  is an error, not a choice.
- **An engine given to the context gets what belongs to the validation with each call**:
  `FHIRPathEvaluator.evaluate(expression, value, variables, node, call)` — the fifth argument,
  `call: { resolveReference?, schemas? }` (`FHIRPathCall` of the core). Before, only the default
  engine, built for each validation, saw the Bundles around the resource and
  `ctx.resolveReference`; an engine of the context saw neither. An engine may ignore `call`.
  `createAtomicFhirpath(resolve, { revision })` — an engine kept across validations builds its
  type model again when the revision moves.

- After review (cgnq): a host of `resolve()` that throws no longer ends the search — with an
  engine of the system, `call.resolveReference` that threw kept the engine's own host from
  being asked, and an invariant that depends on the target passed; the validator calls
  `ctx.fhirschema.resolve` as a method (a schemas port of an application that reads `this`
  failed in the walk and in the deferred checks); `provideValidator({ onTrace })` with an
  engine in the context is an error instead of a sink nothing reaches.
- **One context, passed first.** `createContext({ fcm, cache?, fhirpath?, terminology?, referenceResolver?,
  resolveReference?, settings })` builds what every call needs once: `ctx.fcm` — the package manager, the only
  source of definitions; `ctx.fhirschema` — the translation of what fcm answers, kept in memory (and in files
  with `cache: { dir, namespace }`); the engines and the settings. `validate(ctx, resource, { profiles })` and
  `resolveDeferred(ctx, result)` take it first. fcm's "not found" is read by its error code (`NOT_FOUND`,
  `NO_MATCH`, fcm 0.0.33), not by its message. Tests give StructureDefinitions to `createMemoryManager` of fcm —
  the same path as production. docs/definition-resolve.md.
- **One resolve for every lookup.** `resolveDeferred({ resolve })` takes the same
  `DefinitionResolver` validate was given (`ctx.resolve`) to follow `base` of a target's
  profile; inside, the walk, the settings and the FHIRPath type model share one lookup type.
  The core address `http://hl7.org/fhir/StructureDefinition/` and the type-name ↔ core-url
  rules live in one file, `src/converter/core-url.ts`.

- **The default packages are configuration.** `DEFAULT_CONFIG.defaultPackages` names, per
  FHIR version, the packages a registry is built from — the core, the HL7 extensions
  package (`hl7.fhir.uv.extensions.r3` / `.r4` / `.r5` `5.2.0`) and the HL7 terminology
  package (`hl7.terminology.r3` / `.r4` / `.r5` `6.2.0`), as the Java validator 7.0.10
  loads them; `defaultPackagesFor(fhirVersion, settings)` gives the list. `validate()` loads
  nothing itself. docs/validator-config.md "Default configuration".
- **Where definitions come from: one function, `resolve`.** `validate({ resolve, settings })`:
  every definition the validator looks up is asked of `resolve(url, { version?, sourceContext? })`
  → a schema with its package, or `undefined`; a throw is an error and is not hidden. Wrappers
  of the same shape build it: `fromFcm(manager)` (the package manager
  `@atomic-ehr/fhir-canonical-manager`; its "not found" is `undefined`), `fromSchemas(list |
  map | registry | lookup)` (in memory; a registry answers in the package of `sourceContext`),
  `withMemoryCache` (answers by the exact question; a question being asked is shared),
  `withFileCache(r, { dir, namespace })` (one file per question; the key carries the
  namespace, the package and `CONVERTER_VERSION`), `firstOf(a, b, …)`. No wrapper keeps a
  miss or an error. The walk is async and asks `resolve` where it needs a definition, in one
  walk; each question is asked once per call. validate keeps the
  answers of one call only, each under its exact question (the reference as written and the
  package it is written in) — `P|2` does not answer `P`; a miss is `fs701`. The addresses in
  the settings are checked against what is answered, never asked.
  fhirschema never goes to the network: installing a missing package is the manager's, and
  only with its `resolveMissing` switched on (DESIGN.md §11.2, docs/canonical-versions.md).
- **One walk; a definition is asked where it is needed.** The walk of the data is async: each
  lookup — a profile, a base, a type profile, an extension definition, a reference target —
  awaits `resolve` in place. No rounds, no second walk, no `settings.maxRounds`. The
  addresses of `replace` are checked against a schema when `resolve` answers with it.
  `compileConfig` is async.
- **Extension slices.** `fs1107`: a nested extension whose relative `url` no slice of its
  definition names — an error whatever `rules` say, as Java (rule `extension`, key — the url
  of the definition around). `fs1106`: a slice of `extension` whose `url` no layer states —
  rule `extension-slice`, skipped by default (DESIGN.md §3.8, docs/validator-config.md).
- **Validation straight from FSH** — `@atomic-ehr/fhirschema/fsh`: `createFshValidator(options)`
  loads the dependency packages once, `validate(fsh)` compiles the FSH to
  StructureDefinitions with a differential only (`compileFsh`, no snapshots), gives them to
  the validator through the package manager of the context, and validates every
  Instance against the profiles, value sets and code systems of the same FSH (mCODE: 192
  instances: ~0.13 s a run without an edit, ~0.15 s after an edit of one Instance — only the Instances the
  change touches are validated again, `result.revalidated`). `validateFsh` for one run. Only the
  parser of `fsh-sushi` is used; it is an optional peer dependency. A dependency missing from
  `~/.fhir/packages` is an error. `localTerminology` (value sets decided locally) moved from
  the tests into the library. [fsh-validate](docs/fsh-validate.md),
  [fsh-corner-cases](docs/fsh-corner-cases.md).
- **A code is checked against its code system.** A `Coding` that no binding judges is a
  deferred check of its own kind (`type: 'code'`); `createTerminology` asks
  `CodeSystem/$validate-code` (one by one, or in a batch). New code `fs505`, new rule
  `code`. Official suite against tx-dev.fhir.org: 1166 of 1480 runs agree (was 1132).
- **A terminology engine that asks servers.** `createTerminology({ servers, cache })`
  answers the deferred bindings through `ValueSet/$validate-code`, like the Java
  validator: a chain of servers (default `https://tx.fhir.org/r4`) or engines of your
  own, the first definite answer counts; answers kept in memory, and on disk with
  `fileTerminologyCache(dir)`. A wrong display is the server's `invalid-display` only.
- **Terminology questions in batches, and an age for the cache.** The questions the cache
  cannot answer go to a server `batchSize` at a time (default 100) through
  `ValueSet/$batch-validate-code`, as the Java validator asks tx.fhir.org; a server
  without that operation is asked one question at a time. Every answer is cached on its
  own. `ttlMs` — an answer older than that is asked again. The official suite gives the
  same findings either way. DESIGN.md §5.20.
- **Recorded terminology answers for tests.** `jsonTerminologyCache(file, { record })` —
  all answers in one JSON file, read into memory on the first question, written back
  sorted with `record`. The tx suite (`terminology-tx.yaml`) now answers from
  `terminology-tx.answers.json` without the network; `TX_RECORD=1` records it again.
  `official-suite --tx-cache <file.json>` keeps a file per FHIR version.
  `CapabilityStatement.format` `xml` / `json` / `ttl` are not asked about under
  `mimetypes`, as in Java. DESIGN.md §5.20.
- **An unknown extension can be an error.** `settings.errorOnUnknownExtension: true` makes
  fs1101 (the definition of an extension is not found) an error, as in the Java
  validator; `allowedExtensionDomains` (url prefixes, or `'any'`) and
  `allowExampleExtensions` keep some urls warnings, and nema.org, the tools extensions
  of HL7 and structuredefinition-expression always are. Default: a warning, as before.
  DESIGN.md §5.18.
- **The XHTML of a narrative.** `text.div` is read as XHTML and held to the rules of FHIR:
  fs123 — it cannot be read, an unknown entity, the root is not a `div` in the XHTML
  namespace; fs124 — an element or attribute not allowed, or not allowed there (a
  `div` in a `p`, `li` outside a list); fs125 — an address that is not valid, runs a
  script or is a `urn:` / `cid:` name; fs126 — a link or image `#x` that leads to
  nothing in the resource; fs127 — no text and no image. Rule `narrative`, key — the
  kind. Compared with the Java validator on 161 resources: the same verdict in all.
  DESIGN.md §5.19.
- **Where an extension may be used.** The `context` of its definition — an element by
  path, by type or by its place in a type (`Patient.name`, `HumanName`,
  `HumanName.family`, `Observation.value[x]`), another extension, a FHIRPath
  expression — its `contextInvariant` and the FHIR versions it is for are checked for
  every extension whose definition is found: `fs1103`, `fs1104`, `fs1105`. Compared
  with the Java validator on 300 resources: the same verdict in 295, a different one
  in none, 5 not judged. DESIGN.md §5.18.
- **An element built like an element of another profile** (`profiles:
  ['…/library#Composition.section:codeA']`, the FHIR extension `profile-element`): the
  value is held to what that element holds in the named profile and its bases — not to
  its cardinality or slicing — and a slice that states nothing itself is recognised by
  what the element fixes. Before, such a slice was never recognised and its rules never
  applied (`notChecked`). An entry whose profile has no such element is `fs703`; a
  profile of a resource on a backbone element without an element named is not applied
  and listed in `notChecked`. Issues carry the address in the library and the schema
  path `… → profile library section:codeA` (step `typeProfile` with `path`).
  DESIGN.md §5.3.
- **`mustHaveValue` and `valueAlternatives`** — what a definition asks of a primitive
  element that has extensions and no value: a value all the same (`fs404`), or one of
  the listed extensions (`fs405`). Rule `primitive-extension`, addressed by the
  element. Read from the R5 fields and, in a definition before R5, from the
  cross-version extensions. Before, neither was checked. DESIGN.md §7.
- **`minLength`** — the least number of characters of a primitive value, from the
  extension `…/StructureDefinition/minLength` on a row of a profile. A shorter value is
  the new `fs214`, rule `value-limit` (skip and severity by the address of the element,
  like `maxLength`). The value is measured as written: a string by its characters, a
  boolean as `true` / `false`, an integer by its digits; a decimal is not measured, and
  the rule is listed in `notChecked`. Before, the extension was dropped and nothing was
  checked. DESIGN.md §5.11.
- **Slices told apart by the target of a reference** — a discriminator that goes through
  `resolve()`: by `type` or `profile` (`item.resolve()`, `resolve()`), or by a value
  inside the target (`item.resolve().code`, the value the target profile of the slice
  fixes). An item whose reference leads to a contained resource or to an entry of the
  Bundle being validated is placed: counted for `min` / `max` (`fs902`), rejected by
  closed slicing when it is the target of no slice (`fs901`), walked with the slice
  schema. An item that refers to a resource elsewhere is not placed: nothing is said
  about it, the minimum of the slices it may belong to is not checked, and they are
  listed in `result.notChecked`. Before, such slices were never checked. DESIGN.md §10.1.
- An element that allows **several profiles of its type** (`profiles` with more than one
  entry) is checked: the value has to conform to at least one. The profiles it conforms
  to are applied like a single one; a value that conforms to none is the new `fs704`, an
  error at the value (rule `profile`, addressed by the element that lists them,
  `expected` — the list), followed by the errors each profile brought. An error no
  profile brings (a wrong date inside) is reported once and counts against none. A
  profile that is not found is `fs701` as before, and `fs704` is then not claimed.
  Before, none of the profiles was applied and each was listed in `result.notChecked`;
  that still happens when the rule is skipped — `{ rule: 'profile' }`, or by the address
  of the element, `{ rule: 'profile', schema, path }`, which the rule `profile` now
  takes. Compared with the Java validator 7.0.10 on 13 resources: the same verdict where
  both speak of the profiles; four differences are listed in DESIGN.md §5.3.
- A profile can hold a nested element to an element of a profile — its own or another
  one — with the extension `contentReferenceProfile`: a title required of
  `Composition.section` and of every section inside it. The schema keeps the value as
  `elementReferenceProfile`, and the validator applies the rules of the named element on
  the value as well: what the named profile and every schema it is based on state there,
  without the cardinality and the slices of the element's own place. A value that leads
  nowhere — not `url#id`, a profile that is not found, an element the profile does not
  have — is the new `fs703`, an error on the first value of the row, once per validation
  for each row; rule `profile`, the key is the value. An issue found through it says so
  in its schema path: step `elementReferenceProfile`, printed `held to <profile>
  <element>`. Compared with the Java validator 7.0.10 on the 23 instance runs of
  `content-reference-profile` (the same number of errors in 21; the two that differ are
  about something else) and on 11 resources made for it (the same errors in all).
  Official suite: the verdict agrees in 1050 of 1489 runs, was 1045; 583 published
  examples and 1148 fhir-test-cases resources — no change. DESIGN.md §5.15.
- A profile that narrows a resource slot (`Parameters.parameter.resource`, `contained`) to
  several resource types no longer makes every resource there invalid. The schema keeps
  the several types as a choice, and the validator took the property for the parent of
  that choice: a present `resource` was reported missing (`fs301`). Now the property
  keeps its name, and a resource of a type that is not listed is `fs801` at the property
  (rule `choice`). A profile named for one of the types is not applied; the result says so
  in `notChecked`. DESIGN.md §9.5. The Java validator gives the same answers on
  fhir-test-cases `profile-parameters-complex` and four changes of it. In the official
  suite that case agrees now (1045 of 1489 runs); no other run changed.
- `bun run official-suite --fetch-canonicals [<dir>]`: a case with `"fetch-canonicals": true`
  gets the definitions it names but has no file of through `@atomic-ehr/fhir-canonical-manager`
  0.0.31 (a dev dependency) with `resolveMissing`, as the validator's source of definitions. `patient-auto-profile`
  has Java's three errors; with `--tx` the suite agrees in 1179 of 1480 runs. Without the
  flag nothing goes to the network.
- `bun run official-suite`: a case the manifest marks `"use-test": false` is not run and
  not compared — the Java suite skips such a case, so the outcome recorded for it is
  nobody's answer (17 cases, 20 runs; 9 of them were compared before). At fhir-test-cases
  `bde5d079`: 1480 runs compared, the verdict agrees in 1052 (71 %); before, 1059 of 1489.
  A correction of the measure: the validator did not change.
- `bun run official-suite`: the runner applies the profile of a case (it used to pass a
  url where a schema is expected, so no profile run ever applied its profile — the
  published numbers for those runs were too low), loads the packages a case ships as a
  file with their dependencies, and answers bindings from the ValueSets of the case. At
  fhir-test-cases `bde5d079`: the verdict agrees in 1044 of 1489 runs (70 %), was 1001.
  `scripts/` is type-checked now (`tsconfig.scripts.json`, part of `bun run typecheck`).
- A required binding on an element that has extensions only (`fs501`) is a warning, not
  an error, when one of them is a cross-version extension
  (`http://hl7.org/fhir/5.0/StructureDefinition/extension-…`): the code is there, in the
  extension. The Java validator does the same; compared by running both on 13 resources.
- References between the entries of a Bundle follow the rules of Bundle (DESIGN.md §5.14):
  by `fullUrl`, a relative reference from the base of the entry it is written in, a
  version in the reference picks the entry of that version. Compared with the Java
  validator on 38 Bundles made for it and 8 published ones: the error stands where Java
  has "Multiple matches", the warning where Java warns about entries that match by type
  and id.
- `%resource` and `%rootResource` follow where the resource sits (DESIGN.md §5.13): an
  entry of a Bundle is its own root, a contained resource is rooted in its container, an
  invariant written on the place of a resource belongs to the resource around.
  `resolve()` looks through the Bundles around the resource, the nearest first, before
  `resolveReference` is asked. Compared with the Java validator on 22 resources: the same
  errors in 21.
- `dom-3` is checked in code (DESIGN.md §5.12): internal references are collected during
  the walk — `Reference.reference`, values of type `uri` / `url` / `canonical` / `oid` /
  `uuid`, `href` / `src` of the narrative — and a contained resource that is not referred
  to and does not refer to its container is reported at `contained.N`. Compared with the
  Java validator on 26 resources: the same answer in 24.
- STU3 and R4B. Fixtures of `hl7.fhir.r3.core` 3.0.2 and `hl7.fhir.r4b.core` 4.3.0;
  `bun run official-suite` runs the cases of both (`--versions 3.0,4.3`): STU3 agrees
  with the Java validator in 37 of 55 runs, R4B in 8 of 9; all versions 1001 of 1489.
  docs/official-test-suite.md.
- `settings.replace`: `url|` — an empty version — addresses the schema that states no
  version (the core definitions of STU3). Before it was an error of the configuration.
- Default replacements for STU3: `ref-1`, `bdl-8`, `opd-2`, `con-4` — the Java
  validator's own for that version, compared by running it. The default replacements for
  R4B are now tested on the real R4B definitions.
- The id of an ElementDefinition is not held to the format of an id: R4B states
  `Element.id` as an id, and a StructureDefinition of R4B got `fs110` on every element
  whose id has a `[x]` or a slice name. Other `Element.id` of R4B are checked as before.
- `fs1007` reference-target-profile, and the profile of a reference target: validated when the
  target is at hand (same Bundle, contained), deferred with `targetProfiles` otherwise. A
  `ReferenceResolver` may answer `{ verdict, profiles }` — what the target claims — and the
  claim is compared (a derived profile counts; `resolveDeferred` takes the schema registry as
  `engines.resolve`). Compared with the Java validator on 29 files: the verdict is the same in
  27. DESIGN.md §5.10, docs/deferred-checks.md.
- **Deferred checks.** A binding and the existence of a referenced resource are no
  longer checked by `validate`: it collects them in `result.deferred`, and
  `resolveDeferred(result | results[], engines)` answers them, for one result or a whole
  batch. `validate` takes no engine. Each distinct question is asked once, and an engine with
  `validateCodes` / `resolveMany` gets them all in one call. A reference to an entry of
  the Bundle being validated is not asked. New exports: `resolveDeferred`, `Deferred`,
  `DeferredBinding`, `DeferredReference`, `DeferredEngines`, `CodeRequest`,
  `TerminologyResult`, `TerminologyVerdict`, `ReferenceVerdict`.
  docs/deferred-checks.md, DESIGN.md §12.
- `bun run official-suite` runs every case of the official validator suite
  (fhir-test-cases, `validator/manifest.json`) and compares the verdict with the recorded
  answer of the Java validator. At `bde5d079`: 1425 runs compared, the verdict agrees in
  956 (67 %), the number of errors in 855. docs/official-test-suite.md.
- Fixed: with FHIRPath on, a validation never ended when the registry answered the name
  of a type with a schema derived from that type (a profile declared `specialization`).
  The cycle was in the engine and is closed there in 0.2.2.
- `validate(…, { resolveReference })` — the resource a reference points to, for
  `resolve()` in invariants. The default engine finds contained resources and entries of
  the same Bundle by itself and asks this function for the rest
  (`{ reference?, identifier?, item, resource, rootResource }` → the resource, may be a
  Promise; nothing or an exception — not found). Without it nothing changes.
  `createAtomicFhirpath(resolve, { resolveReference })` and `engine.withReferences(fn)`
  for callers that build the engine themselves. DESIGN.md §5.1.
- The default FHIRPath engine is driven through what 0.2.0 opened: the type of a value
  is `getNodeType`, nothing is written into the engine's private cache, `trace()` goes
  to a sink (`onTrace`) — the process environment is no longer written to
  (`FHIRPATH_TRACE=false` used to be set). An expression is evaluated once: what the
  engine refuses for the typed value is `fs602`, not evaluated again without the type.
  On 3430 distinct invariants of 17 packages that changes two, `sdf-24` and `sdf-25` of
  R4B, whose published text is wrong; both get the text of R5 by default
  (`DEFAULT_CONFIG.replace`). A primitive value is typed: `vs-1` and us-core-1 of
  US Core 3.1.0 fail on a year alone. DESIGN.md §5.1.
- `settings.replace: [{ rule: 'constraint', schema, path?, key, expression }]` — another
  expression for one invariant, named by the schema it is written in (`url|version` for
  one version) and its key. A schema that is not loaded leaves the entry without effect;
  a loaded one is checked. `result.replaced` lists the invariants evaluated this way.
  On 583 published examples of US Core 6.1.0, 8.0.0-ballot and mCODE 4.0.0 the default
  replacements take the resources with an error from 98 to 1 — and that one is invalid
  as published (the Java validator reports the same two errors). docs/validator-config.md.
- A slot that holds a resource, sliced by `profile` (`Bundle.entry` by `resource`): an
  item belongs to the slice when it conforms to the profile the slice names — a
  validation on the side, whose findings are not reported. Before, such a slice was never
  recognised and its cardinality never checked. Sliced by `type`, a slice may now name
  several types (`resource` of type Practitioner | PractitionerRole): before, that slice
  was not recognised either. DESIGN.md §10.1.
- A limit counted from now is checked: `minValueDuration: 100 a` on a date — not earlier
  than 100 years before now, `maxValueDuration` — not later than that long after now
  (`fs211` / `fs212`; `expected` is `{ limit, counted }`). Units `a`, `mo` (calendar
  steps), `wk`, `d`, `h`, `min`, `s`, `ms`. New option `validate(…, { now: Date })` fixes
  the moment, so a result can be reproduced on another day; the default is the clock.
  Before, the limit was listed in `notChecked`. DESIGN.md §5.11.
- A slice with two discriminators, one of which points at an element with only a required
  binding (no fixed / pattern value), is no longer recognised by the value of the other
  discriminator alone: its rules are not applied to an item that may not belong to it, and
  the slice is listed in `notChecked`. None of the 33 such slices in 17 packages was
  recognised before. DESIGN.md §10.1.
- A rule a profile writes under the `value` of a primitive element
  (`Questionnaire.item.required.value.extension:requiredExpression` with max 1 — SDC, four
  places in 17 packages) is listed in `notChecked` instead of being dropped silently. It
  is not applied: JSON has no such place, and the HL7 Java validator applies no such rule
  either (two such extensions in `_required` pass). DESIGN.md §7.
- Rules for the `id` and the extensions of a primitive element are applied to `_field`.
  A profile writes them on the element (`Patient.birthDate.extension:style` with max 1,
  `Patient.birthDate.extension` with min 1, `Patient.birthDate.id` with max 0); they were
  not checked at all — two `style` extensions in `_birthDate` passed. Now: slice
  cardinality `fs902`, closed slicing `fs901`, a required `extension` `fs301`, a prohibited
  `id` / `extension` `fs207`, at `_birthDate…`. In 17 packages: 24 such slices in SDC 3.0.0,
  one in each US Core release and in ATR. DESIGN.md §7.
- `minValue[x]` / `maxValue[x]` are checked for every type with an order, not only for
  numbers: `integer64` (as whole numbers), `date` / `dateTime` / `instant` (a partial
  date is a stretch of time; time zones are taken into account), `time`, and `Quantity`
  (the same unit, or two UCUM units converted with `@atomic-ehr/ucum`, now a dependency).
  Same codes, `fs211` / `fs212`. A limit that cannot be compared with the value — a year
  against a day of that year, a unit that cannot be converted — is no issue and is listed in `result.notChecked` as
  `{ rule: 'value-limit', schema, path }`. Before, all of these limits were passed over
  silently. DESIGN.md §5.11.
- Rows a profile writes under a choice itself (`Observation.value[x].system`) are
  applied. `translate()` always kept them under the key `value[x]`, and the validator
  never looked there, so the rule was lost: a pattern, a required child, a value limit,
  a slice of extensions. Now they are rules of the variant in the data when the choice is
  narrowed to one type; with several types allowed they are not applied and are listed in
  `notChecked` (`{ rule: 'choice', path: 'value[x]' }`). In the 17 measured packages:
  genomics-reporting `Variant` (the unit system of the allelic frequency), CDex task
  inputs, SDC. The key `value[x]` in data is `fs201`. `toStructureDefinition()` writes
  the rows after the one `value[x]` row instead of adding a second one. DESIGN.md §9.4.
- `settings.versions: ['url|version', …]` — the version manifest: a reference without a
  version behaves as if it were written with the version named here (`meta.profile`,
  `base`, `profiles`, a reference target, a type name, an extension url). A reference
  with its own version keeps it; a pinned version that is not loaded is `fs701`; one url
  pinned twice throws. `versionsFromParameters(parameters)` reads the list out of a FHIR
  `Parameters` manifest (`default-canonical-version`, `default-valueset-version`). A
  `binding.valueSet` without a version goes to the terminology engine with the pinned
  one. docs/canonical-versions.md.
- `createRegistry({ packages, root? })` — a schema registry that knows packages and
  their dependencies. A reference without a version gets the latest version found in the
  package of the schema it is written in and in its dependencies, then the latest of
  everything loaded (FHIR R6, references.html). `ValidateContext.resolve` gets a second
  argument, `from`: the schema the reference is written in; a `resolve` of your own may
  ignore it. Also exported: `compareVersions`. With R4 and R5 core and three US Core
  releases in one registry, 198 of the 254 unversioned references of mCODE 4.0.0 get
  another schema than "the latest" would give. Package names are compared without case
  (`KBV.Basis` names `kbv.basis`). `fallback: false` makes a reference of a package that
  its dependencies do not answer "not found" instead of "the latest of everything": on
  the 20 fixture packages with their own `package.json`, 531 of 17293 unversioned
  references are answered by that last step, all in packages with a dependency that is
  not loaded. docs/canonical-versions.md.
- `FHIRPathEvaluator.evaluate` gets a fourth argument, `FHIRPathNode` — `{ type, path? }`,
  what the value is: `{ type: 'Period' }`, `{ type: 'Bundle', path: 'entry' }`. An engine
  of your own may ignore it. The default engine uses it as the type of its input.
  DESIGN.md §5.1.

- `fs1006`, rule `reference-target`: the schema of a reference target is not found and
  the type of the reference matches no target that is known. An error, reported once per
  target and validation; `toOperationOutcome` renders it as `not-found`. `RULE_TYPES` has
  21 rule types. DESIGN.md §5.10.

- `fs403`, rule `system-value`: `_id` / `_url` on a value of a FHIRPath system type.
  Warning, and **skipped by default** (`DEFAULT_CONFIG.skip` has a second entry now) —
  implementations accept extensions on `Resource.id`. `RULE_TYPES` has 20 rule types.
  A value of a system type is checked as its FHIR type, as before. docs/system-types.md.

- `ctx.settings.skip` — rules that are not run; `ctx.settings.severity` — rules reported
  at another level. Both are lists of rule addresses:
  `{ rule, schema?, path?, key? }`. An issue that is only a warning does not make the
  result invalid.
- `ctx.settings.metaProfiles: false` — do not apply `meta.profile`.
- A profile of an element's type (`profiles` in the schema) is applied: its schema joins
  the set at that node. Not resolved: `fs701`, a warning (an error with `strict`), and
  the node is still validated by its type. A profile of a primitive type is not applied and is listed in
  `result.notChecked` as `{ rule: 'profile', key }`. (Several profiles on one type: see
  the first entry of this list.)
- `issue.schemaPaths` has a new step, `typeProfile`, printed `profile SimpleQuantity`.
- A slot that holds a resource, sliced by `type`, is recognised by the resource type of
  the item (`Bundle.entry` sliced by `resource`).
- A slice the validator cannot recognise — discriminated by `profile` or `exists`, through
  `resolve()`, or with no discriminator in the chain — is **not checked** instead of
  being reported as missing: no false `fs902`, and no `fs901` from closed slicing for an
  item that may belong to it. The slice is listed in `result.notChecked` as
  `{ rule: 'slicing', schema, path, key }`. (The url conventions that used to be applied
  to every slice without a match now apply to extension slices only.) DESIGN.md §10.1.
- What a profile leaves to its base is completed along the base chain (DESIGN.md §5.9):
  a binding that states only a strength takes the value set of the nearest ancestor that
  has one; a slice of an element whose `slicing` row is in a base gets its `match`
  computed from that discriminator. The completed rule is the profile's — it is
  addressed by the profile's schema.
- `issue.rule` — the address of the rule that was broken, in the form `skip` takes.
- `issue.schemaPaths` — every chain of schemas that led to the rule (at most 8;
  `schemaPathsOmitted` counts the rest). `formatSchemaPath(path)` prints one:
  `P (meta.profile) → base T`.
- `result.notChecked` — the rules `skip` kept from running, by address, with a count.
- Exports: `DEFAULT_CONFIG`, `RULE_TYPES` (19 rule types), `formatSchemaPath`, and the
  types `ValidatorConfig`, `RuleAddress`, `RuleSelector`, `RuleType`, `SeverityLevel`,
  `SeverityOverride`, `NotChecked`, `SchemaPath`, `SchemaStep`, `SchemaRootVia`.

### Breaking: `translate()` options

- `{ preserveSource: true }` is now `{ mode: 'all' }`; the default is `{ mode: 'minimal' }`.
  `generateSnapshot(sd, { resolver, mode })` takes the same option. In mode `all`
  `definition` and `comment` are fields of the element (they were under `fhir`); the
  other documentation fields are still under `fhir`.

### Added: converter

- `translate()` reads the STU3 shape of an ElementDefinition (see the table of
  `CONVERTER_VERSION` 20). The reverse conversion writes the R4 shape.
- The resolvers of `snapshotSchema` and `generateSnapshot` get the definition the
  reference is written in: `resolve(ref, from)`, `resolver({ canonical, version, from })`.
  A registry of packages (`createRegistry`) then picks the version for the converter
  the way it does for the validator. A resolver that ignores it works as before.
- `mergeFHIRSchema` inherits the additional bindings of the base: a profile that restates
  a binding keeps them, overrides one by stating an entry with the same `key`, and adds
  the others. Before, the profile's binding replaced them. In the six packages this
  changes three generated snapshot rows (`Patient.communication.language` of US Core 6.1 /
  8.0 and mCODE keep the base's `maxValueSet`), which the published snapshots do not have.
- `toStructureDefinition(schema, { fhirVersion })` — which FHIR version to write. Today it
  decides one thing: additional bindings are the native `binding.additional` from R5 on
  and extensions before (`maxValueSet`, `minValueSet`, tools `additional-binding`).
  Default: the `fhirVersion` kept by mode `all`, else the R4 way. `generateSnapshot()`
  takes the version from the definition it is given.

- `snapshotSchema(schema, { resolve })` — a FHIRSchema merged with its base chain.
- `mergeFHIRSchema(base, overlay, options?)`, `mergeFHIRSchemaChain(schemas, options?)`,
  `resolveFHIRSchemaChain(schema, { resolve })` are public, with the types
  `FHIRSchemaMergeOptions` and `SnapshotSchemaContext`. Merge rules that changed on
  the way: `required` / `excluded` are united (`{ unionArrays: false }` = the overlay
  replaces), `constraint` and `extensions` are merged by key, a re-declared `slicing`
  inherits `discriminator` / `rules` / `ordered`, a re-declared slice keeps the inherited
  `match`, `profiles` follows `type` (a layer that restates the type without profiles
  drops the inherited ones), a binding without a value set keeps the inherited one, a
  slice with an empty `match` gets it computed from the discriminator in effect. The inputs are not modified; an unresolved base throws.

### Fixed: converter

- **What an absolute URI is, is asked in one place** (FHIR-111). `isAbsoluteUri` (a scheme, a
  colon and a rest) was already the test of `Bundle.entry.fullUrl` and of an extension url;
  six other places had tests of their own, and they disagreed:
  - the converter read the url row of an extension slice as relative when it had no `:` —
    now when it is not an absolute URI (`1:x` has no scheme and is a part, like `x`);
    `typeUrl` the same;
  - the validator reported a nested extension the extension around it does not define
    (fs1107) by the same `:`;
  - the version manifest (`settings.versions`) pinned "a type name" through its core url for
    any reference without a `:` — `local/letters`, `my-letters`; now only for a type name
    (`isTypeName`);
  - the FSH compiler took a slice of `extension` for an extension url only when it had `://`,
    so `extension[urn:oid:…]` was not looked up as a definition; and took any reference with
    a `/` for a url, so `Some/Thing` was never looked up as a name.

  The two places left with `includes(':')` (`converter/index.ts`, `converter/snapshot.ts`)
  read the slice separator of an `ElementDefinition.id` (`component:systolic`), not a URI.
- **The name of a type inside the name of an element is one rule, written once** (FHIR-111).
  `valueDateTime`, `patternInteger64`, `fixedCode`: the suffix is the type name with its first
  letter in upper case, and back a suffix that is a primitive type is that primitive
  (`src/converter/type-suffix.ts`: `PRIMITIVE_TYPE_NAMES`, `suffixOfType`, `typeOfSuffix`).
  It was four tables in four files, and they had drifted: `patternInteger64` and
  `fixedInteger64` were translated with the type `Integer64` (no such type), and the table of
  `toStructureDefinition()` did not know `integer64` either. The list of complex types that
  table carried is gone — a complex type is written the same both ways, so a new one needs no
  entry. The primitives of the converter are the primitives of the validator (a test holds
  the two lists together).

### Fixed: validator

- **`Resource` and `DomainResource` are not names in the code.** Three places knew the two
  names: a reference target of either type allowed any resource, and an element of either
  type held a resource, whatever the definitions said. Now the definitions say it. A target
  whose type is abstract allows the resource types based on it (`base`, walked up), so
  `Reference(Resource)` allows any resource as before, and `Reference(DomainResource)` no
  longer allows a `Bundle`, a `Binary` or a `Parameters` — `fs1001` (no base definition of
  R4 to R6 has such a target). A type is refused only when its bases were walked to the one
  that has no base. Not judged: a type in the reference that has no definition, a base of it
  that is not found, bases that go in a circle, and a target that is an interface
  (`settings.interfaces`). An element holds a resource when
  the definition of its type, or of a base of it, is a resource: with `Resource` itself not
  loaded the element is of a type that is not found (`fs701`) and what is in it is not
  walked as a resource. The FSH compiler follows the same rule for `Reference(<Instance>)`
  (DESIGN §5.10).
- **A bare name in FSH that more than one definition answers is said.** `Parent: Variant`
  was answered by the first package in the order of loading that defines a `Variant`, and
  nothing was said. Now the nearest wins — what the FSH names itself, then what those
  packages depend on, level by level, the packages loaded by default last — and when several
  are equally near the first is still taken, as SUSHI takes one, but the run has a warning
  that names the url taken, its package and the others (`FshResult.warnings`).
  `packageNames(packages, core, defaults, dependencies)` answers
  `{ url, package?, others }` instead of a url (breaking for who called it). Not an error:
  real packages define dozens of names twice and SUSHI accepts them
  (docs/fsh-validate.md, "A name that more than one definition answers"; FHIR-111, hack 45).
  After review (cgnq): the nearest is found first and only then one for each url (a url held
  by a default package too was dropped from the nearest and a farther definition answered
  without a word); a type of the core is a definition of the core packages only — `core` may
  be a list, the core and what stands in for it (a dependency that defines
  `…/StructureDefinition/Thing` under the address of the core is one more definition named
  `Thing`); a default package the FSH names itself is as near as any other it names; among
  packages equally near the order is the one the FSH names them in, not the one they are
  loaded in (a default package is loaded first, also when it is named last).
- **The R5 definitions an R4 FSH project gets from SUSHI are an option.**
  `createFshValidator` added the package `sushi-r5forR4` to every R4 / R4B project and there
  was no way to say no. Now it is `r5DefinitionsForR4`, `true` by default
  (`DEFAULT_FSH_OPTIONS`, exported from `@atomic-ehr/fhirschema/fsh`) — what SUSHI does;
  `false` loads only the packages that were asked for, and a logical model without a parent
  of its own is then an error in R4 as it is in R5 (`Parent Base is not found`). A value
  that is neither is an error — `null` too: the default is for an option that is not given.
  The package is one of those the key of the translations kept
  in files is made of, so the two settings do not answer for each other (FHIR-109, hack 29).
- **What is taken from SUSHI is checked when SUSHI is loaded.** `sushiR5ForR4` had an import
  of its own whose every failure was told as "install the optional dependency `fsh-sushi`",
  and read `fhirdefs.R5_DEFINITIONS_NEEDED_IN_R4` without looking: a SUSHI that renames it
  would be a `TypeError`, one that gives an empty list — an R4 project that silently has no
  `Base`. Now there is one way to SUSHI (`loadSushi`): not installed, failing to load, and
  loaded without a name this code takes from it (the parser and its `parseDoc` / `import`,
  the logger, `applyInsertRules`) are three different errors, the last one naming the name and the
  version of SUSHI. The R5 definitions are asked for only for R4 and R4B, and must be a list
  that is not empty (FHIR-111, hack 43).
- **Where any extension may stand and which types are interfaces are settings.** Both were
  lists in the code (`ElementDefinition.example.value` / `.pattern` / `.fixed`;
  `CanonicalResource`, `MetadataResource`): an interface of a newer FHIR version, or of a
  model of your own, could only be added by changing the validator. Now
  `settings.freeExtensionPlaces` and `settings.interfaces`, with the same lists in
  `DEFAULT_CONFIG` — nothing changes until one is given. A list replaces the default one;
  a value that is not a list of names, or a place written with `[x]`, is an error of the
  settings. `isFreePlace` / `isInterface` of `validator/extension-context` are gone.

- **`localTerminology` answers by version, whatever the order its resources are given in**
  (FHIR-109). It kept the first resource given under a url and ignored `include.version`: a
  value set given as 1.0.0 and 2.0.0 was "in" or "not in" by which came first, and an include
  of `system|1` was judged by the codes of whichever version of the system was given first.
  Now `url|version` is that version or `unknown`; a bare url is the value set when one version
  was given and `unknown` when several were; `include.version` is that version of the code
  system, and an include without one over a system given in several versions leaves the value
  set undecided; two includes of one system in two versions do not add up; a coding that names
  another version of the system than the include is of is `unknown`. The same url in the same
  version given twice is still the first given — a caller lays its own resources first.
  The official suite and the 586 examples answer as before.
  After review (cgnq): a coding that names a version is not judged by the concepts of a
  CodeSystem that states none (it was "in" / "not in" by a list of an unknown version; a list
  the value set writes itself still judges it); an empty version names nothing — `url|` is
  `url`, and so for `include.version` and `Coding.version`.
- **An answer of a terminology server is read by the tx-issue-type codes only, and by the
  message ids of that server** (FHIR-109). `readValidateCode` took any `details.coding`
  code as the type of an issue, whatever its system: a server's own coding
  `{ system: 'http://my-tx/codes', code: 'invalid-display' }` was read as a wrong display.
  Now only a coding of `http://hl7.org/fhir/tools/CodeSystem/tx-issue-type`
  (`TX_ISSUE_TYPE_SYSTEM`) is a type. And the id by which "the system is a value set"
  (`fs507`) is recognised — `Terminology_TX_System_ValueSet2`, the id of tx.fhir.org — was
  written into the reader; it is now `messageIds.systemIsValueSet` of the server
  (`TerminologyServer.messageIds`, default `DEFAULT_TERMINOLOGY_MESSAGE_IDS`), and the
  fourth argument of `readValidateCode`. A server with other ids lists them; ids of another
  shape are an error when the engine is created. Answers of tx.fhir.org are read as before.
- **One question about a code has one key** (FHIR-109). The deferred checks joined their
  questions by a key of their own that had the strength of the binding in it, while the
  terminology engine keeps answers by `terminologyKey` (value set, type of the value, value) —
  two rules for "the same question". Now there is one: the deferred checks use
  `terminologyKey` too. The same code in the same value set under a `required` and a
  `preferred` binding is asked once (it was asked twice), with the strength of the binding
  met first; each binding reads the answer at its own level. An engine of your own must not
  answer differently by `strength` (docs/deferred-checks.md).
- **The FSH validator asks the engines in every run** (FHIR-109). `createFshValidator` keeps
  what it found for an Instance between runs while nothing the Instance depends on changed —
  and it kept the result *after* the deferred checks were answered. A terminology server that
  was down in one run left `notChecked` there for good: the next run of the same validator
  (a watch mode) took the kept result and never asked the server again. Now the walk is kept
  and its deferred checks — codes, references — are answered in every run, for every
  Instance. `revalidated` counts the Instances that were walked (docs/fsh-validate.md).
  The settings are those the validator was created with (a copy): a walk kept between runs
  is not keyed by them, so changing the object afterwards changed some Instances of a run
  and not others.
- **The rules of a resource type are waited for** (FHIR-111). The rule of `Bundle` asks for
  definitions (is the last segment of a `fullUrl` a resource type?), and it was started
  without being awaited: with a source that answers later than at once — a package manager
  reading files, a network — `validate` could return before the rule had finished, so its
  `fs1008` was missing from the result, and an error of the source became an unhandled
  rejection instead of the error of that `validate`. Now the walk waits for it.

### Fixed: the package loads in Node

- `import '@atomic-ehr/fhirschema'` failed in Node with `ERR_MODULE_NOT_FOUND`
  (`dist/converter/extension-slices` imported from `dist/converter/merge.js`):
  `src/converter/merge.ts` imported three files without the `.js` extension, and `tsc` does not
  rewrite import paths. Bun and the bundler resolution of the typecheck accept such an import,
  so nothing here saw it. Now every relative import in `src` names its file, and
  `test/unit/esm-imports.test.ts` keeps it so. Checked by hand: `bun run build`, `npm pack`,
  `npm install <tgz>` in an empty project, `node -e "import('@atomic-ehr/fhirschema')"` and the
  same for `@atomic-ehr/fhirschema/fsh` (Node 26).
- That check is now a script, `bun run pack-check` (`scripts/pack-check.ts`, FHIR-115): build,
  `npm pack`, install the tarball into an empty project, import every entry of `exports` in
  Node, `npm ls` with one version of the package and of each `@atomic-ehr/*` dependency. CI runs
  it after the tests; the release workflow runs it before `npm publish`, for a canary too
  (README, "The package as it is published").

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
`binding.description`, `constraint.xpath`, most header metadata.

The tables above are at `871ef78` (`CONVERTER_VERSION` 7). Version 8 adds the profile of a
type. On the fields a validator acts on (cardinality, type and its profiles, binding,
fixed / pattern, slicing, invariants, flags), generated snapshot against the shipped one,
23120 rows: rows that differ because of us 934 → 659; `type.profile` lost on 284 rows → 4
(three extension slices and one sliced `value[x]`, both older causes). No package baseline
got worse.
`grep -rn knownGap test/cases` lists what is known to be wrong, one example each.

### Known issues

- `Extension.extension 1..*` comes back from `toStructureDefinition()` as `0..*`
  (8 of the 9 rows in the six packages). Q2.
- A slice with `min > 0` does not put its array into `required`, unless the row of the
  array itself states `min` (18 sliced arrays in the six packages). Q1.
- Slices discriminated by `profile` or `exists`, or with no discriminator, are not
  checked (52 of 212 non-extension slices in the six packages were of these kinds or
  went through `resolve()`); `result.notChecked` names them. A slice by the target of a
  reference is checked only for items whose target is part of what is validated.
  DESIGN.md §15.
- `result.notChecked` lists what `skip` switched off, not what could not be checked:
  with `{ fhirpath: false }` or no terminology hook the invariants and bindings are
  silently not evaluated.
