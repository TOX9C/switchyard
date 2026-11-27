import { resolve } from "node:path";

export type AppConfig = {
	port: number;
	host: string;
	dataDir: string;
	allowedHosts: readonly string[];
};

const DEFAULT_PORT = 20128;
const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_DATA_DIR = "./data";

function parsePort(raw: string | undefined): number {
	const port = Number(raw ?? DEFAULT_PORT);
	if (!Number.isInteger(port) || port < 1 || port > 65535) {
		throw new Error(`SWITCHYARD_PORT must be an integer between 1 and 65535`);
	}
	return port;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
	// Extra Host names besides loopback, comma-separated (Tailscale Serve name,
	// LAN name). SWITCHYARD_TAILSCALE_HOST is the single-name form.
	const allowedHosts = [env.SWITCHYARD_ALLOWED_HOSTS, env.SWITCHYARD_TAILSCALE_HOST]
		.flatMap((v) => (v ?? "").split(","))
		.map((v) => v.trim())
		.filter((v) => v !== "");
	return {
		port: parsePort(env.SWITCHYARD_PORT),
		host: env.SWITCHYARD_HOST?.trim() || DEFAULT_HOST,
		dataDir: resolve(env.SWITCHYARD_DATA_DIR?.trim() || DEFAULT_DATA_DIR),
		allowedHosts,
	};
}
