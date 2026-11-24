import { createHash } from "node:crypto";
import type { ChatRequest } from "../protocols/index.ts";
import { rec, str } from "../protocols/util.ts";

const SESSION_HEADERS = ["x-session-id", "x-omniroute-session", "session-id"] as const;

// Conversation affinity key. Priority: explicit session headers, then the
// OpenAI prompt_cache_key passthrough, then a fingerprint of the leading
// system/developer messages plus the first user message (later turns do not
// change it, so a conversation keeps one account).
export function sessionKey(
	headers: Readonly<Record<string, string | string[] | undefined>>,
	chat: ChatRequest,
): string | null {
	for (const name of SESSION_HEADERS) {
		const raw = headers[name];
		const v = Array.isArray(raw) ? raw[0] : raw;
		if (typeof v !== "string") continue;
		const t = v.trim().slice(0, 128);
		if (t !== "") return `h:${t}`;
	}

	const pck = chat.prompt_cache_key;
	if (typeof pck === "string" && pck.trim() !== "") return `p:${pck.trim().slice(0, 128)}`;

	const messages = chat.messages;
	if (!Array.isArray(messages)) return null;
	const systemTexts: unknown[] = [];
	let firstUser: unknown;
	let foundUser = false;
	for (const mRaw of messages) {
		const m = rec(mRaw);
		const role = str(m.role);
		if (!foundUser && (role === "system" || role === "developer")) {
			systemTexts.push(m.content);
			continue;
		}
		if (!foundUser && role === "user") {
			firstUser = m.content;
			foundUser = true;
		}
	}
	if (!foundUser) return null;
	const hex = createHash("sha256")
		.update(JSON.stringify([systemTexts, firstUser]))
		.digest("hex");
	return `f:${hex}`;
}
