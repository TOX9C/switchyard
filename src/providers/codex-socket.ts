import WebSocket from "ws";
import { createProxyConnectAgent } from "../net/egress.ts";
import { encodeSse } from "../protocols/sse.ts";
import { CODEX_TERMINAL_TYPES, collectOutputItemDone, isRecord, newOutputItems, patchCompletedResponse, type OutputItems } from "./codex-wire.ts";
import type { CodexSocketSession, UpstreamResponse } from "./types.ts";

export const SOCKET_PAYLOAD_LIMIT = 256 * 1024 * 1024;
export type CodexSocketFactory = (url: string, headers: Record<string, string>) => WebSocket;
const OUTPUT_STITCH_LIMIT = 1024 * 1024;

export function createCodexSocket(
	factory?: CodexSocketFactory,
	onDisconnect?: () => void,
	payloadLimit = SOCKET_PAYLOAD_LIMIT,
	proxyUrl?: () => string | null,
): CodexSocketSession & { close(): void; interrupt(responseId: string): boolean } {
	const openSocket: CodexSocketFactory = factory ?? ((url, headers) => {
		const proxy = proxyUrl?.() ?? null;
		const tlsTarget = url.startsWith("wss:") || url.startsWith("https:");
		return new WebSocket(url, {
			headers,
			handshakeTimeout: 15_000,
			maxPayload: payloadLimit,
			perMessageDeflate: false,
			...(proxy === null ? {} : { agent: createProxyConnectAgent(proxy, tlsTarget) }),
		});
	});
	let socket: WebSocket | undefined;
	let accountId: CodexSocketSession["accountId"] = null;
	let accountSecret: CodexSocketSession["accountSecret"] = null;
	let closed = false;
	let activeId: string | undefined;
	let interruptPending = false;
	let metadata: Record<string, string> | undefined;

	function close() {
		closed = true;
		if (socket !== undefined && socket.readyState < WebSocket.CLOSING) socket.terminate();
	}

	return {
		get accountSecret() { return accountSecret; },
		get accountId() { return accountId; },
		close,
		interrupt(responseId) {
			if (interruptPending || responseId !== activeId || socket?.readyState !== WebSocket.OPEN || socket.bufferedAmount >= payloadLimit) return false;
			interruptPending = true;
			socket.send(JSON.stringify({ type: "response.interrupt", response_id: responseId, mode: "discard_partial_items" }), (error) => { if (error) close(); });
			return true;
		},
		async turn(id, body, signal, connect): Promise<UpstreamResponse> {
			if (closed || signal.aborted || (accountId !== null && id !== accountId)) throw new Error("Codex WebSocket session unavailable");
			let payload: string;
			try { payload = JSON.stringify(body); } catch {
				return { status: 400, headers: new Headers(), body: null };
			}
			if (Buffer.byteLength(payload) > payloadLimit) return { status: 413, headers: new Headers(), body: null };
			if (socket === undefined) {
				const { url, headers, accountSecret: sealed } = await connect();
				if (closed || signal.aborted) throw new Error("Codex WebSocket session closed");
				const next = openSocket(url, headers);
				const opened = Promise.withResolvers<UpstreamResponse | null>();
				const abortOpen = () => next.terminate();
				const failOpen = () => opened.reject(new Error("Codex upstream WebSocket handshake failed"));
				next.on("error", failOpen);
				next.once("close", failOpen);
				next.once("open", () => opened.resolve(null));
				next.once("unexpected-response", (req, res) => {
					const retry = res.headers["retry-after"];
					opened.resolve({ status: res.statusCode ?? 502, headers: new Headers(typeof retry === "string" ? { "retry-after": retry } : undefined), body: null });
					res.destroy();
					req.destroy();
					next.terminate();
				});
				signal.addEventListener("abort", abortOpen, { once: true });
				next.once("upgrade", (res) => {
					metadata = {};
					for (const name of ["x-codex-turn-state", "x-models-etag", "openai-model", "x-reasoning-included"]) {
						const value = res.headers[name];
						if (typeof value === "string") metadata[name] = value;
					}
				});
				try {
					const refused = await opened.promise;
					if (refused !== null) return refused;
				} finally {
					signal.removeEventListener("abort", abortOpen);
				}
				if (closed || signal.aborted || next.readyState !== WebSocket.OPEN) { next.terminate(); throw new Error("Codex WebSocket session closed"); }
				next.off("error", failOpen);
				next.off("close", failOpen);
				next.on("error", close);
				next.on("close", () => { closed = true; onDisconnect?.(); });
				socket = next;
				accountId = id;
				accountSecret = sealed;
			}
			const peer = socket;
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					let items: OutputItems | undefined = newOutputItems();
					let itemBytes = 0;
					let finished = false;
					const end = (failed: boolean) => {
						if (finished) return;
						finished = true;
						activeId = undefined;
						interruptPending = false;
						peer.off("message", onMessage);
						peer.off("close", onClose);
						signal.removeEventListener("abort", onAbort);
						if (failed) controller.error(new Error("Codex upstream WebSocket disconnected; replay full input"));
						else controller.close();
					};
					const onClose = () => end(true);
					const onAbort = () => { end(true); close(); };
					const send = () => {
						if (signal.aborted) { onAbort(); return; }
						if (metadata !== undefined && Object.keys(metadata).length > 0) {
							controller.enqueue(encodeSse({ event: null, data: JSON.stringify({ type: "codex.response.metadata", headers: metadata }) }));
						}
						metadata = undefined;
						if (peer.readyState !== WebSocket.OPEN) { onAbort(); return; }
						peer.send(payload, (error) => { if (error) onAbort(); });
					};
					const onMessage = (data: WebSocket.RawData, binary: boolean) => {
						let event: unknown;
						try { event = binary ? null : JSON.parse(data.toString()); } catch { event = null; }
						if (!isRecord(event) || typeof event.type !== "string" || (controller.desiredSize ?? 0) <= 0) { onAbort(); return; }
						const response = isRecord(event.response) ? event.response : null;
						if ((event.type === "response.created" || event.type === "response.in_progress") && typeof response?.id === "string") activeId = response.id;
						if (event.type === "response.interrupt.accepted" || event.type === "response.interrupt.failed") interruptPending = false;
						if (items !== undefined && event.type === "response.output_item.done") {
							itemBytes += (data as Buffer).byteLength;
							if (itemBytes <= OUTPUT_STITCH_LIMIT) collectOutputItemDone(event, items);
							else items = undefined;
						}
						const terminal = CODEX_TERMINAL_TYPES.has(event.type);
						try {
							const frame = terminal && items !== undefined ? patchCompletedResponse(event, items) : event;
							if (frame.type === "response.done") frame.type = "response.completed";
							const chunk = encodeSse({ event: null, data: JSON.stringify(frame) });
							if ((controller.desiredSize ?? 0) < chunk.byteLength) { onAbort(); return; }
							controller.enqueue(chunk);
						} catch { onAbort(); return; }
						if (terminal || event.type === "response.failed" || event.type === "error") end(false);
					};
					if (peer.readyState >= WebSocket.CLOSING) { end(true); return; }
					peer.on("message", onMessage);
					peer.once("close", onClose);
					signal.addEventListener("abort", onAbort, { once: true });
					send();
				},
				cancel() { close(); },
			}, { highWaterMark: payloadLimit, size: (chunk) => chunk.byteLength });
			return { status: 200, headers: new Headers(), body: stream };
		},
	};
}
