// Says which invariants of which package `DEFAULT_CONFIG.replace` replaces.
//
//   bun run scripts/default-replacements.ts <directory> [<directory> …]
//
// A directory is an unpacked package (its `package` folder is read when there is one): every
// StructureDefinition in it is translated and each of its invariants is asked for a
// replacement, the way the validator asks. One line per directory: the invariants replaced
// (`key`, or `key@path` for one on a nested element), or `-`.
//
// An entry of `DEFAULT_CONFIG.replace` that names a text (`published`) lists no versions, so
// this is how to see what a version published later gets: unpack it and run this. The table
// "Which versions the entries that name a text apply to" of docs/validator-config.md is its
// output.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { translate } from '../src/converter/index';
import type { StructureDefinition } from '../src/converter/types';
import { compileConfig, type RuleAddress, replacementFor } from '../src/validator/config';

type Node = {
  constraint?: Record<string, { expression?: string }>;
  elements?: Record<string, Node>;
};

const invariantsOf = (node: Node, path: string, out: [string, string, string][]) => {
  for (const [key, constraint] of Object.entries(node.constraint ?? {})) {
    if (constraint.expression) out.push([path, key, constraint.expression]);
  }
  for (const [name, element] of Object.entries(node.elements ?? {})) {
    invariantsOf(element, path ? `${path}.${name}` : name, out);
  }
  return out;
};

const directories = process.argv.slice(2);
if (directories.length === 0) {
  console.error('usage: bun run scripts/default-replacements.ts <directory> [<directory> …]');
  process.exit(2);
}

// The defaults name no schema that has to be looked up: nothing is asked of a registry.
const config = await compileConfig(undefined, async () => undefined);

for (const directory of directories) {
  const at = existsSync(join(directory, 'package')) ? join(directory, 'package') : directory;
  const replaced = new Set<string>();
  let definitions = 0;
  for (const file of readdirSync(at).sort()) {
    if (!file.endsWith('.json')) continue;
    // The files of hl7.fhir.r3.core begin with a byte order mark, which JSON.parse refuses.
    const text = readFileSync(join(at, file), 'utf8').replace(/^\uFEFF/, '');
    const resource = JSON.parse(text) as StructureDefinition;
    if (resource.resourceType !== 'StructureDefinition') continue;
    definitions++;
    const schema = translate(resource);
    for (const [path, key, published] of invariantsOf(schema as Node, '', [])) {
      const address: RuleAddress = { rule: 'constraint', schema: schema.url, key };
      if (path) address.path = path;
      if (replacementFor(config, address, schema.version, published) !== undefined) {
        replaced.add(path ? `${key}@${path}` : key);
      }
    }
  }
  const keys = [...replaced].sort().join(' ') || '-';
  console.log(`${basename(directory).padEnd(36)} ${String(definitions).padStart(4)}  ${keys}`);
}
