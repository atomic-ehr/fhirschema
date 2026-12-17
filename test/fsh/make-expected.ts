// The oracle for the FSH compiler: SUSHI compiles each test/fsh/cases/*.fsh to
// StructureDefinitions (differential only), ValueSets, CodeSystems and Instances, and every
// Instance is validated against SUSHI's definitions. The result is written to
// test/fsh/expected/<case>.json and the compiler is compared with it.
//   bun test/fsh/make-expected.ts
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createFshValidator } from './sushi-export';

const dir = join(import.meta.dir, 'cases');
const out = join(import.meta.dir, 'expected');
const validator = await createFshValidator({ canonical: 'http://example.org' });

for (const file of readdirSync(dir).filter((f) => f.endsWith('.fsh'))) {
  const content = readFileSync(join(dir, file), 'utf8');
  const result = await validator.validate([{ path: file, content }]);
  const definitions = result.definitions as Array<Record<string, unknown>>;
  const structureDefinitions = definitions.filter((d) => d.resourceType === 'StructureDefinition');
  const expected = {
    sushiErrors: result.sushi.errors.map((e) => e.message),
    structureDefinitions,
    terminology: definitions.filter((d) => d.resourceType !== 'StructureDefinition'),
    instances: result.instances.map((i) => ({
      name: i.name,
      resource: i.resource,
      valid: i.result.valid,
      issues: i.result.issues
        .filter((x) => (x.severity ?? 'error') === 'error')
        .map((x) => `${x.code} ${x.path.join('.')}`),
    })),
  };
  writeFileSync(
    join(out, file.replace(/\.fsh$/, '.json')),
    `${JSON.stringify(expected, null, 1)}\n`,
  );
  // biome-ignore lint/suspicious/noConsole: a script that reports what it wrote
  console.log(
    file,
    structureDefinitions.length,
    'structure definitions',
    expected.instances.map((i) => `${i.name}:${i.valid ? 'ok' : i.issues.join(',')}`).join(' '),
    expected.sushiErrors,
  );
}
