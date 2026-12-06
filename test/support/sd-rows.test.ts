import { describe, expect, it } from 'bun:test';
import { differenceFromBaseline, shortNames } from './packages';
import {
  check,
  compareRows,
  differingDetails,
  differingFields,
  fromYamlRows,
  matchRows,
  orderIds,
  toIdRows,
  withoutIndex,
} from './sd-rows';

// The helpers the roundtrip and snapshot example tests stand on.

describe('orderIds — slice-aware ids from row order', () => {
  it('a row with a sliceName opens the slice; the rows under it belong to it', () => {
    expect(
      orderIds([
        { path: 'O' },
        { path: 'O.component' },
        { path: 'O.component', sliceName: 'systolic' },
        { path: 'O.component.code' },
        { path: 'O.component.value[x]' },
        { path: 'O.component', sliceName: 'diastolic' },
        { path: 'O.component.code' },
        { path: 'O.status' },
      ]),
    ).toEqual([
      'O',
      'O.component',
      'O.component:systolic',
      'O.component:systolic.code',
      'O.component:systolic.value[x]',
      'O.component:diastolic',
      'O.component:diastolic.code',
      'O.status',
    ]);
  });

  it('a slice inside a slice; a sibling path is not a child', () => {
    expect(
      orderIds([
        { path: 'O.a', sliceName: 'x' },
        { path: 'O.a.b', sliceName: 'y' },
        { path: 'O.a.b.c' },
        { path: 'O.ab' },
      ]),
    ).toEqual(['O.a:x', 'O.a:x.b:y', 'O.a:x.b:y.c', 'O.ab']);
  });

  it('a row without a parent row still gets a plain id', () => {
    expect(orderIds([{ path: 'O.contact.name' }])).toEqual(['O.contact.name']);
  });
});

describe('toIdRows', () => {
  it('drops path and sliceName, and the fields asked to be dropped', () => {
    const rows = [{ path: 'T.a', sliceName: 's', min: 1, definition: 'text' }];
    expect(toIdRows(rows)).toEqual([['T.a:s', { min: 1, definition: 'text' }]]);
    expect(toIdRows(rows, new Set(['definition']))).toEqual([['T.a:s', { min: 1 }]]);
  });
});

describe('compareRows', () => {
  const a = fromYamlRows([{ T: { min: 0 } }, { 'T.a': { min: 1, type: [{ code: 'string' }] } }]);

  it('equal lists; key order inside a row does not matter', () => {
    const b = fromYamlRows([{ T: { min: 0 } }, { 'T.a': { type: [{ code: 'string' }], min: 1 } }]);
    expect(compareRows(a, b, 'exact')).toBeNull();
  });

  it('a missing row, an unexpected row, another order', () => {
    expect(compareRows(a, a.slice(0, 1), 'exact')).toContain('rows missing: T.a');
    expect(compareRows(a.slice(0, 1), a, 'exact')).toContain('rows not expected: T.a');
    expect(compareRows(a, [...a].reverse(), 'exact')).toContain('row order differs');
  });

  it('exact: an extra field on a row is a difference; subset: it is not', () => {
    const more = fromYamlRows([{ T: { min: 0, max: '*' } }, { 'T.a': a[1]?.[1] ?? {} }]);
    expect(compareRows(a, more, 'exact')).toContain('T\n');
    expect(compareRows(a, more, 'subset')).toBeNull();
  });

  it('subset: a differing value is a difference; an expected null means "absent"', () => {
    const other = fromYamlRows([{ T: { min: 1 } }, { 'T.a': a[1]?.[1] ?? {} }]);
    expect(compareRows(a, other, 'subset')).toContain('expected {"min":0}');
    const absent = fromYamlRows([{ T: { max: null as never } }]);
    expect(compareRows(absent, [['T', { min: 0 }]], 'subset')).toBeNull();
    expect(compareRows(absent, [['T', { max: '*' }]], 'subset')).not.toBeNull();
  });
});

describe('check — the knownGap contract', () => {
  it('an unmarked case fails on a problem and passes without one', () => {
    expect(() => check(undefined, null)).not.toThrow();
    expect(() => check(undefined, 'rows missing: T.a')).toThrow('rows missing: T.a');
  });

  it('a marked case MUST have a problem: it fails as soon as it passes', () => {
    expect(() => check('min is lost', 'rows missing: T.a')).not.toThrow();
    expect(() => check('min is lost', null)).toThrow('remove its "knownGap: min is lost"');
  });
});

describe('withoutIndex', () => {
  it('removes the positional index at every depth', () => {
    expect(withoutIndex({ index: 1, elements: { a: { index: 2, type: 'string' } } })).toEqual({
      elements: { a: { type: 'string' } },
    });
  });
});

describe('differingFields', () => {
  it('names the fields that differ, present on either side', () => {
    expect(
      differingFields({ min: 1, max: '1', short: 'a' }, { min: 1, max: '*', type: [] }),
    ).toEqual(['max', 'short', 'type']);
  });

  it('fixed[x] / pattern[x] are one field whatever the type suffix', () => {
    expect(differingFields({ fixedCode: 'a' }, { fixedString: 'a' })).toEqual(['fixed[x]']);
    expect(differingFields({ patternCoding: { code: 'a' } }, {})).toEqual(['pattern[x]']);
    expect(differingFields({ fixedCode: 'a' }, { fixedCode: 'a' })).toEqual([]);
  });
});

