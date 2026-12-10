/** Structural and behavioral hint audit of caller-supplied MCP tool contracts. */
import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";

const annotationSchema = z.object({
  readOnlyHint: z.boolean().optional(),
  destructiveHint: z.boolean().optional(),
  idempotentHint: z.boolean().optional(),
  openWorldHint: z.boolean().optional(),
}).strict();
const toolSchema = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().max(1200).optional(),
  input_schema: z.record(z.string(), z.unknown()).optional(),
  output_schema: z.record(z.string(), z.unknown()).optional(),
  annotations: annotationSchema.optional(),
}).strict();
export const McpContractAuditSchema = z.object({ tools: z.array(toolSchema).min(1).max(40) }).strict();
type ContractTool = z.infer<typeof toolSchema>;
type ContractIssue = { tool_index: number; code: string; severity: "high" | "medium" | "low"; advice: string };
const flag = (tool_index: number, code: string, severity: ContractIssue["severity"], advice: string): ContractIssue =>
  ({tool_index, code, severity, advice});

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ?
    value as Record<string, unknown> : null;
}
function text(value: unknown): string { return typeof value === "string" ? value : ""; }
function unsafeArgLimit(prop: Record<string, unknown>): boolean {
  const maxLength = prop.maxLength;
  const validLength = typeof maxLength === "number" && Number.isInteger(maxLength) && maxLength >= 0;
  return !validLength && !Array.isArray(prop.enum) && !Object.hasOwn(prop, "const");
}

const schemaAnnotationKeywords = new Set([
  "$comment", "title", "description", "default", "examples", "deprecated", "readOnly", "writeOnly",
]);

function admitsUnboundedSensitiveText(prop: Record<string, unknown>): boolean {
  // Empty and annotation-only schemas, like true, place no constraints on string values.
  // Leave references, compositions and unfamiliar keywords to a full schema validator.
  return Object.keys(prop).every(key => schemaAnnotationKeywords.has(key)) ||
    ((prop.type === "string" || (Array.isArray(prop.type) && prop.type.includes("string"))) && unsafeArgLimit(prop));
}

function normalizedName(name: string): string {
  // Match whole words across snake_case, kebab-case, camelCase and acronym boundaries.
  return name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/([A-Z])([A-Z][a-z])/g, "$1_$2").toLowerCase();
}

function sensitiveArgumentName(name: string): boolean {
  return /(?:^|[_-])(?:command|script|code|url|shell|path)(?:$|[_-])/.test(normalizedName(name));
}

function validPropertyCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function reviewPropertyCounts(schema: Record<string, unknown> | null, ix: number,
  direction: "INPUT" | "OUTPUT", issues: ContractIssue[]): void {
  if (!schema) return;
  const min = schema.minProperties;
  const max = schema.maxProperties;
  if ((Object.hasOwn(schema,"minProperties") && !validPropertyCount(min)) ||
      (Object.hasOwn(schema,"maxProperties") && !validPropertyCount(max))) issues.push(flag(ix,
    `${direction}_PROPERTY_COUNT_MALFORMED`,"medium",
    "Declare minProperties and maxProperties as nonnegative integers."));
  if (schema.type === "object" && validPropertyCount(min) && validPropertyCount(max) && min > max)
    issues.push(flag(ix,`${direction}_PROPERTY_COUNT_CONTRADICTION`,"medium",
      "Ensure minProperties does not exceed maxProperties so an object can satisfy both bounds."));
  if (schema.type === "object" && validPropertyCount(min) && schema.additionalProperties === false) {
    const properties = object(schema.properties);
    const patterns = object(schema.patternProperties);
    if ((!Object.hasOwn(schema,"properties") || properties) &&
        (!Object.hasOwn(schema,"patternProperties") || (patterns && Object.keys(patterns).length === 0))) {
      const entries = Object.values(properties ?? {});
      // Uninspected keys may be allowed; only subtract verified false schemas from the upper bound.
      const upperBound = entries.length - entries.slice(0,35).filter(value => value === false).length;
      if (min > upperBound) issues.push(flag(ix,`${direction}_MIN_PROPERTIES_EXCEEDS_ALLOWED_KEYS`,"medium",
        "Allow enough property names to satisfy minProperties or lower the minimum for this closed object."));
    }
  }
}

