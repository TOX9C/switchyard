// Request preparation for the /v1 pipeline: `provider/model` parsing,
// provider-alias resolution, call construction and candidate loading.
import type { DatabaseSync } from "node:sqlite";
import type { Account } from "../domain/account.ts";
import type { Call } from "../domain/call.ts";
import { LIVE_CALL_ID_PREFIX, modelId, providerId, qualifiedModelName, type AccountId, type ModelId, type ProviderId } from "../domain/ids.ts";
import type { ClientProtocol, Protocol, Translator } from "../protocols/types.ts";
import { translatorFor } from "../protocols/registry.ts";
import type { CodexSocketSession, Executor } from "../providers/types.ts";
import type { Candidate } from "../routing/selector.ts";
import { sessionId as extractSessionId } from "../routing/session.ts";
import { listAccountsByProvider, loadAccountState } from "../storage/accounts.ts";
import { getProvider, providerModelEnabled } from "../storage/providers.ts";
import { getSetting } from "../storage/settings.ts";
import type { PipelineDeps } from "./deps.ts";
import type { MediaOperation } from "../providers/media.ts";

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export type ParsedModel = {
	provider: ProviderId;
	model: ModelId;
	// Client-facing "provider/model" name stored on the Call.
	displayModel: string;
};

export function resolveProviderName(db: DatabaseSync, segment: string): ProviderId {
	const alias = getSetting<unknown>(db, `provider_alias.${segment}`);
	return providerId(typeof alias === "string" && alias.trim() !== "" ? alias : segment);
}

// `provider/model` — the first segment is the provider id or a
// provider_alias.<alias> setting; the rest (slashes allowed) is the model.
export function parseModelName(raw: unknown, db: DatabaseSync): ParsedModel | null {
	if (typeof raw !== "string") return null;
	const slash = raw.indexOf("/");
	if (slash <= 0 || slash === raw.length - 1) return null;
	const segment = raw.slice(0, slash);
	const model = modelId(raw.slice(slash + 1));
	const provider = resolveProviderName(db, segment);
	return {
		provider,
		model,
		displayModel: qualifiedModelName(provider, model),
	};
}

// Clients send "provider/model"; the upstream wants its own model id in the
// body. Passthrough translators keep the client's value, so set it here for
// every wire that carries the model in the body (Gemini carries it in the URL).
export function withUpstreamModel(body: unknown, protocol: Protocol, model: string): unknown {
	if (protocol === "gemini" || typeof body !== "object" || body === null || Array.isArray(body)) return body;
	return { ...(body as Record<string, unknown>), model };
}

export function providerEnabled(db: DatabaseSync, provider: ProviderId): boolean {
	const record = getProvider(db, provider);
	return record === null || record.enabled;
}

export function clientToken(userAgent: string | undefined): string {
	if (userAgent === undefined) return "unknown";
	const product = userAgent.split(/[\s;/]/)[0]?.trim() ?? "";
	return product === "" ? "unknown" : product;
}

export function loadCandidates(db: DatabaseSync, provider: ProviderId, model?: ModelId): Candidate[] {
	if (model !== undefined && !providerModelEnabled(db, provider, model)) return [];
	return listAccountsByProvider(db, provider).map((account) => ({
		account,
		state: loadAccountState(db, account.id),
	}));
}

export function enabledAccountCount(candidates: readonly Candidate[]): number {
	return candidates.filter((c) => c.account.enabled).length;
}

export function findAccount(candidates: readonly Candidate[], id: AccountId): Account | null {
	return candidates.find((c) => c.account.id === id)?.account ?? null;
}

let callCounter = 0;

