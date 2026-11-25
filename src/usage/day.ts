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

const hourFormatters = new Map<string, Intl.DateTimeFormat>();

// Local hour of day (0..23) in the given time zone.
export function localHour(epochMs: number, tz: string): number {
	let fmt = hourFormatters.get(tz);
	if (!fmt) {
		fmt = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", hourCycle: "h23" });
		hourFormatters.set(tz, fmt);
	}
	return Number(fmt.format(epochMs)) % 24;
}
