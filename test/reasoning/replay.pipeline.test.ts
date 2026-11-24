import { test } from "node:test";
import assert from "node:assert/strict";
import { parseRoute } from "../../src/domain/route.ts";
import { resolveRoute, type ResolvedRoute } from "../../src/pipeline/resolve.ts";
import { executeRequest, type PipelineDeps } from "../../src/pipeline/execute.ts";
import { createMemorySink } from "../../src/pipeline/sink.ts";
import { createReasoningCache } from "../../src/reasoning/cache.ts";
import {
	addConnection,
	addCredential,
	addProvider,
	chatRequestBody,
	jsonScript,
	makeDeps,
	makeRepoEnv,
	sseScript,
	startMockUpstream,
	type MockUpstream,
	type RepoEnv,
} from "../pipeline/helpers.ts";

const KIMI_MODEL = "moonshotai/kimi-k3.1-pro";

const CHAT_OK = {
	id: "chatcmpl-1",
	object: "chat.completion",
	choices: [
		{
			index: 0,
			message: { role: "assistant", content: "done" },
			finish_reason: "stop",
		},
	],
	usage: { prompt_tokens: 3, completion_tokens: 2 },
};

const ANTHROPIC_OK = {
	id: "msg_1",
	type: "message",
	role: "assistant",
	model: "m",
	content: [{ type: "text", text: "ok" }],
	stop_reason: "end_turn",
	usage: { input_tokens: 3, output_tokens: 2 },
};

function reasoningDeps(repo: RepoEnv["repo"], over: Partial<PipelineDeps> = {}): PipelineDeps {
	return makeDeps(repo, {
		reasoning: createReasoningCache({ maxEntries: 500, ttlMs: 3_600_000, now: Date.now }),
		...over,
	}).deps;
}

async function runReq(
	route: ResolvedRoute,
	deps: PipelineDeps,
	body: unknown,
	stream: boolean,
) {
	const sink = createMemorySink();
	await executeRequest(
		{
			requestId: "req",
			client: "test",
			route,
			body,
			stream,
			signal: new AbortController().signal,
			sink,
		},
		deps,
	);
}

function upstreamBody(mock: MockUpstream, index: number): Record<string, unknown> {
	return JSON.parse(mock.requests[index]?.body ?? "{}") as Record<string, unknown>;
}

type Fixture = {
	env: RepoEnv;
	mock: MockUpstream;
	route: ResolvedRoute;
	deps: PipelineDeps;
};

async function kimiFixture(): Promise<Fixture> {
	const mock = await startMockUpstream();
	const env = makeRepoEnv();
	addProvider(env.repo, { id: "nvidia", baseUrl: mock.url });
	const conn = addConnection(env.repo, { id: "main", providerId: "nvidia" });
	addCredential(env.repo, conn, "k1", "sec-a");
	const route = resolveRoute(
		parseRoute(`nvidia@main/${KIMI_MODEL}`),
		"openai-chat",
		env.repo,
	);
	return { env, mock, route, deps: reasoningDeps(env.repo) };
}

const TOOL_STREAM = [
	JSON.stringify({
		id: "c1",
		object: "chat.completion.chunk",
		choices: [
			{ index: 0, delta: { role: "assistant", reasoning_content: "think-hard" }, finish_reason: null },
		],
	}),
	JSON.stringify({
		id: "c1",
		object: "chat.completion.chunk",
		choices: [
			{
				index: 0,
				delta: {
					tool_calls: [
						{
							index: 0,
							id: "call_1",
							type: "function",
							function: { name: "get_weather", arguments: '{"city":"Paris"}' },
						},
					],
				},
				finish_reason: null,
			},
		],
	}),
	JSON.stringify({
		id: "c1",
		object: "chat.completion.chunk",
		choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
		usage: { prompt_tokens: 5, completion_tokens: 7 },
	}),
	"[DONE]",
];

const PLAIN_STREAM = [
	JSON.stringify({
		id: "c2",
		object: "chat.completion.chunk",
		choices: [
			{ index: 0, delta: { role: "assistant", content: "answer one", reasoning_content: "ponder" }, finish_reason: null },
		],
	}),
	JSON.stringify({
		id: "c2",
		object: "chat.completion.chunk",
		choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
		usage: { prompt_tokens: 5, completion_tokens: 7 },
	}),
	"[DONE]",
];

