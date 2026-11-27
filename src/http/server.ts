import { isIP } from "node:net";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

export type AccessRequest = {
	ip: string;
	host: string | undefined;
};

function normalizeHost(raw: string): string {
	const value = raw.trim().toLowerCase();
	if (value.startsWith("[")) {
		const end = value.indexOf("]");
		return end === -1 ? value.slice(1) : value.slice(1, end);
	}
	const first = value.indexOf(":");
	const last = value.lastIndexOf(":");
	return first !== -1 && first === last ? value.slice(0, first) : value;
}

function isLoopbackAddress(address: string): boolean {
	const value = address.trim().toLowerCase();
	if (value === "::1" || value.startsWith("::ffff:127.")) return true;
	if (isIP(value) !== 4) return false;
	return value.split(".")[0] === "127";
}

function isLoopbackHost(host: string): boolean {
	if (LOOPBACK_HOSTS.has(host)) return true;
	if (isIP(host) === 4) return host.split(".")[0] === "127";
	return host === "::1";
}

export function isAllowedRequest(request: AccessRequest, allowedHosts: readonly string[]): boolean {
	const allowed = new Set(LOOPBACK_HOSTS);
	for (const host of allowedHosts) allowed.add(normalizeHost(host));

	const host = request.host === undefined ? "" : normalizeHost(request.host);
	if (!isLoopbackAddress(request.ip)) {
		return allowed.has(request.ip.trim().toLowerCase()) && allowed.has(host);
	}
	return isLoopbackHost(host) || allowed.has(host);
}

function firstHeader(value: string | string[] | undefined): string | undefined {
	return Array.isArray(value) ? value[0] : value;
}

function installAccessGuard(app: FastifyInstance, allowedHosts: readonly string[]): void {
	app.addHook("onRequest", async (request: FastifyRequest, reply: FastifyReply) => {
		const allowed = isAllowedRequest(
			{ ip: request.ip, host: firstHeader(request.headers.host) },
			allowedHosts,
		);
		if (!allowed) {
			return reply.code(421).send({ error: { code: "MISDIRECTED_HOST" } });
		}
	});
}

export type ServerOptions = {
	allowedHosts?: readonly string[];
};

export function buildServer(options: ServerOptions = {}): FastifyInstance {
	const app = Fastify({ logger: false, trustProxy: false });
	installAccessGuard(app, options.allowedHosts ?? []);
	app.get("/health", async () => ({ ok: true }));
	return app;
}
