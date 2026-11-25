import type { FastifyInstance } from "fastify";
import { markHealthy } from "../accounts/health.ts";
import { parseAppSettingsPatch, readAppSettings, writeAppSettings } from "../settings/app.ts";
import { connectionKey } from "../storage/repo.ts";
import type { ServerDeps } from "./v1.ts";
import { sendError } from "./validate.ts";

export function registerSettingsApi(app: FastifyInstance, deps: ServerDeps): void {
	app.get("/api/settings", async () => readAppSettings(deps.repo));

	app.put("/api/settings", async (request, reply) => {
		const patch = parseAppSettingsPatch(request.body);
		if (!patch.ok) return sendError(reply, 400, "INVALID_REQUEST", patch.error);
		const next = writeAppSettings(deps.repo, patch.value);
		// Turning auto-disable off puts every turned-off account back in use.
		if (patch.value.autoDisableAccounts === false) {
			for (const p of deps.repo.listProviders()) {
				for (const c of deps.repo.listConnections(p.id)) markHealthy(deps.repo, connectionKey(p.id, c.id));
			}
		}
		return next;
	});
}
