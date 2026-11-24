import { randomBytes } from "node:crypto";
import type { ProviderAdapter } from "./adapter.ts";
import { createGenericAdapter } from "./adapter.ts";
import { createCompatibleAdapter } from "./compatible.ts";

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
