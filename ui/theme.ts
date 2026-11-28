// Appearance: follow the system, or force light or dark. "system" leaves
// <html> without data-theme so tokens.css follows prefers-color-scheme.
// ui/theme-boot.ts runs applyTheme before first paint; the app keeps it in
// sync from there.

export type ThemePref = "system" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";

export const THEME_PREFS: readonly ThemePref[] = ["system", "light", "dark"];

const KEY = "switchyard.theme";

// Window colour per theme, matching --canvas in tokens.css.
const CANVAS: Record<ResolvedTheme, string> = { light: "#eceef3", dark: "#0a0b0e" };

function isThemePref(v: unknown): v is ThemePref {
	return v === "system" || v === "light" || v === "dark";
}

export function readThemePref(): ThemePref {
	try {
		const v = localStorage.getItem(KEY);
		return isThemePref(v) ? v : "system";
	} catch {
		return "system";
	}
}

export function writeThemePref(pref: ThemePref): void {
	try {
		if (pref === "system") localStorage.removeItem(KEY);
		else localStorage.setItem(KEY, pref);
	} catch {
		// Storage blocked (private mode): the choice lasts for this page only.
	}
}

// One live preference shared by the sidebar button and Settings.
const listeners = new Set<(pref: ThemePref) => void>();

export function setThemePref(pref: ThemePref): void {
	applyTheme(pref);
	writeThemePref(pref);
	for (const fn of listeners) fn(pref);
}

export function onThemePref(fn: (pref: ThemePref) => void): () => void {
	listeners.add(fn);
	return () => listeners.delete(fn);
}

export function nextThemePref(pref: ThemePref): ThemePref {
	return THEME_PREFS[(THEME_PREFS.indexOf(pref) + 1) % THEME_PREFS.length] ?? "system";
}

export function systemTheme(): ResolvedTheme {
	return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

export function resolveTheme(pref: ThemePref): ResolvedTheme {
	return pref === "system" ? systemTheme() : pref;
}

// index.html ships one theme-color meta per scheme; a forced theme points
// both at its own colour so the browser chrome matches the page.
export function applyTheme(pref: ThemePref): void {
	const html = document.documentElement;
	if (pref === "system") html.removeAttribute("data-theme");
	else html.setAttribute("data-theme", pref);
	for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) {
		const scheme: ResolvedTheme = meta.media.includes("dark") ? "dark" : "light";
		meta.content = CANVAS[pref === "system" ? scheme : pref];
	}
}
