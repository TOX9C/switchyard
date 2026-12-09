// Ported from cliproxy/internal/runtime/executor/antigravity_executor.go @ 47f18e4
// and cliproxy/internal/runtime/executor/antigravity_executor_request.go @ 47f18e4.
// Wire facts cross-checked with the previous Switchyard implementation
// (main:src/providers/antigravity.ts, main:src/protocols/antigravity.ts).
import { createHash, randomUUID } from "node:crypto";
import { modelId, providerId, type ModelId } from "../domain/ids.ts";
import type {
	Credential,
	ExecuteContext,
	Executor,
	UpstreamCall,
	UpstreamResponse,
} from "./types.ts";
import { ModelListingHttpError } from "./types.ts";
import { ANTIGRAVITY_ENDPOINTS, discoverAntigravityProject } from "../oauth/antigravity.ts";
import { ANTIGRAVITY_USER_AGENT } from "../oauth/public-clients.ts";
import type { OAuthFetch } from "../oauth/http.ts";
import { defaultOAuthFetch } from "../oauth/http.ts";

const STREAM_PATH = "v1internal:streamGenerateContent?alt=sse";
const GENERATE_PATH = "v1internal:generateContent";
const MODELS_PATH = "v1internal:fetchAvailableModels";

const encoder = new TextEncoder();

export type AntigravityExecutorDeps = {
	fetch?: OAuthFetch;
};

type Rec = Record<string, unknown>;

