import assert from "node:assert/strict";
import { test } from "node:test";
import type { TokenBreakdown } from "../../src/domain/usage.ts";
import type { RawUsage } from "../../src/protocols/types.ts";
import { breakdownFromRaw, isValidBreakdown } from "../../src/usage/accounting.ts";

function raw(protocol: RawUsage["protocol"], usage: unknown): RawUsage {
	return { protocol, usage };
}

function checkValid(breakdown: TokenBreakdown | null): asserts breakdown is TokenBreakdown {
	assert.ok(breakdown !== null);
	assert.ok(isValidBreakdown(breakdown), `invalid breakdown: ${JSON.stringify(breakdown)}`);
}

test("openai-chat golden usage splits cache and reasoning subsets", () => {
	// cliproxy usage_helpers_test.go TestParseOpenAIUsageChatCompletions
	const breakdown = breakdownFromRaw(
		raw("openai-chat", {
			usage: {
				prompt_tokens: 10,
				completion_tokens: 6,
				total_tokens: 16,
				prompt_tokens_details: { cached_tokens: 4 },
				completion_tokens_details: { reasoning_tokens: 5 },
			},
		}),
	);
	checkValid(breakdown);
	assert.equal(breakdown.quality, "complete");
	assert.equal(breakdown.total, 16);
	assert.deepEqual(breakdown.input, { total: 10, uncached: 6, cacheRead: 4, cacheWrite: 0 });
	assert.deepEqual(breakdown.output, { total: 6, nonReasoning: 1, reasoning: 5 });
	assert.equal(breakdown.unclassified, 0);
});

test("openai-chat flat reasoning_tokens dialect", () => {
	// cliproxy TestParseOpenAIUsageFlatReasoningDialect (SGLang shape)
	const breakdown = breakdownFromRaw(
		raw("openai-chat", {
			usage: {
				prompt_tokens: 241114,
				total_tokens: 242270,
				completion_tokens: 1156,
				prompt_tokens_details: { cached_tokens: 240896 },
				reasoning_tokens: 530,
			},
		}),
	);
	checkValid(breakdown);
	assert.equal(breakdown.quality, "complete");
	assert.equal(breakdown.total, 242270);
	assert.equal(breakdown.input.cacheRead, 240896);
	assert.equal(breakdown.input.uncached, 218);
	assert.equal(breakdown.output.reasoning, 530);
	assert.equal(breakdown.output.nonReasoning, 626);
});

test("openai-responses golden usage", () => {
	// cliproxy TestParseOpenAIUsageResponses
	const breakdown = breakdownFromRaw(
		raw("openai-responses", {
			usage: {
				input_tokens: 10,
				output_tokens: 20,
				total_tokens: 30,
				input_tokens_details: { cached_tokens: 7 },
				output_tokens_details: { reasoning_tokens: 9 },
			},
		}),
	);
	checkValid(breakdown);
	assert.equal(breakdown.quality, "complete");
	assert.equal(breakdown.total, 30);
	assert.deepEqual(breakdown.input, { total: 10, uncached: 3, cacheRead: 7, cacheWrite: 0 });
	assert.deepEqual(breakdown.output, { total: 20, nonReasoning: 11, reasoning: 9 });
});

test("openai total-only usage stays unclassified", () => {
	// cliproxy TestParseOpenAIUsageTotalOnlyIsUnclassified
	const breakdown = breakdownFromRaw(raw("openai-chat", { usage: { total_tokens: 42 } }));
	checkValid(breakdown);
	assert.equal(breakdown.quality, "unclassified");
	assert.equal(breakdown.total, 42);
	assert.equal(breakdown.unclassified, 42);
});

test("openai partial buckets keep known tokens and mark remainder unclassified", () => {
	// cliproxy TestParseOpenAIUsagePartialBucketsPreserveKnownTokens
	const breakdown = breakdownFromRaw(raw("openai-responses", { usage: { input_tokens: 10, total_tokens: 15 } }));
	checkValid(breakdown);
	assert.equal(breakdown.quality, "unclassified");
	assert.equal(breakdown.input.total, 10);
	assert.equal(breakdown.unclassified, 5);
	assert.equal(breakdown.total, 15);
});

test("openai explicit zero buckets with nonzero total are inconsistent", () => {
	// cliproxy TestParseOpenAIUsageExplicitZeroBucketsRemainInconsistent
	const breakdown = breakdownFromRaw(
		raw("openai-chat", { usage: { input_tokens: 0, output_tokens: 0, total_tokens: 42 } }),
	);
	checkValid(breakdown);
	assert.equal(breakdown.quality, "inconsistent");
	assert.equal(breakdown.unclassified, 42);
});

