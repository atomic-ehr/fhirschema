import { describe, expect, it } from 'bun:test';
import { mergeFHIRSchema } from '../../src/converter/merge';

// merge() is the FHIRSchema overlay primitive used to fold a base→leaf chain.
// `required` / `excluded` are per-node arrays naming required/forbidden children.
// They MUST be unioned across the chain, not replaced by the last overlay.
describe('merge: required/excluded arrays are unioned, not replaced', () => {
  it('unions root-level required arrays', () => {
    const base = {
      required: ['status', 'code'],
      elements: { status: {}, code: {} },
      // biome-ignore lint/suspicious/noExplicitAny: test fixture
    } as any;
    const overlay = {
      required: ['category'],
      elements: { category: {} },
      // biome-ignore lint/suspicious/noExplicitAny: test fixture
    } as any;

    const merged = mergeFHIRSchema(base, overlay, { unionArrays: true }) as { required?: string[] };
    expect(new Set(merged.required)).toEqual(new Set(['status', 'code', 'category']));
  });

  it('unions nested element required arrays', () => {
    const base = {
      elements: {
        component: { required: ['code'], elements: { code: {}, value: {} } },
      },
      // biome-ignore lint/suspicious/noExplicitAny: test fixture
    } as any;
    const overlay = {
      elements: {
        component: { required: ['value'], elements: { code: {}, value: {} } },
      },
      // biome-ignore lint/suspicious/noExplicitAny: test fixture
    } as any;

    const merged = mergeFHIRSchema(base, overlay, { unionArrays: true }) as {
      elements?: { component?: { required?: string[] } };
    };
    expect(new Set(merged.elements?.component?.required)).toEqual(new Set(['code', 'value']));
  });

  it('keeps base required when overlay omits the array', () => {
    const base = {
      required: ['status'],
      elements: { status: {} },
      // biome-ignore lint/suspicious/noExplicitAny: test fixture
    } as any;
    const overlay = {
      elements: { status: { mustSupport: true } },
      // biome-ignore lint/suspicious/noExplicitAny: test fixture
    } as any;

    const merged = mergeFHIRSchema(base, overlay, { unionArrays: true }) as { required?: string[] };
    expect(merged.required).toEqual(['status']);
  });

  it('unions excluded arrays', () => {
    const base = {
      excluded: ['a'],
      // biome-ignore lint/suspicious/noExplicitAny: test fixture
    } as any;
    const overlay = {
      excluded: ['b'],
      // biome-ignore lint/suspicious/noExplicitAny: test fixture
    } as any;

    const merged = mergeFHIRSchema(base, overlay, { unionArrays: true }) as { excluded?: string[] };
    expect(new Set(merged.excluded)).toEqual(new Set(['a', 'b']));
  });
});

