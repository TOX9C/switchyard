// Ported from cliproxy/sdk/cliproxy/usage/accounting.go @ 47f18e4 (TokenBreakdown v2)
// and the per-protocol field extraction in
// cliproxy/internal/runtime/executor/helps/usage_helpers.go @ 47f18e4.
import type { TokenBreakdown, TokenQuality } from "../domain/usage.ts";
import type { RawUsage } from "../protocols/types.ts";

const MAX_SAFE = Number.MAX_SAFE_INTEGER;

function nonNegativeSum(values: readonly number[]): number | null {
	let total = 0;
	for (const value of values) {
		if (!Number.isSafeInteger(value) || value < 0 || total > MAX_SAFE - value) return null;
		total += value;
	}
	return total;
}

function inconsistent(total: number, fallback: number): TokenBreakdown {
	let resolved = total;
	if (resolved <= 0) resolved = fallback;
	if (resolved < 0 || !Number.isSafeInteger(resolved)) resolved = 0;
	return { quality: "inconsistent", total: resolved, input: emptyInput(), output: emptyOutput(), unclassified: resolved };
}

function emptyInput(): TokenBreakdown["input"] {
	return { total: 0, uncached: 0, cacheRead: 0, cacheWrite: 0 };
}

function emptyOutput(): TokenBreakdown["output"] {
	return { total: 0, nonReasoning: 0, reasoning: 0 };
}

function resolveTotal(total: number, expected: number): number | null {
	if (!Number.isSafeInteger(total) || !Number.isSafeInteger(expected) || total < 0 || expected < 0) return null;
	if (total === 0) return expected;
	return total === expected ? total : null;
}

// Cache tokens are inside input totals and reasoning inside output totals.
export function subsetBreakdown(
	inputTotal: number,
	cacheRead: number,
	cacheWrite: number,
	outputTotal: number,
	reasoning: number,
	total: number,
): TokenBreakdown {
	const cacheTotal = nonNegativeSum([cacheRead, cacheWrite]);
	const expectedTotal = nonNegativeSum([inputTotal, outputTotal]);
	if (
		cacheTotal === null ||
		expectedTotal === null ||
		!Number.isSafeInteger(reasoning) ||
		reasoning < 0 ||
		cacheTotal > inputTotal ||
		reasoning > outputTotal
	) {
		return inconsistent(total, expectedTotal ?? 0);
	}
	const resolved = resolveTotal(total, expectedTotal);
	if (resolved === null) return inconsistent(total, expectedTotal);
	return {
		quality: "complete",
		total: resolved,
		input: { total: inputTotal, uncached: inputTotal - cacheTotal, cacheRead, cacheWrite },
		output: { total: outputTotal, nonReasoning: outputTotal - reasoning, reasoning },
		unclassified: 0,
	};
}

// Known subset buckets plus an authoritative remainder in unclassified.
export function partialSubsetBreakdown(
	inputTotal: number,
	cacheRead: number,
	cacheWrite: number,
	outputTotal: number,
	reasoning: number,
	total: number,
): TokenBreakdown {
	const cacheTotal = nonNegativeSum([cacheRead, cacheWrite]);
	const expectedTotal = nonNegativeSum([inputTotal, outputTotal]);
	if (
		cacheTotal === null ||
		expectedTotal === null ||
		inputTotal < 0 ||
		outputTotal < 0 ||
		reasoning < 0 ||
		cacheTotal > inputTotal ||
		reasoning > outputTotal ||
		total < 0
	) {
		return inconsistent(total, expectedTotal ?? 0);
	}
	let resolved = total;
	if (resolved === 0) resolved = expectedTotal;
	if (resolved < expectedTotal) return inconsistent(total, expectedTotal);
	const unclassified = resolved - expectedTotal;
	return {
		quality: unclassified > 0 ? "unclassified" : "complete",
		total: resolved,
		input: { total: inputTotal, uncached: inputTotal - cacheTotal, cacheRead, cacheWrite },
		output: { total: outputTotal, nonReasoning: outputTotal - reasoning, reasoning },
		unclassified,
	};
}

