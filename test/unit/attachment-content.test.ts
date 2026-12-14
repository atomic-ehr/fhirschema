import { describe, expect, it } from 'bun:test';
import type { FHIRSchema } from '../../src/converter/types';
import { toOperationOutcome, type ValidateSettings, validate, fromSchemas } from '../../src/index';
import {
  base64Bytes,
  base64Size,
  packBase64,
  sha1,
  toBase64,
} from '../../src/validator/attachment';
import { buildResolverMap, loadPackageFixtures, packageFixturesAvailable } from '../test-helpers';

// `Attachment.size` is the number of bytes of the content and `Attachment.hash` its
// SHA-1. With `data` at hand both are compared with it: fs215 / fs216, rule
// `attachment`. DESIGN.md §5.17.

const text = (value: string) => new TextEncoder().encode(value);
const hex = (bytes: Uint8Array) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');

describe('base64', () => {
  it('the size is counted without decoding', () => {
    expect(base64Size('')).toBe(0);
    expect(base64Size('YQ==')).toBe(1);
    expect(base64Size('YWI=')).toBe(2);
    expect(base64Size('YWJj')).toBe(3);
    expect(base64Size('YWJjZA==')).toBe(4);
  });

  it('decodes one, two and three bytes of the last group', () => {
    expect([...base64Bytes('YQ==')]).toEqual([97]);
    expect([...base64Bytes('YWI=')]).toEqual([97, 98]);
    expect([...base64Bytes('YWJj')]).toEqual([97, 98, 99]);
    expect([...base64Bytes('+/+/')]).toEqual([251, 255, 191]);
    expect([...base64Bytes('AAAA')]).toEqual([0, 0, 0]);
  });

  it('encodes back to what was decoded, for every length of the tail', () => {
    for (const value of ['', 'YQ==', 'YWI=', 'YWJj', 'YWJjZA==', '+/+/', 'AP8A/w==']) {
      expect(toBase64(base64Bytes(value))).toBe(value);
    }
  });

  it('whitespace is taken out before anything is counted', () => {
    expect(packBase64(' YW\r\nJj\t\n')).toBe('YWJj');
  });
});

describe('sha1', () => {
  // FIPS 180 test vectors.
  it('of nothing, of "abc", of a message longer than a block', () => {
    expect(hex(sha1(text('')))).toBe('da39a3ee5e6b4b0d3255bfef95601890afd80709');
    expect(hex(sha1(text('abc')))).toBe('a9993e364706816aba3e25717850c26c9cd0d89d');
    expect(hex(sha1(text('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')))).toBe(
      '84983e441c3bd26ebaae4aa1f95129e5e54670f1',
    );
  });

  it('at the lengths where the padding takes another block (55, 56, 63, 64)', () => {
    expect(hex(sha1(text('a'.repeat(55))))).toBe('c1c8bbdc22796e28c0e15163d20899b65621d65a');
    expect(hex(sha1(text('a'.repeat(56))))).toBe('c2db330f6083854c99d4b5bfb6e8f29f201be699');
    expect(hex(sha1(text('a'.repeat(63))))).toBe('03f09f5b158a7a8cdad920bddc29b81c18a551f5');
    expect(hex(sha1(text('a'.repeat(64))))).toBe('0098ba824b5c16427bd7a1122a5a442a25ec644d');
  });

  it('of a thousand bytes of every value', () => {
    const bytes = new Uint8Array(1000);
    for (let i = 0; i < bytes.length; i++) bytes[i] = i % 256;
    expect(hex(sha1(bytes))).toBe(new Bun.CryptoHasher('sha1').update(bytes).digest('hex'));
  });
});

// A small model: a resource with one attachment, whose `size` is a number (up to R4B)
// or a string (R5 on).
const H = 'http://hl7.org/fhir/StructureDefinition/';
const primitive = (name: string) =>
  ({ url: `${H}${name}`, name, type: name, kind: 'primitive-type' }) as unknown as FHIRSchema;