function reviewRequired(schema: Record<string, unknown> | null, ix: number,
  direction: "INPUT" | "OUTPUT", issues: ContractIssue[]): boolean {
  if (!schema || !Object.hasOwn(schema,"required")) return false;
  const required = schema.required;
  let malformed = !Array.isArray(required);
  let limited = false;
  if (Array.isArray(required)) {
    if (required.length > 35) {
      limited = true;
      issues.push(flag(ix,`${direction}_REQUIRED_REVIEW_LIMIT`,"low",
        "Only the first 35 required entries were eligible for inspection; review remaining entries separately."));
    }
    const names = new Set<string>();
    for (const entry of required.slice(0,35)) {
      if (typeof entry !== "string" || names.has(entry)) { malformed = true; break; }
      names.add(entry);
    }
    // A verified prefix of distinct required names is already a lower bound on object size.
    if (!malformed && schema.type === "object" && validPropertyCount(schema.maxProperties) &&
        names.size > schema.maxProperties) issues.push(flag(ix,
      `${direction}_REQUIRED_COUNT_EXCEEDS_MAX_PROPERTIES`,"medium",
      "Allow enough properties to contain all required keys or reduce the required set."));
    // A closed object cannot contain a required key absent from both local property maps.
    // Skip nonempty pattern maps rather than evaluating caller-supplied regular expressions.
    const properties = object(schema.properties);
    const patterns = object(schema.patternProperties);
    // A required property with a false schema is impossible even in an open object.
    if (!malformed && schema.type === "object" && properties &&
        [...names].some(key => Object.hasOwn(properties,key) && properties[key] === false)) issues.push(flag(ix,
      `${direction}_REQUIRED_PROPERTY_FALSE_SCHEMA`,"medium",
      "Allow a value for each required property or remove it from required; a false property schema rejects every value."));
    if (!malformed && schema.type === "object" && schema.additionalProperties === false &&
        (!Object.hasOwn(schema,"properties") || properties) &&
        (!Object.hasOwn(schema,"patternProperties") || (patterns && Object.keys(patterns).length === 0)) &&
        [...names].some(key => !properties || !Object.hasOwn(properties,key))) issues.push(flag(ix,
      `${direction}_REQUIRED_PROPERTY_DISALLOWED`,"medium",
      "Declare required keys in the closed object's properties or allow them through an appropriate property schema."));
  }
  if (malformed) issues.push(flag(ix,`${direction}_REQUIRED_MALFORMED`,"medium",
    "Declare required properties as an array of unique strings."));
  return limited;
}

function reviewAdditionalProperties(schema: Record<string, unknown> | null, ix: number,
  direction: "INPUT" | "OUTPUT", issues: ContractIssue[]): void {
  if (!schema || !Object.hasOwn(schema,"additionalProperties")) return;
  const value = schema.additionalProperties;
  if (typeof value !== "boolean" && !object(value)) issues.push(flag(ix,
    `${direction}_ADDITIONAL_PROPERTIES_MALFORMED`,"medium",
    "Declare additionalProperties as a boolean or an object schema."));
}

function reviewPropertyNames(schema: Record<string, unknown> | null, ix: number,
  direction: "INPUT" | "OUTPUT", issues: ContractIssue[]): void {
  if (!schema || !Object.hasOwn(schema,"propertyNames")) return;
  const value = schema.propertyNames;
  if (typeof value !== "boolean" && !object(value)) {
    issues.push(flag(ix,`${direction}_PROPERTY_NAMES_MALFORMED`,"medium",
      "Declare propertyNames as a boolean or an object schema."));
    return;
  }
  if (schema.type !== "object" || value !== false) return;
  // A false name schema permits only the empty object, without evaluating patterns.
  const required = Array.isArray(schema.required) ? schema.required.slice(0,35) : [];
  const hasRequired = required.length > 0 && required.every(key => typeof key === "string") &&
    new Set(required).size === required.length;
  if (hasRequired || (validPropertyCount(schema.minProperties) && schema.minProperties > 0))
    issues.push(flag(ix,`${direction}_PROPERTY_NAMES_CONTRADICTION`,"medium",
      "Allow property names or remove requirements for a nonempty object; a false propertyNames schema rejects every name."));
}

