import { test } from "node:test";
import assert from "node:assert/strict";
import { sessionKey } from "../../src/routing/session.ts";
import type { ChatRequest } from "../../src/protocols/index.ts";

function chat(messages: unknown[], extra: Record<string, unknown> = {}): ChatRequest {
	return { messages, ...extra };
}

test("sessionKey: fingerprint ignores turns after the first user message", () => {
	const a = chat([
		{ role: "system", content: "be brief" },
		{ role: "user", content: "first question" },
		{ role: "assistant", content: "answer one" },
		{ role: "user", content: "second question" },
	]);
	const b = chat([
		{ role: "system", content: "be brief" },
		{ role: "user", content: "first question" },
		{ role: "assistant", content: "different answer" },
		{ role: "user", content: "another follow up" },
		{ role: "assistant", content: "more" },
	]);
	const ka = sessionKey({}, a);
	const kb = sessionKey({}, b);
	assert.ok(ka !== null && ka.startsWith("f:"));
	assert.equal(ka, kb);
});

test("sessionKey: different first user message gives a different key", () => {
	const a = chat([{ role: "user", content: "alpha" }]);
	const b = chat([{ role: "user", content: "beta" }]);
	assert.notEqual(sessionKey({}, a), sessionKey({}, b));
});

test("sessionKey: leading system messages are part of the fingerprint", () => {
	const a = chat([
		{ role: "system", content: "sys-a" },
		{ role: "developer", content: "dev-a" },
		{ role: "user", content: "hi" },
	]);
	const b = chat([
		{ role: "system", content: "sys-b" },
		{ role: "developer", content: "dev-a" },
		{ role: "user", content: "hi" },
	]);
	assert.notEqual(sessionKey({}, a), sessionKey({}, b));
});

test("sessionKey: session headers win over the fingerprint", () => {
	const c = chat([{ role: "user", content: "hi" }]);
	for (const name of ["x-session-id", "x-omniroute-session", "session-id"]) {
		assert.equal(sessionKey({ [name]: "sess-1" }, c), "h:sess-1");
	}
	// Header order: x-session-id is consulted first.
	assert.equal(
		sessionKey({ "x-session-id": "first", "session-id": "second" }, c),
		"h:first",
	);
	// Array values use the first entry; values are trimmed and capped at 128.
	assert.equal(sessionKey({ "x-session-id": ["  padded  ", "other"] }, c), "h:padded");
	const long = `  ${"x".repeat(200)}  `;
	const k = sessionKey({ "x-session-id": long }, c);
	assert.equal(k, `h:${"x".repeat(128)}`);
	// Whitespace-only headers fall through to the fingerprint.
	const fp = sessionKey({}, c);
	assert.equal(sessionKey({ "x-session-id": "   " }, c), fp);
});

test("sessionKey: prompt_cache_key beats the fingerprint but not headers", () => {
	const c = chat([{ role: "user", content: "hi" }], { prompt_cache_key: "pck-1" });
	assert.equal(sessionKey({}, c), "p:pck-1");
	assert.equal(sessionKey({ "session-id": "h-1" }, c), "h:h-1");
	const empty = chat([{ role: "user", content: "hi" }], { prompt_cache_key: "" });
	assert.ok(sessionKey({}, empty)?.startsWith("f:"));
});

test("sessionKey: no user message returns null", () => {
	assert.equal(sessionKey({}, chat([{ role: "system", content: "s" }])), null);
	assert.equal(sessionKey({}, chat([])), null);
	assert.equal(sessionKey({}, { messages: "not-an-array" }), null);
	assert.equal(sessionKey({}, {}), null);
});

test("sessionKey: prompt_cache_key is capped at 128 characters", () => {
	const c = chat([{ role: "user", content: "hi" }], { prompt_cache_key: "y".repeat(10_000) });
	assert.equal(sessionKey({}, c), `p:${"y".repeat(128)}`);
});
