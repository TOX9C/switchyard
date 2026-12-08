// Serves the built dashboard (ui/dist) at "/" with SPA fallback. Registered
// last; /v1, /api and /health keep their own routes and are never shadowed —
// a wildcard hit on those prefixes is answered 404 instead of index.html.
import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { extname, join, resolve, sep } from "node:path";
import type { FastifyInstance, FastifyPluginAsync, FastifyReply } from "fastify";

const CONTENT_TYPES: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".cjs": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json",
	".svg": "image/svg+xml",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".ico": "image/x-icon",
	".woff": "font/woff",
	".woff2": "font/woff2",
	".ttf": "font/ttf",
	".otf": "font/otf",
	".eot": "application/vnd.ms-fontobject",
	".map": "application/json",
	".txt": "text/plain; charset=utf-8",
	".webmanifest": "application/manifest+json",
};

const SCRIPT_STYLE_OR_FONT = /\.(?:[cm]?js|css|woff2?|ttf|otf|eot)$/i;

const RESERVED = (pathname: string): boolean =>
	pathname === "/v1" ||
	pathname.startsWith("/v1/") ||
	pathname === "/api" ||
	pathname.startsWith("/api/") ||
	pathname === "/health";

function insideDir(base: string, path: string): boolean {
	return path === base || path.startsWith(base + sep);
}

function notFound(reply: FastifyReply) {
	return reply.code(404).send({ error: { code: "NOT_FOUND", message: "not found" } });
}

async function sendFile(reply: FastifyReply, file: string, cacheControl: string): Promise<FastifyReply> {
	const data = await readFile(file);
	return reply
		.header("cache-control", cacheControl)
		.type(CONTENT_TYPES[extname(file).toLowerCase()] ?? "application/octet-stream")
		.send(data);
}

export function staticPlugin(uiDir: string): FastifyPluginAsync {
	const root = resolve(uiDir);
	const indexPath = join(root, "index.html");
	return async function plugin(app: FastifyInstance): Promise<void> {
		app.get("/*", async (request, reply) => {
			const raw = request.raw.url ?? "/";
			const q = raw.indexOf("?");
			const pathname = q === -1 ? raw : raw.slice(0, q);
			let decoded: string;
			try {
				decoded = decodeURIComponent(pathname);
			} catch {
				return notFound(reply);
			}
			if (RESERVED(decoded)) return notFound(reply);
			if (!existsSync(indexPath)) return notFound(reply);

			const assetPath = decoded.startsWith("/assets/");
			if (decoded !== "/") {
				const file = resolve(root, `.${decoded}`);
				if (insideDir(root, file) && (assetPath || extname(file) !== "")) {
					try {
						const info = await stat(file);
						if (info.isFile()) {
							const cacheControl = assetPath ? "public, max-age=31536000, immutable" : "no-cache";
							return sendFile(reply, file, cacheControl);
						}
					} catch {
						// No file to serve; only navigation requests get the SPA shell.
					}
				}
			}
			if (assetPath || SCRIPT_STYLE_OR_FONT.test(decoded)) return notFound(reply);
			return sendFile(reply, indexPath, "no-cache");
		});
	};
}
