// Run in a process of its own by test/unit/fhirpath-default-engine.test.ts, with a
// timeout: with the FHIRPath engine before 0.2.2 this validation never ended. The registry answers the NAME of a type with a schema derived from that type —
// a profile declared `specialization`, as `ad-practitioner-profile` of fhir-test-cases
// is — and the FHIRPath engine walks `base` by the last segment of its url.
import { validate, fromSchemas } from '../../src/validator/index';

const U = 'http://example.org/StructureDefinition/';
const rule = { expression: 'name.exists()', human: 'named', severity: 'error' };
const Thing = {
  url: `${U}Thing`,
  name: 'Thing',
  type: 'Thing',
  kind: 'resource',
  class: 'resource',
  elements: { resourceType: { type: 'code' }, name: { type: 'string' } },
} as never;
const Derived = {
  url: `${U}my-thing`,
  name: 'MyThing',
  type: 'Thing',
  kind: 'resource',
  class: 'resource',
  derivation: 'specialization',
  base: `${U}Thing`,
  constraint: { 'my-1': rule },
} as never;

const byRef: Record<string, unknown> = {
  // The name of the type is answered with the derived schema.
  Thing: Derived,
  [`${U}Thing`]: Thing,
  [`${U}my-thing`]: Derived,
};
const result = await validate({ resolve: fromSchemas((ref) => byRef[ref] as never) }, [Derived], {
  resourceType: 'Thing',
});
process.stdout.write(
  `RESULT ${JSON.stringify(result.issues.map((i) => `${i.code} ${i.rule?.key}`))}\n`,
);
