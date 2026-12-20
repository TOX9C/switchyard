import { build } from "esbuild";
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const uiDir = join(root, "ui");
const outDir = join(uiDir, "dist");
const assetsDir = join(outDir, "assets");
// Decoded JS+CSS budget. Raised from 250 KB for the Apple redesign
// (component kit, sheets, charts, add-provider flow); ~83 KB gzipped.
// Raised to 310 KB for the Quotas per-account tables, and 320 KB for
// per-provider proxy controls.
const LIMIT = 320_000;

rmSync(outDir, { recursive: true, force: true });
mkdirSync(assetsDir, { recursive: true });
for (const file of ["favicon.svg", "favicon-32.png", "apple-touch-icon.png", "icon-192.png", "icon-512.png", "site.webmanifest"]) {
	copyFileSync(join(uiDir, file), join(outDir, file));
}

const result = await build({
	entryPoints: [join(uiDir, "main.tsx")],
	charset: "utf8", // Match the static server and avoid escaping UI text.
	bundle: true,
	minify: true,
	target: "es2022",
	format: "esm",
	jsx: "automatic",
	jsxImportSource: "preact",
	outdir: assetsDir,
	entryNames: "[name].[hash]",
	assetNames: "[name].[hash]",
	metafile: true,
	loader: { ".woff2": "file", ".svg": "text" },
	logLevel: "warning",
});

// Theme boot: a tiny classic script <head> runs before first paint.
const boot = await build({
	entryPoints: [join(uiDir, "theme-boot.ts")],
	bundle: true,
	minify: true,
	target: "es2022",
	format: "iife",
	outdir: assetsDir,
	entryNames: "[name].[hash]",
	metafile: true,
	logLevel: "warning",
});
const [bootPath, bootOut] = Object.entries(boot.metafile.outputs)[0] ?? [];
if (bootPath === undefined || bootOut === undefined) {
	console.error("build-ui: no theme boot output produced");
	process.exit(1);
}

let jsPath: string | undefined;
let cssPath: string | undefined;
let jsBytes = 0;
let cssBytes = 0;
for (const [path, out] of Object.entries(result.metafile.outputs)) {
	if (out.entryPoint !== undefined) {
		jsPath = path;
		jsBytes = out.bytes;
	} else if (path.endsWith(".css")) {
		cssPath = path;
		cssBytes = out.bytes;
	}
}

if (jsPath === undefined) {
	console.error("build-ui: no JS output produced");
	process.exit(1);
}

const assetUrl = (abs: string) => "/assets/" + abs.split("/").pop();
let html = readFileSync(join(uiDir, "index.html"), "utf8");
html = html
	.replaceAll("{{JS_URL}}", assetUrl(jsPath))
	.replaceAll("{{BOOT_URL}}", assetUrl(bootPath))
	.replaceAll("{{CSS_URL}}", cssPath === undefined ? "" : assetUrl(cssPath));
if (cssPath === undefined) {
	html = html.replace(/\s*<link rel="stylesheet" href="" \/>/, "");
}
writeFileSync(join(outDir, "index.html"), html);

const total = jsBytes + cssBytes + bootOut.bytes;
console.log(`ui js:  ${jsBytes} bytes (${assetUrl(jsPath)})`);
console.log(`ui boot: ${bootOut.bytes} bytes (${assetUrl(bootPath)})`);
console.log(`ui css: ${cssBytes} bytes${cssPath === undefined ? " (none)" : ` (${assetUrl(cssPath)})`}`);
console.log(`ui js+css decoded: ${total} bytes (limit ${LIMIT})`);
if (total > LIMIT) {
	console.error(`build-ui: FAIL — decoded JS+CSS exceeds ${LIMIT / 1000} KB`);
	process.exit(1);
}
console.log("build-ui: ok");
