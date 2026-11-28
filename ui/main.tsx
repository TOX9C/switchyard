import { render } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type { ComponentChildren, JSX } from "preact";
import "./css/tokens.css";
import "./css/springs.css";
import "./css/base.css";
import "./css/shell.css";
import "./css/components.css";
import "./css/overlays.css";
import "./css/tables.css";
import "./css/logs.css";
import "./css/screens.css";
import "./css/settings.css";
import "./css/overview.css";
import "./css/picker.css";
import "./css/quotas.css";
import "./css/providers.css";
import "./css/usage.css";
import "./css/responsive.css";
import { Brand, copyText, Icon, IconButton, StatusDot, ToastHost } from "./components.tsx";
import { useSlidingIndicator } from "./components/hooks.ts";
import { OverviewScreen } from "./screens/overview.tsx";
import { ProvidersScreen } from "./screens/providers.tsx";
import { QuotasScreen } from "./screens/quotas.tsx";
import { UsageScreen } from "./screens/usage.tsx";
import { LogsScreen } from "./screens/logs.tsx";
import { SettingsScreen } from "./screens/settings.tsx";
import { get } from "./api/http.ts";
import { listCalls } from "./api/logs.ts";
import { getProviders } from "./api/providers.ts";
import { nextThemePref, onThemePref, readThemePref, setThemePref } from "./theme.ts";
import type { ThemePref } from "./theme.ts";

type Route = "overview" | "logs" | "usage" | "quotas" | "providers" | "settings";

type NavItem = { readonly route: Route; readonly label: string; readonly icon: string; readonly count?: "providers" | "logs" };

// Order is the ⌘1–⌘6 order.
const NAV_GROUPS: readonly { readonly label: string; readonly items: readonly NavItem[] }[] = [
	{
		label: "Monitor",
		items: [
			{ route: "overview", label: "Overview", icon: "overview" },
			{ route: "logs", label: "Logs", icon: "logs", count: "logs" },
			{ route: "usage", label: "Usage", icon: "usage" },
			{ route: "quotas", label: "Quotas", icon: "quota" },
		],
	},
	{
		label: "Manage",
		items: [
			{ route: "providers", label: "Providers", icon: "providers", count: "providers" },
			{ route: "settings", label: "Settings", icon: "settings" },
		],
	},
];

const NAV: readonly NavItem[] = NAV_GROUPS.flatMap((g) => g.items);

const SCREENS: Record<Route, () => JSX.Element> = {
	overview: OverviewScreen,
	logs: LogsScreen,
	usage: UsageScreen,
	quotas: QuotasScreen,
	providers: ProvidersScreen,
	settings: SettingsScreen,
};

const SIDEBAR_KEY = "direct.sidebar";

const THEME_LABEL: Record<ThemePref, string> = { system: "System", light: "Light", dark: "Dark" };
const THEME_ICON: Record<ThemePref, string> = { system: "appearance", light: "sun", dark: "moon" };

function isRoute(v: string): v is Route {
	return v in SCREENS;
}

