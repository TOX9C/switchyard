// Ported from cliproxy/internal/thinking/{convert,suffix,text}.go @ 47f18e4
// Thinking level/budget conversions and model-suffix parsing.

export type ThinkingMode = "budget" | "level" | "none" | "auto";

const LEVEL_TO_BUDGET: Record<string, number> = {
	none: 0,
	auto: -1,
	minimal: 512,
	low: 1024,
	medium: 8192,
	high: 24576,
	xhigh: 32768,
	max: 128000,
};

export function convertBudgetToLevel(budget: number): { level: string; ok: boolean } {
	if (budget < -1) return { level: "", ok: false };
	if (budget === -1) return { level: "auto", ok: true };
	if (budget === 0) return { level: "none", ok: true };
	if (budget <= 512) return { level: "minimal", ok: true };
	if (budget <= 1024) return { level: "low", ok: true };
	if (budget <= 8192) return { level: "medium", ok: true };
	if (budget <= 24576) return { level: "high", ok: true };
	if (budget <= 32768) return { level: "xhigh", ok: true };
	return { level: "max", ok: true };
}

export function convertLevelToBudget(level: string): { budget: number; ok: boolean } {
	const budget = LEVEL_TO_BUDGET[level.toLowerCase()];
	return budget === undefined ? { budget: 0, ok: false } : { budget, ok: true };
}

export function mapToClaudeEffort(level: string, supportsMax: boolean): { effort: string; ok: boolean } {
	switch (level.toLowerCase().trim()) {
		case "":
			return { effort: "", ok: false };
		case "minimal":
			return { effort: "low", ok: true };
		case "low":
		case "medium":
		case "high":
			return { effort: level.toLowerCase().trim(), ok: true };
		case "xhigh":
		case "max":
			return supportsMax ? { effort: "max", ok: true } : { effort: "high", ok: true };
		case "auto":
			return { effort: "high", ok: true };
		default:
			return { effort: "", ok: false };
	}
}

export interface SuffixResult {
	modelName: string;
	hasSuffix: boolean;
	rawSuffix: string;
}

export function parseSuffix(model: string): SuffixResult {
	const lastOpen = model.lastIndexOf("(");
	if (lastOpen === -1 || !model.endsWith(")")) {
		return { modelName: model, hasSuffix: false, rawSuffix: "" };
	}
	return { modelName: model.slice(0, lastOpen), hasSuffix: true, rawSuffix: model.slice(lastOpen + 1, -1) };
}

export function parseNumericSuffix(rawSuffix: string): { budget: number; ok: boolean } {
	if (rawSuffix === "") return { budget: 0, ok: false };
	if (!/^[+-]?\d+$/.test(rawSuffix)) return { budget: 0, ok: false };
	const value = Number.parseInt(rawSuffix, 10);
	if (!Number.isSafeInteger(value) || value < 0) return { budget: 0, ok: false };
	return { budget: value, ok: true };
}

export function parseSpecialSuffix(rawSuffix: string): { mode: ThinkingMode; ok: boolean } {
	if (rawSuffix === "") return { mode: "budget", ok: false };
	switch (rawSuffix.toLowerCase()) {
		case "none":
			return { mode: "none", ok: true };
		case "auto":
		case "-1":
			return { mode: "auto", ok: true };
		default:
			return { mode: "budget", ok: false };
	}
}

export function parseLevelSuffix(rawSuffix: string): { level: string; ok: boolean } {
	if (rawSuffix === "") return { level: "", ok: false };
	switch (rawSuffix.toLowerCase()) {
		case "minimal":
			return { level: "minimal", ok: true };
		case "low":
			return { level: "low", ok: true };
		case "medium":
			return { level: "medium", ok: true };
		case "high":
			return { level: "high", ok: true };
		case "xhigh":
			return { level: "xhigh", ok: true };
		case "max":
			return { level: "max", ok: true };
		default:
			return { level: "", ok: false };
	}
}

export function hasThinkingSuffix(model: string): boolean {
	const result = parseSuffix(model);
	if (!result.hasSuffix) return false;
	const special = parseSpecialSuffix(result.rawSuffix);
	if (special.ok) return true;
	const numeric = parseNumericSuffix(result.rawSuffix);
	if (numeric.ok) return numeric.budget > 0 || numeric.budget === 0;
	const level = parseLevelSuffix(result.rawSuffix);
	return level.ok;
}
