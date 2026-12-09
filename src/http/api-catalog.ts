// Provider catalog admin API: the "Add provider" picker data, bulk API-key
// import for catalog entries, and custom OpenAI/Anthropic-compatible provider
// creation. The Providers page lists only connected providers; this catalog
// lists everything Switchyard supports minus those.
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { createAccount } from "../domain/account.ts";
import type { Account } from "../domain/account.ts";
import { CUSTOM_ENTRY, type CatalogEntry } from "../providers/catalog.ts";
import { API_KEY_ENTRIES, SUBSCRIPTION_ENTRIES } from "../providers/catalog-entries.ts";
import { signInFlow } from "../oauth/flows.ts";
import type { Protocol } from "../protocols/types.ts";
import { getAccount, listAccountsByProvider, upsertAccount } from "../storage/accounts.ts";
import { getProvider, updateProviderConfig, upsertProvider } from "../storage/providers.ts";
import type { SecretBox } from "../storage/secrets.ts";
import { isRecord } from "../pipeline/prepare.ts";
import { effectiveProviderConfig, KNOWN_PROTOCOLS } from "../providers/config.ts";

export type CatalogRoutesDeps = {
	db: DatabaseSync;
	secrets: SecretBox;
	now?: () => number;
};

const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
const MAX_KEYS = 100;

function sendError(reply: FastifyReply, status: number, message: string) {
	return reply.code(status).send({ error: { code: status === 404 ? "NOT_FOUND" : "INVALID_REQUEST", message } });
}

function slugify(value: string): string {
	const slug = value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);
	return slug === "" ? "account" : slug;
}

function uniqueAccountId(db: DatabaseSync, provider: string, label: string): string {
	const base = `${provider}--${slugify(label)}--key`;
	for (let i = 0; i < 100; i++) {
		const id = i === 0 ? base : `${base}-${i + 1}`;
		if (getAccount(db, id) === null) return id;
	}
	throw new Error("could not allocate an account id");
}

function connectedProviders(db: DatabaseSync): Set<string> {
	const rows = db.prepare("SELECT DISTINCT provider_id AS id FROM accounts").all() as Array<{ id: string }>;
	return new Set(rows.map((row) => row.id));
}

function catalogEntries(db: DatabaseSync): CatalogEntry[] {
	const connected = connectedProviders(db);
	const entries: CatalogEntry[] = [];
	for (const entry of SUBSCRIPTION_ENTRIES) {
		if (signInFlow(entry.id) === null) continue;
		if (!connected.has(entry.id)) entries.push(entry);
	}
	for (const entry of API_KEY_ENTRIES) {
		if (!connected.has(entry.id)) entries.push(entry);
	}
	entries.push(CUSTOM_ENTRY);
	return entries;
}

function storedApiKeys(db: DatabaseSync, secrets: SecretBox, provider: string): Set<string> {
	const keys = new Set<string>();
	for (const account of listAccountsByProvider(db, provider)) {
		try {
			const data: unknown = JSON.parse(secrets.open(account.secret));
			if (isRecord(data) && data.kind === "api-key" && typeof data.key === "string") {
				keys.add(data.key);
			}
		} catch {
			// unreadable credential cannot collide on key material
		}
	}
	return keys;
}

// One account per unique key; identical keys inside the batch and keys already
// stored for the provider are skipped.
function addKeyAccounts(
	deps: { db: DatabaseSync; secrets: SecretBox; now: number },
	provider: string,
	keys: readonly string[],
	label: string | undefined,
): { added: Account[]; skipped: number } {
	const seen = storedApiKeys(deps.db, deps.secrets, provider);
	const added: Account[] = [];
	let skipped = 0;
	for (const raw of keys) {
		const key = raw.trim();
		if (key === "" || seen.has(key)) {
			skipped += 1;
			continue;
		}
		seen.add(key);
		const name = label ?? `key …${key.slice(-4)}`;
		const credential = JSON.stringify({ kind: "api-key", key });
		added.push(
			upsertAccount(
				deps.db,
				createAccount({
					id: uniqueAccountId(deps.db, provider, name),
					provider,
					label: name,
					priority: 1,
					secret: deps.secrets.seal(credential),
				}),
				deps.now,
			),
		);
	}
	return { added, skipped };
}

function accountSummaries(accounts: readonly Account[]) {
	return accounts.map((account) => ({ id: account.id, label: account.label }));
}

// Creates the provider row from the catalog entry when missing, filling in
// baseUrl/defaultProtocol only when the row has none.
function ensureCatalogProvider(
	db: DatabaseSync,
	entry: CatalogEntry,
	now: number,
): void {
	const record = getProvider(db, entry.id) ?? upsertProvider(db, { id: entry.id, label: entry.name, enabled: true }, now);
	const config = effectiveProviderConfig(db, record);
	if (entry.baseUrl !== undefined && config.baseUrl === null) {
		updateProviderConfig(
			db,
			entry.id,
			{ baseUrl: entry.baseUrl, defaultProtocol: config.defaultProtocol ?? entry.protocol ?? null },
			now,
		);
	}
}

