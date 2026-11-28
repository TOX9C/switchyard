// Ported from cliproxy/internal/runtime/executor/kimi_executor.go @ 47f18e4
// (normalizeKimiUpstreamModel, normalizeKimiToolMessageLinks,
// normalizeKimiTools, normalizeKimiParametersSchema, normalizeKimiTemperature).
// Upstream mutates an ojson document; here the request body is already a
// parsed object, so the same rules run on plain values and return a new body.
import { parseSuffix } from "../protocols/anthropic/shared/thinking.ts";
import { inlineLocalRefsForClean } from "../protocols/openai-chat/schema-inline-refs.ts";

type Rec = Record<string, unknown>;

function isRecord(value: unknown): value is Rec {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

const KIMI_REASONING_UNAVAILABLE = "[reasoning unavailable]";

function stripKimiPrefix(model: string): string {
	const trimmed = model.trim();
	return trimmed.toLowerCase().startsWith("kimi-") ? trimmed.slice(5) : trimmed;
}

// Canonical upstream model id: "kimi-" prefix and "[1m]" stripped, known
// aliases remapped, thinking suffix preserved (e.g. "k3(1024)").
export function normalizeKimiUpstreamModel(model: string): string {
	const parsed = parseSuffix(model.trim());
	let base = parsed.modelName.trim().toLowerCase();
	if (base.endsWith("[1m]")) base = base.slice(0, -"[1m]".length);
	let normalized: string;
	switch (base) {
		case "kimi-k2.8":
		case "k2.8":
		case "kimi-k2.8-code":
		case "k2.8-code":
		case "kimi-k2.8-preview":
		case "k2.8-preview":
		case "kimi-k2.7-code":
		case "k2.7-code":
		case "kimi-for-coding":
		case "for-coding":
			normalized = "kimi-for-coding";
			break;
		case "kimi-k2.7-code-highspeed":
		case "k2.7-code-highspeed":
		case "kimi-for-coding-highspeed":
		case "for-coding-highspeed":
			normalized = "kimi-for-coding-highspeed";
			break;
		default:
			normalized = stripKimiPrefix(base);
	}
	return parsed.hasSuffix ? `${normalized}(${parsed.rawSuffix})` : normalized;
}

function isUsableKimiReasoning(reasoning: unknown): reasoning is string {
	if (typeof reasoning !== "string") return false;
	const trimmed = reasoning.trim();
	return trimmed !== "" && trimmed !== KIMI_REASONING_UNAVAILABLE;
}

function hasKimiToolCalls(msg: Rec): boolean {
	return Array.isArray(msg["tool_calls"]) && (msg["tool_calls"] as unknown[]).length > 0;
}

function hasKimiLegacyFunctionCall(msg: Rec): boolean {
	const fn = msg["function_call"];
	if (fn === undefined || fn === null) return false;
	if (isRecord(fn) && Object.keys(fn).length === 0) return false;
	return !(typeof fn === "string" && fn.trim() === "");
}

function hasKimiAssistantReasoning(msg: Rec): boolean {
	return typeof msg["reasoning_content"] === "string" && (msg["reasoning_content"] as string).trim() !== "";
}

function contentPartEmpty(part: unknown): boolean {
	if (part === undefined || part === null) return true;
	if (typeof part === "string") return part.trim() === "";
	if (!isRecord(part)) return false;
	if ("text" in part) return typeof part.text !== "string" || part.text.trim() === "";
	if (part.type === "text") return true;
	return Object.keys(part).length === 0;
}

function isKimiAssistantContentEmpty(content: unknown): boolean {
	if (content === undefined || content === null) return true;
	if (typeof content === "string") return content.trim() === "";
	if (!Array.isArray(content)) return false;
	return content.every(contentPartEmpty);
}

function shouldDropKimiAssistantMessage(msg: Rec): boolean {
	if (msg["role"] !== "assistant") return false;
	if (hasKimiToolCalls(msg) || hasKimiLegacyFunctionCall(msg) || hasKimiAssistantReasoning(msg)) return false;
	return isKimiAssistantContentEmpty(msg["content"]);
}

function fallbackAssistantReasoning(msg: Rec, hasLatest: boolean, latest: string): string {
	if (hasLatest && isUsableKimiReasoning(latest)) return latest;
	const content = msg["content"];
	if (typeof content === "string" && content.trim() !== "") return content.trim();
	if (Array.isArray(content)) {
		const texts = content
			.map((part) => (isRecord(part) && typeof part.text === "string" ? part.text.trim() : ""))
			.filter((text) => text !== "");
		if (texts.length > 0) return texts.join("\n");
	}
	return KIMI_REASONING_UNAVAILABLE;
}

// Moonshot rejects tool-result messages without a resolvable tool_call_id and
// assistant tool-call messages without reasoning_content. Rebuild `messages`
// with the upstream's inference rules applied.
export function normalizeKimiToolMessageLinks(body: Rec): Rec {
	const messages = body["messages"];
	if (!Array.isArray(messages)) return body;

	const dropped = new Set<number>();
	const patches = new Map<number, Rec>();
	const pending: string[] = [];
	let latestReasoning = "";
	let hasLatestReasoning = false;

	const removePending = (id: string): void => {
		const idx = pending.indexOf(id);
		if (idx >= 0) pending.splice(idx, 1);
	};
	const patch = (index: number, key: string, value: string): void => {
		const existing = patches.get(index) ?? {};
		patches.set(index, { ...existing, [key]: value });
	};

	messages.forEach((raw, msgIndex) => {
		if (!isRecord(raw)) return;
		if (shouldDropKimiAssistantMessage(raw)) {
			dropped.add(msgIndex);
			return;
		}
		const role = typeof raw["role"] === "string" ? raw["role"].trim() : "";
		if (role === "assistant") {
			const reasoning = raw["reasoning_content"];
			if (isUsableKimiReasoning(reasoning)) {
				latestReasoning = reasoning;
				hasLatestReasoning = true;
			}
			const toolCalls = raw["tool_calls"];
			if (Array.isArray(toolCalls) && toolCalls.length > 0) {
				if (!isUsableKimiReasoning(reasoning)) {
					patch(msgIndex, "reasoning_content", fallbackAssistantReasoning(raw, hasLatestReasoning, latestReasoning));
				}
				for (const call of toolCalls) {
					if (isRecord(call) && typeof call.id === "string" && call.id.trim() !== "") {
						pending.push(call.id.trim());
					}
				}
			}
			return;
		}
		if (role !== "tool") return;
		let toolCallId = typeof raw["tool_call_id"] === "string" ? raw["tool_call_id"].trim() : "";
		if (toolCallId === "" && typeof raw["call_id"] === "string" && raw["call_id"].trim() !== "") {
			toolCallId = raw["call_id"].trim();
			patch(msgIndex, "tool_call_id", toolCallId);
		}
		if (toolCallId === "" && pending.length === 1) {
			toolCallId = pending[0] ?? "";
			patch(msgIndex, "tool_call_id", toolCallId);
		}
		if (toolCallId !== "") removePending(toolCallId);
	});

	if (dropped.size === 0 && patches.size === 0) return body;
	const next = messages
		.map((raw, index) => {
			if (dropped.has(index)) return null;
			const changes = patches.get(index);
			if (changes === undefined || !isRecord(raw)) return raw;
			return { ...raw, ...changes };
		})
		.filter((item) => item !== null);
	return { ...body, messages: next };
}

// Inline local $refs, drop $defs/definitions, and force an explicit
// type: "object" on tool parameter schemas (Moonshot requirement).
function normalizeKimiParametersSchema(params: Rec): Rec {
	const raw = JSON.stringify(params);
	const inlined = inlineLocalRefsForClean(raw);
	const schema: Rec = isRecord(inlined) ? { ...(inlined as Rec) } : { ...params };
	delete schema["$defs"];
	delete schema["definitions"];
	if (schema["type"] === undefined) schema["type"] = "object";
	return schema;
}

function normalizeKimiToolItem(item: unknown, isTools: boolean): unknown {
	if (!isRecord(item)) return item;
	let out = item;
	if (isTools && item["type"] === "namespace") {
		for (const key of ["tools", "children"]) {
			if (Array.isArray(item[key])) {
				out = { ...out, [key]: (item[key] as unknown[]).map((nested) => normalizeKimiToolItem(nested, true)) };
			}
		}
	}
	const current = isRecord(out) ? out : item;
	const paramPath =
		isTools && isRecord(current["function"]) && isRecord((current["function"] as Rec)["parameters"])
			? (["function", "parameters"] as const)
			: isRecord(current["parameters"])
				? (["parameters"] as const)
				: null;
	if (paramPath === null) return out;
	const params = paramPath[0] === "function" ? (current["function"] as Rec)["parameters"] : current["parameters"];
	const normalized = normalizeKimiParametersSchema(params as Rec);
	if (paramPath[0] === "function") {
		return { ...out, function: { ...(current["function"] as Rec), parameters: normalized } };
	}
	return { ...out, parameters: normalized };
}

function normalizeKimiToolArray(items: unknown, isTools: boolean): unknown {
	if (!Array.isArray(items) || items.length === 0) return items;
	return items.map((item) => normalizeKimiToolItem(item, isTools));
}

// Normalize `tools`, legacy `functions`, and Responses-API nested tool lists.
export function normalizeKimiTools(body: Rec): Rec {
	const out: Rec = { ...body };
	if (Array.isArray(out["tools"])) out["tools"] = normalizeKimiToolArray(out["tools"], true);
	if (Array.isArray(out["functions"])) out["functions"] = normalizeKimiToolArray(out["functions"], false);
	const input = out["input"];
	if (Array.isArray(input)) {
		out["input"] = input.map((item) => {
			if (!isRecord(item)) return item;
			const type = typeof item["type"] === "string" ? item["type"].trim() : "";
			if ((type === "additional_tools" || type === "tool_search_output") && Array.isArray(item["tools"])) {
				return { ...item, tools: normalizeKimiToolArray(item["tools"], true) };
			}
			return item;
		});
	}
	return out;
}

// Moonshot enforces strict temperatures: thinking disabled accepts only 0.6,
// anything else only 1.0. An invalid client value is dropped so the upstream
// applies its own default instead of failing with 400.
export function normalizeKimiTemperature(body: Rec): Rec {
	if (body["temperature"] === undefined) return body;
	const thinkingType = isRecord(body["thinking"]) && typeof body["thinking"]["type"] === "string"
		? (body["thinking"] as Rec)["type"]
		: "";
	const temperature = body["temperature"];
	const expected = typeof thinkingType === "string" && thinkingType.toLowerCase() === "disabled" ? 0.6 : 1.0;
	if (typeof temperature === "number" && temperature === expected) return body;
	const out = { ...body };
	delete out["temperature"];
	return out;
}
