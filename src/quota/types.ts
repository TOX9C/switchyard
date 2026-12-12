import type { Account } from "../domain/account.ts";
import type { UpstreamFetch } from "../net/egress.ts";
import type { Credential, CredentialLoader } from "../providers/types.ts";

// One observed quota window. `pool` names the bucket the window belongs to
// (e.g. "antigravity:gemini", "claude-code:5-hour", "opencode-go:weekly");
// `model` is set only for per-model windows. Fractions are 0..1.
export type QuotaWindow = {
	pool: string;
	model: string | null;
	usedFraction: number | null;
	remaining: number | null;
	limit: number | null;
	resetAt: number | null;
};

export type QuotaReadContext = {
	account: Account;
	credential: Credential;
	loadCredential?: CredentialLoader;
	fetch: UpstreamFetch;
	signal: AbortSignal;
};

export class QuotaHttpError extends Error {
	readonly status: number;
	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

export type QuotaReader = (ctx: QuotaReadContext) => Promise<QuotaWindow[]>;

export const QUOTA_FRESH_MS = 2 * 3_600_000;

// After two hours without an update, or after the reported reset, the
// previous window describes history rather than current capacity.
export function quotaStaleAt(at: number, resetAt: number | null): number {
	return Math.min(at + QUOTA_FRESH_MS, resetAt ?? Infinity);
}

export function isFreshQuotaWindow(window: { at: number; resetAt: number | null }, now: number): boolean {
	return window.at <= now && now < quotaStaleAt(window.at, window.resetAt);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function num(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function str(value: unknown): string {
	return typeof value === "string" ? value : "";
}

export function clamp01(value: number): number {
	return Math.min(1, Math.max(0, value));
}

export function slug(value: string): string {
	return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "limit";
}

export function parseResetAt(value: unknown): number | null {
	if (typeof value !== "string" || value === "") return null;
	const parsed = Date.parse(value);
	return Number.isNaN(parsed) ? null : parsed;
}

// Antigravity group-limit buckets cover every model in their family.
export function modelFamily(model: string): string {
	const m = model.toLowerCase();
	if (m.startsWith("gemini")) return "gemini";
	if (m.startsWith("claude") || m.startsWith("gpt")) return "claude-gpt";
	return "other";
}

// Maps a retrieveUserQuotaSummary group display name to a model family.
export function groupFamily(displayName: string): string {
	const d = displayName.toLowerCase();
	if (d.includes("gemini")) return "gemini";
	if (d.includes("claude") || d.includes("gpt")) return "claude-gpt";
	return slug(displayName);
}
