// Shared helpers ported from cliproxy internal/translator/common and
// internal/thinking + internal/signature (chat-completions subset).

import { get, isObject } from "./json.ts";
import { openAIInputAudioMimeType } from "./util.ts";
import { claudeCatalog, sharedCatalog, type ModelThinkingInfo } from "./models-data.ts";

// ---------- UserTurnDrops ----------

export class UnsupportedPartError extends Error {
	readonly type: string;
	constructor(type: string) {
		super(type === "" ? "unsupported content part" : `unsupported content part: ${type}`);
		this.type = type;
		this.name = "UnsupportedPartError";
	}
	statusCode(): number {
		return 400;
	}
}

// UserTurnDrops: first part type that was dropped within a turn is reported
// when that turn contributed nothing sendable.
export class UserTurnDrops {
	private turn = "";
	private first = "";

	drop(partType: string): void {
		if (this.turn === "") this.turn = partType;
	}

	endTurn(sendable: number): void {
		if (this.turn !== "" && sendable <= 0 && this.first === "") this.first = this.turn;
		this.turn = "";
	}

	err(): UnsupportedPartError | null {
		return this.first === "" ? null : new UnsupportedPartError(this.first);
	}
}

// ---------- Gemini parts ----------

const geminiSemanticPartKeys = new Set([
	"functionCall", "function_call", "functionResponse", "function_response",
	"inlineData", "inline_data", "fileData", "file_data",
	"executableCode", "executable_code", "codeExecutionResult", "code_execution_result",
	"toolCall", "tool_call", "toolResponse", "tool_response",
	"audioTranscription", "audio_transcription",
]);

// hasUnsupportedPartPayload mirrors geminicommon.HasUnsupportedPartPayload:
// true when the part carries a payload field outside the supported list.
export function hasUnsupportedPartPayload(part: unknown, supportedFields: string[]): boolean {
	if (!isObject(part)) return false;
	let unsupported = false;
	for (const name of Object.keys(part)) {
		if (!geminiSemanticPartKeys.has(name)) continue;
		if (supportedFields.includes(name)) continue;
		unsupported = true;
		break;
	}
	return unsupported;
}

// geminiPartIsSendable mirrors common.GeminiPartIsSendable on a parsed part.
export function geminiPartIsSendable(part: unknown): boolean {
	if (!isObject(part)) return true;
	const text = part["text"];
	if (typeof text !== "string" || text.trim() !== "") return true;
	for (const key of ["functionCall", "functionResponse", "inlineData", "inline_data", "fileData", "file_data"]) {
		if (part[key] !== undefined) return true;
	}
	return false;
}

export function countSendableGeminiParts(parts: unknown[]): number {
	let count = 0;
	for (const part of parts) if (geminiPartIsSendable(part)) count++;
	return count;
}

export function contentHasGeminiFunctionResponse(content: unknown): boolean {
	const parts = get(content, "parts");
	if (!Array.isArray(parts)) return false;
	return parts.some(
		(p) => isObject(p) && (p["functionResponse"] !== undefined || p["function_response"] !== undefined),
	);
}

// ---------- safety settings ----------

const defaultSafetySettings = [
	{ category: "HARM_CATEGORY_HARASSMENT", threshold: "OFF" },
	{ category: "HARM_CATEGORY_HATE_SPEECH", threshold: "OFF" },
	{ category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "OFF" },
	{ category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "OFF" },
	{ category: "HARM_CATEGORY_CIVIC_INTEGRITY", threshold: "BLOCK_NONE" },
];

export function attachDefaultSafetySettings(root: unknown, path: string): void {
	if (get(root, path) !== undefined || !isObject(root)) return;
	const segs = path.split(".");
	let node: Record<string, unknown> = root;
	for (let i = 0; i < segs.length - 1; i++) {
		const key = segs[i];
		if (!isObject(node[key])) node[key] = {};
		node = node[key] as Record<string, unknown>;
	}
	node[segs[segs.length - 1]] = defaultSafetySettings.map((s) => ({ ...s }));
}

// ---------- thinking ----------

const levelToBudgetMap: Record<string, number> = {
	none: 0,
	auto: -1,
	minimal: 512,
	low: 1024,
	medium: 8192,
	high: 24576,
	xhigh: 32768,
	max: 128000,
};

export function convertLevelToBudget(level: string): [number, boolean] {
	const key = level.toLowerCase();
	if (key in levelToBudgetMap) return [levelToBudgetMap[key], true];
	return [0, false];
}

