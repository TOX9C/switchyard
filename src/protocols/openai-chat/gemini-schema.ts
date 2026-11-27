// Port of upstream util.CleanJSONSchemaForGeminiJSONSchema and its pipeline
// (internal/util/gemini_schema.go). Operates on parsed JS values.

import {
	appendHint,
	contains,
	delPath,
	descriptionPath,
	escapeKey,
	findPaths,
	findPathsByFields,
	getPath,
	getStrings,
	isLiteralValueKeyword,
	isObj,
	isPropertyDefinition,
	joinPath,
	orDefault,
	setPath,
	sortByDepth,
	splitPath,
	trimSuffix,
	unescapeKey,
	walkForExtensions,
} from "./schema-paths.ts";
import { inlineLocalRefsForClean } from "./schema-inline-refs.ts";

const PLACEHOLDER_REASON_DESCRIPTION = "Brief explanation of why you are calling this tool";

interface CleanOptions {
	addPlaceholder: boolean;
	addMissingArrayItems: boolean;
	antigravitySemantics: boolean;
	removeToolTitle: boolean;
	removeGeminiMetadata: boolean;
	flattenUnions: boolean;
	flattenMultiBranchUnions: boolean;
	forceEnumStringType: boolean;
	dropAllEnums: boolean;
	dropBooleanEnums: boolean;
	preserveAdditionalPropertiesFalse: boolean;
	preserveAllAdditionalProperties: boolean;
	preserveStandardConstraints: boolean;
}

export function cleanJSONSchemaForGeminiJSONSchema(jsonStr: string): string {
	return cleanJSONSchema(jsonStr, {
		addPlaceholder: false,
		addMissingArrayItems: true,
		antigravitySemantics: false,
		removeToolTitle: false,
		removeGeminiMetadata: true,
		flattenUnions: true,
		flattenMultiBranchUnions: false,
		forceEnumStringType: true,
		dropAllEnums: false,
		dropBooleanEnums: false,
		preserveAdditionalPropertiesFalse: false,
		preserveAllAdditionalProperties: true,
		preserveStandardConstraints: true,
	});
}

function cleanJSONSchema(jsonStr: string, options: CleanOptions): string {
	let root: unknown;
	try {
		root = JSON.parse(jsonStr);
	} catch {
		return jsonStr;
	}
	// Phase 0
	root = normalizeMalformedSchemaObjects(root);
	root = normalizeJSONSchemaNumericConstraints(root);

	// Phase 1
	const inlined = inlineLocalRefsForClean(JSON.stringify(root));
	if (inlined !== null) root = inlined;
	root = convertRefsToHints(root, false);
	root = convertConstToEnum(root);
	root = convertEnumValuesToStrings(root, options.forceEnumStringType);
	root = addEnumHints(root);
	root = dropIgnoredEnumsToHints(root, options);
	if (!options.preserveAdditionalPropertiesFalse && !options.preserveAllAdditionalProperties) {
		root = addAdditionalPropertiesHints(root);
	}
	root = moveConstraintsToDescription(root, options);
	if (options.antigravitySemantics) {
		root = moveNotToDescription(root);
	}

	// Phase 2
	const preserveConjunctions = options.preserveStandardConstraints && hasSchemaConjunction(root);
	root = mergeConditionals(root);
	if (!options.preserveStandardConstraints) {
		root = mergeAllOf(root);
	}
	if (!preserveConjunctions) {
		if (options.flattenUnions) {
			root = flattenAnyOfOneOf(root, options.preserveStandardConstraints, options.flattenMultiBranchUnions);
		}
		root = flattenTypeArrays(root, options.antigravitySemantics);
	}

	// Phase 3
	root = removeUnsupportedKeywords(root, options);
	if (options.removeGeminiMetadata) {
		root = removeKeywords(root, ["nullable", "title"]);
		root = removePlaceholderFields(root);
	} else if (options.removeToolTitle) {
		root = removeKeywords(root, ["title"]);
	}
	if (!preserveConjunctions) {
		root = cleanupRequiredFields(root);
		root = sanitizeObjectProperties(root);
		root = sanitizeArrayItems(root, options);
	}
	if (!options.preserveStandardConstraints) {
		root = removeKeywords(root, ["prefixItems"]);
	}
	if (options.addPlaceholder) {
		root = addEmptySchemaPlaceholder(root);
	}
	return JSON.stringify(root);
}

// ---------- Phase 0: malformed schema normalization ----------

function isKnownSchemaKeywordOrExtension(key: string): boolean {
	if (key.startsWith("x-")) return true;
	return new Set([
		"properties", "patternProperties", "additionalProperties", "items", "prefixItems",
		"$defs", "definitions", "dependentSchemas", "dependentRequired", "dependencies",
		"if", "then", "else", "not", "contains", "propertyNames",
		"unevaluatedProperties", "unevaluatedItems", "contentSchema", "additionalItems",
		"default", "const", "example", "examples", "discriminator", "xml", "externalDocs",
		"enumDescriptions", "enumTitles",
	]).has(key);
}

// protoSchemaTypeName maps protobuf Schema.Type enum values to JSON Schema names.
function protoSchemaTypeName(n: number): string | undefined {
	switch (n) {
		case 1: return "string";
		case 2: return "number";
		case 3: return "integer";
		case 4: return "boolean";
		case 5: return "array";
		case 6: return "object";
		case 7: return "null";
		default: return undefined;
	}
}

function parseSchemaNonNegativeInt(raw: unknown): number | null {
	if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0) return null;
	if (String(raw) !== String(Math.trunc(raw))) return null;
	return raw;
}

function declaredProtoSchemaTypeName(t: unknown): string | undefined {
	if (typeof t === "number") {
		const n = parseSchemaNonNegativeInt(t);
		return n === null ? undefined : protoSchemaTypeName(n);
	}
	return undefined;
}

function isNonObjectDeclaredType(t: unknown): boolean {
	if (typeof t === "string") return t !== "" && t.toLowerCase() !== "object";
	const typeName = declaredProtoSchemaTypeName(t);
	if (typeName !== undefined) return typeName !== "object";
	if (Array.isArray(t)) {
		for (const item of t) {
			if (typeof item === "string" && item.toLowerCase() === "object") return false;
		}
		return t.length > 0;
	}
	return false;
}

