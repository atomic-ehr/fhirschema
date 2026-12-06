# FHIRSchema

TypeScript implementation of the FHIRSchema translator and validator.

**Design authority:** [DESIGN.md](DESIGN.md) — single canonical document covering
architecture, IR shape, validator algorithm, error codes, and design decisions.

## What it does

Two pure halves:

- **Translator** — `StructureDefinition` → `FHIRSchema` (stateless, single-input)
- **Validator** — `FHIRSchema[]` + resource + resolver → `ValidationIssue[]`
  (single-pass, data-driven, snapshot-less)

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
first if only a snapshot is available). See [DESIGN.md §3](DESIGN.md#3-translator-structuredefinition--fhirschema).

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
  resolver: (canonicalUrl) => baseDefinitionsByUrl[canonicalUrl],
});
```

Pipeline and parity against official IG snapshots: `docs/snapshoting.md`.

### Validate a resource

```ts
import { validate } from '@atomic-ehr/fhirschema';

const ctx = {
  resolve: (canonical) => schemaCache[canonical],   // your registry
};

const result = await validate(ctx, [patientProfile], resource);
if (!result.valid) {
  for (const issue of result.issues) {
    console.log(issue.code, issue.path.join('.'), issue.message);
  }
}
```

`validate` is **async**. FHIRPath invariants are evaluated by default with
[`@atomic-ehr/fhirpath`](https://github.com/atomic-ehr/fhirpath); its type model
is your `ctx.resolve`, so nothing is downloaded. Pass `{ fhirpath: false }` to
skip invariants, or `{ fhirpath: myEngine }` to use another engine. The
terminology and reference-resolver hooks may answer with a Promise.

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

See [docs/validator-config.md](docs/validator-config.md).

An issue also says why its rule applied: `issue.schemaPaths` lists every chain of
schemas that led to it, e.g. `us-core-patient (meta.profile) → base Patient →
name → type HumanName → use`. See
[docs/validator-schema-paths.md](docs/validator-schema-paths.md).

The validator iterates over **data**, not schema; inheritance and type
references resolve at runtime via `ctx.resolve`. See [DESIGN.md §5](DESIGN.md#5-validator-data-driven-single-pass).

## Development

Runtime is [Bun](https://bun.sh).

```bash
bun test                # run all tests
bunx tsc --noEmit       # typecheck
bun run build           # build dist/
```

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

See [CLAUDE.md](CLAUDE.md) → "Test fixtures" for details.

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

See [docs/converter-status.md](docs/converter-status.md) §10.

## Layout

```text
DESIGN.md             ← canonical design document (read this first)
README.md             ← this file
CLAUDE.md             ← project conventions for AI contributors
src/
  converter/          ← SD → FHIRSchema translator
  validator/          ← FHIRSchema validator
  types.ts            ← shared TypeScript types
test/
  unit/               ← translator unit tests
  golden/             ← translator golden tests
  validator/          ← validator tests
spec/examples/        ← sample schemas used in tests
transcripts/          ← design-conversation transcripts (background)
tasks/                ← task-tracking workflow
```

## Contributing

Read [DESIGN.md](DESIGN.md) before proposing changes. Implementation must
match the design; if a change requires a design shift, update DESIGN.md in
the same PR.
