import type { FastifyInstance } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import type { SecretBox } from "../storage/secrets.ts";
import { getSetting, putSetting } from "../storage/settings.ts";
import {
	deleteProviderEgress,
	loadAllProviderEgressRoutes,
	NETWORK_EGRESS_KEY,
	routeToView,
	saveProviderEgress,
	type ProviderEgressPatch,
	type ProviderEgressView,
} from "../storage/egress.ts";
import { isRecord } from "../pipeline/prepare.ts";
import { DIRECT, type EgressRoute, type EgressRoutes } from "../net/egress.ts";
import type { MihomoSupervisor } from "../net/mihomo.ts";
import type { NodesView } from "../net/mihomo-status.ts";
import { NVIDIA_PROVIDER_ID } from "../providers/nvidia.ts";

const KEY = NETWORK_EGRESS_KEY;
const EMPTY_VIEW: NodesView = { current: null, nodes: [], updatedAt: null };

type StoredSettings = { subscription: string | null; secondarySubscription?: string | null; filter: string; excludeFilter: string; nvidia: boolean };
type NetworkPatch = Partial<Pick<StoredSettings, "filter" | "excludeFilter" | "nvidia"> & {
	subscriptionUrl: string | null;
	secondarySubscriptionUrl: string | null;
}>;
export type EgressSettings = {
	routes(): EgressRoutes;
	apply(): Promise<boolean>;
	view(): Pick<StoredSettings, "filter" | "excludeFilter" | "nvidia"> & { subscriptionHost: string | null; secondarySubscriptionHost: string | null };
	update(patch: NetworkPatch): Promise<boolean>;
	providerView(provider: string): ProviderEgressView;
	setProvider(provider: string, patch: ProviderEgressPatch, now?: number): ProviderEgressView | string;
	deleteProvider(provider: string): void;
};
const DEFAULTS: StoredSettings = { subscription: null, filter: "🇺🇸", excludeFilter: "", nvidia: false };

function parsePatch(body: unknown): NetworkPatch | string {
	if (!isRecord(body)) return "body must be a JSON object";
	const patch: NetworkPatch = {};
	for (const [key, value] of Object.entries(body)) {
		switch (key) {
			case "subscriptionUrl":
			case "secondarySubscriptionUrl": {
				if (value === null) { patch[key] = null; break; }
				const url = typeof value === "string" && value.length <= 8_192 ? URL.parse(value.trim()) : null;
				if (url === null || url.protocol !== "https:" || url.username || url.password || url.hash) {
					return "Subscription must be an HTTPS URL with no user info or fragment.";
				}
				patch[key] = url.href;
				break;
			}
			case "filter":
			case "excludeFilter":
				if (typeof value !== "string" || value.length > 512) return `${key} must be at most 512 characters.`;
				if (value.includes("`")) return `${key} must be a single regular expression; use | for alternatives.`;
				try { new RegExp(value); } catch { return `${key} must be a valid regular expression.`; }
				patch[key] = value;
				break;
			case "nvidia":
				if (typeof value !== "boolean") return "nvidia must be a boolean.";
				patch.nvidia = value;
				break;
			default:
				return "Unknown Network setting.";
		}
	}
	return patch;
}

