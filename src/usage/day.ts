// Ported from switchyard main:src/usage/day.ts (localDay/localHour).
// timeZone undefined means the process timezone.

const dayFormatters = new Map<string, Intl.DateTimeFormat>();
const hourFormatters = new Map<string, Intl.DateTimeFormat>();

function dayFormatter(tz: string | undefined): Intl.DateTimeFormat {
	const key = tz ?? "";
	let fmt = dayFormatters.get(key);
	if (!fmt) {
		fmt = new Intl.DateTimeFormat("en-CA", {
			timeZone: tz,
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
		});
		dayFormatters.set(key, fmt);
	}
	return fmt;
}

function hourFormatter(tz: string | undefined): Intl.DateTimeFormat {
	const key = tz ?? "";
	let fmt = hourFormatters.get(key);
	if (!fmt) {
		fmt = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", hourCycle: "h23" });
		hourFormatters.set(key, fmt);
	}
	return fmt;
}

export function localDay(epochMs: number, timeZone?: string): string {
	return dayFormatter(timeZone).format(epochMs);
}

export function localHour(epochMs: number, timeZone?: string): number {
	return Number(hourFormatter(timeZone).format(epochMs)) % 24;
}
