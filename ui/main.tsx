import { render } from "preact";
import { useEffect, useState } from "preact/hooks";
import type { ComponentChildren, JSX } from "preact";
import "./css/base.css";
import "./css/components.css";
import "./css/tables.css";
import "./css/logs.css";
import "./css/screens.css";
import "./css/settings.css";
import "./css/picker.css";
import "./css/responsive.css";
import { Icon, IconBtn, CopyButton } from "./components.tsx";
import { OverviewScreen } from "./screens/overview.tsx";
import { ProvidersScreen } from "./screens/providers.tsx";
import { QuotasScreen } from "./screens/quotas.tsx";
import { UsageScreen } from "./screens/usage.tsx";
import { LogsScreen } from "./screens/logs.tsx";
import { SettingsScreen } from "./screens/settings.tsx";
import { get } from "./api/http.ts";
import { isRecord } from "./api/http.ts";
import { formatCount } from "./format.ts";

type Route = "overview" | "providers" | "quotas" | "usage" | "logs" | "settings";

const ROUTES: Route[] = ["overview", "providers", "quotas", "usage", "logs", "settings"];

const NAV: { group: string; items: { route: Route; label: string; icon: string }[] }[] = [
	{ group: "", items: [{ route: "overview", label: "Overview", icon: "dashboard" }] },
	{
		group: "Routing",
		items: [
			{ route: "providers", label: "Providers", icon: "providers" },
			{ route: "quotas", label: "Quota Management", icon: "quota" },
		],
	},
	{
		group: "Activity",
		items: [
			{ route: "usage", label: "Usage", icon: "usage" },
			{ route: "logs", label: "Logs", icon: "logs" },
		],
	},
	{ group: "System", items: [{ route: "settings", label: "Settings", icon: "settings" }] },
];

function routeFromHash(): Route {
	const h = window.location.hash.replace(/^#\/?/, "").split("?")[0] ?? "";
	return (ROUTES as string[]).includes(h) ? (h as Route) : "overview";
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

function StatusCard(): JSX.Element {
	const [online, setOnline] = useState<boolean | null>(null);
	const [today, setToday] = useState<number | null>(null);

	useEffect(() => {
		let alive = true;
		const poll = async () => {
			try {
				await get("/health");
				if (!alive) return;
				setOnline(true);
				try {
					const ov = await get<unknown>("/api/overview");
					if (alive && isRecord(ov) && isRecord(ov.today) && typeof ov.today.requests === "number") {
						setToday(ov.today.requests);
					}
				} catch {
					// /api/overview may not exist yet; health is the source of truth.
				}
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

	return (
		<div class="status-card">
			<div class="status-row">
				<span class={online === false ? "live-dot bad" : "live-dot ok"} style={online === null ? { background: "var(--faint)" } : undefined} />
				{online === null ? "Connecting…" : online ? "Router online" : "Router unreachable"}
			</div>
			<div class="status-meta">
				<span>{today === null ? "—" : `${formatCount(today)} requests today`}</span>
			</div>
			<CopyButton text={window.location.origin} label={window.location.host} />
		</div>
	);
}

function App(): JSX.Element {
	const route = useHashRoute();
	const [mini, setMini] = useState(() => localStorage.getItem("direct.sidebar") === "1");

	const toggleMini = () => {
		setMini((m) => {
			localStorage.setItem("direct.sidebar", m ? "0" : "1");
			return !m;
		});
	};

	let screen: ComponentChildren;
	switch (route) {
		case "providers": screen = <ProvidersScreen />; break;
		case "quotas": screen = <QuotasScreen />; break;
		case "usage": screen = <UsageScreen />; break;
		case "logs": screen = <LogsScreen />; break;
		case "settings": screen = <SettingsScreen />; break;
		default: screen = <OverviewScreen />;
	}

	return (
		<div class="app">
			<aside class={mini ? "sidebar mini" : "sidebar"}>
				<div class="wordmark">
					<span class="logo" />
					<span>Switchyard</span>
					<span style={{ flex: 1 }} />
					<IconBtn icon={mini ? "expand" : "collapse"} title={mini ? "Expand sidebar" : "Collapse sidebar"} onClick={toggleMini} />
				</div>
				<nav class="nav">
					{NAV.map((group) => (
						<div class="nav-group" key={group.group || "top"}>
							{group.group !== "" && <div class="nav-label">{group.group}</div>}
							{group.items.map((item) => (
								<a
									key={item.route}
									class={route === item.route ? "nav-item on" : "nav-item"}
									href={`#/${item.route}`}
									title={item.label}
								>
									<Icon name={item.icon} size={16} />
									<span class="nav-text">{item.label}</span>
								</a>
							))}
						</div>
					))}
				</nav>
				<StatusCard />
			</aside>
			<main class="main" key={route}>
				{screen}
			</main>
		</div>
	);
}

const el = document.getElementById("app");
if (el !== null) render(<App />, el);
