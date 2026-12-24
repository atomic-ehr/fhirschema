import { describe, expect, it } from 'bun:test';
import { coreUrl, isAbsoluteUri, typeUrl } from '../../src/converter/core-url';
import type { FHIRSchema, StructureDefinition } from '../../src/converter/types';
import { elementAt } from '../../src/fsh/compile';
import { packageNames } from '../../src/fsh/packages';
import { splitPath } from '../../src/fsh/paths';
import { translate, validate } from '../../src/index';
import { sd, testContext } from '../support/sd';

// What an absolute URI is, is said in one place (`isAbsoluteUri`, FHIR-111 hack 44): a
// scheme, a colon and a rest. The converter, the validator and the FSH compiler ask it —
// none of them looks for a `:`, a `://` or a `/` of its own.

const U = 'http://example.org/StructureDefinition/';

describe('an absolute URI is one rule', () => {
  it('a scheme, a colon and a rest without whitespace', () => {
    const absolute = [
      'http://x.org/a',
      'HTTPS://x.org/a',
      'urn:uuid:0c31',
      'urn:oid:1.2.3',
      'a+b.c-d:e',
    ];
    const not = ['Patient', 'a/b', 'part', '1:x', ':x', 'a:', 'a b:c', 'urn:a b', ''];
    expect(absolute.filter((u) => !isAbsoluteUri(u))).toEqual([]);
    expect(not.filter((u) => isAbsoluteUri(u))).toEqual([]);
    // A shape, not a parse of RFC 3986: a scheme with nothing after it is not one, and a
    // Windows path with a drive letter has the shape.
    expect(isAbsoluteUri('urn:')).toBe(false);
    expect(isAbsoluteUri('c:\\path')).toBe(true);
  });

  it('a type written as a url stays, a name is the core url of the name', () => {
    expect(typeUrl('Patient')).toBe(coreUrl('Patient'));
    expect(typeUrl(`${U}Thing`)).toBe(`${U}Thing`);
    expect(typeUrl('urn:oid:1.2.3')).toBe('urn:oid:1.2.3');
  });
});

describe('the converter: the url row of an extension slice', () => {
  const slice = (fixedUri: string) => {
    const schema = translate({
      resourceType: 'StructureDefinition',
      url: `${U}pair`,
      name: 'pair',
      status: 'active',
      kind: 'complex-type',
      abstract: false,
      type: 'Extension',
      baseDefinition: coreUrl('Extension'),
      derivation: 'constraint',
      differential: {
        element: [
          { id: 'Extension', path: 'Extension' },
          {
            id: 'Extension.extension',
            path: 'Extension.extension',
            slicing: { discriminator: [{ type: 'value', path: 'url' }], rules: 'open' },
          },
          { id: 'Extension.extension:a', path: 'Extension.extension', sliceName: 'a', max: '1' },
          { id: 'Extension.extension:a.url', path: 'Extension.extension.url', fixedUri },
        ],
      },
    } as unknown as StructureDefinition) as FHIRSchema;
    const slices = (schema.elements?.extension as { slices?: Record<string, unknown> }).slices;
    return slices?.a as { url?: string; elements?: { url?: { fixed?: { value?: string } } } };
  };

  it('a relative url is the url of the slice — the part of a complex extension', () => {
    expect(slice('part')).toMatchObject({ url: 'part' });
    expect(slice('part').elements).toBeUndefined();
    // No scheme: a colon alone does not make a url absolute.
    expect(slice('1:x')).toMatchObject({ url: '1:x' });
    expect(slice('1:x').elements).toBeUndefined();
  });

  it('an absolute url of any scheme is a row: the slice names no extension definition', () => {
    for (const absolute of ['http://x.org/y', 'urn:oid:1.2.3', 'urn:uuid:0c31']) {
      expect(slice(absolute).url).toBeUndefined();
      expect(slice(absolute).elements?.url?.fixed?.value).toBe(absolute);
    }
  });
});

