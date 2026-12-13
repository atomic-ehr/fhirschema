RuleSet: Required(path)
* {path} 1..1 MS

RuleSet: Common
* active = true
* insert Required(gender)

Profile: RsPatient
Parent: Patient
Id: rs-patient
* insert Common
* insert Required(birthDate)

Instance: RsGood
InstanceOf: RsPatient
* active = true
* gender = #female
* birthDate = "2000-01-01"

Instance: RsBad
InstanceOf: RsPatient
Usage: #example
* active = true
* gender = #female
