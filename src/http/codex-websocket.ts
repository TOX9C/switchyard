import type { FastifyInstance } from "fastify";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { DatabaseSync } from "node:sqlite";
import WebSocket, { WebSocketServer } from "ws";
import type { Pipeline } from "../pipeline/pipeline.ts";
import { isRecord, parseModelName } from "../pipeline/prepare.ts";
import { createCodexSocket, SOCKET_PAYLOAD_LIMIT, type CodexSocketFactory } from "../providers/codex-socket.ts";
import { checkRequest } from "./server.ts";

const IDLE_MS = 5 * 60_000;
const MAX_CONNECTIONS = 64;

export function installCodexWebSockets(
	app: FastifyInstance,
	db: DatabaseSync,
	pipeline: Pipeline,
	allowedHosts: readonly string[],
	factory?: CodexSocketFactory,
	payloadLimit = SOCKET_PAYLOAD_LIMIT,
	proxyUrl?: () => string | null,
): void {
	const server = new WebSocketServer({ noServer: true, maxPayload: payloadLimit, perMessageDeflate: false });
	server.on("headers", (headers) => { headers.push(`x-codex-websocket-max-message-bytes: ${payloadLimit}`); });
	const upgrade = (request: IncomingMessage, socket: Duplex, head: Buffer) => {
		const reject = (status: string) => {
			socket.on("error", () => socket.destroy());
			socket.once("finish", () => socket.destroy());
			socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
		};
		if (request.url !== "/v1/responses") { reject("404 Not Found"); return; }
		// An upgrade is GET on the wire but admits state-changing turns.
		const site = request.headers["sec-fetch-site"];
		const verdict = checkRequest({ method: "POST", host: request.headers.host, origin: request.headers.origin, fetchSite: Array.isArray(site) ? site[0] : site }, allowedHosts);
		// Native Codex sends no Origin. Do not open this credentialed socket to browser scripts.
		if (verdict === "ok" && request.headers.origin !== undefined) { reject("403 Forbidden"); return; }
		if (verdict !== "ok") { reject(verdict === "cross-site" ? "403 Forbidden" : "421 Misdirected Request"); return; }
		if (server.clients.size >= MAX_CONNECTIONS) { reject("503 Service Unavailable"); return; }
		server.handleUpgrade(request, socket, head, (client) => attach(client, request));
	};

	function attach(client: WebSocket, request: IncomingMessage) {
		const transport = createCodexSocket(factory, () => {
			if (running === undefined && client.readyState === WebSocket.OPEN) client.close(1012, "upstream requires full replay");
		}, payloadLimit, proxyUrl);
		const session = new AbortController();
		let model: string | undefined;
		let requestedModel: string | undefined;
		let latest: string | undefined;
		let running: Promise<void> | undefined;
		const onIdle = () => client.close(1001, "idle timeout");
		let idle = setTimeout(onIdle, IDLE_MS).unref();
		const stop = () => {
			clearTimeout(idle);
			session.abort();
			transport.close();
		};
		client.on("close", stop);
		client.on("error", () => { stop(); client.terminate(); });
		const send = (value: string) => {
			if (client.readyState !== WebSocket.OPEN) return false;
			if (client.bufferedAmount + Buffer.byteLength(value) > payloadLimit) { client.terminate(); return false; }
			client.send(value, (error) => { if (error) client.terminate(); });
			return true;
		};
		const error = (status: number, code: string, message: string) => {
			send(JSON.stringify({ type: "error", status, code, message, error: { type: status < 500 ? "invalid_request_error" : "server_error", code, message } }));
		};
		client.on("message", (data, binary) => {
			let body: unknown;
			try { body = binary ? null : JSON.parse(data.toString()); } catch { body = null; }
			if (!isRecord(body)) { error(400, "invalid_request", "Expected a JSON text frame"); return; }
			if (body.type === "response.interrupt") {
				if (typeof body.response_id !== "string" || body.mode !== "discard_partial_items" || !transport.interrupt(body.response_id)) {
					client.close(1008, "invalid response interrupt");
				}
				return;
			}
			if (running !== undefined) { client.close(1008, "only one active turn per connection"); return; }
			if (body.type !== "response.create") { error(400, "invalid_request", "Expected response.create"); return; }
			if (body.stream_id !== undefined) { error(400, "invalid_request", "Multiplexed streams are not supported"); return; }
			const requested = body.model ?? requestedModel;
			if (typeof requested !== "string" || !/^[^/\s]+\/\S+$/.test(requested)) {
				error(400, "invalid_request", "Expected a provider/model name"); return;
			}
			const parsed = parseModelName(requested, db);
			if (parsed?.provider !== "codex") { error(404, "model_not_found", "WebSockets are only available for Codex models"); return; }
			const canonical = `${parsed.provider}/${parsed.model}`;
			if (model !== undefined && canonical !== model) { error(400, "invalid_request", "Open a new connection to change models"); return; }
			if (body.previous_response_id != null && (typeof body.previous_response_id !== "string" || body.previous_response_id !== latest)) {
				error(404, "previous_response_not_found", "Replay full input without previous_response_id"); return;
			}
			model = canonical;
			requestedModel = requested;
			clearTimeout(idle);
			let wrote = false;
			let sentError = false;
			let completed = false;
			running = pipeline.handleStream({ protocol: "openai-responses", body: { ...body, model: requested, stream: true },
				headers: request.headers, signal: session.signal, codexSocket: transport,
			}, {
				get committed() { return wrote; },
				keepAlive() { if (client.readyState === WebSocket.OPEN) client.ping(); },
				write(event) {
					if (event.data === "[DONE]") return true;
					const frame: unknown = JSON.parse(event.data);
					if (isRecord(frame) && (frame.type === "error" || frame.type === "response.failed")) sentError = true;
					if (isRecord(frame) && (frame.type === "response.completed" || frame.type === "response.incomplete")) {
						completed = true;
						latest = isRecord(frame.response) && typeof frame.response.id === "string" ? frame.response.id : undefined;
					}
					wrote = send(event.data) || wrote;
					return client.readyState === WebSocket.OPEN;
				},
			}).then((result) => {
				if (session.signal.aborted) return;
				if (result.kind === "error" && !sentError) error(result.status, result.status === 404 ? "model_not_found" : "upstream_error", result.status >= 500 ? "Codex WebSocket turn failed" : result.message);
				if (!completed && transport.accountId !== null) client.close(1012, "upstream requires full replay");
			}).catch(() => {
				if (session.signal.aborted) return;
				error(502, "upstream_error", "Codex WebSocket turn failed");
				client.close(1011, "upstream requires full replay");
			}).finally(() => {
				running = undefined;
				if (session.signal.aborted) active.delete(client);
				else if (client.readyState === WebSocket.OPEN) idle = setTimeout(onIdle, IDLE_MS).unref();
			});
		});
		active.set(client, () => { stop(); return running; });
		client.once("close", () => { if (running === undefined) active.delete(client); });
	}

	const active = new Map<WebSocket, () => Promise<void> | undefined>();
	app.server.on("upgrade", upgrade);
	app.addHook("preClose", async () => {
		app.server.off("upgrade", upgrade);
		const pending = [...active.values()].map((stop) => stop());
		for (const client of server.clients) client.terminate();
		server.close();
		await Promise.allSettled(pending);
	});
}
