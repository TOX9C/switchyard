import { render } from "preact";
import { useEffect, useState } from "preact/hooks";
import "./styles.css";
import { Overview } from "./screens/Overview.tsx";
import { Providers } from "./screens/Providers.tsx";
import { Usage } from "./screens/Usage.tsx";
import { Logs } from "./screens/Logs.tsx";
import { Proxy } from "./screens/Proxy.tsx";

const ROUTES = [
	["overview", "Overview"],
	["providers", "Providers"],
	["usage", "Usage"],
	["logs", "Logs"],
	["proxy", "Proxy"],
] as const;

type Route = (typeof ROUTES)[number][0];

function currentRoute(): Route {
	const h = location.hash.replace(/^#\/?/, "").split("?")[0];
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
				<a class="brand" href="#/overview">
					OmniRoute Direct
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
				{route === "usage" && <Usage />}
				{route === "logs" && <Logs />}
				{route === "proxy" && <Proxy />}
			</main>
		</div>
	);
}

render(<App />, document.getElementById("app")!);
