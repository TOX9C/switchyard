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

export type UpstreamCall = {
	protocol: Protocol;
	model: ModelId;
	body: unknown;
	stream: boolean;
	sessionId: string | null;
	operation?: MediaOperation;
};

export type UpstreamResponse = {
	status: number;
	headers: Headers;
	// SSE bytes when streaming and the status is 2xx, otherwise the JSON or
	// error body. Executors that unwrap envelopes (Antigravity) return the
	// unwrapped bytes here.
	body: ReadableStream<Uint8Array> | null;
};

export type ExecuteContext = {
	account: Account;
	// Returns a usable credential, refreshing OAuth tokens first when needed.
	credential: () => Promise<Credential>;
	signal: AbortSignal;
};

export interface Executor {
	readonly provider: ProviderId;
	protocolFor(model: ModelId): Protocol;
	execute(call: UpstreamCall, ctx: ExecuteContext): Promise<UpstreamResponse>;
	listModels(ctx: ExecuteContext): Promise<ModelId[]>;
}
