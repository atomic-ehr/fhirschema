import { describe, expect, it } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// The README is what npm shows, and npm resolves a relative link against the default branch,
// `main`, which has other files. So a link to a file of this repository names the tag of the
// version in package.json.
const root = join(import.meta.dir, '..', '..');
const readme = readFileSync(join(root, 'README.md'), 'utf8');
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
  version: string;
};
const links = [...readme.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1] as string);
const REPOSITORY = 'https://github.com/atomic-ehr/fhirschema/';

describe('README: links to the files of the repository', () => {
  it('no link is relative', () => {
    expect(links.filter((link) => !/^[a-z]+:/.test(link) && !link.startsWith('#'))).toEqual([]);
  });

  it('each names the tag of the version in package.json and a file that is there', () => {
    const own = links.filter((link) => link.startsWith(REPOSITORY));
    expect(own.length).toBeGreaterThan(0);
    const prefix = `${REPOSITORY}blob/v${version}/`;
    expect(own.filter((link) => !link.startsWith(prefix))).toEqual([]);
    const files = own.map((link) => link.slice(prefix.length).split('#')[0] as string);
    expect(files.filter((file) => !existsSync(join(root, file)))).toEqual([]);
  });
});
