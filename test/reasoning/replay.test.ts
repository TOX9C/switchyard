import { test } from "node:test";
import assert from "node:assert/strict";
import {
	captureFromChat,
	planForRoute,
	reasoningScope,
	replayIntoChat,
	requiresChatReasoningReplay,
	type ReplayModes,
} from "../../src/reasoning/replay.ts";
import { createReasoningCache, type ReasoningCache } from "../../src/reasoning/cache.ts";
import { translateChat } from "../../src/protocols/index.ts";
import type { ChatRequest } from "../../src/protocols/index.ts";

const CHAT_MODES: ReplayModes = {
	toolCalls: true,
	plainTurns: true,
	signatures: false,
	sentinel: false,
};
const GEMINI_MODES: ReplayModes = {
	toolCalls: false,
	plainTurns: false,
	signatures: true,
	sentinel: false,
};
const AG_MODES: ReplayModes = { ...GEMINI_MODES, sentinel: true };
const CLAUDE_MODES: ReplayModes = {
	toolCalls: true,
	plainTurns: false,
	signatures: false,
	sentinel: false,
};

function freshCache(): ReasoningCache {
	return createReasoningCache({ maxEntries: 100, ttlMs: 60_000, now: () => 1_000 });
}

const userMsg = { role: "user", content: "hi" };
const assistantToolCall = {
	role: "assistant",
	content: "",
	tool_calls: [
		{
			id: "call_1",
			type: "function",
			function: { name: "get_weather", arguments: '{"city":"Paris"}' },
		},
	],
};

test("kimi on nvidia requires replay; plain gpt model does not", () => {
	assert.equal(requiresChatReasoningReplay("nvidia", "moonshotai/kimi-k3.1-pro"), true);
	assert.equal(requiresChatReasoningReplay("nvidia", "moonshotai/kimi-latest"), false);
	assert.equal(requiresChatReasoningReplay("nvidia", "openai/gpt-5"), false);
	assert.equal(requiresChatReasoningReplay("opencode-go", "deepseek-v4-flash"), true);
	assert.equal(requiresChatReasoningReplay("OPENCODE-GO", "anything"), true);
});

test("tool-call reasoning is captured and restored on the next turn", () => {
	const cache = freshCache();
	const scope = "scope-1";
	captureFromChat(
		cache,
		scope,
		{
			role: "assistant",
			content: "checking",
			reasoning_content: "think-hard",
			tool_calls: assistantToolCall.tool_calls,
		},
		[userMsg],
		CHAT_MODES,
	);

	const next: ChatRequest = {
		messages: [
			userMsg,
			assistantToolCall, // client kept tool_calls, dropped reasoning_content
			{ role: "tool", tool_call_id: "call_1", content: "sunny" },
			{ role: "user", content: "thanks" },
		],
	};
	const out = replayIntoChat(cache, scope, next, CHAT_MODES);
	const restored = (out.messages as Record<string, unknown>[])[1] as Record<string, unknown>;
	assert.equal(restored.reasoning_content, "think-hard");
});

test("plain assistant turn reasoning restored by transcript key", () => {
	const cache = freshCache();
	const scope = "scope-2";
	captureFromChat(
		cache,
		scope,
		{ role: "assistant", content: "answer one", reasoning_content: "deep thought" },
		[userMsg],
		CHAT_MODES,
	);

	const next: ChatRequest = {
		messages: [
			userMsg,
			{ role: "assistant", content: "answer one" },
			{ role: "user", content: "next question" },
		],
	};
	const out = replayIntoChat(cache, scope, next, CHAT_MODES);
	const restored = (out.messages as Record<string, unknown>[])[1] as Record<string, unknown>;
	assert.equal(restored.reasoning_content, "deep thought");
});

