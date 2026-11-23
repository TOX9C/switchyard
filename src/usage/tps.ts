export function computeTps(
	outputTokens: number | null,
	startedAt: number,
	firstTokenAt: number | null,
	finishedAt: number,
): number | null {
	void startedAt;
	if (outputTokens === null || outputTokens <= 0 || firstTokenAt === null) {
		return null;
	}
	const generationMs = finishedAt - firstTokenAt;
	if (generationMs <= 0) {
		return null;
	}
	return outputTokens / (generationMs / 1000);
}
