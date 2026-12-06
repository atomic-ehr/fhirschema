// Cause labels for a field that differs between a source differential row and the same
// row after SD -> FHIRSchema -> SD. Labels are stable strings: docs/converter-status.md
// quotes them.

import type { StructureDefinition, StructureDefinitionElement } from '../../src/converter/types';
import { canon } from './measure';

export interface FieldDiff {
  field: string;
  kind: 'lost' | 'added' | 'changed';
  source: StructureDefinitionElement;
  output: StructureDefinitionElement;
  sd: StructureDefinition;
}

// Where the row sits: this decides which converter rule handled it.
export function rowPosition(el: StructureDefinitionElement): string {
  if (!el.path.includes('.')) return 'root row';
  if (el.path.endsWith('[x]')) return el.sliceName ? 'value[x] type-slice row' : 'value[x] row';
  if (el.sliceName) return 'slice row';
  return 'element row';
}

// Names of the leaf keys that differ between two JSON values (array indices dropped),
// each tagged lost / added / changed. Arrays of objects are aligned by `key`, `code`,
// `url`, `identity` when every item has one, otherwise by position.
function subDiff(a: unknown, b: unknown, prefix: string, out: Set<string>): void {
  if (JSON.stringify(canon(a)) === JSON.stringify(canon(b))) return;
  if (a === undefined) {
    out.add(`${prefix} added`);
    return;
  }
  if (b === undefined) {
    out.add(`${prefix} lost`);
    return;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    const idKey = ['key', 'code', 'url', 'identity'].find((k) =>
      [...a, ...b].every((item) => item && typeof item === 'object' && typeof item[k] === 'string'),
    );
    if (idKey) {
      const index = (list: unknown[]) =>
        new Map(list.map((item) => [(item as Record<string, string>)[idKey], item]));
      const am = index(a);
      const bm = index(b);
      for (const id of new Set([...am.keys(), ...bm.keys()])) {
        if (!bm.has(id)) out.add(`${prefix}[] item lost`);
        else if (!am.has(id)) out.add(`${prefix}[] item added`);
        else subDiff(am.get(id), bm.get(id), prefix, out);
      }
      if (out.size === 0) out.add(`${prefix}[] order changed`);
      return;
    }
    if (a.length !== b.length) {
      out.add(`${prefix}[] length ${a.length > b.length ? 'shrunk' : 'grew'}`);
      return;
    }
    const sorted = (list: unknown[]) => JSON.stringify(list.map((x) => JSON.stringify(canon(x))).sort());
    if (sorted(a) === sorted(b)) {
      out.add(`${prefix}[] order changed`);
      return;
    }
    a.forEach((item, i) => subDiff(item, b[i], prefix, out));
    return;
  }
  if (a && b && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
    const ao = a as Record<string, unknown>;
    const bo = b as Record<string, unknown>;
    for (const key of new Set([...Object.keys(ao), ...Object.keys(bo)])) {
      subDiff(ao[key], bo[key], prefix ? `${prefix}.${key}` : key, out);
    }
    return;
  }
  out.add(`${prefix} changed`);
}

function describeSubDiff(a: unknown, b: unknown): string {
  const out = new Set<string>();
  subDiff(a, b, '', out);
  return [...out]
    .map((s) => s.trim())
    .sort()
    .join('; ');
}

const scalar = (value: unknown): string => (value === undefined ? '(absent)' : JSON.stringify(value));

function valueOf(el: StructureDefinitionElement, field: string): unknown {
  const record = el as Record<string, unknown>;
  if (!field.endsWith('[x]')) return record[field];
  const prefix = field.slice(0, -3);
  const key = Object.keys(record).find((k) => k.startsWith(prefix) && k.length > prefix.length);
  return key ? { [key]: record[key] } : undefined;
}

const card = (el: StructureDefinitionElement): string =>
  el.min === undefined && el.max === undefined ? '(none)' : `${el.min ?? ''}..${el.max ?? ''}`;

export function classifyCardinality(
  source: StructureDefinitionElement,
  output: StructureDefinitionElement,
  sd: StructureDefinition,
): string {
  const derivation = sd.derivation === 'constraint' ? 'profile' : 'base definition';
  return `${rowPosition(source)}, ${derivation}: ${card(source)} -> ${card(output)}`;
}

export function classifyRoundtripField(diff: FieldDiff): string {
  const { field, kind, source, output } = diff;
  const a = valueOf(source, field);
  const b = valueOf(output, field);
  const position = rowPosition(source);
  if (['mustSupport', 'isModifier', 'isSummary'].includes(field)) {
    return `${position}: ${scalar(a)} -> ${scalar(b)}`;
  }

  if (field === 'type') {
    const types = (source.type ?? []) as Array<{ code?: string }>;
    const detail = kind === 'changed' ? describeSubDiff(a, b) : kind;
    const system = types.some((t) => t.code?.startsWith('http://hl7.org/fhirpath/System.'))
      ? ' [FHIRPath System.* type code]'
      : '';
    const multi = types.length > 1 ? ' [multi-type]' : '';
    return `${position}: ${detail}${system}${multi}`;
  }

  if (field === 'binding') {
    if (kind === 'lost') {
      const binding = source.binding as { valueSet?: string } | undefined;
      return `${position}: binding dropped${binding?.valueSet ? '' : ' (no valueSet)'}`;
    }
    return `${position}: ${kind === 'changed' ? describeSubDiff(a, b) : kind}`;
  }

  if (kind === 'changed') return `${position}: ${describeSubDiff(a, b) || 'value changed'}`;
  return position;
}
