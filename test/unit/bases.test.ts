import { describe, expect, it } from 'bun:test';
import { type Bases, basesOf, basesOfSync, MAX_BASES } from '../../src/converter/bases';

// One walk along the bases of a definition for the converter, the validator and FSH
// (src/converter/bases.ts): how it ends is what each of them decides by.

interface Def {
  name: string;
  base?: string;
}
const defs = (...list: Def[]) => new Map(list.map((d) => [d.name, d]));
const names = (bases: Bases<Def>) => ({
  chain: bases.chain.map((d) => d.name),
  end: bases.end,
  ...(bases.missing === undefined ? {} : { missing: bases.missing }),
  ...(bases.again === undefined ? {} : { again: bases.again.name }),
});
// The same walk with a resolver that answers at once and with one that answers later.
const both = async (start: Def, known: Map<string, Def>, limit?: number) => {
  const asked: string[] = [];
  const options = {
    baseOf: (d: Def) => d.base,
    resolve: (base: string, from: Def) => {
      asked.push(`${from.name}>${base}`);
      return known.get(base);
    },
    ...(limit === undefined ? {} : { limit }),
  };
  const sync = names(basesOfSync(start, options));
  const askedSync = asked.splice(0);
  const later = names(
    await basesOf(start, { ...options, resolve: async (b, f) => options.resolve(b, f) }),
  );
  expect(later).toEqual(sync);
  expect(asked).toEqual(askedSync);
  return { ...sync, asked };
};

describe('basesOf: the bases of a definition', () => {
  const root: Def = { name: 'Root' };
  const mid: Def = { name: 'Mid', base: 'Root' };
  const leaf: Def = { name: 'Leaf', base: 'Mid' };

  it('root: the definition first, then each base, the nearest first', async () => {
    expect(await both(leaf, defs(root, mid))).toEqual({
      chain: ['Leaf', 'Mid', 'Root'],
      end: 'root',
      asked: ['Leaf>Mid', 'Mid>Root'],
    });
    expect(await both(root, defs())).toEqual({ chain: ['Root'], end: 'root', asked: [] });
  });

  it('an empty base is no base', async () => {
    expect(await both({ name: 'Bare', base: '' }, defs())).toEqual({
      chain: ['Bare'],
      end: 'root',
      asked: [],
    });
  });

  it('missing: the base that is not found is named as it is written', async () => {
    expect(await both(leaf, defs(mid))).toEqual({
      chain: ['Leaf', 'Mid'],
      end: 'missing',
      missing: 'Root',
      asked: ['Leaf>Mid', 'Mid>Root'],
    });
  });

  it('loop: a definition of the chain met again, itself or an earlier one', async () => {
    const self: Def = { name: 'Self', base: 'Self' };
    expect(await both(self, defs(self))).toEqual({
      chain: ['Self'],
      end: 'loop',
      again: 'Self',
      asked: ['Self>Self'],
    });
    const a: Def = { name: 'A', base: 'B' };
    const b: Def = { name: 'B', base: 'C' };
    const c: Def = { name: 'C', base: 'B' };
    expect(await both(a, defs(a, b, c))).toEqual({
      chain: ['A', 'B', 'C'],
      end: 'loop',
      again: 'B',
      asked: ['A>B', 'B>C', 'C>B'],
    });
  });

  it('long: as many bases as the limit are walked, one more is not asked', async () => {
    const line = (n: number) =>
      Array.from({ length: n + 1 }, (_, i): Def => ({ name: `D${i}`, base: `D${i + 1}` })).map(
        (d, i, all) => (i === all.length - 1 ? { name: d.name } : d),
      );
    const two = line(2);
    expect(await both(two[0] as Def, defs(...two), 2)).toEqual({
      chain: ['D0', 'D1', 'D2'],
      end: 'root',
      asked: ['D0>D1', 'D1>D2'],
    });
    const three = line(3);
    expect(await both(three[0] as Def, defs(...three), 2)).toEqual({
      chain: ['D0', 'D1', 'D2'],
      end: 'long',
      asked: ['D0>D1', 'D1>D2'],
    });
    expect(MAX_BASES).toBe(32);
    const most = line(MAX_BASES);
    expect((await both(most[0] as Def, defs(...most))).end).toBe('root');
    const more = line(MAX_BASES + 1);
    const walked = await both(more[0] as Def, defs(...more));
    expect([walked.end, walked.chain.length]).toEqual(['long', MAX_BASES + 1]);
  });

  it('the same definition is the same object, unless a key says what makes it the same', () => {
    // a resolver that answers with a new object every time
    const fresh = (base: string): Def => ({ name: base, base: base === 'A' ? 'B' : 'A' });
    const start = fresh('A');
    const options = { baseOf: (d: Def) => d.base, resolve: fresh, limit: 3 };
    expect(names(basesOfSync(start, options))).toEqual({
      chain: ['A', 'B', 'A', 'B'],
      end: 'long',
    });
    expect(names(basesOfSync(start, { ...options, key: (d) => d.name }))).toEqual({
      chain: ['A', 'B'],
      end: 'loop',
      again: 'A',
    });
    // two definitions of one name are two definitions
    const old: Def = { name: 'A' };
    const young: Def = { name: 'A', base: 'A' };
    expect(names(basesOfSync(young, { baseOf: (d: Def) => d.base, resolve: () => old }))).toEqual({
      chain: ['A', 'A'],
      end: 'root',
    });
  });
});
