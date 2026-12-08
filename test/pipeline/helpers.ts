import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { DatabaseSync } from "node:sqlite";
import { createAccount, type Account } from "../../src/domain/account.ts";
import { modelId, providerId, type ProviderId } from "../../src/domain/ids.ts";
import { createCallRecorder, type CallRecorder } from "../../src/logs/recorder.ts";
import { createPipeline, type Pipeline, type PipelineDeps } from "../../src/pipeline/index.ts";
import type { PipelineInput } from "../../src/pipeline/prepare.ts";
import type { StreamSink } from "../../src/pipeline/stream.ts";
import type { ClientProtocol } from "../../src/protocols/types.ts";
import type { SseEvent } from "../../src/protocols/sse.ts";
import type { Executor, UpstreamCall, UpstreamResponse } from "../../src/providers/types.ts";
import type { Protocol } from "../../src/protocols/types.ts";
import { createBindingCache, type BindingCache } from "../../src/routing/bindings.ts";
import { loadSecretBox, type SecretBox } from "../../src/storage/secrets.ts";
import { openDb } from "../../src/storage/db.ts";
import { upsertAccount } from "../../src/storage/accounts.ts";
import { upsertProvider } from "../../src/storage/providers.ts";

export const TEST_SECRET_ENV = { SWITCHYARD_SECRET_KEY: "ab".repeat(32) };

export type StubCall = { call: UpstreamCall; account: Account; signal: AbortSignal };

export type StubExecutor = Executor & { calls: StubCall[] };

export function stubExecutor(
	provider: string,
	handler: (args: StubCall) => UpstreamResponse | Promise<UpstreamResponse>,
	options: { protocol?: Protocol; models?: string[] } = {},
): StubExecutor {
	const calls: StubCall[] = [];
	return {
		provider: providerId(provider),
		calls,
		protocolFor: () => options.protocol ?? "openai-chat",
		async execute(call, ctx) {
			const stub: StubCall = { call, account: ctx.account, signal: ctx.signal };
			calls.push(stub);
			return handler(stub);
		},
		async listModels() {
			return (options.models ?? []).map((id) => modelId(id));
		},
	};
}

export function streamOf(text: string): ReadableStream<Uint8Array> {
	const bytes = new TextEncoder().encode(text);
	return new ReadableStream<Uint8Array>({
		start(controller) {
			if (bytes.length > 0) controller.enqueue(bytes);
			controller.close();
		},
	});
}

export function jsonUpstream(
	body: unknown,
	options: { status?: number; headers?: Record<string, string> } = {},
): UpstreamResponse {
	return {
		status: options.status ?? 200,
		headers: new Headers(options.headers ?? {}),
		body: streamOf(JSON.stringify(body)),
	};
}

export function sseUpstream(
	body: string,
	options: { status?: number; headers?: Record<string, string> } = {},
): UpstreamResponse {
	return {
		status: options.status ?? 200,
		headers: new Headers({ "content-type": "text/event-stream", ...(options.headers ?? {}) }),
		body: streamOf(body),
	};
}

export function openAIChunk(text: string): string {
	return `data: ${JSON.stringify({
		id: "chatcmpl-1",
		object: "chat.completion.chunk",
		choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
	})}\n\n`;
}

export const SSE_DONE = "data: [DONE]\n\n";

export function chatCompletion(text = "ok", usage = true): Record<string, unknown> {
	return {
		id: "chatcmpl-1",
		object: "chat.completion",
		choices: [
			{
				index: 0,
				message: { role: "assistant", content: text },
				finish_reason: "stop",
			},
		],
		...(usage
			? { usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }
			: {}),
	};
}

export function collectSink(): StreamSink & { events: SseEvent[]; keepAlives: number } {
	const events: SseEvent[] = [];
	let committed = false;
	let keepAlives = 0;
	return {
		get committed() {
			return committed;
		},
		write(event) {
			committed = true;
			events.push(event);
			return true;
		},
		keepAlive() {
			committed = true;
			keepAlives += 1;
		},
		flush() {},
		events,
		get keepAlives() {
			return keepAlives;
		},
	};
}

export function input(
	protocol: ClientProtocol,
	body: unknown,
	headers: Record<string, string> = {},
	signal?: AbortSignal,
): PipelineInput {
	return {
		protocol,
		body,
		headers,
		signal: signal ?? new AbortController().signal,
	};
}

export function chatBody(model: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		model,
		messages: [{ role: "user", content: "hi" }],
		...extra,
	};
}

export type Harness = {
	db: DatabaseSync;
	dataDir: string;
	secrets: SecretBox;
	recorder: CallRecorder;
	bindings: BindingCache;
	pipeline: Pipeline;
	deps: PipelineDeps;
};

export function makeHarness(
	t: TestContext,
	executors: ReadonlyMap<ProviderId, Executor> | Executor[],
): Harness {
	const dir = mkdtempSync(join(tmpdir(), "switchyard-pipeline-"));
	const db = openDb(join(dir, "switchyard.sqlite"));
	const dataDir = join(dir, "data");
	const secrets = loadSecretBox(TEST_SECRET_ENV);
	const recorder = createCallRecorder({ db, dataDir });
	t.after(async () => {
		await recorder.close();
		db.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const bindings = createBindingCache({ ttlMs: () => 300_000 });
	const map = Array.isArray(executors)
		? new Map(executors.map((executor) => [executor.provider, executor]))
		: new Map(executors);
	// No retry budget by default: a test sees one round of attempts, as before
	// retries learned to wait; retry tests opt in.
	const deps: PipelineDeps = { db, secrets, executors: map, recorder, bindings, retryBudgetMs: 0 };
	return { db, dataDir, secrets, recorder, bindings, deps, pipeline: createPipeline(deps) };
}

export function addProvider(db: DatabaseSync, id: string): void {
	upsertProvider(db, { id });
}

export function addAccount(
	db: DatabaseSync,
	secrets: SecretBox,
	options: { id: string; provider: string; label?: string; enabled?: boolean; priority?: number },
): Account {
	addProvider(db, options.provider);
	const credential = JSON.stringify({ kind: "api-key", key: `sk-${options.id}` });
	return upsertAccount(
		db,
		createAccount({
			id: options.id,
			provider: options.provider,
			label: options.label ?? options.id,
			enabled: options.enabled,
			priority: options.priority,
			secret: secrets.seal(credential),
		}),
	);
}
