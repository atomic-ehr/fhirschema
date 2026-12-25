# FHIRSchema

TypeScript implementation of the FHIRSchema translator and validator.

**Design authority:** [DESIGN.md](https://github.com/atomic-ehr/fhirschema/blob/v0.1.0/DESIGN.md) — single canonical document covering
architecture, IR shape, validator algorithm, error codes, and design decisions.
What changed between versions: [CHANGELOG.md](https://github.com/atomic-ehr/fhirschema/blob/v0.1.0/CHANGELOG.md).

## What it does

Two pure halves:

- **Translator** — `StructureDefinition` → `FHIRSchema` (stateless, single-input)
- **Validator** — `FHIRSchema[]` + resource + resolver → `ValidationIssue[]`
  (single-pass, data-driven, snapshot-less)

And, built on the translator: the reverse conversion `FHIRSchema` → `StructureDefinition`,
a merge of a schema with its base chain, and snapshot generation through that merge.

FHIR versions: definitions of R4, R4B and R5 are read as published, and of STU3 too
(its older shape of type profiles and bindings is brought to the current one). How far
the validator agrees with the HL7 Java validator, version by version:
[docs/official-test-suite.md](https://github.com/atomic-ehr/fhirschema/blob/v0.1.0/docs/official-test-suite.md).

## Install

```bash
npm install @atomic-ehr/fhirschema
```

## Usage

### Translate a StructureDefinition

```ts
import { translate } from '@atomic-ehr/fhirschema';

const fhirSchema = translate(structureDefinition);
```

The translator is a pure function — no I/O, no caches, no other-schema
peeking. Conversion treats `StructureDefinition.differential.element` as the
source of truth (snapshot is not the canonical input; expand to a differential
first if only a snapshot is available). See [DESIGN.md §3](https://github.com/atomic-ehr/fhirschema/blob/v0.1.0/DESIGN.md#3-translator-structuredefinition--fhirschema).

### Convert FHIRSchema back to a StructureDefinition

```ts
import { toStructureDefinition } from '@atomic-ehr/fhirschema';

const structureDefinition = toStructureDefinition(fhirSchema);
```

Lossy-roundtrip corner cases: `docs/reverse-converter-corner-cases.md`; measured
roundtrip numbers: `docs/converter-status.md`.

### Merge a schema with its base chain

```ts
import { snapshotSchema } from '@atomic-ehr/fhirschema';

// every element of the base chain, with the profile's constraints on top
const merged = snapshotSchema(profileSchema, { resolve: (url) => schemasByUrl.get(url) });
```

Merge rules: `docs/snapshoting.md`.

### Generate a snapshot from a differential (via FHIRSchema merge)

```ts
import { generateSnapshot } from '@atomic-ehr/fhirschema';

const withSnapshot = await generateSnapshot(profileSD, {
  resolver: baseDefinitionsByUrl,   // { [canonical url]: StructureDefinition }
});
```

`resolver` is a map by canonical url, an object with `resolve(canonical)`, or a function
called with `{ canonical, version, resourceType }`. Every definition of the base chain
must resolve (otherwise it throws); a data type that does not resolve is left unexpanded.
A `baseDefinition` that pins a version (`url|7.0.0`) resolves only to that version: with
another version in the resolver it throws.

Pipeline and parity against official IG snapshots: `docs/snapshoting.md`.

### Validate a resource

> Code written against `0.0.x`, or against a commit of `v2` before `0.1.0`: see
> [docs/migrating-to-ctx.md](https://github.com/atomic-ehr/fhirschema/blob/v0.1.0/docs/migrating-to-ctx.md) — what to write instead, side by side.

Everything the validator needs comes in one context, built once and passed first to every
call. Definitions come from the package manager
[`@atomic-ehr/fhir-canonical-manager`](https://github.com/atomic-ehr/fhir-canonical-manager)
(fcm) — the only source; `ctx.fhirschema` translates what fcm answers and keeps the
translations in `ctx.cache` (`await ctx.cache.clear()` forgets them).

```ts
import { createCanonicalManager } from '@atomic-ehr/fhir-canonical-manager';
import {
  createContext,
  createTerminology,
  DEFAULT_TERMINOLOGY_SERVER,
  resolveDeferred,
  validate,
} from '@atomic-ehr/fhirschema';

const fcm = createCanonicalManager({
  packages: ['hl7.fhir.r4.core@4.0.1', 'hl7.fhir.uv.extensions.r4@5.2.0', 'hl7.terminology.r4@6.2.0'],
  workingDir: '.fhir',
  resolveMissing: { catalog: 'https://packages2.fhir.org/packages', fhirVersion: '4.0.1' }, // off unless written
});
await fcm.init();

const ctx = createContext({
  fcm,
  fileCache: { dir: '.fhir/fhirschema-cache', namespace: 'r4' }, // translations in files too (optional)
  terminology: createTerminology({ servers: [{ url: DEFAULT_TERMINOLOGY_SERVER }] }), // tx.fhir.org/r4
  settings: { skip: [{ rule: 'constraint', key: 'dom-6' }] },
});

const result = await validate(ctx, resource, { profiles: [usCorePatientUrl] });
if (!result.valid) {
  for (const issue of result.issues) {
    console.log(issue.code, issue.path.join('.'), issue.message);
  }
}
```

`validate(ctx, resource, { profiles?, now?, strict? })` is **async** and walks the data once:
a definition is asked of `ctx.fhirschema` where the walk needs it — the profiles given, the
ones in `meta.profile`, every `base`, type and extension on the way (DESIGN.md §11.2).
`validate()` itself never goes to the network; fcm does, only with `resolveMissing` switched
on in its configuration. A definition fcm does not have is `fs701`; an error it throws is
the error of `validate`, not hidden.

FHIRPath invariants are evaluated by default with
[`@atomic-ehr/fhirpath`](https://github.com/atomic-ehr/fhirpath); its type model is the
schemas `ctx.fhirschema` answers. `createContext({ fhirpath: false })` skips invariants,
`createContext({ fhirpath: myEngine })` uses another engine: it is called as
`evaluate(expression, value, variables, node, call)`, where `node` says what the value is
(`{ type: 'Period' }`, `{ type: 'Bundle', path: 'entry' }`) and `call` brings what belongs to
this validation — `call.resolveReference` (where `resolve()` looks: the Bundles around the
resource, then your `resolveReference`) and `call.schemas` (the lookup of this validation).
An engine may ignore `call`. The default engine asks `call.resolveReference` first, then its
own host; one that throws has not found the target, and the other is still asked.
`%rootResource` is the
resource that contains `%resource` — the same one unless it is in `contained`; a Bundle is
not the root of its entries. `resolve()` in an invariant finds contained resources and
entries of the same Bundle; `createContext({ resolveReference: ({ reference }) => resource })`
gives it anything else. An invariant written on an element of a primitive type is
evaluated on the value itself (`{ type: 'dateTime' }`).

`trace()` in an invariant prints nothing. `createContext({ onTrace: (event) => … })` gives
the calls a sink — `{ name?, values, projection? }` for each call; without one they are
dropped. The environment of the process decides nothing (`FHIRPATH_TRACE` is not read).

A binding (is the code in the value set?) and a reference (does the target exist?) are not
checked by `validate`: it collects them in `result.deferred`. `resolveDeferred(ctx, …)`
answers them with `ctx.terminology` and `ctx.referenceResolver` — for one result, or for a
whole batch with one query:

```ts
const results = await Promise.all(resources.map((r) => validate(ctx, r)));
const done = await resolveDeferred(ctx, results);
```

The terminology engine asks terminology servers, as the Java validator does — a chain of
them. Its answers are kept in memory in a cache of `@atomic-ehr/core` (`cache` — the one of
your context, or one of its own) and, when you turn it on, in files (`fileCache`):

```ts
const terminology = createTerminology({
  servers: [{ url: DEFAULT_TERMINOLOGY_SERVER }], // tx.fhir.org/r4 — named, never assumed
  fileCache: fileTerminologyCache('.cache/tx'),   // optional: answers kept between runs
});
```

See [docs/deferred-checks.md](https://github.com/atomic-ehr/fhirschema/blob/v0.1.0/docs/deferred-checks.md).

In tests the package manager lives in memory — StructureDefinitions handed to
`createMemoryManager` of fcm, the same path as in production:

```ts
import { createMemoryManager } from '@atomic-ehr/fhir-canonical-manager';

const fcm = createMemoryManager([patientSd, myProfileSd]);
await fcm.init();
const ctx = createContext({ fcm });
```

How it works, with examples: [docs/definition-resolve.md](https://github.com/atomic-ehr/fhirschema/blob/v0.1.0/docs/definition-resolve.md).

A canonical may pin a version (`…/us-core-patient|6.1.0` in `meta.profile`, in a `base`,
in a reference target). fcm is asked for that version; a pinned version that is not loaded
is an error everywhere — `fs701` (`fs1006` for a reference target), with or without
`strict` — and another version is never used in its place.

A reference without a version means the version in the package of the definition it is
written in and in that package's dependencies (FHIR R6). The validator asks fcm with
`sourceContext` — the package the reference is written in. fcm 0.0.33 prefers the entry of
that package itself, otherwise the first entry it has for the url; it does not follow the
dependencies.

`settings.versions: ['url|version', …]` is the version manifest: it says which
version a reference without one means, whatever `resolve` answers;
`versionsFromParameters(manifest)` reads it out of a FHIR `Parameters` resource.

See [docs/canonical-versions.md](https://github.com/atomic-ehr/fhirschema/blob/v0.1.0/docs/canonical-versions.md).

Which rules run is configurable. Every issue carries the address of the rule it
broke (`issue.rule`), and the same address goes into `ctx.settings.skip` to
switch the rule off, or into `ctx.settings.severity` to re-grade it:

```ts
import { DEFAULT_CONFIG, validate } from '@atomic-ehr/fhirschema';

const ctx = {
  resolve,
  settings: {
    skip: [
      ...DEFAULT_CONFIG.skip,
      // every value-set binding written in this profile
      { rule: 'binding', schema: 'http://hl7.org/fhir/us/core/StructureDefinition/us-core-patient' },
    ],
    severity: [{ rule: 'unknown-element', level: 'warning' }],
  },
};
```

An extension whose definition is not found is a warning (`fs1101`);
`settings.errorOnUnknownExtension: true` makes it an error, with
`allowedExtensionDomains` and `allowExampleExtensions` for the urls that may stay
unknown — see [docs/validator-config.md](https://github.com/atomic-ehr/fhirschema/blob/v0.1.0/docs/validator-config.md#unknown-extensions-a-warning-or-an-error).

An invariant whose published expression is wrong can be given another one:
`settings.replace: [{ rule: 'constraint', schema: 'url|version', key, expression }]`.
The defaults replace `ref-1`, `bdl-8`, `per-1` and US Core `pd-1`, which are
empty — and so read as violated — on valid data; `result.replaced` lists what
was evaluated that way.

See [docs/validator-config.md](https://github.com/atomic-ehr/fhirschema/blob/v0.1.0/docs/validator-config.md).

An issue also says why its rule applied: `issue.schemaPaths` lists every chain of
schemas that led to it, e.g. `us-core-patient (meta.profile) → base Patient →
name → type HumanName → use`. See
[docs/validator-schema-paths.md](https://github.com/atomic-ehr/fhirschema/blob/v0.1.0/docs/validator-schema-paths.md).

The validator iterates over **data**, not schema; inheritance and type
references resolve at runtime through `ctx.fhirschema`. See [DESIGN.md §5](https://github.com/atomic-ehr/fhirschema/blob/v0.1.0/DESIGN.md#5-validator-data-driven-single-pass).

### One context for several libraries: `system()`

`createContext` builds the context of fhirschema in one call. An application that shares one
context — one cache, one package manager — between libraries builds it with `system()` of
[`@atomic-ehr/core`](https://github.com/atomic-ehr/core) (re-exported here). Every library is
a step: the package manager gives its own (`provideCanonicals`, fcm 0.1.2), fhirschema adds
its ports:

```ts
import { closeCanonicals, provideCanonicals } from '@atomic-ehr/fhir-canonical-manager';
import {
  createCache,
  DEFAULT_TERMINOLOGY_SERVER,
  provideFhirpath,
  provideSchemas,
  provideTerminology,
  provideValidator,
  system,
} from '@atomic-ehr/fhirschema';

const { ctx, destroy } = await system()
  .use(() => ({ cache: createCache() }))
  // ctx.fcm — made over ctx.cache, initialized; closed when the system is closed
  .use(
    provideCanonicals({ packages: ['hl7.fhir.r4.core@4.0.1', 'hl7.fhir.us.core@6.1.0'], workingDir: '.fhir' }),
    closeCanonicals,
  )
  .use(provideTerminology({ servers: [{ url: DEFAULT_TERMINOLOGY_SERVER }] })) // optional: ctx.terminology — needs cache
  .use(provideSchemas())          // ctx.fhirschema — needs fcm and cache
  .use(provideFhirpath())         // ctx.fhirpath   — needs fhirschema
  .use(provideValidator())        // ctx.validator  — needs fcm, fhirschema, cache
  .start();

// The profile is a definition of a package the manager holds (US Core, above): a profile no
// package has is fs701, not a check.
const result = await ctx.validator.validate(resource, {
  profiles: ['http://hl7.org/fhir/us/core/StructureDefinition/us-core-patient'],
});
```

- **`provideTerminology(options)`** is `createTerminology` over `ctx.cache`: the answers it
  keeps in memory live in the cache of the context (`fhirschema.terminology`), with the
  schemas and everything else that can be asked again. Any other `Terminology` may be given
  instead — `.use(() => ({ terminology }))`.
- **The order is checked by the compiler**: a step that needs a port not given yet does not
  compile (`provideSchemas()` before `fcm`). `ctx` is frozen; `destroy()` closes the steps in
  reverse.
- **`provideSchemas({ fileCache?, translations? })`** — `ctx.fhirschema.resolve(ref)`: a url,
  `url|version`, or the name of a type (`Patient` is its core url). Translations are kept in
  `ctx.cache`, under the revision of `ctx.fcm`.
- **`provideFhirpath({ onTrace?, resolveReference? })`** — `ctx.fhirpath`: the default engine,
  built once for the system. Its type model is `ctx.fhirschema` and is built again when
  `ctx.fcm.revision()` moves. Optional: without this step the validator builds the default
  engine for each validation.
- **`provideValidator({ settings?, referenceResolver?, resolveReference?, onTrace?, fhirpath?: false })`**
  — `ctx.validator.validate(resource, options)`: `validate` and `resolveDeferred` in one call.
  A check whose engine is not in the system (no `terminology`, no `referenceResolver`) stays
  in `deferred`; with them the answer is final. It reads the ports given before it (`fhirpath` and `terminology`
  when they are there), so it is the last step: an engine or a terminology given after it, it
  does not see, and the compiler cannot say so — both are optional for it. `onTrace` is the
  sink of the engine the validator builds itself; with an engine in the context it is an
  error — give it to `provideFhirpath({ onTrace })`.
- A port is called as a method (`ctx.fhirschema.resolve(ref, options)`): a `fhirschema` of
  your own may be an object that reads `this`.
- The context a system builds is a `Context` of fhirschema: `validate(ctx, resource)` and
  `resolveDeferred(ctx, result)` take it as it is.

- Any other package manager may stand in the place of `provideCanonicals` —
  `.use(() => ({ fcm }))` with anything that has `resolveEntry` and `read` (and `revision()`
  when what it answers can change): `createMemoryManager(...)` in a test, a manager of your own.

What is deliberately not there: fcm does not validate what it loads.

## Development

Runtime is [Bun](https://bun.sh).

```bash
git clone https://github.com/atomic-ehr/fhirschema
bun install
```

The FHIRPath engine is the npm package `@atomic-ehr/fhirpath` (`0.3.0`, pinned exactly), the
same one an installed `@atomic-ehr/fhirschema` uses. Its type model is the
schemas of the validation, given to it as its `schemas` source: it translates nothing and
has no package manager of its own — the engine names `@atomic-ehr/fhirschema` and
`@atomic-ehr/fhir-canonical-manager` as optional peers it loads only on its other way in
(a list of packages), so nothing of an older fhirschema or fcm is installed beside this one.

```bash
bun run test            # prepare fixtures (see below), then run all tests
bun test                # run all tests on the fixtures already on disk
bunx tsc --noEmit       # typecheck src/ (test/ and scripts/ are not typechecked)
bun run build           # build dist/
bun run pack-check      # the package as published: build, npm pack, install, import in Node
bunx biome lint src test               # lint, without rewriting anything
bunx biome format <files you changed>  # formatting check; add --write to fix them
```

CI runs `bun run format` and `bun run lint`, which **rewrite** files instead of failing
on formatting; on a clean checkout they touch files nobody changed. Do not commit their
output wholesale: format the files you changed.

### The package as it is published

`bun run pack-check` (`scripts/pack-check.ts`) checks the tarball, not the sources: it builds
`dist/`, runs `npm pack`, installs the tarball into an empty project in a temp folder and
imports every entry of `exports` (`@atomic-ehr/fhirschema`, `@atomic-ehr/fhirschema/fsh`) in
Node. Bun and the tests read `src` and forgive what Node does not — an import without its
`.js` extension, a file left out of `files`, an entry of `exports` that points nowhere — so
this is the one place where what a user installs is loaded. It also runs `npm ls` and fails
when the package or one of its `@atomic-ehr/*` dependencies is installed in more than one
version: two copies of one of them would not share a context.

It needs `npm`, `node` and the network (the dependencies come from the registry). CI runs it
after the tests, and the release workflow runs it before `npm publish` — a package that does
not load is not published.

### Test fixtures

The data-driven validator cases run against real FHIR packages, translated to
fixtures under `test/fixtures/` (gitignored). Cases whose fixtures aren't
prepared **skip** rather than fail, so a clean checkout is green.

The fixtures are a cache of translator output: each directory records the
`CONVERTER_VERSION` (`src/converter/index.ts`) it was built with, and
`prepare-fixtures` rebuilds the ones built with a different version. Bump that
constant by hand when you change what `translate()` emits. Package tarballs are
kept in `.cache/fhir-packages/`, so a rebuild is offline. Fixtures built with
another version make `bun test` fail with a "stale" message rather than run
against old schemas.

To run the full suite:

```bash
git clone --depth 1 https://github.com/FHIR/fhir-test-cases ../fhir-test-cases
bun run prepare-fixtures   # downloads packages + builds test/fixtures/
bun test
```

See [AGENTS.md](https://github.com/atomic-ehr/fhirschema/blob/v0.1.0/AGENTS.md) → "Test fixtures" for details.

### Converter tests: roundtrip and snapshot

`StructureDefinition → FHIRSchema → StructureDefinition` and snapshot generation are
tested by example and on real packages:

- `test/cases/roundtrip/*.yaml` and `test/cases/snapshot/*.yaml` — small cases, one
  behaviour each. A case that is wrong today carries `knownGap: <why>` and must fail;
  fix the converter and the test tells you to remove the mark.
  `SHOW_GAPS=1 bun test ./test/roundtrip.test.ts ./test/snapshot.test.ts` prints what
  differs in each.
- `test/integration/roundtrip-packages.test.ts`, `snapshot-packages.test.ts` — every
  StructureDefinition of six packages, compared with `test/integration/baselines/*.json`.
  A converter change that moves a baseline fails until you regenerate it and commit the
  file — its diff shows which definitions were fixed and which were broken:

  ```bash
  UPDATE_BASELINE=1 bun test ./test/integration/roundtrip-packages.test.ts ./test/integration/snapshot-packages.test.ts
  ```

See [docs/converter-status.md](https://github.com/atomic-ehr/fhirschema/blob/v0.1.0/docs/converter-status.md) §10.

## Layout

```text
DESIGN.md             ← canonical design document (read this first)
CHANGELOG.md          ← what changed for a user of the library
README.md             ← this file
AGENTS.md             ← project conventions for AI contributors (CLAUDE.md links to it)
docs/                 ← reference documents, one topic each (table below)
src/
  index.ts            ← the public API
  converter/          ← translate, toStructureDefinition, merge, generateSnapshot; types.ts
  validator/          ← validate, config (skip / severity), schema paths, error codes
test/
  cases/              ← YAML cases: translator/, validator/, roundtrip/, snapshot/
  *.test.ts           ← the runners of those cases
  unit/               ← unit tests of the converter and the validator
  integration/        ← whole packages, compared with baselines/*.json
  golden/, internals/ ← golden roundtrip inputs; tests of converter internals
  support/            ← helpers shared by the suites
  fixtures/           ← translated packages (generated, gitignored)
scripts/              ← prepare-fixtures; measure-* (the numbers in docs/converter-status.md);
                        default-replacements (what DEFAULT_CONFIG.replace replaces in a package)
spec/                 ← examples/ (sample schemas used in tests) and two algorithm notes
tools/                ← one-off helper scripts
transcripts/          ← design-conversation transcripts (background)
tasks/                ← task-tracking workflow
```

| document | what it answers |
| --- | --- |
| [DESIGN.md](https://github.com/atomic-ehr/fhirschema/blob/v0.1.0/DESIGN.md) | how the translator and the validator work, the IR, the error codes, the decisions |
| [CHANGELOG.md](https://github.com/atomic-ehr/fhirschema/blob/v0.1.0/CHANGELOG.md) | what changed, what breaks, what to do about it |
| [docs/validator-config.md](https://github.com/atomic-ehr/fhirschema/blob/v0.1.0/docs/validator-config.md) | how to switch a rule off or change its severity |
| [docs/validator-schema-paths.md](https://github.com/atomic-ehr/fhirschema/blob/v0.1.0/docs/validator-schema-paths.md) | why a rule applied: `issue.schemaPaths` |
| [docs/deferred-checks.md](https://github.com/atomic-ehr/fhirschema/blob/v0.1.0/docs/deferred-checks.md) | bindings and references: collected by the walk, answered after it — `result.deferred`, `resolveDeferred` |
| [docs/official-test-suite.md](https://github.com/atomic-ehr/fhirschema/blob/v0.1.0/docs/official-test-suite.md) | the official fhir-test-cases suite against the Java validator: how to run it, where we agree |
| [docs/canonical-versions.md](https://github.com/atomic-ehr/fhirschema/blob/v0.1.0/docs/canonical-versions.md) | which version a reference means: pinned, the manifest (`settings.versions`), package dependencies, latest |
| [docs/snapshoting.md](https://github.com/atomic-ehr/fhirschema/blob/v0.1.0/docs/snapshoting.md) | `snapshotSchema`, the merge rules, the `generateSnapshot` pipeline |
| [docs/system-types.md](https://github.com/atomic-ehr/fhirschema/blob/v0.1.0/docs/system-types.md) | `System.String` and its siblings: in FHIR, in a schema, in the validator; the research, with links |
| [docs/type-entries.md](https://github.com/atomic-ehr/fhirschema/blob/v0.1.0/docs/type-entries.md) | the targets of a reference (`refers`) and the `type-must-support` marks: in FHIR, in a schema; the research, with links |
| [docs/discrepancies.md](https://github.com/atomic-ehr/fhirschema/blob/v0.1.0/docs/discrepancies.md) | what still differs, one table by cause, `was → now`; rewritten by `bun run discrepancies` |
| [docs/converter-status.md](https://github.com/atomic-ehr/fhirschema/blob/v0.1.0/docs/converter-status.md) | how close the roundtrip and the snapshots are, measured; open questions |
| [docs/reverse-converter-corner-cases.md](https://github.com/atomic-ehr/fhirschema/blob/v0.1.0/docs/reverse-converter-corner-cases.md) | what `toStructureDefinition` cannot restore |
| [docs/sd-to-fs-converter-analysis.md](https://github.com/atomic-ehr/fhirschema/blob/v0.1.0/docs/sd-to-fs-converter-analysis.md) | a short walk through `translate` |

## Contributing

Read [DESIGN.md](https://github.com/atomic-ehr/fhirschema/blob/v0.1.0/DESIGN.md) before proposing changes. Implementation must
match the design; if a change requires a design shift, update DESIGN.md in
the same PR.