export function hasLevel(levels: string[], target: string): boolean {
	const t = target.trim().toLowerCase();
	return levels.some((l) => l.trim().toLowerCase() === t);
}

// mapToClaudeEffort mirrors thinking.MapToClaudeEffort.
export function mapToClaudeEffort(level: string, supportsMax: boolean): [string, boolean] {
	const l = level.trim().toLowerCase();
	switch (l) {
		case "": return ["", false];
		case "minimal": return ["low", true];
		case "low":
		case "medium":
		case "high": return [l, true];
		case "xhigh":
		case "max": return [supportsMax ? "max" : "high", true];
		case "auto": return ["high", true];
		default: return ["", false];
	}
}

export function lookupModelInfo(modelName: string, channel: string): ModelThinkingInfo | null {
	void channel;
	const base = modelName.trim();
	const catalog = claudeCatalog[base] ?? sharedCatalog[base];
	if (catalog !== undefined) return catalog;
	// try suffix-stripped forms
	const stripped = base.replace(/\(.*\)$/, "").trim();
	return claudeCatalog[stripped] ?? sharedCatalog[stripped] ?? null;
}

// applyOpenAIGoogleThinkingConfigDoc mirrors thinking.ApplyOpenAIGoogleThinkingConfigDoc.
export function applyOpenAIGoogleThinkingConfigDoc(out: Record<string, unknown>, raw: unknown, thinkingPath: string): boolean {
	const get = (path: string) => getPath(raw, path);
	const extractConfig = (cfg: unknown): [unknown, unknown] => {
		if (!isObject(cfg)) return [undefined, undefined];
		let level: unknown;
		for (const key of ["thinking_level", "thinkingLevel"]) {
			const v = cfg[key];
			if (typeof v === "string" && v.trim().toLowerCase() !== "") {
				level = v.trim().toLowerCase();
				break;
			}
		}
		let budget: unknown;
		for (const key of ["thinking_budget", "thinkingBudget"]) {
			const v = cfg[key];
			if (typeof v === "number") {
				budget = v;
				break;
			}
		}
		return [level, budget];
	};
	const extractGoogle = (google: unknown): [unknown, unknown] => {
		if (!isObject(google)) return [undefined, undefined];
		for (const key of ["thinking_config", "thinkingConfig"]) {
			const [l, b] = extractConfig(google[key]);
			if (l !== undefined || b !== undefined) return [l, b];
		}
		return [undefined, undefined];
	};
	const extractGoogleFields = (getFn: (p: string) => unknown): [unknown, unknown] => {
		const extraBody = getFn("extra_body");
		if (isObject(extraBody)) {
			const [l, b] = extractGoogle(extraBody["google"]);
			if (l !== undefined || b !== undefined) return [l, b];
			const nested = extraBody["extra_body"];
			if (isObject(nested)) {
				const [l2, b2] = extractGoogle(nested["google"]);
				if (l2 !== undefined || b2 !== undefined) return [l2, b2];
			}
		}
		return extractGoogle(getFn("google"));
	};
	const extractGeneration = (getFn: (p: string) => unknown): [unknown, unknown] => {
		for (const [genKey, cfgKeys] of [
			["generationConfig", ["thinkingConfig", "thinking_config"]],
			["generation_config", ["thinking_config", "thinkingConfig"]],
		] as const) {
			const gen = getFn(genKey);
			if (isObject(gen)) {
				for (const key of cfgKeys) {
					const [l, b] = extractConfig(gen[key]);
					if (l !== undefined || b !== undefined) return [l, b];
				}
			}
		}
		return [undefined, undefined];
	};
	const [level, budget] = (() => {
		const g = extractGeneration(get);
		if (g[0] !== undefined || g[1] !== undefined) return g;
		return extractGoogleFields(get);
	})();
	void getPath;
	if (level !== undefined) {
		setDeep(out, thinkingPath, level === "auto" ? { thinkingBudget: -1 } : { thinkingLevel: level });
		return true;
	}
	if (budget !== undefined) {
		setDeep(out, thinkingPath, { thinkingBudget: budget });
		return true;
	}
	return false;
}

function getPath(root: unknown, path: string): unknown {
	return get(root, path);
}

