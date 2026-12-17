// Run in a process of its own by test/unit/fhirpath-default-engine.test.ts: the FHIRPath
// engine prints nothing under `bun test`, so what `trace()` writes to stdout can only be
// seen from outside. Validates one resource whose invariant calls `trace()`.

import { validate } from '../../src/index.js';
import { sd, testContext } from './sd.js';

const Thing = sd(
  { type: 'Thing' },
  {
    'Thing.name': {
      min: 0,
      max: '1',
      type: [{ code: 'string' }],
      constraint: [
        {
          key: 'name-1',
          expression: "trace('name').length() <= 3",
          human: 'short',
          severity: 'error',
        },
      ],
    },
  },
);

const ctx = await testContext([Thing]);
const result = await validate(ctx, { resourceType: 'Thing', name: 'abcd' });
process.stdout.write(
  `RESULT ${JSON.stringify({
    issues: result.issues.map((i) => `${i.code} ${i.rule?.key}`),
    setting: process.env.FHIRPATH_TRACE ?? null,
  })}\n`,
);