// Uncached input, cache read, cache write, non-reasoning output and reasoning
// are all reported separately (Anthropic Messages usage).
export function independentBreakdown(
	uncachedInput: number,
	cacheRead: number,
	cacheWrite: number,
	nonReasoningOutput: number,
	reasoning: number,
	total: number,
): TokenBreakdown {
	const inputTotal = nonNegativeSum([uncachedInput, cacheRead, cacheWrite]);
	const outputTotal = nonNegativeSum([nonReasoningOutput, reasoning]);
	const expectedTotal = inputTotal !== null && outputTotal !== null ? nonNegativeSum([inputTotal, outputTotal]) : null;
	if (inputTotal === null || outputTotal === null || expectedTotal === null) {
		return inconsistent(total, expectedTotal ?? 0);
	}
	const resolved = resolveTotal(total, expectedTotal);
	if (resolved === null) return inconsistent(total, expectedTotal);
	return {
		quality: "complete",
		total: resolved,
		input: { total: inputTotal, uncached: uncachedInput, cacheRead, cacheWrite },
		output: { total: outputTotal, nonReasoning: nonReasoningOutput, reasoning },
		unclassified: 0,
	};
}

// Cache tokens are inside input totals while reasoning is separate from
// ordinary output (Gemini usageMetadata).
export function separateReasoningBreakdown(
	inputTotal: number,
	cacheRead: number,
	cacheWrite: number,
	nonReasoningOutput: number,
	reasoning: number,
	total: number,
): TokenBreakdown {
	const cacheTotal = nonNegativeSum([cacheRead, cacheWrite]);
	if (cacheTotal === null || inputTotal < 0 || cacheTotal > inputTotal) {
		return inconsistent(total, 0);
	}
	const outputTotal = nonNegativeSum([nonReasoningOutput, reasoning]);
	const expectedTotal = outputTotal !== null ? nonNegativeSum([inputTotal, outputTotal]) : null;
	if (outputTotal === null || expectedTotal === null) {
		return inconsistent(total, expectedTotal ?? 0);
	}
	const resolved = resolveTotal(total, expectedTotal);
	if (resolved === null) return inconsistent(total, expectedTotal);
	return {
		quality: "complete",
		total: resolved,
		input: { total: inputTotal, uncached: inputTotal - cacheTotal, cacheRead, cacheWrite },
		output: { total: outputTotal, nonReasoning: nonReasoningOutput, reasoning },
		unclassified: 0,
	};
}

// An authoritative total without guessing how the protocol partitions it.
export function unclassifiedBreakdown(total: number): TokenBreakdown {
	if (total <= 0) {
		return {
			quality: total < 0 ? "inconsistent" : "complete",
			total: total < 0 ? 0 : total,
			input: emptyInput(),
			output: emptyOutput(),
			unclassified: 0,
		};
	}
	return { quality: "unclassified", total, input: emptyInput(), output: emptyOutput(), unclassified: total };
}

// TokenBreakdown.Valid from accounting.go.
export function isValidBreakdown(b: TokenBreakdown): boolean {
	const qualities: readonly TokenQuality[] = ["complete", "inconsistent", "unclassified"];
	if (!qualities.includes(b.quality)) return false;
	const nums = [
		b.total,
		b.unclassified,
		b.input.total,
		b.input.uncached,
		b.input.cacheRead,
		b.input.cacheWrite,
		b.output.total,
		b.output.nonReasoning,
		b.output.reasoning,
	];
	if (nums.some((n) => !Number.isSafeInteger(n) || n < 0)) return false;
	const inputSum = nonNegativeSum([b.input.uncached, b.input.cacheRead, b.input.cacheWrite]);
	if (inputSum === null || b.input.total !== inputSum) return false;
	const outputSum = nonNegativeSum([b.output.nonReasoning, b.output.reasoning]);
	if (outputSum === null || b.output.total !== outputSum) return false;
	const totalSum = nonNegativeSum([b.input.total, b.output.total, b.unclassified]);
	if (totalSum === null || b.total !== totalSum) return false;
	if (b.quality === "complete" && b.unclassified !== 0) return false;
	return true;
}

// --- Raw usage extraction (port of parseOpenAIStyleUsageNode,
// parseClaudeUsageNode and parseGeminiFamilyUsageDetail, token fields only) ---

type Obj = Record<string, unknown>;

