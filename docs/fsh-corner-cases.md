# FSH → FHIRSchema напрямую: спорные случаи

Рабочий список для обсуждения (FHIR-78, ветка `fsh-direct`). Эталон — то, что выходит у
SUSHI + `translate()`. У каждого случая: FSH, что получается в схеме (YAML), что
предлагаю, вопрос.

## 1. Кардинальность среза поднимает кардинальность массива

SUSHI поднимает `component.min` до суммы `min` срезов.

```fsh
Profile: BP
Parent: Observation
* component ^slicing.discriminator.type = #pattern
* component ^slicing.discriminator.path = "code"
* component ^slicing.rules = #open
* component contains systolic 1..1 and diastolic 1..1
```

```yaml
required: [component]          # из-за срезов, сам component не трогали
elements:
  component:
    slicing:
      discriminator: [{type: pattern, path: code}]
      rules: open
      min: 2                   # сумма min срезов
      slices:
        systolic:  {min: 1, max: 1, match: {...}, schema: {...}}
        diastolic: {min: 1, max: 1, match: {...}, schema: {...}}
```

**Предлагаю:** так же — сумма `min` срезов в `slicing.min`, `min ≥ 1` → `required`.
**Вопрос:** нужен ли `required` от среза, если валидатор и так проверяет `slices[x].min`?

## 2. Неявные правила расширения

SUSHI сам дописывает: `extension 0..0` у простого расширения, `value[x] 0..0` у
составного, `url` fixed, контекст `Element`, слайсинг `extension` по `url`.

```fsh
Extension: FavoriteColor
Id: favorite-color
* value[x] only code
* valueCode from MyColorVS (required)
```

```yaml
url: http://example.org/StructureDefinition/favorite-color
type: Extension
class: extension
context: [{type: element, expression: Element}]   # не писали — по умолчанию
excluded: [extension]                             # не писали — вывод из value[x]
elements:
  url: {fixed: {type: uri, value: http://example.org/StructureDefinition/favorite-color}}
  value: {choices: [valueCode]}
  valueCode:
    type: code
    choiceOf: value
    binding: {strength: required, valueSet: http://example.org/ValueSet/my-color-vs}
```

Составное:

```fsh
Extension: Nationality
* extension contains code 1..1 and period 0..1
* extension[code].value[x] only CodeableConcept
```

```yaml
excluded: [value]               # не писали — вывод из extension contains
extensions:
  code:   {min: 1, max: 1, excluded: [extension], required: [value]}
  period: {max: 1}
elements:
  extension:
    slicing:
      slices:
        code:
          min: 1
          max: 1
          schema:
            elements:
              url: {fixed: {type: uri, value: code}}
              value: {choices: [valueCodeableConcept]}
```

**Предлагаю:** все эти выводы делать в компиляторе явно — это смысл FSH, а не SD.
**Вопрос:** контекст `Element` по умолчанию — писать в схему или оставлять пустым?

## 3. Неявные значения в Instance

SUSHI дописывает в экземпляр fixed/pattern из профиля (`setImpliedPropertiesOnInstance`).

```fsh
Profile: FinalObs
Parent: Observation
* status = #final

Instance: NoStatus
InstanceOf: FinalObs
* code = $loinc#8302-2
```

```yaml
# что выдаёт SUSHI — status появился сам
resourceType: Observation
id: NoStatus
meta: {profile: [http://example.org/StructureDefinition/FinalObs]}
status: final                  # автор не писал
code: {coding: [{system: http://loinc.org, code: 8302-2}]}
```

Без дописывания тот же экземпляр невалиден: `status` обязателен в Observation.
**Предлагаю:** по умолчанию как SUSHI (так же, как соберётся IG), опция `implied: false` —
проверять ровно то, что написано.
**Вопрос:** что по умолчанию?

## 4. Проверки профиля против родителя

SUSHI ругается на противоречия с родителем. Без snapshot они пропадают.

```fsh
Profile: Broken
Parent: Observation
* interpretation 0..0
* interpretation 1..1          # уже запрещено выше
* subject only Reference(Medication)   # в Observation.subject нет Medication
* foo 1..1                     # такого пути нет
```

```yaml
# что даст компилятор без проверок
required: [interpretation, foo]
excluded: [interpretation]
elements:
  subject: {type: Reference, refers: [{profile: http://hl7.org/fhir/StructureDefinition/Medication}]}
  foo: {}
```

**Сделано (по ревью cgnq):** как в SUSHI, это ошибки компиляции (`result.errors`, `valid:
false`), с текстом сообщений SUSHI:

- путь не существует — `The element or path you referenced does not exist: foo`
  (в том числе для `0..0`);
