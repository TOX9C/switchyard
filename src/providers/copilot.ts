// Ported from cliproxy/internal/runtime/executor/copilot_executor.go @ 47f18e4
// and cliproxy/internal/runtime/executor/helps/copilot.go @ 47f18e4.
// Scope: stateless request shaping (endpoint route, headers, body defaults).
// The account-catalog route resolution, private tool-turn replay and
// payload-rule pipeline are not ported (no Switchyard equivalent).
import { createHash, randomUUID } from "node:crypto";
import { modelId, providerId, type ModelId } from "../domain/ids.ts";
import { parseSuffix } from "../protocols/anthropic/shared/thinking.ts";
import type { Protocol } from "../protocols/types.ts";
import { COPILOT_CLI_EDITOR, copilotCliUserAgent, trustedCopilotApi } from "../oauth/copilot.ts";
import { defaultOAuthFetch, type OAuthFetch } from "../oauth/http.ts";
import { copilotCompat, copilotEndpoint } from "./copilot-compat.ts";
import type {
	Credential,
	ExecuteContext,
	Executor,
	UpstreamCall,
	UpstreamResponse,
} from "./types.ts";
import { ModelListingHttpError } from "./types.ts";

const DEFAULT_API = "https://api.individual.githubcopilot.com";
const INFERENCE_API_VERSION = "2026-08-01";
const MODELS_API_VERSION = "2026-09-21";

type Rec = Record<string, unknown>;

