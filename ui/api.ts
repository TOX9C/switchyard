export class ApiError extends Error {
	readonly status: number;
	readonly code: string;
	constructor(status: number, code: string, message: string) {
		super(message);
		this.status = status;
		this.code = code;
	}
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
	// Only declare JSON when a body is sent; Fastify rejects an empty JSON body.
	const headers: HeadersInit =
		init?.body === undefined ? { ...init?.headers } : { "content-type": "application/json", ...init?.headers };
	const res = await fetch(path, { ...init, headers });
	const text = await res.text();
	let body: unknown = null;
	if (text !== "") {
		try {
			body = JSON.parse(text);
		} catch {
			body = null;
		}
	}
	if (!res.ok) {
		const e =
			typeof body === "object" && body !== null && "error" in body
				? (body as { error?: { code?: string; message?: string } }).error
				: undefined;
		throw new ApiError(
			res.status,
			e?.code ?? "HTTP_" + res.status,
			e?.message ?? `request failed (${res.status})`,
		);
	}
	return body as T;
}

export function apiGet<T>(path: string): Promise<T> {
	return api<T>(path);
}

export function apiSend<T>(method: string, path: string, body?: unknown): Promise<T> {
	return api<T>(path, {
		method,
		body: body === undefined ? undefined : JSON.stringify(body),
	});
}
