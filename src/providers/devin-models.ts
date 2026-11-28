// Ported from cliproxy/internal/runtime/executor/helps/devin_models.go and
// internal/registry/models/devin_models.json @ 47f18e4.
// The catalog is embedded as id -> thinking levels (the only catalog field
// ResolveDevinChatModelUID consults).

// Thinking levels per model id, from devin_models.json.
export const DEVIN_MODEL_LEVELS: Readonly<Record<string, readonly string[]>> = {
	"swe-2-1": ["low", "medium", "high", "xhigh", "max"],
	"swe-2": ["medium", "high", "max"],
	"swe-2-flash": ["medium", "high", "max"],
	"claude-fable-5-2": ["low", "medium", "high", "xhigh", "max"],
	"claude-opus-5-5": ["low", "medium", "high", "xhigh", "max"],
	"gpt-6-2-astra": ["low", "medium", "high", "xhigh", "max"],
	"gpt-6-astra": ["low", "medium", "high", "xhigh", "max"],
	"gpt-6-sol": ["none", "low", "medium", "high", "xhigh", "max"],
	"gpt-6-luna": ["none", "low", "medium", "high", "xhigh", "max"],
	"gemini-4-carbon": ["low", "medium", "high"],
	"kimi-k3-1-pro": ["low", "medium", "high", "max"],
	"glm-5-3": ["low", "high", "max"],
	"claude-sonnet-5-5": ["low", "medium", "high", "xhigh", "max"],
	"gemini-3-8-flash": ["low", "medium", "high"],
	"claude-opus-4-7": ["low", "medium", "high", "xhigh", "max"],
	"claude-opus-4-8": ["low", "medium", "high", "xhigh", "max"],
	"claude-opus-5": ["low", "medium", "high", "xhigh", "max"],
	"claude-5-fable": ["low", "medium", "high", "xhigh", "max"],
	"claude-fable-5-1": ["low", "medium", "high", "xhigh", "max"],
	"claude-sonnet-5": ["low", "medium", "high", "xhigh", "max"],
	"claude-haiku-5-5": ["low", "medium", "high", "xhigh", "max"],
	"gemini-3-5-flash": ["minimal", "low", "medium", "high"],
	"gemini-3-6-flash": ["minimal", "low", "medium", "high"],
	"gemini-3-7-flash": ["low", "medium", "high"],
	"gemini-4-argon": ["low", "medium", "high"],
	"gemini-4-hydrogen": ["low", "medium", "high", "xhigh"],
	"gemini-4-neon": ["low", "medium", "high", "xhigh"],
	"gpt-5-6-sol": ["none", "low", "medium", "high", "xhigh", "max"],
	"gpt-5-6-terra": ["none", "low", "medium", "high", "xhigh", "max"],
	"gpt-5-6-luna": ["none", "low", "medium", "high", "xhigh", "max"],
	"gpt-6-2-sol": ["low", "medium", "high", "xhigh", "max"],
	"gpt-6-1-sol": ["low", "medium", "high", "xhigh", "max"],
	"gpt-6-1-terra": ["low", "medium", "high", "xhigh", "max"],
	"glm-5-2": ["none", "max"],
	"glm-5-2-1m": ["none", "max"],
	"grok-4-6": ["low", "medium", "high", "xhigh"],
	"grok-4-7": ["low", "medium", "high", "xhigh"],
	"muse-wonder-1-0": ["minimal", "low", "medium", "high", "xhigh", "max"],
	"nemotron-3-5-super": ["none", "medium", "high"],
	"nemotron-3-5-lightning": ["none", "high"],
	"kimi-k3": ["low", "high", "max"],
	"glm-5-3-flash": ["low", "high", "max"],
	"deepseek-v4-flash": ["high", "max"],
	"deepseek-v4-1-flash-1017": ["none", "low", "high", "max"],
	"swe-1-7": ["medium"],
	"swe-2-flash-lightning": ["medium", "high", "max"],
	"swe-2-lightning": ["medium", "high", "max"],
	"gpt-5-4": ["none", "low", "medium", "high", "xhigh"],
	"gpt-5-5": ["none", "low", "medium", "high", "xhigh"],
	"gpt-5-4-mini": ["low", "medium", "high", "xhigh"],
	"nemotron-3-ultra": ["none", "medium", "high"],
	"deepseek-v4-pro": ["high", "max"],
	"swe-2-1-lightning": ["low", "medium", "high", "xhigh", "max"],
};

const KNOWN_DEVIN_SUFFIXES = [
	"-none", "-low", "-medium", "-high", "-xhigh", "-max", "-fast", "-slow", "-priority",
	"-low-priority", "-medium-priority", "-high-priority", "-xhigh-priority", "-max-priority",
	"-low-fast", "-medium-fast", "-high-fast", "-xhigh-fast", "-max-fast", "-none-fast",
	"-thinking-1m", "-thinking", "-max-1m", "-none-1m",
	"-minimal-lightning", "-low-lightning", "-medium-lightning", "-high-lightning",
	"-xhigh-lightning", "-max-lightning", "-none-lightning",
	"_none", "_minimal", "_low", "_medium", "_high", "_xhigh", "_max", "_thinking",
];

