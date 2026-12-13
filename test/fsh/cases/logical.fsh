Logical: MyModel
Id: my-model
Title: "My model"
* name 1..1 string "Name" "The name"
* tags 0..* string "Tags" "Free tags"
* address 0..1 BackboneElement "Address" "Where"
  * city 1..1 string "City" "The city"
  * zip 0..1 string "Zip" "Postal code"
* status 1..1 code "Status" "draft | final"
* status from http://hl7.org/fhir/ValueSet/publication-status (required)
* ref 0..1 Reference(Patient) "Who" "The patient"

Resource: MyResource
Id: MyResource
Title: "My resource"
Description: "A resource of my own"
* code 1..1 CodeableConcept "Code" "The code"
* subject 0..1 Reference(Patient) "Subject" "The subject"
* note 0..* string "Note" "Notes"