function isArrayDeclaredType(t: unknown): boolean {
	if (typeof t === "string") return t.toLowerCase() === "array";
	if (typeof t === "number") {
		const typeName = declaredProtoSchemaTypeName(t);
		return typeName === "array";
	}
	if (Array.isArray(t)) {
		return t.some((item) => typeof item === "string" && item.toLowerCase() === "array");
	}
	return false;
}

function isAPIRequestDocument(m: Record<string, unknown>): boolean {
	for (const key of ["tools", "contents", "messages", "functionDeclarations", "function_declarations"]) {
		if (Array.isArray(m[key])) return true;
	}
	if (isObj(m["request"])) return isAPIRequestDocument(m["request"] as Record<string, unknown>);
	return false;
}

function extractStringArray(val: unknown): string[] {
	if (!Array.isArray(val)) return [];
	return val.filter((x): x is string => typeof x === "string");
}

function mergeStringSlices(existing: string[], promoted: string[]): string[] {
	const seen = new Set<string>();
	const res: string[] = [];
	for (const s of [...existing, ...promoted]) {
		if (!seen.has(s) && s !== "") {
			seen.add(s);
			res.push(s);
		}
	}
	return res;
}

function repairPropertyMap(props: Record<string, unknown>): [Record<string, unknown>, string[], boolean] {
	const out: Record<string, unknown> = {};
	const promotedReqs: string[] = [];
	let modified = false;
	for (const [k, v] of Object.entries(props)) {
		if (v === true) {
			out[k] = {};
			modified = true;
			continue;
		}
		if (!isObj(v)) {
			out[k] = v;
			continue;
		}
		const childClone: Record<string, unknown> = { ...(v as Record<string, unknown>) };
		if (typeof childClone["required"] === "boolean") {
			const reqBool = childClone["required"];
			delete childClone["required"];
			modified = true;
			if (reqBool) promotedReqs.push(k);
		}
		const [repairedChild, childMod] = repairSchemaNode(childClone);
		if (childMod) modified = true;
		out[k] = repairedChild;
	}
	promotedReqs.sort();
	return [out, promotedReqs, modified];
}

function repairSchemaList(list: unknown[]): [unknown[], boolean] {
	const repaired: unknown[] = [];
	let modified = false;
	for (const item of list) {
		if (isObj(item)) {
			const [repairedItem, itemMod] = repairSchemaNode(item as Record<string, unknown>);
			repaired.push(repairedItem);
			if (itemMod) modified = true;
		} else if (item === true) {
			repaired.push({});
			modified = true;
		} else {
			repaired.push(item);
		}
	}
	return [repaired, modified];
}

function repairSchemaNode(node: Record<string, unknown>): [Record<string, unknown>, boolean] {
	if (node === null || node === undefined) return [node as Record<string, unknown>, false];
	let modified = false;
	const clone: Record<string, unknown> = { ...node };

	// 1. Bare property maps
	if (!isNonObjectDeclaredType(clone["type"])) {
		let bareProps: Record<string, unknown> | null = null;
		for (const [k, v] of Object.entries(clone)) {
			if (isObj(v) && !isKnownSchemaKeywordOrExtension(k)) {
				if (bareProps === null) bareProps = {};
				bareProps[k] = v;
			}
		}
		if (bareProps !== null && Object.keys(bareProps).length > 0) {
			const [repairedProps, promotedReqs] = repairPropertyMap(bareProps);
			for (const k of Object.keys(bareProps)) delete clone[k];
			if (isObj(clone["properties"])) {
				clone["properties"] = { ...(clone["properties"] as Record<string, unknown>), ...repairedProps };
			} else {
				clone["properties"] = repairedProps;
				if (!("type" in clone)) clone["type"] = "object";
			}
			if (promotedReqs.length > 0) {
				clone["required"] = mergeStringSlices(extractStringArray(clone["required"]), promotedReqs);
			}
			modified = true;
		}
	}

	// 2. Declared properties
	if (isObj(clone["properties"])) {
		const [repairedProps, promotedReqs, propsMod] = repairPropertyMap(clone["properties"] as Record<string, unknown>);
		if (propsMod) {
			clone["properties"] = repairedProps;
			modified = true;
		}
		if (promotedReqs.length > 0) {
			clone["required"] = mergeStringSlices(extractStringArray(clone["required"]), promotedReqs);
			modified = true;
		}
	}

	// 3. Recurse into containers
	if (isObj(clone["items"])) {
		const [repairedItems, itemsMod] = repairSchemaNode(clone["items"] as Record<string, unknown>);
		if (itemsMod) {
			clone["items"] = repairedItems;
			modified = true;
		}
	} else if (Array.isArray(clone["items"])) {
		const [repairedList, listMod] = repairSchemaList(clone["items"] as unknown[]);
		if (listMod) {
			clone["items"] = repairedList;
			modified = true;
		}
	} else if (clone["items"] === true) {
		clone["items"] = {};
		modified = true;
	}

	if (isObj(clone["additionalProperties"])) {
		const [repairedAdd, addMod] = repairSchemaNode(clone["additionalProperties"] as Record<string, unknown>);
		if (addMod) {
			clone["additionalProperties"] = repairedAdd;
			modified = true;
		}
	}

	if (isObj(clone["patternProperties"])) {
		const [repairedPat, , patMod] = repairPropertyMap(clone["patternProperties"] as Record<string, unknown>);
		if (patMod) {
			clone["patternProperties"] = repairedPat;
			modified = true;
		}
	}

	for (const key of ["if", "then", "else", "not", "contains", "propertyNames", "unevaluatedProperties", "unevaluatedItems", "contentSchema", "additionalItems"]) {
		const sub = clone[key];
		if (isObj(sub)) {
			const [repairedSub, subMod] = repairSchemaNode(sub as Record<string, unknown>);
			if (subMod) {
				clone[key] = repairedSub;
				modified = true;
			}
		} else if (sub === true) {
			clone[key] = {};
			modified = true;
		}
	}

	for (const key of ["anyOf", "oneOf", "allOf", "prefixItems"]) {
		if (Array.isArray(clone[key])) {
			const [repairedList, listMod] = repairSchemaList(clone[key] as unknown[]);
			if (listMod) {
				clone[key] = repairedList;
				modified = true;
			}
		}
	}

	for (const key of ["$defs", "definitions", "dependentSchemas", "dependencies"]) {
		const defsVal = clone[key];
		if (isObj(defsVal)) {
			const repairedDefs: Record<string, unknown> = {};
			let defsModified = false;
			for (const [dk, dv] of Object.entries(defsVal as Record<string, unknown>)) {
				if (isObj(dv)) {
					const [repairedDef, defMod] = repairSchemaNode(dv as Record<string, unknown>);
					repairedDefs[dk] = repairedDef;
					if (defMod) {
						defsModified = true;
						modified = true;
					}
				} else if (dv === true) {
					repairedDefs[dk] = {};
					defsModified = true;
					modified = true;
				} else {
					repairedDefs[dk] = dv;
				}
			}
			if (defsModified) clone[key] = repairedDefs;
		}
	}
	return [clone, modified];
}

