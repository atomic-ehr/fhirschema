Alias: $sct = http://snomed.info/sct

CodeSystem: ShapeCS
Id: shape-cs
* #round "Round" "Round things"
* #round #circle "Circle"
* #square "Square"

ValueSet: ShapeVS
Id: shape-vs
* include codes from system ShapeCS
* exclude ShapeCS#square

ValueSet: MixedVS
Id: mixed-vs
* ShapeCS#square "Square"
* $sct#22298006 "Myocardial infarction"
* include codes from valueset http://hl7.org/fhir/ValueSet/administrative-gender

Profile: ShapeObs
Parent: Observation
Id: shape-obs
* valueCodeableConcept from ShapeVS (required)
* method from MixedVS (required)

Instance: ShapeGood
InstanceOf: ShapeObs
* status = #final
* code.text = "shape"
* valueCodeableConcept = ShapeCS#circle
* method = ShapeCS#square

Instance: ShapeBad
InstanceOf: ShapeObs
Usage: #example
* status = #final
* code.text = "shape"
* valueCodeableConcept = ShapeCS#square
