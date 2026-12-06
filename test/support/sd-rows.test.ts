import { describe, expect, it } from 'bun:test';
import { check, compareRows, fromYamlRows, orderIds, toIdRows, withoutIndex } from './sd-rows';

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
