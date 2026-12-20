// Pure logic behind the Providers screen and the Add provider flow: how a
// provider connects, its health summary, the step machine, hash params.
import { accountTitle } from "../api/providers.ts";
import type { AccountCheck, AccountView, CatalogEntry, ProviderView } from "../api/types.ts";

// How an account gets added. browser and device both run the OAuth box;
// the label differs. api-keys bulk-adds through the catalog; account-key adds
// one key to a connected custom provider; custom creates a new provider.
export type AuthMethod = "browser" | "device" | "token-import" | "api-keys" | "account-key" | "custom";

export type ConnectTarget = {
	readonly id: string;
	readonly name: string;
	readonly logo: string;
	readonly description: string;
	readonly keyUrl: string | null;
	readonly methods: readonly AuthMethod[];
};

// Mirrors src/oauth/flows.ts SIGN_IN_FLOWS ("agy" is the legacy Antigravity
// id). The catalog omits connected providers, so adding an account to one
// derives its methods from these lists.
const BROWSER_SIGN_IN: ReadonlySet<string> = new Set(["antigravity", "agy", "claude-code", "codex", "devin"]);
const DEVICE_SIGN_IN: ReadonlySet<string> = new Set(["copilot", "kimi", "xai"]);
// Every sign-in provider except Antigravity also takes a pasted CLI token.
const TOKEN_IMPORT: ReadonlySet<string> = new Set(["claude-code", "codex", "copilot", "kimi", "xai", "devin"]);

export function targetFromCatalog(e: CatalogEntry): ConnectTarget {
	const methods: AuthMethod[] = [];
	if (e.group === "custom") methods.push("custom");
	else {
		if (e.methods.includes("oauth")) methods.push("browser");
		if (e.methods.includes("device-code")) methods.push("device");
		if (e.methods.includes("token-import")) methods.push("token-import");
		if (e.methods.includes("api-key")) methods.push("api-keys");
	}
	return { id: e.id, name: e.name, logo: e.logo, description: e.description, keyUrl: e.keyUrl ?? null, methods };
}

export function targetFromProvider(p: ProviderView): ConnectTarget {
	const methods: AuthMethod[] = [];
	if (BROWSER_SIGN_IN.has(p.id)) methods.push("browser");
	if (DEVICE_SIGN_IN.has(p.id)) methods.push("device");
	if (TOKEN_IMPORT.has(p.id)) methods.push("token-import");
	if (methods.length === 0) methods.push(p.custom ? "account-key" : "api-keys");
	return { id: p.id, name: p.label || p.id, logo: "", description: "", keyUrl: null, methods };
}

export const METHOD_INFO: Readonly<Record<AuthMethod, { title: string; sub: string; icon: string }>> = {
	browser: { title: "Sign in with your browser", sub: "Opens the provider's sign-in page in a new tab.", icon: "externalLink" },
	device: { title: "Sign in with a device code", sub: "Enter a short code on the provider's site.", icon: "key" },
	"token-import": { title: "Import from the CLI", sub: "Paste the CLI's auth file or a token.", icon: "copy" },
	"api-keys": { title: "Paste API keys", sub: "One key per line. Each key becomes an account.", icon: "key" },
	"account-key": { title: "Add an API key", sub: "One key, with an optional label.", icon: "key" },
	custom: { title: "Custom endpoint", sub: "Any OpenAI- or Anthropic-compatible API.", icon: "link" },
};

// ---- Add flow: pick → method → connect → done ----

export type FlowStep = "pick" | "method" | "connect" | "done";

export type FlowState = {
	readonly step: FlowStep;
	readonly target: ConnectTarget | null;
	readonly method: AuthMethod | null;
	readonly dir: 1 | -1; // which way the last move went, for the slide
	readonly result: string | null;
	readonly fixed: boolean; // started on a known provider: no pick step
};

function entryStep(target: ConnectTarget): { step: FlowStep; method: AuthMethod | null } {
	const only = target.methods.length === 1 ? target.methods[0] : undefined;
	return only !== undefined ? { step: "connect", method: only } : { step: "method", method: null };
}

export function flowStart(target: ConnectTarget | null): FlowState {
	if (target === null) return { step: "pick", target: null, method: null, dir: 1, result: null, fixed: false };
	return { ...entryStep(target), target, dir: 1, result: null, fixed: true };
}

export function flowPick(s: FlowState, target: ConnectTarget): FlowState {
	return { ...s, ...entryStep(target), target, dir: 1, result: null };
}

