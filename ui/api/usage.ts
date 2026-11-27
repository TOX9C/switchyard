import { get, qs } from "./http.ts";
import type { UsageRange, UsageReport } from "./types.ts";

export function getUsage(range: UsageRange, signal?: AbortSignal): Promise<UsageReport> {
	return get<UsageReport>(`/api/usage${qs({ range })}`, signal);
}
