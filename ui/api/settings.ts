import { get, patch } from "./http.ts";
import type { SettingsResponse } from "./types.ts";

export function getSettings(signal?: AbortSignal): Promise<SettingsResponse> {
	return get<SettingsResponse>("/api/settings", signal);
}

export function patchSettings(values: Record<string, unknown>): Promise<SettingsResponse> {
	return patch<SettingsResponse>("/api/settings", values);
}