function isRecord(value: unknown): value is Rec {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function firstUserText(body: Rec): string {
	const contents = body.contents;
	if (!Array.isArray(contents)) return "";
	for (const raw of contents) {
		if (!isRecord(raw) || raw.role !== "user") continue;
		const parts = raw.parts;
		if (typeof parts === "string") return parts;
		if (!Array.isArray(parts)) continue;
		const texts: string[] = [];
		for (const part of parts) {
			if (isRecord(part) && part.text !== undefined) texts.push(String(part.text));
		}
		return texts.join("");
	}
	return "";
}

// main:src/protocols/gemini.ts stableSessionId — sha256 of the first user
// text, first 32 hex chars. Used when the caller supplies no sessionId.
export function stableSessionId(body: unknown): string {
	const text = isRecord(body) ? firstUserText(body) : "";
	return createHash("sha256").update(text).digest("hex").slice(0, 32);
}

// Antigravity's Gemini models reject thinking levels MINIMAL, NONE and XHIGH
// but accept low/medium/high/max (measured upstream; see
// main:src/protocols/antigravity.ts EFFORT_CLAMP).
const EFFORT_CLAMP: Readonly<Record<string, string>> = {
	minimal: "low",
	none: "low",
	xhigh: "high",
};

function clampThinkingLevel(level: unknown): unknown {
	if (typeof level !== "string") return level;
	const lower = level.toLowerCase();
	const clamped = EFFORT_CLAMP[lower];
	return clamped ?? lower;
}

// thinkingConfig canonicalization: drop snake_case duplicates, normalize
// thinkingLevel casing and clamp rejected levels. thinkingBudget passes
// through untouched.
function normalizeThinkingConfig(config: Rec): Rec {
	const out: Rec = { ...config };
	delete out.thinking_level;
	delete out.thinking_budget;
	delete out.include_thoughts;
	if ("thinkingLevel" in out) out.thinkingLevel = clampThinkingLevel(out.thinkingLevel);
	if ("thinkingBudget" in out) out.thinkingBudget = Number(out.thinkingBudget);
	if ("includeThoughts" in out) out.includeThoughts = out.includeThoughts === true || out.includeThoughts === "true";
	return out;
}

function normalizeRequest(inner: Rec): Rec {
	const out: Rec = { ...inner };
	delete out.model;
	delete out.safetySettings;
	// systemInstruction must carry role "user" for the Antigravity backend.
	const system = out.systemInstruction;
	if (isRecord(system) && system.role !== "user") {
		out.systemInstruction = { ...system, role: "user" };
	}
	// functionResponse.result -> output when result is the only payload key.
	const normalizeFunctionResponse = (value: unknown): unknown => {
		if (!isRecord(value)) return value;
		const response = value.response;
		if (!isRecord(response)) return value;
		const keys = Object.keys(response);
		if (keys.length === 1 && keys[0] === "result") {
			return { ...value, response: { output: response.result } };
		}
		return value;
	};
	if (Array.isArray(out.contents)) {
		out.contents = out.contents.map((content) => {
			if (!isRecord(content) || !Array.isArray(content.parts)) return content;
			return {
				...content,
				parts: content.parts.map((part) =>
					isRecord(part) && "functionResponse" in part
						? { ...part, functionResponse: normalizeFunctionResponse(part.functionResponse) }
						: part,
				),
			};
		});
	}
	const generationConfig = out.generationConfig;
	if (isRecord(generationConfig) && isRecord(generationConfig.thinkingConfig)) {
		out.generationConfig = {
			...generationConfig,
			thinkingConfig: normalizeThinkingConfig(generationConfig.thinkingConfig as Rec),
		};
	}
	return out;
}

function requestTypeFor(model: string): string {
	return model.toLowerCase().includes("image") ? "image_gen" : "agent";
}

// Envelope key order follows the upstream canonical payload ordering
// (antigravity_executor_key_order_test.go): project, requestId, request,
// model, userAgent, requestType.
function buildEnvelope(body: unknown, model: string, projectId: string, sessionId: string): string {
	const inner = isRecord(body) ? body : {};
	const request: Rec = { ...normalizeRequest(inner), sessionId };
	const requestType = requestTypeFor(model);
	const requestId = requestType === "image_gen" ? `image_gen/${randomUUID()}` : randomUUID();
	const envelope: Rec = {
		project: projectId,
		requestId,
		request,
		model,
		userAgent: "antigravity",
		requestType,
	};
	return JSON.stringify(envelope);
}

// Unwrap {"response": <gemini payload>} for a non-stream JSON body.
function unwrapJsonBody(text: string): string {
	try {
		const parsed = JSON.parse(text) as unknown;
		if (isRecord(parsed) && isRecord(parsed.response)) {
			return JSON.stringify(parsed.response);
		}
	} catch {
		// not JSON; pass through
	}
	return text;
}

// Re-emit an SSE stream with each `data:` line's envelope `response` field
// unwrapped, so downstream translators see plain Gemini events. Event blocks
// are reassembled on blank lines; non-data lines pass through verbatim.
export function unwrapAntigravitySseStream(stream: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
	const decoder = new TextDecoder();
	const out = new TransformStream<Uint8Array, Uint8Array>();
	const writer = out.writable.getWriter();
	void (async () => {
		const reader = stream.getReader();
		void writer.closed.catch(() => reader.cancel()).catch(() => {});
		let buffer = "";
		let block: string[] = [];

		const flushBlock = async (): Promise<void> => {
			if (block.length === 0) return;
			const lines = block;
			block = [];
			const emitted: string[] = [];
			for (const line of lines) {
				if (line.startsWith("data:")) {
					const payload = line.slice(5).replace(/^ /, "");
					if (payload === "[DONE]") {
						emitted.push(line);
						continue;
					}
					try {
						const parsed = JSON.parse(payload) as unknown;
						if (isRecord(parsed) && isRecord(parsed.response)) {
							emitted.push(`data: ${JSON.stringify(parsed.response)}`);
							continue;
						}
					} catch {
						// not JSON; pass through
					}
				}
				emitted.push(line);
			}
			await writer.write(encoder.encode(`${emitted.join("\n")}\n\n`));
		};

		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				buffer += decoder.decode(value, { stream: true });
				let newline = buffer.indexOf("\n");
				while (newline !== -1) {
					let line = buffer.slice(0, newline);
					buffer = buffer.slice(newline + 1);
					if (line.endsWith("\r")) line = line.slice(0, -1);
					if (line === "") {
						await flushBlock();
					} else {
						block.push(line);
					}
					newline = buffer.indexOf("\n");
				}
			}
			buffer += decoder.decode();
			if (buffer.length > 0) {
				let line = buffer;
				if (line.endsWith("\r")) line = line.slice(0, -1);
				if (line === "") await flushBlock();
				else block.push(line);
			}
			await flushBlock();
		} catch {
			// upstream stream failed; the reader side sees the truncated output
		} finally {
			reader.releaseLock();
			await writer.close().catch(() => {});
		}
	})();
	return out.readable;
}