export function flowChoose(s: FlowState, method: AuthMethod): FlowState {
	return { ...s, step: "connect", method, dir: 1 };
}

export function flowDone(s: FlowState, result: string): FlowState {
	return { ...s, step: "done", result, dir: 1 };
}

export function canGoBack(s: FlowState): boolean {
	if (s.step === "pick" || s.step === "done") return false;
	if (!s.fixed) return true;
	return s.step === "connect" && (s.target?.methods.length ?? 0) > 1;
}

export function flowBack(s: FlowState): FlowState {
	if (!canGoBack(s)) return s;
	const multi = (s.target?.methods.length ?? 0) > 1;
	if (s.step === "connect" && multi) return { ...s, step: "method", method: null, dir: -1 };
	return { ...s, step: "pick", target: null, method: null, dir: -1 };
}

// "Add another": back to the first step of this flow.
export function flowAgain(s: FlowState): FlowState {
	const next = flowStart(s.fixed ? s.target : null);
	return { ...next, dir: -1 };
}

// The steps the indicator shows. The method step drops out when the
// provider has a single way in.
export function flowSteps(s: FlowState): readonly FlowStep[] {
	const single = s.target !== null && s.target.methods.length === 1;
	const steps: FlowStep[] = s.fixed ? [] : ["pick"];
	if (!single) steps.push("method");
	steps.push("connect", "done");
	return steps;
}

export const STEP_LABEL: Readonly<Record<FlowStep, string>> = {
	pick: "Provider",
	method: "Method",
	connect: "Connect",
	done: "Done",
};

// ---- Catalog and account search ----

export function filterCatalog(entries: readonly CatalogEntry[], query: string): CatalogEntry[] {
	const q = query.trim().toLowerCase();
	if (q === "") return [...entries];
	return entries.filter((e) => e.name.toLowerCase().includes(q) || e.id.toLowerCase().includes(q) || e.description.toLowerCase().includes(q));
}

export function filterModels<T extends { model: string }>(models: readonly T[], query: string): T[] {
	const words = query.trim().toLowerCase().split(/\s+/).filter((w) => w !== "");
	if (words.length === 0) return [...models];
	return models.filter((m) => {
		const id = m.model.toLowerCase();
		return words.every((w) => id.includes(w));
	});
}

export function syncModelsMessage(before: readonly { model: string }[], after: readonly { model: string }[]): string {
	const previous = new Set(before.map((row) => row.model));
	const added = new Set<string>();
	for (const row of after) {
		if (!previous.has(row.model)) added.add(row.model);
	}
	if (added.size === 0) return `Models up to date · ${after.length} total`;
	return `${added.size} new model${added.size === 1 ? "" : "s"} added · ${after.length} total`;
}

export function accountMatches(a: AccountView, query: string): boolean {
	const q = query.trim().toLowerCase();
	if (q === "") return true;
	const cred = a.credential.kind === "api-key" ? a.credential.keyTail : a.credential.kind === "oauth" ? (a.credential.email ?? "") : "";
	return [a.label, a.id, cred].some((s) => s.toLowerCase().includes(q));
}

// A failed request must not prevent checks for the rest of this provider.
export async function checkAccounts(
	accounts: readonly AccountView[],
	check: (id: string) => Promise<unknown>,
	onProgress: (done: number) => void,
): Promise<Map<string, string>> {
	const pending = accounts.filter((a) => a.enabled).values();
	const errors = new Map<string, string>();
	let done = 0;
	async function worker() {
		for (const account of pending) {
			try {
				await check(account.id);
			} catch (e) {
				errors.set(account.id, e instanceof Error ? e.message : "Request failed");
			}
			onProgress(++done);
		}
	}
	await Promise.all([worker(), worker(), worker()]);
	return errors;
}

export function sortAccounts(accounts: readonly AccountView[]): AccountView[] {
	return [...accounts].sort((a, b) => a.priority - b.priority || accountTitle(a).localeCompare(accountTitle(b), undefined, { numeric: true }));
}

export function splitKeys(text: string): string[] {
	return text.split(/\r?\n/).map((k) => k.trim()).filter((k) => k !== "");
}

// ---- Health ----

export type HealthTone = "ok" | "warn" | "bad" | "dim";

export type Health = {
	readonly tone: HealthTone;
	readonly summary: string;
	readonly failed: number;
	readonly healthy: number;
	readonly benched: number;
	readonly broken: number;
	readonly off: number;
};

