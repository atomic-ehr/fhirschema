# Schema paths in validation issues

Why a rule applied to a piece of data: the chain of schemas that led to it.

- [The question it answers](#the-question-it-answers)
- [What an issue reports](#what-an-issue-reports)
- [Steps](#steps)
- [One rule, several paths](#one-rule-several-paths)
- [Which paths an issue gets](#which-paths-an-issue-gets)
- [Printing a path](#printing-a-path)
- [How it works](#how-it-works)
- [Limits](#limits)

Implementation: the schema-set model of the validator —
[`src/validator/state.ts`](../src/validator/state.ts) (`SchemaNode`),
[`src/validator/profiles.ts`](../src/validator/profiles.ts) (`collectSchemaSet`) and
[`src/validator/schema-path.ts`](../src/validator/schema-path.ts). Tests: [`test/unit/validator-schema-paths.test.ts`](../test/unit/validator-schema-paths.test.ts).

## The question it answers

An issue already says two things:

- `path` — where in the **data** the problem is;
- `rule` — which rule was broken and where it is **written** (schema, place in
  it, key). See [validator-config.md](validator-config.md).

It does not say why that rule applied to this node at all. The binding of
`HumanName.use` is written in `HumanName`; nothing in `rule` says the validator
got there from `us-core-patient`, through its base `Patient`, through the element
`name`. `schemaPaths` is that route.

## What an issue reports

```jsonc
{
  "code": "fs501",
  "path": ["name", 0, "use"],
  "rule": { "rule": "binding", "schema": "http://hl7.org/fhir/StructureDefinition/HumanName", "path": "use" },
  "schemaPaths": [
    [
      { "step": "root", "schema": "http://hl7.org/fhir/StructureDefinition/Patient", "via": "resourceType" },
      { "step": "element", "name": "name" },
      { "step": "type", "schema": "http://hl7.org/fhir/StructureDefinition/HumanName" },
      { "step": "element", "name": "use" }
    ],
    [
      { "step": "root", "schema": "http://hl7.org/fhir/us/core/StructureDefinition/us-core-patient", "via": "meta.profile" },
      { "step": "base", "schema": "http://hl7.org/fhir/StructureDefinition/Patient" },
      { "step": "element", "name": "name" },
      { "step": "type", "schema": "http://hl7.org/fhir/StructureDefinition/HumanName" },
      { "step": "element", "name": "use" }
    ]
  ]
}
```

Printed:

```text
Patient (resourceType) → name → type HumanName → use
us-core-patient (meta.profile) → base Patient → name → type HumanName → use
```

- A path starts at a schema the validation was asked to apply and ends at the
  schema node the rule is written on. The rule itself is `issue.rule`.
- `schemaPaths` is a list: the same rule can be reached by several routes.
- It is absent when the rule has no place in a schema (`unknown-element`,
  `bundle`, an unknown extension).

## Steps

| `step` | Fields | Meaning | Printed |
|---|---|---|---|
| `root` | `schema`, `via` | a schema the validation started from | `Patient (resourceType)` |
| `base` | `schema` | to the schema's `base` | `base DomainResource` |
| `element` | `name` | into `elements.<name>` | `name` |
| `type` | `schema` | to the schema of the element's `type` | `type HumanName` |
| `typeProfile` | `schema`, `path`? | to a profile of the element's type (`profiles`); with `path` — to that element of the profile (an entry `<profile>#<element id>`), and `schema` is the schema that states it: the profile named or one it is based on | `profile SimpleQuantity`, `profile example-section-library section:procedure` |
| `slice` | `name` | into the schema of the slice the item matched | `slice FlowRate` |
| `elementReference` | `schema`, `path` | the element is defined elsewhere (`Questionnaire.item.item` → `item`) | `ref Questionnaire item` |
| `elementReferenceProfile` | `schema`, `path` | the element is held to an element of a profile as well — `elementReference.profile` (`section.section` → `section` of the profile) | `held to reusable-section section` |

`via` says why the root schema is in the set:

| `via` | The schema came from |
|---|---|
| `argument` | a profile in `profiles` of `validate(ctx, resource, { profiles })` |
| `resourceType` | the resource's `resourceType` (also for a Bundle entry or a contained resource) |
| `meta.profile` | a profile the resource claims in `meta.profile` |
| `extension` | an extension definition looked up by the extension's `url` |
| `_field` | the definition of `Element` a `_field` payload (`id`, `extension`) is checked against |

## One rule, several paths

A schema reached twice is **one** node of the schema set, with two origins. So a
rule written in it runs once and reports one issue with two paths — not two
identical issues.

`Patient` is reached twice for a resource that claims `us-core-patient`: by its
`resourceType`, and as the base of the profile. Before, every rule of `Patient`
(and of everything under it — `HumanName`, `Address`, …) ran twice: two
terminology calls, two FHIRPath evaluations, two issues that differed only in
`issue.schema`. Now it runs once.

This changes results in three visible ways:

- fewer issues: duplicates are gone;
- fewer calls to the FHIRPath engine, the terminology service and the reference
  resolver;
- smaller counts in `notChecked`.

Two rules that are merely *alike* are not merged. `gender` is bound in `Patient`
and again in `us-core-patient`: those are two rules with two addresses, and each
reports on its own.

`issue.schema`, where an issue has it, is the root schema of the first path.

Measured on the `us-core-patient` resource of the configuration tests: 13 issues
became 10, 8 terminology calls became 5, and `ele-1` is passed over 6 times
instead of 12.

## Which paths an issue gets

The paths of the schema node(s) the broken rule is written on:

| Rule | Nodes |
|---|---|
| `binding`, `pattern`, `fixed`, `value-limit`, `constraint` | the node whose rule failed |
| `type`, `format`, `empty`, `primitive-extension` | the node that declares the element's type |
| `required`, `excluded` | every node that lists the element (and is not skipped) |
| `choice` | every node whose `choices` rule the data breaks |
| `cardinality` | the node with the tightest bound that was broken |
| `slicing` | the node that declares the slice |
| `reference` | the node whose list of targets (`refers`) the reference breaks — one issue per list; `fs1002`: every node that restricts the target |
| `reference-target` | the node whose list names the target that was not found |
| `profile` (a type or base that does not resolve) | the node that names it |
| `unknown-element`, `bundle`, `extension`, `profile` from `meta.profile` | none — no `schemaPaths` |

At most 8 paths are listed. If there are more, `schemaPathsOmitted` says how many
were left out.

## Printing a path

```ts
import { formatSchemaPath } from '@atomic-ehr/fhirschema';

for (const issue of result.issues) {
  for (const path of issue.schemaPaths ?? []) console.log(formatSchemaPath(path));
}
```

`formatSchemaPath` prints the last segment of each canonical URL. It is for
people; programs should read the steps.

## How it works

The validator carries a *schema set* down the data: the schema nodes in effect
at the current data node. Each node now also knows how it got there:

```ts
type SchemaNode = {
  el: FHIRSchemaElement      // the rules
  def: object                // identity of the definition — what merging compares
  origins: Origin[]          // how this node was reached
  declared?: string          // address: schema …
  at?: string                //          … and place in it
}
type Origin = { parent?: SchemaNode; step: SchemaStep }
```

- **Nothing is stored per path.** A node keeps a pointer to its parent node and
  one step. A path is assembled by walking the parents — only when an issue is
  created. Data that validates cleanly pays for one small array per node.
- **Merging is by identity of the definition.** Adding a node whose definition
  is already in the set adds an origin to the existing node instead. It needs no
  URL, so it also works for schemas without one.
- **The first occurrence keeps its place.** A set is still base-first, so
  everything that depends on order (which node declares the type, which slice
  definition wins) behaves as before — and a profile now reliably comes after
  its base.
- **Paths multiply at merge points.** The paths of a node are the paths of each
  origin's parent, each extended by that origin's step.

## Limits

- **The path is through schemas, not through data.** Array indexes and the data
  path are in `issue.path`.
- **`skip` and `severity` do not look at paths.** There is still no way to say
  "everything that came through profile X"; an entry addresses where a rule is
  written.
- **A looked-up extension definition starts a new path** (`via: extension`). The
  path does not continue from the element that holds the extension.
- **No paths in `OperationOutcome`.** `toOperationOutcome` does not render them.
- **Alike rules stay separate** (see above): a profile that restates a base rule
  yields two issues.
