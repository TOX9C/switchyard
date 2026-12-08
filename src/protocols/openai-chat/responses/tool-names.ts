// Ported from cliproxy/internal/translator/codex/openai/chat-completions/codex_openai_request.go @ 47f18e4
// (sanitizeToolName, shortenNameIfNeeded, collectRequestToolNames, buildShortNameMap).
import { arr, rec, str, type Rec } from "../../openai-responses/util.ts";

const NAME_LIMIT = 64;

function sanitizeToolName(name: string): string {
	let out = "";
	for (const ch of name) out += /^[a-zA-Z0-9_-]$/.test(ch) ? ch : "_";
	return out;
}

export function shortenToolName(name: string): string {
	const sanitized = sanitizeToolName(name);
	if (sanitized.length <= NAME_LIMIT) return sanitized;
	if (sanitized.startsWith("mcp__")) {
		const idx = sanitized.lastIndexOf("__");
		if (idx > 0) return `mcp__${sanitized.slice(idx + 2)}`.slice(0, NAME_LIMIT);
	}
	return sanitized.slice(0, NAME_LIMIT);
}

// Accepts both Chat Completions ({type, custom:{...}}) and Responses declarations.
export function customToolDefinition(tool: unknown): Rec {
	const custom = rec(tool).custom;
	return typeof custom === "object" && custom !== null && !Array.isArray(custom) ? (custom as Rec) : rec(tool);
}

// Tool names across declarations, tool_choice and assistant tool_calls, in
// first-seen order, so request and response build the same short-name map.
function collectRequestToolNames(body: Rec): string[] {
	const names: string[] = [];
	const add = (name: string): void => {
		if (name !== "" && !names.includes(name)) names.push(name);
	};
	for (const tool of arr(body.tools)) {
		const type = str(rec(tool).type);
		if (type === "function") add(str(rec(rec(tool).function).name));
		else if (type === "custom") add(str(customToolDefinition(tool).name));
	}
	const choice = rec(body.tool_choice);
	if (choice.type === "function") add(str(rec(choice.function).name) || str(choice.name));
	else if (choice.type === "custom") add(str(customToolDefinition(choice).name));
	for (const message of arr(body.messages)) {
		if (rec(message).role !== "assistant") continue;
		for (const call of arr(rec(message).tool_calls)) {
			add(str(rec(rec(call).function).name) || str(rec(rec(call).custom).name));
		}
	}
	return names;
}

function uniqueName(candidate: string, used: ReadonlySet<string>): string {
	if (!used.has(candidate)) return candidate;
	for (let i = 1; ; i++) {
		const suffix = `_${i}`;
		const name = candidate.slice(0, Math.max(0, NAME_LIMIT - suffix.length)) + suffix;
		if (!used.has(name)) return name;
	}
}

// original name -> unique short name (<= 64 chars)
export function buildShortNameMap(body: Rec): ReadonlyMap<string, string> {
	const used = new Set<string>();
	const out = new Map<string, string>();
	for (const name of collectRequestToolNames(body)) {
		const short = uniqueName(shortenToolName(name), used);
		used.add(short);
		out.set(name, short);
	}
	return out;
}

// short name -> original name, for restoring names in responses
export function buildReverseNameMap(clientRequest: unknown): ReadonlyMap<string, string> {
	const out = new Map<string, string>();
	for (const [original, short] of buildShortNameMap(rec(clientRequest))) out.set(short, original);
	return out;
}
