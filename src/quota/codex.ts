// Ported from openai/codex codex-rs/backend-client (rate_limit_resets.rs
// rate_limit_status_url, client.rs rate_limit_snapshots_from_payload) and
// codex-backend-openapi-models RateLimitStatusPayload. ChatGPT-subscription
// accounts read GET /backend-api/wham/usage; api-key accounts bill per token
// and have no subscription windows.
import { withCodexAuthRetry } from "../oauth/codex-request.ts";
import { clamp01, isRecord, num, slug, str, type QuotaReadContext, type QuotaWindow } from "./types.ts";

const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const USER_AGENT = "codex-cli";

const HOUR_S = 3_600;
const DAY_S = 24 * HOUR_S;
const WEEK_S = 7 * DAY_S;

// limit_window_seconds -> pool period segment ("5h", "weekly", "30d").
function periodOf(seconds: number): string {
	if (seconds === WEEK_S) return "weekly";
	if (seconds % DAY_S === 0) return `${seconds / DAY_S}d`;
	if (seconds % HOUR_S === 0) return `${seconds / HOUR_S}h`;
	return `${Math.max(1, Math.round(seconds / 60))}m`;
}

function windowOf(family: string, value: unknown): QuotaWindow | null {
	if (!isRecord(value)) return null;
	const usedPercent = num(value.used_percent);
	const seconds = num(value.limit_window_seconds);
	if (usedPercent === null || seconds === null || seconds <= 0) return null;
	const used = clamp01(usedPercent / 100);
	const resetAt = num(value.reset_at);
	return {
		pool: `codex:${family}:${periodOf(seconds)}`,
		model: null,
		usedFraction: used,
		remaining: 1 - used,
		limit: null,
		resetAt: resetAt === null || resetAt <= 0 ? null : resetAt * 1000,
	};
}

// RateLimitStatusDetails: a primary and an optional secondary window.
function detailWindows(family: string, details: unknown): QuotaWindow[] {
	if (!isRecord(details)) return [];
	return [windowOf(family, details.primary_window), windowOf(family, details.secondary_window)].filter(
		(w): w is QuotaWindow => w !== null,
	);
}

export class CodexQuotaAuthError extends Error {}

export async function readCodexQuota(ctx: QuotaReadContext): Promise<QuotaWindow[]> {
	const credential = ctx.credential;
	if (credential.kind !== "oauth") return [];
	const res = await withCodexAuthRetry(credential, ctx.loadCredential, ctx.signal, (current) => {
		if (current.kind !== "oauth") throw new CodexQuotaAuthError("Codex subscription required");
		const headers: Record<string, string> = {
			accept: "application/json",
			authorization: `Bearer ${current.accessToken}`,
			"user-agent": USER_AGENT,
		};
		const accountId = current.meta["account_id"]?.trim();
		if (accountId !== undefined && accountId !== "") headers["chatgpt-account-id"] = accountId;
		return ctx.fetch(USAGE_URL, { method: "GET", headers, signal: ctx.signal });
	});
	if (res.status === 401) throw new CodexQuotaAuthError("codex: quota fetch failed (HTTP 401)");
	if (res.status < 200 || res.status >= 300) {
		throw new Error(`codex: quota fetch failed (HTTP ${res.status})`);
	}
	const parsed: unknown = JSON.parse(await res.text());
	if (!isRecord(parsed)) return [];

	const windows = detailWindows("codex", parsed.rate_limit);
	const additional = Array.isArray(parsed.additional_rate_limits) ? parsed.additional_rate_limits : [];
	for (const extra of additional) {
		if (!isRecord(extra)) continue;
		const name = str(extra.limit_name) || str(extra.metered_feature);
		if (name === "") continue;
		windows.push(...detailWindows(slug(name), extra.rate_limit));
	}
	return windows;
}
