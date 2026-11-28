// Provider logo SVGs vendored from @lobehub/icons-static-svg@1.106.0
// (MIT, see LICENSE.txt). Keys cover provider ids and catalog `logo` slugs.
import alibaba from "./alibaba.svg";
import antigravity from "./antigravity.svg";
import anthropic from "./anthropic.svg";
import cerebras from "./cerebras.svg";
import claude from "./claude.svg";
import codex from "./codex.svg";
import cohere from "./cohere.svg";
import deepinfra from "./deepinfra.svg";
import deepseek from "./deepseek.svg";
import devin from "./devin.svg";
import fireworks from "./fireworks.svg";
import gemini from "./gemini.svg";
import githubcopilot from "./githubcopilot.svg";
import google from "./google.svg";
import groq from "./groq.svg";
import huggingface from "./huggingface.svg";
import hyperbolic from "./hyperbolic.svg";
import kimi from "./kimi.svg";
import minimax from "./minimax.svg";
import mistral from "./mistral.svg";
import moonshot from "./moonshot.svg";
import novita from "./novita.svg";
import nvidia from "./nvidia.svg";
import opencode from "./opencode.svg";
import openai from "./openai.svg";
import openrouter from "./openrouter.svg";
import perplexity from "./perplexity.svg";
import sambanova from "./sambanova.svg";
import siliconcloud from "./siliconcloud.svg";
import together from "./together.svg";
import xai from "./xai.svg";
import zai from "./zai.svg";
import zhipu from "./zhipu.svg";

const FILES: Record<string, string> = {
	alibaba,
	antigravity,
	anthropic,
	cerebras,
	claude,
	codex,
	cohere,
	deepinfra,
	deepseek,
	devin,
	fireworks,
	gemini,
	githubcopilot,
	google,
	groq,
	huggingface,
	hyperbolic,
	kimi,
	minimax,
	mistral,
	moonshot,
	novita,
	nvidia,
	opencode,
	openai,
	openrouter,
	perplexity,
	sambanova,
	siliconcloud,
	together,
	xai,
	zai,
	zhipu,
};

// Provider id (or catalog logo slug) -> bundled SVG markup.
const ALIASES: Record<string, string> = {
	// Provider ids.
	antigravity: "antigravity",
	"claude-code": "claude",
	codex: "codex",
	copilot: "githubcopilot",
	kimi: "kimi",
	xai: "xai",
	"xai-api": "xai",
	devin: "devin",
	openai: "openai",
	anthropic: "anthropic",
	openrouter: "openrouter",
	groq: "groq",
	deepseek: "deepseek",
	mistral: "mistral",
	together: "together",
	fireworks: "fireworks",
	cerebras: "cerebras",
	gemini: "gemini",
	moonshot: "moonshot",
	zai: "zai",
	bigmodel: "zhipu",
	minimax: "minimax",
	alibaba: "alibaba",
	siliconflow: "siliconcloud",
	huggingface: "huggingface",
	perplexity: "perplexity",
	cohere: "cohere",
	deepinfra: "deepinfra",
	novita: "novita",
	hyperbolic: "hyperbolic",
	sambanova: "sambanova",
	nvidia: "nvidia",
	"opencode-go": "opencode",
	"opencode-zen": "opencode",
	// Catalog logo slugs.
	google: "google",
	claude: "claude",
	githubcopilot: "githubcopilot",
	opencode: "opencode",
};

export function logoSvg(key: string | undefined): string | null {
	if (key === undefined || key === "") return null;
	const file = ALIASES[key] ?? key;
	return FILES[file] ?? null;
}
