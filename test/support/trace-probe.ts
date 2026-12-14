// Run in a process of its own by test/unit/fhirpath-default-engine.test.ts: the FHIRPath
// engine prints nothing under `bun test`, so what `trace()` writes to stdout can only be
// seen from outside. Validates one resource whose invariant calls `trace()`.
import { validate, fromSchemas } from '../../src/validator/index';

const U = 'http://example.org/StructureDefinition/';
const Thing = {
  url: `${U}Thing`,
  name: 'Thing',
  type: 'Thing',
  kind: 'resource',
  class: 'resource',
  elements: {
    resourceType: { type: 'code' },
    name: {
      type: 'string',
      constraint: {
        'name-1': { expression: "trace('name').length() <= 3", human: 'short', severity: 'error' },
      },
    },
  },
} as never;

const result = await validate(
  { resolve: fromSchemas((ref) => (ref === 'Thing' || ref === `${U}Thing` ? Thing : undefined)) },
  [],
  { resourceType: 'Thing', name: 'abcd' },
);
process.stdout.write(
  `RESULT ${JSON.stringify({
    issues: result.issues.map((i) => `${i.code} ${i.rule?.key}`),
    setting: process.env.FHIRPATH_TRACE ?? null,
  })}\n`,
);
