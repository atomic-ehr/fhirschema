# FHIRSchema -> StructureDefinition: Corner Cases

This project now supports a backward converter (`toStructureDefinition`) from FHIRSchema into a FHIR `StructureDefinition` differential.

The conversion is best-effort. Some SD details are irreversibly lost in `SD -> FHIRSchema`, so exact reconstruction is impossible in specific cases.

## Irreversible / lossy areas

1. Metadata not represented in FHIRSchema
Only fields carried in FHIRSchema header can be restored. Fields like `id`, `title`, `date`, publisher/contact metadata, mappings, examples, aliases, requirements, comments, and other authoring-time details are not recoverable.

2. Differential vs snapshot provenance
FHIRSchema is a normalized representation and does not preserve whether a rule originally came from differential or snapshot context. The backward converter always emits a differential list.

3. Element-level authoring annotations
`ElementDefinition.id`, `alias`, `mapping`, `example`, `condition`, `definition`, and `requirements` are intentionally stripped by the forward converter, so they cannot be rebuilt.

4. Slicing semantics beyond retained shape
FHIRSchema stores normalized slice structures (`slicing`, `slices`, `match`, optional `schema`). Some source SD authoring patterns (adjacency/order nuances, exact discriminator derivation shape, or equivalent-but-different slice encodings) cannot be reconstructed exactly.

5. Choice element reconstruction
FHIRSchema encodes choices as `choices` + `choiceOf`. The backward converter emits `[x]` declarations and typed variants when needed, but the exact original representation (single multi-type element vs fully expanded typed differential entries) may differ while remaining semantically equivalent.

6. Content references
`contentReference` is converted to `elementReference: { schema, path }` in FHIRSchema: `schema` is the definition named before `#` — for the local form in a profile, the definition of the type — and `path` is the element id without its first segment. Backward conversion always writes the local form `#<type>.<path>`, `<type>` being the type of the schema written, whatever the source said. `elementReference.profile` comes back as the extension `contentReferenceProfile`, `valueUri: "<schema>#<type>.<path>"`, whatever `value[x]` the source used; a value that did not parse (no `#`, an empty side) was kept as `{ schema: <value> }` and comes back as written. In mode `all` the extensions of the row are restored verbatim and the extension is not written a second time. An entry of `profiles` with a `path` comes back as `type.profile` + `_profile` with `elementdefinition-profile-element` = `<code>.<path>` (`<code>` of the type entry; the schema's type for `BackboneElement` / `Element`).

7. Fixed/pattern
`fixed[x]` and `pattern[x]` are kept apart (`fixed` / `pattern` in the schema) and come
back under the same key. Measured: 695 of 699 `fixed[x]` and 156 of 157 `pattern[x]` rows
of the six packages in `docs/converter-status.md`.

8. Cardinality of a profile row
A profile schema says nothing about what it does not constrain, so a row gets back only
the cardinality the profile stated: `min: 1` comes back as `1..`, a prohibited element as
`..0`. `toStructureDefinition(schema, { completeCardinality: true })` writes `min` and
`max` on every row; that is the default for a schema that is not a profile.

9. Profile of a type
`profiles` goes back to `type[].profile` (`Quantity` with profile `SimpleQuantity`), on
a `value[x]` row for the type that has it. A variant whose only content is the profile
is not a row of its own.

10. Slicing and type slices
A slicing comes back with what the schema keeps of it: `discriminator`, `rules`,
`ordered`, `description` — on a `value[x]` row too (a choice sliced by type, as SUSHI
writes every extension value; the binding then stays on the variant row). A schema whose
slices were declared without a slicing row has a slicing with none of these: its row gets
no `slicing`. An extension slot a profile did not restate (only its slices) gets a row with
the slicing alone — no type, no cardinality; a complete description keeps `0..*` and
`Extension`.

11. Variants of a choice with `emitChoiceVariants: 'constrained'`
A typed variant is a row when it has children or states something the `value[x]` row
does not. What it repeats from there (binding, invariants, `short`, flags — translate()
copies them onto every variant) is inherited from the `value[x]` row. No invariant key and
no text is special: an invariant of the variant's own under a key the `value[x]` row also
has, but with another expression, makes it a row.

12. Logical models
A logical model names its type by a url; its rows are written under the url's last segment
(`http://example.org/Model` → `Model.code`), the form StructureDefinition.type asks for.

## Measured state

Numbers for the roundtrip and for snapshot generation, with every remaining category of
difference, are in `docs/converter-status.md` (§2–§4 baseline, §9 current). How the
snapshot is produced is in `docs/snapshoting.md`.

## Practical guidance

1. Treat roundtrip as semantic compatibility, not byte-for-byte SD equality.
2. For strict publishing workflows, keep original StructureDefinitions as source-of-truth artifacts.
3. Use tests that validate key constraints/cardinality/types rather than full JSON identity where lossy areas are involved.