export function createEgressSettings(deps: { db: DatabaseSync; secrets: SecretBox; supervisor: MihomoSupervisor }): EgressSettings {
	const { db, secrets, supervisor } = deps;
	let settings = getSetting<StoredSettings>(db, KEY) ?? DEFAULTS;
	let subscriptionUrl = settings.subscription === null ? null : secrets.open(settings.subscription);
	let secondaryUrl = settings.secondarySubscription == null ? null : secrets.open(settings.secondarySubscription);
	const routes: Map<string, EgressRoute> = loadAllProviderEgressRoutes(db, secrets);
	const apply = () => supervisor.apply(subscriptionUrl === null && secondaryUrl === null ? null : {
		subscriptionUrl,
		secondarySubscriptionUrl: secondaryUrl,
		filter: settings.filter,
		excludeFilter: settings.excludeFilter,
	});
	return {
		routes: () => routes,
		apply,
		view: () => ({
			subscriptionHost: subscriptionUrl === null ? null : new URL(subscriptionUrl).hostname,
			secondarySubscriptionHost: secondaryUrl === null ? null : new URL(secondaryUrl).hostname,
			filter: settings.filter,
			excludeFilter: settings.excludeFilter,
			nvidia: (routes.get(NVIDIA_PROVIDER_ID) ?? DIRECT).kind === "nodes",
		}),
		providerView(provider) {
			return routeToView(routes.get(provider) ?? DIRECT);
		},
		setProvider(provider, patch, now = Date.now()) {
			const resolved = saveProviderEgress(db, secrets, provider, patch, now);
			if (typeof resolved === "string") return resolved;
			if (resolved.kind === "direct") routes.delete(provider);
			else routes.set(provider, resolved);
			if (provider === NVIDIA_PROVIDER_ID) {
				settings = { ...settings, nvidia: resolved.kind === "nodes" };
			}
			return routeToView(resolved);
		},
		deleteProvider(provider) {
			deleteProviderEgress(db, provider);
			routes.delete(provider);
			if (provider === NVIDIA_PROVIDER_ID) {
				settings = { ...settings, nvidia: false };
			}
		},
		async update({ subscriptionUrl: supplied, secondarySubscriptionUrl: suppliedSecondary, ...fields }: NetworkPatch) {
			const nextUrl = supplied === undefined ? subscriptionUrl : supplied;
			const nextSecondary = suppliedSecondary === undefined ? secondaryUrl : suppliedSecondary;
			const currentNvidiaNodes = (routes.get(NVIDIA_PROVIDER_ID) ?? DIRECT).kind === "nodes";
			const next = { ...settings, nvidia: currentNvidiaNodes, ...fields };
			const changedUrl = nextUrl !== subscriptionUrl;
			const changedSecondary = nextSecondary !== secondaryUrl;
			const changedFilters = next.filter !== settings.filter || next.excludeFilter !== settings.excludeFilter;
			const changedNvidia = fields.nvidia !== undefined && fields.nvidia !== currentNvidiaNodes;
			const suppliedUrl = supplied !== undefined || suppliedSecondary !== undefined;
			const clear = supplied === null || suppliedSecondary === null;
			const reload = clear || changedUrl || changedSecondary ||
				(changedFilters && (nextUrl !== null || nextSecondary !== null)) ||
				(suppliedUrl && supervisor.state().status === "failed");
			if (!changedUrl && !changedSecondary && !changedFilters && !changedNvidia) {
				return reload ? apply() : true;
			}
			if (changedUrl) next.subscription = nextUrl === null ? null : secrets.seal(nextUrl);
			if (changedSecondary) next.secondarySubscription = nextSecondary === null ? null : secrets.seal(nextSecondary);
			putSetting(db, KEY, next);
			settings = next;
			subscriptionUrl = nextUrl;
			secondaryUrl = nextSecondary;
			if (changedNvidia) {
				const resolved = saveProviderEgress(
					db,
					secrets,
					NVIDIA_PROVIDER_ID,
					next.nvidia ? { mode: "nodes" } : { mode: "direct" },
				);
				if (typeof resolved !== "string") {
					if (resolved.kind === "direct") routes.delete(NVIDIA_PROVIDER_ID);
					else routes.set(NVIDIA_PROVIDER_ID, resolved);
				}
			}
			return reload ? apply() : true;
		},
	};
}

export function egressRoutes(settings: EgressSettings, supervisor: MihomoSupervisor) {
	async function view(probe = false) {
		let nodes = EMPTY_VIEW;
		let statusError: string | null = null;
		const state = supervisor.state();
		if (state.status === "running") {
			try {
				nodes = await supervisor.readNodes(probe);
			} catch {
				statusError = probe ? "Couldn't complete the node test." : "Couldn't read node status from mihomo.";
				if (probe) nodes = await supervisor.readNodes().catch(() => EMPTY_VIEW);
			}
		}
		const currentState = supervisor.state();
		return {
			...settings.view(),
			state: currentState,
			...(currentState === state ? nodes : EMPTY_VIEW),
			statusError: currentState === state ? statusError : probe ? "mihomo restarted during the node test. Try again." : null,
		};
	}
	let testing = false;
	return async function routes(app: FastifyInstance): Promise<void> {
		app.get("/api/egress", async () => view());
		app.patch("/api/egress", { bodyLimit: 128 * 1024 }, async (request, reply) => {
			const patch = parsePatch(request.body);
			if (typeof patch === "string") return reply.code(400).send({ error: { code: "INVALID_REQUEST", message: patch } });
			const applied = await settings.update(patch);
			if (!applied && (patch.subscriptionUrl === null || patch.secondarySubscriptionUrl === null)) {
				return reply.code(500).send({ error: { code: "EGRESS_CLEANUP_FAILED", message: "Cannot update the private mihomo config directory." } });
			}
			return view();
		});
		app.post("/api/egress/test", async (_request, reply) => {
			if (supervisor.state().status !== "running") {
				return reply.code(503).send({ error: { code: "EGRESS_UNAVAILABLE", message: "mihomo is not running." } });
			}
			if (testing) return reply.code(409).send({ error: { code: "TEST_IN_PROGRESS", message: "A node test is already running." } });
			testing = true;
			try { return await view(true); } finally { testing = false; }
		});
	};
}
