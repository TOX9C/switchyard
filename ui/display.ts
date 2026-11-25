import { useEffect, useState } from "preact/hooks";
import { formatTokens } from "./format.ts";

// Per-browser display preferences. They only change how this browser shows
// data, so they live in localStorage (wrapped: storage can be unavailable).
export type DisplayPrefs = { maskEmails: boolean; compactNumbers: boolean };

const KEY = "direct.display";
const EVENT = "direct-display";
export const DEFAULT_DISPLAY: DisplayPrefs = { maskEmails: false, compactNumbers: true };

export function readDisplay(): DisplayPrefs {
	try {
		const raw = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Partial<DisplayPrefs>;
		return {
			maskEmails: typeof raw.maskEmails === "boolean" ? raw.maskEmails : DEFAULT_DISPLAY.maskEmails,
			compactNumbers:
				typeof raw.compactNumbers === "boolean" ? raw.compactNumbers : DEFAULT_DISPLAY.compactNumbers,
		};
	} catch {
		return DEFAULT_DISPLAY;
	}
}

export function writeDisplay(next: DisplayPrefs): void {
	try {
		localStorage.setItem(KEY, JSON.stringify(next));
	} catch {
		// Storage blocked: the change still applies for this page view.
	}
	dispatchEvent(new CustomEvent(EVENT, { detail: next }));
}

export function useDisplay(): DisplayPrefs {
	const [prefs, setPrefs] = useState<DisplayPrefs>(readDisplay);
	useEffect(() => {
		const on = (e: Event) => setPrefs((e as CustomEvent<DisplayPrefs>).detail ?? readDisplay());
		addEventListener(EVENT, on);
		return () => removeEventListener(EVENT, on);
	}, []);
	return prefs;
}

// "someone.long@gmail.com" -> "so**********@*****.com"
export function maskEmail(s: string): string {
	const at = s.indexOf("@");
	if (at <= 0) return s;
	const local = s.slice(0, at);
	const domain = s.slice(at + 1);
	const dot = domain.lastIndexOf(".");
	if (dot <= 0) return s;
	const keep = local.slice(0, Math.min(2, local.length));
	return `${keep}${"*".repeat(Math.max(0, local.length - keep.length))}@${"*".repeat(dot)}${domain.slice(dot)}`;
}

export function shownLabel(label: string, prefs: DisplayPrefs): string {
	return prefs.maskEmails ? maskEmail(label) : label;
}

export function formatCount(n: number, compact: boolean): string {
	return compact ? formatTokens(n) : Math.round(n).toLocaleString("en-US");
}
