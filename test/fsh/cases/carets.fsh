Profile: CaretPatient
Parent: Patient
Id: caret-patient
* ^status = #active
* ^abstract = false
* name ^short = "The name"
* name ^definition = "A name of the patient"
* name ^comment = "Use the official one"
* name.family ^maxLength = 10
* birthDate ^mustSupport = true
* gender ^isModifier = false
* identifier ^min = 1
* telecom ^max = "2"
* active ^fixedBoolean = true
* maritalStatus ^binding.strength = #required
* maritalStatus ^binding.valueSet = "http://hl7.org/fhir/ValueSet/marital-status"
* multipleBirthInteger ^minValueInteger = 1
* multipleBirthInteger ^maxValueInteger = 9

Instance: GoodCaret
InstanceOf: CaretPatient
* identifier.value = "1"
* active = true
* name.family = "Short"
* maritalStatus = http://terminology.hl7.org/CodeSystem/v3-MaritalStatus#M

Instance: BadCaret
InstanceOf: CaretPatient
* name.family = "AVeryLongFamilyName"
* multipleBirthInteger = 12