// normalizeMalformedSchemaObjects mirrors the upstream entry function.
function normalizeMalformedSchemaObjects(root: unknown): unknown {
	if (root === undefined || root === null) return root;
	if (typeof root === "boolean") return root ? {} : root;
	if (!isObj(root)) return root;
	const rootMap = root as Record<string, unknown>;
	if (isAPIRequestDocument(rootMap)) return root;

	// Single-key {"schema": ...} carrier
	if (Object.keys(rootMap).length === 1) {
		if (isObj(rootMap["schema"])) {
			const [repairedInner, modified] = repairSchemaNode(rootMap["schema"] as Record<string, unknown>);
			if (!modified) return root;
			return { schema: repairedInner };
		}
		if (rootMap["schema"] === true) {
			return { schema: {} };
		}
	}
	const [repaired, modified] = repairSchemaNode(rootMap);
	return modified ? repaired : root;
}

// ---------- Phase 0b: numeric constraints ----------

const NUMERIC_CONSTRAINT_KEYS = new Set([
	"minLength", "maxLength", "minItems", "maxItems", "minProperties", "maxProperties",
]);

function normalizeNumericSchemaNode(node: unknown): void {
	if (!isObj(node)) return;
	for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
		if (key === "type" && typeof val === "number") {
			const n = parseSchemaNonNegativeInt(val);
			const typeName = n === null ? undefined : protoSchemaTypeName(n);
			if (typeName !== undefined) (node as Record<string, unknown>)["type"] = typeName;
		} else if (NUMERIC_CONSTRAINT_KEYS.has(key) && typeof val === "string") {
			const raw = val;
			// upstream requires strconv.FormatInt(n) == raw (canonical digits)
			if (/^(0|[1-9]\d*)$/.test(raw)) {
				const num = Number(raw);
				if (Number.isSafeInteger(num) && String(num) === raw) {
					(node as Record<string, unknown>)[key] = num;
				}
			}
		}
		switch (key) {
			case "properties":
			case "patternProperties":
			case "dependentSchemas":
			case "dependencies":
			case "$defs":
			case "definitions":
				if (isObj(val)) {
					for (const sub of Object.values(val as Record<string, unknown>)) {
						if (isObj(sub)) normalizeNumericSchemaNode(sub);
					}
				}
				break;
			case "items":
				if (isObj(val)) normalizeNumericSchemaNode(val);
				else if (Array.isArray(val)) for (const item of val) if (isObj(item)) normalizeNumericSchemaNode(item);
				break;
			case "additionalProperties":
			case "additionalItems":
			case "unevaluatedProperties":
			case "unevaluatedItems":
			case "if":
			case "then":
			case "else":
			case "not":
			case "contains":
			case "propertyNames":
			case "contentSchema":
				if (isObj(val)) normalizeNumericSchemaNode(val);
				break;
			case "prefixItems":
			case "anyOf":
			case "oneOf":
			case "allOf":
				if (Array.isArray(val)) for (const item of val) if (isObj(item)) normalizeNumericSchemaNode(item);
				break;
		}
	}
}

function hasNumericSchemaTypeCandidate(jsonStr: string): boolean {
	const token = '"type"';
	let search = jsonStr;
	for (;;) {
		const idx = search.indexOf(token);
		if (idx < 0) return false;
		let i = idx + token.length;
		while (i < search.length && /\s/.test(search[i])) i++;
		if (i < search.length && search[i] === ":") {
			i++;
			while (i < search.length && /\s/.test(search[i])) i++;
			if (i < search.length && search[i] >= "1" && search[i] <= "7") return true;
		}
		search = search.slice(idx + token.length);
	}
}

function normalizeJSONSchemaNumericConstraints(root: unknown): unknown {
	if (root === undefined || root === null || typeof root !== "object") return root;
	let jsonStr: string;
	try {
		jsonStr = JSON.stringify(root);
	} catch {
		return root;
	}
	const hasConstraint = ["minLength", "maxLength", "minItems", "maxItems", "minProperties", "maxProperties"]
		.some((k) => jsonStr.includes(k));
	if (!hasConstraint && !hasNumericSchemaTypeCandidate(jsonStr) && !jsonStr.includes("\\u")) {
		return root;
	}
	// Mutate a deep copy so failures keep the original.
	const copy = JSON.parse(jsonStr) as unknown;
	if (!isObj(copy)) return root;
	normalizeNumericSchemaNode(copy);
	return copy;
}

// ---------- Phase 1 helpers ----------

// setAt assigns value at path; path "" replaces the root (returned).
function setAt(root: unknown, path: string, value: unknown): unknown {
	if (path === "") return value;
	setPath(root, path, value);
	return root;
}

function convertRefsToHints(rootIn: unknown, preserveSiblings: boolean): unknown {
	let root = rootIn;
	const paths = findPaths(root, "$ref");
	if (paths.length === 0) return root;
	sortByDepth(paths);
	for (const p of paths) {
		const parentPath = trimSuffix(p, ".$ref");
		if (isPropertyDefinition(parentPath)) continue;
		const refVal = getPath(root, p);
		const defName = typeof refVal === "string" ? refName(refVal) : "";
		const hint = `See: ${defName}`;
		if (!preserveSiblings) {
			const existing = getPath(root, descriptionPath(parentPath));
			const hintText = typeof existing === "string" && existing !== "" ? `${existing} (${hint})` : hint;
			const replacement: Record<string, unknown> = { type: "object", description: hintText };
			root = setAt(root, parentPath, replacement);
			continue;
		}
		delPath(root, p);
		appendHint(root, parentPath, hint);
	}
	return root;
}