test("different connections or sessions never share entries", () => {
	const cache = freshCache();
	const chat: ChatRequest = { messages: [userMsg] };
	const scopeA = reasoningScope("nvidia/main", chat);
	const scopeB = reasoningScope("nvidia/other", chat);
	const scopeC = reasoningScope("nvidia/main", {
		messages: [{ role: "user", content: "a different session" }],
	});
	assert.notEqual(scopeA, scopeB);
	assert.notEqual(scopeA, scopeC);

	captureFromChat(
		cache,
		scopeA,
		{ role: "assistant", reasoning_content: "secret-reasoning", tool_calls: assistantToolCall.tool_calls },
		[userMsg],
		CHAT_MODES,
	);
	const next: ChatRequest = { messages: [userMsg, assistantToolCall] };
	assert.equal(
		((replayIntoChat(cache, scopeB, next, CHAT_MODES).messages as Record<string, unknown>[])[1] as Record<string, unknown>)
			.reasoning_content,
		undefined,
	);
	assert.equal(
		((replayIntoChat(cache, scopeC, next, CHAT_MODES).messages as Record<string, unknown>[])[1] as Record<string, unknown>)
			.reasoning_content,
		undefined,
	);
});

test("client-supplied reasoning_content is never overwritten", () => {
	const cache = freshCache();
	const scope = "scope-3";
	captureFromChat(
		cache,
		scope,
		{ role: "assistant", reasoning_content: "cached", tool_calls: assistantToolCall.tool_calls },
		[userMsg],
		CHAT_MODES,
	);
	const withOwn: ChatRequest = {
		messages: [
			userMsg,
			{
				role: "assistant",
				content: "",
				reasoning_content: "client-own",
				tool_calls: assistantToolCall.tool_calls,
			},
		],
	};
	const out = replayIntoChat(cache, scope, withOwn, CHAT_MODES);
	assert.equal(
		(out.messages as Record<string, unknown>[])[1]?.reasoning_content,
		"client-own",
	);
});

test("antigravity function call thought signature is restored onto the gemini part", () => {
	const cache = freshCache();
	const scope = "scope-ag";
	captureFromChat(
		cache,
		scope,
		{
			role: "assistant",
			tool_calls: [
				{
					id: "call_9",
					type: "function",
					function: { name: "lookup", arguments: "{}" },
					extra_content: { google: { thought_signature: "SIG-REAL" } },
				},
			],
		},
		[userMsg],
		AG_MODES,
	);

	const next: ChatRequest = {
		messages: [
			userMsg,
			{
				role: "assistant",
				content: "",
				tool_calls: [
					{
						id: "call_9",
						type: "function",
						function: { name: "lookup", arguments: "{}" },
					},
				],
			},
		],
	};
	const out = replayIntoChat(cache, scope, next, AG_MODES);
	const gemini = translateChat(out, "gemini", "gemini-3-pro") as {
		contents: { role: string; parts: Record<string, unknown>[] }[];
	};
	const modelContent = gemini.contents.find((c) => c.role === "model");
	const part = modelContent?.parts.find((p) => p.functionCall !== undefined);
	assert.equal(part?.thoughtSignature, "SIG-REAL");
});

test("antigravity signature miss falls back to the bypass sentinel", () => {
	const cache = freshCache();
	const scope = "scope-ag2";
	const next: ChatRequest = {
		messages: [userMsg, assistantToolCall],
	};
	const out = replayIntoChat(cache, scope, next, AG_MODES);
	const tc = (out.messages as Record<string, unknown>[])[1]?.tool_calls as Record<
		string,
		unknown
	>[];
	assert.deepEqual(
		(tc[0]?.extra_content as Record<string, unknown> | undefined)?.google,
		{ thought_signature: "skip_thought_signature_validator" },
	);
	// Plain gemini mode does not invent signatures.
	const outGemini = replayIntoChat(cache, scope, next, GEMINI_MODES);
	const tc2 = (outGemini.messages as Record<string, unknown>[])[1]?.tool_calls as Record<
		string,
		unknown
	>[];
	assert.equal(tc2[0]?.extra_content, undefined);
});

