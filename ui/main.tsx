import { render } from "preact";
import { useEffect, useState } from "preact/hooks";
import "./styles.css";
import {
	IconChart,
	IconChevronLeft,
	IconChevronRight,
	IconDashboard,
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

type Route = "overview" | "providers" | "quotas" | "usage" | "logs" | "settings";

const NAV: Array<Array<[Route, string, () => preact.JSX.Element]>> = [
	[["overview", "Dashboard", () => <IconDashboard />]],
	[["providers", "Providers", () => <IconProviders />]],
	[
		["quotas", "Quota Management", () => <IconGauge />],
		["usage", "Usage", () => <IconChart />],
		["logs", "Logs", () => <IconLogs />],
	],
	[["settings", "Settings", () => <IconSettings />]],
];

const ROUTES = NAV.flat().map(([r]) => r);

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

function Logo() {
	return (
		<svg width="30" height="30" viewBox="0 0 32 32" aria-hidden="true" class="logo">
			<rect width="32" height="32" rx="8" fill="#1a1b1e" />
			<path d="M8 11h8.5a3.5 3.5 0 0 1 3.5 3.5V21" fill="none" stroke="#fafafa" stroke-width="2.4" stroke-linecap="round" />
			<path d="M8 21h5" fill="none" stroke="#fafafa" stroke-width="2.4" stroke-linecap="round" />
			<path d="m17 18 3 3 3-3" fill="none" stroke="#f5a524" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" />
		</svg>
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
					<span class="brand-name">direct</span>
				</a>
				<nav class="nav">
					{NAV.map((group, gi) => (
						<div class="nav-group" key={gi}>
							{group.map(([r, label, icon]) => (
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
				<button class="collapse" onClick={toggle} aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}>
					{collapsed ? <IconChevronRight size={14} /> : <IconChevronLeft size={14} />}
				</button>
			</aside>
			<main class="content">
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