export function checkLabel(a: AccountView, status: AccountCheck["status"]): string {
	return {
		quota: "Quota verified", models: "Models available", empty: "No quota returned",
		credential: a.credential.kind === "oauth" ? "Check sign-in" : "Check key",
		denied: "Access denied", limited: "Rate limited", read: "Quota check failed",
		store: "Quota save failed", timeout: "Timed out", unavailable: "Check failed", unsupported: "Test unavailable",
	}[status];
}

export function checkTone(status: AccountCheck["status"]): HealthTone {
	if (status === "quota" || status === "models") return "ok";
	if (status === "unsupported" || status === "empty") return "dim";
	return status === "credential" ? "bad" : "warn";
}

// Account cooldowns already exclude the affected row from the healthy total.
export function providerHealth(p: ProviderView, accounts: readonly AccountView[] = []): Health {
	const { total, enabled, benched, broken } = p.accounts;
	const issues = accounts.filter(a => a.enabled && a.check && ["bad", "warn"].includes(checkTone(a.check.status)));
	const failed = issues.length;
	const healthy = Math.max(0, enabled - benched - issues.filter(a => !a.bench?.active).length);
	const off = Math.max(0, total - enabled);
	const counts = { healthy, benched, broken, off, failed };
	if (!p.enabled) return { ...counts, tone: "dim", summary: "Turned off" };
	if (total === 0) return { ...counts, tone: "dim", summary: "No accounts" };
	if (failed > 0) return { ...counts, tone: "bad", summary: `${failed} failed check${failed === 1 ? "" : "s"}` };
	if (broken > 0) return { ...counts, tone: "bad", summary: `${broken} need attention` };
	if (benched > 0) return { ...counts, tone: "warn", summary: `${benched} benched` };
	if (healthy === 0) return { ...counts, tone: "dim", summary: "All accounts off" };
	if (off > 0) return { ...counts, tone: "ok", summary: `${healthy} of ${total} on` };
	return { ...counts, tone: "ok", summary: total === 1 ? "Healthy" : `All ${total} healthy` };
}

// The per-key limit used when the toggle is switched on with no stored value;
// matches the NVIDIA default in src/pipeline/deps.ts.
export const KEY_LIMIT_DEFAULT = 3;
const KEY_LIMIT_MAX = 999;

// parseKeyLimit reads the per-key box: a whole number 1..999, else null.
export function parseKeyLimit(text: string): number | null {
	const trimmed = text.trim();
	if (!/^\d+$/.test(trimmed)) return null;
	const n = Number(trimmed);
	return n >= 1 && n <= KEY_LIMIT_MAX ? n : null;
}

export function strategyLabel(name: string): string {
	return name
		.split("-")
		.map((part) => (part === "" ? part : part[0]!.toUpperCase() + part.slice(1)))
		.join(" ");
}

export function validateProxyUrlInput(raw: string): string | null {
	const trimmed = raw.trim();
	if (trimmed === "") return "Enter an http:// or https:// proxy URL";
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		return "Enter a valid http:// or https:// proxy URL";
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		return "Proxy URL must start with http:// or https://";
	}
	if (parsed.hostname === "") return "Proxy URL must include a host";
	if (parsed.search !== "" || parsed.hash !== "" || (parsed.pathname !== "" && parsed.pathname !== "/")) {
		return "Proxy URL must not include a path, query, or fragment";
	}
	return null;
}

export function egressSummary(egress: ProviderView["egress"]): string {
	if (egress.mode === "nodes") return "Subscription nodes";
	if (egress.mode === "proxy") return egress.hasAuth ? `${egress.proxyUrl} (auth saved)` : egress.proxyUrl;
	return "Direct";
}

// ---- Hash params: #/providers?p=nvidia&add=1 ----

export function hashParam(hash: string, key: string): string | null {
	const q = hash.indexOf("?");
	if (q < 0) return null;
	return new URLSearchParams(hash.slice(q + 1)).get(key);
}

export function withHashParam(hash: string, key: string, value: string | null): string {
	const q = hash.indexOf("?");
	const path = q < 0 ? hash : hash.slice(0, q);
	const params = new URLSearchParams(q < 0 ? "" : hash.slice(q + 1));
	if (value === null) params.delete(key);
	else params.set(key, value);
	const rest = params.toString();
	return rest === "" ? path : `${path}?${rest}`;
}
