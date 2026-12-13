import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CONVERTER_VERSION, translate } from '../converter/index.js';
import type { FHIRSchema } from '../converter/types.js';
import type { RegistryPackage } from '../validator/registry.js';

type Json = Record<string, unknown>;

/**
 * The schemas of one unpacked FHIR package (`<dir>/package`): every StructureDefinition,
 * translated. With `cacheDir` the translation is kept on disk per converter version —
 * the R4 core takes ~2 s to translate and ~0.3 s to read back.
 */
export function loadPackageSchemas(dir: string, cacheDir?: string): RegistryPackage {
  const root = join(dir, 'package');
  const meta = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as Json;
  const name = String(meta.name);
  const version = String(meta.version);
  const dependencies = (meta.dependencies ?? {}) as Record<string, string>;
  const cache = cacheDir && join(cacheDir, `${name}#${version}.v${CONVERTER_VERSION}.json`);
  if (cache && existsSync(cache)) {
    const schemas = JSON.parse(readFileSync(cache, 'utf8')) as FHIRSchema[];
    return { name, version, dependencies, schemas };
  }
  const schemas: FHIRSchema[] = [];
  for (const file of structureDefinitionFiles(root)) {
    const sd = JSON.parse(readFileSync(join(root, file), 'utf8'));
    // A definition the converter cannot read is left out, as if the package lacked it:
    // data that needs it gets "unknown profile", not a crash of the whole run.
    try {
      schemas.push(translate(sd));
    } catch {}
  }
  if (cache && cacheDir) {
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(cache, JSON.stringify(schemas));
  }
  return { name, version, dependencies, schemas };
}

// `.index.json` names the type of every file, so 4000 value sets of a terminology package
// are not opened to find its 30 profiles.
function structureDefinitionFiles(root: string): string[] {
  const index = join(root, '.index.json');
  if (existsSync(index)) {
    const files = (JSON.parse(readFileSync(index, 'utf8')) as { files?: Json[] }).files ?? [];
    return files
      .filter((f) => f.resourceType === 'StructureDefinition')
      .map((f) => String(f.filename));
  }
  return readdirSync(root).filter(
    (f) => f.startsWith('StructureDefinition-') && f.endsWith('.json'),
  );
}