const SPECIAL_DEVIN_ALIASES: Readonly<Record<string, string>> = {
	"claude-haiku-4-5": "MODEL_PRIVATE_11",
	"gpt-4-1": "MODEL_CHAT_GPT_4_1_2025_04_14",
};

export function hasDevinEffortSuffix(model: string): boolean {
	const lower = model.trim().toLowerCase();
	return KNOWN_DEVIN_SUFFIXES.some((s) => lower.endsWith(s));
}

function normalizeDevinThinkingLevel(level: string): string {
	switch (level) {
		case "fast":
			return level;
		case "none":
		case "off":
		case "disabled":
			return "none";
		case "auto":
		case "adaptive":
			return "auto";
		default:
			return parseLevelSuffix(level) ?? "";
	}
}

const LEVELS = new Set(["minimal", "low", "medium", "high", "xhigh", "max"]);

function parseLevelSuffix(raw: string): string | null {
	const lower = raw.trim().toLowerCase();
	return LEVELS.has(lower) ? lower : null;
}

// thinking.ConvertBudgetToLevel thresholds (internal/thinking/convert.go).
const BUDGET_THRESHOLDS: [number, string][] = [
	[512, "minimal"],
	[1024, "low"],
	[8192, "medium"],
	[24576, "high"],
	[32768, "xhigh"],
];

function budgetToLevel(budget: number): string {
	if (budget === -1) return "auto";
	if (budget === 0) return "none";
	for (const [threshold, level] of BUDGET_THRESHOLDS) {
		if (budget <= threshold) return level;
	}
	return "max";
}

function clampEffort(requested: string, levels: readonly string[], defaultEffort: string): string {
	if (requested === "") return defaultEffort;
	const want = requested.trim().toLowerCase();
	for (const allowed of levels) {
		if (allowed.toLowerCase() === want) return allowed;
	}
	return defaultEffort;
}

function selectDefaultDevinEffort(baseModel: string, levels: readonly string[]): string {
	if (baseModel.includes("swe-2")) return "high";
	const has = (l: string) => levels.includes(l);
	if (has("none") && has("low") && baseModel.startsWith("gpt-5")) return "low";
	if (has("high") && ["gemini", "grok", "glm", "deepseek", "kimi", "nemotron"].some((p) => baseModel.includes(p))) {
		return "high";
	}
	if (has("medium")) return "medium";
	if (has("high")) return "high";
	if (has("low")) return "low";
	return levels[0] ?? "medium";
}

