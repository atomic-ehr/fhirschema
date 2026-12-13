Alias: $loinc = http://loinc.org

Invariant: obs-value
Description: "value or dataAbsentReason"
Expression: "value.exists() or dataAbsentReason.exists()"
Severity: #error

Profile: TypedObs
Parent: Observation
Id: typed-obs
* status = #final
* code = $loinc#8302-2 "Body height"
* subject 1..1
* subject only Reference(Patient or Group)
* performer only Reference(Practitioner)
* value[x] only Quantity or string
* valueQuantity.system = "http://unitsofmeasure.org" (exactly)
* valueQuantity.code from http://hl7.org/fhir/ValueSet/ucum-units (extensible)
* interpretation 0..0
* method.text = "manual"
* obeys obs-value
* referenceRange obeys obs-value

Instance: TypedGood
InstanceOf: TypedObs
* status = #final
* code = $loinc#8302-2 "Body height"
* subject = Reference(Patient/p1)
* valueQuantity = 180 'cm'

Instance: TypedBadType
InstanceOf: TypedObs
Usage: #example
* status = #final
* code = $loinc#8302-2 "Body height"
* valueQuantity = 180 'cm'

Instance: TypedBadCode
InstanceOf: TypedObs
Usage: #example
* status = #final
* code = $loinc#8302-2 "Body height"
* subject = Reference(Patient/p1)
* valueString = "tall"
* performer = Reference(Patient/p1)
