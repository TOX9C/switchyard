import { render } from "preact";
import { useEffect, useState } from "preact/hooks";
import "./styles.css";
import {
	IconChart,
	IconChevronLeft,
	IconChevronRight,
	IconDashboard,
	IconCheck,
	IconCopy,
	IconGauge,
	IconLogs,
	IconProviders,
	IconSettings,
} from "./icons.tsx";
import { Overview } from "./screens/Overview.tsx";
import { Providers } from "./screens/Providers.tsx";
import { Usage } from "./screens/Usage.tsx";
import { Logs } from "./screens/Logs.tsx";
import { Settings } from "./screens/Settings.tsx";
import { Quotas } from "./screens/Quotas.tsx";
import { apiGet } from "./api.ts";
import type { Overview as OverviewData } from "./types.ts";

type Route = "overview" | "providers" | "quotas" | "usage" | "logs" | "settings";

type NavItem = [Route, string, () => preact.JSX.Element];

const NAV: Array<{ label: string | null; items: NavItem[] }> = [
	{ label: null, items: [["overview", "Dashboard", () => <IconDashboard />]] },
	{
		label: "Routing",
		items: [
			["providers", "Providers", () => <IconProviders />],
			["quotas", "Quota Management", () => <IconGauge />],
		],
	},
	{
		label: "Activity",
		items: [
			["usage", "Usage", () => <IconChart />],
			["logs", "Logs", () => <IconLogs />],
		],
	},
	{ label: "System", items: [["settings", "Settings", () => <IconSettings />]] },
];

const ROUTES = NAV.flatMap((g) => g.items).map(([r]) => r);

function currentRoute(): Route {
	const h = location.hash.replace(/^#\/?/, "").split("?")[0];
	if (h === "proxy") return "settings";
	return (ROUTES as string[]).includes(h ?? "") ? (h as Route) : "overview";
}

const COLLAPSE_KEY = "direct.sidebar";

function readCollapsed(): boolean {
	try {
		return localStorage.getItem(COLLAPSE_KEY) === "1";
	} catch {
		return false;
	}
}

// A rail switch: one track splitting into two, the lit branch in white.
function Logo() {
	return (
		<svg width="30" height="30" viewBox="0 0 32 32" aria-hidden="true" class="logo">
			<rect width="32" height="32" rx="9" fill="#111113" />
			<rect x="0.5" y="0.5" width="31" height="31" rx="8.5" fill="none" stroke="rgba(255,255,255,0.12)" />
			<path d="M9 25V17c0-2.2 1.8-4 4-4h0" fill="none" stroke="#5f5f68" stroke-width="2.4" stroke-linecap="round" />
			<path d="M9 25V15.5C9 10.3 13.3 7 18.5 7H23" fill="none" stroke="#fafafa" stroke-width="2.4" stroke-linecap="round" />
			<circle cx="23" cy="7" r="2.2" fill="#fafafa" />
		</svg>
	);
}

const STATUS_POLL_MS = 30_000;

// Sidebar footer: is the router answering, how busy it is today, and the
// base URL clients point at (click to copy).
function RouterStatus(props: { collapsed: boolean }) {
	const [state, setState] = useState<{ ok: boolean; requests: number | null }>({ ok: true, requests: null });
	const [copied, setCopied] = useState(false);
	const base = `${location.origin}/v1`;
	useEffect(() => {
		const load = () =>
			apiGet<OverviewData>("/api/overview")
				.then((o) => setState({ ok: true, requests: o.today.requests }))
				.catch(() => setState((s) => ({ ...s, ok: false })));
		load();
		const t = setInterval(load, STATUS_POLL_MS);
		return () => clearInterval(t);
	}, []);
	const copy = () => {
		void navigator.clipboard
			?.writeText(base)
			.then(() => {
				setCopied(true);
				setTimeout(() => setCopied(false), 1400);
			})
			.catch(() => {});
	};
	if (props.collapsed) {
		return (
			<div class="side-foot is-mini" title={state.ok ? "Router online" : "Router unreachable"}>
				<span class={`pulse${state.ok ? "" : " pulse-bad"}`} />
			</div>
		);
	}
	return (
		<div class="side-foot">
			<div class="side-status">
				<span class={`pulse${state.ok ? "" : " pulse-bad"}`} />
				<span class="side-status-text">{state.ok ? "Router online" : "Router unreachable"}</span>
				{state.requests !== null && <span class="side-status-num num">{state.requests.toLocaleString()} today</span>}
			</div>
			<button class="base-url" onClick={copy} title="Copy base URL">
				<span class="base-url-text">{base.replace(/^https?:\/\//, "")}</span>
				{copied ? <IconCheck size={14} /> : <IconCopy size={14} />}
			</button>
		</div>
	);
}

function App() {
	const [route, setRoute] = useState<Route>(currentRoute);
	const [collapsed, setCollapsed] = useState(readCollapsed);
	useEffect(() => {
		const onHash = () => setRoute(currentRoute());
		addEventListener("hashchange", onHash);
		return () => removeEventListener("hashchange", onHash);
	}, []);
	const toggle = () => {
		setCollapsed((c) => {
			try {
				localStorage.setItem(COLLAPSE_KEY, c ? "0" : "1");
			} catch {
				// Preference only; ignore blocked storage.
			}
			return !c;
		});
	};

	return (
		<div class={`shell${collapsed ? " is-collapsed" : ""}`}>
			<aside class="sidebar" aria-label="Main">
				<a class="brand" href="#/overview">
					<Logo />
					<span class="brand-name">switchyard</span>
				</a>
				<nav class="nav">
					{NAV.map((group, gi) => (
						<div class="nav-group" key={gi}>
							{group.label !== null && <div class="nav-label-group">{group.label}</div>}
							{group.items.map(([r, label, icon]) => (
								<a
									key={r}
									href={`#/${r}`}
									class={`nav-item${route === r ? " active" : ""}`}
									aria-current={route === r ? "page" : undefined}
									title={collapsed ? label : undefined}
								>
									{icon()}
									<span class="nav-label">{label}</span>
								</a>
							))}
						</div>
					))}
				</nav>
				<div class="side-spacer" />
				<RouterStatus collapsed={collapsed} />
				<button class="collapse" onClick={toggle} aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}>
					{collapsed ? <IconChevronRight size={17} /> : <IconChevronLeft size={17} />}
					<span class="nav-label">Collapse</span>
				</button>
			</aside>
			<main class="content" key={route}>
				{route === "overview" && <Overview />}
				{route === "providers" && <Providers />}
				{route === "quotas" && <Quotas />}
				{route === "usage" && <Usage />}
				{route === "logs" && <Logs />}
				{route === "settings" && <Settings />}
			</main>
		</div>
	);
}

render(<App />, document.getElementById("app")!);