// ResolveDevinChatModelUID: model id + optional effort -> upstream
// chat_model_uid. `thinkingLevel` may be a level name, "auto", or "<level>-fast".
export function resolveDevinChatModelUID(rawModel: string, thinkingLevel = "", budgetTokens = 0): string {
	let model = rawModel.trim();
	if (model === "") return "swe-2-high";
	let cleanModel = model.toLowerCase().startsWith("devin/") ? model.slice(6) : model;
	if (hasDevinEffortSuffix(cleanModel)) return cleanModel;

	// "(suffix)" parenthesized suffix overrides body parameters.
	const openIdx = cleanModel.lastIndexOf("(");
	let suffixLevel = "";
	if (openIdx !== -1 && cleanModel.endsWith(")")) {
		suffixLevel = cleanModel.slice(openIdx + 1, -1);
		cleanModel = cleanModel.slice(0, openIdx);
	}
	let level = thinkingLevel;
	if (suffixLevel !== "") {
		level = suffixLevel;
		const special = suffixLevel.trim().toLowerCase();
		if (special === "none" || special === "auto" || special === "-1") {
			// keep as-is; normalizeDevinThinkingLevel maps them
		} else if (/^\d+$/.test(suffixLevel.trim())) {
			budgetTokens = parseInt(suffixLevel.trim(), 10);
			if (budgetTokens === 0) level = "none";
			else level = "";
		} else {
			level = suffixLevel;
		}
	} else {
		const colonIdx = cleanModel.lastIndexOf(":");
		if (colonIdx !== -1) {
			level = cleanModel.slice(colonIdx + 1).trim();
			cleanModel = cleanModel.slice(0, colonIdx).trim();
		}
	}

	const rawLevel = level.trim().toLowerCase();
	let effort = normalizeDevinThinkingLevel(rawLevel);
	if (effort === "" && budgetTokens > 0) effort = budgetToLevel(budgetTokens);
	const lowerBase = cleanModel.toLowerCase();
	const canonicalBase = lowerBase.replaceAll(".", "-");

	const alias = SPECIAL_DEVIN_ALIASES[canonicalBase];
	if (alias !== undefined) return alias;
	if (canonicalBase === "claude-sonnet-4-5" || canonicalBase.includes("sonnet-4-5")) {
		return effort !== "" && effort !== "none" ? "MODEL_PRIVATE_3" : "MODEL_PRIVATE_2";
	}
	const resolvedBase = canonicalBase === "gemini-3-flash" ? "gemini-3-8-flash" : canonicalBase;

	const normalizedUnder = resolvedBase.replaceAll("-", "_");
	const levelsFor = (id: string): readonly string[] => DEVIN_MODEL_LEVELS[id] ?? [];

	if (normalizedUnder === "model_gpt_5_2") {
		return "MODEL_GPT_5_2_" + clampEffort(effort, ["none", "low", "medium", "high", "xhigh"], "low").toUpperCase();
	}
	if (normalizedUnder === "model_google_gemini_3_0_flash") {
		return "MODEL_GOOGLE_GEMINI_3_0_FLASH_" + clampEffort(effort, ["minimal", "low", "medium", "high"], "high").toUpperCase();
	}
	if (normalizedUnder === "model_claude_4_5_opus") {
		return effort !== "" && effort !== "none" ? "MODEL_CLAUDE_4_5_OPUS_THINKING" : "MODEL_CLAUDE_4_5_OPUS";
	}

	const allowedLevels = levelsFor(resolvedBase);
	if (effort === "auto") {
		// ClampLevel(auto) resolves to medium then clamps into catalog.
		effort = clampEffort("medium", allowedLevels, selectDefaultDevinEffort(resolvedBase, allowedLevels));
	}

	switch (resolvedBase) {
		case "swe-1-7": {
			const clamped = clampEffort(effort, levelsFor(resolvedBase), selectDefaultDevinEffort(resolvedBase, levelsFor(resolvedBase)));
			return clamped === "medium" ? "swe-1-7-medium" : "swe-1-7";
		}
		case "swe-1-6":
			return effort === "fast" ? "swe-1-6-fast" : "swe-1-6";
		case "glm-5-2":
			if (effort === "none") return "glm-5-2-none";
			if (effort === "max") return "glm-5-2-max";
			return "glm-5-2";
		case "glm-5-2-1m":
			if (effort === "none") return "glm-5-2-none-1m";
			if (effort === "max") return "glm-5-2-max-1m";
			return "glm-5-2-1m";
		case "claude-opus-4-6":
		case "claude-sonnet-4-6":
			return effort !== "" && effort !== "none" ? `${resolvedBase}-thinking` : resolvedBase;
		case "claude-opus-4-6-1m":
			return effort !== "" && effort !== "none" ? "claude-opus-4-6-thinking-1m" : resolvedBase;
		case "claude-sonnet-4-6-1m":
			return effort !== "" && effort !== "none" ? "claude-sonnet-4-6-thinking-1m" : resolvedBase;
	}

	// Lightning tier keeps the effort before the suffix.
	if (resolvedBase.endsWith("-lightning")) {
		const stem = resolvedBase.slice(0, -"-lightning".length);
		if (hasDevinEffortSuffix(stem)) return resolvedBase;
		if (allowedLevels.length === 0) return resolvedBase;
		const defaultEffort = selectDefaultDevinEffort(stem, allowedLevels);
		const clamped = clampEffort(effort, allowedLevels, defaultEffort);
		return `${stem}-${clamped}-lightning`;
	}

	if (allowedLevels.length === 0) {
		// No catalog entry: the canonical base name is the upstream UID.
		return resolvedBase;
	}

	// "<level>-fast" compound requests select fast variants.
	if (rawLevel.endsWith("-fast")) {
		const base = rawLevel.slice(0, -"-fast".length).trim();
		const level = parseLevelSuffix(base);
		if (level !== null) {
			const defaultEffort = selectDefaultDevinEffort(resolvedBase, allowedLevels);
			const clamped = clampEffort(level, allowedLevels, defaultEffort);
			return `${resolvedBase}-${clamped}-fast`;
		}
	}

	const defaultEffort = selectDefaultDevinEffort(resolvedBase, allowedLevels);
	const clamped = clampEffort(effort, allowedLevels, defaultEffort);
	if (effort === "fast") return `${resolvedBase}-${clamped}-fast`;
	return `${resolvedBase}-${clamped}`;
}

// Model ids for listModels when the live catalog is unavailable.
export const DEVIN_MODEL_IDS: readonly string[] = [
	...Object.keys(DEVIN_MODEL_LEVELS),
	"claude-opus-4-6", "claude-opus-4-6-1m", "claude-sonnet-4-6", "claude-sonnet-4-6-1m",
	"kimi-k2-6", "kimi-k2-7", "swe-1-6",
];
