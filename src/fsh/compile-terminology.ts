// ValueSet and CodeSystem.

import type { Entity } from './ast.js';
import type { Compilation } from './compile-state.js';
import type { Json } from './compile-types.js';
import { plainValue } from './values.js';

// --- terminology ----------------------------------------------------------------------
export function compileValueSet(run: Compilation, entity: Entity): Json {
  const include: Json[] = [];
  const exclude: Json[] = [];
  for (const rule of entity.rules) {
    if (rule.constructorName === 'CaretValueRule') continue;
    const list = rule.inclusion === false ? exclude : include;
    const from = rule.from ?? {};
    const system = from.system ? run.names.system(from.system) : undefined;
    const valueSet = (from.valueSets ?? []).map((v) => run.byName.get(v)?.url ?? v);
    if (rule.constructorName === 'ValueSetConceptComponentRule') {
      for (const concept of rule.concepts ?? []) {
        const s = concept.system ? run.names.system(concept.system) : system;
        let entry = list.find((e) => e.system === s && Array.isArray(e.concept));
        if (!entry) {
          entry = { system: s, concept: [] };
          if (valueSet.length) entry.valueSet = valueSet;
          list.push(entry);
        }
        const c: Json = { code: concept.code };
        if (concept.display !== undefined) c.display = concept.display;
        (entry.concept as Json[]).push(c);
      }
    } else if (rule.constructorName === 'ValueSetFilterComponentRule') {
      const entry: Json = {};
      if (system) entry.system = system;
      if (valueSet.length) entry.valueSet = valueSet;
      if (rule.filters?.length) {
        entry.filter = rule.filters.map((f) => ({
          property: f.property,
          op: f.operator,
          value: String(plainValue(f.value, run.names)),
        }));
      }
      list.push(entry);
    } else run.warn(`${rule.constructorName} in a ValueSet is not compiled yet`, rule);
  }
  const compose: Json = { include };
  if (exclude.length) compose.exclude = exclude;
  return {
    resourceType: 'ValueSet',
    name: entity.name,
    id: entity.id,
    url: run.urlOf(entity.name),
    compose,
  };
}

export function compileCodeSystem(run: Compilation, entity: Entity): Json {
  const concepts: Json[] = [];
  const byCode = new Map<string, Json>();
  let count = 0;
  for (const rule of entity.rules) {
    if (rule.constructorName !== 'ConceptRule' || !rule.code) continue;
    const c: Json = { code: rule.code };
    if (rule.display !== undefined) c.display = rule.display;
    if (rule.definition !== undefined) c.definition = rule.definition;
    const parentCode = rule.hierarchy?.[rule.hierarchy.length - 1];
    const parent = parentCode ? byCode.get(parentCode) : undefined;
    if (parent) parent.concept = [...((parent.concept as Json[]) ?? []), c];
    else concepts.push(c);
    byCode.set(rule.code, c);
    count++;
  }
  return {
    resourceType: 'CodeSystem',
    content: 'complete',
    name: entity.name,
    id: entity.id,
    url: run.urlOf(entity.name),
    concept: concepts,
    count,
  };
}
