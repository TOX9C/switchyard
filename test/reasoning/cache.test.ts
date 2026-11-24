import { test } from "node:test";
import assert from "node:assert/strict";
import { createReasoningCache } from "../../src/reasoning/cache.ts";

test("reasoning cache expires and is bounded", () => {
	let now = 1_000;
	const cache = createReasoningCache({ maxEntries: 2, ttlMs: 500, now: () => now });

	cache.put("s1", { reasoning_content: "r1" });
	cache.put("s2", { reasoning_content: "r2" });
	cache.put("s3", { reasoning_content: "r3" }); // evicts s1 (LRU)

	assert.equal(cache.get("s1"), null);
	assert.deepEqual(cache.get("s2"), { reasoning_content: "r2" });
	assert.deepEqual(cache.get("s3"), { reasoning_content: "r3" });

	// get refreshes recency: s2 is now older than s3, so s2 evicts next.
	cache.put("s4", { reasoning_content: "r4" });
	assert.equal(cache.get("s2"), null);
	assert.deepEqual(cache.get("s3"), { reasoning_content: "r3" });
	assert.deepEqual(cache.get("s4"), { reasoning_content: "r4" });

	// TTL expiry.
	now += 600;
	assert.equal(cache.get("s3"), null);
	assert.equal(cache.get("s4"), null);
});

test("reasoning cache never stores message text", () => {
	const cache = createReasoningCache({ maxEntries: 10, ttlMs: 60_000, now: () => 0 });
	cache.put("chat", {
		role: "assistant",
		content: [
			{ type: "thinking", thinking: "deep thought", signature: "sig-1", cache_control: { type: "ephemeral" } },
			{ type: "text", text: "the visible answer" },
		],
		reasoning_content: "why",
		reasoning_signature: "rsig",
	});
	const got = cache.get("chat") as Record<string, unknown>;
	assert.ok(got !== null);
	assert.ok(!JSON.stringify(got).includes("the visible answer"));
	assert.equal(got.role, undefined);
	assert.equal(got.reasoning_content, "why");
	assert.equal(got.reasoning_signature, "rsig");
	const content = got.content as Record<string, unknown>[];
	assert.equal(content.length, 1);
	assert.deepEqual(content[0], { type: "thinking", thinking: "deep thought", signature: "sig-1" });

	cache.put("gemini", {
		candidates: [
			{
				content: {
					parts: [
						{ text: "hi" },
						{ text: "thought text", thought: true, thoughtSignature: "ts-1" },
					],
				},
			},
		],
	});
	const g = cache.get("gemini") as Record<string, unknown>;
	assert.ok(!JSON.stringify(g).includes("thought text"));
	assert.ok(!JSON.stringify(g).includes('"hi"'));
	const parts = (
		((g.candidates as Record<string, unknown>[])[0]?.content as Record<string, unknown>)
			?.parts as Record<string, unknown>[]
	)[0];
	assert.deepEqual(parts, { thought: true, thoughtSignature: "ts-1" });
});
