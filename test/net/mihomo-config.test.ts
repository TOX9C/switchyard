import assert from "node:assert/strict";
import { test } from "node:test";
import { buildMihomoConfig, type MihomoConfigInput } from "../../src/net/mihomo-config.ts";

const base: MihomoConfigInput = {
	mixedPort: 7891,
	controllerPort: 9091,
	secret: "s3cret",
	subscriptionUrl: "https://sub.example.com/api?token=a&b=c#frag",
	filter: "🇺🇸",
	excludeFilter: "",
};

test("config routes through a select group defaulting to a url-test auto group over the subscription", () => {
	assert.equal(
		buildMihomoConfig(base),
		[
			"port: 7891",
			'bind-address: "127.0.0.1"',
			"allow-lan: false",
			"mode: rule",
			"log-level: warning",
			"ipv6: false",
			'external-controller: "127.0.0.1:9091"',
			'secret: "s3cret"',
			"geo-auto-update: false",
			"proxy-providers:",
			"  subscription:",
			"    type: http",
			'    url: "https://sub.example.com/api?token=a&b=c#frag"',
			'    proxy: "DIRECT"',
			"    size-limit: 4194304",
			'    path: "./subscription.yaml"',
			"    interval: 3600",
			'    filter: "🇺🇸"',
			'    exclude-type: "http|direct"',
			"    health-check:",
			"      enable: true",
			'      url: "https://integrate.api.nvidia.com/v1/models"',
			"      interval: 60",
			"      lazy: false",
			'      expected-status: "200/401/405"',
			"proxy-groups:",
			'  - name: "switchyard-auto"',
			"    type: url-test",
			'    empty-fallback: "REJECT"',
			'    use: ["subscription"]',
			'    url: "https://integrate.api.nvidia.com/v1/models"',
			"    interval: 60",
			'    expected-status: "200/401/405"',
			"    tolerance: 100",
			"    lazy: false",
			'  - name: "switchyard"',
			"    type: select",
			'    empty-fallback: "REJECT"',
			'    proxies: ["switchyard-auto"]',
			'    use: ["subscription"]',
			"rules:",
			'  - "MATCH,switchyard"',
			"",
		].join("\n"),
	);
});

test("an exclude filter is emitted only when set, and an empty filter is dropped", () => {
	const yaml = buildMihomoConfig({ ...base, filter: "", excludeFilter: "48e0fb8c" });
	assert.ok(!yaml.includes("    filter:"));
	assert.ok(yaml.includes('    exclude-filter: "48e0fb8c"\n'));
});

test("quotes, backslashes and YAML-special characters stay inside one scalar", () => {
	const yaml = buildMihomoConfig({ ...base, filter: '🇺🇸|"美国"\\d: #1', excludeFilter: "a\nb" });
	assert.ok(yaml.includes('    filter: "🇺🇸|\\"美国\\"\\\\d: #1"\n'));
	assert.ok(yaml.includes('    exclude-filter: "a\\nb"\n'));
});
