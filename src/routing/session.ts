// Ported from cliproxy/sdk/cliproxy/session/info.go @ 47f18e4
// (ExtractSessionInfo precedence) and cliproxy/sdk/cliproxy/auth/selector.go
// @ 47f18e4 (extractMessageHashIDs), reduced to the session signals the
// Switchyard pipeline consumes. The content hash uses SHA-256 per the port
// brief instead of upstream's FNV-1a.
import { createHash } from "node:crypto";

export type Headers = Readonly<Record<string, string | readonly string[] | undefined>>;

function isControlChar(value: string): boolean {
	for (const char of value) {
		const code = char.codePointAt(0)!;
		if (code < 0x20 || code === 0x7f) return true;
	}
	return false;
}

// NormalizeExplicitID port: opaque printable IDs up to 256 bytes survive;
// control characters and oversized values are rejected.
function normalizeExplicitID(raw: string): string {
	if (isControlChar(raw)) return "";
	const trimmed = raw.trim();
	if (trimmed === "" || new TextEncoder().encode(trimmed).length > 256) return "";
	return trimmed;
}

function headerValues(headers: Headers, name: string): string[] {
	const values: string[] = [];
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() !== name.toLowerCase() || value === undefined) continue;
		for (const item of Array.isArray(value) ? value : [value]) {
			const normalized = normalizeExplicitID(item);
			if (normalized !== "") values.push(normalized);
		}
	}
	return values;
}

function headerValue(headers: Headers, name: string): string {
	return headerValues(headers, name)[0] ?? "";
}

function firstHeaderValue(headers: Headers, names: readonly string[]): string {
	for (const name of names) {
		const value = headerValue(headers, name);
		if (value !== "") return value;
	}
	return "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getPath(root: unknown, path: string): unknown {
	let current: unknown = root;
	for (const key of path.split(".")) {
		if (!isRecord(current)) return undefined;
		current = current[key];
	}
	return current;
}

function pathString(root: unknown, path: string): string {
	const value = getPath(root, path);
	return typeof value === "string" ? value : "";
}

// bodyRoots mirrors upstream's root/request split: a nested "request" object
// is consulted only when the payload has no top-level "contents".
function bodyRoots(body: unknown): { root: unknown; req: unknown; nested: boolean } {
	if (!isRecord(body)) return { root: body, req: body, nested: false };
	const req = body["request"];
	const nested = isRecord(req) && getPath(body, "contents") === undefined;
	return { root: body, req: nested ? req : body, nested };
}

function firstPathString(roots: { root: unknown; req: unknown; nested: boolean }, paths: readonly string[]): string {
	for (const path of paths) {
		const value = normalizeExplicitID(pathString(roots.root, path));
		if (value !== "") return value;
		if (roots.nested) {
			const nestedValue = normalizeExplicitID(pathString(roots.req, path));
			if (nestedValue !== "") return nestedValue;
		}
	}
	return "";
}

const SESSION_SEGMENT_REPLACER: ReadonlyArray<readonly [string, string]> = [
	[":agent~", ":agent~~"],
	[":agent:", ":agent~;"],
];

function encodeSessionSegment(raw: string): string {
	if (!raw.includes(":agent")) return raw;
	let out = raw;
	for (const [from, to] of SESSION_SEGMENT_REPLACER) {
		out = out.split(from).join(to);
	}
	return out;
}

const LEGACY_CLAUDE_SESSION = /_session_([a-f0-9-]+)$/;

// ClaudeMetadataIdentities port, session fields only.
function claudeMetadataSessionID(body: unknown): string {
	const { root, req, nested } = bodyRoots(body);
	let userID = pathString(root, "metadata.user_id").trim();
	if (userID === "" && nested) userID = pathString(req, "metadata.user_id").trim();
	if (userID === "") return "";
	if (userID.startsWith("{")) {
		try {
			const parsed: unknown = JSON.parse(userID);
			if (isRecord(parsed)) {
				const sid = normalizeExplicitID(typeof parsed["session_id"] === "string" ? parsed["session_id"] : "");
				if (sid !== "") return sid;
			}
		} catch {
			// fall through to the legacy suffix form
		}
	}
	const match = LEGACY_CLAUDE_SESSION.exec(userID);
	return match === null ? "" : normalizeExplicitID(match[1] ?? "");
}