function isRecord(value: unknown): value is Rec {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function baseUrl(meta: Readonly<Record<string, string>>): string {
	const custom = meta["base_url"]?.trim();
	return (custom !== undefined && custom !== "" ? custom : DEFAULT_API).replace(/\/+$/, "");
}

function requireOAuth(credential: Credential, accountId: string): Extract<Credential, { kind: "oauth" }> {
	if (credential.kind !== "oauth") {
		throw new Error(`account ${accountId}: Copilot requires an OAuth credential`);
	}
	return credential;
}

function routeModel(model: ModelId): string {
	return parseSuffix(model).modelName;
}

function endpointFor(model: ModelId): string {
	return copilotEndpoint(routeModel(model));
}

function protocolForEndpoint(endpoint: string): Protocol {
	switch (endpoint) {
		case "/v1/messages":
			return "anthropic";
		case "/responses":
			return "openai-responses";
		default:
			return "openai-chat";
	}
}

// Deterministic RFC-4122-shaped UUID from a seed (session ids must be stable
// across requests of one conversation).
function uuidFromSeed(seed: string): string {
	const hex = createHash("sha256").update(seed).digest("hex").slice(0, 32);
	const chars = hex.split("");
	chars[12] = "4";
	chars[16] = ((parseInt(chars[16] ?? "0", 16) & 0x3) | 0x8).toString(16);
	const s = chars.join("");
	return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
}

function hasCopilotImage(content: unknown): boolean {
	if (!Array.isArray(content)) return false;
	for (const part of content) {
		if (!isRecord(part)) continue;
		switch (part.type) {
			case "image":
			case "image_url":
			case "input_image":
				return true;
			case "tool_result":
				if (hasCopilotImage(part.content)) return true;
		}
	}
	return false;
}

// Simplified ParseCopilotTurnInput: "agent" when the last user envelope
// carries only tool results, "user" when it carries real user input.
function copilotInitiator(body: unknown, protocol: Protocol): "user" | "agent" {
	if (!isRecord(body)) return "user";
	const items =
		protocol === "openai-responses"
			? body.input
			: isRecord(body.messages) || Array.isArray(body.messages)
				? body.messages
				: body.contents;
	if (!Array.isArray(items)) return "user";
	for (let i = items.length - 1; i >= 0; i--) {
		const item = items[i];
		if (!isRecord(item)) continue;
		if (protocol === "openai-responses") {
			const type = typeof item.type === "string" ? item.type : "";
			if (type === "function_call_output" || type === "custom_tool_call_output") return "agent";
			if (type === "function_call" || type === "custom_tool_call") return "agent";
			if (type !== "message" || item.role !== "user") continue;
			return contentHasUserText(item.content) ? "user" : "agent";
		}
		const role = typeof item.role === "string" ? item.role : "";
		if (role === "system" || role === "developer") continue;
		if (role === "user") return contentHasUserText(item.content) ? "user" : "agent";
		return "agent";
	}
	return "user";
}

function contentHasUserText(content: unknown): boolean {
	if (typeof content === "string") return content.trim() !== "";
	if (!Array.isArray(content)) return content !== undefined && content !== null;
	for (const part of content) {
		if (!isRecord(part)) return true;
		const type = typeof part.type === "string" ? part.type : "";
		if (type === "tool_result") continue;
		if (type === "text" || type === "input_text" || type === "output_text") {
			if (typeof part.text === "string" && part.text !== "") return true;
			continue;
		}
		return true;
	}
	return false;
}

// NormalizeCopilotRequest subset: stream flag, chat usage inclusion, responses
// store/tools defaults, compat tool_choice/verbosity/snappy/temperature seeds.
function normalizeCopilotBody(
	body: Rec,
	protocol: Protocol,
	stream: boolean,
	compat: ReturnType<typeof copilotCompat>,
): Rec {
	const out: Rec = { ...body };
	// Upstream sets stream when streaming, on the Claude route, or when the
	// source payload carried the field; otherwise it is removed.
	if (stream || protocol === "anthropic" || out.stream !== undefined) {
		out.stream = stream;
	} else {
		delete out.stream;
	}
	const hasEffortSeed = compat.defaultEffort !== undefined || compat.defaultBudget !== undefined;
	if (
		protocol !== "anthropic" &&
		hasEffortSeed &&
		out.temperature === undefined &&
		out.top_p === undefined &&
		out.top_k === undefined
	) {
		out.temperature = 1;
	}
	if (protocol === "openai-chat") {
		if (compat.disableSnippy && !isRecord(out.snippy)) {
			out.snippy = { enabled: false };
		}
		if (compat.defaultToolChoice !== undefined && Array.isArray(out.tools) && out.tools.length > 0 && out.tool_choice === undefined) {
			out.tool_choice = compat.defaultToolChoice;
		}
		const streamOptions = isRecord(out.stream_options) ? out.stream_options : {};
		if (stream && streamOptions["include_usage"] === undefined) {
			out.stream_options = { ...streamOptions, include_usage: true };
		}
		if (Array.isArray(out.messages)) {
			out.messages = out.messages.map((message) => {
				if (isRecord(message) && message.role === "developer") {
					return { ...message, role: "system" };
				}
				return message;
			});
		}
		return out;
	}
	if (protocol === "openai-responses") {
		const hasTools = Array.isArray(out.tools) && out.tools.length > 0;
		if (out.tools === undefined && out.previous_response_id === undefined && out.conversation === undefined) {
			out.tools = [];
		}
		if (out.store === undefined) out.store = false;
		if (hasTools && out.parallel_tool_calls === undefined) out.parallel_tool_calls = true;
		if (Array.isArray(out.tools)) {
			out.tools = out.tools.map((tool) => {
				if (isRecord(tool) && tool.type === "function" && tool.strict === undefined) {
					return { ...tool, strict: false };
				}
				return tool;
			});
		}
		if (compat.defaultVerbosity !== undefined) {
			const text = isRecord(out.text) ? out.text : {};
			if (text.verbosity === undefined) out.text = { ...text, verbosity: compat.defaultVerbosity };
		}
		return out;
	}
	return out;
}

function inferenceHeaders(
	call: UpstreamCall,
	body: Rec,
	protocol: Protocol,
	accountSeed: string,
	compat: ReturnType<typeof copilotCompat>,
): Record<string, string> {
	const initiator = copilotInitiator(body, protocol);
	const sessionSeed = call.sessionId ?? accountSeed;
	const headers: Record<string, string> = {
		"content-type": "application/json",
		"user-agent": `${copilotCliUserAgent()} client/sdk`,
		"editor-version": COPILOT_CLI_EDITOR,
		"copilot-integration-id": "copilot-developer-cli",
		"x-github-api-version": INFERENCE_API_VERSION,
		"x-initiator": initiator,
		"x-interaction-type": `conversation-${initiator}`,
		"x-interaction-id": randomUUID(),
		"x-agent-task-id": randomUUID(),
		"x-client-session-id": uuidFromSeed(sessionSeed),
	};
	if (call.stream) headers["x-stainless-helper-method"] = "stream";
	if (protocol !== "anthropic") {
		headers.accept = "application/json";
		headers["openai-intent"] = "conversation-agent";
	}
	const visionPath = protocol === "openai-responses" ? "input" : "messages";
	const items = body[visionPath];
	if (Array.isArray(items) && items.some((item) => isRecord(item) && hasCopilotImage(item.content ?? item.output))) {
		headers["copilot-vision-request"] = "true";
	}
	if (protocol === "anthropic") {
		headers["anthropic-version"] = "2023-06-01";
		const thinking = isRecord(body.thinking) ? body.thinking : null;
		const betas = compat.anthropicBetas;
		if (
			thinking?.type === "adaptive" &&
			isRecord(thinking.block_binding) &&
			betas !== undefined &&
			betas.length > 0
		) {
			headers["anthropic-beta"] = betas.join(",");
		}
	}
	return headers;
}

export type CopilotExecutorDeps = {
	fetch?: OAuthFetch;
};

export function createCopilotExecutor(deps: CopilotExecutorDeps = {}): Executor {
	const fetchImpl = deps.fetch ?? defaultOAuthFetch;

	const execute = async (call: UpstreamCall, ctx: ExecuteContext): Promise<UpstreamResponse> => {
		const credential = requireOAuth(await ctx.credential(), ctx.account.id);
		const base = baseUrl(credential.meta);
		if (!trustedCopilotApi(base)) {
			throw new Error(`account ${ctx.account.id}: copilot: untrusted API endpoint`);
		}
		if (!isRecord(call.body)) {
			throw new Error("copilot: request body must be a JSON object");
		}
		const compat = copilotCompat(routeModel(call.model));
		const body = normalizeCopilotBody(call.body, call.protocol, call.stream, compat);
		const headers = {
			...inferenceHeaders(call, body, call.protocol, `${ctx.account.id}`, compat),
			authorization: `Bearer ${credential.accessToken}`,
		};
		const res = await fetchImpl(`${base}${endpointFor(call.model)}`, {
			method: "POST",
			headers,
			body: JSON.stringify(body),
			signal: ctx.signal,
		});
		return { status: res.status, headers: res.headers, body: res.body };
	};

	const listModels = async (ctx: ExecuteContext): Promise<ModelId[]> => {
		const credential = requireOAuth(await ctx.credential(), ctx.account.id);
		const base = baseUrl(credential.meta);
		if (!trustedCopilotApi(base)) {
			throw new Error(`account ${ctx.account.id}: copilot: untrusted API endpoint`);
		}
		const res = await fetchImpl(`${base}/models`, {
			method: "GET",
			headers: {
				"user-agent": copilotCliUserAgent(),
				accept: "application/json",
				authorization: `Bearer ${credential.accessToken}`,
				"copilot-integration-id": "copilot-sdk",
				"x-github-api-version": MODELS_API_VERSION,
			},
			signal: ctx.signal,
		});
		if (res.status < 200 || res.status >= 300) {
			throw new ModelListingHttpError(res.status, `copilot: model listing failed (HTTP ${res.status})`);
		}
		const text = await res.text();
		let data: unknown;
		try {
			data = JSON.parse(text) as unknown;
		} catch {
			throw new Error("copilot: invalid model directory");
		}
		const models = isRecord(data) && Array.isArray(data.data) ? data.data : [];
		const ids: string[] = [];
		for (const entry of models) {
			if (!isRecord(entry) || typeof entry.id !== "string" || entry.id === "" || entry.id === "auto") continue;
			const policy = isRecord(entry.policy) ? entry.policy : {};
			const state = typeof policy.state === "string" ? policy.state : "";
			if (state !== "" && state !== "enabled") continue;
			if (entry.model_picker_enabled === false) continue;
			const capabilities = isRecord(entry.capabilities) ? entry.capabilities : {};
			const type = typeof capabilities.type === "string" ? capabilities.type : "";
			if (type !== "" && type !== "chat") continue;
			ids.push(entry.id);
		}
		return ids.map((id) => modelId(id));
	};

	return {
		provider: providerId("copilot"),
		protocolFor(model) {
			return protocolForEndpoint(endpointFor(model));
		},
		execute,
		listModels,
	};
}
