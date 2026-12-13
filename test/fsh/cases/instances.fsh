Profile: RefObs
Parent: Observation
Id: ref-obs
* subject only Reference(Patient)
* subject 1..1

Instance: Pat1
InstanceOf: Patient
* name[0].given[0] = "A"
* name[0].given[1] = "B"
* name[+].family = "Second"
* name[=].use = #official
* multipleBirthInteger = 2
* deceasedBoolean = false
* identifier.system = "http://ids"
* identifier.value = "42"

Instance: RefGood
InstanceOf: RefObs
* status = #final
* code.text = "x"
* subject = Reference(Pat1) "the patient"
* valueRatio = 1 'mg' : 2 'mL'
* note[0].text = "first"
* note[1].text = "second"

Instance: RefBadTarget
InstanceOf: RefObs
Usage: #example
* status = #final
* code.text = "x"
* subject = Reference(Org1)

Instance: Org1
InstanceOf: Organization
* name = "Org"

Instance: WithContained
InstanceOf: Observation
* status = #final
* code.text = "x"
* contained[0] = Pat1
* subject = Reference(Pat1)
