// Stand-in for the mihomo binary: reads -d/-f, serves the controller's
// /version on the configured external-controller port, and exits early once
// when <dir>/crash-once exists (deleting it first). <dir>/cached-pick stands in
// for the group pick mihomo restores from its cache.db. Each group probe
// appends to <dir>/probes. <dir>/stale-auto makes Auto answer REJECT until its
// pick is cleared, as mihomo does for 10 s when asked before nodes load.
import { appendFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

const arg = (flag) => process.argv[process.argv.indexOf(flag) + 1];
const dir = arg("-d");
const config = readFileSync(arg("-f"), "utf8");
const port = Number(/external-controller: "127\.0\.0\.1:(\d+)"/.exec(config)?.[1]);
const secret = JSON.parse(/secret: (".*")/.exec(config)?.[1] ?? '""');
const mixedPort = Number(/^port: (\d+)/m.exec(config)?.[1]);
const probe = "https://integrate.api.nvidia.com/v1/models";

const cachedPick = join(dir, "cached-pick");
let selected = existsSync(cachedPick) ? readFileSync(cachedPick, "utf8") : "switchyard-auto";
const nodes = ["test-node", "second-node"];
let autoPick = existsSync(join(dir, "stale-auto")) ? "REJECT" : "test-node";

const server = createServer((req, res) => {
	if (req.headers.authorization !== `Bearer ${secret}`) {
		res.writeHead(401).end();
		return;
	}
	res.setHeader("content-type", "application/json");
	if (req.url === "/configs") return res.end(JSON.stringify({ port: mixedPort }));
	if (req.url === "/proxies/switchyard" && req.method === "PUT") {
		let body = "";
		req.on("data", (chunk) => { body += chunk; });
		req.on("end", () => {
			try {
				const { name } = JSON.parse(body);
				if (name === "switchyard-auto" || nodes.includes(name)) {
					selected = name;
					res.writeHead(204).end();
					return;
				}
			} catch { /* fall through */ }
			res.writeHead(400).end(JSON.stringify({ message: "proxy not found" }));
		});
		return;
	}
	if (req.url?.startsWith("/providers/proxies/") && req.method === "PUT") {
		appendFileSync(join(dir, "refreshes"), `${req.url}\n`);
		return res.writeHead(204).end();
	}
	if (req.url === "/proxies/switchyard") {
		return res.end(JSON.stringify({ all: ["switchyard-auto", ...nodes], now: selected, emptyFallback: "REJECT" }));
	}
	if (req.url?.startsWith("/group/switchyard-auto/delay")) {
		appendFileSync(join(dir, "probes"), "x");
		return res.end("{}");
	}
	if (req.url === "/proxies/switchyard-auto" && req.method === "DELETE") {
		autoPick = "test-node";
		res.writeHead(204).end();
		return;
	}
	if (req.url === "/proxies/switchyard-auto") {
		return res.end(JSON.stringify({ all: nodes, now: autoPick, emptyFallback: "REJECT" }));
	}
	if (req.url === "/providers/proxies") return res.end(JSON.stringify({ providers: { subscription: { proxies: [
		{ name: "test-node", type: "Vless", alive: true, extra: { [probe]: { alive: true, history: [{ delay: 25 }] } } },
		{ name: "second-node", type: "Shadowsocks", alive: true, extra: { [probe]: { alive: true, history: [{ delay: 80 }] } } },
	] } } }));
	res.end(JSON.stringify({ version: "fake", path: req.url }));
});
server.listen(port, "127.0.0.1");

const crashMarker = join(dir, "crash-once");
if (existsSync(crashMarker)) {
	rmSync(crashMarker);
	setTimeout(() => {
		console.log("fatal: fake crash");
		process.exit(3);
	}, 300);
}
process.on("SIGTERM", () => process.exit(0));
