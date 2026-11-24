import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

// Loopback names plus DIRECT_ALLOWED_HOSTS entries. Ports are stripped and
// comparison is case-insensitive.
const ALWAYS_ALLOWED = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

function normalizeHost(raw: string): string {
	let h = raw.trim().toLowerCase();
	if (h.startsWith("[")) {
		const end = h.indexOf("]");
		return end === -1 ? h : h.slice(0, end + 1);
	}
	const first = h.indexOf(":");
	const last = h.lastIndexOf(":");
	if (first !== -1 && first === last) h = h.slice(0, first);
	return h;
}

function firstHeader(v: string | string[] | undefined): string | undefined {
	return Array.isArray(v) ? v[0] : v;
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

function misdirected(reply: FastifyReply) {
	return reply.code(421).send({ error: { code: "MISDIRECTED_HOST" } });
}

function forbidden(reply: FastifyReply) {
	return reply
		.code(403)
		.send({ error: { code: "FORBIDDEN", message: "cross-site request rejected" } });
}

// Host allowlist (DNS-rebinding defense) plus a fetch-metadata check that
// rejects browser cross-site mutations on the unauthenticated service.
export function installGuards(app: FastifyInstance, allowedHosts: string[]): void {
	const allowed = new Set(ALWAYS_ALLOWED);
	for (const h of allowedHosts) allowed.add(normalizeHost(h));

	app.addHook("onRequest", async (request: FastifyRequest, reply: FastifyReply) => {
		const host = firstHeader(request.headers.host);
		if (host === undefined || !allowed.has(normalizeHost(host))) {
			return misdirected(reply);
		}
		if (SAFE_METHODS.has(request.method)) return;

		const fetchSite = firstHeader(request.headers["sec-fetch-site"]);
		if (
			fetchSite !== undefined &&
			fetchSite !== "same-origin" &&
			fetchSite !== "none"
		) {
			return forbidden(reply);
		}
		const origin = firstHeader(request.headers.origin);
		if (origin !== undefined && origin !== "") {
			let hostname = "";
			try {
				hostname = normalizeHost(new URL(origin).host);
			} catch {
				hostname = "";
			}
			if (!allowed.has(hostname)) return forbidden(reply);
		}
	});
}