function refName(ref: string): string {
	const idx = ref.lastIndexOf("/");
	if (idx >= 0 && idx + 1 < ref.length) {
		return ref.slice(idx + 1).replace(/~1/g, "/").replace(/~0/g, "~");
	}
	return ref;
}

function convertConstToEnum(root: unknown): unknown {
	const paths = findPaths(root, "const");
	if (paths.length === 0) return root;
	for (const p of paths) {
		const parentPath = trimSuffix(p, ".const");
		if (isPropertyDefinition(parentPath)) continue;
		const val = getPath(root, p);
		if (val === undefined) continue;
		const enumPath = joinPath(parentPath, "enum");
		if (getPath(root, enumPath) === undefined) {
			setPath(root, enumPath, [val]);
		}
	}
	return root;
}

function convertEnumValuesToStrings(root: unknown, forceStringType: boolean): unknown {
	const paths = findPaths(root, "enum");
	if (paths.length === 0) return root;
	for (const p of paths) {
		const parentPath = trimSuffix(p, ".enum");
		if (isPropertyDefinition(parentPath)) continue;
		const arr = getPath(root, p);
		if (!Array.isArray(arr)) continue;
		const stringVals = arr.map((item) => {
			if (typeof item === "string") return item;
			if (item === null) return "null";
			if (typeof item === "object") return JSON.stringify(item);
			return String(item);
		});
		setPath(root, p, stringVals);
		if (forceStringType) {
			setPath(root, joinPath(parentPath, "type"), "string");
		}
	}
	return root;
}

function addEnumHints(root: unknown): unknown {
	const paths = findPaths(root, "enum");
	if (paths.length === 0) return root;
	for (const p of paths) {
		const parentPath = trimSuffix(p, ".enum");
		if (isPropertyDefinition(parentPath)) continue;
		const arr = getPath(root, p);
		if (!Array.isArray(arr)) continue;
		if (arr.length <= 1 || arr.length > 10) continue;
		const vals = arr.map((item) => (typeof item === "string" ? item : JSON.stringify(item)));
		appendHint(root, parentPath, "Allowed: " + vals.join(", "));
	}
	return root;
}

function dropIgnoredEnumsToHints(root: unknown, options: CleanOptions): unknown {
	const paths = findPaths(root, "enum");
	if (paths.length === 0) return root;
	for (const path of paths) {
		const parentPath = trimSuffix(path, ".enum");
		if (isPropertyDefinition(parentPath)) continue;
		const shouldDrop = options.dropAllEnums || (options.dropBooleanEnums && getPath(root, joinPath(parentPath, "type")) === "boolean");
		if (!shouldDrop) continue;
		const enumVal = getPath(root, path);
		if (Array.isArray(enumVal) && enumVal.length === 1) {
			const item = enumVal[0];
			appendHint(root, parentPath, "Allowed: " + (typeof item === "string" ? item : String(item)));
		}
		delPath(root, path);
	}
	return root;
}

function addAdditionalPropertiesHints(root: unknown): unknown {
	const paths = findPaths(root, "additionalProperties");
	if (paths.length === 0) return root;
	for (const p of paths) {
		const parentPath = trimSuffix(p, ".additionalProperties");
		if (isPropertyDefinition(parentPath)) continue;
		if (getPath(root, p) === false) {
			appendHint(root, parentPath, "No extra properties allowed");
		}
	}
	return root;
}

const UNSUPPORTED_CONSTRAINTS = [
	"minLength", "maxLength", "exclusiveMinimum", "exclusiveMaximum",
	"pattern", "minItems", "maxItems", "minProperties", "maxProperties", "uniqueItems", "contains", "format",
	"default", "examples",
];

function constraintKeywords(options: CleanOptions): string[] {
	if (options.preserveStandardConstraints) return [];
	const keywords = [...UNSUPPORTED_CONSTRAINTS];
	if (options.antigravitySemantics) keywords.push("minimum", "maximum", "multipleOf");
	return keywords;
}

function moveConstraintsToDescription(root: unknown, options: CleanOptions): unknown {
	const constraints = constraintKeywords(options);
	if (constraints.length === 0) return root;
	const pathsByField = findPathsByFields(root, new Set(constraints));
	for (const key of constraints) {
		for (const p of pathsByField.get(key) ?? []) {
			const val = getPath(root, p);
			if (val === undefined) continue;
			const parentPath = trimSuffix(p, "." + key);
			if (isPropertyDefinition(parentPath)) continue;
			if (isObj(val) || Array.isArray(val)) {
				appendHint(root, parentPath, `${key}: ${JSON.stringify(val)}`);
				continue;
			}
			appendHint(root, parentPath, `${key}: ${String(val)}`);
		}
	}
	return root;
}

function moveNotToDescription(root: unknown): unknown {
	const paths = findPaths(root, "not");
	if (paths.length === 0) return root;
	for (const path of paths) {
		const value = getPath(root, path);
		if (value === undefined || isPropertyDefinition(trimSuffix(path, ".not"))) continue;
		appendHint(root, trimSuffix(path, ".not"), "not: " + JSON.stringify(value));
	}
	return root;
}

function mergeConditionals(root: unknown): unknown {
	const pathsByField = findPathsByFields(root, new Set(["then", "else"]));
	const paths: string[] = [];
	for (const key of ["then", "else"]) {
		for (const p of pathsByField.get(key) ?? []) {
			const parentPath = trimSuffix(p, "." + key);
			if (isPropertyDefinition(parentPath)) continue;
			paths.push(p);
		}
	}
	if (paths.length === 0) return root;
	sortByDepth(paths);
	for (const p of paths) {
		const props = getPath(root, joinPath(p, "properties"));
		if (!isObj(props)) continue;
		let parentPath: string;
		if (p.endsWith(".then")) parentPath = trimSuffix(p, ".then");
		else if (p.endsWith(".else")) parentPath = trimSuffix(p, ".else");
		else if (p === "then" || p === "else") parentPath = "";
		else continue;
		for (const [key, value] of Object.entries(props as Record<string, unknown>)) {
			const destPath = joinPath(parentPath, "properties." + escapeKey(key));
			if (getPath(root, destPath) === undefined) {
				setPath(root, destPath, value);
			}
		}
	}
	return root;
}

