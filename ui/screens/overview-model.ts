import type { OverviewResponse, PoolProjection, QuotaAccountView } from "../api/types.ts";
import { formatRelative } from "../format.ts";

// Pure view model for the Overview screen: pool and account quota health,
// the attention list, and figure splitting for stat tiles.

export type HealthTone = "ok" | "warn" | "bad" | "dim";

export type PoolHealth = {
	key: string;
	name: string;
	providerId: string;
	// Mean remaining fraction (0..1) across accounts with known usage.
	remaining: number | null;
	accountCount: number;
	nextResetAt: number | null;
	tone: HealthTone;
};

export type AccountHealth = {
	accountId: string;
	providerId: string;
	label: string;
	// Remaining fraction (0..1) of the account's tightest pool-level window.
	remaining: number | null;
	tightestPool: string | null;
	resetAt: number | null;
	tone: HealthTone;
};

export type AttentionItem = {
	key: string;
	kind: "account" | "model" | "exhausted" | "failed";
	tone: "warn" | "bad";
	provider: string;
	title: string;
	detail: string;
	href?: string;
	accountId?: string;
	model?: string;
};

const LOW = 0.2;

// Pool families whose id does not title-case into their product name.
const FAMILY_NAMES: Readonly<Record<string, string>> = {
	"claude-gpt": "Claude + GPT",
	gpt: "GPT",
};

function titleCase(word: string): string {
	const spaced = word.replace(/[-_]+/g, " ").trim();
	return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

// "antigravity:gemini:weekly" -> "Gemini weekly". The provider prefix is
// dropped; the first remaining segment is the family, the rest the window.
export function poolName(pool: string, providerId: string): string {
	const prefix = `${providerId}:`;
	const rest = pool.startsWith(prefix) ? pool.slice(prefix.length) : pool;
	const [family, ...window] = rest.split(":").filter((s) => s !== "");
	if (family === undefined) return providerId;
	const head = FAMILY_NAMES[family] ?? titleCase(family);
	return [head, ...window.map((w) => w.replace(/[-_]+/g, " "))].join(" ");
}

function clamp01(v: number): number {
	return Math.min(1, Math.max(0, v));
}

export function healthTone(remaining: number | null): HealthTone {
	if (remaining === null) return "dim";
	if (remaining <= 0) return "bad";
	if (remaining < LOW) return "warn";
	return "ok";
}

function byTightest(a: { remaining: number | null }, b: { remaining: number | null }): number {
	if (a.remaining === null || b.remaining === null) {
		if (a.remaining === b.remaining) return 0;
		return a.remaining === null ? 1 : -1;
	}
	return a.remaining - b.remaining;
}

export function poolHealth(pools: readonly PoolProjection[]): PoolHealth[] {
	return pools
		.map((p) => {
			const known = p.accounts.flatMap((a) => (a.usedFraction === null ? [] : [1 - clamp01(a.usedFraction)]));
			const remaining = known.length === 0 ? null : known.reduce((s, v) => s + v, 0) / known.length;
			return {
				key: `${p.providerId}:${p.pool}`,
				name: poolName(p.pool, p.providerId),
				providerId: p.providerId,
				remaining,
				accountCount: p.accountCount,
				nextResetAt: p.nextResetAt,
				tone: healthTone(remaining),
			};
		})
		.sort(byTightest);
}

export function accountHealth(accounts: readonly QuotaAccountView[], now: number): AccountHealth[] {
	return accounts
		.map((a) => {
			const poolLevel = a.windows.filter((w) => w.model === null);
			const windows = poolLevel.length > 0 ? poolLevel : a.windows;
			let tightest: { remaining: number; pool: string; resetAt: number | null } | null = null;
			for (const w of windows) {
				if (w.usedFraction === null) continue;
				const reset = w.resetAt !== null && w.resetAt <= now;
				const remaining = reset ? 1 : 1 - clamp01(w.usedFraction);
				if (tightest === null || remaining < tightest.remaining) {
					tightest = { remaining, pool: w.pool, resetAt: reset ? null : w.resetAt };
				}
			}
			const remaining = tightest?.remaining ?? null;
			return {
				accountId: a.accountId,
				providerId: a.providerId,
				label: a.label ?? a.accountId,
				remaining,
				tightestPool: tightest === null ? null : poolName(tightest.pool, a.providerId),
				resetAt: tightest?.resetAt ?? null,
				tone: healthTone(remaining),
			};
		})
		.sort(byTightest);
}

function joinParts(parts: readonly (string | null | undefined)[]): string {
	return parts.filter((p): p is string => p !== null && p !== undefined && p !== "").join(" · ");
}

export function attentionItems(o: OverviewResponse, now: number): AttentionItem[] {
	const broken = new Set(o.accounts.broken.map((b) => b.accountId));
	const accounts = o.accounts.benched.map((b): AttentionItem => {
		const isBroken = broken.has(b.accountId);
		return {
			key: `acct:${b.accountId}`,
			kind: "account",
			tone: isBroken ? "bad" : "warn",
			provider: b.provider,
			title: b.label,
			detail: joinParts([isBroken ? "broken" : "benched", b.reason, `until ${formatRelative(b.until, now)}`]),
			accountId: b.accountId,
		};
	});
	const models = o.accounts.modelBenches.map((b): AttentionItem => ({
		key: `model:${b.accountId}:${b.model}`,
		kind: "model",
		tone: "warn",
		provider: b.provider,
		title: `${b.label} · ${b.model}`,
		detail: joinParts(["model benched", b.reason, `until ${formatRelative(b.until, now)}`]),
		accountId: b.accountId,
		model: b.model,
	}));
	const exhausted = o.exhaustedPools.map((p): AttentionItem => ({
		key: `pool:${p.accountId}:${p.pool}:${p.model ?? ""}`,
		kind: "exhausted",
		tone: "warn",
		provider: p.providerId,
		title: p.model === null ? poolName(p.pool, p.providerId) : `${poolName(p.pool, p.providerId)} · ${p.model}`,
		detail: joinParts([p.accountLabel ?? p.accountId, p.resetAt === null ? "exhausted" : `resets ${formatRelative(p.resetAt, now)}`]),
		href: "#/quotas",
	}));
	const failed = o.failedCalls.latest.map((c): AttentionItem => ({
		key: `call:${c.id}`,
		kind: "failed",
		tone: "bad",
		provider: c.provider,
		title: c.model,
		detail: joinParts([
			c.accountLabel,
			c.status === null ? null : `HTTP ${c.status}`,
			c.failure,
			c.errorSummary,
			formatRelative(c.startedAt, now),
		]),
		href: `#/logs?call=${encodeURIComponent(c.id)}`,
	}));
	return [...accounts, ...models, ...exhausted, ...failed];
}

// "14.3M" -> ["14.3", "M"], "$4.46" -> ["$4", ".46"]. Stat tiles set the
// second part smaller. Anything else stays whole.
export function splitFigure(text: string): [string, string] {
	const money = /^(\$\d[\d,]*)(\.\d+)$/.exec(text);
	if (money !== null) return [money[1] ?? text, money[2] ?? ""];
	const unit = /^(\d[\d,.]*)([KMB])$/.exec(text);
	if (unit !== null) return [unit[1] ?? text, unit[2] ?? ""];
	return [text, ""];
}
