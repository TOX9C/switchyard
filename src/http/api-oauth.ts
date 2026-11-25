import type { FastifyInstance, FastifyReply } from "fastify";
import { DirectError } from "../domain/errors.ts";
import type { OAuthProviderId, OAuthService } from "../oauth/service.ts";
import type { ServerDeps } from "./v1.ts";

const OAUTH_PROVIDERS = new Set<string>(["claude-code", "antigravity"]);

function sendError(reply: FastifyReply, err: unknown): FastifyReply {
	if (err instanceof DirectError) {
		return reply.code(err.status).send({ error: { code: err.code, message: err.message } });
	}
	return reply.code(500).send({ error: { code: "INTERNAL", message: "internal error" } });
}

function unavailable(reply: FastifyReply): FastifyReply {
	return reply
		.code(503)
		.send({ error: { code: "OAUTH_UNAVAILABLE", message: "OAuth is not configured" } });
}

function bodyField(body: unknown, field: string): string {
	const v =
		typeof body === "object" && body !== null && !Array.isArray(body)
			? (body as Record<string, unknown>)[field]
			: undefined;
	if (typeof v !== "string" || v === "") {
		throw new DirectError(400, "INVALID_REQUEST", `Body must contain a non-empty string "${field}"`);
	}
	return v;
}

export function registerOAuthApi(app: FastifyInstance, deps: ServerDeps): void {
	const service = (): OAuthService | null => deps.oauth ?? null;

	app.post("/api/oauth/:provider/begin", async (request, reply) => {
		const oauth = service();
		if (oauth === null) return unavailable(reply);
		try {
			const { provider } = request.params as { provider: string };
			if (!OAUTH_PROVIDERS.has(provider)) {
				throw new DirectError(
					400,
					"INVALID_REQUEST",
					`Unknown OAuth provider "${provider}"`,
				);
			}
			const connectionId = bodyField(request.body, "connectionId");
			return reply.send(
				oauth.beginLogin(provider as OAuthProviderId, connectionId),
			);
		} catch (e) {
			return sendError(reply, e);
		}
	});

	app.post("/api/oauth/complete", async (request, reply) => {
		const oauth = service();
		if (oauth === null) return unavailable(reply);
		try {
			const state = bodyField(request.body, "state");
			const callback = bodyField(request.body, "callback");
			const result = await oauth.completeLogin(state, callback);
			// Verify the fresh sign-in right away; a failed check must not
			// change the login response.
			if (deps.accountChecker !== undefined) {
				try {
					await deps.accountChecker.check(result.providerId, result.connectionId);
				} catch {
					// Health check failures never fail the login.
				}
			}
			return reply.send(result);
		} catch (e) {
			return sendError(reply, e);
		}
	});
}
