import { rec, type Rec } from "../protocols/util.ts";

export interface ReasoningCache {
	put(sessionKey: string, fields: unknown): void;
	get(sessionKey: string): unknown | null;
}

export function createReasoningCache(opts: {
	maxEntries: number;
	ttlMs: number;
	now: () => number;
}): ReasoningCache {
	const { maxEntries, ttlMs, now } = opts;
	const map = new Map<string, { value: unknown; expiresAt: number }>();

	const DROP = Symbol("drop");

	const isEmpty = (v: unknown): boolean =>
		typeof v === "object" && v !== null && Object.keys(v as Rec).length === 0;

	// Keeps only provider-required reasoning fields:
	//   - Anthropic thinking blocks -> { type, thinking, signature }
	//   - Gemini thought parts      -> { thought, thoughtSignature }
	//   - chat fields               -> reasoning_content / reasoning_signature
	// Everything else, especially message text, is dropped.
	const sanitize = (v: unknown): unknown => {
		if (Array.isArray(v)) {
			const out = v
				.map(sanitize)
				.filter((x) => x !== DROP && !isEmpty(x) && !(Array.isArray(x) && x.length === 0));
			return out.length > 0 ? out : DROP;
		}
		if (typeof v === "object" && v !== null) {
			const o = v as Rec;
			if (o.type === "thinking") {
				const out: Rec = { type: "thinking" };
				if (typeof o.thinking === "string") out.thinking = o.thinking;
				if (typeof o.signature === "string") out.signature = o.signature;
				return out;
			}
			if (o.thought === true || typeof o.thoughtSignature === "string") {
				const out: Rec = {};
				if (o.thought === true) out.thought = true;
				if (typeof o.thoughtSignature === "string") {
					out.thoughtSignature = o.thoughtSignature;
				}
				return out;
			}
			const out: Rec = {};
			for (const [k, val] of Object.entries(o)) {
				if (k === "reasoning_content" || k === "reasoning_signature") {
					if (typeof val === "string") out[k] = val;
					continue;
				}
				const s = sanitize(val);
				if (s !== DROP) out[k] = s;
			}
			return Object.keys(out).length > 0 ? out : DROP;
		}
		return DROP;
	};

	return {
		put(sessionKey, fields) {
			const s = sanitize(fields);
			map.delete(sessionKey);
			map.set(sessionKey, {
				value: s === DROP ? {} : s,
				expiresAt: now() + ttlMs,
			});
			while (map.size > maxEntries) {
				const oldest = map.keys().next().value;
				if (oldest === undefined) break;
				map.delete(oldest);
			}
		},
		get(sessionKey) {
			const entry = map.get(sessionKey);
			if (entry === undefined) return null;
			if (entry.expiresAt <= now()) {
				map.delete(sessionKey);
				return null;
			}
			// Refresh recency for LRU ordering.
			map.delete(sessionKey);
			map.set(sessionKey, entry);
			return entry.value;
		},
	};
}
