import { randomBytes } from "node:crypto";
import { fetch, type Dispatcher } from "undici";
import { DirectError } from "../domain/errors.ts";
import type { ProviderDefinition } from "../domain/types.ts";
import type { ProviderAdapter } from "./adapter.ts";
import { createGenericAdapter } from "./adapter.ts";
import { createCompatibleAdapter } from "./compatible.ts";
import { sanitizeMessage } from "../pipeline/sanitize.ts";
import type { QuotaWindow } from "../quota/types.ts";
import { num, rec, str } from "../protocols/util.ts";

// OpenCode fingerprint ids: `<prefix>` + 12 hex + 14 base62, matching the
// reference shapes (ses_/msg_). One session id per Direct process, one request
// id per attempt. These values are credential-adjacent metadata: never log
// or include them in errors.
const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

function opencodeId(prefix: "ses_" | "msg_"): string {
	const bytes = randomBytes(20);
	const hex = bytes.subarray(0, 6).toString("hex");
	const tail = Array.from(bytes.subarray(6, 20), (b) => BASE62[b % 62]).join("");
	return `${prefix}${hex}${tail}`;
}

export function newOpencodeSessionId(): string {
	return opencodeId("ses_");
}

export function newOpencodeRequestId(): string {
	return opencodeId("msg_");
}

export type OpencodeAdapterDeps = {
	sessionId: string;
	newId: () => string;
};

// Shared adapter for opencode-go and opencode-zen. Translation, paths, and
// auth stay in the generic adapter (per-model protocol and host overrides are
// seeded as ProviderModel rows); this wrapper only adds the fingerprint
// headers the upstream expects.
export function createOpencodeAdapter(deps: OpencodeAdapterDeps): ProviderAdapter {
	const inner = createGenericAdapter();
	return {
		listModels: createCompatibleAdapter().listModels,
		async prepareRequest(a) {
			const prepared = await inner.prepareRequest(a);
			prepared.headers["x-opencode-session"] = deps.sessionId;
			prepared.headers["x-opencode-request"] = deps.newId();
			return prepared;
		},
	};
}

// OpenCode Go quota: GET /zen/go/v1/usage with the account API key. Each
// top-level window object with a known status, a numeric percent used, and a
// resetsAt timestamp becomes one "*" window. A rate-limited window reports
// zero left regardless of percent.
export async function fetchOpencodeGoQuota(a: {
	provider: ProviderDefinition;
	secret: () => string;
	dispatcher: Dispatcher | undefined;
	signal: AbortSignal;
}): Promise<QuotaWindow[]> {
	const res = await fetch("https://opencode.ai/zen/go/v1/usage", {
		headers: { authorization: `Bearer ${a.secret()}` },
		dispatcher: a.dispatcher,
		signal: a.signal,
	});
	if (!res.ok) {
		let upstream = "";
		try {
			const body = rec(await res.json());
			const err = rec(body.error);
			upstream = str(err.message) || str(body.message) || str(body.error);
		} catch {
			// Non-JSON error body: report the status alone.
		}
		const detail = sanitizeMessage(upstream, []).slice(0, 160);
		throw new DirectError(
			502,
			"UPSTREAM_ERROR",
			`${a.provider.id}: usage check failed${detail === "" ? ` (HTTP ${res.status})` : `: ${detail}`}`,
			{ providerId: a.provider.id, upstreamStatus: res.status },
		);
	}
	const data = rec(await res.json());
	const windows: QuotaWindow[] = [];
	for (const [key, value] of Object.entries(data)) {
		const o = rec(value);
		const status = str(o.status);
		if (status !== "ok" && status !== "rate-limited") continue;
		const percent = num(o.percent);
		const resetsAt = str(o.resetsAt);
		if (percent === null || resetsAt === "") continue;
		const parsed = Date.parse(resetsAt);
		windows.push({
			scope: "*",
			kind: "limit",
			group: "OpenCode Go",
			label: key,
			fractionLeft:
				status === "rate-limited"
					? 0
					: Math.min(Math.max(1 - percent / 100, 0), 1),
			resetAt: Number.isNaN(parsed) ? null : parsed,
		});
	}
	return windows;
}