- `min > max` — `The min must be <= max, but min 2 is > max 1.`;
- кардинальность не помещается в родителя или в предыдущее правило этого профиля —
  `Cannot constrain cardinality to 0..*, as it does not fit within the original 0..1
  cardinality.`;
- `only` с неизвестным именем — `No definition for the type "X" could be found.`;
- `only` с типом, которого нет среди типов элемента (профиль или наследник типа годится), и
  `Reference(X)`, где X не подходит под цели ссылки родителя — `The type "…" does not match
  any of the allowed types: …`.

Правило, не прошедшее проверку, в схему не попадает. Профиль, ссылающийся сам на себя
(`hasMember only Reference(ThisProfile)`), проверяется по цепочке Parent, без компиляции.

## 5. Имена вместо url

В AST имена не разрешены; алиасы (`$loinc`) — уже разрешены.

```fsh
Profile: MyObs
Parent: Observation
* subject only Reference(MyPatient)
* code from MyColorVS
* extension contains FavoriteColor named color 0..1

Instance: O
InstanceOf: MyObs
* code = MyColorCS#red
```

```yaml
# MyObs
base: http://hl7.org/fhir/StructureDefinition/Observation
elements:
  subject: {type: Reference, refers: [{profile: http://example.org/StructureDefinition/my-patient}]}
  code: {binding: {strength: required, valueSet: http://example.org/ValueSet/my-color-vs}}
extensions:
  color: {url: http://example.org/StructureDefinition/favorite-color, max: 1}
# Instance O
code: {coding: [{system: http://example.org/CodeSystem/my-color-cs, code: red}]}
```

**Предлагаю:** таблица «имя / id → url» по всем сущностям FSH и пакетам. Не нашли —
ошибка с файлом и строкой, не тихий пропуск.

## 6. `value[x] only …` и путь `valueQuantity.…`

```fsh
Profile: Num
Parent: Observation
* value[x] only Quantity or string
* valueQuantity.system = "http://unitsofmeasure.org" (exactly)
```

```yaml
elements:
  value:
    choices: [valueQuantity, valueString]
    slicing: {discriminator: [{type: type, path: $this}], ordered: false, rules: open}
  valueQuantity:
    type: Quantity
    choiceOf: value
    max: 1
    elements:
      system: {fixed: {type: uri, value: http://unitsofmeasure.org}}
  valueString: {type: string, choiceOf: value}
```

**Предлагаю:** `only` → `choices`; путь `valueX` → элемент `valueX` с `choiceOf`.
**Вопрос:** `slicing` по типу у choice — нужен в схеме, или хватает `choices`?

## 7. pattern / fixed и форма значения

Форма значения зависит от типа элемента — тип берём из базовой схемы.

```fsh
* code = $loinc#8302-2 "Body height"          // CodeableConcept
* status = #final                             // code
* valueQuantity = 5 'mg'                      // Quantity
* identifier.system = "http://mrn" (exactly)  // uri, fixed
```

```yaml
code:
  pattern: {type: CodeableConcept, value: {coding: [{system: http://loinc.org, code: 8302-2, display: Body height}]}}
status:
  pattern: {type: code, value: final}
valueQuantity:
  pattern: {type: Quantity, value: {value: 5, code: mg, system: http://unitsofmeasure.org}}
identifier:
  elements:
    system: {fixed: {type: uri, value: http://mrn}}
```

**Предлагаю:** `=` → `pattern`, `(exactly)` → `fixed`, код на `Coding` / `CodeableConcept` /
`code` / `Quantity` — каждый в своей форме.

## 8. Срезы и `match`

`match` строит `translate()` из pattern/fixed по дискриминатору.

```fsh
* category ^slicing.discriminator.type = #pattern
* category ^slicing.discriminator.path = "$this"
* category ^slicing.rules = #open
* category contains vs 1..1
* category[vs] = http://terminology.hl7.org/CodeSystem/observation-category#vital-signs
```

```yaml
required: [category]
elements:
  category:
    slicing:
      discriminator: [{type: pattern, path: $this}]
      rules: open
      min: 1
      slices:
        vs:
          min: 1
          max: 1
          match: {coding: [{system: http://terminology.hl7.org/CodeSystem/observation-category, code: vital-signs}]}
          schema:
            type: CodeableConcept
            pattern: {type: CodeableConcept, value: {coding: [{system: ..., code: vital-signs}]}}
```

Без дискриминатора:

```fsh
* identifier contains mrn 1..1    // ^slicing не задан
```

**Предлагаю:** `match` строить тем же `buildSliceMatch` из конвертера.
**Вопрос:** срез без дискриминатора — ошибка компиляции или «неразличимый срез» в схеме?

## 9. RuleSet с параметрами

