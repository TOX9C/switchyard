// Public installed-app OAuth client metadata, copied verbatim from
// CLIProxyAPI internal/auth/claude/anthropic_auth.go and
// internal/auth/antigravity/{constants.go,misc/antigravity_version.go}.
// These ship inside the official clients; they are public values, not secrets
// we generate.

export const CLAUDE_CODE_CLIENT = {
	clientId: "9d1c250a-e61b-44d9-88ed-5944d1962f5e",
	authorizeUrl: "https://claude.ai/oauth/authorize",
	tokenUrl: "https://platform.claude.com/v1/oauth/token",
	redirectUri: "http://localhost:54545/callback",
	// Refresh scope (ClaudeOAuthScope in the reference).
	scope: "user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload",
	// Authorize scope adds the Console scope for new logins.
	authorizeScope:
		"org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload",
} as const;

export const ANTIGRAVITY_CLIENT = {
	clientId: "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com",
	clientSecret: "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",
	authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
	tokenUrl: "https://oauth2.googleapis.com/token",
	redirectUri: "http://localhost:51121/oauth-callback",
	scopes: [
		"https://www.googleapis.com/auth/cloud-platform",
		"https://www.googleapis.com/auth/userinfo.email",
		"https://www.googleapis.com/auth/userinfo.profile",
		"https://www.googleapis.com/auth/aicode",
		"https://www.googleapis.com/auth/cclog",
		"https://www.googleapis.com/auth/experimentsandconfigs",
	],
	// daily-cloudcode-pa serves both project discovery and generation.
	apiUrl: "https://daily-cloudcode-pa.googleapis.com",
} as const;

// Pinned fallback client identity from the reference. The reference refreshes
// this from the Antigravity Hub manifest; the pinned pair below is its
// documented fallback (antigravityFallbackVersion + mapped changelist).
export const ANTIGRAVITY_USER_AGENT =
	"antigravity/hub/2.34.0 (aidev_client; os_type=darwin; arch=arm64; cl=1026637980)";
export const ANTIGRAVITY_ONBOARD_USER_AGENT = `${ANTIGRAVITY_USER_AGENT} google-api-nodejs-client/10.3.0`;
export const ANTIGRAVITY_GOOG_API_CLIENT = "gl-node/22.21.1";
