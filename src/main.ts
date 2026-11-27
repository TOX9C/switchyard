import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.ts";
import { buildServer } from "./http/server.ts";

export async function main(): Promise<void> {
	const config = loadConfig();
	const app = buildServer({
		allowedHosts: config.tailscaleHost === null ? [] : [config.tailscaleHost],
	});
	await app.listen({ host: config.host, port: config.port });
}

const invoked = process.argv[1] !== undefined
	? resolve(process.argv[1]) === fileURLToPath(import.meta.url)
	: false;
if (invoked) {
	main().catch((error: unknown) => {
		console.error(error);
		process.exitCode = 1;
	});
}
