import type { Credential, CredentialLoader, UpstreamResponse } from "../providers/types.ts";

// Retry only a real HTTP rejection, before any response processing or streaming.
// Never replay an error reported inside a successful stream or a WebSocket turn.
export async function withCodexAuthRetry<T extends UpstreamResponse>(
	credential: Credential,
	load: CredentialLoader | undefined,
	signal: AbortSignal,
	send: (current: Credential) => Promise<T>,
): Promise<T> {
	const response = await send(credential);
	if (response.status !== 401 || credential.kind !== "oauth" || !credential.refreshToken || !load) return response;
	void response.body?.cancel().catch(() => {});
	signal.throwIfAborted();
	const refreshed = await load("unauthorized");
	signal.throwIfAborted();
	return send(refreshed);
}