function reviewDependentRequired(schema: Record<string, unknown> | null, ix: number,
  direction: "INPUT" | "OUTPUT", issues: ContractIssue[]): {limited: boolean; mandatoryNames: Set<string>} {
  const required = Array.isArray(schema?.required) ? schema.required.slice(0,35) : [];
  const validRequired = required.every(key => typeof key === "string") && new Set(required).size === required.length;
  const requiredNames = new Set<string>(validRequired ? required : []);
  if (!schema || !Object.hasOwn(schema,"dependentRequired")) return {limited:false, mandatoryNames:requiredNames};
  const dependencies = object(schema.dependentRequired);
  if (!dependencies) {
    issues.push(flag(ix,`${direction}_DEPENDENT_REQUIRED_NOT_OBJECT`,"medium",
      "Declare dependentRequired as an object mapping property names to arrays of unique strings."));
    return {limited:false, mandatoryNames:requiredNames};
  }
  const entries = Object.entries(dependencies);
  let limited = entries.length > 35;
  let malformed = false;
  const mandatoryNames = new Set(requiredNames);
  const inspectedDependencies = new Map<string,string[]>();
  for (const [trigger,value] of entries.slice(0,35)) {
    if (!Array.isArray(value)) { malformed = true; continue; }
    if (value.length > 35) limited = true;
    const names = value.slice(0,35);
    if (!names.every(key => typeof key === "string") || new Set(names).size !== names.length) {
      malformed = true; continue;
    }
    inspectedDependencies.set(trigger,names);
  }
  // Expand only from mandatory names. Set iteration visits newly added names once,
  // so cycles terminate and uninspected edges cannot inflate the lower bound.
  for (const trigger of mandatoryNames)
    for (const name of inspectedDependencies.get(trigger) ?? []) mandatoryNames.add(name);
  if (limited) issues.push(flag(ix,`${direction}_DEPENDENT_REQUIRED_REVIEW_LIMIT`,"low",
    "Only the first 35 dependency lists and first 35 entries per list were eligible for inspection."));
  if (malformed) issues.push(flag(ix,`${direction}_DEPENDENT_REQUIRED_LIST_MALFORMED`,"medium",
    "Declare each dependentRequired value as an array of unique strings."));
  if (!malformed && schema.type === "object" && validPropertyCount(schema.maxProperties) &&
      requiredNames.size <= schema.maxProperties && mandatoryNames.size > schema.maxProperties)
    issues.push(flag(ix,`${direction}_DEPENDENT_REQUIRED_EXCEEDS_MAX_PROPERTIES`,"medium",
      "Allow enough properties to contain mandatory keys and their inspected transitive dependencies or revise the dependencies."));
  if (!malformed && schema.type === "object") {
    const derivedNames = [...mandatoryNames].filter(name => !requiredNames.has(name));
    const properties = object(schema.properties);
    const patterns = object(schema.patternProperties);
    if (properties && derivedNames.some(name => Object.hasOwn(properties,name) && properties[name] === false))
      issues.push(flag(ix,`${direction}_DEPENDENT_REQUIRED_PROPERTY_FALSE_SCHEMA`,"medium",
        "Allow a value for each mandatory dependent property or revise the dependency; a false schema rejects every value."));
    // Nonempty or malformed pattern maps preclude a deterministic closed-key finding.
    if (schema.additionalProperties === false &&
        (!Object.hasOwn(schema,"properties") || properties) &&
        (!Object.hasOwn(schema,"patternProperties") || (patterns && Object.keys(patterns).length === 0)) &&
        derivedNames.some(name => !properties || !Object.hasOwn(properties,name)))
      issues.push(flag(ix,`${direction}_DEPENDENT_REQUIRED_PROPERTY_DISALLOWED`,"medium",
        "Declare mandatory dependent keys in the closed object's properties or revise the dependencies."));
  }
  return {limited, mandatoryNames:malformed ? requiredNames : mandatoryNames};
}