function mergeMissingSchemaAtPath(root: unknown, destination: string, incoming: unknown): void {
	const existing = getPath(root, destination);
	if (existing === undefined) {
		setPath(root, destination, incoming);
		return;
	}
	if (!isObj(existing) || !isObj(incoming)) return;
	for (const [key, value] of Object.entries(incoming as Record<string, unknown>)) {
		mergeMissingSchemaAtPath(root, joinPath(destination, escapeKey(key)), value);
	}
}

function mergeAllOf(root: unknown): unknown {
	const paths = findPaths(root, "allOf");
	if (paths.length === 0) return root;
	sortByDepth(paths);
	for (const p of paths) {
		const allOf = getPath(root, p);
		if (!Array.isArray(allOf)) continue;
		const parentPath = trimSuffix(p, ".allOf");
		for (const item of allOf) {
			if (!isObj(item)) continue;
			for (const [field, value] of Object.entries(item as Record<string, unknown>)) {
				switch (field) {
					case "required": {
						if (!Array.isArray(value)) break;
						const reqPath = joinPath(parentPath, "required");
						const current = getStrings(root, reqPath);
						for (const required of value) {
							if (typeof required === "string" && !contains(current, required)) current.push(required);
						}
						setPath(root, reqPath, current);
						break;
					}
					case "if":
					case "then":
					case "else":
					case "allOf":
						break;
					default:
						mergeMissingSchemaAtPath(root, joinPath(parentPath, escapeKey(field)), value);
				}
			}
		}
		delPath(root, p);
	}
	return root;
}

// ---------- Union flattening ----------

function isRequiredOnlyUnionBranch(item: unknown): boolean {
	if (!isObj(item) || getPath(item, "required") === undefined) return false;
	for (const key of ["type", "properties", "items", "enum", "anyOf", "oneOf", "allOf"]) {
		if (getPath(item, key) !== undefined) return false;
	}
	return true;
}

function materializeRequiredOnlyBranch(item: unknown, parentProps: unknown): [unknown, boolean] {
	if (!isObj(parentProps)) return [undefined, false];
	const reqs = getStrings(item, "required");
	if (reqs.length === 0) return [undefined, false];
	const out: Record<string, unknown> = isObj(item) ? { ...(item as Record<string, unknown>) } : {};
	const props: Record<string, unknown> = {};
	for (const reqName of reqs) {
		const propVal = getPath(parentProps, escapeKey(reqName));
		if (propVal === undefined) return [undefined, false];
		props[reqName] = propVal;
	}
	out["properties"] = props;
	out["type"] = "object";
	return [out, true];
}

function isNullOnlyBranch(item: unknown): boolean {
	if (!isObj(item)) return false;
	if (getPath(item, "properties") !== undefined || getPath(item, "items") !== undefined) return false;
	const t = getPath(item, "type");
	if (typeof t === "string") return t === "null";
	if (Array.isArray(t) && t.length > 0) {
		return t.every((x) => x === "null");
	}
	return false;
}

function partitionUnionBranches(items: unknown[], parentProps: unknown): { nonNullItems: unknown[]; hasNull: boolean; hasFilteredBranch: boolean } {
	const nonNullItems: unknown[] = [];
	let hasNull = false;
	let hasFilteredBranch = false;
	for (const item of items) {
		if (item === true) {
			nonNullItems.push({});
			hasFilteredBranch = true;
			continue;
		}
		if (!isObj(item)) {
			hasFilteredBranch = true;
			continue;
		}
		if (isNullOnlyBranch(item)) {
			hasNull = true;
			continue;
		}
		if (isRequiredOnlyUnionBranch(item)) {
			const [materialized, ok] = materializeRequiredOnlyBranch(item, parentProps);
			if (ok) {
				nonNullItems.push(materialized);
				hasFilteredBranch = true;
				continue;
			}
			hasFilteredBranch = true;
			continue;
		}
		nonNullItems.push(item);
	}
	return { nonNullItems, hasNull, hasFilteredBranch };
}

function selectBest(items: unknown[]): { bestIdx: number; types: string[] } {
	let bestScore = -1;
	let bestIdx = -1;
	const types: string[] = [];
	for (let i = 0; i < items.length; i++) {
		const item = items[i];
		const t = isObj(item) ? (getPath(item, "type") as string | undefined) ?? "" : "";
		let score = 0;
		let typeName = t;
		if (t === "object" || (isObj(item) && getPath(item, "properties") !== undefined)) {
			score = 3;
			typeName = orDefault(t, "object");
		} else if (t === "array" || (isObj(item) && getPath(item, "items") !== undefined)) {
			score = 2;
			typeName = orDefault(t, "array");
		} else if (t !== "" && t !== "null") {
			score = 1;
		} else if (t === "null") {
			score = 0;
			typeName = "null";
		} else {
			score = 0;
			typeName = "";
		}
		if (typeName !== "") types.push(typeName);
		if (score > bestScore) {
			bestScore = score;
			bestIdx = i;
		}
	}
	return { bestIdx, types };
}

function mergeDescription(root: Record<string, unknown>, parentDesc: string): boolean {
	const childDesc = root["description"];
	if (typeof childDesc !== "string" || childDesc === "") {
		root["description"] = parentDesc;
		return true;
	}
	if (childDesc === parentDesc) return false;
	root["description"] = `${parentDesc} (${childDesc})`;
	return true;
}

