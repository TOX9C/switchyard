import { once } from "node:events";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.ts";
import { loadSecretBox } from "./storage/secrets.ts";
import { openDb } from "./storage/db.ts";
import { getSetting } from "./storage/settings.ts";
import { listProviderConfigs, type ProviderConfig } from "./providers/config.ts";
import { createExecutors } from "./providers/registry.ts";
import { createAntigravityExecutor } from "./providers/antigravity.ts";
import { createClaudeCodeExecutor } from "./providers/claude-code.ts";
import { createCodexExecutor } from "./providers/codex.ts";
import { createCopilotExecutor } from "./providers/copilot.ts";
import { createKimiExecutor } from "./providers/kimi.ts";
import { createDevinExecutor } from "./providers/devin.ts";
import { createXaiExecutor } from "./providers/xai.ts";
import type { Protocol } from "./protocols/types.ts";
import { createCallRecorder } from "./logs/recorder.ts";
import { createBindingCache } from "./routing/bindings.ts";
import { createQuotaSampler } from "./quota/sampler.ts";
import { sessionTtlMs } from "./pipeline/deps.ts";
import { buildApp } from "./http/app.ts";
import { createEgressSettings } from "./http/api-egress.ts";
import { createEgressRouter } from "./net/egress.ts";
import { createMihomoSupervisor } from "./net/mihomo.ts";
import { CODEX_ENDPOINTS } from "./oauth/codex.ts";

const KNOWN_PROTOCOLS: ReadonlySet<string> = new Set([
	"openai-chat",
	"openai-responses",
	"anthropic",
	"gemini",
]);

type ProviderSetting = { baseUrl?: unknown; protocol?: unknown };

// The providers table stores only id/label/enabled; custom OpenAI-compatible
// providers imported from the old Switchyard keep their endpoint in the
// provider_config.<id> setting. Merge the two views here.
function effectiveProviderConfigs(db: ReturnType<typeof openDb>): ProviderConfig[] {
	return listProviderConfigs(db).map((config) => {
		if (config.baseUrl !== null) return config;
		const setting = getSetting<ProviderSetting>(db, `provider_config.${config.id}`);
		if (setting === null || typeof setting !== "object") return config;
		const baseUrl =
			typeof setting.baseUrl === "string" && setting.baseUrl.trim() !== ""
				? setting.baseUrl
				: config.baseUrl;
		const protocol =
			typeof setting.protocol === "string" && KNOWN_PROTOCOLS.has(setting.protocol)
				? (setting.protocol as Protocol)
				: config.defaultProtocol;
		return { ...config, baseUrl, defaultProtocol: protocol };
	});
}

export async function main(): Promise<void> {
	const config = loadConfig();
	const codexWebSockets = process.env.SWITCHYARD_CODEX_WEBSOCKETS === "1";
	const db = openDb(join(config.dataDir, "switchyard.db"));
	// Fails fast when SWITCHYARD_SECRET_KEY is missing or malformed.
	const secrets = loadSecretBox();
	const supervisor = createMihomoSupervisor({ dataDir: config.dataDir });
	const settings = createEgressSettings({ db, secrets, supervisor });
	const egress = createEgressRouter({ routes: settings.routes, nodes: supervisor.nodes });
	const executors = createExecutors(effectiveProviderConfigs(db), [
		createAntigravityExecutor(),
		createClaudeCodeExecutor(),
		createCodexExecutor(),
		createCopilotExecutor(),
		createKimiExecutor(),
		createDevinExecutor(),
		createXaiExecutor(),
	], { fetchFor: egress.fetchFor, proxyFor: egress.proxyFor });
	const recorder = createCallRecorder({ db, dataDir: config.dataDir });
	const bindings = createBindingCache({ ttlMs: () => sessionTtlMs(db) });
	const sampler = createQuotaSampler({ db, secrets, fetchFor: egress.fetchFor });
	const codexCallback = createServer({ headersTimeout: 5_000, requestTimeout: 10_000 });
	const app = await buildApp({
		db,
		secrets,
		executors,
		recorder,
		bindings,
		dataDir: config.dataDir,
		allowedHosts: config.allowedHosts,
		network: { settings, supervisor },
		quotaSampler: sampler,
		codexCallback,
		codexWebSockets,
	});
	await app.listen({ host: config.host, port: config.port });
	await settings.apply();
	const stopSampler = sampler.start();
	try {
		const callbackHost = process.env.SWITCHYARD_CODEX_CALLBACK_HOST?.trim() || "127.0.0.1";
		codexCallback.listen(Number(new URL(CODEX_ENDPOINTS.redirectUri).port), callbackHost);
		await once(codexCallback, "listening");
	} catch {
		console.warn("[main] Codex callback port unavailable; paste-back sign-in is still available");
	}
	void sampler.tick("scheduled");

	let shuttingDown = false;
	const shutdown = async (signal: string): Promise<void> => {
		if (shuttingDown) return;
		shuttingDown = true;
		console.log(`[main] ${signal} received, shutting down`);
		stopSampler();
		await app.close();
		await supervisor.stop();
		await recorder.flush();
		db.close();
		process.exit(0);
	};
	process.on("SIGTERM", () => void shutdown("SIGTERM"));
	process.on("SIGINT", () => void shutdown("SIGINT"));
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
