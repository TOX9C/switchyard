// Ported from cliproxy/internal/runtime/executor/claude_executor.go @ 47f18e4.
// Wire identity (version pins, beta flags, billing line, sentinel, headers)
// cross-checked with the previous Switchyard implementation
// (main:src/providers/claude-code.ts), which distilled the same captured
// Claude Code CLI profile.
import type { ModelId } from "../domain/ids.ts";
import { modelId, providerId } from "../domain/ids.ts";
import type {
	Credential,
	ExecuteContext,
	Executor,
	UpstreamCall,
	UpstreamResponse,
} from "./types.ts";
import { ModelListingHttpError } from "./types.ts";
import type { OAuthFetch } from "../oauth/http.ts";
import { defaultOAuthFetch } from "../oauth/http.ts";

const CLAUDE_CODE_VERSION = "2.1.280";
const CLAUDE_CODE_BILLING_VERSION = "2.1.280.1e2";
const CLAUDE_STAINLESS_PACKAGE_VERSION = "0.112.1";
const CLAUDE_STAINLESS_RUNTIME_VERSION = "v26.3.0";
const DEFAULT_BASE_URL = "https://api.anthropic.com/v1";

const SENTINEL = "You are Claude Code, Anthropic's official CLI for Claude.";
const BILLING_PREFIX = "x-anthropic-billing-header:";

// ANTHROPIC_BETA_CLAUDE_OAUTH: the OAuth-required betas lead,
// fine-grained-tool-streaming sits after the first three.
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

const ANTHROPIC_BETA_API_KEY = ANTHROPIC_BETA_CLAUDE_OAUTH.replace("oauth-2025-04-20,", "");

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

type Rec = Record<string, unknown>;

function isRecord(value: unknown): value is Rec {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

// getClaudeCliHeaders() plus the executor-side overrides that are constant
// for this executor (Accept, Stainless arch/os). Header names are lowercase:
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

function apiKeyHeaders(apiKey: string): Record<string, string> {
	const headers = claudeHeaders("");
	delete headers.authorization;
	headers["x-api-key"] = apiKey;
	headers["anthropic-beta"] = ANTHROPIC_BETA_API_KEY;
	return headers;
}

function isBillingOrSentinel(block: Rec): boolean {
	const text = block.text;
	return (
		typeof text === "string" &&
		(text.startsWith(BILLING_PREFIX) || text.startsWith(SENTINEL))
	);
}

// Prepend the billing line and sentinel exactly once. Any previously injected
// copies are stripped first so retries stay idempotent. Neither injected
// block carries cache_control; client blocks are preserved.
function applyClaudeSystemPreamble(body: Rec): void {
	const raw = body.system;
	const blocks: Rec[] = Array.isArray(raw)
		? raw.map((b) => (typeof b === "string" ? { type: "text", text: b } : isRecord(b) ? b : { type: "text", text: String(b) }))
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

export type ClaudeCodeExecutorDeps = {
	fetch?: OAuthFetch;
};

function baseUrl(meta: Readonly<Record<string, string>>): string {
	const custom = meta["base_url"]?.trim();
	return (custom !== undefined && custom !== "" ? custom : DEFAULT_BASE_URL).replace(/\/+$/, "");
}

export function createClaudeCodeExecutor(deps: ClaudeCodeExecutorDeps = {}): Executor {
	const fetchImpl = deps.fetch ?? defaultOAuthFetch;

	const execute = async (call: UpstreamCall, ctx: ExecuteContext): Promise<UpstreamResponse> => {
		const credential = await ctx.credential();
		if (!isRecord(call.body)) {
			throw new Error("claude-code: request body must be a JSON object");
		}
		const body: Rec = { ...call.body, stream: call.stream };
		applyClaudeSystemPreamble(body);
		const base = baseUrl(credential.kind === "oauth" ? credential.meta : {});
		const headers =
			credential.kind === "oauth"
				? claudeHeaders(credential.accessToken)
				: apiKeyHeaders(credential.key);
		const res = await fetchImpl(`${base}/messages?beta=true`, {
			method: "POST",
			headers,
			body: JSON.stringify(body),
			signal: ctx.signal,
		});
		// Anthropic Messages needs no envelope unwrap; the body passes through
		// for both streaming SSE and non-streaming JSON.
		return { status: res.status, headers: res.headers, body: res.body };
	};

	const listModels = async (ctx: ExecuteContext): Promise<ModelId[]> => {
		const credential = await ctx.credential();
		const headers: Record<string, string> =
			credential.kind === "oauth"
				? {
						authorization: `Bearer ${credential.accessToken}`,
						"anthropic-version": "2023-06-01",
						"anthropic-beta": "oauth-2025-04-20",
						accept: "application/json",
					}
				: { "x-api-key": credential.key, "anthropic-version": "2023-06-01", accept: "application/json" };
		const base = baseUrl(credential.kind === "oauth" ? credential.meta : {});
		const res = await fetchImpl(`${base}/models?limit=1000`, {
			method: "GET",
			headers,
			signal: ctx.signal,
		});
		if (!res.ok) {
			throw new ModelListingHttpError(res.status, `claude-code: model listing failed (HTTP ${res.status})`);
		}
		const data = (await res.json()) as { data?: unknown };
		if (!Array.isArray(data.data)) return [];
		return data.data
			.map((entry) => (isRecord(entry) && typeof entry.id === "string" ? entry.id : null))
			.filter((id): id is string => id !== null)
			.map((id) => modelId(id));
	};

	return {
		provider: providerId("claude-code"),
		protocolFor: () => "anthropic",
		execute,
		listModels,
	};
}
