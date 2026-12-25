# AGENTS.md

Project conventions for AI contributors. Be concise; comment only when
non-obvious *why*.

This is a TypeScript implementation of **FHIRSchema** (translator + validator)
running on Bun.

## Where the knowledge lives

* **`DESIGN.md` — canonical design document.** Single source of truth for
  architecture, IR, validator semantics, error codes, and design decisions.
  Read it before touching the code. If your change shifts the design,
  update DESIGN.md in the same PR.
* **`docs/` — reference documents, one topic each.** DESIGN.md says what exists
  and why; these say how to use it and what was measured. Update the one your
  change touches, in the same commit.
  * `docs/validator-config.md` — `settings.skip` / `settings.severity`, rule
    addresses, `notChecked`.
  * `docs/validator-schema-paths.md` — `issue.schemaPaths`.
  * `docs/snapshoting.md` — `snapshotSchema`, the merge rules, the
    `generateSnapshot` pipeline.
  * `docs/system-types.md` — FHIRPath system types (`System.String`): how a schema
    keeps them (`type` + `fhirType`), what the validator does, the research.
  * `docs/discrepancies.md` — the table of what still differs, by cause, with the
    counts of the previous run. Do not edit it: after a change to the converter run
    `bun run discrepancies` and commit the two files it writes (`.md`, `.json`). The
    status and the note of a row are in `scripts/discrepancies.ts`.
  * `docs/converter-status.md` — how close `SD → FHIRSchema → SD` and the
    generated snapshots are to the published ones, measured by `scripts/measure-*.ts`;
    the open questions (Q1–Q6). Every number in it comes from a script run — do
    not write an estimate there.
  * `docs/reverse-converter-corner-cases.md` — what `toStructureDefinition`
    cannot restore.
* **`CHANGELOG.md` — what changes for a user of the library.** A change of
  behaviour gets a line under "Unreleased" (add `## Unreleased` on top when the newest
  heading is a released version), with before → after; a breaking one
  also says what to do. Write the line from what you observed by running the
  code before and after, not from the commit message.
* **`README.md` is what npm shows**, and npm resolves a relative link against the default
  branch, `main`, which has other files. A link to a file of this repository is absolute and
  names the tag of the version in `package.json`
  (`https://github.com/atomic-ehr/fhirschema/blob/v<version>/…`);
  `test/unit/readme-links.test.ts` fails otherwise, so a release changes the links with the
  version.
* `transcripts/` — recorded design conversations. Background only; DESIGN.md
  is the synthesised current truth. Do not cite transcripts in code or
  user-facing docs.
* `spec/examples/` — example FHIRSchema JSON used by tests.
* `tasks/` — lightweight task workflow.
  * `tasks/todo/<NNN-name>.md` → `tasks/in-progress/<NNN-name>.md` →
    `tasks/done/<NNN-name>.md` (with a short note about what shipped).

## Coding

* The FHIRPath engine is the npm package `@atomic-ehr/fhirpath`. A fix of the engine
  goes to its repository and comes here as a new version in `package.json`.

* Runtime is Bun. Run files with `bun run <file.ts>`, tests with
  `bun test`, typecheck with `bunx tsc --noEmit`.
* When you create or modify a TypeScript file, run `bunx tsc --noEmit` and
  fix errors before declaring done. It covers `src/` only: `test/` and
  `scripts/` are not typechecked by any command or by CI (`tsconfig.test.json`
  matches no files), so a type error there shows up only when the file runs.
* Use `import type` for type-only imports.
* Tests use `bun:test`: `import { describe, it, expect } from 'bun:test'`.
  Test files live at `test/<area>/<name>.test.ts`.
* Debug/utility scripts go in `scripts/` (create if needed); run with
  `bun run scripts/<file.ts>`.
* No comments that restate what the code does. Comments are for non-obvious
  *why* — a hidden invariant, a workaround, a subtle ordering constraint.

## Test fixtures (Graham / IG validator cases)

The data-driven validator suite (`test/cases/validator/*.yaml`) runs many cases
against real FHIR packages. Those packages are translated to FHIRSchema fixtures
under `test/fixtures/<pkg>[@version]/` (gitignored) by
`scripts/prepare-fixtures.ts`.

* The fixtures are a **cache of `translate()` output**. Each fixture dir records
  the `CONVERTER_VERSION` (`src/converter/index.ts`) it was built with, in
  `.cache-version`; `prepare-fixtures` rebuilds every dir whose recorded version
  differs. **When you change what `translate()` emits, bump `CONVERTER_VERSION`
  by hand** — nothing detects it for you, and without the bump the validator
  suite keeps running against the old schemas.
  `bun run prepare-fixtures --force` rebuilds everything once.
* Downloaded package tarballs are kept in `.cache/fhir-packages/` (gitignored),
  so a rebuild does not hit the network.
* `bun run test` runs `prepare-fixtures` first (the `pretest` hook); plain
  `bun test` does **not**. If the fixtures on disk were built with another
  `CONVERTER_VERSION`, plain `bun test` **fails** with "Fixtures … are stale"
  instead of testing against old schemas — run `bun run prepare-fixtures`.