test("chat client to claude upstream restores thinking block on tool_use turn", () => {
	const cache = freshCache();
	const scope = "scope-cl";
	captureFromChat(
		cache,
		scope,
		{
			role: "assistant",
			content: "",
			reasoning_content: "let me think",
			reasoning_signature: "SIG1",
			tool_calls: [
				{
					id: "toolu_1",
					type: "function",
					function: { name: "lookup", arguments: '{"q":"x"}' },
				},
			],
		},
		[userMsg],
		CLAUDE_MODES,
	);
	const next: ChatRequest = {
		messages: [
			userMsg,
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
		],
	};
	const out = replayIntoChat(cache, scope, next, CLAUDE_MODES);
	const anthropic = translateChat(out, "anthropic", "claude-x") as {
		messages: { role: string; content: Record<string, unknown>[] }[];
	};
	const assistant = anthropic.messages.find((m) => m.role === "assistant");
	assert.deepEqual(assistant?.content[0], {
		type: "thinking",
		thinking: "let me think",
		signature: "SIG1",
	});
	assert.equal(assistant?.content[1]?.type, "tool_use");
});

test("anthropic to anthropic passthrough plans no replay", () => {
	const modes = planForRoute({
		providerId: "claude-code",
		model: "claude-x",
		clientProtocol: "anthropic",
		upstreamProtocol: "anthropic",
	});
	assert.deepEqual(modes, {
		toolCalls: false,
		plainTurns: false,
		signatures: false,
		sentinel: false,
	});
});

test("cache never stores message text or tool arguments", () => {
	const inner = freshCache();
	const puts: [string, unknown][] = [];
	const cache: ReasoningCache = {
		put: (k, f) => {
			puts.push([k, f]);
			inner.put(k, f);
		},
		get: (k) => inner.get(k),
	};
	const scope = "scope-priv";
	captureFromChat(
		cache,
		scope,
		{
			role: "assistant",
			content: "VISIBLE-ANSWER-TEXT",
			reasoning_content: "hidden reasoning",
			reasoning_signature: "rsig",
			tool_calls: [
				{
					id: "call_priv",
					type: "function",
					function: { name: "f", arguments: "ARGUMENT-SECRET" },
					extra_content: { google: { thought_signature: "tsig" } },
				},
			],
		},
		[{ role: "user", content: "USER-PROMPT-TEXT" }],
		{ toolCalls: true, plainTurns: true, signatures: true, sentinel: true },
	);
	// Only reasoning-bearing fields may be written.
	for (const [, fields] of puts) {
		const keys = Object.keys(fields as Record<string, unknown>).sort();
		assert.ok(
			keys.every((k) => ["reasoning_content", "reasoning_signature", "thoughtSignature"].includes(k)),
			`unexpected cached fields: ${keys.join(",")}`,
		);
	}
	// Stored values must not contain message content or tool arguments.
	const stored = JSON.stringify(puts.map(([, f]) => f));
	for (const secret of ["VISIBLE-ANSWER-TEXT", "ARGUMENT-SECRET", "USER-PROMPT-TEXT"]) {
		assert.ok(!stored.includes(secret), `cache stored ${secret}`);
	}
	const tcEntry = inner.get(`tc:${scope}:call_priv`) as Record<string, unknown>;
	assert.deepEqual(tcEntry, { reasoning_content: "hidden reasoning", reasoning_signature: "rsig" });
	const sigEntry = inner.get(`sig:${scope}:call_priv`) as Record<string, unknown>;
	assert.deepEqual(sigEntry, { thoughtSignature: "tsig" });
});

test("replay does not mutate the incoming request", () => {
	const cache = freshCache();
	const scope = "scope-imm";
	captureFromChat(
		cache,
		scope,
		{ role: "assistant", reasoning_content: "cached", tool_calls: assistantToolCall.tool_calls },
		[userMsg],
		CHAT_MODES,
	);
	const next: ChatRequest = { messages: [userMsg, assistantToolCall] };
	const before = JSON.stringify(next);
	replayIntoChat(cache, scope, next, CHAT_MODES);
	assert.equal(JSON.stringify(next), before);
});