function flattenAnyOfOneOf(rootIn: unknown, preserveOneOf: boolean, flattenMultiBranch: boolean): unknown {
	let root = rootIn;
	const pathsByField = findPathsByFields(root, new Set(["oneOf", "anyOf"]));
	const paths: string[] = [];
	for (const key of ["oneOf", "anyOf"]) {
		paths.push(...(pathsByField.get(key) ?? []));
	}
	if (paths.length === 0) return root;
	sortByDepth(paths);
	for (const p of paths) {
		const key = p === "oneOf" || p.endsWith(".oneOf") ? "oneOf" : "anyOf";
		const arr = getPath(root, p);
		if (!Array.isArray(arr) || arr.length === 0) continue;
		const parentPath = trimSuffix(p, "." + key);
		if (isPropertyDefinition(parentPath)) continue;
		const parent = getPath(root, parentPath === "" ? "@this" : parentPath);
		// For root-level parent (""), getPath can't address it; handle via root itself.
		const parentNode = parentPath === "" ? root : parent;
		const parentObj = isObj(parentNode) ? (parentNode as Record<string, unknown>) : {};

		if (key === "oneOf" && !flattenMultiBranch && !preserveOneOf && Array.isArray(parentObj["anyOf"])) {
			appendHint(root, parentPath, "oneOf: " + JSON.stringify(arr));
			delPath(root, p);
			continue;
		}

		const items = arr as unknown[];
		const parentProps = parentObj["properties"];
		const { nonNullItems, hasNull, hasFilteredBranch } = partitionUnionBranches(items, parentProps);
		const nullable = hasNull || parentObj["nullable"] === true;

		if (nonNullItems.length >= 2 && !flattenMultiBranch) {
			let targetKey = key;
			if (key === "oneOf" && !preserveOneOf) targetKey = "anyOf";
			const targetPath = joinPath(parentPath, targetKey);
			if (targetKey !== key || hasNull || hasFilteredBranch) {
				setPath(root, targetPath, nonNullItems);
				if (targetKey !== key) delPath(root, p);
			}
			if (hasNull) {
				setPath(root, joinPath(parentPath, "nullable"), true);
				appendHint(root, parentPath, "(nullable)");
			}
			continue;
		}

		if (isObj(parentProps)) {
			for (const item of nonNullItems) {
				if (isObj(item)) {
					const branchProps = (item as Record<string, unknown>)["properties"];
					if (isObj(branchProps)) {
						for (const [propKey, propVal] of Object.entries(branchProps as Record<string, unknown>)) {
							mergeMissingSchemaAtPath(root, joinPath(parentPath, "properties." + escapeKey(propKey)), propVal);
						}
					}
				}
			}
			if (nullable) setPath(root, joinPath(parentPath, "nullable"), true);
			if (typeof parentObj["type"] !== "string" || parentObj["type"] === "") {
				setPath(root, joinPath(parentPath, "type"), "object");
			}
			delPath(root, p);
			continue;
		}

		if (nonNullItems.length === 0) {
			if (!hasNull) {
				delPath(root, p);
				continue;
			}
			const selectedDoc: Record<string, unknown> = { type: "null" };
			const parentDesc = getPath(root, descriptionPath(parentPath));
			if (typeof parentDesc === "string" && parentDesc !== "") {
				mergeDescription(selectedDoc, parentDesc);
			}
			root = setRawAtPath(root, parentPath, selectedDoc);
			continue;
		}

		const candidateItems = items;
		let finalCandidates = candidateItems;
		if (hasFilteredBranch || nonNullItems.length >= 2) {
			finalCandidates = hasNull ? [...nonNullItems, { type: "null" }] : nonNullItems;
		}

		const parentDesc = getPath(root, descriptionPath(parentPath));
		const { types: allTypes } = selectBest(finalCandidates);
		let selected: unknown = nonNullItems[0];
		const best = selectBest(nonNullItems);
		if (best.bestIdx >= 0 && best.bestIdx < nonNullItems.length) selected = nonNullItems[best.bestIdx];
		const selectedDoc: Record<string, unknown> = isObj(selected) ? { ...(selected as Record<string, unknown>) } : {};
		let selectedModified = false;
		if (nullable) {
			selectedDoc["nullable"] = true;
			selectedModified = true;
		}
		if (typeof parentDesc === "string" && parentDesc !== "") {
			if (mergeDescription(selectedDoc, parentDesc)) selectedModified = true;
		}
		if (allTypes.length > 1) {
			appendHintToDoc(selectedDoc, "Accepts: " + [...new Set(allTypes)].join(" | "));
			selectedModified = true;
		} else if (nullable) {
			appendHintToDoc(selectedDoc, "(nullable)");
			selectedModified = true;
		}
		void selectedModified;
		root = setRawAtPath(root, parentPath, selectedDoc);
	}
	return root;
}

function appendHintToDoc(doc: Record<string, unknown>, hint: string): void {
	const existing = doc["description"];
	doc["description"] = mergeHintLocal2(typeof existing === "string" ? existing : "", hint);
}

function mergeHintLocal2(existing: string, hint: string): string {
	if (existing === "") return hint;
	if (existing === hint || existing.startsWith(hint + " (") || existing.includes(`(${hint})`)) return existing;
	return `${existing} (${hint})`;
}

function setRawAtPath(root: unknown, path: string, value: unknown): unknown {
	if (path === "") return value;
	setPath(root, path, value);
	return root;
}

function flattenTypeArrays(root: unknown, preserveNativeNullable: boolean): unknown {
	const paths = findPaths(root, "type");
	if (paths.length === 0) return root;
	sortByDepth(paths);
	const nullableFields = new Map<string, string[]>();
	for (const p of paths) {
		const res = getPath(root, p);
		if (!Array.isArray(res) || res.length === 0) continue;
		let hasNull = false;
		const nonNullTypes: string[] = [];
		for (const item of res) {
			const s = item;
			if (s === "null") hasNull = true;
			else if (typeof s === "string" && s !== "") nonNullTypes.push(s);
		}
		const parentPath = trimSuffix(p, ".type");
		let firstType = "string";
		if (nonNullTypes.length > 0) {
			if (getPath(root, joinPath(parentPath, "items")) !== undefined && contains(nonNullTypes, "array")) {
				firstType = "array";
			} else if (getPath(root, joinPath(parentPath, "properties")) !== undefined && contains(nonNullTypes, "object")) {
				firstType = "object";
			} else {
				firstType = nonNullTypes[0];
			}
		}
		setPath(root, p, firstType);
		if (firstType !== "array" && getPath(root, joinPath(parentPath, "items")) !== undefined) {
			delPath(root, joinPath(parentPath, "items"));
		}
		if (nonNullTypes.length > 1) {
			appendHint(root, parentPath, "Accepts: " + nonNullTypes.join(" | "));
		}
		if (hasNull) {
			if (preserveNativeNullable) {
				setPath(root, joinPath(parentPath, "nullable"), true);
				appendHint(root, parentPath, "(nullable)");
				continue;
			}
			const parts = splitPath(p);
			if (parts.length >= 3 && unescapeKey(parts[parts.length - 3]) === "properties") {
				const fieldName = unescapeKey(parts[parts.length - 2]);
				const objectPath = parts.slice(0, parts.length - 3).join(".");
				const list = nullableFields.get(objectPath) ?? [];
				list.push(fieldName);
				nullableFields.set(objectPath, list);
				appendHint(root, joinPath(objectPath, "properties." + parts[parts.length - 2]), "(nullable)");
			}
		}
	}
	for (const [objectPath, fields] of nullableFields) {
		const reqPath = joinPath(objectPath, "required");
		const req = getPath(root, reqPath);
		if (!Array.isArray(req)) continue;
		const filtered = req.filter((r) => !(typeof r === "string" && contains(fields, r)));
		if (filtered.length === 0) delPath(root, reqPath);
		else setPath(root, reqPath, filtered);
	}
	return root;
}

