// Builds the mihomo config.yaml Switchyard runs. Only traffic Switchyard
// explicitly routes to mihomo's mixed port reaches it. A top-level select group
// defaults to the url-test auto group and lets Settings pin any exact node.

export const NODES_GROUP = "switchyard";
export const AUTO_NODES_GROUP = "switchyard-auto";
export const SUBSCRIPTION_PROVIDER = "subscription";
export const SECONDARY_SUBSCRIPTION_PROVIDER = "subscription-secondary";
// The url-test probe: the endpoint the nodes exist to reach.
export const PROBE_URL = "https://integrate.api.nvidia.com/v1/models";
// Mihomo probes with HEAD; NVIDIA's GET-only model endpoint can return 405.
export const PROBE_STATUS = "200/401/405";

export type MihomoConfigInput = {
	mixedPort: number;
	controllerPort: number;
	secret: string;
	subscriptionUrl: string | null;
	secondarySubscriptionUrl?: string | null;
	filter: string;
	excludeFilter: string;
};

// A JSON string is a valid YAML double-quoted scalar, which keeps emoji,
// colons, '#' and quotes in node filters and URLs literal.
const q = (value: string): string => JSON.stringify(value);

export function buildMihomoConfig(input: MihomoConfigInput): string {
	const feeds = [
		[SUBSCRIPTION_PROVIDER, input.subscriptionUrl, "[1] "],
		[SECONDARY_SUBSCRIPTION_PROVIDER, input.secondarySubscriptionUrl ?? null, "[2] "],
	] as const;
	const providers = feeds.flatMap(([id, url, prefix]) => url === null ? [] : [{ id, url, prefix }]);
	const useProviders = `[${providers.map(({ id }) => q(id)).join(", ")}]`;
	const lines = [
		`port: ${input.mixedPort}`,
		`bind-address: ${q("127.0.0.1")}`,
		"allow-lan: false",
		"mode: rule",
		"log-level: warning",
		"ipv6: false",
		`external-controller: ${q(`127.0.0.1:${input.controllerPort}`)}`,
		`secret: ${q(input.secret)}`,
		"geo-auto-update: false",
		"proxy-providers:",
		...providers.flatMap(({ id, url, prefix }) => [
			`  ${id}:`,
			"    type: http",
			`    url: ${q(url)}`,
			`    proxy: ${q("DIRECT")}`,
			"    size-limit: 4194304",
			`    path: ${q(`./${id}.yaml`)}`,
			"    interval: 3600",
			...(input.filter === "" ? [] : [`    filter: ${q(input.filter)}`]),
			...(input.excludeFilter === "" ? [] : [`    exclude-filter: ${q(input.excludeFilter)}`]),
			`    exclude-type: ${q("http|direct")}`,
			...(providers.length === 1 ? [] : ["    override:", `      additional-prefix: ${q(prefix)}`]),
			"    health-check:",
			"      enable: true",
			`      url: ${q(PROBE_URL)}`,
			"      interval: 60",
			"      lazy: false",
			`      expected-status: ${q(PROBE_STATUS)}`,
		]),
		"proxy-groups:",
		`  - name: ${q(AUTO_NODES_GROUP)}`,
		"    type: url-test",
		`    empty-fallback: ${q("REJECT")}`,
		`    use: ${useProviders}`,
		`    url: ${q(PROBE_URL)}`,
		"    interval: 60",
		`    expected-status: ${q(PROBE_STATUS)}`,
		"    tolerance: 100",
		"    lazy: false",
		`  - name: ${q(NODES_GROUP)}`,
		"    type: select",
		`    empty-fallback: ${q("REJECT")}`,
		`    proxies: [${q(AUTO_NODES_GROUP)}]`,
		`    use: ${useProviders}`,
		"rules:",
		`  - ${q(`MATCH,${NODES_GROUP}`)}`,
	];
	return `${lines.join("\n")}\n`;
}
