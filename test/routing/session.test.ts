import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { sessionId, type Headers } from "../../src/routing/session.ts";

function h(entries: Record<string, string>): Headers {
	return entries;
}

test("Claude Code session header wins over every other signal", () => {
	const id = sessionId(
		h({
			"x-claude-code-session-id": "claude-sess",
			"session-id": "codex-sess",
			"x-session-id": "generic-sess",
			"x-session-affinity": "opencode-sess",
		}),
		{ prompt_cache_key: "pck-key", metadata: { user_id: "user-1" } },
	);
	assert.equal(id, "claude:claude-sess");
});

test("Claude metadata.user_id session outranks generic headers", () => {
	const id = sessionId(h({ "session-id": "codex-sess", "x-session-id": "generic" }), {
		metadata: { user_id: JSON.stringify({ session_id: "meta-sess" }) },
	});
	assert.equal(id, "claude:meta-sess");
});

test("legacy Claude user_id suffix is recognized", () => {
	const id = sessionId({}, { metadata: { user_id: "user_abc_session_1a2b3c4d-5678" } });
	assert.equal(id, "claude:1a2b3c4d-5678");
});

test("Codex session headers produce codex: ids", () => {
	assert.equal(sessionId(h({ "session-id": "cx-1" }), {}), "codex:cx-1");
	assert.equal(sessionId(h({ "Session_id": "cx-2" }), {}), "codex:cx-2");
	assert.equal(
		sessionId(h({ "x-codex-turn-metadata": JSON.stringify({ session_id: "cx-3" }) }), {}),
		"codex:cx-3",
	);
});

test("header precedence: X-Session-ID before OpenCode affinity", () => {
	assert.equal(sessionId(h({ "x-session-id": "gen" }), {}), "header:gen");
	assert.equal(sessionId(h({ "x-session-affinity": "oc" }), {}), "affinity:oc");
	assert.equal(
		sessionId(h({ "x-session-id": "gen", "x-session-affinity": "oc" }), {}),
		"header:gen",
	);
});

test("prompt_cache_key and metadata.user_id body signals", () => {
	assert.equal(sessionId({}, { prompt_cache_key: "pk-1" }), "pck:pk-1");
	assert.equal(sessionId({}, { metadata: { user_id: "u-1" } }), "user:u-1");
	assert.equal(
		sessionId({}, { metadata: { user_id: "u-1" }, prompt_cache_key: "pk-1" }),
		"pck:pk-1",
	);
});

test("body session_id and nested request wrapper", () => {
	assert.equal(sessionId({}, { session_id: "body-s" }), "session:body-s");
	assert.equal(sessionId({}, { request: { session_id: "nested-s" } }), "session:nested-s");
});

test("content hash fallback is stable and content-sensitive", () => {
	const body = {
		messages: [
			{ role: "system", content: "You are helpful." },
			{ role: "user", content: "Hello there" },
		],
	};
	const id1 = sessionId({}, body);
	const id2 = sessionId({}, body);
	assert.equal(id1, id2);
	assert.ok(id1.startsWith("msg:"));

	const expected = createHash("sha256").update("sys:You are helpful.\nusr:Hello there\n").digest("hex");
	assert.equal(id1, `msg:${expected}`);

	const other = sessionId({}, {
		messages: [
			{ role: "system", content: "You are helpful." },
			{ role: "user", content: "Different prompt" },
		],
	});
	assert.notEqual(id1, other);
});

test("no signals yields empty session id", () => {
	assert.equal(sessionId({}, {}), "");
	assert.equal(sessionId({}, { messages: [{ role: "assistant", content: "hi" }] }), "");
});
