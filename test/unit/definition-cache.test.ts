// Where fhirschema keeps definitions (DESIGN.md §5.1): in the cache of the context — the
// answers by the question, the translations by the definition — and every key carries the
// revision of the package manager. Nothing is kept by a module or by a wrapper. No fixtures:
// the managers here are functions over a record.

import { describe, expect, it } from 'bun:test';
import { FcmError } from '@atomic-ehr/fhir-canonical-manager';
import type { StructureDefinition } from '../../src/converter/types';
import { createCache, createContext, dropTranslations, type PackageManager } from '../../src/index';

type Pkg = { name: string; version: string };
type Held = Record<string, { sd: StructureDefinition; pkg: Pkg }>;

const P = 'http://example.org/fhir/StructureDefinition/p';
const Q = 'http://example.org/fhir/StructureDefinition/q';
const MY = { name: 'my.ig', version: '1.0.0' };
const OTHER = { name: 'other.ig', version: '1.0.0' };

// A profile of Patient; `min` of gender is what an edit of the package changes.
const sd = (url: string, min: number): StructureDefinition =>
  ({
    resourceType: 'StructureDefinition',
    url,
    name: url.split('/').pop(),
    status: 'active',
    fhirVersion: '4.0.1',
    kind: 'resource',
    abstract: false,
    type: 'Patient',
    derivation: 'constraint',
    baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Patient',
    differential: {
      element: [
        { id: 'Patient', path: 'Patient' },
        { id: 'Patient.gender', path: 'Patient.gender', min },
      ],
    },
  }) as StructureDefinition;

function manager(held: Held, revision?: () => unknown) {
  let asked = 0;
  const fcm: PackageManager = {
    async resolveEntry(url) {
      asked++;
      const h = held[url];
      if (!h) throw new FcmError('NOT_FOUND', `Cannot resolve canonical URL: ${url}`);
      return { id: url, resourceType: 'StructureDefinition', package: h.pkg };
    },
    async read(entry) {
      return held[entry.id]?.sd;
    },
    ...(revision ? { revision: revision as () => number } : {}),
  };
  return { fcm, asked: () => asked };
}

const both = (): Held => ({
  [P]: { sd: sd(P, 0), pkg: MY },
  [Q]: { sd: sd(Q, 0), pkg: OTHER },
});
const edit = (held: Held) => {
  held[P] = { sd: sd(P, 1), pkg: MY }; // the same package and version, another content
};

describe('the definitions a context keeps', () => {
  it('are in ctx.cache: the answers and the translations, two namespaces', async () => {
    const ctx = createContext({ fcm: manager(both()).fcm });
    await ctx.fhirschema.resolve(P);
    const kept = Object.fromEntries(ctx.cache.stats().map((s) => [s.name, s.size]));
    expect(kept).toEqual({ 'fhirschema.schemas': 1, 'fhirschema.translations': 1 });
  });

  it('a manager that says its revision: what was kept before a change does not answer after it', async () => {
    const held = both();
    let revision = 1;
    const { fcm, asked } = manager(held, () => revision);
    const ctx = createContext({ fcm });
    const before = await ctx.fhirschema.resolve(P);
    expect(await ctx.fhirschema.resolve(P)).toBe(before);
    expect(asked()).toBe(1);
    expect(before?.required).toBeUndefined();

    edit(held);
    // The manager did not say it changed: the answer kept is the answer.
    expect(await ctx.fhirschema.resolve(P)).toBe(before);
    revision = 2;
    const after = await ctx.fhirschema.resolve(P);
    expect(after).not.toBe(before);
    expect(after?.required).toEqual(['gender']);
    // And kept again, under the new revision.
    expect(await ctx.fhirschema.resolve(P)).toBe(after);
    expect(asked()).toBe(2);
  });

  it('a manager without a revision: kept until the cache of the context is cleared', async () => {
    const held = both();
    const ctx = createContext({ fcm: manager(held).fcm });
    const before = await ctx.fhirschema.resolve(P);
    edit(held);
    expect(await ctx.fhirschema.resolve(P)).toBe(before);
    await ctx.cache.clear();
    const after = await ctx.fhirschema.resolve(P);
    expect(after).not.toBe(before);
    expect(after?.required).toEqual(['gender']);
  });

  it('a revision that is not a number is an error, not revision 0', async () => {
    for (const wrong of ['2', Number.NaN, undefined, null]) {
      const ctx = createContext({ fcm: manager(both(), () => wrong).fcm });
      await expect(ctx.fhirschema.resolve(P)).rejects.toThrow('revision() answers a number');
    }
  });
});

describe('one cache of translations for contexts over the same packages', () => {
  it('a definition is translated once for all of them; the answers are each context its own', async () => {
    const translations = createCache();
    const first = manager(both());
    const second = manager(both());
    const a = createContext({ fcm: first.fcm, translations });
    const b = createContext({ fcm: second.fcm, translations });
    const p = await a.fhirschema.resolve(P);
    expect(p?.url).toBe(P);
    expect(await b.fhirschema.resolve(P)).toBe(p);
    // b asked its own manager: an answer is of one context, a translation of all.
    expect(second.asked()).toBe(1);
    expect(a.cache).not.toBe(b.cache);
    expect(translations.stats().map((s) => [s.name, s.size])).toEqual([
      ['fhirschema.translations', 1],
    ]);
  });

  it('dropTranslations forgets one package: it is translated again, the others are not', async () => {
    const translations = createCache();
    const held = both();
    const a = createContext({ fcm: manager(held).fcm, translations });
    const p = await a.fhirschema.resolve(P);
    const q = await a.fhirschema.resolve(Q);

    edit(held);
    await dropTranslations(translations, MY);
    const b = createContext({ fcm: manager(held).fcm, translations });
    const edited = await b.fhirschema.resolve(P);
    expect(edited).not.toBe(p);
    expect(edited?.required).toEqual(['gender']);
    expect(await b.fhirschema.resolve(Q)).toBe(q);
    // A package whose name starts the same is another package.
    held[P] = { sd: sd(P, 0), pkg: { name: 'my.ig.more', version: '1.0.0' } };
    const c = createContext({ fcm: manager(held).fcm, translations });
    const more = await c.fhirschema.resolve(P);
    await dropTranslations(translations, MY);
    expect(
      await createContext({ fcm: manager(held).fcm, translations }).fhirschema.resolve(P),
    ).toBe(more);
    // The context made before the edit answers what it answered: its answers are its own.
    expect(await a.fhirschema.resolve(P)).toBe(p);
  });

  it('translations is a cache: a Map, as it used to be, is an error', () => {
    expect(() =>
      createContext({ fcm: manager(both()).fcm, translations: new Map() as never }),
    ).toThrow('translations }) takes a cache');
  });
});
