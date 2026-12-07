// The table of known discrepancies, docs/discrepancies.md. One command re-measures and
// rewrites it:
//   bun run discrepancies
// It runs measure-roundtrip, measure-snapshot and measure-report on the six packages,
// takes the per-cause totals, and writes them next to the totals of the previous run
// (docs/discrepancies.json as committed at HEAD), so every row shows `was -> now`.
// Counts are measured; the status and the note of a row are kept by hand, in STATUS below.
//   --from <report.md>     use an existing measure-report output instead of measuring
//   --previous <file.json> compare with this file instead of HEAD's docs/discrepancies.json
//   --json-only <file>     write only the counts (to make a `--previous` of an old commit)

import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

type Status = 'open' | 'by design' | 'decided' | 'notation' | 'fixed';
// `rows`: count by key. `labels` / `tables`: what a key is and where it belongs — kept so
// that a cause that is gone (count 0, no longer reported) can still be listed as fixed.
type Counts = {
  commit: string;
  rows: Record<string, number>;
  labels: Record<string, string>;
  tables: Record<string, string>;
};

// Keyed by the code of a cause (`R-F4`) or by the start of its label. A cause that is not
// listed is `open` with no note, so a new one shows up by itself.
const STATUS: Array<[key: string, status: Status, note: string]> = [
  ['R-E5', 'by design', 'a primitive type is its header; DESIGN.md §3.5'],
  ['R-E9', 'by design', 'in mode `minimal`; mode `all` keeps the row'],
  ['R-F4', 'open', 'converter-status.md §18'],
  ['R-F8', 'open', 'converter-status.md §18'],
  ['R-F5', 'open', 'a stated default cannot be told from an unstated one'],
  ['R-F15', 'open', 'left: `hierarchy`, `aggregation`, `profile-element`; type-entries.md'],
  ['R-F18', 'open', 'the schema constraint has expression, human, severity only'],
  ['doc lost: ', 'by design', 'mode `minimal` carries no documentation but `short`'],
  ['all: doc lost: ', 'open', 'mode `all` is meant to carry it'],
  ['S-F1', 'by design', 'the validator checks ele-1 / ext-1 in code; not repeated per row'],
  ['S-F5', 'open', 'what is left is mostly an `isCommonBinding` the shipped row does not have; §16'],
  ['S-F7', 'decided', 'what is left differs in the packages themselves; system-types.md'],
  ['S-F8', 'open', 'left: a `type.profile` added, `hierarchy`, a mark the shipped row repeats; type-entries.md'],
  ['S-F10', 'notation', 'the same slot, written with its slicing block'],
  ['S-F14', 'notation', 'the same reference, local form'],
  ['S-F2', 'open', 'same cause as R-F18'],
  ['`base` absent', 'by design', 'mode `minimal`; mode `all` writes it'],
  ['`isModifier` absent', 'by design', 'mode `minimal`; mode `all` writes it'],
  ['`isSummary` absent', 'by design', 'mode `minimal`; mode `all` writes it'],
  ['documentation fields absent', 'by design', 'mode `minimal`'],
];

// What is not a count: three rows of §2.3 of converter-status.md that were decided, not
// measured as a cause of their own.
const DECIDED = [
  'A binding a profile states replaces the name, the description and `isCommonBinding` of its base — as in published snapshots (converter-status.md §16).',
  'The additional bindings of the base are inherited; a published snapshot drops them. 3 rows: `Patient.communication.language` of US Core 6.1 / 8.0 and mCODE (§17).',
  'Slices the validator cannot recognise are not checked and are listed in `result.notChecked` (52 of 212; DESIGN.md §10.1).',
  'The cardinality of a root row is stored by its meaning — `repeats`, `mandatory` — and bounds every use of the type; the validator does not check it yet (§18).',
];

const args = Bun.argv.slice(2);
const option = (name: string): string | undefined => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
};
const git = (...command: string[]): string =>
  Bun.spawnSync(['git', ...command], { stdout: 'pipe', stderr: 'ignore' }).stdout.toString().trim();

function measure(): string {
  const dir = mkdtempSync(join(tmpdir(), 'discrepancies-'));
  const run = (...command: string[]): string => {
    const result = Bun.spawnSync(['bun', 'run', ...command], { stdout: 'pipe', stderr: 'pipe' });
    if (result.exitCode !== 0) throw new Error(`${command[0]} failed:\n${result.stderr}`);
    return result.stdout.toString();
  };
  run('scripts/measure-roundtrip.ts', '--json', join(dir, 'roundtrip.json'));
  run('scripts/measure-snapshot.ts', '--json', join(dir, 'snapshot.json'));
  return run('scripts/measure-report.ts', join(dir, 'roundtrip.json'), join(dir, 'snapshot.json'));
}

