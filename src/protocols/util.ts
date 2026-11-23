export type Rec = Record<string, unknown>;

export const rec = (v: unknown): Rec => (typeof v === "object" && v !== null ? (v as Rec) : {});
export const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
export const str = (v: unknown): string => (typeof v === "string" ? v : "");
export const num = (v: unknown): number | null =>
	typeof v === "number" && Number.isFinite(v) ? v : null;

export function parseArgs(raw: unknown): unknown {
	if (typeof raw !== "string" || raw === "") return {};
	try {
		return JSON.parse(raw);
	} catch {
		return {};
	}
}

export function argsString(raw: unknown): string {
	if (typeof raw === "string") return raw;
	if (raw === undefined || raw === null) return "{}";
	return JSON.stringify(raw);
}