test("streamed tool-call reasoning is replayed into the next upstream request", async () => {
	const f = await kimiFixture();
	try {
		f.mock.setScript("sec-a", (req, res, ctx) => {
			if (ctx.body.includes('"stream":true')) {
				for (const e of TOOL_STREAM) res.write(`data: ${e}\n\n`);
				res.end();
			} else {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify(CHAT_OK));
			}
		});

		await runReq(
			f.route,
			f.deps,
			{ model: KIMI_MODEL, stream: true, messages: [{ role: "user", content: "weather?" }] },
			true,
		);
		await runReq(
			f.route,
			f.deps,
			{
				model: KIMI_MODEL,
				stream: false,
				messages: [
					{ role: "user", content: "weather?" },
					{
						role: "assistant",
						content: "",
						tool_calls: [
							{
								id: "call_1",
								type: "function",
								function: { name: "get_weather", arguments: '{"city":"Paris"}' },
							},
						],
					},
					{ role: "tool", tool_call_id: "call_1", content: "sunny" },
					{ role: "user", content: "thanks" },
				],
			},
			false,
		);

		const sent = upstreamBody(f.mock, 1);
		const messages = sent.messages as Record<string, unknown>[];
		assert.equal(messages[1]?.reasoning_content, "think-hard");
	} finally {
		f.env.cleanup();
		await f.mock.close();
	}
});

test("plain assistant turn reasoning is restored by transcript key", async () => {
	const f = await kimiFixture();
	try {
		f.mock.setScript("sec-a", sseScript(PLAIN_STREAM));
		const body1 = {
			model: KIMI_MODEL,
			stream: true,
			messages: [{ role: "user", content: "question one" }],
		};
		await runReq(f.route, f.deps, body1, true);
		await runReq(
			f.route,
			f.deps,
			{
				model: KIMI_MODEL,
				stream: true,
				messages: [
					{ role: "user", content: "question one" },
					{ role: "assistant", content: "answer one" },
					{ role: "user", content: "question two" },
				],
			},
			true,
		);
		const sent = upstreamBody(f.mock, 1);
		const messages = sent.messages as Record<string, unknown>[];
		assert.equal(messages[1]?.reasoning_content, "ponder");
	} finally {
		f.env.cleanup();
		await f.mock.close();
	}
});

test("a different connection never sees another connection's reasoning", async () => {
	const f = await kimiFixture();
	try {
		f.mock.setScript("sec-a", sseScript(TOOL_STREAM));
		f.mock.setScript("sec-b", jsonScript(200, CHAT_OK));
		const conn2 = addConnection(f.env.repo, { id: "second", providerId: "nvidia" });
		addCredential(f.env.repo, conn2, "k2", "sec-b");
		const route2 = resolveRoute(
			parseRoute(`nvidia@second/${KIMI_MODEL}`),
			"openai-chat",
			f.env.repo,
		);

		await runReq(
			f.route,
			f.deps,
			{ model: KIMI_MODEL, stream: true, messages: [{ role: "user", content: "weather?" }] },
			true,
		);
		await runReq(
			route2,
			f.deps,
			{
				model: KIMI_MODEL,
				messages: [
					{ role: "user", content: "weather?" },
					{
						role: "assistant",
						content: "",
						tool_calls: [
							{
								id: "call_1",
								type: "function",
								function: { name: "get_weather", arguments: '{"city":"Paris"}' },
							},
						],
					},
					{ role: "tool", tool_call_id: "call_1", content: "sunny" },
				],
			},
			false,
		);
		const sent = upstreamBody(f.mock, 1);
		const messages = sent.messages as Record<string, unknown>[];
		assert.equal(messages[1]?.reasoning_content, undefined);
	} finally {
		f.env.cleanup();
		await f.mock.close();
	}
});