function setDeep(root: unknown, path: string, value: unknown): void {
	const segs = path.split(".");
	let node: Record<string, unknown> = root as Record<string, unknown>;
	for (let i = 0; i < segs.length - 1; i++) {
		const key = segs[i];
		if (!isObject(node[key])) node[key] = {};
		node = node[key] as Record<string, unknown>;
	}
	Object.assign(node[segs[segs.length - 1]] as Record<string, unknown>, value);
}

// ---------- summary config (openai -> claude) ----------

export type SummaryMode = "unspecified" | "enabled" | "disabled";
export type SummaryConfig = { mode: SummaryMode; detail: string };

const SUMMARY_UNSPECIFIED: SummaryConfig = { mode: "unspecified", detail: "" };

function summaryBoolConfig(v: unknown): SummaryConfig | null {
	if (v === true) return { mode: "enabled", detail: "auto" };
	if (v === false) return { mode: "disabled", detail: "" };
	return null;
}

function responsesSummaryConfig(v: unknown): SummaryConfig | null {
	if (v === null) return { mode: "disabled", detail: "" };
	if (typeof v !== "string") return null;
	const raw = v.trim().toLowerCase();
	if (raw === "auto" || raw === "concise" || raw === "detailed") return { mode: "enabled", detail: raw };
	if (raw === "none") return { mode: "disabled", detail: "" };
	return null;
}

// extractOpenAIExplicitSummaryConfig mirrors thinking.ExtractExplicitSummaryConfig
// for format "openai".
export function extractOpenAIExplicitSummaryConfig(raw: unknown): SummaryConfig {
	const getFn = (path: string) => get(raw, path);
	const boolPaths = [
		"extra_body.google.thinking_config.include_thoughts",
		"extra_body.google.thinking_config.includeThoughts",
		"extra_body.google.thinkingConfig.include_thoughts",
		"extra_body.google.thinkingConfig.includeThoughts",
		"extra_body.extra_body.google.thinking_config.include_thoughts",
		"extra_body.extra_body.google.thinking_config.includeThoughts",
		"google.thinking_config.include_thoughts",
		"google.thinking_config.includeThoughts",
		"thinking.includeThoughts",
		"thinking.include_thoughts",
		"reasoning.includeThoughts",
		"reasoning.include_thoughts",
		"generationConfig.thinkingConfig.includeThoughts",
		"generationConfig.thinkingConfig.include_thoughts",
		"generation_config.thinking_config.include_thoughts",
		"generation_config.thinking_config.includeThoughts",
	];
	for (const p of boolPaths) {
		const c = summaryBoolConfig(getFn(p));
		if (c !== null) return c;
	}
	for (const p of ["reasoning.summary", "reasoning.generate_summary"]) {
		const c = responsesSummaryConfig(getFn(p));
		if (c !== null) return c;
	}
	const exclude = summaryBoolConfig(getFn("reasoning.exclude"));
	if (exclude !== null) return exclude;
	const include = summaryBoolConfig(getFn("include_reasoning"));
	if (include !== null) return include;
	const enabled = summaryBoolConfig(getFn("reasoning.enabled"));
	if (enabled !== null) return enabled;
	return SUMMARY_UNSPECIFIED;
}

function claudeThinkingAcceptsDisplay(out: unknown): boolean {
	const type = String(get(out, "thinking.type") ?? "").trim().toLowerCase();
	if (type === "adaptive") return true;
	if (type === "enabled") {
		const budget = get(out, "thinking.budget_tokens");
		if (typeof budget !== "number") return true;
		return budget === -1 || budget > 0;
	}
	return false;
}

function enableClaudeThinkingForSummary(out: Record<string, unknown>, model: string): boolean {
	const base = parseSuffixModelName(model) || parseSuffixModelName(String(out["model"] ?? ""));
	const info = lookupModelInfo(base, "claude");
	if (info === null) return false;
	if (info.thinkingLevels.length > 0) {
		setPathField(out, "thinking.type", "adaptive");
		delField(out, "thinking.budget_tokens");
		return true;
	}
	const budget = info.thinkingMin;
	if (budget <= 0) return false;
	const maxTokens = get(out, "max_tokens");
	if (typeof maxTokens === "number" && maxTokens <= budget) return false;
	setPathField(out, "thinking.type", "enabled");
	setPathField(out, "thinking.budget_tokens", budget);
	return true;
}