function parseJSONHeader(headers: Headers, name: string): Record<string, unknown> | null {
	const raw = headerValue(headers, name);
	if (raw === "") return null;
	try {
		const parsed: unknown = JSON.parse(raw);
		return isRecord(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

const BODY_SESSION_PATHS = [
	"session_id",
	"sessionId",
	"sessionID",
	"child_session_id",
	"childSessionId",
	"metadata.session_id",
	"metadata.sessionId",
	"metadata.sessionID",
	"metadata.child_session_id",
	"extra_body.session_id",
	"extra_body.sessionId",
	"extra_body.sessionID",
] as const;

const BODY_THREAD_PATHS = ["thread_id", "threadId", "metadata.thread_id"] as const;

const BODY_TASK_PATHS = [
	"task_id",
	"taskId",
	"taskID",
	"metadata.task_id",
	"metadata.taskId",
	"metadata.taskID",
	"extra_body.task_id",
	"extra_body.taskId",
	"extra_body.taskID",
] as const;

const BODY_CONVERSATION_PATHS = [
	"conversation_id",
	"conversationId",
	"chat_id",
	"chatId",
	"metadata.conversation_id",
	"extra_body.conversation_id",
] as const;

// ExtractSessionInfo port, reduced to primary session identity. Order follows
// upstream: explicit client headers first (Claude, Codex, agy, generic,
// OpenCode, slot, task, conversation, thread, client-request), then body
// signals (gemini cache, thread, session, task, prompt_cache_key,
// conversation, metadata.user_id, legacy conversation ids).
export function sessionId(headers: Headers, body: unknown): string {
	const prefixed = (names: readonly string[], prefix: string): string => {
		const value = firstHeaderValue(headers, names);
		return value === "" ? "" : `${prefix}${value}`;
	};

	// 1-2. Claude Code: session header, then metadata.user_id session.
	let id = prefixed(["X-Claude-Code-Session-Id"], "claude:");
	if (id === "") {
		const meta = claudeMetadataSessionID(body);
		if (meta !== "") id = `claude:${meta}`;
	}
	// 3. Codex session/thread headers and turn metadata.
	if (id === "") {
		const turnMeta = parseJSONHeader(headers, "X-Codex-Turn-Metadata");
		const sid =
			firstHeaderValue(headers, ["Session-Id", "Session_id"]) ||
			normalizeExplicitID(typeof turnMeta?.["session_id"] === "string" ? turnMeta["session_id"] : "");
		const tid =
			firstHeaderValue(headers, ["Thread-Id", "Thread_id"]) ||
			normalizeExplicitID(typeof turnMeta?.["thread_id"] === "string" ? turnMeta["thread_id"] : "");
		if (sid !== "" || tid !== "") id = `codex:${sid !== "" ? sid : tid}`;
	}
	// 4-11. Remaining explicit headers in upstream order.
	id = id || prefixed(["X-Http-Session-Id"], "agy:");
	id = id || prefixed(["X-Session-ID"], "header:");
	id = id || prefixed(["X-Session-Affinity"], "affinity:");
	id = id || prefixed(["X-Slot-Session-Id"], "slot:");
	id = id || prefixed(["X-Task-ID", "X-Task-Id"], "task:");
	id = id || prefixed(["X-Conversation-Id"], "conv:");
	id = id || prefixed(["X-Thread-Id"], "thread:");
	id = id || prefixed(["X-Client-Request-Id"], "clientreq:");
	if (id !== "") return id;

	// 12. Body signals.
	const roots = bodyRoots(body);
	for (const cachePath of ["cachedContent", "cached_content"] as const) {
		const cacheID = firstPathString(roots, [cachePath]);
		if (cacheID !== "") return `geminicache:${cacheID}`;
	}
	const threadBody = firstPathString(roots, BODY_THREAD_PATHS);
	if (threadBody !== "") return `thread:${encodeSessionSegment(threadBody)}`;
	const sessionBody = firstPathString(roots, BODY_SESSION_PATHS);
	if (sessionBody !== "") return `session:${encodeSessionSegment(sessionBody)}`;
	const taskBody = firstPathString(roots, BODY_TASK_PATHS);
	if (taskBody !== "") return `task:${encodeSessionSegment(taskBody)}`;
	const pck = firstPathString(roots, ["prompt_cache_key", "promptCacheKey"]);
	if (pck !== "") return `pck:${pck}`;
	const conversation = getPath(roots.root, "conversation") ?? (roots.nested ? getPath(roots.req, "conversation") : undefined);
	if (isRecord(conversation)) {
		const cid = normalizeExplicitID(typeof conversation["id"] === "string" ? conversation["id"] : "");
		if (cid !== "") return `conv:${encodeSessionSegment(cid)}`;
	} else if (typeof conversation === "string") {
		const cid = normalizeExplicitID(conversation);
		if (cid !== "") return `conv:${encodeSessionSegment(cid)}`;
	}
	const userID = firstPathString(roots, ["metadata.user_id"]);
	if (userID !== "") return `user:${userID}`;
	const convBody = firstPathString(roots, BODY_CONVERSATION_PATHS);
	if (convBody !== "") return `conv:${encodeSessionSegment(convBody)}`;
	// 13. Content hash fallback: system prompt plus first user message.
	return messageHashID(body);
}

function truncate(value: string, maxLen: number): string {
	return value.length > maxLen ? value.slice(0, maxLen) : value;
}

function messageContentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const texts: string[] = [];
	for (const part of content) {
		if (isRecord(part) && part["type"] === "text" && typeof part["text"] === "string" && part["text"] !== "") {
			texts.push(part["text"]);
		}
	}
	return texts.join(" ");
}

function responsesContentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const texts: string[] = [];
	for (const part of content) {
		if (!isRecord(part)) continue;
		const type = part["type"];
		if (type === "input_text" || type === "output_text" || type === "text") {
			if (typeof part["text"] === "string" && part["text"] !== "") texts.push(part["text"]);
		}
	}
	return texts.join(" ");
}

function firstText(parts: unknown): string {
	if (!Array.isArray(parts)) return "";
	for (const part of parts) {
		if (isRecord(part) && typeof part["text"] === "string" && part["text"] !== "") return part["text"];
	}
	return "";
}

// extractMessageHashIDs port: first system prompt, first user message and
// first assistant message across the OpenAI/Claude, Gemini and Responses
// body shapes, each truncated to 100 chars.
function messageHashID(body: unknown): string {
	if (!isRecord(body)) return "";
	let systemPrompt = "";
	let firstUserMsg = "";
	let firstAssistantMsg = "";

	const messages = body["messages"];
	if (Array.isArray(messages)) {
		for (const raw of messages) {
			if (!isRecord(raw)) continue;
			const content = messageContentText(raw["content"]);
			if (content === "") continue;
			switch (raw["role"]) {
				case "system":
					if (systemPrompt === "") systemPrompt = truncate(content, 100);
					break;
				case "user":
					if (firstUserMsg === "") firstUserMsg = truncate(content, 100);
					break;
				case "assistant":
					if (firstAssistantMsg === "") firstAssistantMsg = truncate(content, 100);
					break;
			}
			if (systemPrompt !== "" && firstUserMsg !== "" && firstAssistantMsg !== "") break;
		}
	}

	if (systemPrompt === "") {
		const topSystem = body["system"];
		if (Array.isArray(topSystem)) {
			systemPrompt = truncate(firstText(topSystem), 100);
		} else if (typeof topSystem === "string") {
			systemPrompt = truncate(topSystem, 100);
		}
	}

	if (systemPrompt === "" && firstUserMsg === "") {
		const sysInstr = getPath(body, "systemInstruction.parts");
		if (Array.isArray(sysInstr)) systemPrompt = truncate(firstText(sysInstr), 100);

		const contents = body["contents"];
		if (Array.isArray(contents)) {
			for (const raw of contents) {
				if (!isRecord(raw)) continue;
				const parts = raw["parts"];
				if (!Array.isArray(parts)) continue;
				for (const part of parts) {
					if (!isRecord(part) || typeof part["text"] !== "string" || part["text"] === "") continue;
					const role = raw["role"];
					if (role === "user" && firstUserMsg === "") firstUserMsg = truncate(part["text"], 100);
					if (role === "model" && firstAssistantMsg === "") firstAssistantMsg = truncate(part["text"], 100);
					break;
				}
				if (firstUserMsg !== "" && firstAssistantMsg !== "") break;
			}
		}
	}

	if (systemPrompt === "" && firstUserMsg === "") {
		const instructions = body["instructions"];
		if (typeof instructions === "string" && instructions !== "") {
			systemPrompt = truncate(instructions, 100);
		}
		const input = body["input"];
		if (Array.isArray(input)) {
			for (const raw of input) {
				if (!isRecord(raw)) continue;
				const itemType = typeof raw["type"] === "string" ? raw["type"] : "";
				if (itemType === "reasoning") continue;
				if (itemType !== "" && itemType !== "message") continue;
				const role = typeof raw["role"] === "string" ? raw["role"] : "";
				if (itemType === "" && role === "") continue;
				const content = raw["content"];
				const text = typeof content === "string" ? content : responsesContentText(content);
				if (text === "") continue;
				if (role === "developer" || role === "system") {
					if (systemPrompt === "") systemPrompt = truncate(text, 100);
				} else if (role === "user") {
					if (firstUserMsg === "") firstUserMsg = truncate(text, 100);
				} else if (role === "assistant") {
					if (firstAssistantMsg === "") firstAssistantMsg = truncate(text, 100);
				}
				if (firstUserMsg !== "" && firstAssistantMsg !== "") break;
			}
		}
	}

	if (firstUserMsg === "") return "";

	const hash = createHash("sha256");
	if (systemPrompt !== "") hash.update(`sys:${systemPrompt}\n`);
	hash.update(`usr:${firstUserMsg}\n`);
	if (firstAssistantMsg !== "") hash.update(`ast:${firstAssistantMsg}\n`);
	return `msg:${hash.digest("hex")}`;
}
