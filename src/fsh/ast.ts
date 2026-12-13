// The part of the SUSHI parse tree (`sushiImport.importText`) the compiler reads. SUSHI
// has its own classes; only the fields used here are named.

export interface SourceInfo {
  file?: string;
  location?: { startLine?: number; startColumn?: number };
}

export interface FshCodeValue {
  code: string;
  system?: string;
  display?: string;
}

export interface Rule {
  constructorName: string;
  path: string;
  sourceInfo?: SourceInfo;
  // CardRule
  min?: number;
  max?: string;
  // FlagRule
  mustSupport?: boolean;
  summary?: boolean;
  modifier?: boolean;
  // OnlyRule
  types?: Array<{
    type: string;
    isReference?: boolean;
    isCanonical?: boolean;
    isCodeableReference?: boolean;
  }>;
  // AddElementRule (Logical, Resource): also min, max, types, definition
  short?: string;
  // BindingRule
  valueSet?: string;
  strength?: string;
  // AssignmentRule, CaretValueRule
  value?: unknown;
  exactly?: boolean;
  isInstance?: boolean;
  /** The value as written in the FSH (`39252` parses as a number). */
  rawValue?: string;
  caretPath?: string;
  // ContainsRule
  items?: Array<{ name: string; type?: string }>;
  // ObeysRule
  invariant?: string;
  // ConceptRule
  code?: string;
  display?: string;
  definition?: string;
  hierarchy?: string[];
  // ValueSet components
  inclusion?: boolean;
  from?: { system?: string; valueSets?: string[] };
  concepts?: FshCodeValue[];
  filters?: Array<{ property: string; operator: string; value: unknown }>;
}

export interface Entity {
  constructorName: string;
  name: string;
  id: string;
  parent?: string;
  title?: string;
  description?: string;
  rules: Rule[];
  sourceInfo?: SourceInfo;
  // Extension
  contexts?: Array<{ value: string; isQuoted: boolean }>;
  // Instance
  instanceOf?: string;
  usage?: string;
  // Invariant
  expression?: string;
  severity?: FshCodeValue;
}

export interface FshDoc {
  file?: string;
  aliases: Map<string, string>;
  profiles: Map<string, Entity>;
  extensions: Map<string, Entity>;
  logicals: Map<string, Entity>;
  resources: Map<string, Entity>;
  instances: Map<string, Entity>;
  valueSets: Map<string, Entity>;
  codeSystems: Map<string, Entity>;
  invariants: Map<string, Entity>;
  ruleSets: Map<string, Entity>;
}