const model = (sizeType: string): Record<string, FHIRSchema> => {
  const list = [
    {
      url: 'http://test/T',
      name: 'T',
      type: 'T',
      kind: 'resource',
      elements: {
        resourceType: { type: 'code' },
        content: { type: 'Attachment' },
        more: { type: 'Attachment', array: true },
        note: { type: 'Note' },
      },
    },
    {
      url: `${H}Attachment`,
      name: 'Attachment',
      type: 'Attachment',
      kind: 'complex-type',
      elements: {
        contentType: { type: 'code' },
        data: { type: 'base64Binary' },
        url: { type: 'url' },
        size: { type: sizeType },
        hash: { type: 'base64Binary' },
      },
    },
    {
      url: `${H}Note`,
      name: 'Note',
      type: 'Note',
      kind: 'complex-type',
      elements: {
        data: { type: 'base64Binary' },
        size: { type: sizeType },
        hash: { type: 'base64Binary' },
      },
    },
    ...['code', 'base64Binary', 'url', 'unsignedInt', 'integer64'].map(primitive),
  ] as unknown as FHIRSchema[];
  const out: Record<string, FHIRSchema> = {};
  for (const schema of list) {
    out[schema.url as string] = schema;
    out[schema.name as string] = schema;
  }
  return out;
};

const RAW = "help i'm a bug"; // 14 bytes
const DATA = 'aGVscCBpJ20gYSBidWc=';
const HASH = 'A5JzLb8YWDe4J9CPz6U0BbTlqkU=';
const OTHER = '0JQeaNqPOBUf+Gph/Fn3xc+fyqI=';

const runner =
  (sizeType: string) => async (resource: Record<string, unknown>, settings?: ValidateSettings) => {
    const schemas = model(sizeType);
    const result = await validate(
      { resolve: fromSchemas((ref) => schemas[ref as string]), settings },
      [],
      { resourceType: 'T', ...resource },
      { fhirpath: false },
    );
    return {
      valid: result.valid,
      result,
      notChecked: result.notChecked ?? [],
      issues: result.issues.map((i) => `${i.code}/${i.severity ?? 'error'} ${i.path.join('.')}`),
      first: result.issues[0],
    };
  };

describe('the fixture', () => {
  it('is what it says', () => {
    expect(toBase64(text(RAW))).toBe(DATA);
    expect(toBase64(sha1(text(RAW)))).toBe(HASH);
  });
});