// measure-report prints `### title` followed by a table whose last column is the total.
function sections(report: string): Map<string, Array<[label: string, total: number]>> {
  const out = new Map<string, Array<[string, number]>>();
  let current: Array<[string, number]> | undefined;
  for (const line of report.split('\n')) {
    if (line.startsWith('### ')) {
      current = [];
      out.set(line.slice(4).trim(), current);
      continue;
    }
    if (!current || !line.startsWith('|') || line.startsWith('| ---')) continue;
    const cells = line.slice(1, line.lastIndexOf('|')).split('|').map((cell) => cell.trim());
    const total = Number(cells[cells.length - 1]);
    const label = cells[0] as string;
    if (Number.isNaN(total) || label.startsWith('·') || label.startsWith('…')) continue;
    current.push([label, total]);
  }
  return out;
}

const TABLES: Array<[title: string, section: string, prefix?: string]> = [
  ['SD → schema → SD: rows lost or added', 'Roundtrip: element rows lost / extra, by cause'],
  ['SD → schema → SD: fields a validator acts on', 'Roundtrip: semantic field differences on matched rows, by cause'],
  ['SD → schema → SD: documentation fields, mode `all`', 'Roundtrip: documentation fields still differing with preserveSource', 'all: '],
  ['SD → schema → SD: documentation fields, mode `minimal`', 'Roundtrip: documentation fields dropped (default translate)'],
  ['Generated snapshot against the shipped one: rows', 'Snapshot: rows missing / extra by slice-aware id, by cause'],
  ['Generated snapshot against the shipped one: fields a validator acts on', 'Snapshot: semantic field differences on rows matched by id, by cause'],
  ['Generated snapshot against the shipped one: other fields, mode `all`', 'Snapshot: bookkeeping + documentation fields, preserveSource', 'all: '],
  ['Generated snapshot against the shipped one: other fields, mode `minimal`', 'Snapshot: bookkeeping + documentation fields, default mode'],
];

const TOTALS: Array<[label: string, section: string, metric: string]> = [
  ['definitions with a differential', 'Roundtrip totals (default translate)', 'SDs with a differential'],
  ['source rows', 'Roundtrip totals (default translate)', 'source differential rows'],
  ['roundtrip: source rows lost', 'Roundtrip totals (default translate)', 'source rows lost'],
  ['roundtrip: rows the source does not have', 'Roundtrip totals (default translate)', 'output rows the source does not have'],
  ['roundtrip: definitions with the same rows and no difference in validator fields', 'Roundtrip totals (default translate)', 'SDs with the same row set and no semantic field difference'],
  ['roundtrip: differences in validator fields', 'Roundtrip totals (default translate)', 'semantic field differences on matched rows'],
  ['roundtrip: differences in documentation fields, mode `all`', 'Roundtrip totals (preserveSource)', 'documentation field differences on matched rows'],
  ['roundtrip: definitions identical in every field, mode `all`', 'Roundtrip totals (preserveSource)', 'SDs identical (rows, order, every field)'],
  ['snapshot: shipped rows', 'Snapshot totals (default)', 'rows in the shipped snapshots (generated SDs only)'],
  ['snapshot: shipped rows we do not generate', 'Snapshot totals (default)', 'shipped ids missing from the generated list'],
  ['snapshot: generated rows the shipped one does not have', 'Snapshot totals (default)', 'generated ids not in the shipped snapshot'],
  ['snapshot: definitions with the same rows in the same order', 'Snapshot totals (default)', 'SDs with the same ids in the same order'],
  ['snapshot: differences in validator fields', 'Snapshot totals (default)', 'semantic field differences on matched rows'],
  ['snapshot: differences in other fields, mode `all`', 'Snapshot totals (preserveSource)', 'bookkeeping + documentation field differences on matched rows'],
];

const codeOf = (label: string): string => /^[RS]-[EF]\d+/.exec(label)?.[0] ?? label;
// A code (`S-F1`) matches exactly — `S-F1` is not `S-F13`; a label matches by its start.
const statusOf = (key: string): [Status, string] => {
  const hit = STATUS.find(([k]) => (/^[RS]-[EF]\d+$/.test(k) ? key === k : key.startsWith(k)));
  return hit ? [hit[1], hit[2]] : ['open', ''];
};

const report = option('--from') ? readFileSync(option('--from') as string, 'utf8') : measure();
const parsed = sections(report);
// The counts depend on the converter and on the measuring scripts, not on this file.
const dirty =
  git('status', '--porcelain', '--', 'src', 'scripts/lib', 'scripts/measure-roundtrip.ts', 'scripts/measure-snapshot.ts', 'scripts/measure-report.ts') !== '';
