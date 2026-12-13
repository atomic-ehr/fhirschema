Alias: $loinc = http://loinc.org
Alias: $cat = http://terminology.hl7.org/CodeSystem/observation-category

Profile: SlicedObs
Parent: Observation
Id: sliced-obs
* category ^slicing.discriminator.type = #pattern
* category ^slicing.discriminator.path = "$this"
* category ^slicing.rules = #open
* category contains vs 1..1
* category[vs] = $cat#vital-signs
* code = $loinc#85354-9
* component ^slicing.discriminator.type = #pattern
* component ^slicing.discriminator.path = "code"
* component ^slicing.rules = #closed
* component contains systolic 1..1 MS and diastolic 1..1 MS
* component[systolic].code = $loinc#8480-6
* component[systolic].value[x] only Quantity
* component[diastolic].code = $loinc#8462-4
* component[diastolic].value[x] only Quantity
* component[diastolic].valueQuantity 1..1

Instance: SlicedGood
InstanceOf: SlicedObs
* status = #final
* category[vs] = $cat#vital-signs
* code = $loinc#85354-9
* component[systolic].code = $loinc#8480-6
* component[systolic].valueQuantity = 120 'mm[Hg]'
* component[diastolic].code = $loinc#8462-4
* component[diastolic].valueQuantity = 80 'mm[Hg]'

Instance: SlicedBad
InstanceOf: SlicedObs
Usage: #example
* status = #final
* code = $loinc#85354-9
* component[systolic].code = $loinc#8480-6
* component[systolic].valueQuantity = 120 'mm[Hg]'
