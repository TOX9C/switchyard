import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { openDb } from "../../src/storage/db.ts";
import { createRepo, type Repo, type SecretBox } from "../../src/storage/repo.ts";
import { loadSecretBox } from "../../src/storage/secrets.ts";
import { BUILTIN_PROVIDERS } from "../../src/providers/registry.ts";
import { localDay } from "../../src/usage/day.ts";
import { num, str } from "../../src/storage/mappers.ts";
import type { SQLOutputValue } from "node:sqlite";
import { createSourceDecrypt } from "./decrypt.ts";
import { importAll, type ImportCounts } from "./core.ts";

export type ImportArgs = {
	source: string;
	target: string;
	dataDir: string;
	sourceSecretFile?: string;
	tz?: string;
	dryRun?: boolean;
};

export type ImportOutcome = { code: number; stdout: string; stderr: string };

type Row = Record<string, SQLOutputValue>;
type Totals = { requests: number; input: number; output: number; cached: number; reasoning: number };

function tableExists(db: DatabaseSync, name: string): boolean {
	return (
		db
			.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
			.get(name) !== undefined
	);
}

function targetEmpty(db: DatabaseSync): boolean {
	const builtinIds = new Set(BUILTIN_PROVIDERS.map((p) => p.id));
	const providers = db.prepare("SELECT id FROM providers").all();
	if (providers.some((r) => !builtinIds.has(str(r.id)))) return false;
	for (const t of ["connections", "credentials", "daily_usage", "import_id_map"]) {
		const row = db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get();
		if (num(row?.n) !== 0) return false;
	}
	return true;
}

type TargetState = "missing" | "fresh" | "nonempty" | "foreign";

function inspectTarget(path: string): TargetState {
	if (!existsSync(path) || statSync(path).size === 0) return "missing";
	const db = new DatabaseSync(path, { readOnly: true });
	try {
		const versioned =
			tableExists(db, "meta") &&
			db.prepare("SELECT value FROM meta WHERE key='schema_version'").get() !== undefined;
		if (!versioned) {
			const tables = db
				.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
				.all();
			return tables.length === 0 ? "missing" : "foreign";
		}
		return targetEmpty(db) ? "fresh" : "nonempty";
	} finally {
		db.close();
	}
}