function routeFromHash(): Route {
	const h = window.location.hash.replace(/^#\/?/, "").split("?")[0] ?? "";
	return isRoute(h) ? h : "overview";
}

function useHashRoute(): Route {
	const [route, setRoute] = useState<Route>(routeFromHash);
	useEffect(() => {
		const onChange = () => setRoute(routeFromHash());
		window.addEventListener("hashchange", onChange);
		return () => window.removeEventListener("hashchange", onChange);
	}, []);
	return route;
}

function readFlag(key: string): boolean {
	try {
		return localStorage.getItem(key) === "1";
	} catch {
		return false;
	}
}

function writeFlag(key: string, on: boolean): void {
	try {
		localStorage.setItem(key, on ? "1" : "0");
	} catch {
		// Storage blocked: the setting lasts for this page only.
	}
}

function compactCount(n: number): string {
	if (n >= 1000) {
		const k = n / 1000;
		return `${k >= 10 ? Math.round(k) : k.toFixed(1).replace(/\.0$/, "")}k`;
	}
	return String(n);
}

function useOnline(): boolean | null {
	const [online, setOnline] = useState<boolean | null>(null);
	useEffect(() => {
		let alive = true;
		const poll = async () => {
			try {
				await get("/health");
				if (alive) setOnline(true);
			} catch {
				if (alive) setOnline(false);
			}
		};
		void poll();
		const t = setInterval(() => void poll(), 30_000);
		return () => {
			alive = false;
			clearInterval(t);
		};
	}, []);
	return online;
}

type NavCounts = { readonly providers: number | null; readonly logs: number | null };

function useNavCounts(): NavCounts {
	const [counts, setCounts] = useState<NavCounts>({ providers: null, logs: null });
	useEffect(() => {
		let alive = true;
		const poll = async () => {
			try {
				const res = await getProviders();
				if (alive) setCounts((c) => ({ ...c, providers: res.providers.length }));
			} catch { /* keep last value */ }
			try {
				const page = await listCalls({ limit: 1 });
				if (alive) setCounts((c) => ({ ...c, logs: page.total }));
			} catch { /* keep last value */ }
		};
		void poll();
		const t = setInterval(() => void poll(), 60_000);
		return () => {
			alive = false;
			clearInterval(t);
		};
	}, []);
	return counts;
}

function useTheme(): [ThemePref, () => void] {
	const [pref, setPref] = useState<ThemePref>(readThemePref);
	useEffect(() => onThemePref(setPref), []);
	// Cycle from the stored value: rapid clicks can land before a re-render.
	return [pref, () => setThemePref(nextThemePref(readThemePref()))];
}

function isTyping(t: EventTarget | null): boolean {
	return t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
}

// ⌘1–⌘6 switch screens; "/" and ⌘K focus the screen's search field.
function useShortcuts(): void {
	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			const mod = e.metaKey || e.ctrlKey;
			const n = Number(e.key);
			if (mod && !e.altKey && !e.shiftKey && n >= 1 && n <= NAV.length) {
				const item = NAV[n - 1];
				if (item === undefined) return;
				e.preventDefault();
				window.location.hash = `#/${item.route}`;
				return;
			}
			if ((mod && e.key.toLowerCase() === "k") || (e.key === "/" && !mod && !isTyping(e.target))) {
				const field = document.querySelector<HTMLInputElement>("input[data-search]");
				if (field === null) return;
				e.preventDefault();
				field.focus();
				field.select();
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, []);
}

function NavList(props: { route: Route; counts: NavCounts }): JSX.Element {
	const root = useRef<HTMLElement>(null);
	const pill = useRef<HTMLSpanElement>(null);
	useSlidingIndicator(root, pill, props.route);

	const countFor = (item: NavItem): string | null => {
		if (item.count === "providers") return props.counts.providers === null ? null : String(props.counts.providers);
		if (item.count === "logs") return props.counts.logs === null ? null : compactCount(props.counts.logs);
		return null;
	};

	return (
		<nav class="nav" ref={root} aria-label="Sections">
			<span class="nav-pill" ref={pill} aria-hidden="true" />
			{NAV_GROUPS.map((group) => (
				<div class="nav-group" key={group.label} role="group" aria-label={group.label}>
					<div class="nav-label" aria-hidden="true">{group.label}</div>
					{group.items.map((item) => {
						const count = countFor(item);
						const on = props.route === item.route;
						return (
							<a
								key={item.route}
								data-key={item.route}
								class={on ? "nav-item on" : "nav-item"}
								href={`#/${item.route}`}
								title={item.label}
								aria-current={on ? "page" : undefined}
							>
								<Icon name={item.icon} size={16} weight={1.9} />
								<span class="nav-text">{item.label}</span>
								{count !== null ? (
									<span class="nav-count">{count}</span>
								) : (
									<kbd class="nav-kbd">⌘{NAV.indexOf(item) + 1}</kbd>
								)}
							</a>
						);
					})}
				</div>
			))}
		</nav>
	);
}

function SidebarFooter(props: { theme: ThemePref; onTheme: () => void }): JSX.Element {
	const online = useOnline();
	const host = window.location.host;
	return (
		<div class="side-foot">
			<button type="button" class="side-status" title={`Copy ${host}`} onClick={() => void copyText(window.location.origin, `Copied ${host}`)}>
				<StatusDot tone={online === false ? "bad" : online === null ? "dim" : "ok"} />
				<span class="side-status-text">
					<span class="side-status-title">{online === null ? "Connecting…" : online ? "Router online" : "Router unreachable"}</span>
					<span class="side-status-host">{host}</span>
				</span>
			</button>
			<IconButton icon={THEME_ICON[props.theme]} title={`Appearance: ${THEME_LABEL[props.theme]}`} onClick={props.onTheme} />
		</div>
	);
}

function TabBar(props: { route: Route }): JSX.Element {
	const root = useRef<HTMLElement>(null);
	const pill = useRef<HTMLSpanElement>(null);
	useSlidingIndicator(root, pill, props.route);
	return (
		<nav class="tabbar" ref={root} aria-label="Sections">
			<span class="tab-pill" ref={pill} aria-hidden="true" />
			{NAV.map((item) => {
				const on = props.route === item.route;
				return (
					<a key={item.route} data-key={item.route} class={on ? "tab-item on" : "tab-item"} href={`#/${item.route}`} aria-current={on ? "page" : undefined}>
						<Icon name={item.icon} size={18} weight={1.9} />
						<span>{item.label}</span>
					</a>
				);
			})}
		</nav>
	);
}

function App(): JSX.Element {
	const route = useHashRoute();
	const [mini, setMini] = useState(() => readFlag(SIDEBAR_KEY));
	const [theme, cycleTheme] = useTheme();
	const counts = useNavCounts();
	useShortcuts();

	const toggleMini = () => {
		setMini((m) => {
			writeFlag(SIDEBAR_KEY, !m);
			return !m;
		});
	};

	const Screen = SCREENS[route];
	const screen: ComponentChildren = <Screen />;

	return (
		<div class={mini ? "app mini" : "app"}>
			<aside class="sidebar">
				<div class="wordmark">
					<Brand size={26} />
					<span class="wordmark-text">Switchyard</span>
					<IconButton icon="sidebar" title={mini ? "Expand sidebar" : "Collapse sidebar"} onClick={toggleMini} />
				</div>
				<NavList route={route} counts={counts} />
				<SidebarFooter theme={theme} onTheme={cycleTheme} />
			</aside>
			<main class="main" key={route}>
				{screen}
			</main>
			<TabBar route={route} />
			<ToastHost />
		</div>
	);
}

const el = document.getElementById("app");
if (el !== null) render(<App />, el);