test("non-thinking model on the same provider gets no replay", async () => {
	const f = await kimiFixture();
	try {
		f.mock.setScript("sec-a", sseScript(TOOL_STREAM));
		const plainRoute = resolveRoute(parseRoute("nvidia@main/gpt-5"), "openai-chat", f.env.repo);
		await runReq(
			f.route,
			f.deps,
			{ model: KIMI_MODEL, stream: true, messages: [{ role: "user", content: "weather?" }] },
			true,
		);
		await runReq(
			plainRoute,
			f.deps,
			{
				model: "gpt-5",
				messages: [
					{ role: "user", content: "weather?" },
					{
						role: "assistant",
						content: "",
						tool_calls: [
							{
								id: "call_1",
								type: "function",
								function: { name: "get_weather", arguments: '{"city":"Paris"}' },
							},
						],
					},
					{ role: "tool", tool_call_id: "call_1", content: "sunny" },
				],
			},
			false,
		);
		const sent = upstreamBody(f.mock, 1);
		const messages = sent.messages as Record<string, unknown>[];
		assert.equal(messages[1]?.reasoning_content, undefined);
	} finally {
		f.env.cleanup();
		await f.mock.close();
	}
});

async function claudeFixture(): Promise<Fixture> {
	const mock = await startMockUpstream();
	const env = makeRepoEnv();
	addProvider(env.repo, {
		id: "amd",
		kind: "anthropic-compatible",
		defaultUpstreamProtocol: "anthropic",
		baseUrl: mock.url,
	});
	const conn = addConnection(env.repo, { id: "main", providerId: "amd" });
	addCredential(env.repo, conn, "k1", "sec-a");
	const route = resolveRoute(parseRoute("amd@main/claude-x"), "openai-chat", env.repo);
	return { env, mock, route, deps: reasoningDeps(env.repo) };
}

test("chat client to claude upstream restores the thinking block on tool_use", async () => {
	const f = await claudeFixture();
	try {
		const thinkingResponse = {
			id: "msg_t",
			type: "message",
			role: "assistant",
			model: "claude-x",
			content: [
				{ type: "thinking", thinking: "let me think", signature: "SIG1" },
				{ type: "tool_use", id: "toolu_1", name: "lookup", input: { q: "x" } },
			],
			stop_reason: "tool_use",
			usage: { input_tokens: 3, output_tokens: 4 },
		};
		let call = 0;
		f.mock.setScript("sec-a", (req, res) => {
			call++;
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify(call === 1 ? thinkingResponse : ANTHROPIC_OK));
		});

		await runReq(f.route, f.deps, chatRequestBody("claude-x"), false);
		await runReq(
			f.route,
			f.deps,
			{
				model: "claude-x",
				messages: [
					{ role: "user", content: "say hi" },
					{
						role: "assistant",
						content: "",
						tool_calls: [
							{
								id: "toolu_1",
								type: "function",
								function: { name: "lookup", arguments: '{"q":"x"}' },
							},
						],
					},
					{ role: "tool", tool_call_id: "toolu_1", content: "result" },
					{ role: "user", content: "next" },
				],
			},
			false,
		);

		const sent = upstreamBody(f.mock, 1);
		const messages = sent.messages as { role: string; content: Record<string, unknown>[] }[];
		const assistant = messages.find((m) => m.role === "assistant");
		assert.deepEqual(assistant?.content[0], {
			type: "thinking",
			thinking: "let me think",
			signature: "SIG1",
		});
		assert.equal(assistant?.content[1]?.type, "tool_use");
	} finally {
		f.env.cleanup();
		await f.mock.close();
	}
});

test("anthropic client to anthropic upstream passes history through untouched", async () => {
	const f = await claudeFixture();
	try {
		const anthropicRoute = resolveRoute(parseRoute("amd@main/claude-x"), "anthropic", f.env.repo);
		f.mock.setScript("sec-a", jsonScript(200, ANTHROPIC_OK));
		const clientBody = {
			model: "amd@main/claude-x",
			max_tokens: 100,
			messages: [
				{ role: "user", content: "hi" },
				{
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "prior", signature: "SIG0" },
						{ type: "tool_use", id: "tu_9", name: "f", input: { a: 1 } },
					],
				},
				{
					role: "user",
					content: [{ type: "tool_result", tool_use_id: "tu_9", content: "ok" }],
				},
			],
		};
		await runReq(anthropicRoute, f.deps, clientBody, false);
		const sent = upstreamBody(f.mock, 0);
		assert.deepEqual(sent.messages, clientBody.messages);
		assert.equal(sent.model, "claude-x");
	} finally {
		f.env.cleanup();
		await f.mock.close();
	}
});
