import { once } from "node:events";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.ts";
import { loadSecretBox, verifyStoredKey } from "./storage/secrets.ts";
import { openDb } from "./storage/db.ts";
import { markLegacyCodexCredentialsExternal } from "./credentials/ownership.ts";
import { createExecutors } from "./providers/registry.ts";
import { createAntigravityExecutor } from "./providers/antigravity.ts";
import { createClaudeCodeExecutor } from "./providers/claude-code.ts";
import { createCodexExecutor } from "./providers/codex.ts";
import { createCopilotExecutor } from "./providers/copilot.ts";
import { createKimiExecutor } from "./providers/kimi.ts";
import { createDevinExecutor } from "./providers/devin.ts";
import { createXaiExecutor } from "./providers/xai.ts";
import { createCallRecorder } from "./logs/recorder.ts";
import { createBindingCache } from "./routing/bindings.ts";
import { createQuotaSampler } from "./quota/sampler.ts";
import { sessionTtlMs } from "./pipeline/deps.ts";
import { buildApp } from "./http/app.ts";
import { createEgressSettings } from "./http/api-egress.ts";
import { createEgressRouter } from "./net/egress.ts";
import { createMihomoSupervisor } from "./net/mihomo.ts";
import { CODEX_ENDPOINTS } from "./oauth/codex.ts";

export async function main(): Promise<void> {
	const config = loadConfig();
	const codexWebSockets = process.env.SWITCHYARD_CODEX_WEBSOCKETS === "1";
	const astraAudioGuard = process.env.SWITCHYARD_ASTRA_AUDIO_GUARD === "1";
	const db = openDb(join(config.dataDir, "switchyard.db"));
	// Fails fast when SWITCHYARD_SECRET_KEY is missing or malformed.
	const secrets = loadSecretBox();
	verifyStoredKey(db, secrets);
	const migratedCodexCredentials = markLegacyCodexCredentialsExternal(db, secrets);
	if (migratedCodexCredentials > 0) {
		console.warn(`[main] marked ${migratedCodexCredentials} legacy Codex credential${migratedCodexCredentials === 1 ? "" : "s"} as external; sign in through Switchyard to transfer refresh ownership`);
	}
	const supervisor = createMihomoSupervisor({ dataDir: config.dataDir });
	const settings = createEgressSettings({ db, secrets, supervisor });
	const egress = createEgressRouter({ routes: settings.routes, nodes: supervisor.nodes, onNodesFailure: supervisor.recheckNodes });
	const executors = createExecutors(db, [
		createAntigravityExecutor({ fetch: egress.oauthFetchFor("antigravity") }),
		createClaudeCodeExecutor({ fetch: egress.oauthFetchFor("claude-code") }),
		createCodexExecutor({ fetch: egress.oauthFetchFor("codex") }),
		createCopilotExecutor({ fetch: egress.oauthFetchFor("copilot") }),
		createKimiExecutor({ fetch: egress.oauthFetchFor("kimi") }),
		createDevinExecutor({ fetch: egress.oauthFetchFor("devin") }),
		createXaiExecutor({ fetch: egress.oauthFetchFor("xai") }),
	], { fetchFor: egress.fetchFor, proxyFor: egress.proxyFor });
	const recorder = createCallRecorder({ db, dataDir: config.dataDir });
	const bindings = createBindingCache({ ttlMs: () => sessionTtlMs(db) });
	const sampler = createQuotaSampler({ db, secrets, fetchFor: egress.fetchFor, oauthFetchFor: egress.oauthFetchFor });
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
		fetchFor: egress.fetchFor,
		oauthFetchFor: egress.oauthFetchFor,
		proxyFor: egress.proxyFor,
		quotaSampler: sampler,
		codexCallback,
		codexWebSockets,
		astraAudioGuard,
		maxBodyBytes: config.maxBodyBytes,
		managementKey: config.managementKey,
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
