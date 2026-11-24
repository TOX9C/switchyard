import type { FastifyReply } from "fastify";
import type { Connection, KeyPolicy, KeyStrategy, UpstreamProtocol } from "../domain/types.ts";

export const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;

export const COMPATIBLE_KINDS = [
	"openai-compatible",
	"openai-responses-compatible",
	"anthropic-compatible",
] as const;

export const KEY_STRATEGIES: readonly KeyStrategy[] = [
	"least-used",
	"priority",
	"fill-first",
	"round-robin",
	"random",
];

export const UPSTREAM_PROTOCOLS: readonly UpstreamProtocol[] = [
	"openai-chat",
	"openai-responses",
	"anthropic",
	"antigravity",
	"gemini",
];

export const USAGE_BREAKDOWNS = ["provider", "model", "connection", "clientProtocol"] as const;
export type UsageBreakdown = (typeof USAGE_BREAKDOWNS)[number];

export type ParseResult<T> = { ok: true; value: T } | { ok: false; message: string };

export function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function sendError(
	reply: FastifyReply,
	status: number,
	code: string,
	message: string,
) {
	return reply.code(status).send({ error: { code, message } });
}

export function isHttpUrl(v: unknown): v is string {
	if (typeof v !== "string" || v === "") return false;
	try {
		const u = new URL(v);
		return u.protocol === "http:" || u.protocol === "https:";
	} catch {
		return false;
	}
}

export function parseName(raw: unknown): ParseResult<string> {
	if (typeof raw !== "string" || raw.trim() === "" || raw.length > 128) {
		return { ok: false, message: "name must be a non-empty string up to 128 chars" };
	}
	return { ok: true, value: raw };
}

export function parseLabel(raw: unknown): ParseResult<string> {
	if (typeof raw !== "string" || raw.length === 0 || raw.length > 64) {
		return { ok: false, message: "label must be a non-empty string up to 64 chars" };
	}
	return { ok: true, value: raw };
}

// keyPolicy fields are optional and merge over `base`; every present field is
// range-checked, so callers pass DEFAULT_KEY_POLICY on create and the existing
// policy on update.
export function parseKeyPolicy(raw: unknown, base: KeyPolicy): ParseResult<KeyPolicy> {
	if (raw === undefined) return { ok: true, value: { ...base } };
	if (!isRecord(raw)) return { ok: false, message: "keyPolicy must be an object" };
	const p: KeyPolicy = { ...base };
	if (raw.strategy !== undefined) {
		if (
			typeof raw.strategy !== "string" ||
			!KEY_STRATEGIES.includes(raw.strategy as KeyStrategy)
		) {
			return {
				ok: false,
				message: `keyPolicy.strategy must be one of ${KEY_STRATEGIES.join(", ")}`,
			};
		}
		p.strategy = raw.strategy as KeyStrategy;
	}
	const int = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);
	const bounded = (v: unknown, lo: number, hi: number): boolean =>
		int(v) && v >= lo && v <= hi;
	if (raw.stickyLimit !== undefined) {
		if (!bounded(raw.stickyLimit, 1, 1000))
			return { ok: false, message: "keyPolicy.stickyLimit must be an integer 1..1000" };
		p.stickyLimit = raw.stickyLimit as number;
	}
	if (raw.cooldownMs !== undefined) {
		if (!bounded(raw.cooldownMs, 1000, 21_600_000))
			return { ok: false, message: "keyPolicy.cooldownMs must be an integer 1000..21600000" };
		p.cooldownMs = raw.cooldownMs as number;
	}
	if (raw.retryDelayMs !== undefined) {
		if (!bounded(raw.retryDelayMs, 0, 30_000))
			return { ok: false, message: "keyPolicy.retryDelayMs must be an integer 0..30000" };
		p.retryDelayMs = raw.retryDelayMs as number;
	}
	return { ok: true, value: p };
}

// proxy is "inherit", "direct", or an http(s) URL without userinfo. Credentialed
// proxy URLs are rejected here; Task 11c seals them on the Proxy screen.
export function parseProxy(raw: unknown): ParseResult<Connection["proxy"]> {
	if (raw === "inherit" || raw === "direct") return { ok: true, value: raw };
	if (typeof raw !== "string") {
		return { ok: false, message: 'proxy must be "inherit", "direct", or an http(s) URL' };
	}
	let u: URL;
	try {
		u = new URL(raw);
	} catch {
		return { ok: false, message: "proxy must be a valid http(s) URL" };
	}
	if (u.protocol !== "http:" && u.protocol !== "https:") {
		return { ok: false, message: "proxy must use the http or https scheme" };
	}
	if (u.username !== "" || u.password !== "") {
		return { ok: false, message: "set proxy credentials on the Proxy screen" };
	}
	return { ok: true, value: raw };
}

export function parsePriority(raw: unknown): ParseResult<number | undefined> {
	if (raw === undefined) return { ok: true, value: undefined };
	if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0) {
		return { ok: false, message: "priority must be an integer >= 0" };
	}
	return { ok: true, value: raw };
}

export function parseEnabled(raw: unknown): ParseResult<boolean | undefined> {
	if (raw === undefined) return { ok: true, value: undefined };
	if (typeof raw !== "boolean") return { ok: false, message: "enabled must be a boolean" };
	return { ok: true, value: raw };
}

export function parseSecret(raw: unknown, required: boolean): ParseResult<string | undefined> {
	if (raw === undefined) {
		return required
			? { ok: false, message: "secret is required" }
			: { ok: true, value: undefined };
	}
	if (typeof raw !== "string" || raw === "") {
		return { ok: false, message: "secret must be a non-empty string" };
	}
	return { ok: true, value: raw };
}