// Constraints are keyed invariants. A derived layer adds keys or overrides one key; it
// never withdraws the invariants it inherits.
describe('merge: constraint maps are merged by key', () => {
  const inv = (human: string) => ({ expression: 'true', human, severity: 'error' });

  it('keeps inherited keys at the root when the overlay declares its own', () => {
    // biome-ignore lint/suspicious/noExplicitAny: test fixture
    const base = { constraint: { 'dom-2': inv('dom-2'), 'dom-3': inv('dom-3') } } as any;
    // biome-ignore lint/suspicious/noExplicitAny: test fixture
    const overlay = { constraint: { 'us-core-6': inv('us-core-6') } } as any;

    const merged = mergeFHIRSchema(base, overlay) as { constraint?: Record<string, unknown> };
    expect(Object.keys(merged.constraint ?? {})).toEqual(['dom-2', 'dom-3', 'us-core-6']);
  });

  it('keeps inherited keys on a nested element', () => {
    // biome-ignore lint/suspicious/noExplicitAny: test fixture
    const base = { elements: { name: { constraint: { 'ele-1': inv('ele-1') } } } } as any;
    // biome-ignore lint/suspicious/noExplicitAny: test fixture
    const overlay = { elements: { name: { constraint: { 'p-1': inv('p-1') } } } } as any;

    const merged = mergeFHIRSchema(base, overlay) as {
      elements?: { name?: { constraint?: Record<string, unknown> } };
    };
    expect(Object.keys(merged.elements?.name?.constraint ?? {})).toEqual(['ele-1', 'p-1']);
  });

  it('the overlay wins for a key both layers declare', () => {
    // biome-ignore lint/suspicious/noExplicitAny: test fixture
    const base = { constraint: { 'k-1': inv('base'), 'k-2': inv('base') } } as any;
    // biome-ignore lint/suspicious/noExplicitAny: test fixture
    const overlay = { constraint: { 'k-1': inv('overlay') } } as any;

    const merged = mergeFHIRSchema(base, overlay) as {
      constraint?: Record<string, { human: string }>;
    };
    expect(merged.constraint?.['k-1'].human).toBe('overlay');
    expect(merged.constraint?.['k-2'].human).toBe('base');
  });

  it('does not modify the base constraint map', () => {
    // biome-ignore lint/suspicious/noExplicitAny: test fixture
    const base = { constraint: { 'dom-2': inv('dom-2') } } as any;
    // biome-ignore lint/suspicious/noExplicitAny: test fixture
    mergeFHIRSchema(base, { constraint: { 'x-1': inv('x-1') } } as any);
    expect(Object.keys(base.constraint)).toEqual(['dom-2']);
  });
});

// A derived profile that re-declares slicing usually restates only what it adds (new
// slices). The inherited discriminator / rules / ordered stay unless it sets them.
describe('merge: a re-declared slicing block inherits what it does not restate', () => {
  const baseSlicing = {
    discriminator: [{ type: 'pattern', path: 'code' }],
    rules: 'open',
    ordered: false,
    slices: { a: { match: { code: 'a' }, min: 1 } },
  };

  it('keeps discriminator, rules and ordered when the overlay only adds a slice', () => {
    // biome-ignore lint/suspicious/noExplicitAny: test fixture
    const base = { elements: { component: { array: true, slicing: baseSlicing } } } as any;
    const overlay = {
      elements: { component: { slicing: { slices: { b: { match: { code: 'b' } } } } } },
      // biome-ignore lint/suspicious/noExplicitAny: test fixture
    } as any;

    // biome-ignore lint/suspicious/noExplicitAny: test fixture
    const slicing = (mergeFHIRSchema(base, overlay) as any).elements.component.slicing;
    expect(slicing.discriminator).toEqual([{ type: 'pattern', path: 'code' }]);
    expect(slicing.rules).toBe('open');
    expect(slicing.ordered).toBe(false);
    expect(Object.keys(slicing.slices)).toEqual(['a', 'b']);
  });

  it('the overlay wins for the fields it does restate', () => {
    // biome-ignore lint/suspicious/noExplicitAny: test fixture
    const base = { elements: { component: { array: true, slicing: baseSlicing } } } as any;
    const overlay = {
      elements: { component: { slicing: { rules: 'closed', slices: {} } } },
      // biome-ignore lint/suspicious/noExplicitAny: test fixture
    } as any;

    // biome-ignore lint/suspicious/noExplicitAny: test fixture
    const slicing = (mergeFHIRSchema(base, overlay) as any).elements.component.slicing;
    expect(slicing.rules).toBe('closed');
    expect(slicing.discriminator).toEqual([{ type: 'pattern', path: 'code' }]);
  });
});

