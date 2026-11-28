import { render } from "preact";
import { useEffect, useState } from "preact/hooks";
import type { ComponentChildren, JSX } from "preact";
import "./css/base.css";
import "./css/components.css";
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
import { Brand, CopyButton, Icon, IconBtn, StatusDot } from "./components.tsx";
import { OverviewScreen } from "./screens/overview.tsx";
import { ProvidersScreen } from "./screens/providers.tsx";
import { QuotasScreen } from "./screens/quotas.tsx";
import { UsageScreen } from "./screens/usage.tsx";
import { LogsScreen } from "./screens/logs.tsx";
import { SettingsScreen } from "./screens/settings.tsx";
import { get, isRecord } from "./api/http.ts";
import { listCalls } from "./api/logs.ts";
import { getProviders } from "./api/providers.ts";
import { formatCount } from "./format.ts";

type Route = "overview" | "providers" | "quotas" | "usage" | "logs" | "settings";

const ROUTES: Route[] = ["overview", "providers", "quotas", "usage", "logs", "settings"];

const NAV: { route: Route; label: string; icon: string; count?: "providers" | "logs" }[] = [
	{ route: "overview", label: "Overview", icon: "overview" },
	{ route: "logs", label: "Logs", icon: "logs", count: "logs" },
	{ route: "usage", label: "Usage", icon: "usage" },
	{ route: "quotas", label: "Quotas", icon: "quota" },
	{ route: "providers", label: "Providers", icon: "providers", count: "providers" },
	{ route: "settings", label: "Settings", icon: "settings" },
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

function compactCount(n: number): string {
	if (n >= 1000) {
		const k = n / 1000;
		return `${k >= 10 ? Math.round(k) : k.toFixed(1).replace(/\.0$/, "")}k`;
	}
	return String(n);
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
				<StatusDot tone={online === false ? "bad" : online === null ? "dim" : "ok"} />
				{online === null ? "Connecting…" : online ? "Router online" : "Router unreachable"}
			</div>
			<div class="status-meta">
				<span>{today === null ? "—" : `${formatCount(today)} requests today`}</span>
			</div>
			<CopyButton text={window.location.origin} label={window.location.host} />
		</div>
	);
}

function useNavCounts(): { providers: number | null; logs: number | null } {
	const [counts, setCounts] = useState<{ providers: number | null; logs: number | null }>({ providers: null, logs: null });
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

function App(): JSX.Element {
	const route = useHashRoute();
	const [mini, setMini] = useState(() => localStorage.getItem("direct.sidebar") === "1");
	const counts = useNavCounts();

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

	const countFor = (item: (typeof NAV)[number]): string | null => {
		if (item.count === "providers") return counts.providers === null ? null : String(counts.providers);
		if (item.count === "logs") return counts.logs === null ? null : compactCount(counts.logs);
		return null;
	};

	return (
		<div class="app">
			<aside class={mini ? "sidebar mini" : "sidebar"}>
				<div class="wordmark">
					<Brand size={22} />
					<span>Switchyard</span>
					<span class="spacer" />
					<IconBtn icon={mini ? "expand" : "collapse"} title={mini ? "Expand sidebar" : "Collapse sidebar"} onClick={toggleMini} />
				</div>
				<nav class="nav">
					{NAV.map((item) => {
						const count = countFor(item);
						return (
							<a
								key={item.route}
								class={route === item.route ? "nav-item on" : "nav-item"}
								href={`#/${item.route}`}
								title={item.label}
							>
								<Icon name={item.icon} size={15} />
								<span class="nav-text">{item.label}</span>
								{count !== null && <span class="nav-count">{count}</span>}
							</a>
						);
					})}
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