function streamOf(text: string): ReadableStream<Uint8Array> {
	return new ReadableStream({
		start(controller) {
			controller.enqueue(encoder.encode(text));
			controller.close();
		},
	});
}

function baseUrl(meta: Readonly<Record<string, string>>): string {
	const custom = meta["base_url"]?.trim();
	return (custom !== undefined && custom !== "" ? custom : ANTIGRAVITY_ENDPOINTS.apiUrl).replace(/\/+$/, "");
}

function requireOAuth(credential: Credential, accountId: string): Extract<Credential, { kind: "oauth" }> {
	if (credential.kind !== "oauth") {
		throw new Error(`account ${accountId}: Antigravity requires an OAuth credential`);
	}
	return credential;
}

async function resolveProjectId(
	credential: Extract<Credential, { kind: "oauth" }>,
	deps: AntigravityExecutorDeps,
): Promise<string> {
	const existing = credential.meta["project_id"]?.trim();
	if (existing !== undefined && existing !== "") return existing;
	return discoverAntigravityProject(credential.accessToken, ANTIGRAVITY_ENDPOINTS, {
		fetch: deps.fetch,
	});
}

export function createAntigravityExecutor(deps: AntigravityExecutorDeps = {}): Executor {
	const fetchImpl = deps.fetch ?? defaultOAuthFetch;

	const execute = async (call: UpstreamCall, ctx: ExecuteContext): Promise<UpstreamResponse> => {
		const credential = requireOAuth(await ctx.credential(), ctx.account.id);
		const projectId = await resolveProjectId(credential, deps);
		const sessionId = call.sessionId ?? stableSessionId(call.body);
		const payload = buildEnvelope(call.body, call.model, projectId, sessionId);
		const base = baseUrl(credential.meta);
		const path = call.stream ? STREAM_PATH : GENERATE_PATH;
		const res = await fetchImpl(`${base}/${path}`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${credential.accessToken}`,
				"user-agent": ANTIGRAVITY_USER_AGENT,
			},
			body: payload,
			signal: ctx.signal,
		});
		if (!res.ok || res.status < 200 || res.status >= 300) {
			return { status: res.status, headers: res.headers, body: res.body };
		}
		if (call.stream) {
			return { status: res.status, headers: res.headers, body: unwrapAntigravitySseStream(res.body ?? new ReadableStream()) };
		}
		const text = await res.text();
		return { status: res.status, headers: res.headers, body: streamOf(unwrapJsonBody(text)) };
	};

	const listModels = async (ctx: ExecuteContext): Promise<ModelId[]> => {
		const credential = requireOAuth(await ctx.credential(), ctx.account.id);
		const projectId = await resolveProjectId(credential, deps);
		const base = baseUrl(credential.meta);
		const res = await fetchImpl(`${base}/${MODELS_PATH}`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${credential.accessToken}`,
				"user-agent": ANTIGRAVITY_USER_AGENT,
			},
			body: JSON.stringify({ project: projectId }),
			signal: ctx.signal,
		});
		if (!res.ok) {
			throw new ModelListingHttpError(res.status, `antigravity: model listing failed (HTTP ${res.status})`);
		}
		const data = (await res.json()) as { models?: unknown };
		const models = isRecord(data.models) ? data.models : {};
		return Object.keys(models).map((id) => modelId(id));
	};

	return {
		provider: providerId("antigravity"),
		protocolFor: () => "gemini",
		execute,
		listModels,
	};
}
