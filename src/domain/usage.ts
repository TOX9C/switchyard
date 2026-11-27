// Ported from cliproxy/sdk/cliproxy/usage/accounting.go @ 47f18e4 (TokenBreakdown v2).
// Buckets never overlap: input.total = uncached + cacheRead + cacheWrite,
// output.total = nonReasoning + reasoning, total = input + output + unclassified.
export type TokenQuality = "complete" | "inconsistent" | "unclassified";

export type TokenBreakdown = {
	quality: TokenQuality;
	total: number;
	input: { total: number; uncached: number; cacheRead: number; cacheWrite: number };
	output: { total: number; nonReasoning: number; reasoning: number };
	unclassified: number;
};
