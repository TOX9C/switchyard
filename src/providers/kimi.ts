// Ported from cliproxy/internal/runtime/executor/kimi_executor.go @ 47f18e4
// and cliproxy/internal/runtime/executor/helps/kimi_responses.go @ 47f18e4.
// Kimi's coding API is OpenAI-compatible; upstream routes by the client's
// source format (chat completions, Responses, or delegated Claude messages).
// Switchyard fixes the upstream protocol per model via protocolFor, so the
// executor posts the already-translated body to the matching endpoint.
// Not ported: kimi_thinking_replay.go (session-scoped reasoning replay cache)
// and the delegated ClaudeExecutor path's replay machinery.
import { readFileSync } from "node:fs";
import { homedir, hostname, platform, arch } from "node:os";
import { join } from "node:path";
import { modelId, providerId, type ModelId } from "../domain/ids.ts";
import type { Protocol } from "../protocols/types.ts";
import { defaultOAuthFetch, type OAuthFetch } from "../oauth/http.ts";
import { kimiApiBaseUrl, trustedKimiApi } from "../oauth/kimi.ts";
import {
	normalizeKimiTemperature,
	normalizeKimiToolMessageLinks,
	normalizeKimiTools,
	normalizeKimiUpstreamModel,
} from "./kimi-normalize.ts";
import type {
	Credential,
	ExecuteContext,
	Executor,
	UpstreamCall,
	UpstreamResponse,
} from "./types.ts";

const KIMI_VERSION = "0.1.0";
const KIMI_USER_AGENT = `CLIProxyAPI/${KIMI_VERSION}`;

type Rec = Record<string, unknown>;

