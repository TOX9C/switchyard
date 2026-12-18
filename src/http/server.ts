import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";

// The request body may already be complete while the response is still pending.
export function clientDisconnectSignal({ raw }: FastifyReply): AbortSignal {
	const controller = new AbortController();
	if (raw.destroyed) controller.abort();
	else raw.once("close", () => {
		if (!raw.writableFinished) controller.abort();
	});
	return controller.signal;
}

// Switchyard has no login. Who can reach it is decided by where the port is
// published (127.0.0.1 on the host, plus Tailscale Serve). Inside Docker every
// request arrives from the bridge gateway, so the source address says nothing.
// The guard therefore checks what a browser attacker cannot forge: the Host
// header (DNS-rebinding defense) and, for writes, fetch metadata and Origin
// (cross-site request defense). Same scheme as the old Switchyard guard.
const LOOPBACK_HOSTS: readonly string[] = ["localhost", "127.0.0.1", "::1"];
const SAFE_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);

export function normalizeHost(raw: string): string {
	const value = raw.trim().toLowerCase();
	if (value.startsWith("[")) {
		const end = value.indexOf("]");
		return end === -1 ? value.slice(1) : value.slice(1, end);
	}
	const first = value.indexOf(":");
	const last = value.lastIndexOf(":");
	return first !== -1 && first === last ? value.slice(0, first) : value;
}

export type GuardRequest = {
	method: string;
	host: string | undefined;
	fetchSite: string | undefined;
	origin: string | undefined;
};

export type GuardVerdict = "ok" | "misdirected" | "cross-site";

export function checkRequest(request: GuardRequest, allowedHosts: readonly string[]): GuardVerdict {
	const allowed = new Set([...LOOPBACK_HOSTS, ...allowedHosts.map(normalizeHost)]);
	if (request.host === undefined || !allowed.has(normalizeHost(request.host))) return "misdirected";
	if (SAFE_METHODS.has(request.method)) return "ok";
	const site = request.fetchSite;
	if (site !== undefined && site !== "same-origin" && site !== "none") return "cross-site";
	if (request.origin !== undefined && request.origin !== "") {
		let originHost = "";
		try {
			originHost = normalizeHost(new URL(request.origin).host);
		} catch {
			originHost = "";
		}
		if (!allowed.has(originHost)) return "cross-site";
	}
	return "ok";
}

function firstHeader(value: string | string[] | undefined): string | undefined {
	return Array.isArray(value) ? value[0] : value;
}

function installAccessGuard(app: FastifyInstance, allowedHosts: readonly string[]): void {
	app.addHook("onRequest", async (request: FastifyRequest, reply: FastifyReply) => {
		const verdict = checkRequest(
			{
				method: request.method,
				host: firstHeader(request.headers.host),
				fetchSite: firstHeader(request.headers["sec-fetch-site"]),
				origin: firstHeader(request.headers.origin),
			},
			allowedHosts,
		);
		if (verdict === "misdirected") {
			return reply.code(421).send({ error: { code: "MISDIRECTED_HOST" } });
		}
		if (verdict === "cross-site") {
			return reply.code(403).send({ error: { code: "FORBIDDEN", message: "cross-site request rejected" } });
		}
	});
}

// Fastify's 1 MiB default rejected agent requests carrying screenshots
// (a 1,089,034-byte Kimi request got 413 on 2026-11-29), and 64 MiB was
// crossed by an audio-heavy Codex/Astra thread carrying base64 WAV tool
// outputs (~64.4 MiB on 2026-12-17) even below half the token window.
// 256 MiB gives media-heavy threads generous headroom while staying safely
// below V8's ~512 MiB max string length for JSON.parse + JSON.stringify.
export const MAX_BODY_BYTES = 256 * 1024 * 1024;
export const MAX_CONFIGURABLE_BODY_BYTES = 480 * 1024 * 1024;

export type ServerOptions = {
	allowedHosts?: readonly string[];
	bodyLimit?: number;
};

export function buildServer(options: ServerOptions = {}): FastifyInstance {
	const bodyLimit = options.bodyLimit ?? MAX_BODY_BYTES;
	const app = Fastify({ logger: false, trustProxy: false, bodyLimit });
	installAccessGuard(app, options.allowedHosts ?? []);
	app.addHook("onError", async (request, _reply, error) => {
		if ((error as { code?: unknown }).code === "FST_ERR_CTP_BODY_TOO_LARGE") {
			const length = firstHeader(request.headers["content-length"]) ?? "unknown";
			console.warn(
				`[http] 413 body too large on ${request.method} ${request.url} (content-length=${length}, limit=${bodyLimit})`,
			);
		}
	});
	app.get("/health", async () => ({ ok: true }));
	return app;
}
