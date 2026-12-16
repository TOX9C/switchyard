import type { Account } from "../domain/account.ts";
import type { ModelId, ProviderId } from "../domain/ids.ts";
import type { Protocol } from "../protocols/types.ts";
import type { MediaOperation } from "./media.ts";

export type Credential =
	| { kind: "api-key"; key: string }
	| {
			kind: "oauth";
			accessToken: string;
			refreshToken: string | null;
			expiresAt: number | null;
			meta: Readonly<Record<string, string>>;
	  };

// An explicit HTTP 401 may reject an OAuth token before its local expiry.
export type CredentialLoader = (reason?: "unauthorized") => Promise<Credential>;

export type UpstreamCall = {
	protocol: Protocol;
	model: ModelId;
	body: unknown;
	stream: boolean;
	sessionId: string | null;
	operation?: MediaOperation;
	codexSocket?: CodexSocketSession;
};

export type UpstreamResponse = {
	status: number;
	headers: Headers;
	// SSE bytes when streaming and the status is 2xx, otherwise the JSON or
	// error body. Executors that unwrap envelopes (Antigravity) return the
	// unwrapped bytes here.
	body: ReadableStream<Uint8Array> | null;
};

export type CodexSocketSession = {
	readonly accountId: Account["id"] | null;
	readonly accountSecret: Account["secret"] | null;
	turn(
		accountId: Account["id"], body: Record<string, unknown>, signal: AbortSignal,
		connect: () => Promise<{ url: string; headers: Record<string, string>; accountSecret: Account["secret"] }>,
	): Promise<UpstreamResponse>;
};

export type ExecuteContext = {
	account: Account;
	currentAccount?: () => Account | null;
	loadedSecret?: () => Account["secret"] | undefined;
	// Returns a usable credential, refreshing OAuth tokens first when needed.
	credential: CredentialLoader;
	signal: AbortSignal;
};

export class ModelListingHttpError extends Error {
	readonly status: number;

	constructor(status: number, message: string) {
		super(message);
		this.name = "ModelListingHttpError";
		this.status = status;
	}
}

export type DiscoveredModel = ModelId | { id: ModelId; inputModalities: readonly string[] };

export interface Executor {
	readonly provider: ProviderId;
	protocolFor(model: ModelId): Protocol;
	execute(call: UpstreamCall, ctx: ExecuteContext): Promise<UpstreamResponse>;
	// Diagnostics need a live response without bundled fallback models.
	listModels(ctx: ExecuteContext, options?: { liveOnly?: boolean }): Promise<DiscoveredModel[]>;
}
