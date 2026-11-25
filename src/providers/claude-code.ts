import { fetch } from "undici";
import { DirectError } from "../domain/errors.ts";
import type { ProviderAdapter, PreparedRequest } from "./adapter.ts";
import { translateUpstreamRequest } from "./adapter.ts";
import type { OAuthService } from "../oauth/service.ts";
import type { QuotaWindow } from "../quota/types.ts";
import { num, rec, str, type Rec } from "../protocols/util.ts";

// Claude Code wire identity, pinned to the captured CLI values used by
// OmniRoute (src/shared/constants/claudeCodeClient.ts + anthropicHeaders.ts).
const CLAUDE_CODE_VERSION = "2.1.280";
const CLAUDE_CODE_BILLING_VERSION = "2.1.280.1e2";
const CLAUDE_STAINLESS_PACKAGE_VERSION = "0.112.1";
const CLAUDE_STAINLESS_RUNTIME_VERSION = "v26.3.0";

const SENTINEL = "You are Claude Code, Anthropic's official CLI for Claude.";
const BILLING_PREFIX = "x-anthropic-billing-header:";

// ANTHROPIC_BETA_CLAUDE_OAUTH from the reference: the OAuth-required betas
// lead, fine-grained-tool-streaming sits after the first three.
const ANTHROPIC_BETA_CLAUDE_OAUTH = [
	"claude-code-20250219",
	"oauth-2025-04-20",
	"interleaved-thinking-2025-05-14",
	"fine-grained-tool-streaming-2025-05-14",
	"context-management-2025-06-27",
	"prompt-caching-scope-2026-01-05",
	"advanced-tool-use-2025-11-20",
	"effort-2025-11-24",
	"structured-outputs-2025-12-15",
	"fast-mode-2026-02-01",
	"redact-thinking-2026-02-12",
	"token-efficient-tools-2026-03-28",
	"advisor-tool-2026-03-01",
	"extended-cache-ttl-2025-04-11",
	"cache-diagnosis-2026-04-07",
	"code-execution-2025-08-25",
].join(",");

function stainlessOs(): string {
	switch (process.platform) {
		case "darwin":
			return "MacOS";
		case "win32":
			return "Windows";
		case "linux":
			return "Linux";
		default:
			return `Other::${process.platform}`;
	}
}

function stainlessArch(): string {
	switch (process.arch) {
		case "x64":
			return "x64";
		case "arm64":
			return "arm64";
		case "ia32":
			return "x86";
		default:
			return `other::${process.arch}`;
	}
}

// getClaudeCliHeaders() plus the executor-side overrides that are constant
// for this adapter (Accept, Stainless arch/os). Header names are lowercase:
// the pipeline sends them verbatim and undici would merge case variants.
function claudeHeaders(accessToken: string): Record<string, string> {
	return {
		accept: "application/json",
		"content-type": "application/json",
		authorization: `Bearer ${accessToken}`,
		"anthropic-version": "2023-06-01",
		"anthropic-beta": ANTHROPIC_BETA_CLAUDE_OAUTH,
		"anthropic-dangerous-direct-browser-access": "true",
		"user-agent": `claude-cli/${CLAUDE_CODE_VERSION} (external, cli)`,
		"x-app": "cli",
		"x-stainless-helper-method": "stream",
		"x-stainless-retry-count": "0",
		"x-stainless-runtime-version": CLAUDE_STAINLESS_RUNTIME_VERSION,
		"x-stainless-package-version": CLAUDE_STAINLESS_PACKAGE_VERSION,
		"x-stainless-runtime": "node",
		"x-stainless-lang": "js",
		"x-stainless-arch": stainlessArch(),
		"x-stainless-os": stainlessOs(),
		"x-stainless-timeout": "600",
	};
}

function isBillingOrSentinel(block: Rec): boolean {
	const text = block.text;
	return (
		typeof text === "string" &&
		(text.startsWith(BILLING_PREFIX) || text.startsWith(SENTINEL))
	);
}

// Prepend the billing line and sentinel exactly once. Any previously injected
// copies are stripped first so retries stay idempotent (OmniRoute #1712).
// Neither injected block carries cache_control; client blocks are preserved.
function applyClaudeSystemPreamble(body: Rec): void {
	const raw = body.system;
	const blocks: Rec[] = Array.isArray(raw)
		? raw.map((b) => (typeof b === "string" ? { type: "text", text: b } : rec(b)))
		: typeof raw === "string"
			? [{ type: "text", text: raw }]
			: [];
	const kept = blocks.filter((b) => !isBillingOrSentinel(b));
	kept.unshift(
		{
			type: "text",
			text: `x-anthropic-billing-header: cc_version=${CLAUDE_CODE_BILLING_VERSION}; cc_entrypoint=cli; cch=00000;`,
		},
		{ type: "text", text: SENTINEL },
	);
	body.system = kept;
}

// OAuth adapter for claude-code. Ignores a.secret entirely: the token comes
// from OAuthService.accessToken, which refreshes sealed credentials.
export function createClaudeCodeAdapter(oauth: OAuthService): ProviderAdapter {
	return {
		async prepareRequest(a): Promise<PreparedRequest> {
			const token = await oauth.accessToken(a.route.connection, a.credential);
			const translated = translateUpstreamRequest({
				from: a.route.clientProtocol,
				to: "anthropic",
				body: a.clientBody,
				model: a.route.model,
				reasoning: a.reasoning,
			}) as Rec;
			translated.stream = a.stream;
			applyClaudeSystemPreamble(translated);
			const base = a.route.upstreamBaseUrl.replace(/\/+$/, "");
			return {
				url: `${base}/messages?beta=true`,
				headers: claudeHeaders(token),
				body: JSON.stringify(translated),
			};
		},

		// 5-hour / 7-day utilization windows from the OAuth usage endpoint.
		// Each top-level object with a numeric `utilization` percent becomes
		// one "*" window; null entries are skipped.
		async fetchQuota(a): Promise<QuotaWindow[]> {
			const token = await oauth.accessToken(a.connection, a.credential);
			const res = await fetch("https://api.anthropic.com/api/oauth/usage", {
				headers: {
					authorization: `Bearer ${token}`,
					"anthropic-beta": "oauth-2025-04-20",
					accept: "application/json",
				},
				dispatcher: a.dispatcher,
				signal: a.signal,
			});
			if (!res.ok) {
				throw new DirectError(
					502,
					"UPSTREAM_ERROR",
					`${a.provider.id}: quota fetch failed (HTTP ${res.status})`,
					{ providerId: a.provider.id, upstreamStatus: res.status },
				);
			}
			const LABELS: Record<string, string> = {
				five_hour: "5-hour",
				seven_day: "7-day",
				seven_day_opus: "7-day Opus",
			};
			const data = rec(await res.json());
			const windows: QuotaWindow[] = [];
			for (const [key, value] of Object.entries(data)) {
				const o = rec(value);
				const utilization = num(o.utilization);
				if (utilization === null) continue;
				const resetsAt = str(o.resets_at);
				const parsed = resetsAt === "" ? NaN : Date.parse(resetsAt);
				windows.push({
					scope: "*",
				kind: "limit",
				group: "Claude",
					label: LABELS[key] ?? key.replace(/_/g, " "),
					fractionLeft: Math.min(Math.max(1 - utilization / 100, 0), 1),
					resetAt: Number.isNaN(parsed) ? null : parsed,
				});
			}
			return windows;
		},
	};
}
