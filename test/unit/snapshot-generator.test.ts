import { describe, expect, it } from 'bun:test';
import { generateSnapshot } from '../../src/converter/snapshot';
import type { StructureDefinition, StructureDefinitionElement } from '../../src/converter/types';

function createSD(args: {
  url: string;
  name: string;
  type: string;
  kind?: string;
  baseDefinition?: string;
  derivation?: string;
  extension?: Array<Record<string, unknown>>;
  elements: StructureDefinitionElement[];
}): StructureDefinition {
  return {
    resourceType: 'StructureDefinition',
    url: args.url,
    name: args.name,
    status: 'active',
    kind: args.kind || 'resource',
    type: args.type,
    ...(args.baseDefinition ? { baseDefinition: args.baseDefinition } : {}),
    ...(args.derivation ? { derivation: args.derivation } : {}),
    ...(args.extension ? { extension: args.extension } : {}),
    differential: {
      element: [{ path: args.type }, ...args.elements],
    },
  };
}

describe('Snapshot generation via FHIRSchema merge', () => {
  it('merges base and derived definitions into snapshot', async () => {
    const base = createSD({
      url: 'http://example.org/fhir/StructureDefinition/BasePatient',
      name: 'BasePatient',
      type: 'Patient',
      elements: [
        { path: 'Patient.id', type: [{ code: 'id' }] },
        { path: 'Patient.name', min: 0, max: '*', type: [{ code: 'HumanName' }] },
      ],
    });

    const derived = createSD({
      url: 'http://example.org/fhir/StructureDefinition/DerivedPatient',
      name: 'DerivedPatient',
      type: 'Patient',
      baseDefinition: base.url,
      derivation: 'constraint',
      elements: [
        { path: 'Patient.name', min: 1, max: '*', type: [{ code: 'HumanName' }] },
        { path: 'Patient.active', type: [{ code: 'boolean' }] },
      ],
    });

    const snapshot = await generateSnapshot(derived, {
      resolver: { [base.url]: base },
    });

    const elements = snapshot.snapshot?.element || [];
    const paths = elements.map((e) => e.path);

    expect(paths).toContain('Patient.id');
    expect(paths).toContain('Patient.name');
    expect(paths).toContain('Patient.active');

    const nameEl = elements.find((e) => e.path === 'Patient.name');
    expect(nameEl?.min).toBe(1);
    expect(nameEl?.max).toBe('*');

    // original differential must remain intact
    expect(snapshot.differential).toEqual(derived.differential);
  });

  it('supports multi-level base chain and choice propagation', async () => {
    const base = createSD({
      url: 'http://example.org/fhir/StructureDefinition/BaseObservation',
      name: 'BaseObservation',
      type: 'Observation',
      elements: [
        {
          path: 'Observation.value[x]',
          type: [{ code: 'string' }, { code: 'Quantity' }],
        },
      ],
    });

    const mid = createSD({
      url: 'http://example.org/fhir/StructureDefinition/MidObservation',
      name: 'MidObservation',
      type: 'Observation',
      baseDefinition: base.url,
      derivation: 'constraint',
      elements: [
        {
          path: 'Observation.value[x]',
          min: 1,
          max: '1',
          type: [{ code: 'string' }, { code: 'Quantity' }],
        },
      ],
    });

    const leaf = createSD({
      url: 'http://example.org/fhir/StructureDefinition/LeafObservation',
      name: 'LeafObservation',
      type: 'Observation',
      baseDefinition: mid.url,
      derivation: 'constraint',
      elements: [{ path: 'Observation.valueQuantity.unit', type: [{ code: 'string' }] }],
    });

    const snapshot = await generateSnapshot(leaf, {
      resolver: {
        [base.url]: base,
        [mid.url]: mid,
      },
    });

    const elements = snapshot.snapshot?.element || [];

    expect(elements).toContainEqual(
      expect.objectContaining({
        path: 'Observation.value[x]',
        min: 1,
        max: '1',
      }),
    );

    // A typed-variant child normalizes to canonical [x]-style in the snapshot.
    expect(elements).toContainEqual(
      expect.objectContaining({
        path: 'Observation.value[x].unit',
      }),
    );
  });

  it('fails fast when baseDefinition cannot be resolved', async () => {
    const derived = createSD({
      url: 'http://example.org/fhir/StructureDefinition/DerivedPatient',
      name: 'DerivedPatient',
      type: 'Patient',
      baseDefinition: 'http://example.org/fhir/StructureDefinition/MissingBase',
      derivation: 'constraint',
      elements: [{ path: 'Patient.active', type: [{ code: 'boolean' }] }],
    });

    await expect(
      generateSnapshot(derived, {
        resolver: {},
      }),
    ).rejects.toThrow('Unable to resolve baseDefinition');
  });

  it('detects circular baseDefinition chains', async () => {
    const cyclic = createSD({
      url: 'http://example.org/fhir/StructureDefinition/Cyclic',
      name: 'Cyclic',
      type: 'Patient',
      baseDefinition: 'http://example.org/fhir/StructureDefinition/Cyclic',
      derivation: 'constraint',
      elements: [{ path: 'Patient.active', type: [{ code: 'boolean' }] }],
    });

    await expect(
      generateSnapshot(cyclic, {
        resolver: {
          [cyclic.url]: cyclic,
        },
      }),
    ).rejects.toThrow('Circular baseDefinition chain detected');
    // A resolver that answers with a new object every time: the same url is the same
    // definition.
    await expect(generateSnapshot(cyclic, { resolver: () => ({ ...cyclic }) })).rejects.toThrow(
      `Circular baseDefinition chain detected at ${cyclic.url}`,
    );
  });

  it('`maxDepth` is how many bases a definition may have', async () => {
    const U = 'http://example.org/fhir/StructureDefinition/';
    const root = createSD({ url: `${U}Root`, name: 'Root', type: 'Patient', elements: [] });
    const profile = (name: string, base: string) =>
      createSD({
        url: U + name,
        name,
        type: 'Patient',
        baseDefinition: U + base,
        derivation: 'constraint',
        elements: [{ path: 'Patient.active', type: [{ code: 'boolean' }] }],
      });
    const mid = profile('Mid', 'Root');
    const top = profile('Top', 'Mid');
    const resolver = { [root.url]: root, [mid.url]: mid };
    const paths = async (maxDepth: number) =>
      (await generateSnapshot(top, { resolver, maxDepth })).snapshot?.element.map((e) => e.path);
    expect(await paths(2)).toEqual(['Patient', 'Patient.active']);
    await expect(paths(1)).rejects.toThrow(
      `Base chain depth exceeded maxDepth=1 while resolving ${top.url}`,
    );
  });

  it('supports resolver object contract (canonical-manager style)', async () => {
    const base = {
      ...createSD({
        url: 'http://example.org/fhir/StructureDefinition/BasePatient',
        name: 'BasePatient',
        type: 'Patient',
        elements: [{ path: 'Patient.id', type: [{ code: 'id' }] }],
      }),
      version: '1.0.0',
    };
    const derived = createSD({
      url: 'http://example.org/fhir/StructureDefinition/DerivedPatient',
      name: 'DerivedPatient',
      type: 'Patient',
      baseDefinition: `${base.url}|1.0.0`,
      derivation: 'constraint',
      elements: [{ path: 'Patient.active', type: [{ code: 'boolean' }] }],
    });

    const snapshot = await generateSnapshot(derived, {
      resolver: {
        resolve: async (canonical, options) => {
          if (canonical === base.url && options?.resourceType === 'StructureDefinition') {
            return base;
          }
          return undefined;
        },
      },
    });

    const paths = (snapshot.snapshot?.element || []).map((e) => e.path);
    expect(paths).toContain('Patient.id');
    expect(paths).toContain('Patient.active');
  });

  it('resolves versioned baseDefinition via map resolver canonical fallback', async () => {
    const base = {
      ...createSD({
        url: 'http://example.org/fhir/StructureDefinition/BasePatient',
        name: 'BasePatient',
        type: 'Patient',
        elements: [{ path: 'Patient.id', type: [{ code: 'id' }] }],
      }),
      version: '1.2.3',
    };
    const derived = createSD({
      url: 'http://example.org/fhir/StructureDefinition/DerivedPatient',
      name: 'DerivedPatient',
      type: 'Patient',
      baseDefinition: `${base.url}|1.2.3`,
      derivation: 'constraint',
      elements: [{ path: 'Patient.active', type: [{ code: 'boolean' }] }],
    });

    const snapshot = await generateSnapshot(derived, {
      resolver: {
        [base.url]: base,
      },
    });

    const paths = (snapshot.snapshot?.element || []).map((e) => e.path);
    expect(paths).toContain('Patient.id');
    expect(paths).toContain('Patient.active');
  });

  it('a definition that states no version is not the pinned version of baseDefinition', async () => {
    const base = createSD({
      url: 'http://example.org/fhir/StructureDefinition/BasePatient',
      name: 'BasePatient',
      type: 'Patient',
      elements: [{ path: 'Patient.id', type: [{ code: 'id' }] }],
    });
    const derived = createSD({
      url: 'http://example.org/fhir/StructureDefinition/DerivedPatient',
      name: 'DerivedPatient',
      type: 'Patient',
      baseDefinition: `${base.url}|1.0.0`,
      derivation: 'constraint',
      elements: [{ path: 'Patient.active', type: [{ code: 'boolean' }] }],
    });
    await expect(generateSnapshot(derived, { resolver: { [base.url]: base } })).rejects.toThrow(
      'a definition that states no version',
    );
  });

  it('a pinned version of baseDefinition must be the version of the definition', async () => {
    const base = {
      ...createSD({
        url: 'http://example.org/fhir/StructureDefinition/BasePatient',
        name: 'BasePatient',
        type: 'Patient',
        elements: [{ path: 'Patient.id', type: [{ code: 'id' }] }],
      }),
      version: '2.0.0',
    };
    const derived = (version: string) =>
      createSD({
        url: 'http://example.org/fhir/StructureDefinition/DerivedPatient',
        name: 'DerivedPatient',
        type: 'Patient',
        baseDefinition: `${base.url}|${version}`,
        derivation: 'constraint',
        elements: [{ path: 'Patient.active', type: [{ code: 'boolean' }] }],
      });
    const message = `Unable to resolve ${base.url}|1.0.0: the resolver has version 2.0.0`;

    // Every form of resolver: a map by url, a function, an object with `resolve`.
    const resolvers = [{ [base.url]: base }, async () => base, { resolve: async () => base }];
    for (const resolver of resolvers) {
      const ok = await generateSnapshot(derived('2.0.0'), { resolver });
      expect((ok.snapshot?.element || []).map((e) => e.path)).toContain('Patient.id');
      await expect(generateSnapshot(derived('1.0.0'), { resolver })).rejects.toThrow(message);
    }
  });

  it('uses differential as source of truth even if snapshot has extra rows', async () => {
    const base = createSD({
      url: 'http://example.org/fhir/StructureDefinition/BaseObservation',
      name: 'BaseObservation',
      type: 'Observation',
      elements: [{ path: 'Observation.status', type: [{ code: 'code' }] }],
    });

    const derived = createSD({
      url: 'http://example.org/fhir/StructureDefinition/DerivedObservation',
      name: 'DerivedObservation',
      type: 'Observation',
      baseDefinition: base.url,
      derivation: 'constraint',
      elements: [{ path: 'Observation.code', type: [{ code: 'CodeableConcept' }] }],
    });

    // Intentionally add snapshot-only element that should be ignored by algorithm.
    derived.snapshot = {
      element: [
        { path: 'Observation' },
        { path: 'Observation.code', type: [{ code: 'CodeableConcept' }] },
        { path: 'Observation.subject', type: [{ code: 'Reference' }] },
      ],
    };

    const snapshot = await generateSnapshot(derived, {
      resolver: { [base.url]: base },
    });

    const paths = new Set((snapshot.snapshot?.element || []).map((e) => e.path));
    expect(paths.has('Observation.status')).toBe(true);
    expect(paths.has('Observation.code')).toBe(true);
    expect(paths.has('Observation.subject')).toBe(false);
  });

  it('fails when a required definition has no differential', async () => {
    const bad: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'http://example.org/fhir/StructureDefinition/NoDiff',
      name: 'NoDiff',
      status: 'active',
      kind: 'resource',
      type: 'Patient',
    };

    await expect(
      generateSnapshot(bad, {
        resolver: {},
      }),
    ).rejects.toThrow('has no differential.element');
  });

  it('includes implemented interface elements (MetadataResource-style) in generated snapshot', async () => {
    const domain = createSD({
      url: 'http://example.org/fhir/StructureDefinition/DomainResource',
      name: 'DomainResource',
      type: 'DomainResource',
      derivation: 'specialization',
      elements: [{ path: 'DomainResource.text', type: [{ code: 'Narrative' }] }],
    });

    const canonical = createSD({
      url: 'http://example.org/fhir/StructureDefinition/CanonicalResource',
      name: 'CanonicalResource',
      type: 'CanonicalResource',
      baseDefinition: domain.url,
      derivation: 'specialization',
      elements: [
        { path: 'CanonicalResource.url', type: [{ code: 'uri' }] },
        { path: 'CanonicalResource.version', type: [{ code: 'string' }] },
      ],
    });

    const metadata = createSD({
      url: 'http://example.org/fhir/StructureDefinition/MetadataResource',
      name: 'MetadataResource',
      type: 'MetadataResource',
      baseDefinition: domain.url,
      derivation: 'specialization',
      extension: [
        {
          url: 'http://hl7.org/fhir/StructureDefinition/structuredefinition-interface',
          valueBoolean: true,
        },
        {
          url: 'http://hl7.org/fhir/StructureDefinition/structuredefinition-implements',
          valueCanonical: canonical.url,
        },
      ],
      elements: [{ path: 'MetadataResource.approvalDate', type: [{ code: 'date' }] }],
    });

    const snapshot = await generateSnapshot(metadata, {
      resolver: {
        [domain.url]: domain,
        [canonical.url]: canonical,
      },
    });

    const paths = new Set((snapshot.snapshot?.element || []).map((e) => e.path));
    expect(paths.has('MetadataResource.approvalDate')).toBe(true);
    expect(paths.has('MetadataResource.url')).toBe(true);
    expect(paths.has('MetadataResource.version')).toBe(true);
  });

  it('does not merge an implemented interface into a concrete resource', async () => {
    const domain = createSD({
      url: 'http://example.org/fhir/StructureDefinition/DomainResource',
      name: 'DomainResource',
      type: 'DomainResource',
      elements: [{ path: 'DomainResource.text', type: [{ code: 'Narrative' }] }],
    });
    const iface = createSD({
      url: 'http://example.org/fhir/StructureDefinition/MetadataResource',
      name: 'MetadataResource',
      type: 'MetadataResource',
      baseDefinition: domain.url,
      derivation: 'specialization',
      extension: [
        {
          url: 'http://hl7.org/fhir/StructureDefinition/structuredefinition-interface',
          valueBoolean: true,
        },
      ],
      elements: [
        { path: 'MetadataResource.approvalDate', type: [{ code: 'date' }] },
        { path: 'MetadataResource.topic', max: '*', type: [{ code: 'CodeableConcept' }] },
      ],
    });
    // Implements the interface but declares only the elements it actually has.
    const concrete = createSD({
      url: 'http://example.org/fhir/StructureDefinition/NamingSystem',
      name: 'NamingSystem',
      type: 'NamingSystem',
      baseDefinition: domain.url,
      derivation: 'specialization',
      extension: [
        {
          url: 'http://hl7.org/fhir/StructureDefinition/structuredefinition-implements',
          valueCanonical: iface.url,
        },
      ],
      elements: [{ path: 'NamingSystem.approvalDate', type: [{ code: 'date' }] }],
    });

    const snapshot = await generateSnapshot(concrete, {
      resolver: { [domain.url]: domain, [iface.url]: iface },
    });
    const paths = (snapshot.snapshot?.element || []).map((e) => e.path);
    expect(paths).toContain('NamingSystem.approvalDate');
    expect(paths).toContain('NamingSystem.text');
    expect(paths.some((p) => p.endsWith('.topic'))).toBe(false);
  });

  it('expands BackboneElement inherited children for nested backbone nodes (DeviceDefinition-style)', async () => {
    const element = createSD({
      url: 'http://hl7.org/fhir/StructureDefinition/Element',
      name: 'Element',
      type: 'Element',
      kind: 'complex-type',
      derivation: 'specialization',
      elements: [
        { path: 'Element.id', type: [{ code: 'string' }] },
        { path: 'Element.extension', min: 0, max: '*', type: [{ code: 'Extension' }] },
      ],
    });

    const backboneElement = createSD({
      url: 'http://hl7.org/fhir/StructureDefinition/BackboneElement',
      name: 'BackboneElement',
      type: 'BackboneElement',
      kind: 'complex-type',
      baseDefinition: element.url,
      derivation: 'specialization',
      elements: [
        {
          path: 'BackboneElement.modifierExtension',
          min: 0,
          max: '*',
          type: [{ code: 'Extension' }],
        },
      ],
    });

    const domain = createSD({
      url: 'http://hl7.org/fhir/StructureDefinition/DomainResource',
      name: 'DomainResource',
      type: 'DomainResource',
      derivation: 'specialization',
      elements: [{ path: 'DomainResource.text', type: [{ code: 'Narrative' }] }],
    });

    const deviceDefinition = createSD({
      url: 'http://example.org/fhir/StructureDefinition/DeviceDefinition',
      name: 'DeviceDefinition',
      type: 'DeviceDefinition',
      baseDefinition: domain.url,
      derivation: 'specialization',
      elements: [
        {
          path: 'DeviceDefinition.property',
          min: 0,
          max: '*',
          type: [{ code: 'BackboneElement' }],
        },
        // a child defines the backbone's structure → the node is "reached into",
        // so its inherited BackboneElement children (id/extension/modifierExtension)
        // are materialized structurally (no input snapshot needed).
        { path: 'DeviceDefinition.property.type', type: [{ code: 'code' }] },
      ],
    });

    const snapshot = await generateSnapshot(deviceDefinition, {
      resolver: {
        [domain.url]: domain,
        [element.url]: element,
        [backboneElement.url]: backboneElement,
      },
    });

    const paths = new Set((snapshot.snapshot?.element || []).map((e) => e.path));
    expect(paths.has('DeviceDefinition.property')).toBe(true);
    expect(paths.has('DeviceDefinition.property.id')).toBe(true);
    expect(paths.has('DeviceDefinition.property.extension')).toBe(true);
    expect(paths.has('DeviceDefinition.property.modifierExtension')).toBe(true);
  });

  it('expands inherited datatype children for CodeableConcept/Coding and preserves [x] child path style', async () => {
    const element = createSD({
      url: 'http://hl7.org/fhir/StructureDefinition/Element',
      name: 'Element',
      type: 'Element',
      kind: 'complex-type',
      derivation: 'specialization',
      elements: [
        { path: 'Element.id', type: [{ code: 'string' }] },
        { path: 'Element.extension', min: 0, max: '*', type: [{ code: 'Extension' }] },
      ],
    });

    const coding = createSD({
      url: 'http://hl7.org/fhir/StructureDefinition/Coding',
      name: 'Coding',
      type: 'Coding',
      kind: 'complex-type',
      baseDefinition: element.url,
      derivation: 'specialization',
      elements: [
        { path: 'Coding.system', type: [{ code: 'uri' }] },
        { path: 'Coding.code', type: [{ code: 'code' }] },
        { path: 'Coding.display', type: [{ code: 'string' }] },
      ],
    });

    const codeableConcept = createSD({
      url: 'http://hl7.org/fhir/StructureDefinition/CodeableConcept',
      name: 'CodeableConcept',
      type: 'CodeableConcept',
      kind: 'complex-type',
      baseDefinition: element.url,
      derivation: 'specialization',
      elements: [
        { path: 'CodeableConcept.coding', min: 0, max: '*', type: [{ code: 'Coding' }] },
        { path: 'CodeableConcept.text', type: [{ code: 'string' }] },
      ],
    });

    const quantity = createSD({
      url: 'http://hl7.org/fhir/StructureDefinition/Quantity',
      name: 'Quantity',
      type: 'Quantity',
      kind: 'complex-type',
      baseDefinition: element.url,
      derivation: 'specialization',
      elements: [
        { path: 'Quantity.value', type: [{ code: 'decimal' }] },
        { path: 'Quantity.unit', type: [{ code: 'string' }] },
      ],
    });

    const observation = createSD({
      url: 'http://example.org/fhir/StructureDefinition/Observation',
      name: 'Observation',
      type: 'Observation',
      derivation: 'specialization',
      elements: [
        { path: 'Observation.code', type: [{ code: 'CodeableConcept' }] },
        { path: 'Observation.component', min: 0, max: '*', type: [{ code: 'BackboneElement' }] },
        {
          path: 'Observation.component.value[x]',
          type: [{ code: 'Quantity' }, { code: 'string' }],
        },
      ],
    });

    const bp = createSD({
      url: 'http://example.org/fhir/StructureDefinition/bp',
      name: 'bp',
      type: 'Observation',
      baseDefinition: observation.url,
      derivation: 'constraint',
      // Reach into code → its Coding child → structural expansion materializes the
      // full CodeableConcept and Coding child sets (no input snapshot needed).
      elements: [{ path: 'Observation.code.coding.system', mustSupport: true }],
    });

    const snapshot = await generateSnapshot(bp, {
      resolver: {
        [element.url]: element,
        [coding.url]: coding,
        [codeableConcept.url]: codeableConcept,
        [quantity.url]: quantity,
        [observation.url]: observation,
      },
    });

    const paths = new Set((snapshot.snapshot?.element || []).map((e) => e.path));

    // CodeableConcept fully expands (coding, text); Coding fully expands (system,
    // code, display) because the profile reached into it.
    expect(paths.has('Observation.code.coding')).toBe(true);
    expect(paths.has('Observation.code.text')).toBe(true);
    expect(paths.has('Observation.code.coding.system')).toBe(true);
    expect(paths.has('Observation.code.coding.code')).toBe(true);
    expect(paths.has('Observation.code.coding.display')).toBe(true);
  });
});
