Profile: CardPatient
Parent: Patient
Id: card-patient
* name 1..* MS
* name.family 1..1
* name.given 1..2
* gender 1..1 SU
* birthDate 1..1
* photo 0..0
* address 0..1
* telecom 2..*
* contact.name 1..1
* active ?!

Instance: CardGood
InstanceOf: CardPatient
* name.family = "Smith"
* name.given[0] = "John"
* gender = #male
* birthDate = "1980-01-01"
* telecom[0].system = #phone
* telecom[0].value = "1"
* telecom[1].system = #phone
* telecom[1].value = "2"

Instance: CardBad
InstanceOf: CardPatient
Usage: #example
* name.given[0] = "A"
* name.given[1] = "B"
* gender = #male
* telecom[0].system = #phone
* telecom[0].value = "1"