```fsh
RuleSet: MS(path)
* {path} MS
* {path} 1..1

Profile: P
Parent: Patient
* insert MS(birthDate)
* insert MS(gender)
```

```yaml
required: [birthDate, gender]
elements:
  birthDate: {mustSupport: true}
  gender:    {mustSupport: true}
```

Раскрывает SUSHI (`applyInsertRules`, глубокий импорт `fsh-sushi/dist/fhirtypes/common.js`),
в bun работает.
**Вопрос:** зависеть от внутреннего модуля SUSHI нормально, или раскрывать самим?

## 10. Caret-правила (`^`)

```fsh
* ^status = #active                      // метаданные
* name ^short = "Имя"                    // документация
* identifier ^slicing.rules = #closed    // смысл
* ^context[+].type = #element            // смысл (у расширения)
* ^context[=].expression = "Patient"
```

```yaml
context: [{type: element, expression: Patient}]
elements:
  name: {short: Имя}
  identifier: {slicing: {rules: closed}}
# status: active — не пишем
```

**Предлагаю:** читать `slicing`, `context`, `short`, `binding`, `type.targetProfile`;
остальное — игнорировать (или в `fhir` в режиме `all`).

## 11. Инкрементальность

Парсинг FSH (ANTLR) кэшируется по файлу и содержимому: mCODE 2.5 с → 50 мс.

```fsh
// a.fsh
Profile: Base
Parent: Patient
* name 1..*

// b.fsh
Profile: Child
Parent: Base
* gender 1..1
```

```yaml
# кэш схем
Base:  {hash: sha(rules(Base)),               schema: ...}
Child: {hash: sha(rules(Child) + hash(Base)), schema: ...}
# правка a.fsh → пересчитать Base и Child; правка b.fsh → только Child
```

**Предлагаю:** ключ = хэш правил после `insert` + хэш родителя и тех, на кого ссылается.

## 12. Пакеты-зависимости

```yaml
# sushi-config / опции
dependencies:
  hl7.fhir.us.core: 6.1.0
# что тянет us.core 6.1.0 (package.json)
hl7.fhir.r4.core: 4.0.1
hl7.terminology.r4: 5.0.0
hl7.fhir.uv.extensions.r4: 1.0.0
hl7.fhir.uv.bulkdata: 2.0.0
hl7.fhir.uv.smart-app-launch: 2.1.0
us.nlm.vsac: 0.11.0
hl7.fhir.uv.sdc: 3.0.0
us.cdc.phinvads: 0.12.0
ihe.formatcode.fhir: 1.1.0
# SUSHI сам добавляет tools / terminology / extensions с версией latest
```

**Предлагаю:** версии фиксировать; пакеты грузить через кэш схем fhirschema (по хэшу
файла); ошибку загрузки — наружу, не глотать.
**Вопрос:** общий кэш пакетов с FHIR-79 (`fetchMissing`) — ждать его или делать свой?

## Сверка компилятора с SUSHI

Компилятор: `src/fsh/parse.ts` (только парсер SUSHI, RuleSet'ы вставлены, разбор файла
кэшируется по тексту) → `src/fsh/compile.ts` `compileFsh(docs, { canonical, resolve })` →
FHIRSchema, ValueSet/CodeSystem, ресурсы Instance. Snapshot не строится.

Тесты: `test/fsh/cases/*.fsh` (7 случаев: кардинальность, типы, срезы, расширения, RuleSet,
терминология, Instance), эталон SUSHI — `test/fsh/expected/*.json`
(`bun test/fsh/make-expected.ts`), сверка — `test/unit/fsh-compile.test.ts`: те же схемы,
те же ресурсы, те же вердикты. Сейчас совпадает всё.

mCODE (57 файлов FSH, us.core 6.1.0 + genomics-reporting 2.0.0), 192 Instance:

| | |
|---|---|
| вердикт совпал | 189 из 192 |
| ресурс совпал байт в байт | 181 из 192 |
| схема совпала (без doc-полей) | 15 из 53 |
| разбор FSH холодный / горячий | ~1.2 с / ~0.1 с |
| компиляция | ~0.1 с |

Открытое:
- `component.code = LNC#48018-6` перед `component[gene-studied]`: SUSHI кладёт значение в
  элемент среза, который подходит по коду; у нас — отдельный элемент (2 вердикта).
- `us-core-diagnosticreport-lab-jenny-m`: SUSHI → fs1007 на `result.3.reference`, у нас
  valid; причина не найдена.
- Расхождения схем, не меняющие вердиктов: `typeMustSupport`, пробелы в многострочных
  `expression`, повтор `value.choices` в схеме среза, `binding.additional`, заголовок
  slicing у `extension`, mustSupport на варианте выбора.