function reviewDependentSchemas(schema: Record<string, unknown> | null, ix: number,
  direction: "INPUT" | "OUTPUT", issues: ContractIssue[], mandatoryNames: Set<string>): boolean {
  if (!schema || !Object.hasOwn(schema,"dependentSchemas")) return false;
  const dependencies = object(schema.dependentSchemas);
  if (!dependencies) {
    issues.push(flag(ix,`${direction}_DEPENDENT_SCHEMAS_NOT_OBJECT`,"medium",
      "Declare dependentSchemas as an object mapping property names to schemas."));
    return false;
  }
  const entries = Object.entries(dependencies);
  const limited = entries.length > 35;
  const inspected = entries.slice(0,35);
  if (limited) issues.push(flag(ix,`${direction}_DEPENDENT_SCHEMAS_REVIEW_LIMIT`,"low",
    "Only the first 35 dependent schemas were eligible for inspection."));
  if (inspected.some(([,value]) => typeof value !== "boolean" && !object(value)))
    issues.push(flag(ix,`${direction}_DEPENDENT_SCHEMAS_SCHEMA_MALFORMED`,"medium",
      "Supply an object or boolean schema for each dependentSchemas entry."));
  // Only an unavoidable trigger with a literal false schema proves impossibility.
  // Do not evaluate nested schemas or caller-supplied regular expressions.
  if (schema.type === "object" && inspected.some(([name,value]) => value === false && mandatoryNames.has(name)))
    issues.push(flag(ix,`${direction}_DEPENDENT_SCHEMAS_MANDATORY_FALSE_SCHEMA`,"medium",
      "Allow an object when a mandatory property is present or remove the impossible dependency."));
  return limited;
}

function reviewComposition(schema: Record<string, unknown> | null, ix: number,
  direction: "INPUT" | "OUTPUT", issues: ContractIssue[]): boolean {
  if (!schema) return false;
  let limited = false;
  for (const keyword of ["allOf", "anyOf", "oneOf"] as const) {
    if (!Object.hasOwn(schema,keyword)) continue;
    const value = schema[keyword];
    const code = `${direction}_${keyword.toUpperCase()}`;
    if (!Array.isArray(value) || value.length === 0) {
      issues.push(flag(ix,`${code}_MALFORMED`,"medium",
        `Declare ${keyword} as a nonempty array of object or boolean schemas.`));
      continue;
    }
    const inspected = value.slice(0,35);
    const capped = value.length > inspected.length;
    if (capped) {
      limited = true;
      issues.push(flag(ix,`${code}_REVIEW_LIMIT`,"low",
        `Only the first 35 ${keyword} schemas were eligible for inspection.`));
    }
    if (inspected.some(entry => typeof entry !== "boolean" && !object(entry))) {
      issues.push(flag(ix,`${code}_MALFORMED`,"medium",
        `Declare ${keyword} as a nonempty array of object or boolean schemas.`));
      continue;
    }
    // Literal boolean schemas provide proofs without evaluating nested schemas.
    const allFalse = !capped && inspected.every(entry => entry === false);
    const impossible = keyword === "allOf" ? inspected.includes(false) :
      keyword === "anyOf" ? allFalse : allFalse || inspected.filter(entry => entry === true).length > 1;
    if (impossible) issues.push(flag(ix,`${code}_CONTRADICTION`,"medium",
      `Revise ${keyword} so at least one instance can satisfy its composition of boolean schemas.`));
  }
  if (Object.hasOwn(schema,"not")) {
    const value = schema.not;
    if (typeof value !== "boolean" && !object(value)) issues.push(flag(ix,
      `${direction}_NOT_MALFORMED`,"medium","Declare not as an object or boolean schema."));
    else if (value === true) issues.push(flag(ix,`${direction}_NOT_CONTRADICTION`,"medium",
      "Remove or narrow the true negated schema; it rejects every instance."));
  }
  let malformedConditional = false;
  for (const keyword of ["if", "then", "else"] as const) {
    if (!Object.hasOwn(schema,keyword)) continue;
    const value = schema[keyword];
    if (typeof value !== "boolean" && !object(value)) {
      malformedConditional = true;
      issues.push(flag(ix,`${direction}_${keyword.toUpperCase()}_MALFORMED`,"medium",
        `Declare ${keyword} as an object or boolean schema.`));
    }
  }
  // Without if, then and else have no effect. Only literal false branches
  // prove rejection without evaluating the condition or nested schemas.
  if (!malformedConditional && Object.hasOwn(schema,"if") &&
      ((schema.if === true && schema.then === false) ||
       (schema.if === false && schema.else === false) ||
       (schema.then === false && schema.else === false)))
    issues.push(flag(ix,`${direction}_CONDITIONAL_CONTRADICTION`,"medium",
      "Allow an instance through at least one reachable conditional branch."));
  return limited;
}

