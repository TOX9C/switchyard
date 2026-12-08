// /v1 routes: chat completions, responses, messages and models. Streaming
// requests are hijacked onto a raw SSE response; everything else goes through
// Fastify's normal reply path.
import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import type { ServerResponse } from "node:http";
import { encodeSse, type SseEvent } from "../protocols/sse.ts";
import type { ClientProtocol } from "../protocols/types.ts";
import { clientError } from "../pipeline/errors.ts";
import type { Pipeline, PipelineInput } from "../pipeline/pipeline.ts";
import type { StreamSink } from "../pipeline/stream.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Lazy-commit SSE sink: headers go out on the first event or keep-alive, so
// pre-byte failures can still be returned as plain HTTP errors.
function createSink(raw: ServerResponse): StreamSink & { end(): void } {
	let committed = false;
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
	return {
		get committed() {
			return committed;
		},
		write(event: SseEvent): boolean {
			commit();
			try {
				raw.write(encodeSse(event));
				return !raw.destroyed;
			} catch {
				return false;
			}
		},
		keepAlive(): void {
			commit();
			try {
				raw.write(": keep-alive\n\n");
			} catch {
				// Client went away; the close handler aborts the upstream call.
			}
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

	const controller = new AbortController();
	let finished = false;
	reply.raw.on("close", () => {
		if (!finished) controller.abort();
	});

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
		return reply.code(outcome.status).send(outcome.body);
	}

	reply.hijack();
	const sink = createSink(reply.raw);
	const result = await pipeline.handleStream(input, sink).catch((error: unknown) => {
		// The upstream turn may already be complete. Don't retry or append a
		// second terminal frame after a failed local write.
		console.error("[http] SSE request failed:", error instanceof Error ? error.message : "unknown error");
		return { kind: "error" as const, status: 500, message: "Internal server error", retryAfterSeconds: null };
	});
	finished = true;
	if (result.kind === "error" && !sink.committed && !reply.raw.destroyed) {
		const err = clientError(protocol, result.status, result.message, result.retryAfterSeconds);
		const headers: Record<string, string> = { "content-type": "application/json; charset=utf-8" };
		if (err.retryAfterSeconds !== null) headers["retry-after"] = String(err.retryAfterSeconds);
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
			return reply.send({ object: "list", data: await pipeline.listModels() });
		});
	};
}
