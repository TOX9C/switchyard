// Ported from cliproxy/internal/translator/codex/{openai/chat-completions,claude}
// shortenCodexCallIDIfNeeded @ 47f18e4
import { createHash } from "node:crypto";

const CALL_ID_LIMIT = 64;

// Codex rejects call_id values longer than 64 characters.
export function shortenCodexCallId(id: string): string {
	if (id.length <= CALL_ID_LIMIT) return id;
	const suffix = `_${createHash("sha256").update(id).digest("hex").slice(0, 16)}`;
	return id.slice(0, CALL_ID_LIMIT - suffix.length) + suffix;
}