function reviewLiteralConstraints(schema: Record<string, unknown> | null, ix: number,
  direction: "INPUT" | "OUTPUT", issues: ContractIssue[]): boolean {
  if (!schema) return false;
  let limited = false;
  // A verified prefix of required names is sufficient to prove a literal cannot
  // satisfy the schema. Do not infer success from that prefix or inspect nested values.
  const required = Array.isArray(schema.required) ? schema.required.slice(0,35) : [];
  const requiredNames = schema.type === "object" && required.every(name => typeof name === "string") &&
    new Set(required).size === required.length ? required : [];
  const satisfiesRequired = (value: unknown): boolean => {
    const candidate = object(value);
    return candidate !== null && requiredNames.every(name => Object.hasOwn(candidate,name));
  };
  const min = schema.minProperties;
  const max = schema.maxProperties;
  const hasPropertyBounds = schema.type === "object" &&
    (validPropertyCount(min) || validPropertyCount(max)) &&
    !(validPropertyCount(min) && validPropertyCount(max) && min > max) &&
    !(validPropertyCount(max) && requiredNames.length > max);
  const satisfiesPropertyBounds = (value: unknown): boolean => {
    const candidate = object(value);
    if (!candidate || !satisfiesRequired(candidate)) return false;
    // Count only own top-level keys; nested values and inherited names are irrelevant.
    const count = Object.keys(candidate).length;
    return (!validPropertyCount(min) || count >= min) &&
      (!validPropertyCount(max) || count <= max);
  };
  const properties = object(schema.properties);
  const patterns = object(schema.patternProperties);
  const closed = schema.additionalProperties === false &&
    (!Object.hasOwn(schema,"properties") || properties !== null) &&
    (!Object.hasOwn(schema,"patternProperties") || (patterns !== null && Object.keys(patterns).length === 0));
  const hasKeyRestrictions = schema.type === "object" &&
    (closed || properties !== null || schema.propertyNames === false);
  let literalKeysLimited = false;
  const satisfiesPropertyKeys = (value: unknown): boolean => {
    const candidate = object(value);
    if (!candidate || !satisfiesRequired(candidate) ||
        (hasPropertyBounds && !satisfiesPropertyBounds(candidate))) return false;
    const keys = Object.keys(candidate);
    if (schema.propertyNames === false && keys.length > 0) return false;
    if (!closed && !properties) return true;
    if (keys.length > 35) literalKeysLimited = true;
    // A forbidden own key proves this candidate impossible; never evaluate regexes
    // or infer a violation from uninspected keys.
    return !keys.slice(0,35).some(key => {
      if (properties && Object.hasOwn(properties,key)) return properties[key] === false;
      return closed;
    });
  };
  if (Object.hasOwn(schema,"enum")) {
    const values = schema.enum;
    if (!Array.isArray(values)) issues.push(flag(ix,`${direction}_ENUM_MALFORMED`,"medium",
      "Declare enum as an array of allowed instance values."));
    else {
      const inspected = values.slice(0,35);
      limited = values.length > inspected.length;
      if (limited) issues.push(flag(ix,`${direction}_ENUM_REVIEW_LIMIT`,"low",
        "Only the first 35 enum values were eligible for inspection."));
      // An uninspected value may be an object; do not infer impossibility from a prefix.
      if (!limited && (inspected.length === 0 ||
          (schema.type === "object" && !inspected.some(value => object(value)))))
        issues.push(flag(ix,`${direction}_ENUM_CONTRADICTION`,"medium",
          "Supply at least one enum value compatible with the declared instance type."));
      else if (!limited && requiredNames.length > 0 && !inspected.some(satisfiesRequired))
        issues.push(flag(ix,`${direction}_ENUM_REQUIRED_CONTRADICTION`,"medium",
          "Supply at least one enum object containing every required key or revise the required set."));
      else if (!limited && hasPropertyBounds && !inspected.some(satisfiesPropertyBounds))
        issues.push(flag(ix,`${direction}_ENUM_PROPERTY_COUNT_CONTRADICTION`,"medium",
          "Supply at least one enum object satisfying both required keys and property-count bounds or revise the constraints."));
      else if (!limited && hasKeyRestrictions && !inspected.some(satisfiesPropertyKeys))
        issues.push(flag(ix,`${direction}_ENUM_PROPERTY_KEY_CONTRADICTION`,"medium",
          "Supply at least one enum object satisfying required keys, property-count bounds and property-name restrictions or revise the constraints."));
    }
  }
  if (schema.type === "object" && Object.hasOwn(schema,"const") && !object(schema.const))
    issues.push(flag(ix,`${direction}_CONST_TYPE_CONTRADICTION`,"medium",
      "Declare an object constant or revise the instance type; a non-object constant cannot satisfy an object schema."));
  else if (requiredNames.length > 0 && Object.hasOwn(schema,"const") && !satisfiesRequired(schema.const))
    issues.push(flag(ix,`${direction}_CONST_REQUIRED_CONTRADICTION`,"medium",
      "Include every required key in the object constant or revise the required set."));
  else if (hasPropertyBounds && Object.hasOwn(schema,"const") && !satisfiesPropertyBounds(schema.const))
    issues.push(flag(ix,`${direction}_CONST_PROPERTY_COUNT_CONTRADICTION`,"medium",
      "Supply an object constant satisfying minProperties and maxProperties or revise the bounds."));
  else if (hasKeyRestrictions && Object.hasOwn(schema,"const") && !satisfiesPropertyKeys(schema.const))
    issues.push(flag(ix,`${direction}_CONST_PROPERTY_KEY_CONTRADICTION`,"medium",
      "Remove disallowed keys from the object constant or revise the property-name restrictions."));
  if (literalKeysLimited) issues.push(flag(ix,`${direction}_LITERAL_KEY_REVIEW_LIMIT`,"low",
    "Only the first 35 own keys per eligible literal object were inspected for property-name restrictions."));
  return limited || literalKeysLimited;
}

