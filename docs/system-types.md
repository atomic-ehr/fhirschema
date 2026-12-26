# System types

`http://hl7.org/fhirpath/System.String` and its seven siblings: what they are in FHIR,
how a FHIRSchema keeps them, and what the validator does with them. The research behind
the decisions is at the end, with links.

Numbers below are measured on the packages in `.cache/ig-packages` (17 packages; the base
definitions of R4 4.0.1, R4B 4.3.0, R5 5.0.0, R6 6.0.0-ballot4).

## What a system type is

A FHIR primitive is an element: `Patient.birthDate` has a value, and next to it an `id`
and `extension`s (in JSON: `birthDate` and `_birthDate`). A **system type** is the value
alone — a bare string, number or date with nothing next to it.

A StructureDefinition uses a system type in three kinds of places, where there is no room
for an `id` or an extension:

| place | written as | why bare |
| --- | --- | --- |
| the `value` of a primitive type (`date.value`) | `System.Date` + fhir-type `date` + a regex | it *is* the value |
| `Element.id` | `System.String` + fhir-type `string` | an XML attribute: `<name id="n1">` |
| `Extension.url` | `System.String` + fhir-type `uri` | an XML attribute: `<extension url="…">` |
| `Resource.id` | `System.String` + fhir-type `id` (`string` in R4) | not an attribute; see "Resource.id" below |

The type entry, as it is in the packages (R4 `Extension.url`):

```json
{ "path": "Extension.url", "representation": ["xmlAttr"],
  "type": [{
    "code": "http://hl7.org/fhirpath/System.String",
    "extension": [{
      "url": "http://hl7.org/fhir/StructureDefinition/structuredefinition-fhir-type",
      "valueUrl": "uri"
    }]
  }] }
```

So in FHIR the system type is the type, and the FHIR type is a remark in an extension. The
extension is described as "compiler magic":

