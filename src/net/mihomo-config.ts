// Builds the mihomo config.yaml Switchyard runs. Only traffic Switchyard
// explicitly routes to mihomo's mixed port reaches it, so one url-test group
// over the subscription's nodes is the whole rule set.

export const NODES_GROUP = "switchyard";
export const SUBSCRIPTION_PROVIDER = "subscription";
// The url-test probe: the endpoint the nodes exist to reach.
export const PROBE_URL = "https://integrate.api.nvidia.com/v1/models";
// Mihomo probes with HEAD; NVIDIA's GET-only model endpoint can return 405.
export const PROBE_STATUS = "200/401/405";

export type MihomoConfigInput = {
	mixedPort: number;
	controllerPort: number;
	secret: string;
	subscriptionUrl: string;
	filter: string;
	excludeFilter: string;
};

// A JSON string is a valid YAML double-quoted scalar, which keeps emoji,
// colons, '#' and quotes in node filters and URLs literal.
const q = (value: string): string => JSON.stringify(value);

export function buildMihomoConfig(input: MihomoConfigInput): string {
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
		`  ${SUBSCRIPTION_PROVIDER}:`,
		"    type: http",
		`    url: ${q(input.subscriptionUrl)}`,
		`    proxy: ${q("DIRECT")}`,
		"    size-limit: 4194304",
		`    path: ${q("./subscription.yaml")}`,
		"    interval: 3600",
		...(input.filter === "" ? [] : [`    filter: ${q(input.filter)}`]),
		...(input.excludeFilter === "" ? [] : [`    exclude-filter: ${q(input.excludeFilter)}`]),
		`    exclude-type: ${q("http|direct")}`,
		"    health-check:",
		"      enable: true",
		`      url: ${q(PROBE_URL)}`,
		"      interval: 60",
		"      lazy: false",
		`      expected-status: ${q(PROBE_STATUS)}`,
		"proxy-groups:",
		`  - name: ${q(NODES_GROUP)}`,
		"    type: url-test",
		`    empty-fallback: ${q("REJECT")}`,
		`    use: [${q(SUBSCRIPTION_PROVIDER)}]`,
		`    url: ${q(PROBE_URL)}`,
		"    interval: 60",
		`    expected-status: ${q(PROBE_STATUS)}`,
		"    tolerance: 100",
		"    lazy: false",
		"rules:",
		`  - ${q(`MATCH,${NODES_GROUP}`)}`,
	];
	return `${lines.join("\n")}\n`;
}
