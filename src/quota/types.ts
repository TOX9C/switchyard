export type QuotaWindow = {
	scope: string; // a model id, or "*" for windows that cover every model
	label: string; // e.g. the model id, "5-hour", "7-day", "Weekly"
	fractionLeft: number; // 0..1, clamped
	resetAt: number | null; // epoch ms
	// "limit" = an account- or group-wide limit (weekly, session, 5-hour);
	// "model" = one model's own quota. Absent on older snapshots.
	kind?: "limit" | "model";
	// Display group, e.g. "Gemini Models" or "Claude and GPT models".
	group?: string;
};

export type QuotaSnapshot = {
	connectionKey: string; // connectionKey(providerId, connectionId)
	fetchedAt: number;
	windows: QuotaWindow[];
	error: string | null; // sanitized message when the last fetch failed
};

export type AccountHealth = { reason: string; at: number; dismissed: boolean };