function parseSuffixModelName(modelName: string): string {
	const m = modelName.trim();
	const at = m.indexOf("@");
	const noAt = at >= 0 ? m.slice(0, at) : m;
	const paren = noAt.lastIndexOf("(");
	return (paren >= 0 && noAt.endsWith(")") ? noAt.slice(0, paren) : noAt).trim();
}

function setPathField(root: unknown, path: string, value: unknown): void {
	const segs = path.split(".");
	let node: Record<string, unknown> = root as Record<string, unknown>;
	for (let i = 0; i < segs.length - 1; i++) {
		const key = segs[i];
		if (!isObject(node[key])) node[key] = {};
		node = node[key] as Record<string, unknown>;
	}
	node[segs[segs.length - 1]] = value;
}

function delField(root: unknown, path: string): void {
	const segs = path.split(".");
	let node: unknown = root;
	for (let i = 0; i < segs.length - 1; i++) {
		if (!isObject(node)) return;
		node = (node as Record<string, unknown>)[segs[i]];
	}
	if (isObject(node)) delete (node as Record<string, unknown>)[segs[segs.length - 1]];
}

// applyTranslatedSummaryToClaude mirrors thinking.ApplyTranslatedSummaryToClaude
// for sourceFormat "openai".
export function applyTranslatedSummaryToClaude(out: unknown, raw: unknown, model: string): unknown {
	const config = extractOpenAIExplicitSummaryConfig(raw);
	if (config.mode === "unspecified" || !isObject(out)) return out;
	const enabled = config.mode === "enabled";
	let modified = false;
	if (enabled && get(out, "thinking.type") === undefined) {
		modified = enableClaudeThinkingForSummary(out as Record<string, unknown>, model) || modified;
	}
	if (!claudeThinkingAcceptsDisplay(out)) return out;
	let value = "omitted";
	if (enabled) {
		value = "summarized";
		if (String(get(out, "thinking.display") ?? "").trim().toLowerCase() === "updates") value = "updates";
	}
	setPathField(out, "thinking.display", value);
	void modified;
	return out;
}

// ---------- gemini signature replay (approximation) ----------

export const GEMINI_SKIP_THOUGHT_SIGNATURE_VALIDATOR = "skip_thought_signature_validator";
const GEMINI_CONTEXT_ENGINEERING_BYPASS = "context_engineering_is_the_way_to_go";

export function isGeminiThoughtSignatureBypass(sig: string): boolean {
	switch (sig.trim()) {
		case GEMINI_SKIP_THOUGHT_SIGNATURE_VALIDATOR:
		case GEMINI_CONTEXT_ENGINEERING_BYPASS:
			return true;
		default:
			return false;
	}
}

function signaturePayloadWithoutProviderPrefix(raw: string): string {
	const trimmed = raw.trim();
	const hash = trimmed.indexOf("#");
	if (hash >= 0) {
		const prefix = trimmed.slice(0, hash).trim().toLowerCase();
		if (["gemini", "google"].includes(prefix)) return trimmed.slice(hash + 1).trim();
		if (["claude", "anthropic", "cais", "claude-cais", "claude_cais", "ccmax", "claude-code-max", "claude_code_max", "openai", "gpt", "codex", "swe", "sealed"].includes(prefix)) {
			return trimmed.slice(hash + 1).trim();
		}
	}
	return trimmed;
}

function isBase64ish(s: string): boolean {
	if (s === "" || s.length % 4 === 1) return false;
	return /^[A-Za-z0-9+/=_-]+$/.test(s);
}

// geminiReplaySignatureOrBypass approximates sigcompat.GeminiReplaySignatureOrBypass
// for the GeminiFunctionCall block kind: replay Gemini-family signatures,
// replace anything else with the bypass sentinel.
export function geminiReplaySignatureOrBypass(rawSignature: string): string {
	const payload = signaturePayloadWithoutProviderPrefix(rawSignature);
	if (payload === "") return GEMINI_SKIP_THOUGHT_SIGNATURE_VALIDATOR;
	if (isGeminiThoughtSignatureBypass(payload)) return payload;
	if (!isBase64ish(payload)) return GEMINI_SKIP_THOUGHT_SIGNATURE_VALIDATOR;
	// Approximation of the upstream envelope check: accept opaque base64 payloads
	// that are not recognizably foreign. Upstream additionally requires a known
	// protobuf envelope; we cannot classify that cheaply, so valid Gemini
	// signatures pass through and foreign signatures degrade to the bypass.
	return payload;
}

export { openAIInputAudioMimeType };
