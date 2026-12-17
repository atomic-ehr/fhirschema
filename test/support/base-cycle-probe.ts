// Run in a process of its own by test/unit/fhirpath-default-engine.test.ts, with a
// timeout: with the FHIRPath engine before 0.2.2 this validation never ended. The package
// manager answers the type `Thing` with a definition derived from that type — a profile
// declared `specialization`, as `ad-practitioner-profile` of fhir-test-cases is — and the
// FHIRPath engine walks `base` by the last segment of its url.

import { createMemoryManager } from '@atomic-ehr/fhir-canonical-manager';
import { createContext, validate } from '../../src/index.js';
import type { PackageManager, ResolveOptions } from '../../src/validator/source.js';
import { CORE, sd } from './sd.js';

const U = 'http://example.org/StructureDefinition/';
const Thing = sd(
  { type: 'Thing', url: `${U}Thing`, derivation: 'specialization' },
  {
    'Thing.name': { min: 0, max: '1', type: [{ code: 'string' }] },
  },
);
const Derived = sd(
  { type: 'Thing', url: `${U}my-thing`, base: `${U}Thing`, derivation: 'specialization' },
  {
    Thing: {
      constraint: [
        { key: 'my-1', expression: 'name.exists()', human: 'named', severity: 'error' },
      ] as never,
    },
  },
);

const memory = createMemoryManager([Thing, Derived] as unknown as Record<string, unknown>[]);
await memory.init();
// The type `Thing` (its core url) is answered with the derived definition.
const asked = (url: string) => (url === `${CORE}Thing` ? `${U}my-thing` : url);
const fcm: PackageManager = {
  resolveEntry: (url: string, options?: ResolveOptions) =>
    memory.resolveEntry(asked(url), options as never) as never,
  resolve: (url: string, options?: ResolveOptions) => memory.resolve(asked(url), options as never),
};
const result = await validate(
  createContext({ fcm }),
  { resourceType: 'Thing' },
  {
    profiles: [`${U}my-thing`],
  },
);
process.stdout.write(
  `RESULT ${JSON.stringify(result.issues.map((i) => `${i.code} ${i.rule?.key}`))}\n`,
);