describe('Attachment.size and Attachment.hash against Attachment.data', () => {
  const check = runner('unsignedInt');
  const at = async (content: Record<string, unknown>, settings?: ValidateSettings) =>
    check({ content }, settings);

  it('the size and the hash of the data are fine', async () => {
    const r = await at({ data: DATA, size: 14, hash: HASH });
    expect(r.issues).toEqual([]);
    expect(r.valid).toBe(true);
  });

  it('another size is fs215 at `size`, with the size counted', async () => {
    const r = await at({ data: DATA, size: 100 });
    expect(r.issues).toEqual(['fs215/error content.size']);
    expect(r.valid).toBe(false);
    expect(r.first).toMatchObject({ rule: { rule: 'attachment' }, expected: 14, got: 100 });
  });

  it('a size one byte off, either way', async () => {
    expect((await at({ data: DATA, size: 13 })).issues).toEqual(['fs215/error content.size']);
    expect((await at({ data: DATA, size: 15 })).issues).toEqual(['fs215/error content.size']);
  });

  it('a size of zero is a size like any other', async () => {
    expect((await at({ data: DATA, size: 0 })).issues).toEqual(['fs215/error content.size']);
  });

  it('another hash is fs216 at `hash`, with the hash computed', async () => {
    const r = await at({ data: DATA, hash: OTHER });
    expect(r.issues).toEqual(['fs216/error content.hash']);
    expect(r.first).toMatchObject({ rule: { rule: 'attachment' }, expected: HASH, got: OTHER });
  });

  it('a hash by another algorithm is not the hash', async () => {
    const sha256 = 'Zx6sVUmNlgaL+ouVKet9nlEOKdRQ1x+BZNdreoyjchA=';
    expect((await at({ data: DATA, hash: sha256 })).issues).toEqual(['fs216/error content.hash']);
  });

  it('both wrong: both reported', async () => {
    const r = await at({ data: DATA, size: 1, hash: OTHER });
    expect(r.issues).toEqual(['fs215/error content.size', 'fs216/error content.hash']);
  });

  it('whitespace in the data changes neither', async () => {
    const folded = ` ${DATA.slice(0, 8)}\r\n${DATA.slice(8)}\n`;
    expect((await at({ data: folded, size: 14, hash: HASH })).issues).toEqual([]);
    expect((await at({ data: folded, size: 22 })).issues).toEqual(['fs215/error content.size']);
  });

  it('whitespace in the stated hash does not make it another hash', async () => {
    const folded = `${HASH.slice(0, 10)} ${HASH.slice(10)}`;
    expect((await at({ data: DATA, hash: folded })).issues).toEqual([]);
  });

  it('data of one and of two bytes: the padding is not counted', async () => {
    expect((await at({ data: 'YQ==', size: 1 })).issues).toEqual([]);
    expect((await at({ data: 'YWI=', size: 2 })).issues).toEqual([]);
    expect((await at({ data: 'YQ==', size: 3 })).issues).toEqual(['fs215/error content.size']);
    expect((await at({ data: 'YWI=', size: 3 })).issues).toEqual(['fs215/error content.size']);
  });

  it('without data there is nothing to compare with', async () => {
    expect((await at({ size: 100, hash: HASH })).issues).toEqual([]);
    expect((await at({ url: 'http://acme.com/doc', size: 100, hash: OTHER })).issues).toEqual([]);
  });

  it('with data and a url the data is what is compared', async () => {
    const r = await at({ url: 'http://acme.com/doc', data: DATA, size: 100 });
    expect(r.issues).toEqual(['fs215/error content.size']);
  });

  it('data alone says nothing', async () => {
    expect((await at({ data: DATA })).issues).toEqual([]);
  });

  it('data that is not base64 is reported as that, once', async () => {
    const r = await at({ data: '!!!!', size: 3, hash: HASH });
    expect(r.issues).toEqual(['fs104/error content.data']);
  });

  it('a hash that is not base64 is reported as that; the size is still compared', async () => {
    expect((await at({ data: DATA, hash: '!!!!' })).issues).toEqual(['fs104/error content.hash']);
    expect((await at({ data: DATA, hash: '!!!!', size: 1 })).issues).toEqual([
      'fs215/error content.size',
      'fs104/error content.hash',
    ]);
  });

  it('a size that is not a whole number is reported as that; the hash is still compared', async () => {
    expect((await at({ data: DATA, size: '14' })).issues).toEqual(['fs102/error content.size']);
    expect((await at({ data: DATA, size: 1.5 })).issues).toEqual(['fs112/error content.size']);
    expect((await at({ data: DATA, size: -1 })).issues).toEqual(['fs119/error content.size']);
    expect((await at({ data: DATA, size: '14', hash: OTHER })).issues).toEqual([
      'fs216/error content.hash',
      'fs102/error content.size',
    ]);
  });

  it('data that is not a string is reported as that', async () => {
    expect((await at({ data: 5, size: 3 })).issues).toEqual(['fs101/error content.data']);
  });

  it('every attachment of a list is judged by its own data', async () => {
    const r = await check({
      more: [
        { data: DATA, size: 14, hash: HASH },
        { data: DATA, size: 15, hash: OTHER },
        { data: 'YQ==', size: 1 },
      ],
    });
    expect(r.issues).toEqual(['fs215/error more.1.size', 'fs216/error more.1.hash']);
  });

  it('another type with the same three fields is not an attachment', async () => {
    const r = await check({ note: { data: DATA, size: 1, hash: OTHER } });
    expect(r.issues).toEqual([]);
  });

  it('skip `attachment`: nothing is compared, and the result says so', async () => {
    const r = await at({ data: DATA, size: 1, hash: OTHER }, { skip: [{ rule: 'attachment' }] });
    expect(r.issues).toEqual([]);
    expect(r.valid).toBe(true);
    expect(r.notChecked).toEqual([{ rule: 'attachment', count: 1 }]);
  });

  it('… and an attachment with nothing to compare is not counted as skipped', async () => {
    const skip = { skip: [{ rule: 'attachment' as const }] };
    expect((await at({ data: DATA }, skip)).notChecked).toEqual([]);
    expect((await at({ size: 5, hash: HASH }, skip)).notChecked).toEqual([]);
    // data, and a size that is not one: reported as that, nothing left to compare
    const r = await at({ data: DATA, size: '14' }, skip);
    expect(r.issues).toEqual(['fs102/error content.size']);
    expect(r.notChecked).toEqual([]);
    expect((await at({ data: DATA, size: 14 }, skip)).notChecked).toEqual([
      { rule: 'attachment', count: 1 },
    ]);
  });

  it('severity `attachment`: both are warnings', async () => {
    const r = await at(
      { data: DATA, size: 1, hash: OTHER },
      { severity: [{ rule: 'attachment', level: 'warning' }] },
    );
    expect(r.issues).toEqual(['fs215/warning content.size', 'fs216/warning content.hash']);
    expect(r.valid).toBe(true);
  });

  it('the rule has no address', async () => {
    await expect(
      at({ data: DATA }, { skip: [{ rule: 'attachment', schema: `${H}Attachment` }] }),
    ).rejects.toThrow('rule "attachment" has no address');
  });

  it('in an OperationOutcome both are `structure`', async () => {
    const r = await at({ data: DATA, size: 1, hash: OTHER });
    const outcome = toOperationOutcome(r.result);
    expect(outcome.issue?.map((i) => `${i.severity} ${i.code}`)).toEqual([
      'error structure',
      'error structure',
    ]);
  });
});

