# FHIRSchema — Canonical Design Document

Single source of truth for the FHIRSchema TypeScript project. Replaces all
prior scattered specs.

> **Status.** Active. Mutate this file when intent changes. Implementation
> (`src/`) is the runtime authority; this document is the design authority.
>
> **Audience.** Implementers writing FHIRSchema in another language; contributors
> to this repo; profile authors who need to understand validator semantics.
>
> **Companion reading.**
> - [transcripts/transcript_04-02-2026.md](transcripts/transcript_04-02-2026.md) — design conversation, decisions taken
> - [transcripts/transcript_04-03-2026.md](transcripts/transcript_04-03-2026.md) — design conversation, validator-shape discussion
> - [spec/examples/](spec/examples/) — sample FHIRSchemas used in tests
> - [src/converter/](src/converter/) — translator implementation
> - [src/validator/](src/validator/) — validator implementation
> - [docs/](docs/) — reference documents by topic: validator configuration and schema
>   paths (§5.7, §5.8), the reverse converter, the merge and snapshot generation (§3.11),
>   the measured state of the converter
> - [CHANGELOG.md](CHANGELOG.md) — what changed for a user, with the breaking changes

---

## 1. Overview

FHIRSchema is an algorithm-friendly intermediate representation for FHIR
validation. It is **not** an end-user authoring format and **not** a
replacement for `StructureDefinition`. It is a deliberately denormalised IR
that mirrors the shape of FHIR data, so the validator can walk schema and
resource in lock-step.

The project ships two halves:

| Phase | Input | Output | Code |
|-------|-------|--------|------|
| **Translate** | `StructureDefinition` (one) | `FHIRSchema` (one) | [src/converter/](src/converter/) |
| **Validate** | `FHIRSchema[]` + resource + resolver | `ValidationIssue[]` | [src/validator/](src/validator/) |

The split is fundamental. The translator is a **pure function**; everything
that requires knowledge of *other* schemas (inheritance, type resolution,
slice classification) is deferred to the validator.

### 1.1 Why two halves

Three reasons, all from the design conversations:

1. **Different complexity profiles.** Translation is largely algorithmic
   reshape — flatten paths, group choice variants, split slicing. Validation
   is data-driven and needs the full schema set, terminology server, reference
   resolver, etc. Mixing them produced a bloated, hard-to-port system in the
   prior Clojure implementation.
2. **Snapshot-less validation.** A FHIRSchema is intentionally a fragment of
   information; cross-schema knowledge (base type elements, profile chains,
   slice discriminators that live on parents) is resolved **at validation
   time** through the package manager of the context (`ctx.fcm`, translated by
   `ctx.fhirschema`, §11.2), awaited where the walk needs it. That keeps the
   translator pure and lets the runtime decide caching, lazy fetch, JIT
   compilation, etc.
3. **Portability.** Other-language implementations can reuse the test suite
   for each half independently. A test on the translator does not need a
   validator and vice versa.

### 1.2 What FHIRSchema is *not*

- Not a competing serialization format. Producers should still publish
  `StructureDefinition`. FHIRSchema is the internal IR a validator uses.
- Not a normalised "snapshot". A schema can reference its parent, and we
  resolve that at runtime — not at translate time.
- Not strict JSON Schema. It carries FHIR-specific concepts (slicing,
  `value[x]`, primitive extensions) directly.

---

## 2. Two-phase architecture

```
                  ┌──────────────────────┐
StructureDef ─►   │  translate(sd, ctx?) │   ─► FHIRSchema (one)
                  └──────────────────────┘
                            pure
                            stateless
                            single-input

                  ┌─────────────────────────────────────┐
FHIRSchema[]  ─►  │                                     │
resource      ─►  │ validate(ctx, schemas, data, opts?) │  ─► { valid, issues[] }
ValidateCtx   ─►  │                                     │
                  └─────────────────────────────────────┘
                            single-pass over data
                            cooperative across schemas
                            snapshot-less
```

The validator walks **data**, not schema; the schema's role is to expose
applicable rules at each data node.

---

## 3. Translator: `StructureDefinition` → `FHIRSchema`

Implementation: [src/converter/index.ts](src/converter/index.ts).

### 3.1 Contract

```ts
function translate(sd: StructureDefinition, ctx?: ConversionContext): FHIRSchema
```

- **Stateless.** No I/O, no caches, no peeking at other schemas. The optional
  `ctx` only carries package metadata (`{ package_meta }`) that gets copied
  through to the output header (`translate` in [src/converter/index.ts](src/converter/index.ts)).
- **Single-input.** Consumes one `StructureDefinition`. Inheritance from
  `baseDefinition` is **not** resolved here — it becomes `FHIRSchema.base`
  and is dereferenced by the validator.
- **Differential-only.** Reads `sd.differential.element`; `sd.snapshot` is
  ignored. If the input has no differential, the translator produces an
  empty schema body (header only).

### 3.2 Header mapping

`StructureDefinition` metadata maps to `FHIRSchema` header verbatim:

| StructureDefinition | FHIRSchema | Notes |
|---------------------|------------|-------|
| `name` | `name` | |
| `type` | `type` | |
| `url` | `url` | canonical identifier |
| `version` | `version` | |
| `description` | `description` | |
| `baseDefinition` | `base` | unless `type === 'Element'` (Element is the implicit root) |
| `kind` | `kind` | `resource` \| `complex-type` \| `primitive-type` \| `logical` |
| `derivation` | `derivation` | `specialization` \| `constraint` |
| `abstract` | `abstract` | only if true |
| `context` (an extension definition) | `context: [{ type, expression }]` | STU3 `contextType` + strings are brought to this shape; `*` is `Element`. §5.18 |
| `contextInvariant` | `contextInvariant: [expression]` | |
| the extension `version-specific-use` on the definition | `startFhirVersion`, `endFhirVersion` | on one `context` entry: the same two fields on that entry |
| package fields | passthrough | |

The output also gets a computed `class`:

- `profile` — when `kind === 'resource' && derivation === 'constraint'`
- `extension` — when `type === 'Extension'`
- otherwise — `kind` itself

### 3.3 Algorithm

The translator uses a stack-based walk of the differential element list. For
each element it (a) parses the dotted path into components, (b) compares it
to the previous element's path to emit `enter`/`exit`/`enter-slice`/`exit-slice`
actions, (c) transforms the element body into FHIRSchema fields, and
(d) applies the actions against a value stack whose bottom is the root
schema. After the loop a final "exit to root" closes any open scopes.

The four supporting modules:

- [path-parser.ts](src/converter/path-parser.ts) — parse element paths into
  `PathComponent[]`, enriched with slicing context inherited from previous
  paths
- [action-calculator.ts](src/converter/action-calculator.ts) — diff two paths
  to produce enter/exit actions
- [element-transformer.ts](src/converter/element-transformer.ts) — convert
  one `StructureDefinitionElement` to a `FHIRSchemaElement` body
- [apply-actions.ts](src/converter/apply-actions.ts) — apply actions to
  the stack, build nested structure, attach slices

Pseudocode:

```
function translate(sd):
  schema = header(sd)
  if sd.kind == "primitive-type": return schema   # see §3.5
  stack = [schema]
  prevPath = []
  for element in sd.differential.element where element.path includes "." :
    if isChoice(element):
      queue expanded variants; continue
    path = enrich(prevPath, parse(element.path))
    actions = diff(prevPath, path)
    stack = apply(stack, actions, transform(element))
    prevPath = path
  stack = apply(stack, diff(prevPath, []), {})
  assert stack.length == 1
  return normalize(stack[0])
```

### 3.4 Element-body mapping

| ElementDefinition | FHIRSchemaElement | Notes |
|-------------------|--------------------|-------|
| `type[0].code` | `type` | first-type fast path; multi-type → choice expansion (§3.6) |
| `type[0].code` = `http://hl7.org/fhirpath/System.X` | `type: 'System.X'`, `fhirType?`, `regex?` | a FHIRPath system type — a bare value with no `id` / `extension` — stays the type. `fhirType` is the FHIR type from the `structuredefinition-fhir-type` extension, written only when it is not the obvious one (`Extension.url`: `uri`); `null` when the source has no such extension. The validator checks the value as that FHIR type. [docs/system-types.md](docs/system-types.md) |
| `type[0].profile` (type other than Extension) | `profiles: [{ schema: canonical }, ...]` | profiles of the type the value must conform to (§4.2: a reference to a node of a schema); `type` keeps naming the FHIR type. On a `value[x]` row each profile goes to the variant of its own type. An Extension's profile is its definition and is kept as `url` (§3.8) |
| extension `elementdefinition-profile-element` on an entry of `type[0].profile` (in `_profile`, by position; `valueString` = an element id) | the entry of `profiles` gets `path` — the element id without its first segment: `Composition.section:codeA` → `{ schema: <profile>, path: 'section:codeA' }`; an empty id — no `path` | the value is built like that ONE element of the profile — how a backbone element is profiled (a library of sections). The reverse writes `_profile` back, `<type>.<path>`: `<type>` is the code of that type entry (`Reference.identifier`), and for `BackboneElement` / `Element`, which have no profile of their own, the type of the schema being written (§5.3) |
| `min > 0` | parent's `required[]` adds name | required is hoisted to parent (JSON-schema style); any min, not only 1 — an array with `min: 2` is both `required` and `min: 2` |
| `max === '*'` or `max > 1` | `array: true` | scalar otherwise |
| `min > 0 && array` | `min: N` | array-cardinality |
| `max !== '*' && array` | `max: N` | array-cardinality |
| `max === '1'` on a profile row (`derivation: constraint`) | `max: 1` | the element may be an array in the base: a narrowing the validator must see. Base definitions stay sparse (no `max` on a scalar) |
| `type[0].targetProfile` | `refers: [{ profile: canonical, mustSupport? }, ...]` | Reference targets, in the order of the source, repeats removed. The order means nothing to the validator (a target is in the list or not). `mustSupport` of a target is its `type-must-support` mark in `_targetProfile`: `true`, `false`, or absent ([docs/type-entries.md](docs/type-entries.md)) |
| extension `elementdefinition-type-must-support` on a type entry | `typeMustSupport: true \| false` | on the element; for a `value[x]` — on the variant of that type. Not `mustSupport`: that one is the flag of a row |
| `pattern[X]` | `pattern: { type: 'X', value }` | type prefix dropped |
| `fixed[X]` | `fixed: { type: 'X', value }` | kept apart from `pattern`; comes back as `fixed[X]` |
| `binding` | `binding: { strength, valueSet?, description?, bindingName?, isCommonBinding?, additional?, extension? }` | the whole binding, in both modes, in the R6 shape whatever the FHIR version of the source: every further value set is an entry of `additional` — R4 `maxValueSet` is `{ purpose: 'maximum' }`, `minValueSet` is `{ purpose: 'minimum' }`, the tools `additional-binding` extension is an entry with the same fields. Any other extension stays under `extension` (`src/converter/binding.ts`). A profile may state the strength alone, leaving the value set to its base (§5.9). In a merge the profile's binding replaces the base's, except that a missing value set and the `additional` entries of the base are inherited — an entry is overridden by one with the same `key`, never withdrawn |
| `constraint[]` | `constraint: { [key]: {expression, human, severity} }` | xpath dropped |
| `contentReference: "#X.y"`, `"url#X.y"` | `elementReference: { schema: url, path: 'y' }` | the url named before `#`; for the local form — the definition of the type, also in a profile (§3.9) |
| extension `contentReferenceProfile` on a row, value `url#X.y` | `elementReference: { profile: { schema: url, path: 'y' } }` | inside `elementReference`, next to what `contentReference` gives — usually in another schema (§3.9); the validator holds the element to that element of that profile as well (§5.15) |
| extension `minLength` on a row (`valueInteger`) | `minLength: n` | next to `maxLength`, which is a field of ElementDefinition; the reverse writes the extension back (§5.11) |
| `mustHaveValue`, `valueAlternatives` — fields of the row in R5; before R5 the cross-version extensions `…/5.0/StructureDefinition/extension-ElementDefinition.mustHaveValue` (`valueBoolean`) and `….valueAlternatives` (`valueCanonical`, one per alternative) | `mustHaveValue: true`, `valueAlternatives: [url, …]` | one shape for every version; in an R5 definition the extensions are not read; the reverse writes fields for R5 and later, extensions otherwise (§7) |
| `mustSupport`, `isModifier`, `isSummary` | passthrough | |

### 3.5 Primitives

`StructureDefinition`s with `kind: "primitive-type"` are translated to a
**header-only** schema (no elements, no body). The one row of the definition,
`<type>.value`, is kept under `value` at the top of the schema — its system type,
its regex, its limits — so that the definition can be written back; the
validator does not read it ([docs/system-types.md](docs/system-types.md)).
FHIR primitive semantics are **hard-coded** in the validator (§5). Rationale
from the design conversations:

- The set of FHIR primitives is closed (the spec controls it).
- Their lexical rules are simple and faster as hand-written checks than as
  generic regex-driven schema rules.
- FHIR's own regex definitions are inconsistent across versions and often
  wrong; we deliberately do not honour them.

The translator may **warn** if it encounters a `kind: primitive-type` SD for
a primitive that is not in our hardcoded set (it is then unknown to the
validator). User-defined primitives are not supported.

### 3.6 Choice elements (`value[x]`)

When an element ends in `[x]` (FHIR polymorphic field), the translator:

1. Expands it into one element per type, suffix lowercase-capitalised:
   `value[x]` with types `[string, integer]` → `valueString`, `valueInteger`.
2. Adds a parent **virtual** element `value` carrying `choices: ["valueString","valueInteger"]`.
3. Each variant element carries `choiceOf: "value"`.

The validator (§9) enforces that at most one variant is present and that the
variant key is in `choices`.

Two details of the expansion:

- A `binding` on the `value[x]` row goes onto the variants a binding can apply to
  (`code`, `Coding`, `CodeableConcept`, `CodeableReference`, `Quantity` and its
  specializations, `string`, `uri`); the declaration itself carries none.
- A `value[x]` row with `max = 0` and no type list (a complex extension prohibiting its
  own value) becomes a declaration that allows no variant: `value: { choices: [] }`.
- A type of the `value[x]` marked with `type-must-support` gives `typeMustSupport` on the
  variant of that type. `mustSupport` of the `value[x]` row is still copied to every
  variant: the two are different statements ([docs/type-entries.md](docs/type-entries.md)).

### 3.7 Slicing

Slicing on an array element is normalised into a structured `slicing` block
on that element. See §10.

Two pieces are written in separate rows and may be in separate definitions: the
`slicing` row (discriminator, rules) and the slice rows.

- A `slicing` row is kept even when no slice follows in the same differential
  — a profile of this one may add the slices. Not on an extension slot: its
  slices are recognised by url whatever the block says.
- A slice row may come with no row for the element it slices
  (`Patient.extension:race` with no `Patient.extension` row before it). What
  the row states — cardinality, type, url, pattern, flags — is about the slice
  and goes into the slice only. The element gets an entry with its place among
  the rows and nothing else; a slice row with `min: 1` still puts the element
  into `required`.
- A child row that repeats the name of the slice it is in
  (`path: …telecom.system, sliceName: phone` under `telecom:phone`) is a plain
  child of that slice. A real nested slice of the same name is told apart by
  its element id, which ends in `:<sliceName>`.
- A slice's `match` is computed from the discriminator and the fixed / pattern
  values the slice states. When the `slicing` row is in a base definition the
  translator cannot do that and writes `match: {}`; it is completed along the
  base chain (§5.9).

### 3.8 Extensions

`extension` and `modifierExtension` are sliced by `url` and by nothing else — FHIR says so
("extensions are always sliced by the url element", profiling). So a schema writes the
slices of these two elements in a form of their own: a map `slices` under the element,
keyed by the slice name, where each entry is an ordinary element and `url` is one of its
fields.

```yaml
# us-core-patient (US Core 6.1.0), as translate() writes it
elements:
  extension:
    slices:
      race:
        url: http://hl7.org/fhir/us/core/StructureDefinition/us-core-race
        max: 1                 # stated by the profile: one at most
      ethnicity:
        url: http://hl7.org/fhir/us/core/StructureDefinition/us-core-ethnicity
        max: 1
      tribalAffiliation:
        url: http://hl7.org/fhir/us/core/StructureDefinition/us-core-tribal-affiliation
        array: true            # max *
      birthsex:
        url: http://hl7.org/fhir/us/core/StructureDefinition/us-core-birthsex
        max: 1
      sex:
        url: http://hl7.org/fhir/us/core/StructureDefinition/us-core-sex
        max: 1
      genderIdentity:
        url: http://hl7.org/fhir/us/core/StructureDefinition/us-core-genderIdentity
        array: true
```

The other fields, when a profile states them:

```yaml
elements:
  extension:
    min: 1                     # the element itself: at least one extension
    rules: closed              # open when absent; a layer may only close
    required: [race]           # slices with min ≥ 1
    excluded: [legacy]         # slices with max 0
    slices:
      race:
        url: http://hl7.org/fhir/us/core/StructureDefinition/us-core-race
        min: 2                 # only 2 or more: min 1 is `required`
        array: true
        max: 3                 # max 2..n is `array` + `max`
        mustSupport: true      # true only: false is the default
  modifierExtension:
    slices: {}                 # the same form, a map of its own
```

`min` and `max` of the element itself (`Patient.extension 1..*`) say how many extensions
there are at all, as on any element. A slice states `min` only when it is 2 or more —
`min 1` is `required`. `max` of a slice is written as the profile states it: `max 1` stays
`max: 1` (a slice of an array is open-ended unless it says so), `max *` is `array: true`,
`max 2..n` is both.

In the definition of a complex extension the nested extensions are written the same way;
their `url` is the short name:

```yaml
# us-core-race (US Core 6.1.0), as translate() writes it — `short` left out
url: http://hl7.org/fhir/us/core/StructureDefinition/us-core-race
required: [extension, url]
elements:
  extension:
    min: 1
    rules: open                # stated in the source, kept
    required: [text]
    slices:
      ombCategory:
        url: ombCategory
        array: true
        max: 5
        mustSupport: true
        required: [value]
        elements:
          value: { choices: [valueCoding], max: 1 }
          valueCoding:
            type: Coding
            choiceOf: value
            max: 1
            binding:
              strength: required
              valueSet: http://hl7.org/fhir/us/core/ValueSet/omb-race-category
      detailed:
        url: detailed
        array: true
        required: [value]
        elements:
          value: { choices: [valueCoding], max: 1 }
          valueCoding:
            type: Coding
            choiceOf: value
            max: 1
            binding:
              strength: required
              valueSet: http://hl7.org/fhir/us/core/ValueSet/detailed-race
      text:
        url: text
        max: 1
        mustSupport: true
        required: [value]
        elements:
          value: { choices: [valueString], max: 1 }
          valueString: { type: string, choiceOf: value, max: 1 }
```

Not written any more: `slicing.discriminator` (it is always `value` on `url`), `match`,
the `schema` wrapper of a slice, `type: Extension` of a slice, the `url` row with a
relative `fixedUri` inside a nested extension. There is no `extensions` map next to
`elements`.

The `url` row of a nested extension gives its `fixedUri` to the field `url` only when the
value is relative (`ombCategory`). What else the row states (`mustSupport`) stays under
`elements.url` and comes back on the row. An absolute `fixedUri` is a url like any other,
and the row is kept as written: it goes back as the row, not as a profile of the type.
A `patternUri` on the row is always a row, relative or absolute: it stays
`elements.url.pattern`, the slice gets no `url` field, and the reverse writes the row
back as `patternUri` — without a profile and without a `fixedUri` next to it. The
validator matches such a slice by the value of the row, `fixed` or `pattern`.

The slicing form stays where FHIR slices `extension` by more than the url — `ordered:
true`, a discriminator other than `value` on `url`: the element then keeps an ordinary
`slicing` (0 such elements in the 35 packages of the fixtures).

**Layers** merge by the slice name (§3.11): a profile that restates a slice by name only
gets `url` from its base; `required` and `excluded` are unions; `rules` can only close; a
layer's `max: 1` takes away `array` of the base. When one layer has `slices` and the other
an ordinary `slicing` of the same element, the `slices` side is turned into slicing by
`url` first and the two merge as slicing: the `ordered` / `rules` of one and the url, the
profile and the cardinality of the other all survive (found in review: before, the
`slicing` side was dropped).

A slice whose `url` is not found anywhere in the chain is an error of the profile, not of
the data: `fs1106`, rule `extension-slice` (address — the schema, the path of the element,
the slice name as key), skipped by default (it is then in `notChecked`); `settings` can
turn it on and set its level. It is reported once per slice in a validation, also when
the array is not in the data at all (a required slice of an absent `extension`).

