import { formatDuration } from "../format.ts";

// What the Settings screen edits, and the unsaved-changes model behind its
// Save bar. Ranges mirror src/http/api-settings.ts so a bad value is caught
// inline before the PATCH.

export type Choice = { readonly value: string; readonly label: string };

export type IntSpec = {
	readonly kind: "int";
	readonly key: string;
	readonly label: string;
	readonly help?: string;
	readonly unit: "ms" | "days" | "bytes";
	readonly min: number;
	readonly max: number;
};

export type ChoiceSpec = {
	readonly kind: "choice";
	readonly key: string;
	readonly label: string;
	readonly help?: string;
	readonly options: readonly Choice[];
};

export type FieldSpec = IntSpec | ChoiceSpec;

export const ROUTING_FIELDS: readonly FieldSpec[] = [
	{
		kind: "int",
		key: "routing.firstByteTimeoutMs",
		label: "First-byte timeout",
		help: "Wait this long for the first upstream byte before failing over.",
		unit: "ms",
		min: 1_000,
		max: 600_000,
	},
	{
		kind: "int",
		key: "routing.sessionTtlMs",
		label: "Session stickiness",
		help: "How long a client session stays bound to one account.",
		unit: "ms",
		min: 1_000,
		max: 86_400_000,
	},
	{
		kind: "choice",
		key: "routing.rebindOn",
		label: "Move sessions",
		help: "When a bound session may switch to another account.",
		options: [
			{ value: "any", label: "On any failure" },
			{ value: "quota", label: "Only when quota runs out" },
			{ value: "never", label: "Never" },
		],
	},
];

export const RETENTION_FIELDS: readonly FieldSpec[] = [
	{
		kind: "int",
		key: "logs.retentionDays",
		label: "Keep completed calls",
		unit: "days",
		min: 1,
		max: 3_650,
	},
	{
		kind: "int",
		key: "logs.retentionFailedDays",
		label: "Keep failed calls",
		help: "Failed and cancelled calls are kept longer for debugging.",
		unit: "days",
		min: 1,
		max: 3_650,
	},
	{
		kind: "int",
		key: "logs.retentionBytes",
		label: "Storage cap",
		help: "Evicts the oldest eligible payload files first. Call records follow the age limits above.",
		unit: "bytes",
		min: 0,
		max: 1_099_511_627_776,
	},
];

// Mirrors src/routing/strategies.ts STRATEGIES, in the same order.
export const STRATEGY_CHOICES: readonly Choice[] = [
	{ value: "round-robin", label: "Round robin" },
	{ value: "fill-first", label: "Fill first" },
	{ value: "priority", label: "Priority" },
	{ value: "least-used", label: "Least used" },
	{ value: "p2c", label: "Power of two choices" },
	{ value: "random", label: "Random" },
	{ value: "strict-random", label: "Strict random" },
	{ value: "cost-optimized", label: "Cost optimized" },
	{ value: "expiry-first", label: "Expiry first" },
	{ value: "soonest-reset", label: "Soonest reset" },
];

export function strategyField(providerId: string, label: string): ChoiceSpec {
	return { kind: "choice", key: `routing.strategy.${providerId}`, label, options: STRATEGY_CHOICES };
}

export type Checked = { readonly ok: true; readonly value: number | string } | { readonly ok: false; readonly error: string };

export const UNIT_LABEL: Readonly<Record<IntSpec["unit"], string>> = { ms: "ms", days: "days", bytes: "bytes" };

export function checkField(spec: FieldSpec, raw: string): Checked {
	if (spec.kind === "choice") {
		return spec.options.some((o) => o.value === raw) ? { ok: true, value: raw } : { ok: false, error: "Pick one of the listed options." };
	}
	const text = raw.trim();
	if (text === "") return { ok: false, error: "Enter a value." };
	const n = Number(text);
	if (!Number.isInteger(n)) return { ok: false, error: "Enter a whole number." };
	if (n < spec.min || n > spec.max) return { ok: false, error: `Enter ${spec.min.toLocaleString("en-US")} to ${spec.max.toLocaleString("en-US")} ${UNIT_LABEL[spec.unit]}.` };
	return { ok: true, value: n };
}

// A readable echo of a raw integer, shown under the field: "5m 00s", "2.0 GB".
export function formatValue(spec: IntSpec, n: number): string {
	if (spec.unit === "ms") return formatDuration(n);
	if (spec.unit === "bytes") return n === 0 ? "no cap" : storageSize(n);
	return `${n.toLocaleString("en-US")} ${n === 1 ? "day" : "days"}`;
}

// Storage caps run to a terabyte, past what formatBytes covers.
function storageSize(n: number): string {
	const units = ["B", "KB", "MB", "GB", "TB"];
	let v = n;
	let i = 0;
	while (v >= 1024 && i < units.length - 1) {
		v /= 1024;
		i += 1;
	}
	return i === 0 ? `${v} B` : `${v.toFixed(1)} ${units[i]}`;
}

export function rawOf(value: unknown): string {
	return value === null || value === undefined ? "" : String(value);
}

// Raw text per edited key. A key whose text matches the stored value again
// drops out, so typing a value back clears its change.
export type Draft = Readonly<Record<string, string>>;

export function editDraft(draft: Draft, key: string, raw: string, stored: unknown): Draft {
	const { [key]: _, ...rest } = draft;
	return raw === rawOf(stored) ? rest : { ...rest, [key]: raw };
}

export type Pending = {
	readonly count: number;
	readonly patch: Readonly<Record<string, number | string>>;
	readonly errors: Readonly<Record<string, string>>;
};

export function pendingChanges(specs: readonly FieldSpec[], settings: Readonly<Record<string, unknown>>, draft: Draft): Pending {
	const patch: Record<string, number | string> = {};
	const errors: Record<string, string> = {};
	let count = 0;
	for (const spec of specs) {
		const raw = draft[spec.key];
		if (raw === undefined || raw === rawOf(settings[spec.key])) continue;
		count += 1;
		const checked = checkField(spec, raw);
		if (checked.ok) patch[spec.key] = checked.value;
		else errors[spec.key] = checked.error;
	}
	return { count, patch, errors };
}
