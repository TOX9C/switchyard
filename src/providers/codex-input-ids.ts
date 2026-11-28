// Ported from cliproxy/internal/runtime/executor/helps/codex_input_ids.go @ 47f18e4.
// Codex rejects input item ids longer than 64 chars; encrypted reasoning items
// over the limit are dropped outright, other overlong ids are deterministically
// shortened with a sha256 suffix, and ids are prefixed per item type.
import { createHash } from "node:crypto";

const ID_LIMIT = 64;

const PREFIXES: Readonly<Record<string, string>> = {
	message: "msg",
	reasoning: "rs",
	function_call: "fc",
	custom_tool_call: "ctc",
	custom_tool_call_output: "ctco",
	tool_search_call: "tsc",
};

type Rec = Record<string, unknown>;

function isRecord(value: unknown): value is Rec {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function sanitizeChars(id: string): string {
	let out = "";
	for (const ch of id) {
		out += /[A-Za-z0-9_-]/.test(ch) ? ch : "_";
	}
	return out;
}

function normalizePrefix(item: Rec, id: string): string {
	const type = str(item.type);
	if (type === "tool_search_call") {
		if (id.startsWith("ts_") && id.length > 3) return `tsc_${id.slice(3)}`;
		return id.startsWith("tsc") ? id : `tsc_${id}`;
	}
	const prefix = PREFIXES[type];
	if (prefix === undefined || id === "" || id.startsWith(prefix)) return id;
	return `${prefix}_${id}`;
}

function normalizeId(item: Rec, id: string): string {
	const normalized = normalizePrefix(item, id);
	if ([...normalized].length > ID_LIMIT) return normalized;
	return sanitizeChars(normalized);
}

function shouldDrop(item: Rec): boolean {
	if (str(item.type) !== "reasoning") return false;
	const id = item.id;
	if (typeof id !== "string" || [...id].length <= ID_LIMIT) return false;
	return typeof item.encrypted_content === "string" && item.encrypted_content !== "";
}

function hashSuffix(seed: string, attempt: number): string {
	const hashInput = attempt > 0 ? `${seed}${attempt}` : seed;
	return `_${createHash("sha256").update(hashInput, "utf8").digest("hex").slice(0, 16)}`;
}

// First free "<prefix>_<sha256-16>" variant of seed under ID_LIMIT.
function uniqueVariant(seed: string, occupied: ReadonlySet<string>): string {
	const runes = [...seed];
	for (let attempt = 0; ; attempt++) {
		const suffix = hashSuffix(seed, attempt);
		const prefixLength = Math.min(runes.length, ID_LIMIT - suffix.length);
		const candidate = sanitizeChars(runes.slice(0, prefixLength).join("")) + suffix;
		if (!occupied.has(candidate)) return candidate;
	}
}

// Normalizes input[].id, returning a new body (the input is never mutated).
// Mirrors the Go pass structure: normalize, drop overlong encrypted reasoning,
// then shorten or disambiguate so every emitted id is unique and <= 64 chars.
export function sanitizeCodexInputItemIds(body: unknown): unknown {
	if (!isRecord(body) || !Array.isArray(body.input)) return body;
	const items = body.input;
	if (items.length === 0) return body;

	const entries = items.map((item) => {
		if (!isRecord(item)) return { item, id: null as string | null, drop: false };
		const raw = item.id;
		const id = typeof raw === "string" && raw !== "" ? normalizeId(item, raw) : null;
		return { item, id, drop: shouldDrop(item) };
	});

	// Ids that survive unchanged are "occupied" up front so generated variants
	// can never collide with them.
	const occupied = new Set<string>();
	const counts = new Map<string, number>();
	for (const entry of entries) {
		if (entry.drop || entry.id === null) continue;
		counts.set(entry.id, (counts.get(entry.id) ?? 0) + 1);
		if ([...entry.id].length <= ID_LIMIT) occupied.add(entry.id);
	}

	let changed = false;
	const outItems: unknown[] = [];
	for (const entry of entries) {
		if (entry.drop) {
			changed = true;
			continue;
		}
		const { item, id } = entry;
		const raw = isRecord(item) ? item.id : undefined;
		if (id === null || typeof raw !== "string" || raw === "") {
			outItems.push(item);
			continue;
		}
		let finalId = id;
		if ([...id].length > ID_LIMIT || (counts.get(id) ?? 0) > 1) {
			finalId = uniqueVariant(id === raw ? id : `${id}${raw}`, occupied);
		}
		occupied.add(finalId);
		if (finalId !== raw) {
			changed = true;
			outItems.push({ ...item, id: finalId });
		} else {
			outItems.push(item);
		}
	}
	return changed ? { ...body, input: outItems } : body;
}