export function newCallId(): string {
	callCounter = (callCounter + 1) % Number.MAX_SAFE_INTEGER;
	return `${LIVE_CALL_ID_PREFIX}${Date.now().toString(36)}_${callCounter.toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export function makeCall(input: {
	protocol: ClientProtocol;
	stream: boolean;
	parsed: ParsedModel;
	sessionId: string | null;
	userAgent: string | undefined;
	now: number;
}): Call {
	return {
		id: newCallId(),
		state: "pending",
		startedAt: input.now,
		firstByteAt: null,
		endedAt: null,
		client: clientToken(input.userAgent),
		clientProtocol: input.protocol,
		stream: input.stream,
		provider: input.parsed.provider,
		model: modelId(input.parsed.displayModel),
		sessionId: input.sessionId,
		accountId: null,
		accountLabel: null,
		sticky: null,
		status: null,
		failure: null,
		errorSummary: null,
		tokens: null,
		attempts: [],
	};
}

export type Prepared = {
	parsed: ParsedModel;
	executor: Executor;
	providerRevision: string | null;
	upstreamProtocol: Protocol;
	translator: Translator;
	call: Call;
	sessionId: string | null;
	stream: boolean;
	body: unknown;
	operation?: MediaOperation;
	headers: Readonly<Record<string, string | readonly string[] | undefined>>;
};

export type PrepareError = {
	status: number;
	message: string;
};

export type PipelineInput = {
	protocol: ClientProtocol;
	body: unknown;
	operation?: MediaOperation;
	codexSocket?: CodexSocketSession;
	headers: Readonly<Record<string, string | readonly string[] | undefined>>;
	signal: AbortSignal;
};

export type PrepareResult =
	| { ok: true; prepared: Prepared }
	| { ok: false; error: PrepareError };

// Validates the request far enough to build a Call: model parses, provider
// resolves to an executor and is enabled, a translator pair exists.
export function prepareRequest(
	deps: PipelineDeps,
	input: {
		protocol: ClientProtocol;
		body: unknown;
		operation?: MediaOperation;
		headers: Readonly<Record<string, string | readonly string[] | undefined>>;
	},
): PrepareResult {
	if (!isRecord(input.body)) {
		return { ok: false, error: { status: 400, message: "request body must be a JSON object" } };
	}
	const parsed = parseModelName(input.body["model"], deps.db);
	if (parsed === null) {
		return { ok: false, error: { status: 400, message: "model must be in provider/model form" } };
	}
	const record = getProvider(deps.db, parsed.provider);
	const executor = record?.enabled === false ? undefined : deps.executors.get(parsed.provider);
	if (executor === undefined) {
		return { ok: false, error: { status: 404, message: `unknown provider: ${parsed.provider}` } };
	}
	const upstreamProtocol = executor.protocolFor(parsed.model);
	let translator: Translator;
	try {
		translator = translatorFor(input.protocol, upstreamProtocol);
	} catch {
		return { ok: false, error: { status: 500, message: `no translator from ${input.protocol} to ${upstreamProtocol}` } };
	}
	const now = (deps.now ?? (() => Date.now()))();
	const sessionId = sessionIdFor(input.headers, input.body);
	const call = makeCall({
		protocol: input.protocol,
		stream: input.body["stream"] === true,
		parsed,
		sessionId,
		userAgent: headerValue(input.headers, "user-agent"),
		now,
	});
	return {
		ok: true,
		prepared: {
			parsed,
			executor,
			providerRevision: record?.configRevision ?? null,
			upstreamProtocol,
			translator,
			call,
			sessionId,
			stream: call.stream,
			body: input.body,
			operation: input.operation,
			headers: input.headers,
		},
	};
}

function sessionIdFor(
	headers: Readonly<Record<string, string | readonly string[] | undefined>>,
	body: unknown,
): string | null {
	const id = extractSessionId(headers, body);
	return id === "" ? null : id;
}

function headerValue(
	headers: Readonly<Record<string, string | readonly string[] | undefined>>,
	name: string,
): string | undefined {
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() !== name) continue;
		const first = Array.isArray(value) ? value[0] : value;
		return first;
	}
	return undefined;
}

