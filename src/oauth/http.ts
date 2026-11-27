// Shared HTTP plumbing for the OAuth modules. Functions take an explicit
// fetch so tests can stub the network; production callers pass global fetch.

export type OAuthFetch = (
	url: string,
	init: {
		method: string;
		headers: Record<string, string>;
		body?: string;
		signal?: AbortSignal;
	},
) => Promise<Response>;

export const defaultOAuthFetch: OAuthFetch = (url, init) =>
	fetch(url, { method: init.method, headers: init.headers, body: init.body, signal: init.signal });

// Thrown by token-endpoint calls. `oauthError` carries the OAuth `error`
// field (e.g. "invalid_grant") when the endpoint returned one.
export class OAuthTokenError extends Error {
	readonly status: number;
	readonly oauthError: string | null;

	constructor(status: number, oauthError: string | null, message: string) {
		super(message);
		this.name = "OAuthTokenError";
		this.status = status;
		this.oauthError = oauthError;
	}
}

async function errorDetail(res: Response): Promise<{ oauthError: string | null; detail: string }> {
	try {
		const text = await res.text();
		let oauthError: string | null = null;
		try {
			const parsed = JSON.parse(text) as { error?: unknown; error_description?: unknown };
			if (typeof parsed.error === "string") oauthError = parsed.error;
			const desc = typeof parsed.error_description === "string" ? parsed.error_description : "";
			return { oauthError, detail: desc === "" ? text.slice(0, 300) : desc };
		} catch {
			return { oauthError, detail: text.slice(0, 300) };
		}
	} catch {
		return { oauthError: null, detail: "" };
	}
}

export async function postForm(
	fetchImpl: OAuthFetch,
	url: string,
	fields: Record<string, string>,
	headers: Record<string, string> = {},
): Promise<Record<string, unknown>> {
	const res = await fetchImpl(url, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
		body: new URLSearchParams(fields).toString(),
	});
	if (!res.ok) {
		const { oauthError, detail } = await errorDetail(res);
		throw new OAuthTokenError(res.status, oauthError, `token request failed (HTTP ${res.status})${detail === "" ? "" : `: ${detail}`}`);
	}
	return (await res.json()) as Record<string, unknown>;
}

async function readJsonOrThrow(
	res: Response,
	what: string,
): Promise<Record<string, unknown>> {
	if (!res.ok) {
		const { oauthError, detail } = await errorDetail(res);
		throw new OAuthTokenError(res.status, oauthError, `${what} failed (HTTP ${res.status})${detail === "" ? "" : `: ${detail}`}`);
	}
	return (await res.json()) as Record<string, unknown>;
}

export async function postJson(
	fetchImpl: OAuthFetch,
	url: string,
	headers: Record<string, string>,
	body: unknown,
	signal?: AbortSignal,
): Promise<Record<string, unknown>> {
	const res = await fetchImpl(url, {
		method: "POST",
		headers: { "content-type": "application/json", ...headers },
		body: JSON.stringify(body),
		signal,
	});
	return readJsonOrThrow(res, "request");
}

export async function getJson(
	fetchImpl: OAuthFetch,
	url: string,
	headers: Record<string, string>,
	signal?: AbortSignal,
): Promise<Record<string, unknown>> {
	const res = await fetchImpl(url, { method: "GET", headers, signal });
	return readJsonOrThrow(res, "request");
}

// Google/Anthropic issue one-hour access tokens; used when expires_in is absent.
export const DEFAULT_EXPIRES_IN_S = 3600;

export type OAuthTokenResponse = {
	accessToken: string;
	refreshToken: string | null;
	expiresIn: number;
};

export function parseTokenResponse(data: Record<string, unknown>, what: string): OAuthTokenResponse {
	const accessToken = data.access_token;
	if (typeof accessToken !== "string" || accessToken === "") {
		throw new OAuthTokenError(502, null, `token ${what} returned no access token`);
	}
	const refreshToken = data.refresh_token;
	const expiresIn = data.expires_in;
	return {
		accessToken,
		refreshToken: typeof refreshToken === "string" && refreshToken !== "" ? refreshToken : null,
		expiresIn: typeof expiresIn === "number" && expiresIn > 0 ? expiresIn : DEFAULT_EXPIRES_IN_S,
	};
}