describe('Attachment.size as a string (integer64, R5 on)', () => {
  const check = runner('integer64');
  const at = async (content: Record<string, unknown>) => check({ content });

  it('the size of the data, written as a string', async () => {
    expect((await at({ data: DATA, size: '14', hash: HASH })).issues).toEqual([]);
  });

  it('another size', async () => {
    const r = await at({ data: DATA, size: '100' });
    expect(r.issues).toEqual(['fs215/error content.size']);
    expect(r.first).toMatchObject({ expected: 14, got: '100' });
  });

  it('a size below zero is fs215, with data or without', async () => {
    const r = await at({ data: DATA, size: '-1' });
    expect(r.issues).toEqual(['fs215/error content.size']);
    expect(r.first).toMatchObject({ expected: 'a size of 0 or more', got: '-1' });
    expect((await at({ size: '-1' })).issues).toEqual(['fs215/error content.size']);
    expect((await at({ url: 'http://acme.com/d', size: '-14' })).issues).toEqual([
      'fs215/error content.size',
    ]);
  });

  it('… and the hash is still compared', async () => {
    expect((await at({ data: DATA, size: '-1', hash: OTHER })).issues).toEqual([
      'fs215/error content.size',
      'fs216/error content.hash',
    ]);
  });

  it('a number where a string is expected is reported as that', async () => {
    expect((await at({ data: DATA, size: 100 })).issues).toEqual(['fs101/error content.size']);
  });

  it('a string that is not an integer64 is reported as that', async () => {
    expect((await at({ data: DATA, size: '014' })).issues).toEqual(['fs113/error content.size']);
    expect((await at({ data: DATA, size: '99999999999999999999' })).issues).toEqual([
      'fs113/error content.size',
    ]);
  });
});

// The published definitions: which type `size` has is read from them.
for (const [version, pkg, size] of [
  ['R4', 'hl7.fhir.r4.core', (n: number) => n],
  ['R5', 'hl7.fhir.r5.core', (n: number) => String(n)],
] as const) {
  const available = packageFixturesAvailable(pkg);
  const map = buildResolverMap(available ? (loadPackageFixtures(pkg) as FHIRSchema[]) : []);
  // Errors only: a resource without a narrative gets the warning dom-6.
  const issues = async (resource: unknown) =>
    (await validate({ resolve: fromSchemas((ref) => map.get(ref as string)) }, [], resource)).issues
      .filter((i) => (i.severity ?? 'error') === 'error')
      .map((i) => `${i.code}/error ${i.path.join('.')}`);
  const parameters = (valueAttachment: unknown) => ({
    resourceType: 'Parameters',
    parameter: [{ name: 'a', valueAttachment }],
  });

  describe.skipIf(!available)(`on the core definitions of ${version}`, () => {
    it('in the value of a parameter', async () => {
      const ok = { contentType: 'text/plain', data: DATA, size: size(14), hash: HASH };
      expect(await issues(parameters(ok))).toEqual([]);
      expect(await issues(parameters({ ...ok, size: size(100) }))).toEqual([
        'fs215/error parameter.0.valueAttachment.size',
      ]);
      expect(await issues(parameters({ ...ok, hash: OTHER }))).toEqual([
        'fs216/error parameter.0.valueAttachment.hash',
      ]);
    });

    it('in a DocumentReference', async () => {
      const dr = (attachment: unknown) => ({
        resourceType: 'DocumentReference',
        status: 'current',
        content: [{ attachment }],
      });
      const ok = { contentType: 'text/plain', data: DATA, size: size(14), hash: HASH };
      expect(await issues(dr(ok))).toEqual([]);
      expect(await issues(dr({ ...ok, size: size(15), hash: OTHER }))).toEqual([
        'fs215/error content.0.attachment.size',
        'fs216/error content.0.attachment.hash',
      ]);
    });
  });
}