// translate() computes a slice's `match` from the layer's own rows; it is `{}` when the
// layer constrains an inherited slice without restating the discriminator values.
describe('merge: a re-declared slice keeps the inherited match', () => {
  const inherited = {
    elements: {
      category: {
        array: true,
        slicing: {
          discriminator: [{ type: 'pattern', path: '$this' }],
          slices: { lab: { match: { coding: [{ code: 'lab' }] }, min: 0 } },
        },
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: test fixture
  } as any;

  const redeclare = (slice: Record<string, unknown>) =>
    // biome-ignore lint/suspicious/noExplicitAny: test fixture
    ({ elements: { category: { slicing: { slices: { lab: slice } } } } }) as any;

  // biome-ignore lint/suspicious/noExplicitAny: test fixture
  const labOf = (merged: any) => merged.elements.category.slicing.slices.lab;

  it('an empty overlay match does not erase it; the overlay cardinality wins', () => {
    const merged = mergeFHIRSchema(inherited, redeclare({ match: {}, min: 1, max: 1 }));
    expect(labOf(merged)).toMatchObject({ match: { coding: [{ code: 'lab' }] }, min: 1, max: 1 });
  });

  it('the same holds when the slice schema carries sliceIsConstraining', () => {
    const merged = mergeFHIRSchema(
      inherited,
      redeclare({ match: {}, max: 0, schema: { sliceIsConstraining: true } }),
    );
    expect(labOf(merged)).toMatchObject({ match: { coding: [{ code: 'lab' }] }, max: 0 });
  });

  it('a non-empty overlay match replaces it', () => {
    const merged = mergeFHIRSchema(inherited, redeclare({ match: { coding: [{ code: 'x' }] } }));
    expect(labOf(merged).match).toEqual({ coding: [{ code: 'x' }] });
  });

  it('does not modify the inherited slice', () => {
    mergeFHIRSchema(inherited, redeclare({ match: {}, min: 1 }));
    expect(inherited.elements.category.slicing.slices.lab).toEqual({
      match: { coding: [{ code: 'lab' }] },
      min: 0,
    });
  });
});

describe('merge: required / excluded are unioned by default', () => {
  // biome-ignore lint/suspicious/noExplicitAny: test fixture
  const base = { required: ['status'], excluded: ['a'], elements: { status: {} } } as any;
  // biome-ignore lint/suspicious/noExplicitAny: test fixture
  const overlay = { required: ['code'], excluded: ['b'], elements: { code: {} } } as any;

  it('without options', () => {
    const merged = mergeFHIRSchema(base, overlay) as { required?: string[]; excluded?: string[] };
    expect(merged.required).toEqual(['status', 'code']);
    expect(merged.excluded).toEqual(['a', 'b']);
  });

  it('unionArrays: false lets the overlay arrays replace the base arrays', () => {
    const merged = mergeFHIRSchema(base, overlay, { unionArrays: false }) as {
      required?: string[];
      excluded?: string[];
    };
    expect(merged.required).toEqual(['code']);
    expect(merged.excluded).toEqual(['b']);
  });
});

// `extensions` is the by-name lookup map translate() writes next to the `extension`
// slices. A derived layer that adds one extension must not drop the inherited entries.
describe('merge: the extensions map is merged by name', () => {
  it('keeps inherited entries and merges an entry both layers declare', () => {
    const base = {
      extensions: { race: { url: 'http://e/race', max: 1 }, sex: { url: 'http://e/sex' } },
      // biome-ignore lint/suspicious/noExplicitAny: test fixture
    } as any;
    const overlay = {
      extensions: { race: { mustSupport: true }, tribe: { url: 'http://e/tribe' } },
      // biome-ignore lint/suspicious/noExplicitAny: test fixture
    } as any;

    // biome-ignore lint/suspicious/noExplicitAny: test fixture
    const merged = mergeFHIRSchema(base, overlay) as any;
    expect(Object.keys(merged.extensions)).toEqual(['race', 'sex', 'tribe']);
    expect(merged.extensions.race).toEqual({ url: 'http://e/race', max: 1, mustSupport: true });
  });

  it('on a nested element too', () => {
    // biome-ignore lint/suspicious/noExplicitAny: test fixture
    const base = { elements: { q: { extensions: { a: { url: 'http://e/a' } } } } } as any;
    // biome-ignore lint/suspicious/noExplicitAny: test fixture
    const overlay = { elements: { q: { extensions: { b: { url: 'http://e/b' } } } } } as any;
    // biome-ignore lint/suspicious/noExplicitAny: test fixture
    const merged = mergeFHIRSchema(base, overlay) as any;
    expect(Object.keys(merged.elements.q.extensions)).toEqual(['a', 'b']);
  });
});

// Snapshot mode: a slice the overlay introduces starts from the sliced element as the
// base has it; a slice both layers declare has its schema merged.
describe('merge: materializeSlices', () => {
  const base = {
    elements: {
      component: {
        type: 'BackboneElement',
        array: true,
        min: 1,
        required: ['code'],
        elements: { code: { type: 'CodeableConcept' }, note: { type: 'string' } },
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: test fixture
  } as any;
  const overlay = {
    elements: {
      component: {
        elements: { note: { mustSupport: true } },
        slicing: {
          slices: {
            a: { match: {}, min: 1, max: 1, schema: { elements: { code: { mustSupport: true } } } },
          },
        },
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: test fixture
  } as any;

  it('off by default: the slice schema is only what the slice itself says', () => {
    // biome-ignore lint/suspicious/noExplicitAny: test fixture
    const merged = mergeFHIRSchema(base, overlay) as any;
    expect(merged.elements.component.slicing.slices.a.schema).toEqual({
      elements: { code: { mustSupport: true } },
    });
  });

  it('a new slice inherits the base element, without array / min / max / slicing', () => {
    // biome-ignore lint/suspicious/noExplicitAny: test fixture
    const merged = mergeFHIRSchema(base, overlay, { materializeSlices: true }) as any;
    const slice = merged.elements.component.slicing.slices.a;
    expect(slice).toMatchObject({ min: 1, max: 1 });
    expect(slice.schema).toEqual({
      type: 'BackboneElement',
      required: ['code'],
      elements: {
        code: { type: 'CodeableConcept', mustSupport: true },
        // from the base — not the `mustSupport` the same overlay puts on component.note
        note: { type: 'string' },
      },
    });
  });

  it('a slice both layers declare has its schema merged', () => {
    // biome-ignore lint/suspicious/noExplicitAny: test fixture
    const first = mergeFHIRSchema(base, overlay, { materializeSlices: true }) as any;
    const next = {
      elements: {
        component: {
          slicing: { slices: { a: { match: {}, schema: { elements: { note: { max: 0 } } } } } },
        },
      },
      // biome-ignore lint/suspicious/noExplicitAny: test fixture
    } as any;
    // biome-ignore lint/suspicious/noExplicitAny: test fixture
    const merged = mergeFHIRSchema(first, next, { materializeSlices: true }) as any;
    const schema = merged.elements.component.slicing.slices.a.schema;
    expect(schema.elements.code).toEqual({ type: 'CodeableConcept', mustSupport: true });
    expect(schema.elements.note).toEqual({ type: 'string', max: 0 });
  });

  it('slices of an extension slot inherit nothing', () => {
    const b = {
      elements: { extension: { type: 'Extension', array: true, url: 'http://e/other' } },
      // biome-ignore lint/suspicious/noExplicitAny: test fixture
    } as any;
    const o = {
      elements: { extension: { slicing: { slices: { x: { schema: { url: 'http://e/x' } } } } } },
      // biome-ignore lint/suspicious/noExplicitAny: test fixture
    } as any;
    // biome-ignore lint/suspicious/noExplicitAny: test fixture
    const merged = mergeFHIRSchema(b, o, { materializeSlices: true }) as any;
    expect(merged.elements.extension.slicing.slices.x.schema).toEqual({ url: 'http://e/x' });
  });
});
