import { randomBytes } from "node:crypto";
import { providerId, type ModelId } from "../domain/ids.ts";
import type { UpstreamFetch } from "../net/egress.ts";
import type { Protocol } from "../protocols/types.ts";
import { createApiKeyExecutor, type RouteSpec } from "./apiKey.ts";
import type { UpstreamCall, Executor } from "./types.ts";

export const OPENCODE_GO_ID = providerId("opencode-go");
export const OPENCODE_ZEN_ID = providerId("opencode-zen");
export const OPENCODE_GO_BASE_URL = "https://opencode.ai/zen/go/v1";
export const OPENCODE_ZEN_BASE_URL = "https://opencode.ai/zen/v1";

// Provider-wide model overrides for the OpenCode builtins. Only models whose
// upstream registry entry declares a non-default target format are listed;
// everything else uses the provider's default openai-chat wire.
// Source: upstream-omniroute open-sse/config/providers/registry/opencode/{go,zen}
// plus the shared OPENCODE_ZEN_GO_SHARED_MODELS entries (qwen3.5-plus,
// qwen3.6-plus -> claude on both surfaces).
const GO_ANTHROPIC = [
	"minimax-m3",
	"minimax-m2.7",
	"minimax-m2.5",
	"qwen3.7-max",
	"qwen3.7-max-high",
	"qwen3.7-max-max",
	"qwen3.7-plus",
	"qwen3.7-plus-high",
	"qwen3.7-plus-max",
	"qwen3.8-max",
	"qwen3.6-plus-high",
	"qwen3.6-plus-max",
	"claude-haiku-5-5",
	"qwen3.8-flash",
	"qwen3.5-plus",
	"qwen3.6-plus",
];

const GO_RESPONSES = [
	"muse-spark-1.2-contributor",
	"muse-spark-1.2-contributor-minimal",
	"muse-spark-1.2-contributor-low",
	"muse-spark-1.2-contributor-medium",
	"muse-spark-1.2-contributor-high",
	"muse-spark-1.2-contributor-xhigh",
	"muse-spark-1.3-contributor",
	"muse-spark-1.3-contributor-minimal",
	"muse-spark-1.3-contributor-low",
	"muse-spark-1.3-contributor-medium",
	"muse-spark-1.3-contributor-high",
	"muse-spark-1.3-contributor-xhigh",
	"muse-spark-1.3-contributor-max",
	"grok-4.5",
	"grok-4.5-low",
	"grok-4.5-medium",
	"grok-4.5-high",
	"grok-4.6",
	"deepseek-v4-pro",
	"deepseek-v4-flash",
	"deepseek-v4-flash-vision-exp",
	"gpt-5.6-luna",
	"gpt-6-luna",
	"grok-4.7",
];

const ZEN_RESPONSES = [
	"gpt-5.6-sol",
	"gpt-5.6-terra",
	"gpt-5.6-luna",
	"grok-build-0.1",
	"grok-4.6",
	"muse-spark-1.2",
	"muse-spark-1.2-contributor-free",
	"muse-spark-1.3",
	"muse-spark-1.3-contributor-free",
];

const SHARED_ANTHROPIC = ["qwen3.5-plus", "qwen3.6-plus"];

// gemini-4-argon is served only on the Go inference host's Gemini wire
// (opencodeFreeTierContract.ts GO_GEMINI_INFERENCE_BASE_URL), keyed by
// x-goog-api-key; the /zen/go/v1 chat host has no route for it.
const GO_GEMINI_BASE_URL = "https://opencode.ai/inference/go/v1";

type ModelOverride = { protocol: Protocol; baseUrl?: string };

function overrideTable(entries: [string[], Protocol, string?][]): ReadonlyMap<string, ModelOverride> {
	const table = new Map<string, ModelOverride>();
	for (const [models, protocol, baseUrl] of entries) {
		for (const model of models) table.set(model, { protocol, ...(baseUrl === undefined ? {} : { baseUrl }) });
	}
	return table;
}

const GO_OVERRIDES = overrideTable([
	[GO_ANTHROPIC, "anthropic"],
	[GO_RESPONSES, "openai-responses"],
	[["gemini-4-argon"], "gemini", GO_GEMINI_BASE_URL],
]);

const ZEN_OVERRIDES = overrideTable([
	[ZEN_RESPONSES, "openai-responses"],
	[SHARED_ANTHROPIC, "anthropic"],
]);

// OpenCode fingerprint ids: `<prefix>` + 12 hex + 14 base62, matching the
// reference shapes (ses_/msg_). One session id per executor, one request id
// per attempt. These values are credential-adjacent metadata: never log or
// include them in errors.
const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

function opencodeId(prefix: "ses_" | "msg_"): string {
	const bytes = randomBytes(20);
	const hex = bytes.subarray(0, 6).toString("hex");
	const tail = Array.from(bytes.subarray(6, 20), (b) => BASE62[b % 62]).join("");
	return `${prefix}${hex}${tail}`;
}

export type OpencodeExecutorOptions = {
	fetchFn: UpstreamFetch;
	variant: "go" | "zen";
	baseUrl?: string;
	defaultProtocol?: Protocol;
};

export function createOpencodeExecutor(options: OpencodeExecutorOptions): Executor {
	const provider = options.variant === "go" ? OPENCODE_GO_ID : OPENCODE_ZEN_ID;
	const builtinBase = options.variant === "go" ? OPENCODE_GO_BASE_URL : OPENCODE_ZEN_BASE_URL;
	const providerBaseUrl = options.baseUrl ?? builtinBase;
	const defaultProtocol = options.defaultProtocol ?? "openai-chat";
	const overrides = options.variant === "go" ? GO_OVERRIDES : ZEN_OVERRIDES;
	const sessionId = opencodeId("ses_");

	const routeFor = (model: ModelId): RouteSpec => {
		const override = overrides.get(model);
		if (override === undefined) return { baseUrl: providerBaseUrl, protocol: defaultProtocol };
		return { baseUrl: override.baseUrl ?? providerBaseUrl, protocol: override.protocol };
	};

	return createApiKeyExecutor({
		provider,
		providerBaseUrl,
		defaultProtocol,
		routeFor,
		extraHeaders: (call: UpstreamCall) => ({
			"x-opencode-session": sessionId,
			"x-opencode-request": opencodeId("msg_"),
		}),
		fetchFn: options.fetchFn,
	});
}

