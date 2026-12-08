import type { FastifyInstance } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import type { SecretBox } from "../storage/secrets.ts";
import { getSetting, putSetting } from "../storage/settings.ts";
import { isRecord } from "../pipeline/prepare.ts";
import type { EgressRoutes } from "../net/egress.ts";
import type { MihomoSupervisor } from "../net/mihomo.ts";
import type { NodesView } from "../net/mihomo-status.ts";
import { NVIDIA_PROVIDER_ID } from "../providers/nvidia.ts";

const KEY = "egress.network";
const DIRECT_ROUTES: EgressRoutes = new Map();
const NVIDIA_NODES: EgressRoutes = new Map([[NVIDIA_PROVIDER_ID, { kind: "nodes" }]]);
const EMPTY_VIEW: NodesView = { current: null, nodes: [], updatedAt: null };

type StoredSettings = { subscription: string | null; filter: string; excludeFilter: string; nvidia: boolean };
type NetworkPatch = Partial<Omit<StoredSettings, "subscription"> & { subscriptionUrl: string | null }>;
export type EgressSettings = {
	routes(): EgressRoutes;
	apply(): Promise<void>;
	view(): Omit<StoredSettings, "subscription"> & { subscriptionHost: string | null };
	update(patch: NetworkPatch): Promise<void>;
};
const DEFAULTS: StoredSettings = { subscription: null, filter: "🇺🇸", excludeFilter: "", nvidia: false };

function parsePatch(body: unknown): NetworkPatch | string {
	if (!isRecord(body)) return "body must be a JSON object";
	const patch: NetworkPatch = {};
	for (const [key, value] of Object.entries(body)) {
		switch (key) {
			case "subscriptionUrl": {
				if (value === null) { patch.subscriptionUrl = null; break; }
				const url = typeof value === "string" && value.length <= 8_192 ? URL.parse(value.trim()) : null;
				if (url === null || url.protocol !== "https:" || url.username || url.password || url.hash) {
					return "Subscription must be an HTTPS URL with no user info or fragment.";
				}
				patch.subscriptionUrl = url.href;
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
	const apply = () => supervisor.apply(subscriptionUrl === null ? null : {
		subscriptionUrl,
		filter: settings.filter,
		excludeFilter: settings.excludeFilter,
	});
	return {
		routes: () => settings.nvidia ? NVIDIA_NODES : DIRECT_ROUTES,
		apply,
		view: () => ({
			subscriptionHost: subscriptionUrl === null ? null : new URL(subscriptionUrl).hostname,
			filter: settings.filter,
			excludeFilter: settings.excludeFilter,
			nvidia: settings.nvidia,
		}),
		async update({ subscriptionUrl: supplied, ...fields }: NetworkPatch) {
			const nextUrl = supplied === undefined ? subscriptionUrl : supplied;
			const next = { ...settings, ...fields };
			const changedUrl = nextUrl !== subscriptionUrl;
			if (!changedUrl && next.filter === settings.filter && next.excludeFilter === settings.excludeFilter && next.nvidia === settings.nvidia) {
				if (supplied === null || (supplied !== undefined && supervisor.state().status === "failed")) await apply();
				return;
			}
			if (changedUrl) next.subscription = nextUrl === null ? null : secrets.seal(nextUrl);
			const reload = supplied === null || changedUrl || (nextUrl !== null && (next.filter !== settings.filter || next.excludeFilter !== settings.excludeFilter));
			putSetting(db, KEY, next);
			settings = next;
			subscriptionUrl = nextUrl;
			if (reload) await apply();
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
		app.patch("/api/egress", { bodyLimit: 16_384 }, async (request, reply) => {
			const patch = parsePatch(request.body);
			if (typeof patch === "string") return reply.code(400).send({ error: { code: "INVALID_REQUEST", message: patch } });
			await settings.update(patch);
			const state = supervisor.state();
			if (patch.subscriptionUrl === null && settings.view().subscriptionHost === null && state.status === "failed") {
				return reply.code(500).send({ error: { code: "EGRESS_CLEANUP_FAILED", message: state.error } });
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