describe('differingDetails — down to the leaves', () => {
  it('an object field: one entry per differing key', () => {
    expect(
      differingDetails(
        { binding: { strength: 'required', valueSet: 'a', description: 'text' } },
        { binding: { strength: 'required', valueSet: 'b' } },
      ),
    ).toEqual(['binding.valueSet', 'binding.description']);
  });

  it('constraints are matched by key: a changed part, a lost one, an added one', () => {
    const c = (key: string, more = {}) => ({ key, severity: 'error', ...more });
    expect(
      differingDetails(
        { constraint: [c('a', { xpath: 'x' }), c('b'), c('c')] },
        { constraint: [c('a'), c('c', { severity: 'warning' }), c('d')] },
      ),
    ).toEqual([
      'constraint[a].xpath',
      'constraint[b].key',
      'constraint[b].severity',
      'constraint[c].severity',
      'constraint[d].key',
      'constraint[d].severity',
    ]);
  });

  it('losing a whole entry counts more than losing a part of it', () => {
    const full = { constraint: [{ key: 'a', severity: 'error', human: 'h', xpath: 'x' }] };
    const partial = { constraint: [{ key: 'a', severity: 'error', human: 'h' }] };
    expect(differingDetails(full, partial)).toHaveLength(1);
    expect(differingDetails(full, {})).toHaveLength(4);
    expect(differingDetails(full, { constraint: [] })).toHaveLength(4);
  });

  it('types are matched by code', () => {
    expect(
      differingDetails(
        { type: [{ code: 'Reference', targetProfile: ['a'] }, { code: 'string' }] },
        { type: [{ code: 'Reference', targetProfile: ['b'] }] },
      ),
    ).toEqual(['type[Reference].targetProfile', 'type[string].code']);
  });

  it('a field on one side only, a scalar, and fixed[x]', () => {
    expect(differingDetails({ min: 1, short: 'a' }, { min: 2 })).toEqual(['min', 'short']);
    expect(differingDetails({ fixedCode: 'a' }, { fixedCode: 'b' })).toEqual([
      'fixed[x].fixedCode',
    ]);
    expect(differingDetails({ min: 1 }, { min: 1 })).toEqual([]);
  });
});

describe('matchRows', () => {
  it('pairs rows by id; reports missing, extra and order', () => {
    const r = matchRows(
      [
        ['T', { min: 0 }],
        ['T.a', { min: 1 }],
        ['T.b', {}],
      ],
      [
        ['T', { min: 0 }],
        ['T.c', {}],
        ['T.a', { min: 2 }],
      ],
    );
    expect(r.matched).toEqual([
      [{ min: 0 }, { min: 0 }],
      [{ min: 1 }, { min: 2 }],
    ]);
    expect(r.missing).toEqual(['T.b']);
    expect(r.extra).toEqual(['T.c']);
    expect(r.sameOrder).toBe(false);
  });

  it('the same rows in another order: nothing missing, order differs', () => {
    const a: Array<[string, object]> = [
      ['T', {}],
      ['T.a', {}],
      ['T.b', {}],
    ];
    const r = matchRows(a as never, [a[0], a[2], a[1]] as never);
    expect([r.missing, r.extra, r.sameOrder]).toEqual([[], [], false]);
    expect(matchRows(a as never, a as never).sameOrder).toBe(true);
  });

  it('a repeated id is paired once; the second copy is extra', () => {
    const r = matchRows(
      [['T.a', {}]],
      [
        ['T.a', {}],
        ['T.a', {}],
      ],
    );
    expect([r.matched.length, r.missing, r.extra]).toEqual([1, [], ['T.a']]);
  });
});

describe('differenceFromBaseline', () => {
  const baseline = { definitions: 3, lostRows: 2, rowsDiffer: ['a', 'b'] };

  it('equal: nothing to report', () => {
    expect(differenceFromBaseline(baseline, { ...baseline })).toBeNull();
  });

  it('a number that moved — in either direction', () => {
    expect(differenceFromBaseline(baseline, { ...baseline, lostRows: 3 })).toEqual([
      'lostRows: 2 -> 3',
    ]);
    expect(differenceFromBaseline(baseline, { ...baseline, lostRows: 0 })).toEqual([
      'lostRows: 2 -> 0',
    ]);
  });

  it('a list: names what is new and what is gone', () => {
    expect(differenceFromBaseline(baseline, { ...baseline, rowsDiffer: ['b', 'c'] })).toEqual([
      'rowsDiffer: NEW (1): c',
      'rowsDiffer: no longer (1): a',
    ]);
  });

  it('a field the baseline does not have yet is a difference', () => {
    expect(differenceFromBaseline(baseline, { ...baseline, notStable: ['x'] })).toEqual([
      'notStable: NEW (1): x',
    ]);
    expect(differenceFromBaseline(baseline, { ...baseline, extraRows: 0 })).toEqual([
      'extraRows: undefined -> 0',
    ]);
  });
});

describe('shortNames', () => {
  it('the tail of the canonical, or the whole canonical when tails collide', () => {
    const sds = [
      { url: 'http://a/StructureDefinition/Patient' },
      { url: 'http://a/StructureDefinition/x' },
      { url: 'http://b/StructureDefinition/x' },
    ] as never[];
    expect([...shortNames(sds).values()]).toEqual([
      'Patient',
      'http://a/StructureDefinition/x',
      'http://b/StructureDefinition/x',
    ]);
  });
});
