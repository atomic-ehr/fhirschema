// A choice element and its variants named without `only` (review of FHIR-101).

Profile: NoValue
Parent: Observation
* value[x] 0..0

Profile: ValueMS
Parent: Observation
* value[x] MS

Profile: ValueRequired
Parent: Observation
* value[x] 1..1

Extension: RequiredValue
* value[x] 1..1

Profile: QuantityRequired
Parent: Observation
* valueQuantity 1..1

Profile: QuantityOrStringRequired
Parent: Observation
* value[x] only Quantity or string
* valueQuantity 1..1

Profile: QuantityValueRequired
Parent: Observation
* value[x] only Quantity
* valueQuantity.value 1..1

Profile: NoQuantity
Parent: Observation
* valueQuantity 0..0

Profile: CodedValue
Parent: Observation
* value[x] only CodeableConcept

Profile: CodedValueText
Parent: CodedValue
* valueCodeableConcept MS
* valueCodeableConcept.text 1..1

// Review of 6d4b3af: one row per id when two rules touch the narrowed choice; the type
// slicing stays on value[x] when another rule already wrote that row; a slice row says min.

Profile: QuantityOnly
Parent: Observation
* value[x] only Quantity

Profile: QuantityOnlyRequiredMS
Parent: QuantityOnly
* value[x] 1..1
* valueQuantity MS

Profile: QuantityOnlyNone
Parent: QuantityOnly
* valueQuantity 0..0

Profile: ValueMSNoQuantity
Parent: Observation
* value[x] MS
* valueQuantity 0..0

Profile: QuantityOrStringNoQuantity
Parent: Observation
* value[x] only Quantity or string
* valueQuantity 0..0

Instance: StringWhereNone
InstanceOf: NoValue
Usage: #example
* status = #final
* code = http://loinc.org#8302-2
* valueString = "x"

Instance: NoneWhereNone
InstanceOf: NoValue
Usage: #example
* status = #final
* code = http://loinc.org#8302-2

Instance: MissingValue
InstanceOf: ValueRequired
Usage: #example
* status = #final
* code = http://loinc.org#8302-2

Instance: StringWhereQuantity
InstanceOf: QuantityRequired
Usage: #example
* status = #final
* code = http://loinc.org#8302-2
* valueString = "x"

Instance: GoodQuantity
InstanceOf: QuantityOrStringRequired
Usage: #example
* status = #final
* code = http://loinc.org#8302-2
* valueQuantity = 3 'kg'

Instance: QuantityWithoutValue
InstanceOf: QuantityValueRequired
Usage: #example
* status = #final
* code = http://loinc.org#8302-2
* valueQuantity.unit = "kg"

Instance: QuantityWhereNone
InstanceOf: NoQuantity
Usage: #example
* status = #final
* code = http://loinc.org#8302-2
* valueQuantity = 3 'kg'

Instance: CodeWithoutText
InstanceOf: CodedValueText
Usage: #example
* status = #final
* code = http://loinc.org#8302-2
* valueCodeableConcept = http://loinc.org#8302-2
