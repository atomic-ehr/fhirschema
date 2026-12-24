// One process that records answers into a shared file: `bun save-probe.ts <file> <prefix> <n>`.
// Each answer is saved on its own — a read, a merge and a write — so several of these
// running at once race for the file (test/unit/terminology.test.ts).
import { jsonTerminologyCache } from '../../src/validator/terminology';

const [file, prefix, count] = process.argv.slice(2);
if (!file || !prefix || !count) throw new Error('usage: save-probe.ts <file> <prefix> <n>');
const cache = jsonTerminologyCache(file, { record: true });
for (let i = 0; i < Number(count); i++) {
  await cache.set(`${prefix}${i}`, { verdict: 'in', by: 'https://tx', at: i });
  await cache.save();
}
