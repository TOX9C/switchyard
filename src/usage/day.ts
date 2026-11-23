const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(tz: string): Intl.DateTimeFormat {
	let fmt = formatters.get(tz);
	if (!fmt) {
		fmt = new Intl.DateTimeFormat("en-CA", {
			timeZone: tz,
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
		});
		formatters.set(tz, fmt);
	}
	return fmt;
}

export function localDay(epochMs: number, tz: string): string {
	return formatter(tz).format(epochMs);
}
