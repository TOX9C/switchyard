import { resolve } from "node:path";
import { MAX_BODY_BYTES, MAX_CONFIGURABLE_BODY_BYTES } from "./http/server.ts";

export type AppConfig = {
	port: number;
	host: string;
	dataDir: string;
	allowedHosts: readonly string[];
	maxBodyBytes: number;
	managementKey?: string;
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

function parseMaxBodyBytes(raw: string | undefined): number {
	const trimmed = raw?.trim();
	if (trimmed === undefined || trimmed === "") return MAX_BODY_BYTES;
	const bytes = Number(trimmed);
	if (!Number.isInteger(bytes) || bytes < 1 || bytes > MAX_CONFIGURABLE_BODY_BYTES) {
		throw new Error(`SWITCHYARD_MAX_BODY_BYTES must be an integer between 1 and ${MAX_CONFIGURABLE_BODY_BYTES}`);
	}
	return bytes;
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
		maxBodyBytes: parseMaxBodyBytes(env.SWITCHYARD_MAX_BODY_BYTES),
		...(env.SWITCHYARD_MANAGEMENT_KEY?.trim() ? { managementKey: env.SWITCHYARD_MANAGEMENT_KEY.trim() } : {}),
	};
}
