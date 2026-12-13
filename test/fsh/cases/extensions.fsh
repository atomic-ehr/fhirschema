CodeSystem: ColorCS
Id: color-cs
* #red "Red"
* #green "Green"

ValueSet: ColorVS
Id: color-vs
* include codes from system ColorCS

Extension: FavColor
Id: fav-color
* value[x] only code
* valueCode from ColorVS (required)

Extension: Pet
Id: pet
Context: Patient
* extension contains kind 1..1 and petName 0..1
* extension[kind].value[x] only code
* extension[petName].value[x] only string

Profile: ExtPatient
Parent: Patient
Id: ext-patient
* extension contains FavColor named color 0..1 MS and Pet named pet 0..*
* extension[color] 1..1
* extension contains http://hl7.org/fhir/StructureDefinition/patient-birthPlace named birthPlace 0..1

Instance: ExtGood
InstanceOf: ExtPatient
* extension[color].valueCode = #red
* extension[pet].extension[kind].valueCode = #dog
* extension[pet].extension[petName].valueString = "Rex"
* name.family = "Doe"
* extension[birthPlace].valueAddress.city = "Lisbon"

Instance: ExtBadColor
InstanceOf: ExtPatient
Usage: #example
* extension[color].valueCode = #blue

Instance: ExtBadMissing
InstanceOf: ExtPatient
Usage: #example
* extension[pet].extension[petName].valueString = "Rex"
