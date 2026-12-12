// Ported from omniroute/open-sse/services/opencodeQuotaFetcher.ts @
// d3f06ea6 (GET /zen/go/v1/usage, rolling/weekly/monthly windows). The
// previous Switchyard implementation had no OpenCode quota reader; the
// endpoint and window names are taken from OmniRoute.
import { createHash } from "node:crypto";
import { isRecord, num, parseResetAt, QuotaHttpError, type QuotaReadContext, type QuotaWindow } from "./types.ts";

const USAGE_URL = "https://opencode.ai/zen/go/v1/usage";
const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

// Deterministic ses_-shaped session id per account so background quota calls
// carry the same identity shape the chat path uses (opencode warns on bare
// runtime user agents without x-opencode-session).
function sessionId(seed: string): string {
	const digest = createHash("sha256").update(seed).digest();
	const hex = digest.subarray(0, 6).toString("hex");
	const tail = Array.from(digest.subarray(6, 20), (b) => BASE62[b % 62]).join("");
	return `ses_${hex}${tail}`;
}

type ParsedWindow = { usedFraction: number; resetAt: number | null };

function parseWindow(value: unknown): ParsedWindow | null {
	if (!isRecord(value)) return null;
	const status = value.status;
	const percent = num(value.percent);
	const resetsAt = value.resetsAt;
	if (
		(status !== "ok" && status !== "rate-limited") ||
		percent === null ||
		percent < 0 ||
		percent > 100 ||
		typeof resetsAt !== "string" ||
		resetsAt === "" ||
		Number.isNaN(Date.parse(resetsAt))
	) {
		return null;
	}
	return {
		usedFraction: status === "rate-limited" ? 1 : percent / 100,
		resetAt: parseResetAt(resetsAt),
	};
}

const WINDOWS: ReadonlyArray<readonly [key: string, pool: string]> = [
	["rolling", "rolling"],
	["weekly", "weekly"],
	["monthly", "monthly"],
];

export async function readOpencodeQuota(ctx: QuotaReadContext, provider: string): Promise<QuotaWindow[]> {
	const credential = ctx.credential;
	if (credential.kind !== "api-key") {
		throw new Error(`account ${ctx.account.id}: ${provider} requires an API key credential`);
	}
	const res = await ctx.fetch(USAGE_URL, {
		method: "GET",
		headers: {
			accept: "application/json",
			"content-type": "application/json",
			authorization: `Bearer ${credential.key}`,
			"user-agent": "opencode/1.18.31",
			"x-opencode-session": sessionId(ctx.account.id),
		},
		signal: ctx.signal,
	});
	if (res.status < 200 || res.status >= 300) {
		void res.body?.cancel().catch(() => {});
		throw new QuotaHttpError(res.status, `${provider}: quota fetch failed (HTTP ${res.status})`);
	}
	const text = await res.text();
	const parsed: unknown = JSON.parse(text);
	const usage = isRecord(parsed) && isRecord(parsed.usage) ? parsed.usage : {};
	const windows: QuotaWindow[] = [];
	for (const [key, pool] of WINDOWS) {
		const window = parseWindow(usage[key]);
		if (window === null) continue;
		windows.push({
			pool: `${provider}:${pool}`,
			model: null,
			usedFraction: window.usedFraction,
			remaining: Math.max(0, 1 - window.usedFraction),
			limit: null,
			resetAt: window.resetAt,
		});
	}
	return windows;
}
