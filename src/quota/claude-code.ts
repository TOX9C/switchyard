// Ported from omniroute/open-sse/services/usage/claude.ts @ d3f06ea6
// (getClaudeUsage -> GET /api/oauth/usage) and the window normalization in
// claudeQuota.ts. Cross-checked with the previous Switchyard implementation
// (main:src/providers/claude-code.ts fetchQuota).
import { isRecord, num, parseResetAt, slug, str, QuotaHttpError, type QuotaReadContext, type QuotaWindow } from "./types.ts";

const USAGE_URL = "https://api.anthropic.com/api/oauth/usage";

// Display labels for the legacy top-level window keys; anything else falls
// back to the underscored key humanized.
const LABELS: Readonly<Record<string, string>> = {
	five_hour: "5-hour",
	seven_day: "7-day",
	seven_day_opus: "7-day Opus",
};

export async function readClaudeCodeQuota(ctx: QuotaReadContext): Promise<QuotaWindow[]> {
	const credential = ctx.credential;
	if (credential.kind !== "oauth") {
		throw new Error(`account ${ctx.account.id}: Claude Code requires an OAuth credential`);
	}
	const res = await ctx.fetch(USAGE_URL, {
		method: "GET",
		headers: {
			accept: "application/json",
			authorization: `Bearer ${credential.accessToken}`,
			"anthropic-beta": "oauth-2025-04-20",
		},
		signal: ctx.signal,
	});
	if (res.status < 200 || res.status >= 300) {
		void res.body?.cancel().catch(() => {});
		throw new QuotaHttpError(res.status, `claude-code: quota fetch failed (HTTP ${res.status})`);
	}
	const text = await res.text();
	const parsed: unknown = JSON.parse(text);
	const data = isRecord(parsed) ? parsed : {};
	const windows: QuotaWindow[] = [];
	for (const [key, value] of Object.entries(data)) {
		if (!isRecord(value)) continue;
		const utilization = num(value.utilization);
		if (utilization === null) continue;
		const used = Math.min(1, Math.max(0, utilization / 100));
		const label = LABELS[key] ?? key.replace(/_/g, " ");
		windows.push({
			pool: `claude-code:${slug(label)}`,
			model: null,
			usedFraction: used,
			remaining: Math.max(0, 1 - used),
			limit: null,
			resetAt: parseResetAt(str(value.resets_at)),
		});
	}
	return windows;
}