// ---------- Phase 3 helpers ----------

function removeKeywords(root: unknown, keywords: string[]): unknown {
	const deletePaths: string[] = [];
	const pathsByField = findPathsByFields(root, new Set(keywords));
	for (const key of keywords) {
		for (const p of pathsByField.get(key) ?? []) {
			if (isPropertyDefinition(trimSuffix(p, "." + key))) continue;
			deletePaths.push(p);
		}
	}
	if (deletePaths.length === 0) return root;
	sortByDepth(deletePaths);
	for (const p of deletePaths) delPath(root, p);
	return root;
}

function removePlaceholderFields(root: unknown): unknown {
	// Remove "_" placeholder properties.
	const paths = findPaths(root, "_");
	sortByDepth(paths);
	for (const p of paths) {
		if (p !== "properties._" && !p.endsWith(".properties._")) continue;
		delPath(root, p);
		const parentPath = trimSuffix(p, ".properties._");
		const reqPath = joinPath(parentPath, "required");
		const req = getPath(root, reqPath);
		if (Array.isArray(req)) {
			const filtered = req.filter((r) => r !== "_");
			if (filtered.length === 0) delPath(root, reqPath);
			else setPath(root, reqPath, filtered);
		}
	}
	// Remove placeholder-only "reason" objects.
	const reasonPaths = findPaths(root, "reason");
	sortByDepth(reasonPaths);
	for (const p of reasonPaths) {
		if (p !== "properties.reason" && !p.endsWith(".properties.reason")) continue;
		const parentPath = trimSuffix(p, ".properties.reason");
		const props = getPath(root, joinPath(parentPath, "properties"));
		if (!isObj(props) || Object.keys(props as object).length !== 1) continue;
		const desc = getPath(root, p + ".description");
		if (desc !== PLACEHOLDER_REASON_DESCRIPTION) continue;
		delPath(root, p);
		const reqPath = joinPath(parentPath, "required");
		const req = getPath(root, reqPath);
		if (Array.isArray(req)) {
			const filtered = req.filter((r) => r !== "reason");
			if (filtered.length === 0) delPath(root, reqPath);
			else setPath(root, reqPath, filtered);
		}
	}
	return root;
}

function sanitizeObjectProperties(root: unknown): unknown {
	const paths = findPaths(root, "properties");
	sortByDepth(paths);
	for (const p of paths) {
		const parentPath = trimSuffix(p, ".properties");
		if (isPropertyDefinition(parentPath)) continue;
		const props = getPath(root, p);
		if (!isObj(props)) continue;
		const typePath = joinPath(parentPath, "type");
		const t = getPath(root, typePath);
		if (typeof t !== "string" || t.toLowerCase() !== "object") {
			setPath(root, typePath, "object");
		}
	}
	return root;
}

function defaultArrayItemsSchema(addMissing: boolean): unknown {
	return addMissing ? { type: "string" } : {};
}

function canonicalSchemaKey(value: unknown): string {
	try {
		return JSON.stringify(value);
	} catch {
		return String(value);
	}
}

function deduplicateSchemaBranches(items: unknown[]): unknown[] {
	if (items.length <= 1) return items;
	const seen = new Set<string>();
	const unique: unknown[] = [];
	for (const item of items) {
		const key = canonicalSchemaKey(item);
		if (seen.has(key)) continue;
		seen.add(key);
		unique.push(item);
	}
	return unique;
}

function normalizeNonObjectArrayItems(root: unknown, parentPath: string, itemsPath: string, itemsVal: unknown, options: CleanOptions): boolean {
	if (Array.isArray(itemsVal)) {
		const parentProps = getPath(root, joinPath(parentPath, "properties"));
		const partitioned = partitionUnionBranches(itemsVal, parentProps);
		const nonNullItems = deduplicateSchemaBranches(partitioned.nonNullItems);
		const hasNull = partitioned.hasNull;
		const preserveNullable = !options.removeGeminiMetadata;

		if (nonNullItems.length === 0) {
			const fallback: Record<string, unknown> = defaultArrayItemsSchema(options.addMissingArrayItems) as Record<string, unknown>;
			if (hasNull) {
				if (preserveNullable) fallback["nullable"] = true;
				appendHintToDoc(fallback, "(nullable)");
			}
			setPath(root, itemsPath, fallback);
			return true;
		}

		if (nonNullItems.length >= 2 && !options.flattenMultiBranchUnions) {
			const unionDoc: Record<string, unknown> = { anyOf: nonNullItems };
			if (hasNull) {
				if (preserveNullable) unionDoc["nullable"] = true;
				appendHintToDoc(unionDoc, "(nullable)");
			}
			setPath(root, itemsPath, unionDoc);
			return true;
		}

		const candidateItems = hasNull ? [...nonNullItems, { type: "null" }] : nonNullItems;
		const { types: allTypes } = selectBest(candidateItems);
		let bestIdx = selectBest(nonNullItems).bestIdx;
		if (bestIdx < 0 || bestIdx >= nonNullItems.length) bestIdx = 0;
		const selectedDoc: Record<string, unknown> = isObj(nonNullItems[bestIdx]) ? { ...(nonNullItems[bestIdx] as Record<string, unknown>) } : {};
		if (hasNull && preserveNullable) selectedDoc["nullable"] = true;
		const uniqueTypes: string[] = [];
		for (const typeName of allTypes) {
			if (!contains(uniqueTypes, typeName)) uniqueTypes.push(typeName);
		}
		if (uniqueTypes.length > 1) {
			appendHintToDoc(selectedDoc, "Accepts: " + uniqueTypes.join(" | "));
		} else if (hasNull) {
			appendHintToDoc(selectedDoc, "(nullable)");
		}
		setPath(root, itemsPath, selectedDoc);
		return true;
	}

	if (itemsVal === true) {
		setPath(root, itemsPath, {});
		return true;
	}
	if (itemsVal === false) {
		const prefixItems = getPath(root, joinPath(parentPath, "prefixItems"));
		const hint = Array.isArray(prefixItems) && prefixItems.length > 0 ? "No additional items allowed" : "No items allowed";
		appendHint(root, parentPath, hint);
	}
	setPath(root, itemsPath, defaultArrayItemsSchema(options.addMissingArrayItems));
	return true;
}

