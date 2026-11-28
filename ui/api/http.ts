export class ApiError extends Error {
	readonly status: number;
	readonly code: string;
	constructor(status: number, code: string, message: string) {
		super(message);
		this.status = status;
		this.code = code;
	}
}

export type ApiInit = {
	method?: string;
	body?: unknown;
	signal?: AbortSignal;
};

export async function api<T>(path: string, init: ApiInit = {}): Promise<T> {
	const res = await fetch(path, {
		method: init.method ?? "GET",
		headers: init.body === undefined ? undefined : { "content-type": "application/json" },
		body: init.body === undefined ? undefined : JSON.stringify(init.body),
		signal: init.signal,
	});
	const text = await res.text();
	let data: unknown = null;
	try {
		data = text === "" ? null : JSON.parse(text);
	} catch {
		data = null;
	}
	if (!res.ok) {
		const err = isRecord(data) && isRecord(data.error) ? data.error : null;
		const plain = isRecord(data) && typeof data.error === "string" ? data.error : null;
		throw new ApiError(
			res.status,
			typeof err?.code === "string" ? err.code : `HTTP_${res.status}`,
			typeof err?.message === "string" ? err.message : plain ?? (text.slice(0, 200) || res.statusText),
		);
	}
	return data as T;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function get<T>(path: string, signal?: AbortSignal): Promise<T> {
	return api<T>(path, { signal });
}

export function post<T>(path: string, body?: unknown): Promise<T> {
	return api<T>(path, { method: "POST", body });
}

export function patch<T>(path: string, body?: unknown): Promise<T> {
	return api<T>(path, { method: "PATCH", body });
}

export function del<T>(path: string): Promise<T> {
	return api<T>(path, { method: "DELETE" });
}

export function qs(params: Record<string, string | number | boolean | null | undefined>): string {
	const parts: string[] = [];
	for (const [key, value] of Object.entries(params)) {
		if (value === undefined || value === null || value === "") continue;
		parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
	}
	return parts.length === 0 ? "" : `?${parts.join("&")}`;
}