describe('the validator: a nested extension the extension around it does not define', () => {
  const PAIR = `${U}pair`;
  const Thing = sd({ type: 'Thing' }, {
    'Thing.extension': { max: '*', type: [{ code: 'Extension' }] },
  } as never);
  const Extension = sd({ type: 'Extension', kind: 'complex-type' }, {
    'Extension.url': { min: 1, max: '1', type: [{ code: 'uri' }] },
    'Extension.extension': { max: '*', type: [{ code: 'Extension' }] },
    'Extension.valueString': { max: '1', type: [{ code: 'string' }] },
  } as never);
  const Pair = sd({ type: 'Extension', kind: 'complex-type', url: PAIR, base: 'Extension' }, {
    'Extension.extension': {
      slicing: { discriminator: [{ type: 'value', path: 'url' }], rules: 'open' },
    },
    'Extension.extension:a': { sliceName: 'a', max: '1' },
    'Extension.extension:a.url': { fixedUri: 'a' },
    'Extension.url': { fixedUri: PAIR },
  } as never);
  const nested = async (url: string) => {
    const ctx = await testContext([Thing, Extension, Pair], { fhirpath: false });
    const result = await validate(ctx, {
      resourceType: 'Thing',
      extension: [
        {
          url: PAIR,
          extension: [
            { url: 'a', valueString: 'x' },
            { url, valueString: 'y' },
          ],
        },
      ],
    });
    return result.issues.map((i) => `${i.code} ${i.path.join('.')} ${String(i.got)}`);
  };

  it('a relative url no slice names is fs1107 — also one with a colon and no scheme', async () => {
    expect(await nested('c')).toEqual(['fs1107 extension.0.extension.1 c']);
    expect(await nested('1:c')).toEqual(['fs1107 extension.0.extension.1 1:c']);
  });

  it('an absolute url of any scheme is an extension of its own, not a part: not fs1107', async () => {
    for (const absolute of ['http://x.org/other', 'urn:oid:1.2.3']) {
      expect((await nested(absolute)).filter((i) => i.startsWith('fs1107'))).toEqual([]);
    }
  });
});

describe('the validator: the version manifest pins a type name through its core url', () => {
  const CORE = coreUrl('');
  const bound = (valueSet: string) =>
    sd({ type: 'Thing' }, {
      'Thing.code': {
        max: '1',
        type: [{ code: 'code' }],
        binding: { strength: 'required', valueSet },
      },
    } as never);
  const asked = async (valueSet: string, versions: string[]) => {
    const ctx = await testContext([bound(valueSet)], { fhirpath: false, settings: { versions } });
    const result = await validate(ctx, { resourceType: 'Thing', code: 'x' });
    return (result.deferred ?? []).map((d) => (d as { valueSet?: string }).valueSet);
  };

  it('a name is; a reference that is neither a name nor an absolute URI is left as written', async () => {
    expect(await asked('Letters', [`${CORE}Letters|2.0`])).toEqual([`${CORE}Letters|2.0`]);
    // Not a type name: nothing says it means a core definition.
    expect(await asked('local/letters', [`${CORE}local/letters|2.0`])).toEqual(['local/letters']);
    expect(await asked('my-letters', [`${CORE}my-letters|2.0`])).toEqual(['my-letters']);
  });
});

describe('the FSH compiler', () => {
  it('a reference that is an absolute URI of any scheme is the url; anything else is a name', () => {
    const pkg = {
      name: 'example.local',
      version: '1.0.0',
      resources: [{ url: `${U}my-thing`, name: 'MyThing', id: 'my-thing' }],
    };
    const urlOf = packageNames([pkg] as never, 'core.local');
    expect(urlOf('http://other.org/Z')?.url).toBe('http://other.org/Z');
    expect(urlOf('urn:oid:1.2.3')?.url).toBe('urn:oid:1.2.3');
    expect(urlOf('MyThing')?.url).toBe(`${U}my-thing`);
    // A slash does not make a name a url: it is looked up as a name, and is not one.
    expect(urlOf('Some/Thing')).toBeUndefined();
  });

  it('a slice of `extension` named by an absolute URI of any scheme is that extension', () => {
    const base = { type: 'Extension', elements: { url: { type: 'uri' } } };
    const defined = {
      type: 'Extension',
      short: 'the definition',
      elements: { url: { type: 'uri' } },
    };
    const asked: string[] = [];
    const merged = (ref: string) => {
      asked.push(ref);
      if (ref === 'Extension') return base as never;
      return ref === 'urn:oid:1.2.3' || ref === 'http://x.org/ext' ? (defined as never) : undefined;
    };
    const root = { elements: { extension: { type: 'Extension', array: true } } } as never;
    for (const url of ['urn:oid:1.2.3', 'http://x.org/ext']) {
      expect(elementAt(root, splitPath(`extension[${url}]`), merged)).toMatchObject({
        url,
        short: 'the definition',
      });
    }
    // A name that is no URI is not asked for as a definition: a sub-extension of that url.
    asked.length = 0;
    const part = elementAt(root, splitPath('extension[part]'), merged);
    expect(part).toMatchObject({ type: 'Extension', url: 'part' });
    expect((part as { short?: string }).short).toBeUndefined();
    expect(asked).not.toContain('part');
  });
});
