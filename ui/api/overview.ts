import { get } from "./http.ts";
import type { OverviewResponse } from "./types.ts";

export function getOverview(signal?: AbortSignal): Promise<OverviewResponse> {
	return get<OverviewResponse>("/api/overview", signal);
}
