import { test } from "node:test";
import assert from "node:assert/strict";
import { sanitizeMessage } from "../../src/pipeline/sanitize.ts";

test("sanitizeMessage redacts bearer tokens", () => {
	assert.equal(sanitizeMessage("auth failed: Bearer abc.def.ghi"), "auth failed: [redacted]");
	assert.equal(sanitizeMessage("token: Bearer   spaced-token  tail"), "token: [redacted]  tail");
});

test("sanitizeMessage redacts each secret pattern", () => {
	const cases: [string, string][] = [
		["key sk-abcdefghijklmnop leaked", "key [redacted] leaked"],
		["nvapi-abcdefghijklmnop", "[redacted]"],
		["AIzaSyD4iE2xVSpkLLOXoyq2adeznvK1ZpLZzA", "[redacted]"],
		["ya29.a0AfH6SMBxyz-token_here", "[redacted]"],
		["jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c", "jwt [redacted]"],
	];
	for (const [input, expected] of cases) {
		assert.equal(sanitizeMessage(input), expected, input);
	}
});

test("sanitizeMessage removes control characters", () => {
	assert.equal(sanitizeMessage("a\u0000b\u0007c\nd"), "abcd");
});

test("sanitizeMessage caps at 300 chars", () => {
	const out = sanitizeMessage("x".repeat(1000));
	assert.equal(out.length, 300);
});

test("sanitizeMessage leaves ordinary text alone", () => {
	assert.equal(sanitizeMessage("model not found"), "model not found");
});
