import { get, qs } from "./http.ts";
import type { UsageDir, UsageRange, UsageReport, UsageSort } from "./types.ts";

export function getUsage(
	range: UsageRange,
	signal?: AbortSignal,
	opts?: { sort?: UsageSort; dir?: UsageDir },
): Promise<UsageReport> {
	return get<UsageReport>(`/api/usage${qs({ range, sort: opts?.sort, dir: opts?.dir })}`, signal);
}