function isObj(value: unknown): value is Obj {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function num(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function has(value: unknown): boolean {
	return value !== undefined && value !== null;
}

function get(obj: Obj, path: string): unknown {
	let cur: unknown = obj;
	for (const part of path.split(".")) {
		if (!isObj(cur)) return undefined;
		cur = cur[part];
	}
	return cur;
}

// Accepts either the bare usage object or a small envelope around it.
function usageNode(usage: unknown, paths: readonly string[]): Obj | null {
	if (!isObj(usage)) return null;
	for (const path of paths) {
		const node = get(usage, path);
		if (isObj(node)) return node;
	}
	return usage;
}

// OpenAI chat completions and Responses share one usage shape: cache and
// reasoning are subsets of the reported totals. Returns null when the node
// carries no token fields at all (mirrors hasOpenAIStyleUsageTokenFields).
function openAIStyleBreakdown(node: Obj): TokenBreakdown | null {
	let inputTotal = 0;
	let outputTotal = 0;
	let total = 0;
	let hasInput = false;
	let hasOutput = false;
	let hasBucketFields = false;
	let flatReasoning: unknown;
	const details: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(node)) {
		switch (key) {
			case "prompt_tokens":
				inputTotal = num(value);
				hasInput = true;
				hasBucketFields = true;
				break;
			case "input_tokens":
				if (!hasInput) {
					inputTotal = num(value);
					hasInput = true;
				}
				hasBucketFields = true;
				break;
			case "completion_tokens":
				outputTotal = num(value);
				hasOutput = true;
				hasBucketFields = true;
				break;
			case "output_tokens":
				if (!hasOutput) {
					outputTotal = num(value);
					hasOutput = true;
				}
				hasBucketFields = true;
				break;
			case "total_tokens":
				total = num(value);
				break;
			case "reasoning_tokens":
				flatReasoning = value;
				hasBucketFields = true;
				break;
			case "prompt_tokens_details":
			case "input_tokens_details":
			case "completion_tokens_details":
			case "output_tokens_details":
				details[key] = value;
				break;
		}
	}

	let cacheRead = 0;
	let cacheWrite = 0;
	let hasCacheRead = false;
	let hasCacheWrite = false;
	let reasoning = 0;
	let hasReasoning = false;

	const promptDetails = details["prompt_tokens_details"];
	if (isObj(promptDetails) && has(promptDetails.cached_tokens)) {
		cacheRead = num(promptDetails.cached_tokens);
		hasCacheRead = true;
		hasBucketFields = true;
	}
	const scanInputDetails = (value: unknown): void => {
		if (!isObj(value)) return;
		for (const [key, v] of Object.entries(value)) {
			if (key === "cached_tokens" && !hasCacheRead) {
				cacheRead = num(v);
				hasCacheRead = true;
				hasBucketFields = true;
			} else if ((key === "cache_creation_tokens" || key === "cache_write_tokens") && !hasCacheWrite) {
				cacheWrite = num(v);
				hasCacheWrite = true;
				hasBucketFields = true;
			}
		}
	};
	scanInputDetails(details["input_tokens_details"]);
	scanInputDetails(promptDetails);

	const compDetails = details["completion_tokens_details"];
	if (isObj(compDetails) && has(compDetails.reasoning_tokens)) {
		reasoning = num(compDetails.reasoning_tokens);
		hasReasoning = true;
		hasBucketFields = true;
	}
	const scanOutputDetails = (value: unknown): void => {
		if (!isObj(value)) return;
		for (const [key, v] of Object.entries(value)) {
			if (key === "reasoning_tokens" && !hasReasoning) {
				reasoning = num(v);
				hasReasoning = true;
				hasBucketFields = true;
			}
		}
	};
	scanOutputDetails(details["output_tokens_details"]);
	scanOutputDetails(compDetails);
	if (!hasReasoning && has(flatReasoning)) {
		reasoning = num(flatReasoning);
		hasReasoning = true;
	}

	if (!has(node.total_tokens) && !hasBucketFields) return null;
	if (hasBucketFields) {
		if (hasInput && hasOutput) {
			return subsetBreakdown(inputTotal, cacheRead, cacheWrite, outputTotal, reasoning, total);
		}
		return partialSubsetBreakdown(
			inputTotal,
			hasInput ? cacheRead : 0,
			hasInput ? cacheWrite : 0,
			outputTotal,
			hasOutput ? reasoning : 0,
			total,
		);
	}
	return unclassifiedBreakdown(total);
}

const ANTHROPIC_USAGE_KEYS = new Set([
	"input_tokens",
	"output_tokens",
	"cache_read_input_tokens",
	"cache_creation_input_tokens",
	"thinking_tokens",
	"output_tokens_details",
]);

// Anthropic Messages usage: input_tokens excludes cache buckets, output_tokens
// includes thinking. Returns null when the node has no usage fields.
function anthropicBreakdown(node: Obj): TokenBreakdown | null {
	if (!Object.keys(node).some((key) => ANTHROPIC_USAGE_KEYS.has(key))) return null;
	const cacheRead = num(node.cache_read_input_tokens);
	const cacheWrite = num(node.cache_creation_input_tokens);
	const rawOutput = num(node.output_tokens);
	const reasoningNode = ["output_tokens_details.thinking_tokens", "output_tokens_details.reasoning_tokens", "thinking_tokens"]
		.map((path) => get(node, path))
		.find(has);
	let reasoning = reasoningNode === undefined ? 0 : num(reasoningNode);
	if (reasoning < 0) reasoning = 0;
	let nonReasoning = rawOutput;
	if (reasoning > 0 && reasoning <= rawOutput) nonReasoning = rawOutput - reasoning;
	else if (reasoning > rawOutput) nonReasoning = 0;
	const input = num(node.input_tokens);
	const total = nonNegativeSum([input, rawOutput, cacheRead, cacheWrite]) ?? 0;
	return independentBreakdown(input, cacheRead, cacheWrite, nonReasoning, reasoning, total);
}

const GEMINI_USAGE_KEYS = [
	"promptTokenCount",
	"prompt_token_count",
	"candidatesTokenCount",
	"candidates_token_count",
	"totalTokenCount",
	"total_token_count",
	"thoughtsTokenCount",
	"thoughts_token_count",
	"toolUsePromptTokenCount",
	"tool_use_prompt_token_count",
	"cachedContentTokenCount",
	"cached_content_token_count",
];

// Gemini usageMetadata: prompt (+tool use) is input with cached inside,
// candidates is non-reasoning output, thoughts are separate reasoning.
// Returns null when the node carries no usage fields at all.
function geminiBreakdown(node: Obj): TokenBreakdown | null {
	if (!GEMINI_USAGE_KEYS.some((key) => has(node[key]))) return null;
	const pick = (...keys: string[]): number => {
		for (const key of keys) {
			const value = num(node[key]);
			if (has(node[key]) && value !== 0) return value;
		}
		return 0;
	};
	const prompt = pick("promptTokenCount", "prompt_token_count");
	const toolUse = pick("toolUsePromptTokenCount", "tool_use_prompt_token_count");
	const inputTotal = nonNegativeSum([prompt, toolUse]);
	const candidates = pick("candidatesTokenCount", "candidates_token_count");
	const thoughts = pick("thoughtsTokenCount", "thoughts_token_count");
	const cached = pick("cachedContentTokenCount", "cached_content_token_count");
	let total = pick("totalTokenCount", "total_token_count");
	if (inputTotal === null) {
		return inconsistent(total, 0);
	}
	if (total === 0) {
		total = nonNegativeSum([inputTotal, candidates, thoughts]) ?? 0;
	}
	return separateReasoningBreakdown(inputTotal, cached, 0, candidates, thoughts, total);
}

function geminiUsageNode(usage: unknown): Obj | null {
	if (!isObj(usage)) return null;
	for (const path of ["usageMetadata", "usage_metadata", "response.usageMetadata", "response.usage_metadata"]) {
		const node = get(usage, path);
		if (isObj(node) && GEMINI_USAGE_KEYS.some((key) => has(node[key]))) return node;
	}
	// Bare usageMetadata object.
	if (GEMINI_USAGE_KEYS.some((key) => has(usage[key]))) return usage;
	return null;
}

// Converts a raw upstream usage block into the canonical TokenBreakdown.
// Returns null when the upstream reported no usage; never estimates.
export function breakdownFromRaw(raw: RawUsage | null | undefined): TokenBreakdown | null {
	if (raw === null || raw === undefined || !isObj(raw.usage)) return null;
	const usage = raw.usage;
	switch (raw.protocol) {
		case "openai-chat":
		case "openai-responses": {
			const node = usageNode(usage, ["usage", "response.usage", "message.usage"]);
			return node === null ? null : openAIStyleBreakdown(node);
		}
		case "anthropic": {
			const node = usageNode(usage, ["usage", "message.usage"]);
			return node === null ? null : anthropicBreakdown(node);
		}
		case "gemini": {
			const node = geminiUsageNode(usage);
			return node === null ? null : geminiBreakdown(node);
		}
	}
}
