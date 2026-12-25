import { describe, expect, it } from 'bun:test';
import { defined } from '../../src/converter/defined';

describe('defined: the fields that have a value', () => {
  it('leaves out a key whose value is undefined, and only that', () => {
    const given = defined({ a: 1, b: undefined, c: null, d: 0, e: '', f: false });
    expect(given).toEqual({ a: 1, c: null, d: 0, e: '', f: false });
    expect(Object.keys(given)).toEqual(['a', 'c', 'd', 'e', 'f']);
    expect('b' in given).toBe(false);
  });

  it('does not put undefined over what is spread before it', () => {
    const base = { min: 1, max: '*' };
    expect({ ...base, ...defined({ max: undefined, min: 0 }) }).toEqual({ min: 0, max: '*' });
  });

  it('nothing given: an object without keys', () => {
    expect(defined({ a: undefined })).toEqual({});
    expect(defined({})).toEqual({});
  });
});
