import type { AccountId, ModelId, ProviderId } from "./ids.ts";
import type { ClientProtocol } from "../protocols/types.ts";
import type { TokenBreakdown } from "./usage.ts";

export type CallState = "pending" | "streaming" | "done" | "failed" | "cancelled";

export type FailureCode =
	| "upstream_http"
	| "stream_truncated"
	| "network"
	| "no_account"
	| "all_blocked"
	| "bad_request"
	| "unknown_model"
	| "internal";

export type StickyTag = "new" | "kept" | "rebound";

export type Attempt = {
	accountId: AccountId;
	accountLabel: string;
	startedAt: number;
	endedAt: number | null;
	status: number | null;
	failure: FailureCode | null;
	errorSummary: string | null;
	benched: { scope: "account" | "model"; until: number; reason: string } | null;
};

export type Call = {
	id: string;
	state: CallState;
	startedAt: number;
	firstByteAt: number | null;
	endedAt: number | null;
	client: string;
	clientProtocol: ClientProtocol;
	stream: boolean;
	provider: ProviderId;
	model: ModelId;
	sessionId: string | null;
	accountId: AccountId | null;
	accountLabel: string | null;
	sticky: StickyTag | null;
	status: number | null;
	failure: FailureCode | null;
	errorSummary: string | null;
	tokens: TokenBreakdown | null;
	attempts: readonly Attempt[];
};

// Raw bodies kept in the call's artifact file, not in the index row.
export type CallArtifact = {
	clientRequest: unknown;
	attempts: ReadonlyArray<{ upstreamRequest: unknown; upstreamResponse: unknown }>;
	clientResponse: unknown;
};
