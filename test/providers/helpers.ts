import { createAccount } from "../../src/domain/account.ts";
import { modelId, providerId, type ModelId, type ProviderId } from "../../src/domain/ids.ts";
import type { UpstreamFetch, UpstreamFetchInit, UpstreamFetchResponse } from "../../src/net/egress.ts";
import type { Credential, ExecuteContext, UpstreamCall } from "../../src/providers/types.ts";

export type RecordedCall = { url: string; init: UpstreamFetchInit };

export function stubFetch(
	handler: (url: string, init: UpstreamFetchInit) => UpstreamFetchResponse | Promise<UpstreamFetchResponse> = () =>
		jsonResponse({}),
): { fetchFn: UpstreamFetch; calls: RecordedCall[] } {
	const calls: RecordedCall[] = [];
	const fetchFn: UpstreamFetch = async (url, init) => {
		calls.push({ url, init });
		return handler(url, init);
	};
	return { fetchFn, calls };
}

export function streamResponse(
	body: string,
	options: { status?: number; headers?: Record<string, string> } = {},
): UpstreamFetchResponse {
	const bytes = new TextEncoder().encode(body);
	return {
		status: options.status ?? 200,
		headers: new Headers(options.headers ?? { "content-type": "text/event-stream" }),
		body: new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(bytes);
				controller.close();
			},
		}),
		text: async () => body,
	};
}

export function jsonResponse(body: unknown, status = 200): UpstreamFetchResponse {
	return {
		status,
		headers: new Headers({ "content-type": "application/json" }),
		body: null,
		text: async () => JSON.stringify(body),
	};
}

export async function readBody(response: { body: ReadableStream<Uint8Array> | null }): Promise<string> {
	if (response.body === null) return "";
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		chunks.push(value);
	}
	const total = chunks.reduce((n, c) => n + c.length, 0);
	const merged = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		merged.set(chunk, offset);
		offset += chunk.length;
	}
	return new TextDecoder().decode(merged);
}

export function testContext(
	key = "sk-test-key",
	credential: Credential = { kind: "api-key", key },
): ExecuteContext {
	return {
		account: createAccount({ id: "acc-1", provider: "nvidia", label: "test", secret: "sealed" }),
		credential: async () => credential,
		signal: new AbortController().signal,
	};
}

export function testCall(overrides: Partial<UpstreamCall> = {}): UpstreamCall {
	return {
		protocol: "openai-chat",
		model: modelId("test-model"),
		body: { model: "test-model", messages: [] },
		stream: false,
		sessionId: null,
		...overrides,
	};
}

export function pid(id: string): ProviderId {
	return providerId(id);
}

export function mid(id: string): ModelId {
	return modelId(id);
}
