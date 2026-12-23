import { describe, expect, it } from 'bun:test';
import { Glob } from 'bun';

// The package is published as plain ES modules compiled by tsc, which does not rewrite import
// paths: Node resolves `./merge.js`, never `./merge`. Bun and the bundler resolution of the
// typecheck accept both, so only this test (and Node itself) sees a missing extension.
describe('the sources are ES modules Node can load', () => {
  it('every relative import names its file: .js or .json', async () => {
    const root = `${import.meta.dir}/../../src`;
    const bare: string[] = [];
    for await (const file of new Glob('**/*.ts').scan(root)) {
      const source = await Bun.file(`${root}/${file}`).text();
      for (const [, path] of source.matchAll(
        /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)['"](\.{1,2}\/[^'"]*)['"]/g,
      )) {
        if (path !== undefined && !/\.(js|json)$/.test(path)) bare.push(`${file}: ${path}`);
      }
    }
    expect(bare).toEqual([]);
  });
});