function parseKeysBody(body: Record<string, unknown>): { keys: string[]; label: string | undefined } | string {
	const raw = body.keys;
	if (!Array.isArray(raw)) return "keys must be an array of strings";
	if (raw.length > MAX_KEYS) return `keys is limited to ${MAX_KEYS} entries`;
	const keys: string[] = [];
	for (const value of raw) {
		if (typeof value !== "string") return "every key must be a string";
		if (value.length > 4096) return "key is too long";
		keys.push(value);
	}
	const label = body.label;
	if (label !== undefined && (typeof label !== "string" || label.trim() === "" || label.length > 200)) {
		return "label must be a non-empty string of at most 200 characters";
	}
	return { keys, label: typeof label === "string" ? label.trim() : undefined };
}

function isPrivateHostname(hostname: string): boolean {
	const host = hostname.toLowerCase();
	if (host === "localhost" || host === "::1" || host === "[::1]") return true;
	if (host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return true;
	const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
	if (ipv4 !== null) {
		const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
		if (a === 10 || a === 127 || a === 0) return true;
		if (a === 169 && b === 254) return true;
		if (a === 172 && b >= 16 && b <= 31) return true;
		if (a === 192 && b === 168) return true;
		if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
		return false;
	}
	// IPv6 unique-local (fc00::/7) and link-local (fe80::/10)
	return host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80");
}

function parseCustomBaseUrl(value: unknown): string | null | undefined {
	if (typeof value !== "string" || value.trim() === "") return undefined;
	let url: URL;
	try {
		url = new URL(value.trim());
	} catch {
		return undefined;
	}
	if (url.protocol === "https:") return url.toString().replace(/\/+$/, "");
	if (url.protocol === "http:" && isPrivateHostname(url.hostname)) {
		return url.toString().replace(/\/+$/, "");
	}
	return undefined;
}

export function catalogRoutes(deps: CatalogRoutesDeps) {
	const now = deps.now ?? (() => Date.now());
	return async function routes(app: FastifyInstance): Promise<void> {
		app.get("/api/providers/catalog", async () => ({
			entries: catalogEntries(deps.db),
		}));

		app.post<{ Params: { id: string } }>("/api/providers/catalog/:id/keys", async (request, reply) => {
			const entry = API_KEY_ENTRIES.find((candidate) => candidate.id === request.params.id);
			if (entry === undefined) {
				return sendError(reply, 404, `unknown catalog provider: ${request.params.id}`);
			}
			const body = isRecord(request.body) ? request.body : null;
			if (body === null) return sendError(reply, 400, "body must be a JSON object");
			const parsed = parseKeysBody(body);
			if (typeof parsed === "string") return sendError(reply, 400, parsed);
			ensureCatalogProvider(deps.db, entry, now());
			const { added, skipped } = addKeyAccounts(
				{ db: deps.db, secrets: deps.secrets, now: now() },
				entry.id,
				parsed.keys,
				parsed.label,
			);
			return reply.code(201).send({
				provider: entry.id,
				added: added.length,
				skipped,
				accounts: accountSummaries(added),
			});
		});

		app.post("/api/providers/custom", async (request: FastifyRequest, reply: FastifyReply) => {
			const body = isRecord(request.body) ? request.body : null;
			if (body === null) return sendError(reply, 400, "body must be a JSON object");
			const allowed = new Set(["id", "name", "baseUrl", "base_url", "protocol", "keys", "label"]);
			for (const key of Object.keys(body)) {
				if (!allowed.has(key)) return sendError(reply, 400, `unknown field "${key}"`);
			}
			const id = typeof body.id === "string" ? body.id.trim() : "";
			if (!PROVIDER_ID_PATTERN.test(id)) return sendError(reply, 400, "id must be a lowercase slug (a-z, 0-9, -)");
			if (getProvider(deps.db, id) !== null) return sendError(reply, 400, `provider "${id}" already exists`);
			const name = body.name;
			if (typeof name !== "string" || name.trim() === "" || name.length > 200) {
				return sendError(reply, 400, "name must be a non-empty string of at most 200 characters");
			}
			const baseUrl = parseCustomBaseUrl(body.baseUrl ?? body.base_url);
			if (baseUrl === undefined) {
				return sendError(reply, 400, "baseUrl must be an https URL (http is allowed only for localhost/private addresses)");
			}
			const protocol = body.protocol;
			if (typeof protocol !== "string" || !KNOWN_PROTOCOLS.has(protocol)) {
				return sendError(reply, 400, "protocol must be one of openai-chat, openai-responses, anthropic, gemini");
			}
			const parsed = parseKeysBody({ keys: body.keys ?? [], label: body.label });
			if (typeof parsed === "string") return sendError(reply, 400, parsed);

			upsertProvider(deps.db, { id, label: name.trim(), enabled: true }, now());
			updateProviderConfig(deps.db, id, { baseUrl, defaultProtocol: protocol as Protocol }, now());
			const { added, skipped } = addKeyAccounts(
				{ db: deps.db, secrets: deps.secrets, now: now() },
				id,
				parsed.keys,
				parsed.label,
			);
			return reply.code(201).send({
				provider: { id, name: name.trim(), baseUrl, protocol },
				added: added.length,
				skipped,
				accounts: accountSummaries(added),
			});
		});
	};
}
