# CLAUDE.md

Project conventions for AI contributors. Be concise; comment only when
non-obvious *why*.

This is a TypeScript implementation of **FHIRSchema** (translator + validator)
running on Bun.

## Where the knowledge lives

* **`DESIGN.md` — canonical design document.** Single source of truth for
  architecture, IR, validator semantics, error codes, and design decisions.
  Read it before touching the code. If your change shifts the design,
  update DESIGN.md in the same PR.
* `transcripts/` — recorded design conversations. Background only; DESIGN.md
  is the synthesised current truth. Do not cite transcripts in code or
  user-facing docs.
* `spec/examples/` — example FHIRSchema JSON used by tests.
* `tasks/` — lightweight task workflow.
  * `tasks/todo/<NNN-name>.md` → `tasks/in-progress/<NNN-name>.md` →
    `tasks/done/<NNN-name>.md` (with a short note about what shipped).

## Coding

* Runtime is Bun. Run files with `bun run <file.ts>`, tests with
  `bun test`, typecheck with `bunx tsc --noEmit`.
* When you create or modify a TypeScript file, run `bunx tsc --noEmit` and
  fix errors before declaring done.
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
  (so a clean checkout is green). On CI/a fresh machine you'll see ~74
  deliberate `skip: true` cases plus any unprepared ones.
* To run the **full** suite (only the deliberate `skip: true` remain):
  1. clone `https://github.com/FHIR/fhir-test-cases` as a **sibling** of this
     repo (`../fhir-test-cases`) — needed for the local `.tgz` packages
     (`hl7.fhir.test.verA/B/C`, `mimic`) and `_loadProfile` cases;
  2. `bun run prepare-fixtures` (downloads the rest from simplifier.net);
  3. `bun test`.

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
* Error codes follow the `fsNNN` scheme defined in DESIGN.md §13. Codes are
  stable identifiers; tests assert on `code` + `path`, never on messages.
* Conversion rule: `StructureDefinition -> FHIRSchema` always uses
  `differential.element` as the source of truth, never `snapshot.element`.
  Snapshot generation goes differential → FHIRSchema merge → snapshot
  (see `docs/snapshoting.md`).