* A case whose package/profile fixtures are **absent is skipped, not failed**
  (so a clean checkout is green). With every fixture prepared 119 tests are
  skipped: the deliberate `skip: true` ones, each with a `_skipReason`. CI has
  no fixtures and skips about 470.
* To run the **full** suite (only the deliberate `skip: true` remain):
  1. clone `https://github.com/FHIR/fhir-test-cases` as a **sibling** of this
     repo (`../fhir-test-cases`) — needed for the local `.tgz` packages
     (`hl7.fhir.test.verA/B/C`, `mimic`) and `_loadProfile` cases;
  2. `bun run prepare-fixtures` (downloads the rest from simplifier.net);
  3. `bun test`.

## Converter tests: examples and package baselines

`SD → FHIRSchema → SD` and snapshot generation are tested two ways. Details:
`docs/converter-status.md` §10.

* **By example** — `test/cases/roundtrip/*.yaml` and `test/cases/snapshot/*.yaml`,
  one behaviour per case, run by `test/roundtrip.test.ts` / `test/snapshot.test.ts`.
  * A case that is wrong today is **marked, not skipped and not deleted**:
    `knownGap: <what is wrong>`. A marked case must fail. When your change makes
    it pass, the runner fails with "this case passes now — remove its knownGap":
    remove the mark in the same commit.
  * Found a new wrong behaviour? Add a case that states the right result and
    mark it. Do not write the wrong result as the expectation.
  * In a unit test the same thing is `it.failing(...)`: the test states the right
    result and must fail; bun fails it when it starts to pass. Use it for a known
    wrong behaviour of the validator instead of asserting the wrong result.
  * `SHOW_GAPS=1 bun test ./test/roundtrip.test.ts ./test/snapshot.test.ts`
    prints what differs in each marked case.
    `grep -rn knownGap test/cases` is the list of open gaps.
* **On six real packages** — `test/integration/roundtrip-packages.test.ts` and
  `snapshot-packages.test.ts`, against `test/integration/baselines/*.json`. A
  baseline lists, per package, the definitions that do not come back the same,
  and how far apart the rows are.
  * A converter change that moves a baseline — either way — fails the test.
    Regenerate and commit the file:
    `UPDATE_BASELINE=1 bun test ./test/integration/roundtrip-packages.test.ts ./test/integration/snapshot-packages.test.ts`
  * **Read the diff of the baseline before committing it.** A name added to a
    list, or a number that grew, is a definition your change broke. Say in the
    commit message what moved and why.
  * The packages are read from `.cache/ig-packages/` (gitignored) and downloaded
    from `fs.get-ig.org` when absent, so these tests need the network once.

## Changing what `translate()` emits

1. Bump `CONVERTER_VERSION` in `src/converter/index.ts` by hand. Nothing detects
   the change for you; without the bump the validator suite keeps running on
   schemas built by the old converter.
2. `bun run test` — it rebuilds the fixtures first.
3. Regenerate the package baselines if they moved (above) and read their diff.
4. Add a line to `CHANGELOG.md`: the version, before → after.

## Before a commit

```bash
bunx tsc --noEmit                      # src/
bun run test                           # 0 fail
bunx biome lint src test               # exit 0
bunx biome format <files you changed>  # exit 0; --write to fix them
```

CI runs `bun run format` and `bun run lint`, and both **rewrite** files: a
formatting difference never fails CI, a lint error that has no safe fix does. On
a clean checkout the two commands rewrite 26 files nobody touched (golden JSON,
import order), so do not run them in your working tree and commit the result —
format only the files you changed.

## Architectural changes

* The translator is **stateless** (no I/O, no caches, no other-schema
  peeking) and the validator is **snapshot-less** (resolves inheritance at
  runtime via `ctx.resolve`). These two properties are load-bearing; if a
  proposed change would violate either, stop and discuss.
* The snapshot generator is **self-contained**: it derives the snapshot purely
  from the input's `differential.element` + the resolved base chain and **never
  reads the input SD's own `snapshot`**. Inherited structure (datatype children,
  cref recursion, choice slices) is reconstructed structurally via `ctx.resolve`,
  not copied from the shipped snapshot. Also load-bearing — guarded by
  `test/unit/snapshot-ignores-input-snapshot.test.ts`.
* **No hidden allowances in code** (DESIGN.md §14, rule 17). What is loaded or let
  through by default — default packages, extension urls allowed without a definition,
  binding exceptions — is an entry of `DEFAULT_CONFIG`, never an address, domain or
  package name written into the validator, the converter or a script. A missing
  definition is loaded from a configured package, not allowed by an url prefix. Found
  one? Move it into the configuration.
* Error codes follow the `fsNNN` scheme defined in DESIGN.md §13. Codes are
  stable identifiers; tests assert on `code` + `path`, never on messages.
* The merge of schemas (`snapshotSchema`, `mergeFHIRSchema`) and
  `generateSnapshot` stand **beside** the two halves: `translate` and `validate`
  do not call them. Keep it that way — a validator that needs a merged schema is
  a design change (DESIGN.md §11.1).
* Conversion rule: `StructureDefinition -> FHIRSchema` always uses
  `differential.element` as the source of truth, never `snapshot.element`.
  Snapshot generation goes differential → FHIRSchema merge → snapshot
  (see `docs/snapshoting.md`).
