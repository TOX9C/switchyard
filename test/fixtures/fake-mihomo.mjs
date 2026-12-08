// Stand-in for the mihomo binary: reads -d/-f, serves the controller's
// /version on the configured external-controller port, and exits early once
// when <dir>/crash-once exists (deleting it first).
import { existsSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

const arg = (flag) => process.argv[process.argv.indexOf(flag) + 1];
const dir = arg("-d");
const config = readFileSync(arg("-f"), "utf8");
const port = Number(/external-controller: "127\.0\.0\.1:(\d+)"/.exec(config)?.[1]);
const secret = JSON.parse(/secret: (".*")/.exec(config)?.[1] ?? '""');
const mixedPort = Number(/^port: (\d+)/m.exec(config)?.[1]);
const probe = "https://integrate.api.nvidia.com/v1/models";

const server = createServer((req, res) => {
	if (req.headers.authorization !== `Bearer ${secret}`) {
		res.writeHead(401).end();
		return;
	}
	res.setHeader("content-type", "application/json");
	if (req.url === "/configs") return res.end(JSON.stringify({ port: mixedPort }));
	if (req.url === "/proxies/switchyard") return res.end(JSON.stringify({ all: ["test-node"], now: "test-node", emptyFallback: "REJECT" }));
	if (req.url === "/providers/proxies") return res.end(JSON.stringify({ providers: { subscription: { proxies: [
		{ name: "test-node", alive: true, extra: { [probe]: { alive: true, history: [{ delay: 25 }] } } },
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