> The FHIR type of a property - used on the value property of a primitive type (for which
> there is no type in the FHIR typing system), and Element.id, Resource.id, and
> Extension.url. All of these have a non-FHIR type in thir structure definition, and this
> specifies the applicable FHIR type. — description of
> [structuredefinition-fhir-type](https://hl7.org/fhir/extensions/5.2.0/StructureDefinition-structuredefinition-fhir-type.html),
> extensions pack 5.2.0. The definition in the package adds the comment "This is in
> effect, compiler magic for the typing system."

Eight system types occur, and no other: `System.String`, `System.Boolean`,
`System.Integer`, `System.Long`, `System.Decimal`, `System.Date`, `System.DateTime`,
`System.Time`. None of the packages defines them — there is no StructureDefinition for
`System.String`; "no children" follows from that, not from a list. They are written by
base definitions only: no differential of a profile in the 17 packages states one.

## In a FHIRSchema

The schema keeps what FHIR says: **the system type is the `type`**. The FHIR type is next
to it, in `fhirType`, and only when it is not the obvious one.

```jsonc
// Element.id, every version
{ "type": "System.String" }
// Extension.url, every version
{ "type": "System.String", "fhirType": "uri" }
// Resource.id — R4
{ "type": "System.String" }
// Resource.id — R4B, R5, R6
{ "type": "System.String", "fhirType": "id" }
```

`fhirType` has three states:

| in the source | in the schema |
| --- | --- |
| the fhir-type extension states the obvious type | nothing |
| it states another type | `fhirType: "<type>"` |
| there is no fhir-type extension | `fhirType: null` |

The obvious type of a system type: `String` → `string`, `Boolean` → `boolean`,
`Integer` → `integer`, `Long` → `integer64`, `Decimal` → `decimal`, `Date` → `date`,
`DateTime` → `dateTime`, `Time` → `time`. In the `value` row of a primitive type the
obvious type is the primitive itself (`positiveInt.value` → `positiveInt`).

How often the default is enough, differentials of the base definitions:

| version | type entries with a system type | default is right | stated in `fhirType` |
| --- | ---: | ---: | --- |
| R4 4.0.1 | 23 | 21 | `Extension.url` → `uri`, `xhtml.value` → `string` |
| R4B 4.3.0 | 23 | 19 | `Extension.url` → `uri`, `Resource.id` → `id`, `Element.id` → `id`, `xhtml.value` → `string` |
| R5 5.0.0 | 24 | 21 | `Extension.url` → `uri`, `Resource.id` → `id`, `xhtml.value` → `string` |
| R6 6.0.0-ballot4 | 24 | 21 | `Extension.url` → `uri`, `Resource.id` → `id`, `xhtml.value` → `string` |

`fhirType: null` is needed for two rows of *snapshots* (`xhtml.id` in R4 and R4B); no
differential needs it. The extension always carries a `valueUrl`.

### The value of a primitive type

A primitive type is a header-only schema (DESIGN.md §3.5): it has no `elements`. Its one
row, `<type>.value`, is kept at the top of the schema under `value`, as an element
description:

```jsonc
// date
{ "name": "date", "kind": "primitive-type", …,
  "value": { "type": "System.Date", "regex": "([0-9]…)?", "representation": ["xmlAttr"] } }
// string
{ …, "value": { "type": "System.String", "regex": "[ \\r\\n\\t\\S]+", "maxLength": 1048576, … } }
// xhtml
{ …, "value": { "type": "System.String", "fhirType": "string", "min": 1, "representation": ["xhtml"] } }
```

`regex` is the `regex` extension of the type entry (19 of the 20 primitives of R4 have
one). The validator does **not** use it: lexical checks are hand-written
(DESIGN.md §3.5). It is kept so that the definition can be written back.

### Back to a StructureDefinition

`toStructureDefinition()` writes the entry the way FHIR does: the code is the FHIRPath
url, the fhir-type extension is written from `fhirType` or from the default, `regex`
after it; with `fhirType: null` no fhir-type extension is written. Checked on the base
definitions: every type entry with a system type comes back as written — R4 23 of 23,
R5 24 of 24, R6 24 of 24.

## In the validator

A value of a system type is checked **as its FHIR type**: `fhirType` when stated, the
obvious one otherwise.

| data | R4 | R5, R6 |
| --- | --- | --- |
| `Patient.id = "bad id!"` | `fs110` — R4 says `string`, but `Resource.id` is checked as an id in every version (`DEFAULT_CONFIG.formatOverrides`, DESIGN.md §15) | `fs110` — they say `id` |
| `Patient.id = 5` | `fs101` | `fs101` |
| `extension.url = ""` | `fs120` | `fs120` |

Nothing changed here against earlier versions of the converter: they replaced the system
type by the FHIR type of the extension, and the validator read that. The FHIRPath engine
is not affected either (15 expressions over `id` and `extension.url` checked before and
after — the same results).

That R4 does not check the format of a resource id is what the R4 definitions say
(DESIGN.md §15, "R4 `Resource.id` typing").

### `_id`, `_url`: rule `system-value`, `fs403`

A bare value has no `id` and no `extension`, so in JSON there is nothing a `_id` or a
`_url` could hold. The validator knows this from the type and reports it:

| code | rule | level | default |
| --- | --- | --- | --- |
| `fs403` | `system-value` | warning | **not checked** |

The rule is in `DEFAULT_CONFIG.skip`, because it is not what implementations do — see
"Resource.id" below. A result lists what was skipped in `notChecked`
(`{ rule: 'system-value', schema, path }`). To check:

```ts
import { DEFAULT_CONFIG, validate } from '@atomic-ehr/fhirschema';

const settings = {
  // drop `system-value` from the defaults
  skip: DEFAULT_CONFIG.skip.filter((s) => s.rule !== 'system-value'),
  // optional: make it an error
  severity: [{ rule: 'system-value', level: 'error' }],
};
```

A selector may name the place: `{ rule: 'system-value', schema: '…/Resource', path: 'id' }`
skips it for `Resource.id` only. `_birthDate` on an ordinary primitive is unaffected.

## What still differs from the published snapshots

Generated snapshots against the shipped ones, six packages: 2329 shipped rows have a
system type; the generated type entry is equal on 2159. Before this change it was 0 of
them (the type was written as the FHIR type) — 1288 differences in
[discrepancies.md](discrepancies.md), cause S-F7.

The 170 that differ, none of them ours to fix:

| rows | what | why |
| ---: | --- | --- |
| 157 | `<Resource>.id` of profiles in US Core, mCODE, HRex, CDex: shipped fhir-type `id`, generated `string` | these are R4 profiles, and R4's `Resource.id` states `string`. The publisher built them against definitions that say `id` (as R4B does); we build from the R4 package we are given. All 157 profiles of these packages have it; all 43 profiles inside R4 core have `string`, as we do |
| 12 | `<primitive>.value` of nine R4 primitives (`code`, `id`, `canonical`, `markdown`, `oid`, `positiveInt`, `unsignedInt`, `url`, `uuid`): shipped fhir-type `string`, generated the primitive's own name | the R4 package disagrees with itself: the differential of `code` states `code`, its snapshot `string`. We build from the differential. Fixed in R4B |
| 1 | `xhtml.id`: shipped has no fhir-type extension, generated has `string` | inherited from `Element.id`, which has one |

## Research

Statements quoted from chat.fhir.org are statements of people, not the specification.
The quotes were read in a local mirror of the chat; the links to it are built from the
stream and topic names and were not opened. The four hl7.org pages were fetched and the
quoted text found in them.

### The specification

- **FHIRPath in FHIR** separates the two kinds of type:
  "Understanding the primitive types is critical: FHIR.string is a different type to
  System.String. The FHIR.string type specializes FHIR.Element, and has the properties
  id, extension, and also the implicit value property that is actually of type of
  System.String." — [R4, FHIRPath](https://hl7.org/fhir/R4/fhirpath.html). The same page
  maps the primitives to system types (`string`, `uri`, `code`, `oid`, `id`, `uuid`,
  `markdown`, `base64Binary` → `System.String`; `integer`, `unsignedInt`, `positiveInt` →
  `System.Integer`; …).
- **XML** says which properties are attributes: "A few properties are represented as
  attributes: values of primitive types in a value attribute, extension URLs in the url
  attribute on an extension, and the id property on elements (but not on resources, where
  the resource id is an element)" — [R4, XML](https://hl7.org/fhir/R4/xml.html).
- **JSON** says where an extension of a primitive goes: "a JSON property with _ prepended
  to the name of the element, which, if present, contains the value's id and/or
  extensions" — [R4, JSON](https://hl7.org/fhir/R4/json.html).
- **`ElementDefinition.type.code`** does not mention system types in any version: "URL of
  Data type or Resource that is a(or the) type used for this element. … Absolute URLs are
  only allowed in logical models." (R4, R5, R6 packages).
- **No definition forbids an extension in so many words.** `Resource.id`, `Element.id` and
  `Extension.url` have no invariant and no text about it, in R4 through R6 (packages). The
  prohibition is a consequence of the type.

### Why FHIR writes it this way

- Grahame Grieve, 2019-12-02: "we used to define those special elements (Element.id,
  Extension.url, [PrimitiveType].value) with the FHIR type as their primary type, and
  extensions defining the actual working type in the different formats. The problem with
  this was that it wasn't accurate. Those elements don't have .id or .extension, but that
  declared that they do. With 4.0.1, we have flipped this over; the type is now a system
  type, without .id or .extension - so we use the FHIRPath types as a conveniently
  available type. And we declare the conceptual FHIR type in an extension" —
  [implementers › "http://hl7.org/fhirpath/System.String"](https://chat.fhir.org/#narrow/stream/implementers/topic/%22http%3A%2F%2Fhl7%2Eorg%2Ffhirpath%2FSystem%2EString%22).
- The change came with the R4 technical correction; before it the format types were
  extensions on `code`, which Grahame Grieve called "a wrong decision" on 2019-08-15 —
  [conformance › Warning - Technical Correction](https://chat.fhir.org/#narrow/stream/conformance/topic/Warning%20-%20Technical%20Correction).
- It broke tooling at the time: the IG Publisher reported "The element Extension.url has a
  fixed of type uri, which is not in the list of allowed types.
  ([http://hl7.org/fhirpath/System.String])" (Lloyd McKenzie, 2021-03-16) —
  [IG creation › BUG: The element Extension.url has a fixed of type uri](https://chat.fhir.org/#narrow/stream/IG.20creation/topic/BUG%3A%20The%20element%20Extension%2Eurl%20has%20a%20fixed%20of%20type%20uri).

### Errors in the published definitions

- `positiveInt` and `unsignedInt` are `System.String` in R4: "intentional" said Grahame
  Grieve on 2020-02-21 —
  [conformance › Int type question in R4 StructureDef](https://chat.fhir.org/#narrow/stream/conformance/topic/Int%20type%20question%20in%20R4%20StructureDef);
  "This was a bug … It was also in R4, but resolved in R4B too, but regressed in R5"
  said Brian Postlethwaite on 2025-08-15 —
  [implementers › structuredefinition-fhir-type for primitive-types](https://chat.fhir.org/#narrow/stream/implementers/topic/structuredefinition-fhir-type%20for%20primitive-types).
  In our packages: `System.String` in R4, `System.Integer` in R4B, R5 and R6 — the R5
  package does not show the regression.
- R6 ballot4 is not consistent with itself: `Resource.id` states fhir-type `id`, and the
  snapshot of 122 of its 131 resources (`Patient` among them) states `string`. The same in
  `6.0.0-snapshot1` (116 of 124).

### Resource.id

The one place where the rule "no extension" is disputed.

- What the entry means: "the id field is a System.String (i.e., no extensions) with the
  same content restrictions of FHIR.id" — Paul Lynch, 2024-01-29, citing tracker
  FHIR-25274. The FHIRPath question — is `Patient.id is System.String` true? — took two
  years (FHIR-44817); the resolution as reported by Brian Postlethwaite on 2025-03-31:
  "Make it clear that Patient.id is a FHIR.id and Patient.id is not a System.String".
  Gino Canessa in the same thread: "FHIR-41183 - the definition is incorrect in R5" —
  [fhirpath › Is a resource id a String?](https://chat.fhir.org/#narrow/stream/fhirpath/topic/Is%20a%20resource%20id%20a%20String%3F).
- Josh Mandel, 2026-05-20: "a decision about Element.id was accidentally over-generalized
  to apply to Resource.id back in 2019"; Grahame Grieve: "it was not an accidental step …
  Resource.id is conceptually a FHIR id, but represented as System.String so it does not
  have the normal primitive children id and extension. that's where we should have been
  from the start. I don't know why the record isn't clear about that"; Josh Mandel: "we
  did discover that basically all implementations currently support extensions on
  Resource.id" —
  [fhir/infrastructure-wg › Resource.id :-)](https://chat.fhir.org/#narrow/stream/fhir%2Finfrastructure-wg/topic/Resource%2Eid%20%3A-%29).

This is why `fs403` is a warning and is off by default: the type says no extension,
implementations accept one, and the people who own the specification do not agree on
`Resource.id`.

## Decisions

Taken with the user while this was done:

1. System types are real types of the schema, written as FHIR writes them — not a FHIR
   type plus a flag "bare value".
2. `type` alone is not enough: `Extension.url` is a `uri` and `Resource.id` an `id`, and
   which one differs by FHIR version. So `fhirType` exists — but only where the default
   does not hold (2 to 4 entries per FHIR version).
3. `fhirType: null` marks a source without the extension, so that the way back does not
   add one.
4. The `regex` of a primitive is kept and not used.
5. `fs403` is a warning, skipped by default.

## Code and tests

- `src/converter/system-types.ts` — the eight types, the defaults.
- `src/converter/element-transformer.ts` (`buildElementType`), `src/converter/index.ts`
  (the `value` row of a primitive), `src/converter/to-structure-definition.ts`
  (`buildType`).
- `src/validator/element-types.ts` — `fhirTypeOf`; `src/validator/walk.ts` — `fs403` where
  `_field` is handled.
- `test/unit/system-types.test.ts` (22 tests); `test/cases/roundtrip/header.yaml`
  ("a primitive type definition with its value row").
