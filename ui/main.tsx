import { render } from "preact";
import { useEffect, useState } from "preact/hooks";
import "./styles.css";
import { Overview } from "./screens/Overview.tsx";
import { Providers } from "./screens/Providers.tsx";
import { Usage } from "./screens/Usage.tsx";
import { Logs } from "./screens/Logs.tsx";
import { Settings } from "./screens/Settings.tsx";
import { Quotas } from "./screens/Quotas.tsx";

const ROUTES = [
	["overview", "Overview"],
	["providers", "Providers"],
	["quotas", "Quotas"],
	["usage", "Usage"],
	["logs", "Logs"],
	["settings", "Settings"],
] as const;

type Route = (typeof ROUTES)[number][0];

function currentRoute(): Route {
	const h = location.hash.replace(/^#\/?/, "").split("?")[0];
	if (h === "proxy") return "settings";
	return (ROUTES.some(([r]) => r === h) ? h : "overview") as Route;
}

function App() {
	const [route, setRoute] = useState<Route>(currentRoute);
	useEffect(() => {
		const onHash = () => setRoute(currentRoute());
		addEventListener("hashchange", onHash);
		return () => removeEventListener("hashchange", onHash);
	}, []);

	return (
		<div>
			<header class="topnav">
				<a class="brand" href="#/overview" aria-label="OmniRoute Direct">
					<svg viewBox="0 0 100 100" width="14" height="14" aria-hidden="true">
						<polygon points="50,4 90,27 90,73 50,96 10,73 10,27" fill="none" stroke="currentColor" stroke-width="9" />
					</svg>
					direct
				</a>
				<nav>
					{ROUTES.map(([r, label]) => (
						<a
							key={r}
							href={`#/${r}`}
							class={route === r ? "active" : ""}
							aria-current={route === r ? "page" : undefined}
						>
							{label}
						</a>
					))}
				</nav>
			</header>
			<main>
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