test("anthropic cache buckets stay independent of uncached input", () => {
	// cliproxy TestParseClaudeUsageIncludesCacheTokensInTotal
	const breakdown = breakdownFromRaw(
		raw("anthropic", {
			usage: {
				input_tokens: 3085,
				output_tokens: 253,
				cache_read_input_tokens: 7,
				cache_creation_input_tokens: 19514,
			},
		}),
	);
	checkValid(breakdown);
	assert.equal(breakdown.quality, "complete");
	assert.equal(breakdown.total, 22859);
	assert.deepEqual(breakdown.input, { total: 22606, uncached: 3085, cacheRead: 7, cacheWrite: 19514 });
	assert.deepEqual(breakdown.output, { total: 253, nonReasoning: 253, reasoning: 0 });
});

test("anthropic thinking_tokens are a reasoning subset of output", () => {
	// cliproxy TestParseClaudeUsagePreservesThinkingTokensAsReasoningSubset
	const breakdown = breakdownFromRaw(
		raw("anthropic", {
			usage: {
				input_tokens: 2,
				cache_creation_input_tokens: 831,
				cache_read_input_tokens: 44225,
				output_tokens: 244,
				output_tokens_details: { thinking_tokens: 40 },
			},
		}),
	);
	checkValid(breakdown);
	assert.equal(breakdown.total, 45302);
	assert.equal(breakdown.output.total, 244);
	assert.equal(breakdown.output.nonReasoning, 204);
	assert.equal(breakdown.output.reasoning, 40);
});

test("anthropic falls back to top-level thinking_tokens", () => {
	// cliproxy TestParseClaudeUsageFallsBackToTopLevelThinkingTokens
	const breakdown = breakdownFromRaw(
		raw("anthropic", { usage: { input_tokens: 3, output_tokens: 10, thinking_tokens: 4 } }),
	);
	checkValid(breakdown);
	assert.equal(breakdown.total, 13);
	assert.equal(breakdown.output.nonReasoning, 6);
	assert.equal(breakdown.output.reasoning, 4);
});

test("gemini cached content normalizes into cache read", () => {
	// cliproxy TestParseGeminiUsageNormalizesCachedContent
	const breakdown = breakdownFromRaw(
		raw("gemini", {
			usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, cachedContentTokenCount: 4, totalTokenCount: 12 },
		}),
	);
	checkValid(breakdown);
	assert.equal(breakdown.quality, "complete");
	assert.equal(breakdown.total, 12);
	assert.deepEqual(breakdown.input, { total: 10, uncached: 6, cacheRead: 4, cacheWrite: 0 });
});

test("gemini tool use prompt tokens join input, thoughts are separate reasoning", () => {
	// cliproxy TestParseGeminiUsageIncludesToolUsePromptTokens
	const breakdown = breakdownFromRaw(
		raw("gemini", {
			usageMetadata: {
				promptTokenCount: 10,
				candidatesTokenCount: 2,
				thoughtsTokenCount: 3,
				toolUsePromptTokenCount: 5,
				totalTokenCount: 20,
			},
		}),
	);
	checkValid(breakdown);
	assert.equal(breakdown.quality, "complete");
	assert.equal(breakdown.input.total, 15);
	assert.equal(breakdown.input.uncached, 15);
	assert.equal(breakdown.output.total, 5);
	assert.equal(breakdown.output.nonReasoning, 2);
	assert.equal(breakdown.output.reasoning, 3);
	assert.equal(breakdown.total, 20);
});

test("gemini rejects invalid tool use sums as inconsistent", () => {
	// cliproxy TestParseGeminiUsageRejectsInvalidToolUseSums
	const negative = breakdownFromRaw(
		raw("gemini", {
			usageMetadata: { promptTokenCount: 10, toolUsePromptTokenCount: -1, totalTokenCount: 10 },
		}),
	);
	checkValid(negative);
	assert.equal(negative.quality, "inconsistent");

	const overflow = breakdownFromRaw(
		raw("gemini", {
			usageMetadata: {
				promptTokenCount: Number.MAX_SAFE_INTEGER,
				toolUsePromptTokenCount: 1,
				totalTokenCount: Number.MAX_SAFE_INTEGER,
			},
		}),
	);
	checkValid(overflow);
	assert.equal(overflow.quality, "inconsistent");
});

test("missing usage returns null and never estimates", () => {
	assert.equal(breakdownFromRaw(null), null);
	assert.equal(breakdownFromRaw(undefined), null);
	assert.equal(breakdownFromRaw(raw("openai-chat", null)), null);
	assert.equal(breakdownFromRaw(raw("openai-chat", {})), null);
	assert.equal(breakdownFromRaw(raw("anthropic", { usage: {} })), null);
	assert.equal(breakdownFromRaw(raw("gemini", {})), null);
	assert.equal(breakdownFromRaw(raw("gemini", { usageMetadata: {} })), null);
});

test("envelope shapes unwrap to the usage node", () => {
	const breakdown = breakdownFromRaw(
		raw("openai-chat", { response: { usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } } }),
	);
	checkValid(breakdown);
	assert.equal(breakdown.total, 5);

	const anthropic = breakdownFromRaw(
		raw("anthropic", { message: { usage: { input_tokens: 4, output_tokens: 1 } } }),
	);
	checkValid(anthropic);
	assert.equal(anthropic.total, 5);
});
