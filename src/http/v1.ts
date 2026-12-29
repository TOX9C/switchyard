// /v1 routes: chat completions, responses, messages and models. Streaming
// requests are hijacked onto a raw SSE response; everything else goes through
// Fastify's normal reply path.
import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { once } from "node:events";
import type { ServerResponse } from "node:http";
import { encodeSse, type SseEvent } from "../protocols/sse.ts";
import type { ClientProtocol } from "../protocols/types.ts";
import { clientError, codexRateLimitHeaders, isCodexResponsesClient } from "../pipeline/errors.ts";
import type { Pipeline, PipelineInput } from "../pipeline/pipeline.ts";
import type { StreamSink } from "../pipeline/stream.ts";
import { clientDisconnectSignal } from "./server.ts";

const DRAIN_TIMEOUT_MS = 60_000;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function headerValue(value: string | string[] | undefined): string | undefined {
	return Array.isArray(value) ? value[0] : value;
}

function isCodexClient(request: FastifyRequest): boolean {
	return isCodexResponsesClient(
		headerValue(request.headers["user-agent"]),
		headerValue(request.headers.originator),
	);
}

// Lazy-commit SSE sink: headers go out on the first event or keep-alive, so
// pre-byte failures can still be returned as plain HTTP errors.
function createSink(raw: ServerResponse, controller: AbortController): StreamSink & { end(): void } {
	let committed = false;
	let draining: Promise<boolean> | undefined;
	const commit = (): void => {
		if (committed) return;
		committed = true;
		raw.writeHead(200, {
			"content-type": "text/event-stream; charset=utf-8",
			"cache-control": "no-cache, no-transform",
			connection: "keep-alive",
			"x-accel-buffering": "no",
		});
	};
	const close = (): false => {
		controller.abort();
		raw.destroy();
		return false;
	};
	const write = (chunk: Uint8Array | string): boolean | Promise<boolean> => {
		if (controller.signal.aborted || raw.destroyed || raw.writableEnded) return false;
		if (draining !== undefined) return draining.then((ready) => ready && write(chunk));
		try {
			commit();
			if (raw.write(chunk)) return true;
		} catch {
			return close();
		}
		const timeout = setTimeout(close, DRAIN_TIMEOUT_MS).unref();
		draining = once(raw, "drain", { signal: controller.signal })
			.then(() => !raw.destroyed, close)
			.finally(() => {
				clearTimeout(timeout);
				draining = undefined;
			});
		return draining;
	};
	return {
		get committed() {
			return committed;
		},
		write(event: SseEvent) {
			return write(encodeSse(event));
		},
		keepAlive(): void {
			// Comments are optional while the client isn't reading.
			if (draining === undefined) void write(": keep-alive\n\n");
		},
		flush(): void {
			try {
				(raw as ServerResponse & { flush?: () => void }).flush?.();
			} catch {
				// best effort
			}
		},
		end(): void {
			try {
				raw.end();
			} catch {
				// already closed
			}
		},
	};
}

async function handleRequest(
	pipeline: Pipeline,
	protocol: ClientProtocol,
	request: FastifyRequest,
	reply: FastifyReply,
): Promise<unknown> {
	const body = request.body;
	if (!isRecord(body)) {
		const err = clientError(protocol, 400, "request body must be a JSON object", null);
		return reply.code(err.status).send(err.body);
	}
	const codexClient = protocol === "openai-responses" && isCodexClient(request);

	const controller = new AbortController();
	let finished = false;
	const abort = () => {
		if (!finished) controller.abort();
	};
	reply.raw.once("close", abort);
	reply.raw.once("error", abort);

	const input: PipelineInput = {
		protocol,
		body,
		headers: request.headers,
		signal: controller.signal,
	};
	const stream = body["stream"] === true;

	if (!stream) {
		const outcome = await pipeline.handleJson(input);
		finished = true;
		if (outcome.kind === "cancelled") {
			if (!reply.raw.destroyed) reply.raw.end();
			return reply;
		}
		if (outcome.retryAfterSeconds !== null) {
			reply.header("retry-after", String(outcome.retryAfterSeconds));
		}
		if (codexClient) {
			for (const [name, value] of Object.entries(codexRateLimitHeaders(outcome.resetsAt))) reply.header(name, value);
		}
		return reply.code(outcome.status).send(outcome.body);
	}

	reply.hijack();
	const sink = createSink(reply.raw, controller);
	const result = await pipeline.handleStream(input, sink).catch(() => {
		// The upstream turn may already be complete. Don't retry or append a
		// second terminal frame after a failed local write.
		console.error("[http] SSE request failed");
		return { kind: "error" as const, status: 500, message: "Internal server error", retryAfterSeconds: null, resetsAt: undefined };
	});
	finished = true;
	if (controller.signal.aborted || reply.raw.destroyed) return reply;
	if (result.kind === "error" && !sink.committed) {
		const err = clientError(
			protocol,
			result.status,
			result.message,
			result.retryAfterSeconds,
			result.resetsAt,
			codexClient,
		);
		const headers: Record<string, string> = { "content-type": "application/json; charset=utf-8" };
		if (err.retryAfterSeconds !== null) headers["retry-after"] = String(err.retryAfterSeconds);
		if (codexClient) {
			Object.assign(headers, codexRateLimitHeaders(result.resetsAt));
		}
		reply.raw.writeHead(err.status, headers);
		reply.raw.end(JSON.stringify(err.body));
		return reply;
	}
	sink.end();
	return reply;
}

export function v1Routes(pipeline: Pipeline): FastifyPluginAsync {
	return async function plugin(app: FastifyInstance): Promise<void> {
		app.post("/v1/chat/completions", (request, reply) =>
			handleRequest(pipeline, "openai-chat", request, reply),
		);
		app.post("/v1/responses", (request, reply) =>
			handleRequest(pipeline, "openai-responses", request, reply),
		);
		app.post("/v1/messages", (request, reply) =>
			handleRequest(pipeline, "anthropic", request, reply),
		);
		app.get("/v1/models", async (_request, reply) => {
			const signal = clientDisconnectSignal(reply);
			try {
				const data = await pipeline.listModels(signal);
				if (!signal.aborted) return reply.send({ object: "list", data });
			} catch (error) {
				if (!signal.aborted) throw error;
			}
		});
	};
}
