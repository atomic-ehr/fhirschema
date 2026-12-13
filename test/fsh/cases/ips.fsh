// What the IPS IG needed: open-ended cardinality, discriminators added with [+]/[=],
// an Instance named by a number, a code system with a version, an id shadowing a name.
Profile: LabObs
Parent: Observation
Id: lab-obs
* performer 1..
* note ..1
* code = http://loinc.org#718-7

Profile: DocBundle
Parent: Bundle
Id: doc-bundle
* entry ^slicing.discriminator[0].type = #type
* entry ^slicing.discriminator[=].path = "resource"
* entry ^slicing.discriminator[+].type = #profile
* entry ^slicing.discriminator[=].path = "resource"
* entry ^slicing.rules = #open
* entry contains lab 0..* and patient 0..1
* entry[lab].resource only LabObs
* entry[patient].resource only Patient

Instance: GoodBundle
InstanceOf: DocBundle
Usage: #example
* type = #collection
* entry[0].fullUrl = "urn:uuid:5a4b1c2d-0000-4000-8000-000000000001"
* entry[=].resource = 39252
* entry[+].fullUrl = "urn:uuid:5a4b1c2d-0000-4000-8000-000000000002"
* entry[=].resource = shadowed

Instance: 39252
InstanceOf: LabObs
Usage: #inline
* status = #final
* performer = Reference(Practitioner/doc)
* interpretation = http://terminology.hl7.org/CodeSystem/v3-ObservationInterpretation|2.0.0#N

Instance: shadowed
InstanceOf: Patient
Usage: #inline
* gender = #female

Instance: Other
InstanceOf: Patient
Usage: #inline
* id = "shadowed"
* gender = #male

Instance: NoPerformer
InstanceOf: LabObs
Usage: #example
* status = #final