function sanitizeArrayItems(root: unknown, options: CleanOptions): unknown {
	const paths = findPaths(root, "items");
	sortByDepth(paths);
	for (const p of paths) {
		const parentPath = trimSuffix(p, ".items");
		if (isPropertyDefinition(parentPath)) continue;
		const typePath = joinPath(parentPath, "type");
		const t = getPath(root, typePath);
		if (t === undefined || t === "") {
			setPath(root, typePath, "array");
		} else if (typeof t !== "string" || t.toLowerCase() !== "array") {
			delPath(root, p);
			continue;
		}
		if (options.preserveStandardConstraints) continue;
		const itemsVal = getPath(root, p);
		if (isObj(itemsVal)) continue;
		normalizeNonObjectArrayItems(root, parentPath, p, itemsVal, options);
	}
	if (!options.addMissingArrayItems) return root;
	const typePaths = findPaths(root, "type");
	sortByDepth(typePaths);
	for (const p of typePaths) {
		const parentPath = trimSuffix(p, ".type");
		if (isPropertyDefinition(parentPath)) continue;
		const t = getPath(root, p);
		if (!isArrayDeclaredType(t)) continue;
		if (getPath(root, joinPath(parentPath, "items")) !== undefined || getPath(root, joinPath(parentPath, "$ref")) !== undefined) continue;
		setPath(root, joinPath(parentPath, "items"), { type: "string" });
	}
	return root;
}

function removeUnsupportedKeywords(root: unknown, options: CleanOptions): unknown {
	const keywords = [
		...constraintKeywords(options),
		"$schema", "$defs", "definitions", "const", "$ref", "$id", "id", "additionalProperties",
		"$anchor", "$vocabulary", "$dynamicRef", "$dynamicAnchor",
		"propertyNames", "patternProperties",
		"dependentRequired", "dependentSchemas", "dependencies",
		"if", "then", "else",
		"$comment", "enumDescriptions", "enumTitles", "prefill", "deprecated", "encrypted", "discriminator", "readOnly", "writeOnly",
		"additionalItems", "unevaluatedProperties", "unevaluatedItems", "contentSchema", "contentMediaType", "contentEncoding",
	];
	if (options.antigravitySemantics) keywords.push("not");

	const deletePaths: string[] = [];
	const pathsByField = findPathsByFields(root, new Set(keywords));
	for (const key of keywords) {
		for (const p of pathsByField.get(key) ?? []) {
			if (isPropertyDefinition(trimSuffix(p, "." + key))) continue;
			if (key === "additionalProperties") {
				if (options.preserveAllAdditionalProperties) continue;
				if (options.preserveAdditionalPropertiesFalse && getPath(root, p) === false) continue;
			}
			deletePaths.push(p);
		}
	}
	if (deletePaths.length > 0) {
		sortByDepth(deletePaths);
		for (const p of deletePaths) delPath(root, p);
	}
	// Remove x-* extension fields.
	const extPaths: string[] = [];
	walkForExtensions(root, "", extPaths);
	for (const p of extPaths) delPath(root, p);
	return root;
}

function hasSchemaConjunction(root: unknown): boolean {
	for (const path of findPaths(root, "allOf")) {
		if (Array.isArray(getPath(root, path))) return true;
	}
	return false;
}

function cleanupRequiredFields(root: unknown): unknown {
	const paths = findPaths(root, "required");
	if (paths.length === 0) return root;
	for (const p of paths) {
		const parentPath = trimSuffix(p, ".required");
		const propsPath = joinPath(parentPath, "properties");
		const req = getPath(root, p);
		const props = getPath(root, propsPath);
		if (!Array.isArray(req)) continue;
		if (!isObj(props)) {
			delPath(root, p);
			continue;
		}
		const propMap = props as Record<string, unknown>;
		const valid = req.filter((r) => typeof r === "string" && getPath(propMap, escapeKey(r)) !== undefined);
		if (valid.length !== req.length) {
			if (valid.length === 0) delPath(root, p);
			else setPath(root, p, valid);
		}
	}
	return root;
}

function addEmptySchemaPlaceholder(root: unknown): unknown {
	const paths = findPaths(root, "type");
	if (paths.length === 0) return root;
	sortByDepth(paths);
	for (const p of paths) {
		const typeVal = getPath(root, p);
		if (typeof typeVal !== "string" || typeVal.toLowerCase() !== "object") continue;
		const parentPath = trimSuffix(p, ".type");
		const propsPath = joinPath(parentPath, "properties");
		const propsVal = getPath(root, propsPath);
		const reqPath = joinPath(parentPath, "required");
		const reqVal = getPath(root, reqPath);
		const hasRequiredProperties = Array.isArray(reqVal) && reqVal.length > 0;
		if (Array.isArray(getPath(root, joinPath(parentPath, "anyOf"))) || Array.isArray(getPath(root, joinPath(parentPath, "oneOf")))) {
			continue;
		}
		let needsPlaceholder = false;
		if (propsVal === undefined) {
			needsPlaceholder = true;
		} else if (isObj(propsVal) && Object.keys(propsVal as object).length === 0) {
			needsPlaceholder = true;
		}
		if (needsPlaceholder) {
			const reasonPath = joinPath(propsPath, "reason");
			setPath(root, reasonPath + ".type", "string");
			setPath(root, reasonPath + ".description", PLACEHOLDER_REASON_DESCRIPTION);
			setPath(root, reqPath, ["reason"]);
			continue;
		}
		if (isObj(propsVal) && !hasRequiredProperties) {
			if (parentPath === "") continue;
			const placeholderPath = joinPath(propsPath, "_");
			if (getPath(root, placeholderPath) === undefined) {
				setPath(root, placeholderPath + ".type", "boolean");
			}
			setPath(root, reqPath, ["_"]);
		}
	}
	return root;
}