function readSourceSecret(file: string): string {
	let v = readFileSync(file, "utf8").trim();
	const eq = v.indexOf("=");
	if (eq > 0 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(v.slice(0, eq).trim())) {
		v = v.slice(eq + 1).trim();
	}
	const quoted = v.match(/^(['"])([\s\S]*)\1$/);
	if (quoted) v = quoted[2] as string;
	return v;
}

const DRY_BOX: SecretBox = {
	seal: () => "dry-run",
	open: () => {
		throw new Error("dry run holds no secrets");
	},
};

function fail(code: number, stderr: string, stdout = ""): ImportOutcome {
	return { code, stdout, stderr };
}

export function runImport(args: ImportArgs): ImportOutcome {
	const tz = args.tz ?? process.env.TZ ?? "Asia/Baghdad";
	try {
		localDay(0, tz);
	} catch {
		return fail(2, `invalid timezone: ${tz}\n`);
	}
	if (!existsSync(args.source)) return fail(2, `source not found: ${args.source}\n`);
	const state = inspectTarget(args.target);
	if (state === "nonempty" || state === "foreign") {
		return fail(2, "target is not empty; delete it and re-run\n");
	}

	const src = new DatabaseSync(args.source, { readOnly: true });
	try {
		if (!tableExists(src, "provider_connections") || !tableExists(src, "usage_history")) {
			return fail(
				2,
				"source is not an OmniRoute database (missing provider_connections/usage_history)\n",
			);
		}
		const dec = createSourceDecrypt(
			args.sourceSecretFile === undefined ? undefined : readSourceSecret(args.sourceSecretFile),
		);

		let work: DatabaseSync;
		let repo: Repo;
		if (args.dryRun === true) {
			work = openDb(":memory:");
			repo = createRepo(work, DRY_BOX);
		} else {
			if (state === "missing") mkdirSync(dirname(args.target), { recursive: true });
			work = openDb(args.target);
			repo = createRepo(work, loadSecretBox(args.dataDir));
			if (!targetEmpty(work)) {
				work.close();
				return fail(2, "target is not empty; delete it and re-run\n");
			}
		}

		const result = importAll(src, work, repo, dec, tz);
		if (result.error !== null) {
			work.close();
			return fail(1, `${result.error}\n`);
		}
		const report = reconcile(work, result, tz, args.dryRun === true);
		work.close();
		return { code: report.mismatches.length === 0 ? 0 : 1, stdout: report.text, stderr: "" };
	} catch (e) {
		return fail(1, `${e instanceof Error ? e.message : String(e)}\n`);
	} finally {
		src.close();
	}
}

function metricSums(db: DatabaseSync): { imported: Totals; routable: Totals; legacy: Totals } {
	const row = db
		.prepare(
			`SELECT SUM(requests) AS requests, SUM(input_tokens) AS input,
			 SUM(output_tokens) AS output, SUM(cached_input_tokens) AS cached,
			 SUM(reasoning_tokens) AS reasoning FROM daily_usage`,
		)
		.get();
	const leg = db
		.prepare(
			`SELECT
			 SUM(CASE WHEN provider_id LIKE 'legacy/%' OR connection_id LIKE 'legacy-connection/%'
				THEN requests ELSE 0 END) AS requests,
			 SUM(CASE WHEN provider_id LIKE 'legacy/%' OR connection_id LIKE 'legacy-connection/%'
				THEN input_tokens ELSE 0 END) AS input,
			 SUM(CASE WHEN provider_id LIKE 'legacy/%' OR connection_id LIKE 'legacy-connection/%'
				THEN output_tokens ELSE 0 END) AS output,
			 SUM(CASE WHEN provider_id LIKE 'legacy/%' OR connection_id LIKE 'legacy-connection/%'
				THEN cached_input_tokens ELSE 0 END) AS cached,
			 SUM(CASE WHEN provider_id LIKE 'legacy/%' OR connection_id LIKE 'legacy-connection/%'
				THEN reasoning_tokens ELSE 0 END) AS reasoning
			 FROM daily_usage`,
		)
		.get();
	const imported: Totals = {
		requests: num(row?.requests),
		input: num(row?.input),
		output: num(row?.output),
		cached: num(row?.cached),
		reasoning: num(row?.reasoning),
	};
	const legacy: Totals = {
		requests: num(leg?.requests),
		input: num(leg?.input),
		output: num(leg?.output),
		cached: num(leg?.cached),
		reasoning: num(leg?.reasoning),
	};
	return {
		imported,
		legacy,
		routable: {
			requests: imported.requests - legacy.requests,
			input: imported.input - legacy.input,
			output: imported.output - legacy.output,
			cached: imported.cached - legacy.cached,
			reasoning: imported.reasoning - legacy.reasoning,
		},
	};
}

const METRICS: [keyof Totals, string][] = [
	["requests", "requests"],
	["input", "input"],
	["output", "output"],
	["cached", "cached"],
	["reasoning", "reasoning"],
];

function reconcile(
	work: DatabaseSync,
	result: {
		source: Totals;
		counts: ImportCounts;
		notes: string[];
	},
	tz: string,
	dryRun: boolean,
): { text: string; mismatches: string[] } {
	const { imported, routable, legacy } = metricSums(work);
	const source = result.source;
	const mismatches: string[] = [];
	for (const [k, label] of METRICS) {
		if (imported[k] !== source[k]) {
			mismatches.push(`${label}: source ${source[k]} != imported ${imported[k]}`);
		}
		if (routable[k] + legacy[k] !== imported[k]) {
			mismatches.push(`${label}: routable+legacy != imported`);
		}
	}

	const lines: string[] = [];
	lines.push(`reconciliation${dryRun ? " (dry run, nothing written)" : ""} tz=${tz}`);
	lines.push(
		`${"metric".padEnd(10)}${"source".padStart(16)}${"imported".padStart(16)}${"routable".padStart(16)}${"legacy".padStart(16)}`,
	);
	for (const [k, label] of METRICS) {
		lines.push(
			`${label.padEnd(10)}${String(source[k]).padStart(16)}${String(imported[k]).padStart(16)}${String(routable[k]).padStart(16)}${String(legacy[k]).padStart(16)}`,
		);
	}
	const olds = new Map<string, string>();
	for (const r of work
		.prepare("SELECT old_id, new_id FROM import_id_map WHERE old_kind='provider'")
		.all() as Row[]) {
		olds.set(str(r.old_id), str(r.new_id));
	}
	lines.push("provider mappings:");
	for (const [old, next] of [...olds.entries()].sort()) {
		const conns = result.counts.connections.get(next) ?? 0;
		const srcConns = result.counts.sourceConnections.get(old) ?? 0;
		const creds = result.counts.credentials.get(next) ?? 0;
		const reqs = result.counts.requests.get(next) ?? 0;
		if (result.counts.merged.has(next)) {
			lines.push(
				`  ${old} -> ${next} (${srcConns} source connection${srcConns === 1 ? "" : "s"} merged into ${next}/main, ${creds} key${creds === 1 ? "" : "s"}, ${reqs} requests)`,
			);
		} else {
			lines.push(
				`  ${old} -> ${next} (${conns} connection${conns === 1 ? "" : "s"}, ${reqs} requests)`,
			);
		}
	}
	for (const note of result.notes) lines.push(note);
	if (mismatches.length > 0) {
		lines.push("MISMATCHES:");
		for (const m of mismatches) lines.push(`  ${m}`);
	}
	return { text: lines.join("\n") + "\n", mismatches };
}

function parseArgs(argv: string[]): ImportArgs | { error: string } {
	const args: ImportArgs = { source: "", target: "", dataDir: "" };
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i]!;
		const take = (): string => {
			const v = argv[++i];
			if (v === undefined) throw new Error(`missing value for ${a}`);
			return v;
		};
		try {
			switch (a) {
				case "--source":
					args.source = take();
					break;
				case "--target":
					args.target = take();
					break;
				case "--data-dir":
					args.dataDir = take();
					break;
				case "--source-secret-file":
					args.sourceSecretFile = take();
					break;
				case "--tz":
					args.tz = take();
					break;
				case "--dry-run":
					args.dryRun = true;
					break;
				default:
					return { error: `unknown argument: ${a}` };
			}
		} catch (e) {
			return { error: e instanceof Error ? e.message : String(e) };
		}
	}
	if (args.source === "" || args.target === "" || args.dataDir === "") {
		return { error: "required: --source <copy.sqlite> --target <direct.sqlite> --data-dir <dir>" };
	}
	return args;
}

export function main(argv: string[]): number {
	const parsed = parseArgs(argv);
	if ("error" in parsed) {
		process.stderr.write(`omniroute import: ${parsed.error}\n`);
		return 2;
	}
	const outcome = runImport(parsed);
	if (outcome.stdout !== "") process.stdout.write(outcome.stdout);
	if (outcome.stderr !== "") process.stderr.write(outcome.stderr);
	return outcome.code;
}

const invokedAs = process.argv[1];
if (invokedAs !== undefined && resolve(invokedAs) === fileURLToPath(import.meta.url)) {
	process.exit(main(process.argv.slice(2)));
}
