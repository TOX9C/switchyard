import { randomUUID } from "node:crypto";
import { providerId } from "../domain/ids.ts";
import type { UpstreamFetch } from "../net/egress.ts";
import type { Protocol } from "../protocols/types.ts";
import { createApiKeyExecutor, type EncodedBody } from "./apiKey.ts";
import type { Executor, UpstreamCall } from "./types.ts";
import { mediaModels } from "./media.ts";
import { recognizeSpeech } from "./nvidia-asr.ts";

export const NVIDIA_PROVIDER_ID = providerId("nvidia");
export const NVIDIA_BASE_URL = "https://integrate.api.nvidia.com/v1";
const NVIDIA_MEDIA_BASE_URL = "https://ai.api.nvidia.com/v1";
const MAGPIE_BASE_URL = "https://877104f7-e885-42b9-8de8-f6e4c6303969.invocation.api.nvcf.nvidia.com";

function encodeNvidiaBody(call: UpstreamCall): EncodedBody | undefined {
	if (call.operation === undefined || typeof call.body !== "object" || call.body === null) return undefined;
	const body = { ...(call.body as Record<string, unknown>) };
	delete body.model;
	delete body.stream;
	if (call.operation === "image-generation") {
		return { body: JSON.stringify({ ...body, samples: 1 }), contentType: "application/json" };
	}
	if (call.operation !== "text-to-speech") return undefined;
	const boundary = `switchyard-${randomUUID()}`;
	const fields: Readonly<Record<string, string>> = {
		text: String(body.text ?? ""),
		language: String(body.language ?? "en-US"),
		voice: String(body.voice ?? "Magpie-Multilingual.EN-US.Aria"),
		encoding: "LINEAR_PCM",
		sample_rate_hz: String(body.sample_rate ?? 44100),
	};
	const multipart = Object.entries(fields)
		.map(([name, value]) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`)
		.join("");
	return {
		body: `${multipart}--${boundary}--\r\n`,
		contentType: `multipart/form-data; boundary=${boundary}`,
	};
}

// NVIDIA reads `reasoning` as an alias of `reasoning_content` and rejects a
// message carrying both ("duplicate field `reasoning_content`"). Some
// clients replay both in the history they send back.
function withoutDuplicateReasoning(body: unknown): unknown {
	if (typeof body !== "object" || body === null || !("messages" in body) || !Array.isArray(body.messages)) return body;
	let changed = false;
	const messages = body.messages.map((entry: unknown) => {
		if (typeof entry !== "object" || entry === null || !("reasoning" in entry) || !("reasoning_content" in entry)) return entry;
		changed = true;
		const { reasoning, ...rest } = entry;
		return { ...rest, reasoning_content: rest.reasoning_content || reasoning };
	});
	return changed ? { ...body, messages } : body;
}

// NVIDIA NIM is plain OpenAI chat completions: Bearer auth, model IDs keep
// their vendor prefix verbatim, and GET /models lists them.
export function createNvidiaExecutor(options: {
	fetchFn: UpstreamFetch;
	baseUrl?: string;
	defaultProtocol?: Protocol;
	recognizeFn?: typeof recognizeSpeech;
	proxyUrl?: () => string | null;
}): Executor {
	const base = createApiKeyExecutor({
		provider: NVIDIA_PROVIDER_ID,
		providerBaseUrl: options.baseUrl ?? NVIDIA_BASE_URL,
		defaultProtocol: options.defaultProtocol ?? "openai-chat",
		routeFor(model, operation) {
			if (operation === "image-generation") {
				return { baseUrl: NVIDIA_MEDIA_BASE_URL, protocol: "openai-chat", path: `/genai/${model}` };
			}
			if (operation === "text-to-speech") {
				return { baseUrl: MAGPIE_BASE_URL, protocol: "openai-chat", path: "/v1/audio/synthesize" };
			}
			return undefined;
		},
		encodeBody: encodeNvidiaBody,
		fetchFn: options.fetchFn,
	});
	const recognize = options.recognizeFn ?? ((call, ctx) => recognizeSpeech(call, ctx, undefined, options.proxyUrl?.() ?? null));
	return {
		...base,
		execute(call, ctx) {
			return call.operation === "speech-to-text" ? recognize(call, ctx)
				: base.execute({ ...call, body: withoutDuplicateReasoning(call.body) }, ctx);
		},
		async listModels(ctx, options) {
			const discovered = await base.listModels(ctx);
			if (options?.liveOnly) return discovered;
			return [...new Set([...discovered, ...mediaModels(NVIDIA_PROVIDER_ID)])].sort((a, b) => a.localeCompare(b));
		},
	};
}