function isRecord(value: unknown): value is Rec {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Static catalog from cliproxy/internal/registry/models/models.json (kimi).
// CLIProxy serves Kimi models from this table; there is no /models fetch.
const KIMI_MODELS: readonly string[] = [
	"kimi-k2",
	"kimi-k2-thinking",
	"kimi-k2.5",
	"kimi-k2.6",
	"kimi-k2.7-code",
	"kimi-k2.7-code-highspeed",
	"kimi-k2.8",
	"kimi-k2.8-code",
	"kimi-k3",
	"kimi-k3-256k",
	"kimi-k3.1-pro",
	"kimi-k3.1-pro-highspeed",
];

function baseUrl(meta: Readonly<Record<string, string>>, domain: string): string {
	const custom = meta["base_url"]?.trim();
	if (custom !== undefined && custom !== "") {
		if (!trustedKimiApi(custom)) throw new Error("kimi: stored base_url is not a Kimi API host");
		return custom.replace(/\/+$/, "");
	}
	return kimiApiBaseUrl(domain ?? "kimi.com");
}

function kimiDomain(meta: Readonly<Record<string, string>>): string {
	const domain = meta["domain"]?.trim();
	return domain !== undefined && domain !== "" ? domain : "kimi.com";
}

function requireOAuth(credential: Credential, accountId: string): Extract<Credential, { kind: "oauth" }> {
	if (credential.kind !== "oauth") {
		throw new Error(`account ${accountId}: Kimi requires an OAuth credential`);
	}
	return credential;
}

// kimiCreds: the OAuth access token; meta.access_token is the CLIProxy storage
// fallback for imported credentials.
function kimiAccessToken(credential: Extract<Credential, { kind: "oauth" }>): string {
	if (credential.accessToken.trim() !== "") return credential.accessToken;
	const meta = credential.meta["access_token"];
	return typeof meta === "string" ? meta.trim() : "";
}

// getKimiDeviceID: reuse the vendor CLI's stored device id when present so
// requests look continuous with a real kimi-cli install.
function kimiDeviceId(meta: Readonly<Record<string, string>>): string {
	const stored = meta["device_id"]?.trim();
	if (stored !== undefined && stored !== "") return stored;
	const home = homedir();
	if (home === "") return "cli-proxy-api-device";
	let dir: string;
	switch (platform()) {
		case "darwin":
			dir = join(home, "Library", "Application Support", "kimi");
			break;
		case "win32": {
			const appData = process.env["APPDATA"] ?? join(home, "AppData", "Roaming");
			dir = join(appData, "kimi");
			break;
		}
		default:
			dir = join(home, ".local", "share", "kimi");
	}
	try {
		const id = readFileSync(join(dir, "device_id"), "utf8").trim();
		if (id !== "") return id;
	} catch {
		// no vendor CLI install; fall through
	}
	return "cli-proxy-api-device";
}

// ResolveKimiChatURL / ResolveKimiResponsesURL / ResolveKimiClaudeBaseURL.
function kimiUrl(base: string, protocol: Protocol): string {
	if (protocol === "anthropic") {
		return `${base.replace(/\/v1$/, "")}/v1/messages`;
	}
	const suffix = protocol === "openai-responses" ? "/responses" : "/chat/completions";
	return `${base}${base.endsWith("/v1") ? suffix : `/v1${suffix}`}`;
}

// applyKimiHeadersWithAuth: identifies the client and carries the device id.
function kimiHeaders(
	token: string,
	stream: boolean,
	deviceId: string,
): Record<string, string> {
	return {
		"content-type": "application/json",
		authorization: `Bearer ${token}`,
		"user-agent": KIMI_USER_AGENT,
		"x-msh-platform": "CLIProxyAPI",
		"x-msh-version": KIMI_VERSION,
		"x-msh-device-name": hostname() || "unknown",
		// Executor variant: raw "<goos> <goarch>", unlike the auth flow's
		// friendly OS name.
		"x-msh-device-model": `${platform()} ${arch()}`,
		"x-msh-device-id": deviceId,
		accept: stream ? "text/event-stream" : "application/json",
	};
}

function normalizeBody(body: Rec, protocol: Protocol): Rec {
	let out: Rec = { ...body, model: normalizeKimiUpstreamModel(String(body["model"] ?? "")) };
	if (protocol === "openai-responses") {
		out = normalizeKimiTools(out);
		return normalizeKimiTemperature(out);
	}
	out = normalizeKimiToolMessageLinks(out);
	out = normalizeKimiTools(out);
	return normalizeKimiTemperature(out);
}

export type KimiExecutorDeps = {
	fetch?: OAuthFetch;
};

export function createKimiExecutor(deps: KimiExecutorDeps = {}): Executor {
	const fetchImpl = deps.fetch ?? defaultOAuthFetch;

	const execute = async (call: UpstreamCall, ctx: ExecuteContext): Promise<UpstreamResponse> => {
		const credential = requireOAuth(await ctx.credential(), ctx.account.id);
		const token = kimiAccessToken(credential);
		if (token === "") throw new Error(`account ${ctx.account.id}: kimi: missing access token`);
		if (!isRecord(call.body)) throw new Error("kimi: request body must be a JSON object");
		const base = baseUrl(credential.meta, kimiDomain(credential.meta));
		const body = normalizeBody(call.body, call.protocol);
		const res = await fetchImpl(kimiUrl(base, call.protocol), {
			method: "POST",
			headers: kimiHeaders(token, call.stream, kimiDeviceId(credential.meta)),
			body: JSON.stringify(body),
			signal: ctx.signal,
		});
		return { status: res.status, headers: res.headers, body: res.body };
	};

	// CLIProxy serves Kimi models from the embedded registry table; there is
	// no upstream /models call for this provider.
	const listModels = async (_ctx: ExecuteContext): Promise<ModelId[]> =>
		KIMI_MODELS.map((id) => modelId(id));

	return {
		provider: providerId("kimi"),
		// Kimi's wire format follows the client protocol upstream; Switchyard
		// fixes it per model, and openai-chat is the executor's primary path.
		protocolFor: () => "openai-chat",
		execute,
		listModels,
	};
}
