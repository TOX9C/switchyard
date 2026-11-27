// Ported from cliproxy/internal/translator/claude/claude passthrough behavior @ 47f18e4
// anthropic -> anthropic: body passes through unchanged; the stream translator
// watches for message_stop and accumulates usage from message_start/message_delta.

import type { RawUsage, StreamEnd, StreamTranslator, TranslateContext } from "../types.ts";
import type { SseEvent } from "../sse.ts";
import { getPath, isRecord, parseBody } from "./shared/json.ts";

const g = getPath;

function asNum(v: unknown): number {
	return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

class AnthropicPassthroughStream implements StreamTranslator {
	private sawMessageStop = false;
	private usage: Record<string, unknown> | null = null;
	private ctx: TranslateContext;

	constructor(ctx: TranslateContext) {
		this.ctx = ctx;
	}

	push(event: SseEvent): SseEvent[] {
		const data = event.data.startsWith("data:") ? event.data.slice(5).trim() : event.data.trim();
		if (data === "" || data === "[DONE]") return [];
		let root: unknown;
		try {
			root = JSON.parse(data);
		} catch {
			return [];
		}
		if (!isRecord(root)) return [];
		switch (root.type) {
			case "message_start": {
				const u = g(root, "message.usage");
				if (isRecord(u)) {
					this.usage = {
						input_tokens: asNum(u.input_tokens),
						output_tokens: asNum(u.output_tokens),
					};
					for (const key of ["cache_read_input_tokens", "cache_creation_input_tokens"]) {
						if (typeof u[key] === "number") this.usage[key] = u[key];
					}
				}
				break;
			}
			case "message_delta": {
				const u = g(root, "usage");
				if (isRecord(u)) {
					if (this.usage === null) this.usage = { input_tokens: 0, output_tokens: 0 };
					for (const key of ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"]) {
						if (typeof u[key] === "number") this.usage[key] = u[key];
					}
				}
				break;
			}
			case "message_stop":
				this.sawMessageStop = true;
				break;
		}
		return [];
	}

	finish(): StreamEnd {
		const usage: RawUsage | null = this.usage === null ? null : { protocol: "anthropic", usage: this.usage };
		return { events: [], terminated: this.sawMessageStop, usage };
	}
}

export function anthropicPassthroughRequest(body: unknown): unknown {
	return parseBody(body);
}

export function anthropicPassthroughResponse(body: unknown): { body: unknown; usage: RawUsage | null } {
	const root = parseBody(body);
	const usage = g(root, "usage");
	return {
		body: root,
		usage: isRecord(usage) ? { protocol: "anthropic", usage } : null,
	};
}

export function anthropicPassthroughStream(ctx: TranslateContext): StreamTranslator {
	return new AnthropicPassthroughStream(ctx);
}