const now: Counts = { commit: `${git('rev-parse', '--short', 'HEAD')}${dirty ? '+' : ''}`, rows: {},
  labels: {},
  tables: {},
};

const tables = TABLES.map(([title, section, prefix = '']) => ({
  title,
  rows: (parsed.get(section) ?? [])
    .filter(([label]) => !label.startsWith('other ('))
    .map(([label, total]) => {
      const key = `${prefix}${codeOf(label)}`;
      const text = label.replace(/^[RS]-[EF]\d+ /, '').replace(/^doc lost: /, '');
      now.rows[key] = total;
      now.labels[key] = text;
      now.tables[key] = title;
      return { key, label: text, total };
    })
    .sort((a, b) => b.total - a.total),
  other: (parsed.get(section) ?? []).find(([label]) => label.startsWith('other ('))?.[1] ?? 0,
}));
const totals = TOTALS.map(([label, section, metric]) => {
  const total = parsed.get(section)?.find(([m]) => m === metric)?.[1];
  if (total !== undefined) now.rows[`total: ${label}`] = total;
  return { key: `total: ${label}`, label, total };
});

if (option('--json-only')) {
  writeFileSync(option('--json-only') as string, `${JSON.stringify(now, null, 1)}\n`);
  process.exit(0);
}

const previousText = option('--previous')
  ? readFileSync(option('--previous') as string, 'utf8')
  : git('show', 'HEAD:docs/discrepancies.json');
const previous: Counts | undefined = previousText ? JSON.parse(previousText) : undefined;
const was = (key: string): string => {
  const value = previous?.rows[key];
  return value === undefined ? '' : String(value);
};
const arrow = (key: string, total: number | undefined): string => {
  const before = previous?.rows[key];
  if (total === undefined) return '';
  if (before === undefined || before === total) return '';
  return total < before ? `−${before - total}` : `+${total - before}`;
};

const lines: string[] = [
  '# Discrepancies',
  '',
  'What `SD → FHIRSchema → SD` and the generated snapshots still get differently, by cause.',
  'Written by `bun run discrepancies` — the counts are measured, do not edit them. The status',
  'and the note of a row are kept by hand in `scripts/discrepancies.ts`.',
  '',
  'Six packages: `hl7.fhir.r4.core` 4.0.1, `us.core` 8.0.0-ballot and 6.1.0, `us.mcode` 4.0.0,',
  '`davinci-hrex` 1.1.0, `davinci-cdex` 2.1.0. How each number is counted, and the history of',
  'every cause: [converter-status.md](converter-status.md).',
  '',
  `Now: \`${now.commit}\`${previous ? `. Was: \`${previous.commit}\`.` : '.'}`,
  '',
  'Status: **open** — to be fixed; **by design** — the format does not carry it on purpose;',
  '**decided** — a deliberate difference from the published result; **notation** — the same',
  'thing written another way; **fixed** — gone since the previous run.',
  '',
  '## Totals',
  '',
  '| | was | now | change |',
  '| --- | ---: | ---: | ---: |',
  ...totals.map((t) => `| ${t.label} | ${was(t.key)} | ${t.total ?? ''} | ${arrow(t.key, t.total)} |`),
];
for (const table of tables) {
  lines.push('', `## ${table.title}`, '', '| code | cause | was | now | change | status | note |', '| --- | --- | ---: | ---: | ---: | --- | --- |');
  for (const row of table.rows) {
    const [status, note] = statusOf(row.key);
    const code = /^(all: )?[RS]-[EF]\d+$/.test(row.key) ? row.key.replace('all: ', '') : '';
    lines.push(`| ${code} | ${row.label} | ${was(row.key)} | ${row.total} | ${arrow(row.key, row.total)} | ${status} | ${note} |`);
  }
  // A cause the previous run had and this one does not report: it is gone.
  for (const [key, count] of Object.entries(previous?.rows ?? {})) {
    if (previous?.tables?.[key] !== table.title || now.rows[key] !== undefined) continue;
    const code = /^(all: )?[RS]-[EF]\d+$/.test(key) ? key.replace('all: ', '') : '';
    lines.push(`| ${code} | ${previous.labels[key]} | ${count} | 0 | −${count} | fixed | |`);
  }
  if (table.other > 0) lines.push(`| | other, not grouped | | ${table.other} | | open | see converter-status.md |`);
}
lines.push('', '## Decided, not counted as a cause', '', ...DECIDED.map((line) => `- ${line}`), '');

writeFileSync('docs/discrepancies.md', lines.join('\n'));
writeFileSync('docs/discrepancies.json', `${JSON.stringify(now, null, 1)}\n`);
console.log(`docs/discrepancies.md: ${Object.keys(now.rows).length} rows at ${now.commit}`);
