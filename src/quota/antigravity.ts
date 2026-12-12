// Ported from cliproxy/sdk/auth/antigravity_models.go @ 47f18e4
// (fetchAvailableModels probe) and omniroute/src/lib/usage/fetcher.ts @
// d3f06ea6 (getAntigravityUsage). The retrieveUserQuotaSummary group-limit
// call and pool layout come from the previous Switchyard implementation
// (main:src/providers/antigravity.ts fetchQuota).
import { ANTIGRAVITY_ENDPOINTS } from "../oauth/antigravity.ts";
import { ANTIGRAVITY_USER_AGENT } from "../oauth/public-clients.ts";
import {
	clamp01,
	groupFamily,
	isRecord,
	modelFamily,
	num,
	parseResetAt,
	slug,
	str,
	QuotaHttpError,
	type QuotaReadContext,
	type QuotaWindow,
} from "./types.ts";

const MODELS_PATH = "v1internal:fetchAvailableModels";
const QUOTA_SUMMARY_PATH = "v1internal:retrieveUserQuotaSummary";

function antigravityBase(ctx: QuotaReadContext): { base: string; projectId: string } {
	const credential = ctx.credential;
	if (credential.kind !== "oauth") {
		throw new Error(`account ${ctx.account.id}: Antigravity requires an OAuth credential`);
	}
	const projectId = credential.meta["project_id"]?.trim() ?? "";
	if (projectId === "") {
		throw new Error(`account ${ctx.account.id}: Antigravity credential has no project_id`);
	}
	const custom = credential.meta["base_url"]?.trim();
	const base = (custom !== undefined && custom !== ""
		? custom
		: ANTIGRAVITY_ENDPOINTS.apiUrl
	).replace(/\/+$/, "");
	return { base, projectId };
}

async function postJson(
	ctx: QuotaReadContext,
	url: string,
	accessToken: string,
	body: unknown,
): Promise<Record<string, unknown>> {
	const res = await ctx.fetch(url, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			authorization: `Bearer ${accessToken}`,
			"user-agent": ANTIGRAVITY_USER_AGENT,
		},
		body: JSON.stringify(body),
		signal: ctx.signal,
	});
	if (res.status < 200 || res.status >= 300) {
		void res.body?.cancel().catch(() => {});
		throw new QuotaHttpError(res.status, `antigravity: quota request failed (HTTP ${res.status})`);
	}
	const text = await res.text();
	const parsed: unknown = JSON.parse(text);
	return isRecord(parsed) ? parsed : {};
}

// Per-model windows: one per model reporting quotaInfo in
// fetchAvailableModels. Pool is the model family so projection groups like
// the owner's charts; the model column keeps the per-model detail.
async function fetchModelWindows(
	ctx: QuotaReadContext,
	base: string,
	projectId: string,
	accessToken: string,
): Promise<QuotaWindow[]> {
	const data = await postJson(ctx, `${base}/${MODELS_PATH}`, accessToken, { project: projectId });
	const models = isRecord(data.models) ? data.models : {};
	const windows: QuotaWindow[] = [];
	for (const [id, raw] of Object.entries(models)) {
		if (!isRecord(raw) || raw.isInternal === true) continue;
		const quotaInfo = isRecord(raw.quotaInfo) ? raw.quotaInfo : {};
		const remaining = num(quotaInfo.remainingFraction);
		if (remaining === null) continue;
		const fraction = clamp01(remaining);
		windows.push({
			pool: `antigravity:${modelFamily(id)}`,
			model: id,
			usedFraction: clamp01(1 - fraction),
			remaining: fraction,
			limit: null,
			resetAt: parseResetAt(quotaInfo.resetTime),
		});
	}
	return windows;
}

// Weekly / session limits per model group, from retrieveUserQuotaSummary.
// A failure here must not hide the per-model windows, so the caller catches.
async function fetchGroupWindows(
	ctx: QuotaReadContext,
	base: string,
	projectId: string,
	accessToken: string,
): Promise<QuotaWindow[]> {
	const data = await postJson(ctx, `${base}/${QUOTA_SUMMARY_PATH}`, accessToken, { project: projectId });
	const groups = Array.isArray(data.groups) ? data.groups : [];
	const windows: QuotaWindow[] = [];
	for (const rawGroup of groups) {
		if (!isRecord(rawGroup)) continue;
		const name = str(rawGroup.displayName) || "Models";
		const family = groupFamily(name);
		const buckets = Array.isArray(rawGroup.buckets) ? rawGroup.buckets : [];
		for (const rawBucket of buckets) {
			if (!isRecord(rawBucket)) continue;
			const remaining = num(rawBucket.remainingFraction);
			if (remaining === null) continue;
			const fraction = clamp01(remaining);
			const window = str(rawBucket.window);
			const display = str(rawBucket.displayName).replace(/\s*limit remaining$/i, "");
			const label = window !== ""
				? window.charAt(0).toUpperCase() + window.slice(1)
				: display !== ""
					? display
					: "Limit";
			windows.push({
				pool: `antigravity:${family}:${slug(label)}`,
				model: null,
				usedFraction: clamp01(1 - fraction),
				remaining: fraction,
				limit: null,
				resetAt: parseResetAt(rawBucket.resetTime),
			});
		}
	}
	return windows;
}

export async function readAntigravityQuota(ctx: QuotaReadContext): Promise<QuotaWindow[]> {
	const credential = ctx.credential;
	if (credential.kind !== "oauth") {
		throw new Error(`account ${ctx.account.id}: Antigravity requires an OAuth credential`);
	}
	const { base, projectId } = antigravityBase(ctx);
	const accessToken = credential.accessToken;
	const models = await fetchModelWindows(ctx, base, projectId, accessToken);
	let limits: QuotaWindow[] = [];
	try {
		limits = await fetchGroupWindows(ctx, base, projectId, accessToken);
	} catch {
		limits = [];
	}
	return [...limits, ...models];
}
