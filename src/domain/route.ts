import { DirectError } from "./errors.ts";

export type ParsedRoute = {
	providerId: string;
	connectionId: string | null;
	model: string;
};

const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;

export function parseRoute(raw: string): ParsedRoute {
	const slash = raw.indexOf("/");
	if (slash === -1) {
		throw new DirectError(400, "ROUTE_REQUIRED", `Route must be provider[@connection]/model, got "${raw}"`);
	}

	const head = raw.slice(0, slash);
	const model = raw.slice(slash + 1);
	const at = head.indexOf("@");
	const providerId = at === -1 ? head : head.slice(0, at);
	const connectionId = at === -1 ? null : head.slice(at + 1);

	if (!SLUG.test(providerId) || (connectionId !== null && !SLUG.test(connectionId)) || model === "") {
		throw new DirectError(400, "INVALID_ROUTE", `Invalid route "${raw}"`, {
			providerId: SLUG.test(providerId) ? providerId : undefined,
			connectionId: connectionId !== null && SLUG.test(connectionId) ? connectionId : undefined,
			model: model === "" ? undefined : model,
		});
	}

	return { providerId, connectionId, model };
}