**Matching.** An extension in the data belongs to the slice whose `url` equals its `url`,
the version of a canonical (`…|1.2`) left out on both sides. One url under two names
(`publishablevalueset` R5: `composeCreatedBy` and `composeCreationDate` → the same url)
puts the extension in both. A nested extension with a relative `url` that no slice of
the definition around it names is `fs1107` whatever `rules` say — as Java ("Sub-extension
url 'c' is not defined by the Extension …"); one with an absolute `url` is checked by its
own definition (§5.18). Absolute is one test everywhere (`isAbsoluteUri`: validator,
converter and FSH compiler; none of them looks for a `:`, a `://` or a `/` of its own) — a
scheme in any case (RFC 3986), `:`, and something after it (`http://…`,
`HTTPS://…`, `urn:uuid:…`, `urn:oid:…`), as for
`fullUrl` (fs1003): an extension named by a `urn:` url has its definition looked up, and
its relative parts are judged by it, as an `http://` one. "Around" is an Extension only: a resource or a datatype that has
a field `url` of its own (`ValueSet.url`, `Endpoint.address`) defines no sub-extensions,
and a relative url in its `extension` is not `fs1107`. A relative url outside any
complex extension is not judged by this rule either.

**The reverse** writes the element row with `slicing: { discriminator: [{ type: value,
path: url }], rules }`, then one row per slice, in the order of `index`:

- `X.extension:<name>` — `min` only when `required` or `min` says so, `max` only when
  `excluded`, `max` or `array` says so;
- an absolute `url` → `type: [{ code: Extension, profile: [<url>] }]`;
- a relative `url` (a nested extension) → `type: [{ code: Extension }]` and the row
  `X.extension:<name>.url` with `type: uri` and `fixedUri: <url>`;
- no `url` (a slice restated by name) → a row without `type`.

```yaml
# us-core-race back to rows (differential, abridged; what toStructureDefinition() writes)
- id: Extension.extension
  slicing: { discriminator: [{ type: value, path: url }], rules: open }
  min: 0                       # the source says 1 — lost on the way back, as before
  max: "*"
  type: [{ code: Extension }]
- id: Extension.extension:ombCategory
  min: 0
  max: "5"
  mustSupport: true
  type: [{ code: Extension }]
- id: Extension.extension:ombCategory.url
  type: [{ code: uri }]
  fixedUri: ombCategory
```

**What does not come back** — values the form does not keep because they are the
defaults: an explicit `min: 0` of a slice, `mustSupport: false`, `ordered: false` of the
slicing, and `type` on the rows of a nested slice where the source left it out. No row is
lost and none is added. The roundtrip of the six measured packages, the field distance
before → after: R4 core 703 → 716, US Core 8.0.0-ballot 183 → 213, US Core 6.1.0
118 → 137, mCODE 4.0.0 249 → 284, HRex 123 → 125, CDex 54 → 56 (test/integration/baselines).

**Compared with the Java validator** (7.0.10): a nested extension with a relative `url`
that its definition does not name — the same finding ("Sub-extension url 'c' is not
defined by the Extension …") with `rules: open` and `rules: closed`, on own resources and
on `patient-extension-complex-bad2` of the official suite. The 583 published examples
give the same findings as with the old form.

The validator turns `slices` into ordinary slicing by `url` (§10) and walks as for any
other slicing.

The definition of an extension keeps where it may be used — `context`,
`contextInvariant`, the FHIR versions it is for — in the header (§3.2); the validator
checks an extension against them (§5.18).

### 3.9 Content references

`contentReference: "#Bundle.link"` becomes
`elementReference: { schema: 'http://hl7.org/fhir/StructureDefinition/Bundle', path: 'link' }`:
a reference to a node of a schema (§4.2) — the definition, and the element in it.

| Written as | In | The address |
|---|---|---|
| `url#X.y` (R4B and later, logical models) | anything | `url`, as written |
| `#X.y` | the definition of a type | that definition |
| `#X.y` | a profile | the definition of the type: `type` when it is a canonical, else `http://hl7.org/fhir/StructureDefinition/<type>` |

A profile that restates such a row does not become the target itself. The nested element
holds what the **type** says; what the profile puts on the outer element stays on the
outer element (§5.15).

A profile that does want its rules on the nested element says so with the extension
`http://hl7.org/fhir/StructureDefinition/contentReferenceProfile` on the row, value
`<profile url>#<element id>`. It becomes `elementReference.profile`:

```yaml
# the type (core Questionnaire)          # the profile — states only its own part
item:                                     item:
  elements:                                 required: [text]
    item:                                   elements:
      elementReference:                       item:
        schema: …/Questionnaire                 elementReference:
        path: item                                profile: { schema: …/my-q, path: item }
```

The two parts are one idea — what the element is made of, and what it is held to as
well — so they are one field. Each layer writes its own part, and the merge of the layers
puts them together key by key (§3.11). The extension may be on an element only once, so
there is one `profile`.

A value that is not `<url>#<element id>` (no `#`, nothing on one side of it) is kept as
`{ schema: <the value as written> }`: no schema has that url, so the validator reports
the profile as not found (`fs703`); the converter does not refuse the profile.
`valueUri`, `valueCanonical` and `valueString` are read.

The reverse writes `contentReference: "#<type>.<path>"` from `schema` and `path`, and
the extension, `valueUri: "<schema>#<type>.<path>"`, from `profile`. `<type>` is the type
of the schema being written: the converter looks into no other schema. A row in FHIR
cannot have both `type` and `contentReference`, so `elementReference` and `type` never
meet on one element.

The validator resolves at validation time: the element takes the content of the target
and keeps its own cardinality and invariants (§5.15).

### 3.10 What the translator does NOT do

- ❌ Resolve `baseDefinition` (kept as `base`).
- ❌ Resolve type references (kept as `type` string).
- ❌ Build a snapshot.
- ❌ Validate the FHIRPath in `constraint[].expression`.
- ❌ Validate `valueSet` URLs in `binding`.
- ❌ Honour primitive-type `StructureDefinition`s.
- ❌ Detect cycles or contradictions across multiple SDs.

These are all validator-time concerns (or out of scope entirely).

### 3.11 Beside the translator: reverse, merge, snapshot

Three functions work on the translator's output. None of them is used by `translate` or
by `validate`, so the two properties above (a stateless translator, a snapshot-less
validator) hold. Each has its own reference; this section only says what exists.

| function | what it does | reference |
| --- | --- | --- |
| `toStructureDefinition(schema, options?)` | FHIRSchema → `StructureDefinition` with a differential. A profile row gets back only the cardinality the profile stated; `completeCardinality` writes `min` and `max` on every row. `fhirVersion` says which FHIR version to write: the schema is one for all versions, an ElementDefinition is not (additional bindings are a native field from R5 on, extensions before; default — the R4 way). Nothing is decided by name: what a row repeats from its `value[x]` row or its type is inherited by comparing with it, not by an invariant key or a text | [docs/reverse-converter-corner-cases.md](docs/reverse-converter-corner-cases.md) |
| `mergeFHIRSchema`, `mergeFHIRSchemaChain`, `resolveFHIRSchemaChain`, `snapshotSchema(schema, { resolve })` | a schema merged with its base chain: every element of the chain with the profile's constraints on top. A pure merge — types stay references | [docs/snapshoting.md](docs/snapshoting.md) |
| `generateSnapshot(sd, { resolver })` | `StructureDefinition.snapshot` from differentials: translate the chain, merge, reverse, expand data types. Never reads the input's own `snapshot` | [docs/snapshoting.md](docs/snapshoting.md) |

`SD → FHIRSchema → SD` is not lossless. `translate(sd, { mode })` has two modes: `minimal`
(the default) carries what a validator needs, plus `short` and the whole binding; `all` is
meant to carry everything, and is being filled in field by field — today it adds
`definition` and `comment` as fields and keeps the other documentation fields under
`fhir`. Still dropped in both modes: `constraint.xpath`, extensions inside `type`, most of
what the root row says (docs/converter-status.md §16).
How close the roundtrip and the generated snapshots are to the published ones is measured,
not estimated: [docs/converter-status.md](docs/converter-status.md).

`CONVERTER_VERSION` ([src/converter/index.ts](src/converter/index.ts)) is the version of
`translate()` output. It is bumped by hand with every change of that output; whatever
caches the output (the test fixtures, §16.2a) is rebuilt when it differs.

---

## 4. FHIRSchema (the IR)

This section is descriptive. Authoritative TypeScript shape:
[src/converter/types.ts](src/converter/types.ts).

### 4.1 Top-level

```ts
interface FHIRSchema {
  // identification
  url: string
  version?: string
  name: string
  type: string

  // kind / classification
  kind: 'resource' | 'complex-type' | 'primitive-type' | 'logical'
  derivation?: 'specialization' | 'constraint'
  base?: string                   // canonical of parent schema
  abstract?: boolean
  class: 'resource' | 'complex-type' | 'primitive-type'
       | 'logical' | 'profile' | 'extension'

  // body
  elements?: Record<string, FHIRSchemaElement>
  required?: string[]
  excluded?: string[]
  constraint?: Record<string, Constraint>

  // what the root row (`Patient`, `Extension`) says about the type itself — the top of
  // a schema is its root node. Only what the row states; absent = as the base says.
  repeats?: boolean               // root max: false = `..1`, may be used once; true = `..*`
  mandatory?: boolean             // root min: true = `1..`, where used it must be present
  isModifier?: boolean            // a modifier extension
  isModifierReason?: string
  mustSupport?: boolean
  binding?: Binding               // `Age` binds its units here
  short?: string
  definition?: string             // mode `all`
  comment?: string                // mode `all`

  // package metadata (translator passthrough)
  description?: string
  package_name?: string
  package_version?: string
  package_id?: string
  package_meta?: PackageMeta
}
```

The shape mirrors how the validator iterates over data: an object node has
named children under `elements`, a required set listed at the parent level,
constraints at the parent level too.

### 4.2 Element

```ts
interface FHIRSchemaElement {
  // type
  type?: string                   // FHIR type name; resolved at runtime
  profiles?: ElementRef[]         // profiles of that type the value must conform to
  typeMustSupport?: boolean       // the type-must-support mark of the type entry (docs/type-entries.md)
  array?: boolean

  // cardinality
  min?: number
  max?: number                    // also 1 on a profile row that narrows an inherited array

  // translator bookkeeping
  index?: number                  // position of the element's row in the differential

  // nesting
  elements?: Record<string, FHIRSchemaElement>
  required?: string[]
  excluded?: string[]
  // on `extension` / `modifierExtension` only (§3.8)
  slices?: Record<string, FHIRSchemaElement>   // by slice name; each entry has `url`
  rules?: 'closed' | 'openAtEnd'

  // references
  refers?: { profile: string; mustSupport?: boolean }[]  // Reference targets, in the order of the source
  elementReference?: {            // made like another element (FHIR contentReference)
    schema?: string; path?: string  // that element
    profile?: ElementRef            // and held to this one as well (contentReferenceProfile)
  }
  minLength?: number              // least number of characters of a primitive value (§5.11)
  mustHaveValue?: boolean         // a primitive element has to have a value (§7)
  valueAlternatives?: string[]    // …or, without one, one of these extensions (§7)

  // polymorphism
  choiceOf?: string               // 'value' for valueString
  choices?: string[]              // ['valueString','valueInteger']; [] = no variant allowed

  // patterns and bindings
  pattern?: { type: string; value: unknown }   // pattern[X]: deep-partial match
  fixed?: { type: string; value: unknown }     // fixed[X]: exact match
  binding?: { strength: 'required'|'extensible'|'preferred'|'example'
              valueSet?: string; description?: string; bindingName?: string
              isCommonBinding?: boolean
              // further value sets, R6 shape for every FHIR version
              additional?: { key?: string; purpose: string; valueSet: string
                             documentation?: string; shortDoco?: string
                             usage?: object[]; any?: boolean }[]
              extension?: object[] }     // extensions with no field of their own

  // documentation: `short` always, the rest in mode `all`
  short?: string
  definition?: string
  comment?: string

  // constraints
  constraint?: Record<string, { expression: string; human: string;
                                severity: 'error'|'warning' }>

  // slicing (on array elements)
  slicing?: Slicing

  // extension definition fields
  url?: string                    // for extension definitions

  // FHIR flags
  mustSupport?: boolean
  isModifier?: boolean
  isModifierReason?: string
  isSummary?: boolean
}

// A reference to a node of a schema.
interface ElementRef {
  schema: string                  // canonical, as written: may pin a version (`url|1.0.0`)
  path?: string                   // the element in it; none — the schema as a whole
}
```

**A reference to a node of a schema** is one shape wherever it is used —
`elementReference`, its `profile`, an entry of `profiles` — and it is the shape of the
address of a rule (§5.7): `schema` and `path`. `path` is the place inside the schema,
names of elements joined by `.`, a slice by `:` — `section:codeA.code`. It is the id of
the FHIR element without its first segment: `Composition.section:codeA` →
`section:codeA`. A path through a choice keeps `[x]` as written (`value[x].system`) and
is not followed by the validator.

### 4.3 Slicing block

```ts
interface Slicing {
  discriminator?: { type: 'value'|'pattern'|'type'|'profile'|'exists'
                    path: string }[]
  rules?: 'open' | 'closed' | 'openAtEnd'
  ordered?: boolean
  slices: Record<string, {
    match?: unknown               // deep-partial pattern (or { type }, { profile })
    schema?: FHIRSchemaElement    // overlay applied to items in this slice
    min?: number
    max?: number
  }>
}
```

Match semantics in §10.

### 4.4 Why this shape (vs alternatives)

- **Shape isomorphic to data.** A FHIR JSON resource is an object with named
  keys; a FHIRSchema's `elements` is a map by the same keys. The validator
  walks them together with no shape transform.
- **`required` hoisted to parent.** Same trick JSON Schema uses. The decision
  about whether a key is required belongs to the **container** scope, not to
  each element rule. Mirroring data shape requires this hoist.
- **`array` is a leaf flag.** Arrays multiply rules but don't reshape the
  scope — array-cardinality rules live on the element itself, item-rules on
  the element after stripping `array`.
- **`pattern.value` carries its own `type`.** Necessary because the original
  `pattern[X]` carries type in the key suffix; once we drop the suffix we have
  to record the type explicitly.

---

## 5. Validator: data-driven, single-pass

Implementation: [src/validator/](src/validator/). `index.ts` is the entry — what the package
gives of the validator — and lists the files beside it by what they check (`walk.ts`,
`slicing.ts`, `references.ts`, …).

### 5.1 Contract

Every public function takes one context first — what is long-lived and shared — and then
only the data of the call:

```ts
const ctx = createContext({
  fcm,                         // the package manager: every definition comes from it (§11.2)
  cache?,                      // the cache of the context (createCache()); default — one of its own
  fileCache?,                  // translated schemas in files too: { dir, namespace }
  fhirpath?,                   // an engine of your own, or false; default — ours, over ctx.fhirschema
  terminology?,                // answers the terminology checks of resolveDeferred
  references?,                 // answers the reference checks of resolveDeferred
  resolveReference?,           // what resolve() in an invariant finds beyond the resource
  onTrace?,                    // where trace() of an invariant goes; default — nowhere
  settings?,                   // switches, §5.7
});

async function validate(
  ctx: Context,
  resource: unknown,
  options?: { profiles?: string[]; now?: Date; strict?: boolean },
): Promise<ValidationResult>

async function resolveDeferred(ctx: Context, result: ValidationResult): Promise<ValidationResult>
```

`Context`:

```ts
interface Context {
  fcm: PackageManager;                          // resolveEntry + read(entry), e.g. fcm's CanonicalManager
  fhirschema: { resolve: DefinitionResolver };  // a StructureDefinition of fcm → a schema, cached;
                                                // asked by a url, url|version or a type name
  cache: Cache;                                 // @atomic-ehr/core/runtime: what can be computed again
  fhirpath?: FHIRPathEvaluator | false;
  terminology?: TerminologyEvaluator;
  references?: ReferenceResolver;
  resolveReference?: ResolveReference;
  onTrace?: FHIRPathTrace;
  settings: ValidateSettings;
}
```

There is no second way in: the validator reads no schema it is handed, only what `ctx.fcm`
answers, translated by `ctx.fhirschema` (§11.2). `createContext` takes the fields listed above
and `translations` (a cache shared by contexts over the same packages; default — `cache`); any other field is an
error that names it, and `fhirschema` is never taken from the caller. The package exports no
other source of schemas (`createRegistry`, `fromSchemas`, `firstOf`, the caches are internal). Tests do the same — their
StructureDefinitions live in a package manager in memory (fcm `createMemoryManager`). The
context does not change while a validation runs; what belongs to one call (its findings,
the questions it asked) lives in that call, so validations on one context may run at once.

Nothing is kept by a module. What a validation finds out about the data — which values a
binding judges, the entries of a Bundle by `fullUrl`, what a link in a narrative can point
to, the node a rule address was taken from — is the state of that validation and is gone
with it: the same object validated again, with other settings or changed in between, is
read again. What is computed from a schema node and is the same for every validation (an
element without its place, the limits written on it, extension slices as slicing) is kept
by the context, in `ctx.cache` (namespace `fhirschema.derived`), and taken once before the
walk — the walk itself does not ask the cache. `ctx.cache.clear()` drops it.

The definitions are kept there too: the answers of `ctx.fhirschema.resolve` by the question
(`fhirschema.schemas`) and the translations by the definition (`fhirschema.translations`).
Every key carries `ctx.fcm.revision()` — a number the manager changes when its answers may
have changed (a package added, replaced, fetched); a manager that never changes has no
`revision` and counts as 0. So a context over a manager that loads packages as it goes never
answers with what it translated before the load. The revision is read before the manager is
asked, and an answer is kept only when the manager still says that revision once the answer
is there: one the manager changed under — a package fetched to give it, a package replaced
meanwhile — is given to who asked and not kept. The files of `fileCache` are of one set of
packages, the one `namespace` names: once the revision moves they are neither read nor
written.

A trial walk — a candidate of a list of profiles, a resource tried against the profile of a
slice — keeps what it learns about the values to itself (the values a binding judged, the
nodes of each value): a candidate that does not fit leaves nothing behind. And one definition
is one object for the whole validation: the answers of a call are joined by the definition
they are (package, url, version), whatever the cache evicted between two questions.

The compiled settings and the default FHIRPath engine are built for each validation and kept
nowhere. Both are cheap (about 15 µs each; a validation of a US Core example takes about
1.5 ms), and both hold the resolve of the validation that built them: kept, they would hand a
failure of one validation to the next, or answer for settings that are gone. Which schemas
have had their `replace` addresses checked is the state of the validation too, and a schema
is marked when its check has passed, not before.

**One context for several libraries.** `createContext` is the short way. An application that
shares a context between libraries builds it with `system()` of `@atomic-ehr/core/runtime`
(re-exported), and fhirschema adds its ports as steps (`src/validator/system.ts`):

```ts
const { ctx } = await system()
  .use(() => ({ cache: createCache() }))
  .use(() => ({ fcm }))            // any Canonicals — resolveEntry, read, revision?; fcm's own step
                                   // is provideCanonicals(config) with closeCanonicals (fcm 0.1.2)
  .use(provideSchemas())           // { fhirschema } — needs fcm, cache
  .use(provideTerminology({ servers }))  // { terminology } — optional; needs cache
  .use(provideFhirpath())          // { fhirpath }   — needs fhirschema (reads fcm.revision when there)
  .use(provideValidator())         // { validator }  — needs fcm, fhirschema, cache; reads fhirpath, terminology
  .start();
await ctx.validator.validate(resource, { profiles });
```

- The ports are the ports of the core (`Canonicals`, `Schemas`, `FHIRPath`, `Terminology`,
  `Validator`): a library names the slice of the context it needs in the type of its first
  argument, so fcm, fhirpath and fhirschema depend on the core, not on each other. The order
  of the steps is checked by the compiler (`test/types/system.types.ts`, part of
  `bun run typecheck`).
- `provideSchemas` and `createContext` build the schemas in one place (`schemasOver`):
  the same caches, the same keys, the same revision rule.
- `provideTerminology(options)` is `createTerminology` (§5.20) over `ctx.cache`: the answers
  it keeps in memory are in the cache of the context. It takes no `cache` of its own — the
  option is an error, not dropped. Any other `Terminology` may stand in its place.
- `provideFhirpath` builds the default engine once. Its own type model is of one revision of
  `ctx.fcm` and is built again when the revision moves. Called by the validator it gets
  `call.schemas` — the lookup of that validation — and types the value by it, with a model
  that lives as long as that validation: a failure of the definitions inside the engine is
  the failure of that validation, not something the engine keeps.
- `provideValidator` is `validate` + `resolveDeferred` in one call over a `Context` made of
  the ports given before it — so it is the last step, and its answer is final when the engines are
  there (a binding stays deferred when the context has no terminology, a reference when it
  has no `references`). `fhirpath: false` switches invariants
  off whatever engine the context has. The compiler checks the ports a step needs, not the
  ones it would use if they were there: an engine or a terminology given after the
  validator is not seen, without an error. `onTrace` given to the validator while the
  context has an engine is an error — the sink belongs to the step that builds the engine.
- A port is called as a method — `ctx.fhirschema.resolve(ref, options)`, never the function
  taken off the object: a port given by an application may read `this`.
- The context a system builds is a `Context`: `validate(ctx, …)` takes it as it is.
- Not there, on purpose: steps that create the package manager or the terminology (the
  application's choices, one call each), and a mode where fcm validates what it loads.

`validate` is async end to end: the walk awaits definitions, the FHIRPath engine, the
terminology check and the reference resolver, so each of them may do I/O. Issues are
emitted in walk order (a node, then its children), not in the order the awaited calls
happen to complete.

`options.profiles` are canonical urls (`url` or `url|version`) the resource is validated
against, on top of what it declares in `meta.profile`.

- `strict: false` (default) — unresolved `data.resourceType` or
  `data.meta.profile[]` entries fall back silently to whatever is in the
  SchemaSet. Matches reference validators' permissive default. With nothing in
  the SchemaSet the result is `{ valid: true, issues: [] }`: an unknown
  `resourceType` and no schemas passed means nothing was checked.
- `strict: true` — both emit `fs701` profile-not-found. Use in pipelines
  that demand declared profiles to be loaded.
- A `meta.profile` entry that pins a version while another version is loaded
  is `fs701` in both modes (below).
- An unresolved `base` of a schema that *is* in the set emits `fs701` in both
  modes.

**A canonical may pin a version** (`url|version`): in `meta.profile`, in `base`,
in `profiles` of an element, in `profiles` of `validate`. Every lookup of a schema
goes through one rule, whatever the package manager is keyed by:

1. `ctx.fhirschema` is asked once, for the reference as written. It is not asked
   again for the url alone: what the url alone answers is another definition.
2. The answer is taken when the version it is of is the one pinned. The version
   of a definition is its own `version`, else the version of its package (the
   rule of fcm); a definition with neither is of no version and answers only a
   reference without one. A schema of another version, or of none, is not the
   one that was asked for — whoever answered with it — and is never used in its
   place.

The url alone is asked in one case only — to say, in the error, what is loaded
instead (`got` below). That answer is never checked by.

**A pinned version that is not loaded is an error everywhere**, with or without
`strict`:

| where the version is pinned | result |
|---|---|
| `meta.profile`, `profiles` of `validate`, `base`, `profiles` of an element | `fs701` error; `got` names what is loaded — the url with the version that definition is of (`expected: '…/p\|1.0.0'`, `got: '…/p\|2.0.0'`), the url alone when it is of none |
| a reference target (`refers`, §5.10) | the target is not found: `fs1006` when the list cannot be judged without it |
| the converter: `baseDefinition` in `generateSnapshot`, `base` in `resolveFHIRSchemaChain` / `snapshotSchema` | throws, naming the version the resolver has — or that what it has states no version |

A url that is not loaded in any version is treated as before: a profile from
`meta.profile` is reported only with `strict`, a profile of an element type is
a warning.

An empty version (`url|`) pins nothing. Without a version the registry decides.
The address of the rule keeps the reference as written, so one pinned
reference can be switched off: `skip: [{ rule: 'profile', key: '…/p|1.0.0' }]`.

`Extension.url` is a uri, not a canonical: a `|version` is not read out of it. Which
version of the definition an extension in the data means is said by the profile, when it
says so: the slice the item is in names the extension as `url|version` (`type.profile`),
and then that version is asked for — a version that is not loaded is `fs701` at the
extension, not the version the url alone answers. Profiles that do not derive from one
another may pin different versions: every version so pinned is asked for and applied, in
any order of the profiles. A finding that two of those versions make in the same words (the
same contexts for this place) is said once; findings that differ are each said. Without a
pinned slice the manifest (`settings.versions`) may say; without either the url is asked as
it is.

Two versions of one url are two definitions everywhere a definition is remembered during a
validation: a profile whose base is another version of its own url (`P|2.0.0` over
`P|1.0.0`) has that base applied, whether a resource conforms to a profile (slices by
the profile of a reference target) is known per definition, not per url, and a slice stated
again is a further statement of the first only when its schema derives from that schema —
two versions of one url do not derive from one another unless `base` says so.

**A reference without a version** first gets the version the manifest names —
`settings.versions`, a list of `url|version` — and from there on is a pinned
reference: the version not loaded is the same `fs701`. A type name is pinned
through `http://hl7.org/fhir/StructureDefinition/<name>`; an extension url is
pinned too, and a `binding.valueSet` goes to the terminology engine with that
version.

A url that is not in the manifest is the registry's to answer. The validator
passes the schema the reference is written in as the second argument —
`resolve(ref, from)` over what the source gave — for `base`, the `type` and `profiles` of an element,
a reference target and `elementReference`; a reference written in data
(`resourceType`, `meta.profile`) has no `from`. Every node of the SchemaSet
keeps that schema as `owner`. `createRegistry` uses it for the FHIR R6 rule:
the latest version in the package of `from` and its dependencies, then the
latest of everything loaded (`fallback: false` turns that last step off for a
reference of a package). A registry that ignores `from` answers as before. The
converter passes `from` too (`snapshotSchema`, `generateSnapshot`).
docs/canonical-versions.md.
- `ctx.fhirpath?: FHIRPathEvaluator | false` — the FHIRPath engine for
  `constraint.expression` evaluation.
  - **omitted** — the default engine, `@atomic-ehr/fhirpath`
    ([src/validator/fhirpath-atomic.ts](src/validator/fhirpath-atomic.ts)).
    Its type model is the schemas the walk uses (what `ctx.fhirschema` answered) — so
    `is(Composition)`, `ofType(canonical)` and `children()` need no package
    download. The engine is built for each validation (below); the package is
    imported lazily.
  - **an evaluator** — any other engine; `evaluate` may return the result
    collection or a Promise of it. It is built once and serves every
    validation, so what belongs to one validation comes with each call: the
    fifth argument, `call` (`FHIRPathCall` of `@atomic-ehr/core/runtime`) —
    `call.resolveReference`, where `resolve()` looks (the Bundles around the
    resource, then `ctx.resolveReference`), and `call.schemas`, the lookup of
    this validation (it joins the answers of the run and notes its first
    error). An engine may ignore `call`; the default engine given this way
    (`provideFhirpath`, below) types the value by `call.schemas` and asks
    `call.resolveReference` first, then its own host. A host that throws has
    not found the target (as below): the other one is still asked, and only
    when neither answers is the reference "not found".

  The engine is told what the value is: the fourth argument of `evaluate` is a
  `FHIRPathNode`, `{ type, path? }`. An element of a named type is that type
  (`{ type: 'Period' }`), the root is its resource type. A nested element with
  no type name of its own is addressed from the type its schema describes:
  `Bundle.entry` is `{ type: 'Bundle', path: 'entry' }`. A profile describes the
  type it constrains and a slice is the element it slices, so `path` names
  elements only. Without the type a date is a string to the engine: `start <=
  end` compares text and `lowBoundary()` answers empty.

  The default engine turns the node into its own input type
  (`getNodeType(type, path)`), one value at a time whatever the element's
  cardinality. A place its model does not know is evaluated untyped. The
  engine is given the schemas of the validation as its `schemas` source
  (`new FHIRModelProvider({ schemas: { resolve } })`): it asks for a reference
  as a schema writes it — a type name, a url, `url|version`, the `schema` of an
  `elementReference` — and gets the schema the walk gets. So there is one model,
  not two: the engine translates nothing and has no package manager of its own.
  `undefined` is "no such type"; an error of the lookup is the error of the
  validation. The provider is built for each validation and keeps its types
  itself, for that validation only.

  An expression is evaluated once, with the type. What the engine refuses is
  `fs602` (a warning: nothing is known about the data) — it is not evaluated a
  second time without the type. Until engine 0.2.0 it was: the typed check
  refused published invariants such as `practitioner or location` and
  us-core-17, which 0.2.0 evaluates. Measured: on 583 published examples
  (9611 evaluations) the retry never happened, and on 1148 resources of
  fhir-test-cases the issues are the same without it; on the 3430 distinct
  invariants of the 17 cached packages (R4,
  R4B, R5, R6 cores and IGs), each run on an empty value, it changed the
  answer for two, `sdf-24` and `sdf-25` of R4B — their text (`$this.length()`
  on an ElementDefinition) is wrong, the untyped engine happened to answer
  `true` whatever the data, and both are now among the default replacements
  (§5.7) with the text of R5.

  `trace()` prints nothing: the engine is always given a sink (`onTrace`) —
  the one of the context (`createContext({ onTrace })`, called with
  `{ name?, values, projection? }` for each call), else one that drops the
  calls. The environment of the process is neither read nor written: the
  engine's own switch (`FHIRPATH_TRACE`) is not reached, because a sink is
  given on every call. A behaviour of the validator is an option of the
  context, never a variable of the process.

  `resolve()` finds a contained resource (`#id`), the container (`#`) and an
  entry of a Bundle around the resource (§5.13). For any other reference
  the engine asks the host: `createContext({ resolveReference })`, a function
  from `{ reference?, identifier?, item, resource, rootResource }` to the target
  resource (or a Promise of it); `undefined`, `null` or an exception mean "not
  found". Without it such a `resolve()` answers nothing, and an invariant that
  depends on the target is decided without it — us-core `provenance-1`
  (`who.resolve() is Practitioner implies onBehalfOf.exists()`) passes whatever
  `who` points to. The function belongs to one validation, and so does the
  default engine: it is built for each validation with that validation's
  resolve and its source of resources. It is asked
  once for each `resolve()` an expression gets to; nothing is remembered. In 17
  packages `resolve()` is in 17 distinct invariants.

  An invariant written on an element of a primitive type (`eld-3` on
  `ElementDefinition.max`, us-core-1 on `Observation.effectiveDateTime`) is
  evaluated on the value: the input is the JSON value, the node is
  `{ type: 'dateTime' }`, `%context` is the value. Each item of a repeating
  element is evaluated on its own. A value that is not well-formed gets its
  format issue (fs1xx) and no invariant; an element that has only `_field`
  has no value to evaluate. The primitive type itself contributes no
  invariants — a primitive is checked in code — so only what the element (or a
  profile on it) states runs.

  The value is typed like any other: `$this is dateTime` is true and
  `$this as dateTime` answers the value. So `vs-1` and us-core-1 of US Core
  3.1.0 (`($this as dateTime).toString().length() >= 8`) fail on a year alone.
  The type name is the FHIR one: us-core-1 of US Core 5.0.1 is written
  `$this is DateTime` — the System type, which a FHIR `dateTime` is not — and
  never fails, as published.

  Typed dates follow FHIRPath: two dates of different precision that overlap
  are not comparable and `<=` is empty — which an invariant reads as a
  violation. R4 `per-1` (`… or (start <= end)`) therefore reports `fs601` on
  `start: "2023-06-21"`, `end: "2023-06-21T06:20:00Z"`, as the Java validator
  does. R5 rewrote it with `lowBoundary()` / `highBoundary()`, but the boundary
  of a date is a date and of a date-time a date-time, so the comparison is
  empty all the same; the default replacement for R5 / R6 `per-1` ends in
  `.allTrue()` — empty is "cannot tell", not a violation — and such a period
  passes, as in the Java validator (docs/validator-config.md).
  - **`false`** — invariants are not evaluated.

  An expression the engine cannot evaluate (unknown function, type error)
  is **not** a violation: it is reported once per validation as `fs602`
  (warning) and the resource stays valid. An expression is evaluated as written,
  once: R4 invariants written against FHIRPath STU1 call the function form `as(T)`
  on a collection, and the engine rejects that — it is `fs602`, not retried with a
  rewritten expression. Reading them the STU1 way is a switch of the engine, set
  up front, never a guess after an error. (`dom-3` is such an invariant, but it
  is checked in code and not evaluated: §5.12.)
- No terminology engine and no reference resolver: `validate` asks neither.
  Bindings and references to other resources are returned in `result.deferred`
  and answered by `resolveDeferred(ctx, result)` (§12) with the engines of the
  context. Options `terminology` and `referenceResolver` of `validate()` are
  refused — it throws — so that a caller who still passes them does not get
  bindings silently unchecked. So is `referenceResolver` given to `createContext`
  or `provideValidator`: the option is `references` now, and the error says so.
  The engines (`createContext`):
  - `terminology: TerminologyEvaluator` — returns `'in' | 'not-in' | 'unknown'`.
    fs50x per binding strength (required→fs501 error; extensible→fs503 warning;
    preferred→fs502 information; example→never).
  - `references: ReferenceResolver` — returns `'resolved' | 'unresolved'
    | 'unknown'`, or `{ verdict, profiles }` with the profiles the target
    claims. fs1002 (warning) on `unresolved`; fs1007 when the profiles required
    of the target (§5.10) are not among the claimed ones. A fragment (`#x`), a
    `urn:` and a reference to an entry of the same Bundle are never deferred.
  - the definitions to follow `base` come from the same `ctx.fhirschema` (§11.2): a
    target that claims a profile derived from a required one has it. A claimed profile
    whose bases cannot be walked to the end is not judged (§12).
- `now?: Date` — the moment the validation is made at; the default is the
  clock. A limit a profile counts from now (§5.11) is counted from it. Give it
  to get the same result on another day. Not a date — `validate()` throws.
- `ctx.resolveReference?: ResolveReference` — the resource a reference points to,
  for `resolve()` in invariants (default engine only). Unlike
  `references`, which says whether a target exists (fs1002), this one
  returns the target.
- `ctx.onTrace?: FHIRPathTrace` — where the `trace()` calls of invariants go
  (default engine only). Omitted — they are dropped.

`ValidationResult`:

```ts
interface ValidationResult {
  valid: boolean                  // == issues.every(severity!='error')
  issues: ValidationIssue[]
  notChecked?: NotChecked[]       // rules the settings skipped, see §5.7
}
interface ValidationIssue {
  code: string                    // 'fs101' etc, see §13
  severity: 'error' | 'warning' | 'information'
  path: (string | number)[]       // data path
  schema?: string                 // root schema of the first schema path
  rule: RuleAddress               // the rule that was broken, see §5.7
  schemaPaths?: SchemaPath[]      // why the rule applied here, see §5.8
  schemaPathsOmitted?: number     // paths beyond the 8 listed
  message?: string                // human-readable, not machine-parsed
  expected?: unknown
  got?: unknown
}
```

### 5.2 Cooperative validation (SchemaSet)

At every data node the validator carries a **set of overlays** — one per
schema currently in scope. An element is "known" if **any** overlay in the
set describes it. Required, min/max etc. are unions/intersections across
overlays (§5.4). This is core: we never validate against a single schema,
always against a set.

This is what makes inheritance, `meta.profile` and the profiles given to `validate` cooperate
without requiring snapshot construction.

A definition is in the set **once**. `Patient` is reached twice for a resource
that claims a profile of it — by `resourceType` and as the profile's base — but
it is one node with two origins, so each of its rules runs once (§5.8).

### 5.3 Walk

```
walk(value, overlays, path):
  if value is array:
    if no overlay says array=true:        emit fs203 (expected scalar)
    enforce array cardinality (fs302/303)
    itemOverlays = strip array on each overlay
    for i, item in value: walk(item, itemOverlays, path + i)
    return

  if any overlay says array=true and value is scalar/object:
                                          emit fs203 (expected array)
    return

  type = first overlay-declared type
  if type is FHIR primitive:              validatePrimitive(value, type)
  elif value is object:                   walkObject(value, overlays, path)
  else if type is complex:                emit fs202 (expected object)

walkObject(obj, overlays, path):
  # bring in element-defs from the type that each overlay points to,
  # and from the profile of that type when the overlay names one
  expanded = overlays + resolveTypes(overlays via ctx)
                      + resolveTypeProfiles(overlays via ctx)

  required = ⋃ overlay.required across `expanded`
  for r in required:
    if r not in obj and "_" + r not in obj:    emit fs301

  for key in obj:
    if key starts with "_":              handle primitive extension (§7)
    childOverlays = [o.elements[key] for o in expanded if defined]
    if childOverlays empty:               emit fs201 (unknown element)
    else: walk(obj[key], childOverlays, path + key)
```

**Profiles of the type** (`profiles`, from `ElementDefinition.type.profile`):
`amount: { type: 'Quantity', profiles: [{ schema: '…/SimpleQuantity' }] }`.

- The schema of the profile joins the set at that node. Through its `base` it
  leads to the type, and a definition is in the set once (§5.2), so the type's
  own rules still run once.
- A profile that does not resolve is `fs701` — a **warning**, an error with
  `strict`. The node is validated by its type either way. A profile pinned to
  a version while another version is loaded is an **error** in both modes
  (§5.1).
- Several profiles mean "at least one of them" — see below.
- An entry may name one element of a profile, `{ schema, path }` — see
  "An entry that names an element" below.
- A profile of a **primitive** type is not applied either (a primitive value is
  checked in code, without a node set) and is listed the same way — unless it is
  the type's own definition, which adds nothing.
- The rules a profile brings are addressed like any other: written in the
  profile's schema, so `skip` / `severity` select them by that schema.

**Several profiles of the type: at least one.**
`amount: { type: 'Quantity', profiles: [{ schema: '…/SimpleQuantity' }, { schema: '…/Positive' }] }` — the
value has to conform to one of them at least. Which ones it conforms to is found by
walking the value on the side: once with none of the candidates, once with each. A
candidate **fits** when it brings no error of its own — no error that is not there
without it (the same code, at the same place, of the same rule).

| The value | Result |
|---|---|
| fits one | that profile is applied, like a single one; the other brings nothing, not even a warning |
| fits several | all of them are applied |
| fits none | `fs704` at the value — rule `profile`, addressed by the element that lists the profiles; `expected` is the list — followed by the errors each candidate brought |
| has an error no candidate brings (a wrong date inside) | that error, once; it does not count against any candidate |
| is one of a list | each value is judged by itself |

- A candidate whose schema is **not found** is `fs701` as for a single profile (a
  warning, an error with `strict`), for each value. The value may conform to it, so
  `fs704` is not claimed; the candidates that are found and fit are still applied.
- A candidate of **another resource type** than the resource in the slot is left aside.
- The trials collect nothing into the result: deferred checks, `notChecked` and the
  engine's "not evaluated" come from the real walk only, once.
- A list inside a candidate (a profile that itself allows several profiles further
  down) is decided inside the trial of that candidate.
- **Settings.** `skip: [{ rule: 'profile' }]`, or the address of the element
  (`{ rule: 'profile', schema, path }` — it has to name an element with several
  profiles), turns the choice off: no trial is made, none is applied, each candidate is
  listed in `result.notChecked` as `{ rule: 'profile', key }`. Skipping one candidate by
  its canonical (`key`) leaves it untried, and `fs704` is not claimed. With `fs704`
  lowered by `severity` it comes alone, without the findings of the candidates.
- **Cost.** A value under N candidates is walked N + 2 times. In the 17 measured
  packages one element has several profiles on a type (SDC
  `Parameters.parameter:in.resource`).

**Compared with the Java validator** (7.0.10, run on 13 resources: a datatype and a
resource in a Bundle entry — fits one, both, none, two values, absent): the same
verdict where both speak of the profiles. Java differs in four places: for a value that
fits several it adds a warning "Found multiple matching profiles"; with an error no
candidate brings it says "unable to find a match" as well and repeats that error for
every candidate; a candidate that is not found is an error there, with "unable to find
a match"; and a resource of another type in the slot is reported as a type that is not
valid, where we say `fs704`. Tests: `test/unit/type-profile-choice.test.ts`.

**An entry that names an element.**
`section: { type: 'BackboneElement', profiles: [{ schema: '…/section-library', path: 'section:codeA' }] }`
— from the FHIR extension `elementdefinition-profile-element` (§3.4). A backbone element
has no type of its own to profile, so the row says which element of which profile it is
built like. The value is not a resource of that profile: only that element applies.

- **What applies** is what the element holds, as the named profile and every schema it is
  based on state it, the base first — children, required and prohibited children, fixed
  and pattern values, bindings, invariants. Its **place** does not come along: the
  cardinality and the slicing of the named element are about where it sits in its own
  profile. A slice can be named (`…:codeA`), and then the rules of the slice apply. What
  the row states itself holds next to it.
- A rule that comes this way is addressed where it is written — the schema that states
  it, at the place of the named element (`{ rule: 'required', schema: '…/section-library',
  path: 'section:codeA.focus' }`) — and the schema path says how it was reached:
  `… → section → slice one → profile section-library section:codeA`.
- **A slice built like an element** usually states nothing itself, so it has no value to
  be recognised by. It is recognised by what the named element fixes at the path of the
  discriminator — the latest statement of the element that has such a value decides
  (§10.1). A slice that states a value of its own is recognised by that one.
- **Several entries** are "at least one of them", as above: each is tried, whatever the
  value calls itself, and `expected` of `fs704` lists the entries as written.

| The entry | Result |
|---|---|
| the profile is not found | `fs701` with the **profile** as the key — a warning, an error with `strict` — on every value, as for a profile without an element |
| the profile has no such element | `fs703`, an error, with `<schema>#<path>` as the key, on the first value, once per validation for each such row — a fault of the schema, like an `elementReference.profile` that leads nowhere (§5.15) |
| the path goes through a choice (`value[x]`) | not applied; `notChecked` lists `{ rule: 'profile', key: '<schema>#<path>' }` |
| a profile of a **resource** on a `BackboneElement` / `Element`, no element named | not applied, listed the same way: it does not say which element is meant. A profile of the type itself (`kind` other than `resource`) is applied as before |
| the id in the extension is empty, or names the root (`Thing`) | no `path`: the entry is the profile as a whole, as if there were no extension |

`skip` / `severity` by `{ rule: 'profile', key }` take `<schema>#<path>` for an entry with
a path, the schema for one without. Skipping the profile alone does not skip an entry
that names an element of it.

**Compared with the Java validator** (7.0.10, run on 56 pairs — 4 profiles of a
Composition, 14 documents: a slice and a plain element built like a slice or like a
plain element of a library, with rules of their own, sections that fit, lack what the
library requires, are missing, are of no slice): the same errors in all, and in
fhir-test-cases `document-good`, `document-bad-no-sections`, `document-bad-bad-sections`.
Not compared, because Java builds no snapshot for such a profile and refuses it: the
extension on a nested element whose parent has no row, an entry that names an element
the profile does not have, a profile of a resource without an element named. Where
they differ: a profile that is not found is an error there ("Unknown profile") and a
warning here; of two entries with the extension Java applies the first only, we take
"at least one". Tests: `test/unit/profile-element.test.ts`.

### 5.4 "Tightest" semantics across overlays

When multiple overlays describe the same scope:

| Field | Combiner | Why |
|-------|----------|-----|
| `required` | union | any overlay can demand a field |
| `excluded` | union | any overlay can forbid a field |
| `min` (cardinality) | maximum | the strictest minimum wins |
| `max` (cardinality) | minimum | the strictest maximum wins |
| `type` | first declared | type can be narrowed but not widened; we accept any declaration |
| `pattern` | all must match | every overlay's pattern must hold |
| `refers` | each is checked | every list of targets is a rule of its own: the reference must pass each, so a profile narrows the list of its base (§5.10) |
| `binding` | each is checked | a binding a profile restates is a rule of its own: both value sets are asked, both report, each at the severity of its strength (`example` is never checked). A binding that states only a strength is completed first (§5.9) |

If the union/intersection is *empty* (e.g. `min: 5` ∩ `max: 3`) the schema
itself is contradictory — we still report data violations against both
bounds; spotting the contradiction at schema-validation time is out of scope.

### 5.5 Iterate over data, not schema

The walk is keyed by data keys. If a profile declares `Patient.contact.name`
as required but the resource omits `contact` entirely, we will *not* descend
into `name` — instead we emit `fs301` at `Patient.contact`. This is by
design: an empty resource validates against a 200-element profile in O(1).

### 5.6 Pseudo-contract: `validate` returns

```
issues = []
overlays = []
for p in options.profiles ?? []:
  walkBaseChain(ctx.fhirschema.resolve(p), ctx, overlays)

if overlays empty: return { valid: true, issues: [] }

walkObject(data, overlays, [])

return { valid: issues.every(i => i.severity != 'error'), issues }
```

`walkBaseChain` recursively follows `schema.base` via `ctx.fhirschema`, pushing
each ancestor's body into the overlay list. Unresolved bases emit `fs701`.

### 5.7 Configuration: `settings.skip`, `settings.severity`, `settings.replace`

Which rules run is configuration, not code. Full reference:
[docs/validator-config.md](docs/validator-config.md). Implementation:
[src/validator/config.ts](src/validator/config.ts).

The model: every check is a **rule** with a type (one of 20 — `binding`,
`constraint`, `required`, …; each `fs…` code belongs to exactly one) and an
**address** — the schema the rule is written in, the place inside it, and for
some types a key.

```ts
interface RuleAddress {
  rule: RuleType
  schema?: string   // canonical of the schema the rule is written in
  path?: string     // place in that schema: 'address.state', 'component:FlowRate.code'
  key?: string      // invariant key, slice name, extension / profile url
}
interface ValidateSettings {
  skip?: RuleSelector[]          // RuleAddress whose fields may be lists; omitted = any
  severity?: (RuleSelector & { level: 'error' | 'warning' | 'information' })[]
  replace?: { rule: 'constraint', schema, path?, key, expression }[]   // another expression for one invariant
  metaProfiles?: boolean         // false: do not apply meta.profile
  understoodModifierExtensions?: string[]      // fs1102, §13
  errorOnUnknownModifierExtension?: boolean
  errorOnUnknownExtension?: boolean            // fs1101 an error, below
  allowedExtensionDomains?: string[]           // url prefixes, or 'any'
  allowExampleExtensions?: boolean             // example.org / acme.com let through
}
```

Decisions:

- **One mechanism.** There are no separate "aspects", issue-code filters and
  invariant switches: a whole type is an entry with no address.
- **`skip` is a set and nothing can be switched back on.** No order, no
  precedence, no `run` action. A different set of rules is a different
  configuration. The caller's list *replaces* `DEFAULT_CONFIG`'s.
- **The address is a place in the schema, not in the data.** That keeps a lookup
  to one table hit (rule type → schema) and lets an entry be verified: an entry
  that names a schema is checked against it at compile time, and one that can
  select nothing throws. A typo cannot quietly leave a rule on.
- **The settings are checked.** An unknown setting, an unknown rule type, a
  schema that does not resolve, an entry that names a schema and a `path` or
  `key` that schema does not have: `validate` throws before it looks at the
  data. An entry without a schema cannot be checked this way and is accepted.
- **The same address is reported.** Every issue carries `rule`, and skipped
  rules are listed in `result.notChecked` by address with a count, so an entry
  can be copied from a result into `skip`.
- **Skipping saves the work** where the work is expensive: FHIRPath, the
  terminology call, the reference resolver and the Bundle pass are not run.
- `DEFAULT_CONFIG.skip` is `[{ rule: 'constraint', key: ['ele-1', 'txt-1',
  'txt-2'] }, { rule: 'system-value' }]`. `ele-1` restates a
  JSON-shape rule the walk enforces in code (§6.1), and FHIR inherits it into
  every element. `ext-1` is evaluated: nothing else checks an extension whose
  definition is not loaded. `txt-1` and `txt-2` (on `Narrative.div`) call
  `htmlChecks()`, which the default engine does not have.
  `system-value` (`fs403`) is off because implementations accept what it
  reports ([docs/system-types.md](docs/system-types.md)).

- **`replace` gives one invariant another expression.** Some published
  invariants come out empty — neither true nor false — on valid data (`ref-1`
  in R4 on a reference with no `reference`, `per-1` on a period with no `end`),
  and an empty result is a violation. An entry names the invariant by address:
  the schema it is written in — `url|version`, because one url has different
  texts in R4 and R5 (`url|`, an empty version, for a schema that states none:
  the core definitions of STU3) — and its key; not by a pattern over expressions. A schema
  that is not loaded leaves the entry without effect; a loaded one is checked.
  A text that later versions repeat — the prereleases of R6, the releases of US Core — is
  named by the text itself (`published`) and no version: the entry is used where the
  invariant reads exactly that text, so no list of prereleases is kept, and a version
  that corrects the text is evaluated as published.
  `DEFAULT_CONFIG.replace` holds `ref-1`, `bdl-8`, `per-1` and US Core `pd-1`;
  `result.replaced` lists what was evaluated with a replaced expression. The
  engine stays with the FHIRPath text: `hasValue()` of nothing is empty.

To support this each SchemaNode knows its address: `declared` (schema url) and
`at` (path inside it), extended on every step down — child key, slice
(`:name`), `elementReference` and its `profile` (the referenced place),
type (a new schema, path starts over).

`constraint.suppress` inside a schema is a different thing: it is the
profile's own data, not a setting, and keeps working as before.

### 5.8 Schema paths: why a rule applied

Full reference: [docs/validator-schema-paths.md](docs/validator-schema-paths.md).

`issue.rule` says where the broken rule is written. `issue.schemaPaths` says how
the validation got there: every chain of steps from a schema the validation
started with to the node the rule is written on.

```text
fs501 name.0.use   rule: binding, HumanName, use
  Patient (resourceType) → name → type HumanName → use
  us-core-patient (meta.profile) → base Patient → name → type HumanName → use
```

Steps: `root` (with `via`: argument — a profile in `profiles` of `validate` —, resourceType,
meta.profile, extension, `_field` — the definition of `Element` for a `_field` payload), `base`, `element`, `type`, `typeProfile`,
`slice`, `elementReference`, `elementReferenceProfile`.

Decisions:

- **Each SchemaNode records how it was reached** — `origins: { parent, step }[]`
  — and nothing more. A path is assembled by walking parents, only when an issue
  is created; clean data pays for one small array per node.
- **Nodes with the same definition are merged** (compared by identity of the
  schema / element object, so no URL is needed). The merged node gets both
  origins. A rule therefore runs once and reports one issue with several paths,
  instead of once per route. This removed duplicate issues and duplicate
  FHIRPath / terminology / resolver calls.
- **The first occurrence keeps its place**, so a set stays base-first and the
  order-dependent logic (which node declares the type, which slice definition
  wins) is unchanged.
- **Alike rules are not merged.** A profile that restates a base binding has its
  own rule with its own address; both report.
- **The emit sites do not pass nodes around.** An address (`RuleAddress`) is
  built from the node its rule is written on; the validation remembers that node,
  and the single emission point (`addIssue`) reads it back. A deferred check (§12)
  is answered later, maybe from a stored result: its paths are written on the check
  when it is collected, and its finding gets them from there.
- At most 8 paths are listed; `schemaPathsOmitted` counts the rest.
- `skip` / `severity` do not look at paths: an entry addresses where a rule is
  written, not the route to it.

### 5.9 What a profile leaves to its base

A FHIR profile states only what it changes. Two rules come in two parts that
may be written in different definitions of a base chain:

| rule | the part a profile may state alone | the part it leaves to a base |
| --- | --- | --- |
| binding | the strength: `binding: { strength: extensible }` | the value set |
| slice | the slice, with the fixed / pattern values that tell it apart | the `slicing` row: the discriminator that says where those values are |

The translator sees one definition (§3.1) and cannot complete either. **It keeps
the part as stated; whoever sees the chain completes it** — the validator at
validation time, the schema merge (`snapshotSchema`) when a merged schema is
built. Neither changes what `translate()` emits for one definition.

How the validator finds the missing part: every ancestor of a profile is a node
of the set already (§5.2). From the node that states the incomplete rule it
follows `base` and takes the part from the **nearest ancestor that states it at
the same place** in the schema.

- **Binding.** The value set of that ancestor, the strength of the profile. The
  rule is the profile's: its address is the profile's schema, so `skip` and
  `severity` select it there, and it is checked once. The ancestor's own binding
  stays a rule of its own (§5.4). No value set anywhere in the chain: nothing
  to check.
- **Slice.** `match` is computed from the inherited discriminator and the
  slice's own schema, per node, before the slices of the chain are folded — so
  a profile further down that re-declares the slice without repeating the
  values keeps the match (§10.5).

Example, US Core: `us-core-observation-clinical-result` writes `binding:
{ strength: extensible }` on `Observation.code` (the value set, with strength
`example`, is in `Observation`) and the `slicing` row of `Observation.category`;
its child `us-core-observation-lab` adds the slice `category:us-core` with a
pattern. Without this step a foreign code passed unreported, and a correct
laboratory Observation got `fs902` for a slice that could not be recognised.

A slice that still has no `match` after this — the discriminator is of a type
that gives none, or is nowhere in the chain — is handled as §10.1 says.

### 5.10 The targets of a reference

`refers` of an element lists what its Reference may point at. The validator
reads the resource type from the text of `Reference.reference` (`Patient/1`,
`http://x/fhir/Patient/1`, `Patient/1/_history/2`) and checks it against the
targets. Two rules:

**Every list is a rule of its own.** A base and a profile may both state a list
for the same element; the reference must pass each. The lists are not united. A
profile can only narrow its base, so this is the narrowed list — and each rule
keeps its address (the schema and the element it is written in), so an issue
says whose list was broken and `skip` switches one off without the other.

```
Observation:               subject.refers = Patient, Group, Device, Location
devicemetricobservation:   subject.refers = Patient, Device

Group/1       fs1001 — the rule of the profile
Medication/1  fs1001 twice — the rule of the base and the rule of the profile
```

**A target allows the resource type of its schema.** A target is a canonical: of
a resource definition (`…/Patient`) or of a profile (`…/us-core-patient`). The
validator resolves it with `ctx.fhirschema` and takes `type` of the schema — both
allow `Patient`. A canonical with a version (`…/us-core-practitioner|7.0.0`) is
looked up like any other (§5.1): when that version is not loaded the target is
not found, and another loaded version does not answer for it.

**An abstract type allows what is based on it.** A target whose type is abstract
(`Resource`, `DomainResource` — the definition itself, or a profile on it) allows
every resource type that has it among its bases: the validator walks `base` of the
type in the reference. No type is named in the code — `Resource` allows any
resource because every resource is based on it, and `DomainResource` does not
allow a `Bundle` or a `Binary`, which are not. A type is refused only when that is
told: the walk reached the definition that has no base and the target was not on
the way. What cannot be told is not judged: the type in the reference has no
definition here, one of its bases is not found, or its bases go in a circle (the
walk did not reach the end); and the target is an interface (`settings.interfaces`:
`CanonicalResource`, `MetadataResource` — abstract, but no resource names one as its
base). A target that is a profile of a type without a definition is asked the same
way — whether its type is abstract is not known, the bases of the type in the
reference still tell.

| the type in the reference | result |
| --- | --- |
| allowed by a target of the list | nothing |
| allowed by none, every target resolved | `fs1001`, rule `reference`; `expected` lists the allowed types |
| allowed by none of the resolved targets, and a target does not resolve | `fs1006`, rule `reference-target`; `expected` lists the canonicals that were not found |

`fs1006` says the list could not be judged: the answer depends on a schema that
is not loaded. That is a broken setup, not a matter of taste, so it is an error
— load the package the profile refers to. It is a fault of the registry, not of
one reference: it is reported **once per target and validation**, at the first
reference the missing schema left unjudged (resources inside the resource
included), and `expected` names the targets not reported before. It can be
switched off — `skip: [{ rule: 'reference-target' }]`, then the list is not
judged and is counted in `notChecked` — or lowered with `severity`. In an
OperationOutcome its issue type is `not-found`, like `fs701`.

**The type is that of the target when the target is at hand**, and of the text
of the reference (`Patient/1`) otherwise. At hand means part of what is being
validated:

| Reference | The target |
|---|---|
| `#id` | the contained resource with that id, in the resource that holds the `contained` list (a contained resource refers to its siblings the same way) |
| relative (`Patient/1`), written in a resource that another resource carries without being a Bundle (`Parameters`: a `parameter.resource`) | the resource of that type and id which the same carrier carries — see "A resource carried beside" below. None there → as the next rows say |
| absolute (`http://e.org/fhir/Patient/1`, `urn:uuid:…`) | the entry of the root Bundle with that `fullUrl` |
| relative (`Patient/1`) | made absolute with the base of the `fullUrl` of the entry it is written in (`http://e.org/fhir/Observation/7` → `http://e.org/fhir/`), then as above. Written in an entry whose `fullUrl` is a URN or absent, it means nothing inside the Bundle |

So a `urn:uuid:` reference to an entry that holds an Organization is a type
error, though no type is in its text. An entry is found by its `fullUrl` only,
never by the `Type/id` of its resource — FHIR, "Resolving references in
Bundles", and what the Java validator does.

**A resource carried beside.** A resource that carries others without being a
Bundle — `Parameters` with its `parameter.resource` — has no `fullUrl` to find
them by. FHIR says of it that a reference is resolved between the parameters
first and the general way after ("Parameters", References). So a relative
reference, as it is written (`Patient/1`: no version, no address), finds the
resource of that type and id among those the same carrier carries:

| Among the carried | The reference |
|---|---|
| exactly one resource of that type and id | it is the target at hand: its type and its profile are checked, and the reference is not deferred |
| several | none of them is the target — which one is meant cannot be told. An entry of the root Bundle is looked for next (by `fullUrl`, §5.14); without one the type is that of the text and a profile required of the target is not checked (a limit). The resolver is not asked either way: the target is here |
| none | an entry of the root Bundle, if there is one; else deferred, as a reference to anything outside |

Carried means what the walk takes for a resource: an object that says
`resourceType`, under an element of a resource type that the definition of the
carrier names — at any depth of the elements written in place (a backbone
element, and one that refers to it: `parameter.part`). Not carried:

- what the carrier's `contained` holds — those are found by `#id`. An element of
  that name anywhere else is an element like any other;
- what a carried resource carries itself — that is its own;
- a resource under a property no definition names (it has its `fs201`), or
  where the element is not of a resource type;
- a list where the definition says one value, or one value where it says a
  list: the walk reports the shape (`fs203`) and does not enter, so nothing
  there is carried;
- anything inside the value of a data type: no data type carries a resource, so
  those are not followed.

A contained resource has the carrier of its container. `#id` does not cross from
one carried resource to another: a fragment is of the resource it is written
in.

**Whoever finds a target says its place.** A target is judged in the place it
was found in — its container and its carrier: contained (`#id`) → the container
and the carrier of the container; carried beside → the carrier; an entry of the
Bundle → neither. The place comes with the target; it is not read off the
object, because one object may sit in two places (a resource carried beside the
reference that is an entry of the Bundle too). The verdict "this resource
conforms to that profile" is kept per place for the same reason: one object
contained in two resources, or carried by two, is judged in each, since what is
contained or carried beside it differs. The same holds for a slice by the
profile of a target (§10.1).

Java does this for `Parameters` only; here it is any carrier that is not a
Bundle — nothing in the code names the type.

**A type allowed only through profiles.** `us-core-observation-lab` says
`subject` is a `Reference(us-core-patient)`: a Patient is allowed, but not any
Patient. The list then requires the target to conform to one of its profiles of
that type. (A list that also names the type itself — `…/Patient` — requires
nothing more.)

| The target | Check |
|---|---|
| at hand | validated against each profile of the list on the side (`conformsTo`, §10.1); conforms to none → `fs1007`, rule `reference`, `expected` — the profiles as the list writes them. What the target claims in `meta.profile` is not asked: one that conforms and claims nothing passes, one that claims and does not conform fails — and has its own errors too |
| at hand, and a target of the list has no schema | `fs1006` instead: it may conform to that one |
| elsewhere | deferred (§12) with `targetProfiles`; a resolver that says which profiles the target claims gets it answered — none of them is a required profile or derived from one → `fs1007`; when that cannot be told for one of them (no definition, a base not found, bases in a circle) → no finding, the rule is listed as not checked with the reason |

One trial per target and profile in a validation, however many references
point to it; two resources that require each other's profile do not loop (the
one being asked counts as conforming).

Compared with the Java validator by running both on 29 files (R4 + US Core
5.0.1; Bundle and contained, by `Type/id`, `fullUrl` and `urn:uuid`, conforming
or not, claiming or not, other bases, versions, missing `fullUrl`): the verdict
is the same in 27. The two that differ are Bundles with an entry that has no
`fullUrl` — Java reports the missing `fullUrl` itself, we do not.

Not checked: `Reference.type` and `Reference.identifier`; the targets of a
`canonical` and of a `CodeableReference`; a target that is an interface (in the
base definitions of R4 to R6 there is one: `CanonicalResource`, the target of a
`canonical` in R6 `Task.focus`); a
reference with a version (`Patient/1/_history/2`) is never an entry of the
Bundle.

### 5.11 Value limits: `minValue[x]` / `maxValue[x]`

A limit is a key of the element, `minValue<Type>` / `maxValue<Type>`, kept by
the converter as written. The validator checks it against the value of the
element (`src/validator/limits.ts`); `fs211` is below the minimum, `fs212`
above the maximum, rule `value-limit`.

A check has three answers: within the limit, outside it, **cannot be told**.
The third is not an error and not silence: the rule goes to
`result.notChecked` (`{ rule: 'value-limit', schema, path, count }`).

| Limit | How it is compared | Cannot be told |
|---|---|---|
| `Integer`, `Decimal`, `UnsignedInt`, `PositiveInt` | numbers | — |
| `Integer64` | the strings as whole numbers (`BigInt`): a JSON number loses digits above 2^53 | — |
| `Date`, `DateTime`, `Instant` | each side is a stretch of time — `2024` the year, `2024-03` the month, a full date the day, with seconds a point. An error only when **all** of the value is outside the limit | the value overlaps the limit: `2025` against `minValueDate 2025-06-15` |
| the same, one side with a time zone and one without | the side without a zone is somewhere within UTC−12:00 … UTC+14:00 | closer than that span: `2025-01-01T00:30:00+02:00` against `minValueDateTime 2025-01-01` |
| `Time` | order within a day | `03:00` against `maxValueTime 03:00:00` |
| `Quantity`, the same `system` and `code` | the numbers | the value has a `comparator` (`< 5 mg` is not a point) |
| `Quantity`, both UCUM | the value is converted to the unit of the limit (`@atomic-ehr/ucum`) | units of different kinds (`[in_i]` and `kg`), `mg/dL` and `mmol/L`, a code that is not UCUM |
| `Quantity`, another system or no unit on one side | — | always |
| `Duration` / `Quantity` on a date, dateTime or instant | the limit is a moment counted from now (`options.now`, else the clock): `minValueDuration 100 a` — not earlier than 100 years before now; `maxValueDuration 10 a` — not later than 10 years after now. `a` and `mo` are calendar steps (29 February + 1 year = 28 February), `wk` `d` `h` `min` `s` `ms` fixed lengths. The value is a stretch of time, as above | the limit is inside the stretch (`1926` against a limit in 1926); a part of a year or of a month (`1.5 a`); a unit that is not one of these eight, not UCUM, a negative value, a `comparator` |

A converted value is a floating-point product (`37 Cel` is
`98.59999999999997 [degF]`): closer to the limit than 1e-9 of their size is at
the limit.

A value of another JSON type than the limit is about gets its type error and
no limit error.

Where the Java validator differs (read in its source, not run): a partial date
is taken as the start of its period, so `2025` against `minValueDate
2025-06-15` is an error there and "cannot be told" here; a Quantity that
cannot be converted is a warning there. A limit counted from now takes the
same units there (`BaseDateTimeType.applyUcumDelta`); a limit it cannot count is
an error there and "cannot be told" here.

`expected` of a limit counted from now is `{ limit, counted }`: the moment it
came to and what it was counted from —
`{ limit: '1926-01-15T12:00:00.000Z', counted: '100 a before 2026-01-15T12:00:00.000Z' }`.

#### The length of a value: `maxLength`, `minLength`

`maxLength` is a field of ElementDefinition and of the schema. The minimum has no
field in FHIR: it is the extension `http://hl7.org/fhir/StructureDefinition/minLength`
(`valueInteger`) on the row. The converter keeps it as `minLength` of the element and
writes the extension back; a value that is not an integer is not a length and is
dropped.

A primitive value shorter than `minLength` is `fs214`, rule `value-limit`, with the
limit in `expected` and the length found in `got`. The length is that of the value
**as written**:

| Value | Measured |
|---|---|
| a string, a date, an id, a code … | its characters, as a JSON string counts them (UTF-16 units, like Java) |
| a boolean | `true` is 4, `false` is 5 |
| an integer | its digits and sign: `12` is 2 |
| a decimal | not measured: `1.50` is `1.5` once JSON is read. The rule is listed in `notChecked` |
| no value (absent, or extensions only) | nothing to measure |

Each value of a list is measured by itself. `minLength: 0` allows anything.

**Compared with the Java validator** (7.0.10, run on 19 pairs of a profile and a
resource — id, date, boolean, integer of a choice, string in a complex type, a list,
an element with an extension only, zero): the same findings in all. A decimal was not
run. Tests: `test/unit/min-length.test.ts`.

### 5.12 `dom-3`: a contained resource has to be referred to

`dom-3` of `DomainResource` says a contained resource is either referred to from
elsewhere in the resource or refers to the resource that contains it. It is the
one invariant the validator does **not** hand to the FHIRPath engine. As an
expression it walks every descendant of the resource for every contained
resource, and it cannot see part of the references: a link in the narrative
(`<img src="#b1"/>`), a `canonical` inside a nested resource, a value held in
the extension of a primitive. The Java validator does the same — "we don't allow
dom-3 to execute - it takes too long (and is wrong)" — and checks it in code.
Here it is an entry of the configuration, not a name in the code:
`DEFAULT_CONFIG.codeChecks` holds `{ schema: …/DomainResource, key: 'dom-3', check:
'contained-referenced' }`; `codeChecks: []` evaluates the expression as written.

**Internal references** are collected during the walk, a set per resource — the
root, every contained resource, every entry of a Bundle each have their own:

| Where | What counts |
|---|---|
| a `Reference` | `reference` that starts with `#` |
| a value of type `uri`, `url`, `canonical`, `oid`, `uuid` | a value that starts with `#` |
| the narrative (`xhtml`) | `href="#…"` and `src="#…"` |

A string is not a reference: `valueString: '#p1'` refers to nothing. A value in
a property the schema does not know is not walked, so it is not collected.

**The rule**, once the resource is walked — a contained resource is fine when

- it refers to its container (`#`), or
- it has an `id` and `#id` is among the references of the container itself or of
  **another** contained resource.

Otherwise: `fs601`, key `dom-3`, at `contained.N`. The rule is addressed as the
invariant is — `{ rule: 'constraint', schema: '…/DomainResource', key: 'dom-3' }` —
so `skip` and `severity` work on it. A reference of a resource to itself does not
count; a contained resource with no `id` cannot be referred to.

| Case | Result |
|---|---|
| `settings.replace` gives `dom-3` another expression | that expression is evaluated by the engine, at the root, as any invariant |
| `settings.codeChecks: []` | the expression of `dom-3` is evaluated by the engine, at the root |
| `fhirpath: false` | not checked, like every invariant |
| a contained resource of a type the registry does not know | nothing is said: its references were not read |
| a value was reported and not walked (one value where a list is expected, `fs203`) | nothing is said: it may hold the reference |

Compared with the Java validator (7.0.10, run on 26 resources: an orphan, no
`id`, chains, cycles, references in extensions, in the narrative, in a Bundle
entry): the same answer in 24. The two that differ are a resource referred to by
an orphan only (base → nothing, `r1` → `#p1`): Java reports both, we report `r1`
— `p1` is "referred to from elsewhere in the resource", which is what the
invariant asks. Java itself is not consistent there: in a chain of three it
reports the first two and not the third.

### 5.13 `%resource` and `%rootResource`

An invariant is evaluated with three variables. `%context` is the value the
invariant is written on. The other two depend on where the resource sits:

| The resource being validated | `%resource` | `%rootResource` |
|---|---|---|
| on its own | itself | itself |
| an entry of a Bundle, a parameter of `Parameters` | itself | itself — the Bundle is **not** its root |
| in `contained` | itself | the resource it is directly in |
| in `contained` of an entry | itself | that entry's resource |

`%rootResource` is "the container resource for the resource identified by
`%resource`" (FHIR, fhirpath.html): a DomainResource that contains another one. A
Bundle carries its entries, it does not contain them. So `ref-1` on `#p1` in an
entry looks for `p1` in the `contained` of that entry — with the Bundle as the root
every such reference failed it.

**An invariant written on the place of a resource** — a profile's
`Patient.contained` or `Bundle.entry.resource` — belongs to the resource around:

| Written on | `%context` | `%resource` | `%rootResource` |
|---|---|---|---|
| `Patient.contained` | the contained resource | the Patient | the Patient |
| `Bundle.entry.resource` | the entry's resource | the Bundle | the Bundle |
| under the place (`Patient.contained.name`) | the value | the contained resource | the Patient |
| the type or a profile of the carried resource itself | it | it | as in the first table |

**`resolve()` still finds the other entries.** The engine looks in
`%rootResource`, which is no longer the Bundle, so the validator answers first for
it (`resolveWithin`): the Bundles around the resource, the nearest first — the one
entry with that `fullUrl`, else the one resource of that type and id, whatever the
base of its `fullUrl`; two candidates mean neither. Then the caller's
`resolveReference`. (A reference *validated* against a list of targets is
stricter — §5.10: by `fullUrl` only.)

Compared with the Java validator (7.0.10, run on 22 resources: a resource on its
own, in an entry, in `Parameters`, in a Bundle inside a Bundle, contained in a
contained one; `resolve()` from an entry by relative reference with the same and
with another base, by urn, absolute, to a contained resource; invariants written
on the place): the same errors in all 22. An invariant of a profile of the
**Bundle** that resolves `#p1` written in an entry
(`entry.resource.ofType(Observation).all(subject.resolve().exists())`) finds the
resource contained in that entry, as Java does: since `@atomic-ehr/fhirpath` 0.2.3
the engine looks for `#id` in the resource the reference is written in, not only in
`%rootResource`.

### 5.14 References between the entries of a Bundle

Which entry a reference means is the rule of Bundle (bundle.html, "Resolving
references in Bundles"), and it is by `fullUrl`:

| The reference | The entry it means |
|---|---|
| absolute (`http://a.org/fhir/Patient/1`, `urn:uuid:…`) | the entry with that `fullUrl` |
| relative (`Patient/1`) | the entry whose `fullUrl` is the base of the `fullUrl` of the entry the reference is written in, plus the reference. A reference in a contained resource takes the base of the entry around it |
| with a version (`Patient/1/_history/2`) | of the entries under that `fullUrl`, the one whose `meta.versionId` is `2` |
| a fragment (`#id`) | no entry: a contained resource (§5.12) |

A `fullUrl` that is itself relative (`Patient/1`: not valid, fs1003, and published
all the same) has the empty base — a relative reference written under it is the
`fullUrl` of another such entry. A `fullUrl` that itself names a version is found
as it is written.

Two entries with one `Type/id` under different `fullUrl`s are two resources of
two servers. That is nothing to report by itself; what is reported is about a
reference:

| The reference resolves to | Finding |
|---|---|
| one entry | none. That entry is the target at hand: its type and its profile are checked (§5.10), and the reference is not deferred |
| several entries | **fs1004**, an error: which one is meant cannot be told. No entry is the target at hand; the reference is not deferred either — it is in the Bundle |
| no entry, the reference is relative, and entries of that type and id are there | **fs1005**, a warning, one per reference: `expected` is the `fullUrl` asked for, `message` names the entries that are alike. The reference is deferred (§12) |
| no entry otherwise | none: the target is outside the Bundle, the reference is deferred |

Both findings are of the rule `bundle` (no address). A reference written inside a
nested Bundle is matched against the entries of that Bundle, not of the outer one.

Compared with the Java validator (7.0.10, run on 38 Bundles made for it and on 8
published ones): fs1004 stands exactly where Java says "Multiple matches in bundle
for reference"; fs1005 where Java warns "Entry N matches the reference … by type
and id but its fullUrl … does not match" — Java writes one warning per entry and a
summary, we one per reference; on the published Bundles the numbers of such
references are the same (27, 111, 7, 5, 1, 0, 0, 0). What Java reports and we do
not:

| Java | Where |
|---|---|
| "each entry in a Bundle must have a fullUrl", "Relative Reference appears inside Bundle whose entry is missing a fullUrl" | an entry without `fullUrl` |
| "Entries matching fullURL … should declare meta/versionId" | a reference with a version to an entry that states none |
| "Can't find … in the bundle" | a section entry of a document Bundle |

`resolve()` in an invariant is another matter and is more lenient (§5.13): it also
finds the one resource of that type and id whatever its base.

#### A `fullUrl` that is the address of a resource on a server

A `fullUrl` may be any absolute URI. One that reads as the address of a resource on a
REST server has to be the address of the resource in the entry:

| `fullUrl`, the entry holds `Patient/pat2` | Finding |
|---|---|
| `http://acme.com/fhir/Patient/pat2` | none |
| `http://acme.com/fhir/Patient/pat1`, `…/Organization/pat2`, `…/Patient/xpat2` | **fs1008**: it has to end with `/Patient/pat2` |
| `http://acme.com/fhir/Patient/pat2/_history/3` | **fs1008** as well: it does not end with the type and id (and `bdl-8` forbids a version there) |
| any of them, and the resource has no `id` | **fs1008**: the resource has no id |
| `urn:uuid:…`, `http://acme.com/things/pat1`, `…/Patient/pat1?x=1`, `…/Patient/pat_1` | none: not such an address |

"Reads as" is the test of the reference validator: the whole value is
`http(s)://` + any base + `<name of a resource type>/<id>`, with or without
`/_history/<version>`; an id is 1–64 of `A-Z a-z 0-9 - .`. The name is one the
registry knows as a resource type — a datatype, a profile, a word are not. `Resource`
counts where it has a base, from R5 on. The issue is at `entry.N.fullUrl`, rule
`bundle`; `expected` is `Type/id` of the resource. Every Bundle is checked: an entry
of another Bundle, a parameter, a contained one.

Compared with the Java validator (7.0.10, run on 45 Bundles made for it on R4 and
three on R5): the same entries reported in all. Two published examples of US Core
6.1.0 have such an entry — `Bundle-docref-example-2` (`…/discharge-summary789`, the
resource is `discharge`) and `Bundle-66c8856b-…` (`…/Endpoint/Endpoint-71`, the
resource is `71`); Java reports both. Tests:
`test/unit/bundle-fullurl-of-resource.test.ts`.

### 5.15 `elementReference`: the content of another element

An element with `elementReference` (FHIR `contentReference`) says "what I hold is
defined over there": `Consent.provision.provision` holds what `Consent.provision`
holds. It borrows the **content**, not the place. `Consent.provision` is one
provision; `Consent.provision.provision` is a list of them.

So when the walk reaches such an element, its node becomes two:

| Node | Carries | Addressed to |
|---|---|---|
| the content of the target | type, children, `required`, bindings, invariants | the target (`Consent`, path `provision`) |
| what the element states itself | `array`, `min`, `max`, its own invariants | the element (`Consent`, path `provision.provision`) |

The target's own `array`, `min` and `max` are left behind: they say how many of the
target there may be at the target's place.

| Data | Result |
|---|---|
| `Consent.provision.provision: [ {…} ]` | fine: the element is a list |
| `Consent.provision.provision: {…}` | `fs203`, expected an array |
| `ExampleScenario…operation.request: {…}` (target `instance.containedInstance` is a list) | fine: the element is one value |
| `ExampleScenario…operation.request: [ {…} ]` | `fs203`, expected one value |
| `TestScript.test.action.operation` without a url | `fs601` twice: `tst-7` of the target (`setup.action.operation`) and its own `tst-8` |

A reference that leads nowhere gives the element no content; what it states itself
still holds.

Before, the element was replaced by its target as a whole: the target's cardinality
was applied (a false `fs203` on every nested `Consent.provision`), and the element's
own invariants were never evaluated. Of the 233 such elements in the core packages of
STU3 – R5, 23 differ from their target in being a list, 12 have invariants of their
own, 10 a `min` of their own.

**Compared with the Java validator** (7.0.10, run on 11 resources: TestScript,
ExampleScenario and Consent, each right and wrong): the same findings on the points
above. Tests: `test/unit/element-reference.test.ts`.

#### The rules of a profile do not travel inward

A profile that puts a rule on `Questionnaire.item` says nothing about
`Questionnaire.item.item` — also when it restates the row with the `contentReference`.
The target of the reference is the definition of the type (§3.9), so:

| Profile: `Questionnaire.item.text` 1..1 | Result |
|---|---|
| an outer item without `text` | `fs301` on `item.0.text` |
| a nested item without `text` | fine |
| a nested item without `linkId` | `fs301`: the type requires it |

Before, the converter addressed the reference to the profile whenever the profile
restated the row, in either written form, and every rule of the profile on the element
held at every depth. Six of the 2089 profiles of the 17 measured packages restate such
a row: `shareablecodesystem` (R4, R4B, R5), `artifactassessment-content`,
`sdc-questionnaireresponse` and `sdc-questionnaireresponse-adapt` of SDC 3.0.0.

**Compared with the Java validator** (7.0.10, R4 and R5, both written forms and a
profile without the row — the three shapes above for each): the same verdict in all.
Tests: `test/unit/content-reference-in-profile.test.ts`.

#### `elementReference.profile`: held to an element of a profile as well

The extension `contentReferenceProfile` on a row (§3.9) asks for the opposite: validate
the element against the named element of a profile **as well**. It is how a profile
carries a rule to every depth — the nested row names the outer element of the same
profile, whose nested row names it again:

```
Composition.section.title    1..1
Composition.section.section  elementReference.profile: { schema: <this profile>, path: section }
```

The node of such a row becomes up to three: the content of the `elementReference`
target, what the row states itself, and the content of the named element — as the named
profile **and every schema it is based on** state it, each at its own address.

| Profile | Data | Result |
|---|---|---|
| `title` 1..1 on `section`; `section.section` held to `{ schema: <this profile>, path: section }` | a section without `title` at depth 2 and at depth 3 | `fs301` on each |
| another profile holds its `section.section` to that element and adds `entry` 0..0 on the row | an `entry` at depth 2 and at depth 3 | `fs207` at depth 2 only: what a row states itself holds where the row is |
| the named element is `0..1` at its own place | two nested sections | fine: the value keeps its own place |
| the named element is sliced, with a required slice | a nested list without a member of that slice | fine: slices divide the list at the element's own place |
| the reference names a slice, `path: section:main` | any nested section | the rules of that slice hold on it; it is not matched against the slice first |
| two profiles hold their rows to each other | — | every rule once; a definition is in the set once, which ends the cycle |

**A reference that leads nowhere** is a fault of the profile. It is reported on the data
it left unjudged: `fs703`, an error, on the first value of the row, **once per
validation for each such row**; rule `profile`, the key is `<schema>#<path>` (the schema alone when there is no path).

| In the profile | In the schema | `fs703` says |
|---|---|---|
| `Composition.section`, `#Composition.section`, `…/p#` | `{ schema: <the value as written> }` | the profile is not found |
| `…/missing#Composition.section`, or a version that is not loaded | `{ schema: '…/missing', path: 'section' }` | the profile is not found |
| `…/p#Composition.nope`, `…/p#Composition.section:nope` | `{ schema: '…/p', path: 'nope' }` | the profile has no such element |

What the row states itself still holds, and nothing is said while the element is absent.
The profile that names itself (with or without its version) is not looked up.

**Not followed, and listed in `notChecked`** (`{ rule: 'profile', key }`): a `profile`
without a `path` (the root of a profile is not an element), and a path through a choice
(`value[x]`).

**Compared with the Java validator** (7.0.10): the 23 runs of `content-reference-profile`
in the official suite that validate an instance — the same number of errors in 21 — and
11 resources made for it (a version in the reference, the cardinality and the slices of
the named element, a named slice, the base definition as the target, a rule of the row
itself): the same errors in all. The two runs that differ are not about this:
`composition-empty-reason-with-entry` — an invariant of the type that the profile
restates fails twice with us, once in Java, which evaluates one expression once for one
value; `bundle-alternative-guides` — the entry conforms to neither of two profiles:
Java reports that twice and the missing title once per profile, we report `fs704` and
the title once (§5.3). Tests: `test/unit/element-reference-profile.test.ts`.

**Not done.** Java also reports a broken value when the profile itself is validated as
a StructureDefinition (7 `sd-*` runs of the suite). We validate a profile as any other
resource.

### 5.16 A child only a profile names

A profile constrains the elements its type has; it cannot add one. A row that names a
child the type does not have — `Patient.dateOfBirth`, `Patient.contact.nickname`,
`Patient.name.nickname` — is a mistake of the profile and says nothing about the data.
Such a row is **not applied**:

| Profile: `Patient.dateOfBirth` 1..1 (there is no such element) | Result |
|---|---|
| a Patient without `dateOfBirth` | fine; `notChecked` lists `{ rule: 'required', schema: <profile>, path: 'dateOfBirth' }` |
| a Patient with `dateOfBirth` | `fs201`, an unknown property — also when the row gives it a type |
| any other rule of that row (`fixed`, a binding, an invariant) | does not run |

How it is told: at each object the walk has the nodes of the profiles and the nodes of
the definitions — the type, what it inherits, the type of the element. A name that only
nodes of profiles (`derivation: constraint`) carry, in `elements` or in `required`, is
taken out of them before anything is checked. The rest of the profile holds.

Kept as they are:

- a **logical model** — it may be written as a constraint on `Element` or `Base` and
  still defines its elements;
- a **variant of a choice the type has** (`valueDate` under `value[x]`), and the key of
  the rows shared by the variants (`value[x]`): that is how a profile states the types
  of a choice (§9) or of a resource slot (§9.5). A variant the type does not list stays
  `fs801`, a wrong type — not an unknown property;
- everything, when **no definition is at hand** (the schema of the type was not found —
  `fs701` says so): there is nothing to compare with, and the rows are applied as
  written.

Before, the row was taken at its word: the made-up child was required of every resource
(`fs301`), and with a type in the row a value under that name passed.

**Compared with the Java validator** (7.0.10, five profiles — the child at the root, in
a backbone element, in an element of a complex type, with a type, with a fixed value —
on seven resources each): the same verdict in all 35; Java says "Unrecognized property"
where we say `fs201`, and nothing where the child is absent.

**Measured.** Of the 2089 profiles of the 17 cached packages none names such a child.
The official suite has one: `parameters-profiled-resource-multiple` (a candidate profile
requires `Patient.dateOfBirth`). Tests: `test/unit/profile-unknown-child.test.ts`.

### 5.17 An attachment: its size and its hash

`Attachment.size` is "the number of bytes of content" and `Attachment.hash` "the
calculated hash of the data using SHA-1". When the content is at hand — `data` — both
are compared with it. Rule `attachment`; it has no address (skip or re-level it as a
whole).

| `data` is `"help i'm a bug"` (14 bytes) | Result |
|---|---|
| `size: 14`, `hash:` its SHA-1 | fine |
| `size: 100` | **fs215** at `size`: `expected: 14`, `got: 100` |
| `hash:` another value — also the SHA-256 of the data | **fs216** at `hash`: `expected` is the SHA-1, in base64 |
| `size: "-1"` (R5, where `size` is an `integer64`), with `data` or without | **fs215**: a size is 0 or more. Up to R4B `size` is an `unsignedInt`, and a value below zero is `fs119` already |
| no `data` — only a `url`, or nothing | nothing: the content is not fetched |
| `data` alone | nothing: there is nothing stated to compare |

- **Whitespace in `data` is not content.** A folded value has the size and the hash of
  the bytes it encodes; the stated hash may be folded too.
- **A value that is not well-formed is reported as that and compared with nothing**:
  `data` or `hash` that is not base64 (`fs104`), a `size` that is not a number of the
  type (`fs102`, `fs112`, `fs113`, `fs119`). The other one of the two is still compared.
- **Only the type `Attachment`.** Another type with the same three fields is not one.
- The size is counted from the length of the base64 text; the bytes are decoded only
  for a hash. SHA-1 and base64 are computed in `src/validator/attachment.ts`, without a
  platform API.

**Compared with the Java validator** (7.0.10, 39 resources on R4 and R5: right and wrong
size and hash, folded data, a folded hash, one and two bytes, a url alone, a url with
data, no content, values that are not base64, a size below zero, a fraction, a size
too large for 64 bits): an error on the same resources in all. Java reports at the
attachment, we at `size` / `hash`. Where `size` is not a valid number Java says so
twice — "is not valid" for the attachment and for the value — we once.

**Not done.** The content behind `url` is not fetched (Java fetches it when given a
fetcher, and warns when it cannot). The size limit a profile or a Questionnaire puts
on an attachment — the extension `maxSize` — is not read.

Tests: `test/unit/attachment-content.test.ts`.

### 5.18 Where an extension may be used

The definition of an extension says where the extension may stand
(`StructureDefinition.context`), what has to hold there (`contextInvariant`) and,
sometimes, which versions of FHIR it is for (the extension `version-specific-use` on the
definition or on one context). translate() keeps all three in the header of the schema
(§3.2); the validator checks them for **every extension whose definition is found** —
in `extension` and `modifierExtension`, on an element, on a primitive (`_field`), inside
another extension, in a contained resource and in an entry of a Bundle.

| Finding | Code |
|---|---|
| the definition is for other versions of FHIR than the one of the resource | **fs1105**, `expected: '4.0 – 4.3'`, `got: '5.0.0'` |
| no context in force allows the element the extension stands on | **fs1103**, `expected` — the contexts (`'element Patient.name'`), `got` — what the element is |
| a context allows it, and a `contextInvariant` is not true there | **fs1104**, `expected` — the expression |

All three are at the extension (`name.0.extension.0`), rule `extension`, key — the url
of the extension: `skip` and `severity` by that key work as for `fs1101`. For a
cross-version extension — an url of `crossVersionExtensions` (below) — they are warnings. A definition without `context` is not checked; an extension whose
definition is not found is `fs1101`, as before.

#### An extension whose definition is not found

`fs1101` is a **warning** by default: the content of the extension cannot be checked,
and that is a missing part of the schemas, not a fault of the data. The Java validator
makes it an error ("The extension … could not be found so is not allowed here"), and a
system that must know every extension it receives wants the same. So it is a setting:

| Setting | Effect |
|---|---|
| `errorOnUnknownExtension: true` | `fs1101` is an error |
| `allowedExtensionDomains: ['https://fhir.nhs.uk/']` | an url starting with one of them stays a warning; `'any'` — every url |
| `allowExampleExtensions: true` | `example.org` / `acme.com` urls stay warnings |

What is let through without a definition is configuration, not code (§14, rule 17). Two
lists of `DEFAULT_CONFIG`, each replaced whole by a setting of the same name:

```yaml
extensionsWithoutDefinition:      # stay warnings whatever errorOnUnknownExtension says
  - { prefix: http://hl7.org/fhir/tools/StructureDefinition/ }
  - { host: nema.org }                           # DICOM
  - { url: http://hl7.org/fhir/StructureDefinition/structuredefinition-expression }
  - { url: http://hl7.org/fhir/build/StructureDefinition/binding-definition }
  - { url: http://hl7.org/fhir/build/StructureDefinition/definition }
  - { url: http://hl7.org/fhir/StructureDefinition/codesystem-properties-mode }
  - { url: http://hl7.org/fhir/StructureDefinition/definition }
  - { url: http://hl7.org/fhir/StructureDefinition/elementdefinition-type-must-support }
  - { url: http://hl7.org/fhir/StructureDefinition/instance-description }
  - { url: http://hl7.org/fhir/StructureDefinition/instance-name }
  - { url: http://hl7.org/fhir/StructureDefinition/structuredefinition-conformance-derivedFrom }
  - { url: http://hl7.org/fhir/StructureDefinition/structuredefinition-fmm-support }
  - { url: http://hl7.org/fhir/StructureDefinition/structuredefinition-rdf-type }
exampleExtensionUrls:             # let through only with allowExampleExtensions: true
  - { host: example.org }
  - { host: acme.com }
crossVersionExtensions:           # context / required-binding findings are warnings
  - { prefix: http://hl7.org/fhir/1.0/StructureDefinition/extension- }
  - { prefix: http://hl7.org/fhir/1.4/StructureDefinition/extension- }
  - { prefix: http://hl7.org/fhir/3.0/StructureDefinition/extension- }
  - { prefix: http://hl7.org/fhir/4.0/StructureDefinition/extension- }
  - { prefix: http://hl7.org/fhir/4.3/StructureDefinition/extension- }
  - { prefix: http://hl7.org/fhir/5.0/StructureDefinition/extension- }
  - { prefix: http://hl7.org/fhir/6.0/StructureDefinition/extension- }
```

An entry is one of `url` (the whole url), `prefix` (the start, with something after it)
or `host` — the server the url names, with the names under it (`dicom.nema.org`), never a
piece of text somewhere in the url: `http://notexample.org/…` and
`http://hl7.org/x?ref=example.org` are not of the host `example.org`. The defaults
are what the Java validator 7.0.10 lets through: the addresses of
InstanceValidator.allowUnknownExtension (`structuredefinition-expression` is used before
the version that defines it) and the urls of SpecialExtensions.KNOWN_EXTENSIONS — extensions
of the build and the tools that Java knows without a definition (`instance-name`,
`instance-description`, …). `severity` and `skip` by the url of the extension still win
over the flag.

**Cross-version extensions.** `http://hl7.org/fhir/5.0/StructureDefinition/extension-Patient.foo`
names an element of another FHIR version. Java builds its definition itself from the tables
of the package `hl7.fhir.xver-extensions` (XVerExtensionManager, `other/xver-paths-X.Y.json`).
Here the definitions come the same way as any other: from the resolver. fcm's
`createXverResolver` (FHIR-83) builds them from those tables — `settings.crossVersionPackage`
names the package (`DEFAULT_CONFIG`: `hl7.fhir.xver-extensions#0.1.0`), the caller installs it
and puts the resolver into its chain. The validator has no special path for them: without a
definition — no resolver, an unknown version, an unknown element, an element with no change
across versions — it is `fs1101`, as any unknown extension (Java: an error "invalid Version",
"invalid Element id", "no changes across versions" at the same place). With one, it is
checked by it as any extension; its findings on context (§5.18) and on a required binding
(§8) are warnings, as in Java (`crossVersionExtensions` names those urls;
`crossVersionExtensions: []` makes them errors). A modifier element becomes a definition with
`isModifier: true`: in `extension` it is `fs1108`, like any modifier extension there.
Differences from Java 7.0.10: a type marked `!` in the tables is used without the mark (Java
does not check such a value at all), and a child marked `!` is a slice (Java does not
recognise it); a type the target version does not have is left out and reported by fcm
(`xver-type-unmatched`).

**Modifier slot.** The root `isModifier` of an extension definition must match where the
extension stands: a modifier definition in `extension`, or one that is not a modifier in
`modifierExtension`, is `fs1108` (error, rule `extension`, key — the url; `expected` / `got` —
the slot), for every extension with a definition, a nested one with an absolute url too
(`extension.0.extension.0`) — Java's `EXTENSION_EXT_MODIFIER_Y` / `_N`. A profile of an extension
that does not restate `isModifier` keeps the one of the nearest base that states it. When a base
of the chain is not found, the chain loops or has more bases than `MAX_BASES`, whether it is a
modifier is not known: no `fs1108`, the rule is listed as not checked (reason `the base of the
extension is not found`); the missing base itself is `fs701`. Not a modifier — only when the
chain ends normally.

**One walk along the bases.** Every question about what a definition is based on — is the
extension a modifier, what does the base say about this element, does this profile derive
from that one, the chain a snapshot is merged from — is asked of one walk
(`src/converter/bases.ts`, `basesOf` / `basesOfSync`). It returns the chain, the definition
itself first, and how it ended: `root` (the last definition names no base), `missing` (a base
is named and not found), `loop` (a base is a definition of the chain already) or `long` (more
than `MAX_BASES`, 32). Only `root` proves that something is NOT among the bases; after any
other end the answer is "not known", and each caller says what it does with that — an error
for the converter, a reason in `notChecked` for a check, "not refused" for FSH. Whether a
type is the type of a resource is not such a question: the definition of the type says it
itself (`kind: resource`).

An extension of HL7 that is real is not let through by an address: its definition is
loaded. The default packages of a FHIR version — `defaultPackages` of `DEFAULT_CONFIG` —
are its core and the HL7 extensions package, as the Java validator (7.0.10) loads them:

```yaml
defaultPackages:
  "3.0": [hl7.fhir.r3.core#3.0.2, hl7.fhir.uv.extensions.r3#5.2.0, hl7.terminology.r3#6.2.0]
  "4.0": [hl7.fhir.r4.core#4.0.1, hl7.fhir.uv.extensions.r4#5.2.0, hl7.terminology.r4#6.2.0]
  "4.3": [hl7.fhir.r4b.core#4.3.0, hl7.fhir.uv.extensions.r4#5.2.0, hl7.terminology.r4#6.2.0]
  "5.0": [hl7.fhir.r5.core#5.0.0, hl7.fhir.uv.extensions.r5#5.2.0, hl7.terminology.r5#6.2.0]
```

The same three packages the Java validator CLI 7.0.10 loads for a FHIR version
(ValidationService: extensions 5.2.0, THO 6.2.0; `r4` serves R4 and R4B). `validate()`
loads nothing itself; the list says what a registry for that version is built from; the
package manager installs them (§11.2). From the terminology package (THO) the registry
takes what is a schema — its StructureDefinitions; whether a code is in a value set is
still asked of a terminology server (§5.20).

**Compared with the Java validator** (7.0.10, run on 8 resources — an unknown url, the
five let-through addresses, an allowed domain, an extension on a primitive; with and
without `-allow-example-urls` and `-extension`): the same urls are errors. Tests:
`test/cases/validator/unknown-extension.yaml`.

**What the element is.** A context names an element the way a definition does, so the
element is known under several names at once:

| `Patient.name[0].family` is | because |
|---|---|
| `Patient.name.family` | its path in the resource, without indexes |
| `HumanName.family` | its place in the schema of the type it was walked with |
| `string` | its type |

A variant of a choice is there under both names — `Observation.valueQuantity` and
`Observation.value` — and a context written `Observation.value[x]` is compared without
the `[x]`. Slices are not part of a place. A nested element defined by reference is the
element it refers to: `Questionnaire.item.item.item` is `Questionnaire.item`.

**The three kinds of context.**

| Context | Allows |
|---|---|
| `element` `Element`, `Any`, `Base` | every element |
| `element` `Resource` | a resource itself, not an element inside it |
| `element` anything else | the element that is known under that name |
| `extension` `<url>` | the extension with that url, or its `value[x]` |
| `fhirpath` `<expression>` | the elements the expression selects in the resource |

**The FHIR version** of a resource is the `version` of the definition of its type
(`Patient` of R4 core: `4.0.1`); major and minor are compared. A context with a range
that does not include the version is as if it were not there, and is not listed in
`expected`.

**Any extension may stand** on `ElementDefinition.example.value[x]`, `pattern[x]` and
`fixed[x]`: that value is data of another place. Only on the value itself — an extension
deeper inside it is checked like any other, as in the Java validator. The places are a list
of the configuration (`DEFAULT_CONFIG.freeExtensionPlaces`), and so are the interfaces a
context may name and the walk cannot judge (`DEFAULT_CONFIG.interfaces`:
`CanonicalResource`, `MetadataResource`) — neither is a list in the code
(docs/validator-config.md).

**Five definitions of the core are read the way they are used**, like in the Java
validator — entries of `DEFAULT_CONFIG.extensionContexts`, added to the contexts the
definition states (docs/validator-config.md): `structuredefinition-fhir-type` and `regex`
on `ElementDefinition.type`; `structuredefinition-normative-version` on any element;
`capabilitystatement-expectation` and `capabilitystatement-prohibited` on any element
before FHIR 4.6. `extensionContexts: []` reads every definition as written.

**A `contextInvariant`** is evaluated with the element as the focus, `%resource` as
the resource and `%extension` as the extension itself — a variable given to the engine,
not text looked for in the expression; each one has to be true, and the first that is not
is reported. It is not evaluated where no context allows the element. An expression the
engine cannot evaluate — of a `contextInvariant` or of a `fhirpath` context — is `fs602`
(warning) with the reason, once per place and expression; the rule is then not judged
(below).

**What cannot be judged is not an error.** The rule is then listed in `notChecked`
(`{ rule: 'extension', key: <url> }`) and nothing is reported:

- the version of FHIR is not known and a range depends on it — the schemas of STU3 carry
  no `version`;
- a context names an interface (`CanonicalResource`, `MetadataResource`), a type the
  registry does not have, or `profile#Path` with a profile other than the definition of
  the resource type;
- a `fhirpath` context without an engine, with an expression the engine cannot
  evaluate, with an expression that selects values and not elements, or for an
  extension on a primitive element (the engine returns the bare value, which cannot be
  told from another element with the same value);
- a `contextInvariant` without an engine, on a primitive element, or one the engine
  cannot evaluate (then with `fs602` saying why).

When one context allows the element, what could not be judged about the others does not
matter.

**Measured.** In the 17 cached packages 1578 definitions of an extension, every one with
a `context`: 3115 `element` contexts (52 with `[x]`), 4 `extension`, 4 `fhirpath`; 48
definitions have a `contextInvariant`, 13 contexts a version range. On the 583 published
examples of US Core and mCODE nothing changes. Of 1148 resources of fhir-test-cases two
get an `fs1103` — `maiden-name.json` and `ext-example-nl-profile2.json`; the Java
validator reports the same on both.

**Compared with the Java validator** (7.0.10, by running it: 20 definitions — every kind
of context, a choice, a type, a primitive type, `DomainResource`, `Resource`, two
contexts, a `contextInvariant`, a version range on the definition and on a context — each
at 15 places of an R4 resource, 300 resources): the same verdict in 295, a different one
in none. In 5 we do not judge — a `contextInvariant` for an extension on a primitive
element; Java skips it in four of them and reports it in one.

**Not done.** A resource is not tested for an interface, nor for the profile of a
`profile#Path` context. The version of FHIR of an STU3 resource is not known. A
`fhirpath` context and a `contextInvariant` are not judged for an extension on a
primitive element.

Tests: `test/unit/extension-context.test.ts`.

### 5.19 The text of a resource: `Narrative.div`

A value of type `xhtml` — the `div` of a narrative — is read as XHTML and held to
the rules FHIR gives it. The reader is our own (`src/validator/xhtml.ts`); nothing
of the platform is used. Every finding is at the place of the value
(`text.div`), rule `narrative`, with the kind of the problem as the key:

| Key | Code | What |
|---|---|---|
| `syntax` | **fs123** | the text cannot be read as XML (an `&` or a `<` written as is, a tag not closed, a closing tag of another element, a DOCTYPE with declarations of its own, nesting deeper than 500); an entity XML does not know (`&nbsp;`, `&copy;`, no `;`, `&#X…`); a CDATA section; a repeated attribute; a DOCTYPE inside the text; the root is not `div` or not in the namespace `http://www.w3.org/1999/xhtml`; an element inside in another namespace |
| `content` | **fs124** | an element or an attribute HTML in FHIR does not allow (`script`, `font`, `onclick`, a name in capitals); a block (`div`, `table`, `ul`, …) inside a paragraph, a heading, `pre`, a phrase element; a phrase element inside itself (`a` in `a`); content in `br`, `img`, `hr`, `area`; an element where its parent does not take it (`li` outside a list, text directly in `table`, `td` outside a row) |
| `url` | **fs125** | an address (`a.href`, `area.href`, `img.src`, `img.longdesc`, `blockquote.cite`, `q.cite`) that is empty, has a character an address may not have (a space, `"`, `<`, `{`), is a `data:` address without data or with a bad media type; a link that runs a script (`javascript:`, `vbscript:`, read as a browser reads it — case, leading spaces and line breaks do not hide it) or is a `urn:` / `cid:` name |
| `link` | **fs126** | a link `#x` (of `a` or `area`) or an image `#x` that leads to nothing |
| `empty` | **fs127** | no text that is not white space, and no image — `txt-2` |

**One finding for one problem.** The same message is given once per text, however
many times the problem occurs; a text that cannot be read is checked no further.
The Java validator gives an error of its own and often also `txt-1` for the same
thing; the numbers of errors differ, the verdict is the same.

**Where a link may lead.** `#x` is looked up among the `id` of any element of the
resource (the resource itself, a contained one, any data type), the `id` of any
element of any narrative in it, and — for a link, not for an image — the `name` of
an anchor `<a name>`. As written, then percent-decoded. Not found there: in the
resource that contains this one, and — for a link — in the Bundles around it.

**What is not checked.** A link to another place (`Patient/1`, `http://…`), the
language sections of a text and repeated ids (warnings of the Java validator), the
extensions a profile may put on a narrative (`xhtml-ctrl-*` of the official suite).
`txt-1` and `txt-2` stay off by default (§5.7): what they say is said here, in code.

**Settings.** `skip: [{ rule: 'narrative' }]` — the text is not read at all;
`skip` / `severity` with `key` — one kind (`url`, `link`, …).

**Compared with the Java validator** (7.0.10, run on 161 resources made for it —
every rule above, right and wrong): the same verdict in all. On the 583 published
examples of US Core and mCODE the only findings are `fs126` in two US Core 6.1.0
Bundles, where Java reports the same links.

Tests: `test/unit/narrative-xhtml.test.ts` (with the table of the 161 resources and the
answer of Java, `test/cases/narrative/java-7.0.10.json`).

---

### 5.20 A terminology engine that asks servers

`validate` asks no engine: a binding is a deferred check (§12). `createTerminology`
is a ready engine for `resolveDeferred` that asks FHIR terminology servers the way the
Java validator does (`-tx`, `-txCache`).

```yaml
servers:                         # the chain, asked in order
  - url: https://tx.my.org/fhir  # a server: ValueSet/$validate-code is appended
    systems: [http://my.org/cs]  # optional: ask it only about these systems
    valueSets: [http://my.org/vs] #   or these value sets (prefixes; either is enough)
    timeoutMs: 5000              # default DEFAULT_TERMINOLOGY_TIMEOUT_MS (10 s)
    batchSize: 100               # default 100; 1 — one question per request
    headers: { Authorization: Bearer … }
    messageIds:                  # optional: the ids this server names its messages by;
      systemIsValueSet: [MY_ID]  #   default DEFAULT_TERMINOLOGY_MESSAGE_IDS (tx.fhir.org)
  - url: https://tx.fhir.org/r4  # DEFAULT_TERMINOLOGY_SERVER — asked only when named
cache: ctx.cache                 # optional: the cache the answers are kept in, in memory —
                                 #   default one of the engine's own; `false` — nothing is kept
fileCache: fileTerminologyCache('.cache/tx')   # optional: answers kept between runs
ttlMs: 86400000                  # optional: an answer older than this is asked again
concurrency: 8
```

- **One question per distinct value.** The `Parameters` of `ValueSet/$validate-code`:
  `url` (the value set), and the value as `code` + `inferSystem` (a `code`), `coding`
  (a `Coding`) or `codeableConcept`. A `Coding` without a `system` is not asked (the
  server cannot judge it).
- **Questions in batches.** Only the questions the cache cannot answer go out, the same
  question once, `batchSize` to a request: `POST <url>/ValueSet/$batch-validate-code`, a
  `validation` parameter per question (its `resource` — the `Parameters` above); the
  answer is a `validation` per question, in order, each a `Parameters` or an
  `OperationOutcome` (unknown). This is how the Java validator and the IG Publisher ask
  tx.fhir.org. A server without the operation (`404`, `405`, `501`) is asked one
  question at a time — `POST <url>/ValueSet/$validate-code` — for the rest of the life
  of the engine. A `400`, an answer that is not `Parameters` or one of another length is
  no answer for that batch — every question of it is *unknown*, with the reason — and
  does not turn the batch operation off. A
  `Bundle` of type `batch` is not used: tx.fhir.org and tx-dev.fhir.org answer it with
  `404` (checked by running, 2026-12; a 2024 chat thread says it worked then).
- **The answer.** `result: true` — in the value set. `result: false` — not in it when
  the server says so (`not-in-vs`) or names no error; with other errors only (an
  unknown code system, a version the server does not have) the answer is *unknown*.
  A wrong `display` is what the server reports as `invalid-display`, nothing else: the
  server knows the other spellings and designations, a string comparison here does not.
  The type of an issue (`not-in-vs`, `invalid-display`, `invalid-code`, `invalid-data`,
  `not-found`) is a coding of `http://hl7.org/fhir/tools/CodeSystem/tx-issue-type`
  (`TX_ISSUE_TYPE_SYSTEM`) in `details`. A coding of another system — a server's own
  remark, even with the same code — is not a type and decides nothing.
- **The chain.** An element is a server or any `TerminologyEvaluator` (the value sets of
  a package, say). The first definite answer — in or not in — is the answer; no
  connection, a timeout, an error status, a reply that is not `Parameters`, an engine
  that throws or says `unknown` pass the question on. Every *unknown* carries its reason
  (`https://tx…: HTTP 500`, `engine: …`); the reasons of the chain are joined. No one can
  tell — the check is listed in `notChecked` with that reason (§5.1), not reported and not
  passed silently.
- **The cache.** A definite answer is kept by value set + type + value, with the server
  that gave it and the time it was given; every answer of a batch is kept on its own. In
  memory they are in a cache of `@atomic-ehr/core/runtime` (`cache`: the one given — the
  cache of the context, `provideTerminology` gives it — or one of the engine's own),
  namespace `fhirschema.terminology`, at most `TERMINOLOGY_ANSWERS_KEPT` of them, under a
  key of the engine: two engines over one cache ask different servers and do not answer for
  each other. Nothing is kept by the module. `fileCache` keeps them between runs:
  `fileTerminologyCache(dir)` keeps a file per
  question and a new engine reads it — runs without the network;
  `jsonTerminologyCache(file, { record })` keeps them all in one JSON file, read into
  memory on the first question and, with `record`, written back sorted — the recorded
  answers of the tests live in the repository this way
  (`test/cases/validator/terminology-tx.answers.json`; `TX_RECORD=1` asks the server again). An unknown answer is
  not kept. A file that is not there is an empty cache; one that cannot be read or is
  not JSON is an error with its cause — a broken cache is not read as no cache. A save
  writes only what this cache answered since its last save, over what is on disk then, one
  save per file at a time — caches over one file lose nothing, in one process or in several,
  and an older answer never overwrites a newer one. The lock is a file beside it
  (`<file>.lock`), created exclusively and removed when the save is done; nothing is kept by
  the module. A save waits for it `lockWaitMs` (default `TERMINOLOGY_FILE_LOCK_WAIT_MS`); a
  lock that stays longer is an error that names it, and the answers are saved by the next
  `save()`. With `ttlMs` an answer older than that is asked again and replaced; without
  it an answer is kept for good.
- **`CapabilityStatement.format`.** Up to R5 it may say `xml`, `json` or `ttl`, yet it is
  bound to `mimetypes`, which holds none of them. Those three are not asked about there,
  as in Java (`isFormatShortcut`); a mime type in the same list and the same word under
  another element are. The exception is an entry of `bindingExceptions` in
  `DEFAULT_CONFIG`, not code:

  ```yaml
  bindingExceptions:
    - valueSet: http://hl7.org/fhir/ValueSet/mimetypes
      type: CapabilityStatement      # the type that owns the element
      path: format
      values: [xml, json, ttl]
      beforeFhirVersion: "6"         # R6 binds format to a set that has them
  ```

  A setting `bindingExceptions` replaces the list; `[]` asks about every value.

**Compared with the Java validator** (7.0.10; the official suite run against
`tx-dev.fhir.org`, the server of the Java tests): the verdict agrees in 1131 of 1480 runs,
was 1116; the misses went down from 350 to 334. Asking in batches (a fresh cache) gives
the same findings in every run as asking one question at a time. Two known differences: a profile that
binds an element to a value set of its own which accepts a `display` — the binding of
the base still applies here and the server reports the display (Java replaces the base
binding); a code system version the server does not have — unknown here, an error in Java.

Tests: `test/unit/terminology.test.ts` (no network: a `fetch` that answers as
tx.fhir.org does).

---

### 5.21 A code is checked against its code system

A binding asks whether a code is in a value set (§5.20). A `Coding` that no binding
judges — the element has no binding, or only an `example` one — is still a claim: this
code exists in this system and is shown this way. The Java validator checks it against
the code system (`CodeSystem/$validate-code`), and so do we.

```yaml
# Observation.component.code has no binding of its own in this profile
component:
  - code:
      coding:
        - system: http://loinc.org
          code: "44250-9"
          display: Little interest or pleasure in doing things   # LOINC says otherwise
```

- **What is asked.** Every `Coding` with a `system` and a `code` — on its own or as a
  `coding` of a `CodeableConcept` — unless a `required`, `extensible` or `preferred`
  binding asks about that very value (§5.20 judges the display there). A deferred
  check of its own kind: `{ type: 'code', path, value: { system, code, version?,
  display? }, rule: { rule: 'code' } }` — no address, so `skip` and `severity` of the
  rule `code` apply to it as a whole.
- **The codings of a concept under a binding wait for the binding.** The binding of a
  `CodeableConcept` asks about the concept, not about each `coding` of it. When no
  binding of the concept answers `in` — it answers `not-in`, or cannot tell — nothing
  has judged the codings: is the code one of its system, is the display right. So a
  `coding` of a bound concept is collected as the same check with one more field,
  `within` — the path of the concept — and `resolveDeferred` asks the bindings first:
  a coding whose concept some binding found in its value set is not asked and leaves
  nothing behind (not in `deferred`, not in `notChecked`); any other is asked about
  its code system, and what is found (`fs504`, `fs505`, `fs507`, `fs508`) is at the
  coding, beside the finding of the binding. An engine that takes a batch is therefore
  called once for the bindings and the codes that wait for nothing, and a second time
  only when some coding waited and was not answered for. Several results answered at
  once keep apart: a binding speaks for the concept at its place in its own result.
  The Java validator asks about every coding of a concept (`checkCodedElement`) and
  sends the display only when the binding did not pass
  (`validateBindingCodeableConcept`); limit: when a binding says `in` we do not ask
  about the codings again — asking would double the questions. A server that says `in`
  knows the code system; an engine that answers from the value set alone
  (`localTerminology` over a list of codes) says `in` for a code the list names and its
  system does not have, and nothing reports that code then (`no.gastronet` of the
  official suite). A `Coding` or a `Quantity` under a binding of its own is
  left to that binding, as in Java. A code its system describes by a pattern — `NNxxx`
  of `v2-0203`, where `xxx` is a country code — is not a code of the system as the
  server sees it (`NNFIN`), so it is `fs505`; the Java validator accepts such codes by a
  rule in its code (`ValueSetValidator.findSpecialConcept`), and there is no such rule
  here.
- **A Quantity too.** A `Quantity` names a code of a code system the same way, by its
  `system` and `code` — a unit of UCUM, a currency — and is asked the same question when
  no binding of the element judges it: `{ system, code }`. Its `unit` is how a person
  reads the amount, not a display of the code, and is not part of the question. The type
  is `Quantity` or one based on it (`Age`, `Duration`, `Count`, `Distance`…), told by the
  chain of bases of the type, not by a list of names. An unknown unit is `fs505` at the
  Quantity; a relative system is `fs506` at `….system`. The Java validator does this for
  an element whose type is `Quantity` itself (`checkQuantity`); we do it for the types
  based on it as well. A Quantity with a `code` and no `system` is not asked. For a
  `Coding` and a `Quantity` the name of the type is enough; the definition of a type is
  read only to learn what another type is based on.
- **A binding judges a place, not an object.** What a binding judges is noted by its place
  in the resource (the path), for the resource being walked. The same object written at
  two places — a program may build a resource that way — is left to the binding only
  where the binding is, and is asked about its code system at the other place; so are the
  codings of a CodeableConcept written both under a binding and beside it.
- **How.** `createTerminology` asks `POST <url>/CodeSystem/$validate-code` with the
  `coding` alone (no `url`); in a batch, a `validation` without `url` in
  `ValueSet/$batch-validate-code` (both checked by running against tx-dev.fhir.org,
  2026-12). The same value is asked once; the answers are cached with the others.
- **The answer.** `invalid-display` from the server — `fs504` (`expected`: the display
  of the code system, `got`: the one written). `invalid-code` — `fs505`, the code is not
  in the system (`expected`: the system, `got`: the code). A system the server does not
  know (`not-found`) — no finding: nothing was judged.
- **The address of the system.** A `system` that is not absolute (`http:`, `https:`,
  `urn:`) is `fs506` at `….system`, found by the walk without a server; the code system
  is then not asked (a binding still is). A `system` the server says is a value set
  (issue `invalid-data`, named by one of the server's message ids for it —
  `messageIds.systemIsValueSet` of the server, by default the id of tx.fhir.org,
  `Terminology_TX_System_ValueSet2`) is `fs507` at `….system`. The ids are a setting of the
  server, not of the validator: the engine is built without one. A server that names the
  message otherwise lists its ids; an id it does not list is not read that way, and the
  answer is then *unknown* — said, not guessed. A `system` that is the url of a code system
supplement is `fs508` at `….system` ("The CodeSystem.url for a supplement SHALL never
appear in a Coding.system", FHIR, Code System Supplements); the engine says so with
`supplementAsSystem`. All three rule `code`; without a `code` nothing is said, as in Java.
- **Once per value.** A display a value has wrong is said once, however many bindings
  (a profile and its base) asked about the value: `fs504` is kept once per path
  (one value has one display written).

**Compared with the Java validator** (7.0.10): on 583 published examples of US Core and
mCODE the check finds 37 wrong LOINC displays in 8 examples (PRAPARE, PHQ-9, Hunger Vital
Sign, ADI…); Java reports the same `Wrong Display Name` there (run on two of them). The
official suite against tx-dev.fhir.org: the verdict agrees in 1166 of 1480 runs (was
1132), the misses went from 334 to 300; with `fs506`, `fs507` and one `fs504` per value,
1168 (misses 298) — `code-wrong-system-vs` and `mr-covid-bnd1` agree now. Run on nine
resources of our own (a relative system with and without a binding, in a
`CodeableConcept`, without a code, `urn:`; a value set as the system with and without a
binding): the same findings, except a value set as the system of a Coding a binding
judges — Java reports it, we do not (the binding asks the value set, not the system).
Java does not ask about `hl7.org/fhir/test…` and `example.org` systems, we ask and the
server does not know them.

Tests: `test/unit/code-system-check.test.ts`.

**A value set that takes only active codes.** `localTerminology` — the engine over the
ValueSets and CodeSystems given to it, no server — reads `ValueSet.compose.inactive`.
`false` says the inactive codes of the included systems are not in the value set
(FHIR: "if inactive = false, the inactive codes will not be included in the expansion");
absent or `true` leaves them in, as before.

| | |
|---|---|
| inactive | a concept with the property `inactive` = `true`, or `status` = `inactive` or `retired` |
| which property | the code of the property, when the CodeSystem declares it without a `uri`; when it declares a `uri`, that is `http://hl7.org/fhir/concept-properties#inactive` (or `#status`) |
| active | everything else — `deprecated` too ("deprecated does not mean inactive") |
| the CodeSystem is given with content `complete` | its inactive codes are out: of a whole system and of a list of codes alike (`not-in`, `fs501` for a required binding) |
| the CodeSystem is not given, or not complete | a listed code is not judged: `unknown` with the reason, so the next engine is asked or the binding is in `result.notChecked` |
| the CodeSystem states no version and the coding names one | a listed code is not judged either — which codes are active was read from that CodeSystem, and whether it is the version named is not known; a code not listed is `not-in` all the same |

This is the rule of the Java validator (`CodeSystemUtilities.isInactive`), except that the
extension `structuredefinition-standards-status` = `withdrawn` on a concept, which Java
takes for inactive as well, is not read. In the official suite `inactive-inactive-active`
and `inactive-retired-active` agree now. Tests: `test/unit/local-terminology.test.ts`.

**A code against a code system that was given.** `localTerminology` answers the question
about a code system too — a Coding no binding asks about — from the CodeSystem given under
the `system` of the Coding, without a server:

| the CodeSystem under the `system` | answer |
|---|---|
| not given, or given in several versions and the Coding names none | `unknown` — the next engine is asked |
| a supplement: content `supplement`, or it names what it `supplements` | `not-in` with `supplementAsSystem` — `fs508` at `….system` |
| content other than `complete` | `unknown` |
| complete, the code is not among its concepts (nested ones too; case folded when `caseSensitive` is `false`) | `not-in` — `fs505` |
| complete, the code is there, no `display` written | `in` |
| complete, the code is there, a `display` written | `unknown` with the reason: displays are not looked at here, the next engine judges it (`fs504`) |

A supplement is told as the Java validator tells it (`CodeSystem.content` or
`CodeSystem.supplements`). A Coding that names a `version` is judged by the CodeSystem of
that version, and by none when it was not given. Limit: a Coding under a binding of its
own, and a coding of a concept a binding found in its value set, is not asked about its
code system (§5.21, "What is asked"), so a supplement as the system of such a code is not
reported. In the official suite
`supplement-1`, `supplement-1a`, `supplement-1b` and `cs-filter-bad` agree now.
Tests: `test/unit/local-terminology.test.ts`.

---

### 5.22 An id is unique within its resource

FHIR ("Internal Id Scope", on the page of `Element`): "The id SHALL be unique within a
given resource. The uniqueness boundary extends into contained resources, i.e. a contained
resource cannot have the same id as any element in the resource that contains it or any
other contained resource. The uniqueness boundary is broken at Bundle.entry.resource and
Parameters.parameter.resource".

The walk notes the id of each element it passes, by its place (`noteElementId`,
`src/validator/state.ts`), and the ids are compared once the resource is walked
(`checkIdsAreUnique`, `src/validator/resource.ts`). A resource has one set of ids: the `id` of each of its
elements — what `_field` says of a primitive is the id of the element at `field` —, the
`id` of each of its contained resources, and the ids of the elements of those. The second
holder of an id, and each later one, is `fs217` at its own path, with the id as `got` and
the path of the first holder in the message. The rule is `{ rule: 'unique-id' }`, without
an address; `skip` turns it off.

| Case | Result |
|---|---|
| the `id` of the resource itself | not in the set: `Patient.id = "p"` and an element with the id `p` are fine |
| an object under a property no schema names (`fs201`), `contained` of a resource that has none included | not an element: the walk does not pass it, so its `id` is not compared |
| one JavaScript object in two places | counted by place, as after a round trip through JSON: in the place of an element and under a property no schema names it is one element; in the places of two elements it is two, and the second is `fs217` |
| an `id` that is not a string | not compared: its type is the error |
| an element walked more than once — on trial against the profiles of its type, or as the target of a reference validated against a profile | counted once: a trial notes into a state of its own |
| a resource that is carried and not contained — an entry of a Bundle, a parameter, any element of a resource type | a set of its own, checked when that resource is walked |
| an element named `contained` that is not the `contained` of a resource | carries resources, as the row above |
| a place named in `settings.idScopes` | what it holds has a set of its own; the element at the place itself is outside. When the place repeats, each item has its set; an element under two places belongs to the nearest |

`DEFAULT_CONFIG.idScopes` is `['StructureDefinition.snapshot']`: a snapshot repeats the ids
of the differential, in every published definition. A place is written as a context writes
one: the type of the resource the element is in (for a contained resource its own type),
then the names — no indexes, no `[x]`.

Compared with the Java validator (its source, `InstanceValidator`): it empties its ids at
`StructureDefinition.snapshot` for the same reason ("a known issue in the spec, that ids
are duplicated in snapshot and differential") and does not count the id of the resource
itself. It keeps the ids of contained resources apart from those of elements, so a
contained resource with the id of an element of its container passes there; the
specification says one set, and we report it. In the official suite the rule speaks in
five runs, the five where Java reports a duplicate id (`contained-resource-duplicate`,
`patient-dupl-id-1`, `mr-single-two-groups`, `patient-duplicate-contained`,
`mni-patientOverview-bundle-example1b`); no other run of the 1480 changed, and none of the
586 examples.

---

### 5.23 Additional bindings

An element may carry, beside its binding, a list of additional ones
(`ElementDefinition.binding.additional`): "Additional bindings do not replace the main
binding but provide more information and/or context". Each has a `purpose`, and the
purposes that are rules for an instance are asked beside the main binding, as a binding
of the strength the purpose says:

| `purpose` | asked as | FHIR (CodeSystem `additional-binding-purpose`) |
|---|---|---|
| `maximum` | `required` | "A required binding, for use when the binding strength is 'extensible' or 'preferred'" |
| `required` | `required` | "This value set is used as a required binding (in addition to the base binding (not a replacement), usually in a particular usage context)" |
| `extensible` | `extensible` | "This value set is used as an extensible binding (in addition to the base binding (not a replacement), usually in a particular usage context)" |
| `preferred` | `preferred` | "This value set is preferred in a given context" |
| `minimum`, `candidate`, `current`, `ui`, `starter`, `component` | not asked | they say what a system supports or shows, not what an instance may hold |

The table is `ADDITIONAL_STRENGTH` in `src/validator/bindings.ts`; it is the table of the
Java validator (`convertPurposeToStrength`). An entry becomes one more deferred check of
the same shape as the main binding (§12): the same rule `binding` of the same element, so
`skip`, `severity`, `bindingExceptions` and the `versions` manifest reach it; the same
findings — `fs501`, `fs502`, `fs503` — with the value set of the entry as `expected`.
The main binding does not have to be one that is asked: an `example` binding with a
`required` additional one asks the additional one only.

- **An entry with a `usage` is not asked.** FHIR: "The information to decide whether a
  usege context applies is usually outside the resource, determined by context… This
  specification does not define exactly how the context is determined". Nothing here
  tells the validator the context, so such an entry is left out rather than guessed. The
  Java validator takes the context from a setting of the run, and by a convention of its
  own from the resource; in the official suite five runs differ for this.
- **`any` is not read** — every repeat is asked; the Java validator does not read it
  either.
- **`maximum` is asked whatever the main binding is.** FHIR: "The maximum allowable value
  set, for use when the binding strength is 'extensible' or 'preferred'… This defines a
  'required' binding over the top of the extensible binding". The Java validator checks it
  only under an `extensible` main binding, and only when the value is not in the main
  value set; here it is a required binding of its own. So a value under a `preferred`
  binding with a max value set is an error when it is outside the max value set — in R4
  `Patient.communication.language` (preferred `languages`, max `all-languages`) is such an
  element. A CodeableConcept that holds a text and no coding is judged as under any
  required binding: by the engine that answers (a terminology server says it is not in the
  value set). In the official suite `ips-link` and `ips-link-xml` get this finding
  (`communication.language` is `{ "text": "en-NZ" }`); Java does not report it.
- **A `key` replaces.** An entry with a `key`, stated again with the same key by a schema
  that derives from the one that stated it, is replaced, as `mergeAdditionalBindings` does
  for a snapshot: only the entry of the derived schema is asked. A slice of the derived
  schema replaces it for the items of the slice. Entries without a key are all asked.
- **The cross-version extension is read.** A profile of R4 / R4B may write an entry as
  `http://hl7.org/fhir/5.0/StructureDefinition/extension-ElementDefinition.binding.additional`
  (parts `purpose`, `valueSet`, …). The converter keeps it as the extension it is, so that
  schema → StructureDefinition gives it back unchanged; `additionalBindings(binding)` in
  `src/converter/binding.ts` reads the entries of both spellings, and the validator asks
  that.
- **An `id` on the extension does not switch the rule off.** A max / min value set or a
  tools `additional-binding` extension that carries an `id` (on itself or on a part) is
  kept by the converter as the extension it is — an entry has no place for the id — and
  so is not in `additional`. `additionalBindings` reads those too, without the ids: the
  id says nothing about the rule. Another field beside the value (`_valueCanonical`, a
  part the entry does not have) still leaves the extension unread.
- **An additional binding alone does not make the value a bound one.** A Coding under an
  `example` binding with an additional one is still asked about its own code system
  (§5.21): the additional binding is "in addition", it judges membership in its value set
  and nothing else.

**A concept without a coding under a required binding.** FHIR, "Terminology Binding":
"The following rules apply when required bindings are used with the CodeableConcept
datatype: at least one Coding element SHALL be present; one of the Coding values SHALL be
from the specified value set; text can be provided as well, and is always recommended,
but is not an acceptable substitute for the required code." No terminology engine is
needed to tell that, so it is told during the walk and not deferred:

| | |
|---|---|
| the value | a `CodeableConcept` with no `coding`: absent, `null` or an empty list — `text` alone, or nothing |
| the binding | `required`: the main one, or an additional one whose purpose is `required` or `maximum` |
| the finding | `fs501` at the concept, rule `binding` of the element, `expected` the value set (with the version of `settings.versions`), `got` the value |
| the question | not deferred: the answer is known, and an engine would only say it a second time |
| not touched | `extensible` and `preferred` bindings (the specification states no such rule for them; they are asked as before); a `Coding` or a `code`; a value of another shape (a `coding` that is not a list is asked as before — its shape is another finding) |

Until now this depended on the engine: a server answered `not-in`, `localTerminology`
answered `unknown`, and with no engine nothing was said. Java reports the same without
asking the server ("No code provided, and a code is required from the value set …"); for
an `extensible` binding it warns, or errs when there is a max value set — we leave that to
the engine.

Tests: `test/unit/additional-bindings.test.ts`.

## 6. Primitives

FHIR R6 primitive set is **hardcoded**. The translator silently drops
`kind: primitive-type` `StructureDefinition`s; the validator never consults
them.

The primitive tree, as the validator sees it:

```
JSON boolean
  └── boolean

JSON number
  ├── integer (int32: -2147483648..2147483647)
  │   ├── unsignedInt (>= 0)
  │   └── positiveInt (> 0)
  └── decimal

JSON string
  ├── string                    (non-empty, non-whitespace)
  │   └── markdown              (same as string)
  ├── code                      (no leading/trailing whitespace; single-space separators)
  ├── id                        ([A-Za-z0-9-.]{1,64})
  ├── uri                       (non-empty, no whitespace: the regex of FHIR is \S*)
  │   ├── url                   (same)
  │   ├── canonical             (same; `|version` and `#fragment` are not parsed here)
  │   ├── oid                   (urn:oid:...)
  │   └── uuid                  (urn:uuid:...)
  ├── base64Binary              (RFC 4648: groups of four, `=` only at the end; whitespace passed over)
  ├── date                      (yyyy / yyyy-mm / yyyy-mm-dd)
  ├── dateTime                  (date + optional time + optional tz)
  ├── instant                   (full dateTime + required tz)
  ├── time                      (hh:mm:ss, no tz)
  ├── integer64                 (64-bit int serialised as STRING)
  └── xhtml                     (XHTML narrative)
```

### 6.1 No-empty rule

FHIR forbids empty primitives. The validator enforces three flavours of this
rule **inline**, replacing the equivalent FHIR FHIRPath invariants that the
translator strips:

- empty strings (`""`) → `fs117`
- empty objects (`{}`, non-root) → `fs208` (unexpected-empty-object)
- empty arrays (`[]`) → `fs209` (unexpected-empty-array); a too-few non-empty
  array (`length < min`) is `fs303`

The invariant that encodes this same rule (`ele-1`) stays in the schema but is
not evaluated: `DEFAULT_CONFIG` skips it (§5.7), which avoids double-firing and
a FHIRPath call per node. See §14.

### 6.2 Two-level validation

1. JSON type check (`fs101..103`) — wrong JSON type for the declared FHIR
   primitive
2. Literal check (`fs104..123`) — wrong format for the JSON value

We always emit the most specific code; if JSON type is wrong we never run
the literal check.

### 6.3 Why not honour the FHIR primitive `StructureDefinition`s

From the design conversation:

> "FHIR-defined regexes are inconsistent across versions and frankly often
> wrong. Their `system` types vs primitive types are not equivalent. Their
> constraint expressions on every primitive are not perf-friendly to
> interpret via FHIRPath. So we own the primitive semantics."

User-defined primitives (profiles that declare `kind: primitive-type` for a
new code) are **not** supported. This is a design boundary.

---

## 7. Primitive extensions (`_field`)

In FHIR JSON a primitive is two properties: the value in `field`, its id and
extensions in the sibling `_field`. Both describe ONE element, and the
validator walks it as one — a pair `{ value, _field half }`:

| JSON | The element |
|------|---------|
| `birthDate: "1970-01-01"` | value only |
| `birthDate: "1970-01-01"`, `_birthDate: { extension: [...] }` | value + extensions |
| `_birthDate: { extension: [...] }` (no `birthDate`) | extensions only |
| `given: ["au", null]`, `_given: [null, { extension: [...] }]` | two elements: element i is `given[i]` + `_given[i]`, `null` fills the half an element does not have |

How the pair is walked (`walkPrimitiveField` builds the pairs, `walk` takes one):

- **One element, walked once.** `walkObject` meets `field` or `_field`,
  whichever comes first, and walks the element; the other property is not
  walked again.
- **The number of elements of a repeating primitive is the number of
  positions**: the longer of the two arrays. `min` / `max` (`fs302`, `fs303`)
  and `required` count those. `given: ["a"]` with `_given: [null, {...}]` is
  two elements.
- **Arrays of different length are allowed.** A position past the end of the
  shorter array is the same as a `null` there. (The Java validator allows it
  too.)
- **An element with neither half is `fs402`** — `null` on both sides, or `null`
  on one and nothing on the other: `given: ["a"]`, `_given: [{...}, null]` →
  `fs402` at `given.1`. An `id` alone is content: such an element is not empty.
- **The value half that is absent is not checked**: no format, no binding, no
  pattern / fixed, no invariant for it. A required binding still wants a code:
  an element with extensions only is `fs501` (§15). It is a warning, not an
  error, when one of the extensions is a cross-version one —
  `http://hl7.org/fhir/<N.N>/StructureDefinition/extension-…`: that is how a code
  of another FHIR version is carried where this version has none for it. Only
  the url is looked at, as the Java validator does ("Though a code is required,
  no code has been provided; instead, an alternative code … is provided in the
  cross-version extension").
- **The `_field` half is an `Element`** (id + extension[]) and is walked under
  the same element rules, at its own path. Anything else there is `fs401`. The
  definition of `Element` is the one the context resolves, in the package of the
  schema asking (schema path step `root` via `_field`) — no shape is written into
  the validator. A context without `Element` still checks what the element's own
  schemas write on `id` / `extension` (required, excluded, slices, the type of
  each — an extension needs `Extension`, else `fs701`), and only what Element alone
  would say (the keys no schema of the element names) is not walked; `notChecked`
  says so: rule `primitive-extension`, with the reason.
- **What a profile says about the `id` and the extensions of the element is
  applied to `_field`.** Such rules are written on the element, next to the
  rules for its value (`Patient.birthDate.extension:style`,
  `Patient.birthDate.id`); for the walk of `_field` the element's schema nodes
  are reduced to that part — the children `id` and `extension`, and those two
  names in `required` / `excluded`:

  | In the profile | Data | Issue |
  |---|---|---|
  | `birthDate.extension:style` max 1 | two `style` extensions in `_birthDate` | `fs902` at `_birthDate.extension` |
  | `birthDate.extension:style` min 1 | `_birthDate` has other extensions only | `fs902` at `_birthDate.extension` |
  | `birthDate.extension`, slicing `closed` | an extension that is in no slice | `fs901` at `_birthDate.extension.1` |
  | `birthDate.extension` min 1 | `birthDate` without `_birthDate`, or `_birthDate` without extensions | `fs301` at `_birthDate.extension` |
  | `birthDate.id` max 0, `birthDate.extension` max 0 | `_birthDate.id`, `_birthDate.extension` | `fs207` |

  The address of the rule is the one in the profile
  (`{ rule: 'slicing', schema, path: 'birthDate.extension', key: 'style' }`), so
  it is switched off like any other. The rules for the value — type, pattern,
  fixed, binding, invariants, and a child named `value` — are not applied to
  `_field`. A repeating primitive: each position is its own element
  (`name.0._given.1.extension`).
- **A rule written one level deeper, under the `value` of a primitive element, is
  not applied.** SDC writes
  `Questionnaire.item.required.value.extension:requiredExpression` with max 1
  (and the same for `repeats`, `readOnly`, `answerValueSet`). The snapshot has
  such a place — the primitive type has `id`, `extension`, `value` — but JSON
  does not: the value is a bare JSON value and the extensions of the element
  are in `_field`, where the rules written on the element itself apply. Which
  of the two the author meant cannot be told, and the HL7 Java validator
  applies no such rule: a Questionnaire with two `cqf-expression` extensions in
  `_required` passes. So nothing is reported, and the result lists the rule in
  `notChecked`:

  | Under `value` | Listed |
  |---|---|
  | a slice of `extension` (or `id`) | when the element has a `_field` half, or the slice is required (min ≥ 1) — `{ rule: 'slicing', schema, path: 'item.required.value.extension', key: 'requiredExpression' }` |
  | `extension` / `id` required or prohibited | for every such element that has a value or a `_field` — `{ rule: 'required' \| 'excluded', schema, path: '….value.extension' }` |

  The extension itself is validated by its own definition all the same. In 17
  packages: the four places in SDC 3.0.0, nowhere else.
- `_field` on an element that is not a primitive is `fs401`; on a value of a
  system type (`_id`, `_url`) — `fs403`, skipped by default.

Paths stay those of the JSON, so an issue points at what the author wrote: the
value and the element as a whole are at `field[.i]`, the content of the
extensions at `_field[.i]…`.

**`null` anywhere else is `fs213`.** "Properties never have null values" (FHIR
json.html); the pair of arrays above is the one exception. `birthDate: null`
(with or without `_birthDate` — an element without a value is written as
`_birthDate` alone), `maritalStatus: null`, `contact: [null]` are errors, rule
`empty`. An array property that is `null` stays `fs203`.

**What a definition may ask of an element without a value.** An element that has
extensions and no value is legal FHIR. A definition can narrow that, and both rules
are checked only on such an element — one that is present and has no value:

| The element states | An element without a value | Issue |
|---|---|---|
| `mustHaveValue: true` | is an error: extensions are not enough | `fs404`, once, however many schemas of the set state it |
| `valueAlternatives: [url, …]` | has to carry at least one of the listed extensions | `fs405`, `expected` — the list, `got` — the extensions that are there; one for each list that is not met (a type and a profile may list different ones) |
| both | both hold: an alternative does not stand for the value | `fs404`, and `fs405` when no alternative is there |

An element that is absent is the business of `required`; one with a value needs no
alternative; `mustHaveValue: false` and an empty list ask for nothing. Each item of a
repeating primitive is judged by itself, at its own path. Both codes belong to the rule
`primitive-extension`, addressed by the schema and path of the element that states
them: `skip` and `severity` work as for `fs401`.

Where it comes from: the fields are native to an R5 ElementDefinition; an R4
definition states them with the cross-version extensions (§3.2). In an R5 definition
the extensions are not read — the fields are the way to say it there.

**Compared with the Java validator** (7.0.10, run on 12 profiles — R4 with the
extensions, R5 with the fields and with the extensions — against 12 resources each:
`Patient.active`, `Patient.name.given` in a list, `Patient.birthDate`; a value, the
listed extension, another one, an `id` only, nothing): what the two rules find is the
same in all 144 pairs. Java reads the extensions in R4 only, like us. On the element
with an `id` only Java also fails `ele-1`, which is skipped here by default
(`DEFAULT_CONFIG`) — 12 of the pairs. Tests:
`test/unit/value-demanded.test.ts`. In the 17 measured packages no row states either.

Not done: a slice of a repeating primitive is matched by the value alone; an
invariant written on the element is not evaluated for an element that has only
`_field` (§5.1).

---

## 8. Arrays and cardinality

A field with `array: true` in any overlay is an array field. The shape rule
is strict (FHIR JSON does not single-collapse arrays):

- `array: true`, value is scalar → `fs203` (expected array)
- `array: false` (or omitted), value is array → `fs203` (expected scalar)

Cardinality lives on the element. After the array/scalar check:

- `arr.length < tightest_min` → `fs303`
- `arr.length > tightest_max` → `fs302`

Each item is then validated as if it had `array: false` (we strip `array`
in the overlay before recursing).

---

## 9. Polymorphic elements (`value[x]`)

Choice elements are encoded as N sibling concrete elements + one virtual
parent carrying `choices: [...]`. The validator enforces:

- At most one of the `choices` keys may be present (`fs802`).
- The present key must be in `choices` (otherwise `fs201` — unknown element
  — fires naturally because no overlay describes that key).
- If the parent has `min: 1`, exactly one must be present (`fs301`).
- The **literal** virtual parent key (e.g. `value`, `deceased`) is **not a
  valid FHIR JSON field** — only the concrete variants are. Data that
  contains the literal key (`{deceased: ...}`) emits `fs201` at the
  literal-key path. Implementation: `findChildOverlays` skips overlay
  element-defs whose `choices` array is set, so the virtual parent is
  invisible to data-key resolution (it remains visible to the choice-group
  collector — see §9.1, §9.2).

### 9.1 Constraining choices in profiles

A profile that narrows `value[x]` from 10 types to 2:

```jsonc
{
  "elements": {
    "value": { "choices": ["valueString","valueInteger"] }
  }
}
```

is enforced by the **intersection** of `choices` across overlays: a variant
key is allowed only if every overlay that declares `choices` includes it.
This is the only place the validator intersects sets (everywhere else we
union); the rationale is that a profile can only **narrow** polymorphic
options. A present variant that fails the intersection emits `fs801`
invalid-choice-type.

### 9.2 Required choice satisfaction

If the virtual parent (e.g. `value`) is in `required[]`, it is satisfied by
the presence of **any** variant key (`valueString`, `_valueString` for
extension-only, etc.). A bare `required: ['value']` test against the
literal `value` key would always fail — there's no `value` field in FHIR
JSON, only its concrete variants.

### 9.3 Profiles constraining a specific variant

Profiles can attach element rules directly to a concrete variant:

```jsonc
{ "elements": { "valueQuantity": { "type": "Quantity", "elements": { ... } } } }
```

This is just normal validation of that element name; nothing choice-specific.

### 9.4 Rows under the choice itself: `value[x].system`

A profile may also constrain what is inside the value without naming a variant:

```jsonc
// differential
{ "path": "Observation.value[x]", "type": [{ "code": "Quantity" }] }
{ "path": "Observation.value[x].system", "patternUri": "http://unitsofmeasure.org" }

// schema
{ "elements": {
    "value":         { "choices": ["valueQuantity"] },
    "valueQuantity": { "type": "Quantity", "choiceOf": "value" },
    "value[x]":      { "elements": { "system": { "pattern": { ... } } } }
} }
```

`translate()` keeps such rows under the key `value[x]` — it cannot put them into
a variant, because the profile often does not name the types (they are in its
base, and the translator reads one definition). The key is never the name of a
JSON property: data that has it gets `fs201`.

The validator adds the node `value[x]` to the rules of the variant the data has
**when the choice is narrowed to one type** — the intersection of `choices`
across the SchemaSet (§9.1) is that one variant. Then the rows are plainly about
that type. The rules keep the address the profile wrote: `value[x].system`.

With several types allowed the rows do not say which type they are about
(`comparator` is a child of Quantity, not of CodeableConcept), and FHIR asks for
a type slice there (`value[x]:valueQuantity.system`). Such rows are **not
applied**; the result lists them in `notChecked` as
`{ rule: 'choice', schema, path: 'value[x]' }`. This is what the reference
validator does: fhir-test-cases `obs-max-decimal` (`Observation.value[x].value`
with `maxValueDecimal`, the choice not narrowed) is valid there.

`toStructureDefinition()` writes the rows back after the one `value[x]` row.

### 9.5 A resource slot narrowed to several types is not a choice

A profile may narrow an element that holds a resource — `Parameters.parameter.resource`,
`contained`, `Bundle.entry.resource` — to several resource types:

```jsonc
// differential
{ "path": "Parameters.parameter.part.resource", "min": 1,
  "type": [{ "code": "PractitionerRole" }, { "code": "Practitioner" }, { "code": "Organization" }] }

// schema: translate() keeps an element with several types as a choice
{ "required": ["resource"],
  "elements": {
    "resource":                 { "choices": ["resourcePractitionerRole", "resourcePractitioner", "resourceOrganization"] },
    "resourcePractitionerRole": { "type": "PractitionerRole", "choiceOf": "resource" },
    "resourcePractitioner":     { "type": "Practitioner",     "choiceOf": "resource" },
    "resourceOrganization":     { "type": "Organization",     "choiceOf": "resource" }
} }
```

The translator reads one definition and cannot tell this from a choice written without
`[x]`. The validator can: it has the base in the SchemaSet, and there `resource` is one
property whose type is a resource type (`Resource`). When some node of the SchemaSet
states the name as such a property, the "choice" of another node is a list of types:

- the property keeps its name: `resource` in the data satisfies `required`, and a
  missing one is `fs301` at `resource`;
- the names of the variants are not properties: `resourcePractitioner` in the data is
  `fs201`;
- `resourceType` of the value has to be one of the types — the intersection of the lists
  when several profiles narrow the slot — otherwise `fs801` at the property (at the item,
  for a list), with the types in `expected` and the rule
  `{ rule: 'choice', schema, path: '…resource' }`, which `settings.skip` can turn off;
- the resource is validated against its own type as before.

What a variant says **beyond the type** — a profile for that type
(`type: [{ code: 'Practitioner', profile: [...] }]`), rules inside it — is not applied.
When the data has a resource of that type the result lists
`{ rule: 'choice', schema, path: '…resourcePractitioner' }` in `notChecked`.

A list of types that names something other than a concrete resource type narrows
nothing. An element that is not a resource slot in the base stays a choice, as before
(R5 `ArtifactAssessment.artifact`: `Reference | canonical | uri` written without `[x]`).

Compared with the Java validator by running both on fhir-test-cases
`profile-parameters-complex` and four changes of it: a listed type and another listed
type — valid in both; a type not listed — an error in both; the resource missing —
`inv-1` and the cardinality error in both; the resource under the name of a variant —
unknown property, `inv-1` and cardinality in both. `test/unit/narrowed-resource-slot.test.ts`.

---

## 10. Slicing

Three kinds, all using the same machinery but with different motivating
cases:

| Kind | Where | Discriminator (typically) |
|------|-------|---------------------------|
| **Collection slicing** | array of items with shared shape | a child field's value/pattern |
| **Extension slicing** | `extension[]` array | `url` |
| **Choice slicing** | `value[x]` (already split — rare) | item `type` |

Slicing **partitions** an array by routing each item into a named slice via
the slice's `match` pattern, then enforces per-slice cardinality and
applies the slice's `schema` as an overlay for items in that slice.

### 10.1 Matching

Slice `match` is a **deep-partial pattern**:

- **Object** — every key in `match` must deep-match in the item.
- **Array** — every element in `match` must be matched (deep-equal) by at
  least one element of the item's array. Order-insensitive subset check.
- **Primitive** — strict equality.

Special `match` shapes:

- `{ $this: <value> }` — match the whole item against the value.
- `{ type: "Quantity" }` — match by FHIR type name (for choice slicing).
- `{ profile: ["canonical-URL", ...] }` — match by `meta.profile` declaration.

The classifier uses `match`. The `discriminator` array in `slicing` is what
`match` is computed from: by the translator when the slice and the `slicing`
row are in the same definition, by the validator when the row is in a base
(§5.9).

Where `match` comes from, by discriminator:

| discriminator | `match` |
| --- | --- |
| `value` / `pattern` at a path | the fixed / pattern value the slice states at that path. A slice may also state the value **as a whole**, on itself — `fixedContactPoint: { use: 'home' }` with the discriminator `use`: then it is what that value holds at the path (a list on the way is kept as a list; a list of several items is not guessed). If it states none there, the value of the one **required** slice (min ≥ 1) of an element on the path: R4 `bp` slices `component` by `code.coding.code` and states the code under `coding:SBPCode` 1..1 — every item of the outer slice has that inner slice, so its value tells the outer one apart |
| `type`, alone, on a slot that holds a resource (`Bundle.entry` by `resource`, `contained` by `$this`) | no `match`: the item belongs to the slice when its `resourceType` is a type the slice's schema names. A slice may name several (`resource` of type Practitioner \| PractitionerRole). Only when no type is named by two slices. Done by the validator (it needs `ctx.resolve` to know the type is a resource) |
| `profile`, alone, on a slot that holds a resource | no `match`: the item belongs to the slice when it is of the type and **conforms to a profile** the slice names — see below. A slice that names a type and no profile is recognised by the type. A profile that is not loaded leaves the slice unrecognised |
| an extension slice | `{ url }` from the slice's schema, else the slice name |
| `value` / `pattern`, and the slice states nothing but ONE entry of `profiles` that names an element (`{ schema: '…/library', path: 'section:codeA' }`) | computed by the validator from what that element fixes at the path, in the latest schema of the profile's chain that states such a value (§5.3). Two entries, an entry without an element, the root of a profile: none — the slice is listed as not checked |
| `value` / `pattern` at an element for which the slice states no value, only a **required binding** | none, whatever the other discriminators give: the item is in the slice when its code is in the value set, and that is not asked here. (fhir-test-cases `patient-au-5`: `identifier` sliced by `system` and `type`; an identifier with the Medicare `system` and a `type` of another code system got the rules of the Medicare slice.) |
| `type`, alone, through a reference: `item.resolve()`, `resolve()` | no `match`: the item belongs to the slice when the resource the reference **leads to** is of a type the slice allows as a target (`refers`) — see "The target of a reference" below |
| `profile`, alone, through a reference | no `match`: … when the target conforms to a profile the slice allows as a target. A target written as a resource type is recognised by the type |
| `value` / `pattern`, alone, at a path beyond a reference: `item.resolve().code` | no `match`: … when the target holds the value that the **target profile** of the slice fixes at that path (the slice says what the value is through the profile it refers to) |
| `exists`, `profile` on anything but a resource or a reference, a path through `ofType()` or another function, a discriminator through `resolve()` next to another one, `type` next to another discriminator, none at all | none |

**A value stated as a whole.** `Practitioner.telecom:home` with
`fixedContactPoint: { use: 'home' }` and the discriminator `value: use` gives
`match: { use: 'home' }`: an item with that `use` is in the slice — counted for its
`min` / `max`, and held to the fixed value (`fs206` when it holds more). An item with
another `use`, or with none, is in no slice.

*Compared with the Java validator* (7.0.10, run on 57 pairs of 9 profiles and 12
resources): it does not read the value from the slice itself. Where the element at the
path has a required binding (`ContactPoint.use`) it recognises the slice by the
**binding** — every item with a valid `use` is in the slice, `work` too, and two such
slices are "more than one slice matched"; where it has none (`Identifier.system`) the
slicing is an error, "Could not match discriminator". The verdict is the same in 38 of
the 57 — every pair where the item does have the value of the slice, among them
fhir-test-cases `ad-practitioner-resource`. In the other 19 Java reports an error and
we none: an item of another value is not in the slice here. We never report an error
where Java reports none. Tests: `test/unit/slice-whole-value.test.ts`.

**A slice with no `match` cannot be recognised, and is not checked.** No item is
ever counted for it, so its `min` / `max` are not enforced — "found 0" would
blame correct data — and the slice is listed in `result.notChecked` as
`{ rule: 'slicing', schema, path, key: <slice name> }`. While such a slice is
among the slices of an element, an item that matched nothing may belong to it:
closed slicing does not reject the item (`fs901` is not raised). The other
slices of the element are checked as usual.

**Conforms to a profile.** For a slice by `profile` the validator validates the
resource against the profile on the side (`conformsTo`): nothing that
validation finds is reported, and what it leaves unchecked is not listed. The
resource conforms when it has no **error** — under the settings in effect, so a
rule that is skipped or lowered to a warning does not keep a resource out of a
slice. An item that conforms is then walked with the slice schema as usual, and
that walk is what reports. An item that conforms to the profiles of two slices
matches both: `fs901`. Cost: one more validation of the item per slice that
names its type.

**The target of a reference.** A discriminator that goes through `resolve()`
tells the slices apart by the resource a reference leads to. The validator
looks at that resource when it is part of what is being validated — a contained
resource (`#id`), an entry of the root Bundle (§5.14):

| The reference of the item | The item |
|---|---|
| leads to a resource at hand | is in the slice whose target it is; counted for `min` / `max`, walked with the slice schema |
| leads to a resource at hand that is the target of no slice | is in no slice: `fs901` when the slicing is closed |
| leads to nothing: no `reference`, `#id` of no contained resource | the same |
| leads to a resource elsewhere (`Condition/1`, a url) | **is not placed.** It may belong to any slice by a reference: no `fs901` for it, the `min` of those slices is not checked, and each is listed in `result.notChecked` (once, however many such items). The items that were placed still count against `max` |

A slice by a reference is not recognisable at all — and listed as not checked
whatever the data — when it allows no target, a target that is not loaded or is
not a resource, any resource (`Reference(Resource)`), or, by value, a target
profile that fixes nothing at the path; and, by `type`, when two slices allow
the same type.

**Compared with the Java validator** (7.0.10, run on 28 resources: the three
kinds of discriminator, each with targets that fit, too many, too few, of another
type, with another code, missing, elsewhere): the same verdict wherever the
target is at hand. It differs where it is not: Java resolves nothing outside the
resource either, puts such an item into no slice and reports every required
slice as missing; we say nothing and list the slices as not checked. By value, a
target of another type that holds the value is in the slice for both — and the
reference itself is then the wrong target (`fs1001`; Java: "Invalid Resource
target type"). Tests: `test/unit/slices-by-reference-target.test.ts`.

### 10.2 Extension slices

`extension` and `modifierExtension` carry their slices as `slices` keyed by name (§3.8),
not as a slicing block. Before the walk the validator reads them as slicing by `url`:
each entry becomes a slice whose `match` is `{ url }` (without the version), `required`
gives `min 1`, `excluded` gives `max 0`, `array` / `min` / `max` of the entry are the
slice's bounds, and the entry itself is the slice's schema. From there it is §10.1.

### 10.3 `@default` slice (fallback overlay)

A slice named `@default` is a catch-all overlay for items that didn't match
any other slice. It has no `match` pattern of its own — selection is by
exhaustion. Behavior:

- Items matching no other slice are validated against the base element
  schema **plus** `@default.schema` (if defined). Internal constraint
  violations fire normally (fs301, fs101, etc.).
- The `@default` slice suppresses `fs901` even when `rules: closed`:
  unmatched items are routed to `@default` instead of erroring.
- `@default` is **not** counted toward other slices' cardinality. Its own
  `min`/`max` (if specified) apply normally via `fs902`.

### 10.4 Algorithm

For each array element with `slicing`:

```
1. Merge slicing across overlays (slices map, rules, ordered).
2. For each item at index i:
     a. Test the item against each slice's match (excluding @default).
     b. >1 match → fs901 (ambiguous slice).
     c. 0 matches:
          if @default present → validate with (base ⊕ @default.schema);
                                increment @default counter
          else rules: closed  → fs901 (unmatched item) + validate base
          else rules: open    → validate against the base element schema only
          else rules: openAtEnd → as `open`, plus position check (TODO)
     d. 1 match: validate item with (base element schema) ⊕ (slice schema).
        Increment slice's counter.
        If ordered=true: slice index must be >= max index seen → else fs903.
3. After all items: for each slice, if count < min or count > max → fs902.
```

**The array is not in the data.** There are no items to walk, so the steps above
never run — but a slice with `min ≥ 1` is short of its minimum all the same.
`checkAbsentSlices` reports it when the object is walked: `fs902` at the place
the array would be, `got: 0`, the same rule address as in step 3.

| Case | Result |
|---|---|
| `Observation.category:lab` min 1, no `category` | `fs902` at `category` |
| the element is required too (`category` 1..*) | `fs301` and `fs902`: two rules, both broken (the Java validator reports both) |
| `Observation.code.coding:loinc` min 1, `code` present, no `coding` | `fs902` at `code.coding` |
| the same slice under `component`, no `component` | nothing: the slice is required of an object that is there |
| `birthDate.extension:style` min 1, `birthDate` present, no `_birthDate` | `fs902` at `_birthDate.extension` |
| the element is forbidden by another profile (`max 0`) | nothing |
| a variant of a choice (`valueCodeableConcept`) | nothing: it is absent whenever another variant is chosen |
| a slice the validator cannot recognise (§10.1) | `fs902`: with no items there is nothing to tell apart |

### 10.4 Nested slicing vs FHIR "reslicing"

Two distinct features share confusing names.

- **Nested slicing (our `slicing-nested.yaml`)**: a slice's
  `schema.elements[...]` may itself contain a `slicing` block. The
  algorithm is recursive — slice classification on the inner array
  uses the same matching rules. No special data structure needed;
  nested `slicing` falls out naturally.

- **Reslicing (FHIR-spec, our `slicing-inherited.yaml`)**: a derived
  profile sub-divides a parent slice via slash notation (e.g.
  `example/example1`) with `sliceIsConstraining: true`. The child
  slice merges into the same-named parent slice, as in §10.5. The R4 spec
  text is ambiguous on this point and implementations differ; merge is
  our choice.

### 10.5 Inheritance of slicing

A profile can introduce new slices on an inherited element. The slice map
is **unioned** across the schemas of the set: a slice defined in the parent
and a new slice defined in the child both apply.

**A slice stated again under the same name is the same slice, constrained
further** — with or without `sliceIsConstraining`. Profiles do this to raise
`min`, to add a rule, or only to mark the slice must-support
(mCODE `GenomicVariant` over genomics-reporting `Variant`: `component:genomic-hgvs`
is stated again with nothing but `mustSupport`, and the base slice requires
`value[x]`). Nothing the base wrote is lost:

| Part of the slice | Over the statements of the chain |
|---|---|
| rules of the slice's `schema` (`required`, `elements`, patterns, bindings, nested slices …) | all apply. One layer per statement, the base first; each rule keeps the address of the schema it is written in |
| `min` / `max` | the tightest: the highest `min`, the lowest `max`. One slice has one count — a broken bound is one `fs902`, addressed by the schema that states the bound in effect (the later one when two state the same) |
| `match` | of the last statement that has one. An earlier, different `match` still has to hold: an item is in the slice when it matches all of them (`{use: home}` in the base, `{text: some}` in the profile) |
| `url` of an extension slice | of the nearest statement that has it (a profile may repeat the slice without the url) |
| "told apart by a binding" (§10.1) | judged over all statements: a later one may state the value an earlier one left to a value set |

Two statements are the same slice when the later one says so
(`sliceIsConstraining`), when its schema derives (by `base`) from the schema
of an earlier one, or when one `match` is empty or contains the other — the
last covers a profile constraining a part of an extension that the extension's
own definition slices, where the two schemas are not related by `base`.

Two slices that only share a name — unrelated profiles, different non-empty
`match` — are not folded: the later one is kept and the earlier one is listed
in `notChecked` (`{ rule: 'slicing', schema, path, key: <name> }`).

Measured: 38 slices stated again in the 17 cached packages, 33 of them with
rules in the base slice (mCODE 21, PDex 4, US Core 6.1.0 / 7.0.0 / 8.0.0-ballot
2 each, genomics-reporting 2). On the 583 published examples and the 1148
resources of fhir-test-cases the findings are the same as before — no example
breaks a rule of a base slice. Tests: `test/unit/redeclared-slices.test.ts`.

Compared with the Java validator (run, 7.0.10, `-tx n/a`), the same resource
against the base profile and against the profile that states the slice again:

| Case | Java | Here |
|---|---|---|
| SHC vaccination AD / DM, two CVX codings (slice `cvx`, max 1) | an error in both | `fs902` in both |
| genomics-reporting Variant / mCODE GenomicVariant, component `genomic-hgvs` without `value[x]` | an error in both | `fs301` in both |
| KBV_PR_Base_Organization 1.2.0, BSNR identifier without `display` | an error | `fs301` |
| EMDAF_PR_Organization_Praxis, the same identifier | depends on the base it picks: none with KBV.Basis 1.1.3 (the dependency of the package, which has no such rule), an error in the snapshot it builds over 1.2.0 | the same two answers: none through `createRegistry` with the dependency 1.1.3, `fs301` over 1.2.0 |

Two differences in what is reported, not in what is found: Java names the
derived profile as the source of an inherited rule (it reads its snapshot),
here the rule is addressed to the schema it is written in; and a missing
`Identifier.value` required both by the type profile and by the slice is two
messages in Java and one `fs301` here.

### 10.6 Implicit IR defaults

The FHIR R4 SD spec makes `slicing.rules` cardinality 1..1. Our IR is
permissive and treats absent fields as:

- absent `rules` → `open`
- absent `ordered` (when `rules: openAtEnd`) → `true` (openAtEnd
  implicitly requires ordering per the slicing-rules value set)
- absent `ordered` (other rules) → `false`

`@default` slice support diverges from spec: the spec restricts
`@default` to `rules: closed`, but our walker accepts `@default` under
any rules and routes unmatched items into it. This is intentional —
it makes the IR composable when a base profile is open and a derived
profile adds `@default` to capture the residue.

---

## 11. Inheritance and the SchemaSet

A FHIRSchema has at most one `base` (canonical of its parent). The validator at
the start:

1. For each profile in `profiles` of `validate(ctx, resource, { profiles })`, resolves
   it through `ctx.fhirschema` and walks `base` recursively, accumulating overlays.
2. Adds the type of the resource and its `meta.profile` the same way (§11.2).
3. All overlays form the root SchemaSet.

At each descent into `elements[<key>]`, the SchemaSet for the child is the
collection of `elements[<key>]` defs from each parent overlay, plus — if the
child has a complex `type` — the resolved type's overlays (recursively).

```
HumanName overlay  ─┐
                    ├─► validating Patient.name
US Patient overlay ─┤
Patient overlay    ─┘
```

Unresolved `base`/`type` produce `fs701` / unresolved-type and validation
continues without that overlay.

### 11.1 No snapshot, ever

We do **not** materialise a merged effective schema. Two reasons:

- **Memory.** A profile chain × N concrete resources blows up if each
  resource type carries its own snapshot.
- **Lazy resolution.** Some references (type references, extension
  definitions) are most cheaply resolved on the first relevant data node.

A future implementation may JIT-compile a merged form per (schema-set, data
shape) pair — that's an optimisation, not part of the design contract.

This is about the validator. A merged schema can be built on request with
`snapshotSchema()` (§3.11) — for tooling that wants the whole picture of a
profile, and as the middle step of `generateSnapshot`. The validator does not
call it.

### 11.2 `meta.profile` driven resolution

Two data-driven hooks at `validate()` entry:

1. **`data.resourceType`** — if the value is a string, the validator calls
   `ctx.fhirschema.resolve(resourceType)` and pushes the result (with its `base` chain)
   onto the SchemaSet. This lets callers validate `{resourceType: 'Patient', ...}`
   without explicitly passing the Patient FHIRSchema.
2. **`data.meta.profile[]`** — each canonical is resolved and added the same
   way. Unresolvable canonicals emit `fs701` at path `[meta, profile]`.

If neither resolves and no profiles were given in `profiles`, the validator
returns `{ valid: true, issues: [] }` silently — matching the
`without-strict-mode` behavior of the reference validators (aidbox
`unknown-schemas-test`). The `options.strict: true` flag (see §5.1) flips
both unresolved-`resourceType` and unresolved-`meta.profile` into hard
`fs701` errors.

#### Where definitions come from: `ctx.fcm`, translated by `ctx.fhirschema`

A walk-through with examples: [docs/definition-resolve.md](docs/definition-resolve.md).

Every definition the validator looks up — the type of the resource, `meta.profile`, `base`,
the profile of a type, an extension, a contained resource — comes from **one package
manager**, `ctx.fcm`, as a StructureDefinition, and is translated by `ctx.fhirschema`. There
is no second input: no schemas handed to `validate`, no registry, no mode without `fcm`.
Tests are no exception: their StructureDefinitions are put in a package manager in memory.

```ts
import { createCanonicalManager, createMemoryManager } from '@atomic-ehr/fhir-canonical-manager';
import { createContext, validate } from '@atomic-ehr/fhirschema';

const fcm = createCanonicalManager({
  packages: ['hl7.fhir.r4.core@4.0.1', 'hl7.fhir.uv.extensions.r4@5.2.0', 'hl7.terminology.r4@6.2.0'],
  workingDir: '.fhir',
  resources: [myProfile],      // StructureDefinitions of your own, found before the packages
  // off unless written: on a miss, find the package in the catalog and install it
  resolveMissing: { catalog: 'https://packages2.fhir.org/packages', fhirVersion: '4.0.1' },
});
await fcm.init();

const ctx = createContext({ fcm, fileCache: { dir: '.fhir/fhirschema-cache', namespace: 'r4 app#1' } });
const result = await validate(ctx, resource, { profiles: [myProfile.url] });

// a test: the same path, the package manager in memory
const ctx = createContext({ fcm: await createMemoryManager([patientSd, myProfileSd]).init() });
```

What `ctx.fhirschema` does with a question — `(url, { version?, sourceContext? })`, the
package the reference is written in:

```yaml
asks fcm:          resolveEntry once (which entry, in which package — with the version
                   and sourceContext of the reference), then read(entry): the answer is
                   read from the layer that found it; only resolveEntry says "not found"
translates:        translate(sd) with package_name / package_version of the entry
not found:         fcm's NOT_FOUND / NO_MATCH (FcmError code) is undefined — fs701
any other error:   thrown; validate fails with it
an answer that
is no definition:  thrown — DefinitionError { code: NOT_A_STRUCTURE_DEFINITION |
                   TRANSLATE_FAILED, canonical, package, cause }; not kept, asked again
keeps:             in ctx.cache, two namespaces — fhirschema.schemas: answers by the exact
                   question; fhirschema.translations: schemas by the definition they are
                   (package, url, version), so two questions for one definition get one
                   object. A question being asked is shared — validations at once wait for
                   one answer; misses and errors are not kept (the next validation asks again)
revision:          every key carries ctx.fcm.revision() (0 for a manager that has none):
                   what was kept before fcm changed does not answer after it. Read before
                   fcm is asked; an answer fcm changed under is given and not kept
forgets:           await ctx.cache.clear() — everything; dropTranslations(cache, pkg) — the
                   translations of one package in a cache shared by several contexts
in files too:      createContext({ fileCache: { dir, namespace } }) — one file per question;
                   namespace names the packages behind fcm. Once fcm's revision moves the
                   files are neither read nor written: another set is another namespace
key of a file:     [namespace, url, version, package, package version, CONVERTER_VERSION]
                   — a schema of another converter version is never read
```

Inside one validation an answer is kept under the exact question — the reference as written
and the package it is written in: `P|2` does not answer `P`, `P` is asked, and fcm chooses.

The questions go one after another, in the order of the walk, so the findings come in the
same order whatever the timing. A throw of fcm (other than not found) is thrown by validate — the first one, also when the FHIRPath engine
asked the question inside an invariant and would have reported it as `fs602`. There is no batch
method on `resolve`: a package manager answers from its local index, and a source with a real
batch request (a remote server) can add one when it exists.

The addresses of `skip` and `severity` are checked when the settings are compiled, at the
start of the call: the schemas they name and the types their paths cross are asked of
`resolve` then. The addresses of `replace` are checked against a schema when `resolve`
answers with it, never asked for themselves: they name invariants of many versions of many
packages (US Core 3.0.0 … 6.1.0, core types of other FHIR versions), and asking would make a
package manager install a package for each.

```yaml
walk: Patient, meta.profile us-core-patient|6.1.0
  resolve(us-core-patient, version 6.1.0)          → us.core#6.1.0
  its base: resolve(Patient, in us.core#6.1.0)     → hl7.fhir.r4.core#4.0.1
  extension: resolve(us-core-race, in us.core#6.1.0)
  … one walk → the result
```

Measured on the 583 published US Core / mCODE examples, each validated with its own
call over the loaded packages: 2.1 s in one walk (3.2 s with rounds).

Versions and dependencies are kept as the answers show them: what `resolve` answered for
a reference of a package without a version is that package's dependency, so the same
reference finds the same version again; a `url|version` names its version itself. Two
profiles on two versions of one base each get theirs, whatever the order of the data.

The Java validator fetches a missing profile only when given a fetcher
(`"fetch-canonicals": true` in the official suite). Its one case, `patient-auto-profile`,
names `us-quality-core-patient|0.5.0` (package `fhir.onc.us-quality-core` 0.5.0, base
`us-core-patient|6.1.0`); Java reports three errors, and so do we with fcm and
`resolveMissing` (docs/official-test-suite.md).

### 11.3 Inner-resource walk

A nested object that carries its own `resourceType` (Bundle.entry.resource,
Patient.contained[], Parameters.parameter.resource, ...) is re-validated
**as if it were the root**: a fresh `validate(ctx, item)` is invoked
recursively from `walkObject`, and the resulting issues are path-prefixed
with the outer path. The outer schema's overlays do **not** apply to the
inner resource — a contained DiagnosticReport is validated against
DiagnosticReport, not against Patient.contained's element-def.

Idempotent across nesting depth (contained inside contained, Bundle in
Bundle). Fall-through: if `ctx.fhirschema.resolve(resourceType)` returns nothing, the
outer walk continues normally — unknown resource types don't trigger a
sub-walk (matches aidbox's non-strict default).

---

## 12. References and terminology (deferred)

The walk makes no call outside the schemas and the resource. Two checks need
one — is a code in a value set, does a referenced resource exist — so the walk
only **collects** them:

```ts
type Deferred =
  | { type: 'terminology'; path; value; valueType?; valueSet; strength;
      schema?; rule: RuleAddress; severity?; schemaPaths?; schemaPathsOmitted? }
  | { type: 'reference'; path; reference; targetProfiles?: string[][];
      rule: RuleAddress; severity?; schemaPaths?; schemaPathsOmitted? }
```

`validate` returns them; `resolveDeferred` answers them (`settle`,
src/validator/deferred.ts):

| Call | Result |
|---|---|
| `validate(…)` | `result.deferred` lists every check; `issues` holds what the schemas alone tell. It takes no engine: `options.terminology` / `options.referenceResolver` throw |
| `resolveDeferred(ctx, result \| results[])` | the findings of the kinds an engine was given for, for one result or many — a new result, the input untouched, `valid` counted again; the other kind stays in `deferred` |

One way only, so that one resource and a batch of a thousand go the same road,
and nothing in the walk waits for a network. The price: a trial validation made
during the walk (an entry against the profile of a slice, §10.1; a reference
target at hand against a required profile, §5.10) passes on what the schemas
alone tell — the bindings inside it are not part of its verdict.

Rules of the answering:

- **One question once.** A code in a value set however many elements hold it, a
  reference however many times it is written — across all the results given.
  A question about a code has one key, the one the terminology engine keeps its
  answers by (`terminologyKey`): the value set, the type of the value, the value.
  The strength of the binding is not in it — it says how the answer is read, not
  what is asked — so the same code in the same value set under two strengths is
  asked once, with the strength of the binding met first; an engine must not
  answer differently by `strength`.
- **One call for a batch.** An engine with `validateCodes(requests)` /
  `resolveMany(references)` gets every distinct question in one call; without
  it they are asked one at a time, in the order of the resource. The codings of a
  concept under a binding are the one exception: they are asked in a second call,
  after the bindings answered, and only those no binding answered for (§5.21).
- **`skip`, `severity`, `versions` are applied at collection.** A skipped rule
  is not deferred (and is counted in `notChecked`); the level travels with the
  check; the value set carries the version of the manifest.
- **The walk keeps what it can tell itself**: the type of a referenced resource
  against the allowed targets (`fs1001`, `fs1006`), and — for a target that is
  at hand, contained, carried beside or an entry of the same Bundle — whether it conforms to
  the profiles required of it (`fs1007`, §5.10). A fragment, a URN and an entry
  of the Bundle being validated are not deferred.
- **A target that is elsewhere** is deferred with `targetProfiles`: one list per
  rule that allows its type only through profiles. A resolver that answers
  `{ verdict: 'resolved', profiles }` has them compared — a claimed profile is a
  required one or derived from it (`base`, followed with `engines.resolve`), a
  version counts when both sides state one — and `fs1007` is the finding. The
  required url in another version is not the required one itself, and is
  followed like any other profile: `P|2` with the base `P|1` has `P|1`. A base
  written by the name of a type (`Patient`) is the definition of its url. A
  bare verdict leaves the profile unchecked. `fs1007` needs it told for every
  claimed profile: its bases were walked to the one that has no base. A claimed
  profile without a definition, with a base that is not found or with bases in a
  circle — and any claimed profile that is not a required one when no `resolve`
  was given — is not told: the check goes to `notChecked` with the reason.
- A contained resource and a Bundle entry defer with paths from the root.
- **A check is self-contained.** Why its rule applied (`schemaPaths`, §5.8) is
  written on it at collection, so a result stored as JSON and answered later — by
  another process, another context — gives findings with the same `schemaPaths`.
- A trial validation (a slice by profile on a resource slot, §10.1) answers its
  own deferred checks with the engines of the call.

A slice told apart only by a required binding needs the answer during the walk:
it is not recognised and is listed in `notChecked` (§10.1).

The shape follows Aidbox: effects collected by the walk, an interpreter after
it, references checked in one query per batch. docs/deferred-checks.md.

---

## 13. Error code registry

Validator returns `ValidationIssue[]`; empty array means success.

```ts
interface ValidationIssue {
  code: string          // e.g. "fs101"
  severity: 'error' | 'warning' | 'information'
  path: (string|number)[]
  schema?: string
  rule: RuleAddress              // §5.7
  schemaPaths?: SchemaPath[]     // §5.8
  message?: string
  expected?: unknown
  got?: unknown
}
```

Codes follow `fsNNN`, grouped by range:

| Range  | Category               | Description                                    |
|--------|------------------------|------------------------------------------------|
| fs1xx  | Primitive              | JSON type checks and literal validation        |
| fs2xx  | Structure              | JSON shape: expected object/array/scalar       |
| fs3xx  | Cardinality            | min/max element count                          |
| fs4xx  | Primitive extensions   | `_field` semantics, empty elements             |
| fs5xx  | Terminology            | ValueSet bindings, code validation             |
| fs6xx  | Constraints            | FHIRPath invariants                            |
| fs7xx  | Profiles               | Inheritance, profile resolution                |
| fs8xx  | Choice types           | Polymorphic `value[x]` elements                |
| fs9xx  | Slicing                | Discriminator matching, slice cardinality      |
| fs10xx | References             | Reference type; resolution (deferred, §12)     |
| fs11xx | Extensions             | Unknown / modifier extensions; where an extension may be used |

### fs1xx — Primitive

JSON type checks:

| Code  | Name              | Severity | Description |
|-------|-------------------|----------|-------------|
| fs101 | expected-string   | error    | Expected JSON string, got number or boolean |
| fs102 | expected-number   | error    | Expected JSON number, got string or boolean |
| fs103 | expected-boolean  | error    | Expected JSON boolean, got string or number |

Literal validation (JSON type correct, value invalid):

| Code  | Name                 | Description |
|-------|----------------------|-------------|
| fs104 | invalid-base64       | Invalid base64 encoding |
| fs105 | invalid-canonical    | Invalid canonical URL |
| fs106 | invalid-code         | Code with leading/trailing/inner-multi whitespace, or empty |
| fs107 | invalid-date         | Does not match `yyyy[-mm[-dd]]` or impossible calendar date |
| fs108 | invalid-datetime     | Invalid dateTime literal |
| fs109 | invalid-decimal      | Invalid decimal literal |
| fs110 | invalid-id           | Does not match `[A-Za-z0-9\-.]{1,64}` |
| fs111 | invalid-instant      | Invalid instant (must include timezone) |
| fs112 | invalid-integer      | Not a whole number or outside int32 |
| fs113 | invalid-integer64    | Invalid 64-bit integer string |
| fs114 | invalid-markdown     | Empty / whitespace-only |
| fs115 | invalid-oid          | Does not match `urn:oid:...` |
| fs116 | invalid-positive-int | Integer not > 0 |
| fs117 | invalid-string       | Empty / whitespace-only |
| fs118 | invalid-time         | Invalid `hh:mm:ss`, no tz |
| fs119 | invalid-unsigned-int | Integer not >= 0 |
| fs120 | invalid-uri          | Invalid URI |
| fs121 | invalid-url          | Invalid URL (must be absolute) |
| fs122 | invalid-uuid         | Does not match `urn:uuid:...` |
| fs123 | invalid-xhtml        | The narrative is not the XHTML FHIR asks for: it cannot be read, an entity XML does not know, the root is not a `div` in the XHTML namespace (§5.19). Rule `narrative`, key `syntax` |
| fs124 | narrative-content    | An element or attribute HTML in FHIR does not allow, or one in a place it may not be (§5.19). Rule `narrative`, key `content` |
| fs125 | narrative-url        | An address in the narrative is not valid, runs a script, or is a `urn:` / `cid:` name (§5.19). Rule `narrative`, key `url` |
| fs126 | narrative-link       | A link or an image `#x` in the narrative leads to nothing in the resource (§5.19). Rule `narrative`, key `link` |
| fs127 | narrative-empty      | The narrative has no text and no image (§5.19). Rule `narrative`, key `empty` |

### fs2xx — Structure

| Code  | Name              | Description |
|-------|-------------------|-------------|
| fs201 | unknown-element   | Field not declared in any overlay |
| fs202 | expected-object   | Expected `{}`, got scalar or array |
| fs203 | expected-array    | Expected `[]`, got object or scalar (or reverse: expected scalar got array) |
| fs204 | expected-primitive| Expected JSON primitive, got object or array |
| fs205 | pattern-mismatch  | `pattern[X]` value not satisfied (deep-partial match) |
| fs206 | fixed-mismatch    | `fixed[X]` value not satisfied (exact equality) |
| fs207 | excluded-element  | Field prohibited by `excluded[]` (from `max: "0"` in profile) is present in data |
| fs208 | unexpected-empty-object | A non-root object is `{}` (empty). FHIR JSON forbids empty objects |
| fs209 | unexpected-empty-array  | An array field is `[]` (empty). FHIR JSON forbids empty arrays — omit the field |
| fs210 | string-too-long   | String value longer than `maxLength` |
| fs211 | value-below-minimum | Value below `minValue[x]`: a number, an integer64, a date / dateTime / instant / time, a Quantity (§5.11) |
| fs212 | value-above-maximum | Value above `maxValue[x]`, the same types |
| fs213 | unexpected-null | A property, or an item of an array of objects, is `null`. FHIR JSON has no null values except in the two arrays of a repeating primitive (§7). Rule `empty` |
| fs214 | value-too-short | A primitive value has fewer characters than `minLength` (the extension `minLength` of the row, §5.11). Rule `value-limit` |
| fs215 | attachment-size-mismatch | `Attachment.size` is not the number of bytes of `Attachment.data`, or is below zero (§5.17). Rule `attachment` |
| fs216 | attachment-hash-mismatch | `Attachment.hash` is not the SHA-1 of `Attachment.data` (§5.17). Rule `attachment` |
| fs217 | duplicate-id | An `id` is the id of another element or contained resource of the same resource (§5.22). Rule `unique-id` |

### fs3xx — Cardinality

| Code  | Name      | Description |
|-------|-----------|-------------|
| fs301 | required  | Required element missing |
| fs302 | too-many  | Array length > max |
| fs303 | too-few   | Array length < min |

### fs4xx — Primitive extensions

| Code  | Name                        | Description |
|-------|-----------------------------|-------------|
| fs401 | invalid-primitive-extension | `_field` on a non-primitive element |
| fs402 | empty-primitive-element     | An element of a repeating primitive has neither a value nor a `_field` item: `null` on both sides, or `null` on one and nothing on the other (§7). Arrays of different length are not an error by themselves |
| fs403 | extension-on-system-value   | `_field` on a value of a FHIRPath system type (`_id`, `_url`): such a value has no `id` and no `extension`. Warning; rule `system-value`, **skipped by default** ([docs/system-types.md](docs/system-types.md)) |
| fs404 | value-required | A primitive element has extensions and no value, and its definition says `mustHaveValue` (§7). Rule `primitive-extension` |
| fs405 | value-alternative-missing | A primitive element has no value and none of the extensions its definition lists in `valueAlternatives` (§7). Rule `primitive-extension` |

### fs5xx — Terminology

| Code  | Name                     | Severity | Description |
|-------|--------------------------|----------|-------------|
| fs501 | invalid-code-for-binding | error       | Code not in required value set |
| fs502 | code-not-in-preferred    | information | Code not in preferred value set |
| fs503 | code-not-in-extensible   | warning     | Code not in extensible value set |
| fs504 | invalid-display          | error       | Coding.display doesn't match canonical CodeSystem display (rule `binding`, or `code` when no binding asks — §5.21) |
| fs505 | unknown-code             | error       | The code is not in its code system (rule `code`, §5.21) |
| fs506 | relative-code-system     | error       | `Coding.system` is not an absolute reference (rule `code`, §5.21) |
| fs507 | system-is-value-set      | error       | `Coding.system` is the url of a value set, not of a code system (rule `code`, §5.21) |
| fs508 | system-is-supplement     | error       | `Coding.system` is the url of a code system supplement (rule `code`, §5.21) |

Note: fs504 is emitted as **error**, which is stricter than the HAPI/Java
reference convention (warning). The Coding-datatype spec uses SHALL
language so error is defensible; a future flag could relax to warning
for HAPI parity. Tests should pin `severity` explicitly when asserting
fs504.

### fs6xx — Constraints

| Code  | Name               | Severity      | Description |
|-------|--------------------|---------------|-------------|
| fs601 | invariant-violated | error/warning | FHIRPath constraint false (severity from definition) |
| fs602 | invariant-not-evaluated | warning | The FHIRPath engine could not evaluate the expression (unsupported function, type error). Not a verdict on the data; once per invariant per validation |

### fs7xx — Profiles

| Code  | Name              | Description |
|-------|-------------------|-------------|
| fs701 | profile-not-found | Referenced profile/base URL not resolvable. When the url is loaded in another version than the one pinned, `got` names it and the issue is an error in every mode |
| fs702 | profile-violation | Data does not conform to declared profile. **Reserved: not in the code** — a violation is reported by the code of the rule that was broken |
| fs703 | element-profile-not-resolved | `elementReference.profile` of a schema element leads nowhere: the profile is not found (also a value the converter could not read as `url#id`, kept as written), the profile has no such element (§5.15). Also an entry of `profiles` whose `path` the profile does not have (§5.3; a profile that is not found is `fs701` there). On the first value of the row, once per validation for each row |
| fs704 | no-profile-matched | The element allows several profiles of its type and the value conforms to none. At the value; `expected` lists the profiles; followed by what each of them found (§5.3). In an OperationOutcome: `structure` |

### fs8xx — Choice types

| Code  | Name                   | Description |
|-------|------------------------|-------------|
| fs801 | invalid-choice-type    | Type not in allowed list for `value[x]`; a resource of a type the profile does not allow in a resource slot (§9.5) |
| fs802 | multiple-choice-values | More than one variant present |

### fs9xx — Slicing

| Code  | Name              | Description |
|-------|-------------------|-------------|
| fs901 | slice-not-matched | Item matched zero (closed) or multiple slices |
| fs902 | slice-cardinality | Per-slice min/max violated |
| fs903 | slice-out-of-order | `slicing.ordered: true` violated — item appears before its declared slice |
| fs904 | slice-after-openend | Matched item appears after an unmatched item under `rules: openAtEnd` |

Notes:
- **fs901 overload**: this code covers both "unmatched under closed rules"
  AND "item ambiguously matches multiple defined slices". The latter is a
  profile-authoring issue per spec (discriminators should make slices
  unique), not a data-validation outcome — we treat it as a data error
  because the runtime ambiguity is what we can detect.
- **openAtEnd implicit ordering**: per FHIR R4
  (`valueset-resource-slicing-rules`), openAtEnd requires the slices to
  be ordered. Our IR treats openAtEnd as implicitly ordered even when
  `ordered: true` is absent on the slicing block.
- **`slicing.rules` default**: FHIR R4 makes `slicing.rules` 1..1. When
  the IR omits it, our walker treats the absent rule as `open`.

### fs10xx — References

| Code   | Name                   | Severity | Description                                                       |
|--------|------------------------|----------|-------------------------------------------------------------------|
| fs1001 | invalid-reference-type | error    | Reference targets a resource type a list of targets (`refers`) does not allow; one issue per list broken (§5.10) |
| fs1002 | unresolved-reference   | warning  | Reference target could not be resolved                            |
| fs1003 | fullurl-not-absolute   | error    | `Bundle.entry.fullUrl` is not an absolute URI: a scheme (case-insensitive, RFC 3986), `:`, and something after it with no whitespace (`http://…`, `HTTPS://…`, `urn:uuid:…`, `uin:uuid:…`) — `isAbsoluteUri`. An empty `fullUrl` is `fs120` only |
| fs1004 | bundle-ref-ambiguous   | error    | A reference resolves, by the rules of Bundle, to several entries: one `fullUrl`, several versions, and the reference names none (§5.14) |
| fs1005 | bundle-ref-fullurl-mismatch | warning | A relative reference resolves to no entry, yet entries of that type and id are there under a `fullUrl` it does not reach; one per reference (§5.14) |
| fs1007 | reference-target-profile | error | The referenced resource is of an allowed type, but the list of targets allows that type only through profiles and it conforms to none of them (a target at hand), or claims none of them (a target the resolver described) (§5.10) |
| fs1008 | fullurl-not-of-resource | error | `Bundle.entry.fullUrl` reads as the address of a resource on a REST server (`http(s)://…/<resource type>/<id>`) and does not end with the type and id of the resource in the entry, or that resource has no id. Rule `bundle` (§5.14) |
| fs1006 | reference-target-not-resolved | error | The type of the reference matches no target whose schema is known, and the schema of a target is not found: the list cannot be judged. Once per target and validation. Rule `reference-target` (§5.10) |

### fs12xx — Bundle integrity

| Code   | Name                  | Severity | Description                                                                |
|--------|-----------------------|----------|----------------------------------------------------------------------------|
| fs1201 | bundle-duplicate-id   | —        | Two entries with one `resourceType/id` under different `fullUrl`s. **Declared, no longer emitted**: they are two resources of two servers (§5.14) |
| fs1202 | bundle-type-structure | error    | Bundle.type=document → first must be Composition; =message → MessageHeader |

### fs11xx — Extensions

| Code   | Name                              | Severity | Description |
|--------|-----------------------------------|----------|-------------|
| fs1101 | unknown-extension                 | warning  | Extension URL not recognised; an error with `errorOnUnknownExtension` (§5.18) |
| fs1102 | modifier-extension-not-understood | error    | `modifierExtension` must be understood |
| fs1103 | extension-not-allowed-here        | error    | No `context` of the definition allows the element the extension stands on (§5.18). `expected` — the contexts in force, `got` — what the element is. A warning for a cross-version extension, like the two below |
| fs1104 | extension-context-invariant       | error    | A `contextInvariant` of the definition is not true where the extension stands. `expected` — the expression |
| fs1105 | extension-fhir-version            | error    | The definition is for other versions of FHIR than the one of the resource. `expected` — the range, `got` — the version |
| fs1106 | extension-slice-without-url       | error    | A slice of `extension` / `modifierExtension` has no `url` anywhere in the chain of the profile (§3.8). A fault of the profile; skipped by default (`notChecked`), `settings` turn it on. Rule `extension-slice` (schema, path, key — the slice name) |
| fs1107 | sub-extension-not-defined         | error    | A nested extension has a relative `url` that no slice of the definition around it names (§3.8), whatever `rules` say — as Java. Key — the url of the definition around |
| fs1108 | extension-modifier-mismatch       | error    | The root `isModifier` of the extension's definition does not match its slot: a modifier definition in `extension`, or a non-modifier in `modifierExtension` (§5.18) — as Java. Key — the url of the extension; `expected` / `got` — the slot.

### 13.1 Stability rules

- Codes are **stable identifiers**. Once assigned, never renamed or
  repurposed. Adding new codes within an existing range is allowed.
- Messages may change (wording, i18n). **Tests assert on `code` + `path`**,
  never on `message`.
- This format is the validator's own; a trivial mapper to
  `OperationOutcome.issue` may be provided separately. We deliberately do
  not adopt `OperationOutcome.issue.code` (~30 coarse codes, too vague for
  programmatic use).

---

## 14. Design principles & decisions

A consolidated list of the load-bearing decisions, collected from the
transcripts and the prior design notes. Each is a hard rule for the
implementation.

1. **Translator is stateless.** No I/O, no caches, no peeking at other
   schemas. Inheritance, type resolution, snapshot are validator-time
   concerns.
2. **Validator is snapshot-less.** Inheritance and type resolution happen
   at validation time via `ctx.fhirschema.resolve(canonical)`. A JIT compiler may
   produce a merged form for hot paths; the merged form is not part of the
   data contract.
3. **Iterate over data, not schema.** An empty resource validates in O(1)
   regardless of schema size. Required-checks live at parent scope, so they
   still fire when their containing object is present.
4. **Schema shape mirrors data shape.** A schema for an object is an object
   whose `elements` map mirrors the resource's keys. No implicit shape
   transformation at validation time.
5. **Cooperative validation against a SchemaSet.** We always validate
   against a set of overlays, never a single schema. A key is known if any
   overlay describes it; `required` unions; `min/max` tighten.
6. **Primitives are FHIR R6, hardcoded.** Translator drops primitive
   `StructureDefinition`s; user-defined primitives are not supported. We do
   not honour FHIR's primitive `regex` (often broken or inconsistent across
   versions).
7. **FHIR's "no empty values" rule is baked into the validator.** Empty
   strings (`""`), empty objects, and empty arrays with `min>0` all error.
   The equivalent FHIRPath constraint (`ele-1`) is skipped by the default
   rules (§5.7), not stripped from the schema.
8. **A primitive is one element.** `field` and `_field` are two JSON
   properties of one element and are walked as a pair (§7); `_field` on
   non-primitive errors as `fs401`.
9. **No XML.** The IR and validator are JSON-shaped. FHIR's XML side leaks
   schizophrenia (everything-is-an-array, attribute vs element) we refuse
   to inherit. XML producers must convert to JSON first.
10. **Error codes, not messages.** Codes are stable identifiers. Tests
    assert on `code` + `path`. Messages are human-readable, never parsed.
11. **Slicing uses `match`, not `discriminator`, for classification.**
    `discriminator` documents intent for tooling; `match` is the source of
    truth used by the classifier. The translator normalises both into
    `match`.
12. **Three flavours of slicing, one mechanism.** Collection, extension,
    and choice slicing share the partition-by-match algorithm. Special
    cases live in the *match-pattern shapes* (`{type:...}`, `{profile:...}`),
    not in the engine.
13. **Bunless: Bun is the runtime and test runner.** Tests use
    `bun:test`, files run with `bun run`. TypeScript is checked with
    `bunx tsc --noEmit`.
14. **No dependencies in core.** Translator + validator have no runtime
    deps beyond the FHIR types and the default FHIRPath engine
    (`@atomic-ehr/fhirpath`, imported lazily, replaceable). Terminology,
    reference resolution and FHIRPath are pluggable.
15. **Two test suites.** Translator tests (golden + unit) and validator
    tests (semantic, one rule at a time) are independent and reusable for
    other-language implementations.
16. **Unit > integration.** Validator tests are hand-written micro-cases
    (one schema, one resource, one or two assertions). Big real-world
    profiles are reserved for integration smoke tests later, not the core
    suite.

17. **Everything the validator assumes is explicit configuration.** What is loaded by
    default and what is let through by default lives in `DEFAULT_CONFIG` — the default
    packages (the core of the FHIR version and the HL7 extensions package, as the Java
    validator loads them), the extension urls let through without a definition, the
    binding exceptions. The code only reads these lists; it never carries an address, a
    domain or a package name as a hidden allowance. A definition that is missing is
    loaded from a package named in the configuration, not waved through by an url
    prefix. A caller sees every default and can replace it.

---

## 15. Out of scope / known gaps

Not yet implemented in the validator ([src/validator/](src/validator/)), in
priority order:

- **A result that checked nothing.** With `strict: false` an unknown
  `resourceType` and no schemas gives `{ valid: true, issues: [] }`. With
  `{ fhirpath: false }`, or without a terminology hook, invariants and bindings
  are not evaluated and nothing in the result says so: `notChecked` lists what
  `settings.skip` switched off (§5.7) and the profiles of a type that were not
  applied (§5.3), nothing else.
- **A slice with `min > 0` does not make its array required** unless the row
  of the array states `min` itself: an absent array is not reported. Q1 there.
- **Declared codes that are never emitted:** `fs702`, `fs1201` (§13).
- **Slices the validator cannot recognise are not checked** (§10.1): a
  discriminator of type `exists`, of type `profile` on anything but a resource
  slot or a reference, several slices of the same resource type sliced by
  `type`, a slice told apart by a required binding (33 slices in 17 packages;
  none of them had a `match` before either), or no discriminator anywhere in
  the chain. Their cardinality is skipped and listed in `result.notChecked` — an
  honest gap instead of a false `fs902`. The binding ones need the terminology
  engine asked while slices are matched.
- **A slice by the target of a reference is checked only when the target is at
  hand** (§10.1): a discriminator through `resolve()` — 12 slicings in 17
  packages, 9 by `profile` (genomics-reporting, mCODE) and 3 by `value` (the
  example lipid profile of the core) — places an item whose reference leads to a
  contained resource or to an entry of the Bundle being validated. An item that
  refers elsewhere is not placed, and the slices it may belong to are listed in
  `result.notChecked`: the walk asks no store of resources, and the question is
  not deferred.
- **A profile of a primitive type is not applied** (§5.3).
- **Permissive JSON shape (Java parity).** The HL7 Java reference
  validator is permissive by default on certain JSON-shape questions
  (e.g. accepts a scalar where a `0..*` element requires an array; turns
  it into "must be JSON Array" only under the `fmt` module). We chose
  **spec-strict by default** (`fs203` expected-array fires
  unconditionally). If/when we need parity with Java's permissive default
  — e.g. for FHIR-server compatibility against real-world clients that
  emit scalars — the validator can grow an opt-in flag
  `options.permissiveArrayShape: true` (symmetric to `options.strict`).
  Until then, Graham tests that depend on Java's permissive scalar
  acceptance are skipped with explicit notes
  (see [test/cases/imports/FHIR-TEST-CASES.md](test/cases/imports/FHIR-TEST-CASES.md) →
  "Java permissive defaults").

- **`fhir_comments` is an unknown element.** FHIR JSON has no such property
  (it was a DSTU2 device). It is reported as `fs201` like any other unknown
  property, whatever it holds and wherever it stands — next to a primitive too
  (`_id.fhir_comments`). The reference validator (7.0.10, run on R4 and R5)
  does the same: "Unrecognized property 'fhir_comments'"; it accepts the
  property only for DSTU2 or with `allow-comments`. There is no setting that
  accepts it alone: `skip: [{ rule: 'unknown-element' }]` switches every
  unknown element off.

- **Reference resolution semantics (refers vs FHIRPath %context).** Some
  Graham tests (`fhirpath-good`) expect a Reference to be valid because
  the field profile narrows via FHIRPath `%context` constraints, while
  the literal `refers: [...]` list disallows the actual target type. We
  only honor the literal `refers` list; profile-via-FHIRPath narrowing
  isn't supported.

- **R4 `Resource.id` typing.** In R4 SDs, `Resource.id` is declared with
  `code: "http://hl7.org/fhirpath/System.String"` and
  `extension.valueUrl: "string"` — the fhir-type extension says `"string"`,
  not `"id"`; R4B and later state `id` (in the schema:
  `type: 'System.String', fhirType: 'id'` — docs/system-types.md). The
  translator keeps what the SD says. The **validator** checks the value as
  an id all the same: the R4 text gives the rule of an id ("up to 64
  characters long … ASCII letters, numerals, '-' and '.'"), and the
  reference validator reports `Invalid Resource id`. It is an entry of
  `DEFAULT_CONFIG.formatOverrides` (`{ type: …/Resource, path: id, declared: string,
  format: id }`): the node is recognised by where it is written, so `Element.id` and
  every other string are untouched. Cases:
  `patient-id-bad-1/3 / R4`, `resource-invalid-id-3`,
  `contained-resource-bad-id`.

- **`ElementDefinition.id` is not held to the format of an id.** R4B alone
  states `Element.id` with the fhir-type `id`, and its own definitions break
  that: the id of an element is its path (`Extension.value[x]`,
  `Patient.name:official`). The id of an ElementDefinition is checked as a
  string — the Java validator skips the format there too ("an old issue with
  ElementDefinition.id") — and every other `Element.id` of R4B as an id
  (`Patient.name.id = 'a b'` is `fs110`, as in Java). The second entry of
  `formatOverrides`; `formatOverrides: []` checks both as their definitions state.

- **Extension-only primitive with required binding.** A primitive field
  with `binding.strength: required` cannot be satisfied by `_field`
  alone (data-absent-reason pattern) — the code MUST be present. Per
  chat.fhir.org consensus: Grahame Grieve ("not if there's a required
  binding"), Elliot Silver ("for a code-type element with a required
  binding, no"), Lloyd McKenzie. This is a **static schema check** in
  `walkObject`'s shadow-handling branch: when a `_field` is encountered
  with no corresponding value, we look up the field's binding and emit
  `fs501` if strength is `required` (no terminology engine required —
  the rule is purely about value presence). Aidbox takes the
  permissive interpretation here (extension-only satisfies because its
  binding check is value-driven); we diverge for spec compliance. See
  `test/cases/validator/real-resources.yaml` ("ServiceRequest with
  primitive extension on status/intent") and `fhir-tests-r4-bad.yaml`
  (allergy `_category`).

- **Profile-level Identifier-value pattern constraint.** Profiles that
  refine `Identifier.value` with a string-length or regex pattern
  (e.g. minimum-length 20 digits in the `jv-patient` upstream test) do
  not currently produce a validation issue. Affected: `fhir-tests/jv-patient-bad`.

### 15.1 Stricter-than-spec behaviour (documented)

Cases where the validator deliberately rejects input that the literal
FHIR R4 spec would permit, because the rejection matches widely-shared
canonical-form conventions and HAPI/Java reference behaviour.

- **dateTime / date calendar validation.** The R4 dateTime/date regex
  permits any day 01–31 in any month and Feb 29 in any year — i.e. no
  semantic month-length or leap-year check. Our validator additionally
  rejects calendar-impossible dates (`2024-02-31`, `2023-02-29`) with
  `fs108` / `fs107`. Tested in `primitives.yaml`.

- **`integer64` "-0".** The R5 integer64 regex
  `-?([0]|([1-9][0-9]*))` technically matches `-0`. We reject `-0` on
  canonical-form grounds (zero has only one normal representation).
  Tested in `primitives.yaml`.

- **Inactive codes in a strict-VS context.** When a ValueSet has
  `inactive=false` filter (excluding inactive concepts) and the
  instance code is inactive in its CodeSystem, the strict reading of
  the filter would mandate a binding failure. We follow the R5 spec
  note that inactive-code usage is warning-only by design; the
  validator does not emit `fs501` here.

The current implementation also uses placeholder error codes
(`FS-001..FS-041`) instead of the canonical `fsNNN` scheme. Bringing the
implementation in line with §13 is tracked as a code task, not a design
task.

---

## 16. Test-case import strategy

The suites are data-driven YAML files under `test/cases/`, each with a runner in
`test/`:

| cases | runner | what a case is |
| --- | --- | --- |
| `translator/` | `test/translator.test.ts` | a StructureDefinition and the FHIRSchema it gives |
| `validator/` | `test/validator.test.ts` | schemas, data, and the issues expected by `code` + `path` |
| `roundtrip/` | `test/roundtrip.test.ts` | SD → FHIRSchema → SD: the schema, the rows that come back, the header; every case also checks that the result is a fixpoint |
| `snapshot/` | `test/snapshot.test.ts` | a chain of small definitions over `snapshot-world.yaml`: snapshot rows by slice-aware id, and the merged schema |

Two conventions of the converter suites (`roundtrip/`, `snapshot/`):

- A case that is wrong today is **marked, not skipped**: `knownGap: <why>`. It
  must fail; when a fix makes it pass, the runner fails with "remove the mark".
  The marked cases are the list of open gaps.
- Whole packages are tested against a **named baseline**
  (`test/integration/roundtrip-packages.test.ts`, `snapshot-packages.test.ts`,
  `test/integration/baselines/*.json`): per package, *which* definitions do not
  come back the same, and how far apart the rows are. A converter change that
  moves a baseline fails until the file is regenerated with `UPDATE_BASELINE=1`
  and committed; its diff names what was fixed and what was broken.

Details and current numbers: [docs/converter-status.md](docs/converter-status.md) §10.

For the validator we deliberately keep starter cases small and curated;
larger pre-existing test corpora are imported **per feature** as the
implementation gains the surface to pass them.

### 16.0 Import registries

Two registries track per-case import progress against each source:

- **[test/cases/imports/AIDBOX.md](test/cases/imports/AIDBOX.md)** — every
  `deftest` / `testing` block in aidbox's fhir-clj validator suite, marked
  imported / pending / N/A (with reason).
- **[test/cases/imports/FHIR-TEST-CASES.md](test/cases/imports/FHIR-TEST-CASES.md)** — the
  HL7 fhir-test-cases manifest, broken down by module + the
  importable-today subset + a java-message → `fsNNN` mapping table.

Update these when importing.

### 16.1 External sources

- **aidbox/fhir-clj validator tests**
  (`box/libs/fhir-clj/test/fhir/validator/core_test.clj` in the aidbox repository — not
  part of this one; ~3,400 lines). Internal Atomic-EHR reference validator written in Clojure.
  Uses `matcho` matchers against full FHIR R4/R5 package contexts. Each test
  case is rewritten by hand into the YAML format here when the relevant
  feature lands. Their error shape `{:type "constraint-error" :schema-id
  "DomainResource" :context {:id "dom-2"}}` maps to our
  `{ code: 'fs601', schema: 'DomainResource', message: 'dom-2' }`.

- **FHIR/fhir-test-cases (Grahame Grieve, official)**
  ([github.com/FHIR/fhir-test-cases/tree/master/validator](https://github.com/FHIR/fhir-test-cases/tree/master/validator)).
  Cross-implementation conformance suite. Format: `manifest.json` + per-test
  JSON/XML resources + per-implementation expected outputs in `java/`,
  `firely-sdk-*/`. We do not consume the manifest directly. When importing,
  pick a test, rewrite as a YAML case, map FHIR severity/issue-type to our
  `fsNNN`.

- **aidbox FHIRSchema fragments**
  (`box/libs/fhir-clj/resources/fhir-schemas-samples/` in the aidbox repository).
  Hand-written small FHIRSchema profiles (patient with constraint,
  us-core-patient extension, slicing variants). Reusable as fixtures for
  inheritance and slicing tests.

### 16.1a Cases imported from fhir-test-cases

A case named `fhir-tests/<name>` is the entry `<name>` of the manifest. Besides
`data` and the expectation it may carry (runner: `test/validator.test.ts`):

| Field | Meaning |
|---|---|
| `_loadProfile: [file, …]` | files of `../fhir-test-cases/validator` the entry needs. StructureDefinitions are translated and registered; value sets, code systems and implementation guides in the list are not schemas and are left out |
| `_applyProfile: true` | validate against the **first** loaded profile — the `profile.source` of the entry. The rest of the list is what that profile refers to |
| `_applyProfileUrl` | validate against this profile (one that comes from a package) |
| `_profileRun: { valid \| issues \| skip, _skipReason }` | the entry's second run: the same resource against the first loaded profile. A test of its own, `<desc> — by profile`, skipped on its own |
| `_usePackages` | fixture directories instead of the suite's |

A manifest entry with `profile.source` is two runs with two outcomes: the
resource alone (`java`), and the resource against the profile (`profile.java`).
The case itself is the first; `_profileRun` is the second.

**XML.** Fourteen of the loaded profiles are XML. XML does not say what JSON
needs: whether an element repeats, whether `<min value="0"/>` is a number,
where a contained resource starts. `test/support/fhir-xml.ts` reads it with the
schemas of the core in hand — `ElementDefinition.type` is an array because the
schema says so — and guesses nothing from element names. A primitive with an
id or an extension becomes the pair `name` / `_name`. Checked against the JSON
twin of sixteen resources of fhir-test-cases, and against six definitions
published in both formats (`patient`, `observation`, `questionnaire`, `bp`,
`elementdefinition`, an extension): no difference, and `translate()` gives the
same schema.

A case that runs states what it expects (`valid` or `issues`): one that states
nothing fails.

### 16.2 Feature gate

A case can be imported once the validator can actually produce the
expected outcome:

| Feature in import case | Required local capability | Status |
|------------------------|----------------------------|--------|
| Plain primitive checks | done | imported from aidbox `primitives-test` |
| Structure / cardinality | done | hand-seeded |
| Inheritance / SchemaSet | done | hand-seeded |
| Primitive extensions | done | hand-seeded |
| Real-resource validation (R4 fixtures + meta.profile) | done | aidbox `required-element` partly imported |
| Pattern matching (`pattern[X]`, fs205, deep-partial) | done | hand-seeded |
| Fixed value matching (`fixed[X]`, fs206, exact equality) | done | hand-seeded |
| Choice types `value[x]` (fs801, fs802) | done | hand-seeded + aidbox `validation-c/poly` |
| Slicing (collection, fs901, fs902) | done | hand-seeded + aidbox `slicing-validation/Simple slicings` + `extension-test` |
| Cardinality on profiles | done | aidbox `cardinality-test` |
| Empty arrays / empty composites (FHIR no-empty rule) | done | aidbox `validation-c/empty complex type` |
| US Core profile validation | done (both valid + invalid sub-extension after F4) | aidbox `extension-test` |
| Graham fhir-test-cases (HL7 R5 curated) | done | 5 hand-picked cases (patient-good, group-choice-good, group-minimal, list-empty2, group-choice-bad1) |
| Inner-resource walk (Bundle.entry, Patient.contained) | done | aidbox `validation-c/Bundle` + `contained` (simplified) |
| Strict mode (`options.strict: true`) | done | aidbox `unknown-schemas-test/profile` (both strict + non-strict) |
| Reference target check (fs1001, fs1006): a rule per list of targets, the type of a target from its schema | done | hand-crafted: `test/cases/validator/references.yaml` (17), `test/unit/reference-targets.test.ts` (20). Graham references module uses external `java/*` files |
| Resource `id` strict validation | done | Graham `patient-id-bad-*`, `resource-invalid-id-*` (no code changes needed) |
| Excluded keys (`max: 0` → `excluded[]`, fs207) | done | hand-crafted; translator hoists `max="0"` to parent's `excluded[]` |
| Ordered slicing (fs903) | done | hand-crafted; aidbox `slicing-validation/ordered slicing` needs profile fixtures |
| `@default` slice (fallback overlay for unmatched items) | done | hand-crafted; aidbox `slicing-validation/@default slice` needs profile fixtures |
| FHIRPath constraints (fs601, fs602) — default engine `@atomic-ehr/fhirpath`, pluggable | done | hand-crafted (7) + aidbox `Patient.contact pat-1` + `Organization org-1` |
| Top-level root constraints (translator gap) | done | unlocks R4 invariants on root (dom-*, org-*, etc.) |
| Issue severity (`'error' \| 'warning' \| 'information'`) | done | constraints carry their declared severity; runner asserts only errors by default |
| Terminology bindings (fs501/502/503) — pluggable, deferred (§12) | done | hand-crafted (7); test/unit/deferred-checks.test.ts |
| Reference resolution (fs1002) — pluggable, deferred (§12) | done | hand-crafted (4); fragment / urn / same-Bundle entry not asked |
| Reference target profile (fs1007): a target in the same Bundle or contained is validated against the profiles required of it; one elsewhere is deferred with them | done | `test/unit/reference-target-profiles.test.ts` (49); compared with the Java validator on 29 files, verdict the same in 27 |
| Extension URL dereferencing (deep validation) | done | aidbox us-core-race invalid sub-extension now passes |
| Reslicing (slicing inside slice.schema) | done | recursive walk handles it; hand-crafted (2) |
| openAtEnd slicing (fs904) | done | hand-crafted (5) |
| modifierExtension MU rule (fs1102) | done | hand-crafted (3) |
| Where an extension may be used: `context`, `contextInvariant`, FHIR versions (fs1103–fs1105, §5.18) | done | `test/unit/extension-context.test.ts` (136); the Java validator run on 300 resources |
| The XHTML of a narrative (fs123–fs127, §5.19) | done | `test/unit/narrative-xhtml.test.ts` (353); the Java validator run on 161 resources |
| Configurable rules (`settings.skip` / `settings.severity`, §5.7) | done | `test/unit/validator-config.test.ts` (71) |
| The FHIRPath engine is told the type of the value (§5.1, `fhirpath`) | done | `test/unit/fhirpath-node-type.test.ts` (13) |
| Schema paths in issues (§5.8) | done | `test/unit/validator-schema-paths.test.ts` (31) |

When adding a new validator capability:

1. Implement the capability.
2. Look up aidbox/fhir-clj tests that exercise it; pick the smallest 3-5.
3. Rewrite as YAML cases under `test/cases/validator/<topic>.yaml`.
4. Land both in the same PR.

### 16.2a FHIR package fixtures

A subset of imported tests references real FHIR R4 resources (`Patient`,
`Observation`, etc.). To support these without committing megabytes of JSON,
the build pipeline downloads and translates `hl7.fhir.r4.core` on demand:

- Script: [scripts/prepare-fixtures.ts](scripts/prepare-fixtures.ts).
- Auto-run on `bun run test` via the `pretest` hook.
- Output goes to `test/fixtures/<pkgId>/<schemaId>.fs.json` (gitignored).
- The output is a cache of `translate()`: each dir records, in `.cache-version`,
  the `CONVERTER_VERSION` ([src/converter/index.ts](src/converter/index.ts)) it was
  built with. A dir is rebuilt when that differs from the current version; the test
  loader refuses a stale dir. The version is bumped by hand when the translator's
  output changes.
- Package tarballs are stored in `.cache/fhir-packages/` and reused.
- Tests load via `loadPackageFixtures('hl7.fhir.r4.core')` from
  [test/test-helpers.ts](test/test-helpers.ts).
- Refresh: bump `CONVERTER_VERSION`, or `bun run prepare-fixtures --force`.

The PACKAGES list ([scripts/prepare-fixtures.ts](scripts/prepare-fixtures.ts)) has 26
entries. The three most cases use:
- `hl7.fhir.r4.core@4.0.1` — 638 schemas (used by most aidbox imports)
- `hl7.fhir.us.core@5.0.1` — 51 schemas (used by aidbox `extension-test`)
- `hl7.fhir.r5.core@5.0.0` — 286 schemas (used by Graham R5 fhir-test-cases samples)

The rest are other versions of US Core and the IGs the imported fhir-test-cases need
(German base profiles, IPS, SDC, …); `hl7.fhir.test.ver*` and `mimic` come from a local
clone of fhir-test-cases.

Each test suite file selects which packages it needs via `defaults.usePackages: ['hl7.fhir.r4.core', ...]` or the legacy shortcut `defaults.useR4: true`.

### 16.3 Why not mass-import as `skip: true`

Tempting (visible scale of work) but rejected: a tree of skipped cases is
silent noise, drifts out of sync with the live implementation, and creates
the illusion of coverage. Let the import strategy above govern incremental
growth.

The goal "keep skipped cases zero" is not met: `test/cases/validator/` has 87
cases with `skip: true` and 13 skipped profile runs (`_profileRun`), each with
a `_skipReason` that names the gap. 55 of the 87 state no expectation yet. A skipped
case can go stale unnoticed; the converter suites use `knownGap` instead, which
cannot (§16).

## 17. References

- Design conversations (canonical source of intent):
  - [transcripts/transcript_04-02-2026.md](transcripts/transcript_04-02-2026.md)
  - [transcripts/transcript_04-03-2026.md](transcripts/transcript_04-03-2026.md)
- Reference documents:
  - Validator configuration — [docs/validator-config.md](docs/validator-config.md)
  - Schema paths in issues — [docs/validator-schema-paths.md](docs/validator-schema-paths.md)
  - Merge and snapshot generation — [docs/snapshoting.md](docs/snapshoting.md)
  - Reverse converter — [docs/reverse-converter-corner-cases.md](docs/reverse-converter-corner-cases.md)
  - Measured state of the converter — [docs/converter-status.md](docs/converter-status.md)
  - Changes between versions — [CHANGELOG.md](CHANGELOG.md)
- Implementation:
  - Public API — [src/index.ts](src/index.ts)
  - Translator entry point — [src/converter/index.ts](src/converter/index.ts)
  - Translator helpers — [src/converter/](src/converter/)
  - Reverse, merge, snapshot — [to-structure-definition.ts](src/converter/to-structure-definition.ts),
    [merge.ts](src/converter/merge.ts), [snapshot.ts](src/converter/snapshot.ts)
  - Validator entry point — [src/validator/index.ts](src/validator/index.ts); it lists the
    files of the validator by topic
  - Validator configuration — [src/validator/config.ts](src/validator/config.ts)
  - Validator primitives — [src/validator/primitives.ts](src/validator/primitives.ts)
  - Type definitions — [src/converter/types.ts](src/converter/types.ts)
- Examples — [spec/examples/](spec/examples/)
- FHIR upstream:
  - FHIR R6 profiling overview — <https://build.fhir.org/profiling.html>
  - FHIR R6 ElementDefinition — <https://build.fhir.org/elementdefinition.html>
  - FHIR R6 StructureDefinition — <https://build.fhir.org/structuredefinition.html>
