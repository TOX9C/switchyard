import { DirectError } from "../domain/errors.ts";
import type { ProtocolCodec } from "../protocols/index.ts";
import type { ResolvedRoute } from "./resolve.ts";
import type { ClientSink } from "./sink.ts";
import { sanitizeMessage } from "./sanitize.ts";

export function routeLabel(route: ResolvedRoute): string {
	return `${route.providerId}@${route.connection.id}/${route.model}`;
}

// Writes the client-protocol error body. Never writes after commit; callers
// must check sink.committed first.
export function writeClientError(
	sink: ClientSink,
	codec: ProtocolCodec,
	err: DirectError,
	extraHeaders: Record<string, string> = {},
): void {
	if (sink.committed) return;
	const body = codec.errorBody(err);
	sink.start(err.status, {
		"content-type": "application/json",
		...extraHeaders,
	});
	sink.write(new TextEncoder().encode(JSON.stringify(body)));
	sink.end();
}

// Reads at most maxBytes of a response body for error messages. The read can
// reject when the upstream disconnects mid-body; callers must handle that.
export async function readBodyPrefix(
	stream: ReadableStream<Uint8Array> | null,
	maxBytes: number,
	secrets: readonly string[] = [],
): Promise<string> {
	if (stream === null) return "";
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (value === undefined) continue;
			chunks.push(value);
			total += value.length;
			if (total >= maxBytes) {
				await reader.cancel().catch(() => {});
				break;
			}
		}
	} finally {
		reader.releaseLock();
	}
	const buf = new Uint8Array(total > maxBytes ? maxBytes : total);
	let off = 0;
	for (const c of chunks) {
		const n = Math.min(c.length, buf.length - off);
		if (n <= 0) break;
		buf.set(c.subarray(0, n), off);
		off += n;
	}
	return sanitizeMessage(new TextDecoder().decode(buf), secrets);
}
