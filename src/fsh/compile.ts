// FSH → StructureDefinitions (differential only, no snapshot), ValueSets, CodeSystems and
// resources. The input is the parse tree of SUSHI (`sushiImport.importText`, RuleSets
// already inserted). Rules are applied to a working tree in FHIRSchema shape, written out
// as a differential (differential.ts) and read back with `translate()`: a profile of the
// same FSH is built on, and an Instance filled from, exactly what will be validated. What SUSHI
// infers on its own (an extension's `url`, `value[x]` 0..0 next to sub-extensions, the
// sum of required slices, values implied by a profile) is inferred here too;
// docs/fsh-corner-cases.md lists where and why it differs.
//
// The code is in the files beside this one:
//   compile-types.ts         the types of the compiler: its options and result, the working tree of a definition
//   compile-state.ts         the state of one compilation: what the FSH has, what was compiled, how a definition is found
//   compile-structures.ts    Profile, Extension, Logical, Resource: a definition from its rules
//   compile-elements.ts      the element a path names: choices, slices, cardinalities
//   compile-terminology.ts   ValueSet and CodeSystem
//   compile-instances.ts     Instance: a resource from its rules and from what its profile fixes
//   compile-tree.ts          the working tree: an element by name, slicing, carets, small helpers

import type { FshDoc } from './ast.js';
import { buildInstance } from './compile-instances.js';
import { at, createCompilation } from './compile-state.js';
import { compileStructure } from './compile-structures.js';
import { compileCodeSystem, compileValueSet } from './compile-terminology.js';
import type { CompiledInstance, CompileOptions, CompileResult, Json } from './compile-types.js';

export { elementAt } from './compile-tree.js';
export type {
  CompiledInstance,
  CompileMessage,
  CompileOptions,
  CompileResult,
} from './compile-types.js';

export function compileFsh(docs: FshDoc[], options: CompileOptions): CompileResult {
  const run = createCompilation(docs, options);

  // --- run ------------------------------------------------------------------------------
  const structureDefinitions: Json[] = [];
  for (const entity of run.structures) {
    run.currentRules = entity.rules;
    compileStructure(run, entity);
    const sd = run.written.get(entity);
    if (sd) structureDefinitions.push(sd);
  }
  const terminology = [
    ...run.valueSets.map((x) => compileValueSet(run, x)),
    ...run.codeSystems.map((x) => compileCodeSystem(run, x)),
  ];
  const out: CompiledInstance[] = run.instances.map((entity) => {
    const of = entity.instanceOf ? run.schemaOf(entity.instanceOf) : undefined;
    return {
      name: entity.name,
      usage: entity.usage ?? 'Example',
      // Not found stays named: the validator then reports the profile as unknown (fs701)
      // instead of passing an empty resource.
      instanceOf: of?.url ?? entity.instanceOf,
      ...at(entity),
      resource: buildInstance(run, entity),
    };
  });
  for (const ref of run.needed)
    if (!run.told.has(ref)) run.error(`${ref} cannot be used: ${run.why(ref)}`);
  return {
    structureDefinitions,
    terminology,
    instances: out,
    errors: run.errors,
    warnings: run.warnings,
  };
}