function reviewPatternProperties(schema: Record<string, unknown> | null, ix: number,
  direction: "INPUT" | "OUTPUT", issues: ContractIssue[]): boolean {
  if (!schema || !Object.hasOwn(schema,"patternProperties")) return false;
  const patterns = object(schema.patternProperties);
  if (!patterns) {
    issues.push(flag(ix,`${direction}_PATTERN_PROPERTIES_NOT_OBJECT`,"medium",
      "Supply an object mapping property patterns to schemas."));
    return false;
  }
  // Inspect schema values only; never compile or execute caller-supplied patterns.
  const entries = Object.values(patterns);
  const limited = entries.length > 35;
  if (limited) issues.push(flag(ix,`${direction}_PATTERN_PROPERTY_REVIEW_LIMIT`,"low",
    "Only the first 35 top-level pattern property schemas were eligible for inspection."));
  if (entries.slice(0,35).some(value => !object(value) && typeof value !== "boolean")) issues.push(flag(ix,
    `${direction}_PATTERN_PROPERTY_SCHEMA_MALFORMED`,"medium",
    "Supply an object or boolean schema for each declared property pattern."));
  return limited;
}

export function reviewMcpToolContracts(tools: ContractTool[]) {
  const issues: ContractIssue[] = [];
  const seenNames = new Map<string, number>();
  let schemaCoverageLimited = false;
  for (let i = 0; i < tools.length; i++) {
    const item = tools[i]; const ix = i + 1;
    const firstIndex = seenNames.get(item.name);
    if (firstIndex !== undefined) issues.push(flag(ix,"DUPLICATE_TOOL_NAME","medium",
      `The same tool name was supplied at position ${firstIndex}; confirm unique names within each server inventory.`));
    else seenNames.set(item.name, ix);
    const name = normalizedName(item.name);
    const description = item.description ?? "";
    const destructive = /(?:^|[_-])(delete|remove|purge|drop)(?:$|[_-])/.test(name);
    const hasWrites = destructive || /(?:^|[_-])(write|edit|execute|run|send|deploy|publish|merge|push|update|create)(?:$|[_-])/.test(name);
    if (description.trim().length < 25) issues.push(flag(ix,"UNDERSPECIFIED_TOOL_DESCRIPTION","medium",
      "Describe observable behavior, side effects and trust boundary in the tool contract."));
    if (!item.annotations) issues.push(flag(ix,"MISSING_BEHAVIOR_ANNOTATIONS","low",
      "Declare accurate read-only and destructive hints for client decision-making."));
    if (hasWrites && item.annotations?.readOnlyHint === true) issues.push(flag(ix,"READONLY_BEHAVIOR_CONTRADICTION","high",
      "Reconcile mutation-like tool name with its readOnlyHint before advertising the tool."));
    if (destructive && item.annotations?.destructiveHint === false) issues.push(flag(ix,"DESTRUCTIVE_BEHAVIOR_CONTRADICTION","high",
      "Review whether the tool may delete resources and correct descriptive safety hints."));
    if (!item.output_schema) issues.push(flag(ix,"OUTPUT_SCHEMA_ABSENT","low",
      "Consider a bounded structured result contract for reliable agent consumption."));
    else {
      const schema = object(item.output_schema);
      if (schema?.type !== "object") issues.push(flag(ix,"UNUSUAL_OUTPUT_SCHEMA","medium",
        "Check whether the declared structured result schema is a well-scoped object."));
      if (reviewRequired(schema,ix,"OUTPUT",issues)) schemaCoverageLimited = true;
      reviewPropertyCounts(schema,ix,"OUTPUT",issues);
      reviewAdditionalProperties(schema,ix,"OUTPUT",issues);
      reviewPropertyNames(schema,ix,"OUTPUT",issues);
      const dependencies = reviewDependentRequired(schema,ix,"OUTPUT",issues);
      if (dependencies.limited) schemaCoverageLimited = true;
      if (reviewDependentSchemas(schema,ix,"OUTPUT",issues,dependencies.mandatoryNames)) schemaCoverageLimited = true;
      if (reviewComposition(schema,ix,"OUTPUT",issues)) schemaCoverageLimited = true;
      if (reviewLiteralConstraints(schema,ix,"OUTPUT",issues)) schemaCoverageLimited = true;
      if (reviewPatternProperties(schema,ix,"OUTPUT",issues)) schemaCoverageLimited = true;
      const properties = object(schema?.properties);
      if (schema && Object.hasOwn(schema,"properties") && !properties) issues.push(flag(ix,
        "OUTPUT_PROPERTIES_NOT_OBJECT","medium","Supply an object mapping result property names to schemas."));
      const entries = Object.values(properties ?? {});
      if (entries.length > 35) {
        schemaCoverageLimited = true;
        issues.push(flag(ix,"OUTPUT_PROPERTY_REVIEW_LIMIT","low",
          "Only the first 35 top-level output properties were eligible for inspection; review remaining properties separately."));
      }
      if (entries.slice(0,35).some(value => !object(value) && typeof value !== "boolean")) issues.push(flag(ix,
        "OUTPUT_PROPERTY_SCHEMA_MALFORMED","medium","Supply an object or boolean schema for each declared output property."));
    }
    if (!item.input_schema) issues.push(flag(ix,"INPUT_SCHEMA_ABSENT","low",
      "Supply the declared input schema; argument constraints cannot be reviewed without it."));
    else {
      const schema = object(item.input_schema);
      if (schema?.type !== "object") issues.push(flag(ix,"UNUSUAL_INPUT_SCHEMA","medium",
        "Check whether the declared input schema is a well-scoped object."));
      if (reviewRequired(schema,ix,"INPUT",issues)) schemaCoverageLimited = true;
      reviewPropertyCounts(schema,ix,"INPUT",issues);
      reviewAdditionalProperties(schema,ix,"INPUT",issues);
      reviewPropertyNames(schema,ix,"INPUT",issues);
      const dependencies = reviewDependentRequired(schema,ix,"INPUT",issues);
      if (dependencies.limited) schemaCoverageLimited = true;
      if (reviewDependentSchemas(schema,ix,"INPUT",issues,dependencies.mandatoryNames)) schemaCoverageLimited = true;
      if (reviewComposition(schema,ix,"INPUT",issues)) schemaCoverageLimited = true;
      if (reviewLiteralConstraints(schema,ix,"INPUT",issues)) schemaCoverageLimited = true;
      if (reviewPatternProperties(schema,ix,"INPUT",issues)) schemaCoverageLimited = true;
      const properties = object(schema?.properties);
      if (schema && Object.hasOwn(schema,"properties") && !properties) issues.push(flag(ix,
        "INPUT_PROPERTIES_NOT_OBJECT","medium","Supply an object mapping property names to schemas before reviewing argument constraints."));
      const entries = Object.entries(properties ?? {});
      if (entries.length > 35) {
        schemaCoverageLimited = true;
        issues.push(flag(ix,"INPUT_PROPERTY_REVIEW_LIMIT","low",
          "Only the first 35 top-level properties were eligible for inspection; review remaining properties separately."));
      }
      let malformedPropertyFound = false;
      let unboundedArgumentFound = false;
      for (const [key,value] of entries.slice(0, 35)) {
        const p = object(value);
        if (!malformedPropertyFound && !p && typeof value !== "boolean") {
          malformedPropertyFound = true;
          issues.push(flag(ix,"INPUT_PROPERTY_SCHEMA_MALFORMED","medium",
            "Supply an object or boolean schema for each declared input property."));
        }
        if (!unboundedArgumentFound && sensitiveArgumentName(key) &&
            (value === true || (p && admitsUnboundedSensitiveText(p)))) {
          unboundedArgumentFound = true;
          issues.push(flag(ix,"UNBOUNDED_SENSITIVE_ARGUMENT","medium",
            "Constrain sensitive text arguments and validate access scope before execution."));
        }
      }
    }
    if (/\b(read[- ]only|does not mutate)\b/i.test(description) && hasWrites) issues.push(flag(ix,
      "DESCRIPTION_NAME_MISMATCH","low","Confirm actual side effects; natural-language descriptions are not enforcement."));
  }
  const findingsLimited = issues.length > 80;
  if (findingsLimited) {
    const severityRank = {high:0,medium:1,low:2};
    // Keep input order within each severity while retaining the most important hints.
    issues.sort((a,b)=>severityRank[a.severity]-severityRank[b.severity]);
  }
  return {
    status: issues.length ? "CONTRACT_REVIEW_HINTS" : "NO_DETERMINISTIC_SIGNALS",
    issues: issues.slice(0, 80),
    truncated: schemaCoverageLimited || findingsLimited,
    reviewed_tools: tools.length,
    independently_verified: false,
    warning: "Caller-supplied schemas were inspected without executing tools, validating server behavior or verifying annotations. These are heuristics, not vulnerabilities. Property patterns and nested composition schemas are not evaluated. A truncated result indicates limited property, required-entry, dependency, composition or enum coverage or omitted findings; capped findings prioritize higher severity.",
  };
}

export const McpContractOutputSchema=z.object({
  status:z.enum(["CONTRACT_REVIEW_HINTS","NO_DETERMINISTIC_SIGNALS"]),
  issues:z.array(z.object({tool_index:z.number().int(),code:z.string(),severity:z.enum(["high","medium","low"]),advice:z.string()}).strict()),
  truncated:z.boolean(),reviewed_tools:z.number().int(),independently_verified:z.literal(false),warning:z.string(),
}).strict();

export function registerMcpContractAuditTool(server: McpServer): void {
  server.registerTool("review_mcp_tool_contracts",{
    title:"Review supplied MCP contracts",
    description:"Read-only bounded design audit of MCP tool descriptions, input/output schemas and annotations. Not a protocol validator, vulnerability scanner or permission grant.",
    inputSchema:McpContractAuditSchema.shape,
    outputSchema:McpContractOutputSchema.shape,
    annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false},
  },async ({tools})=>{
    const output=reviewMcpToolContracts(tools);
    return {structuredContent:output,content:[{type:"text",text:JSON.stringify(output)}]};
  });
}
