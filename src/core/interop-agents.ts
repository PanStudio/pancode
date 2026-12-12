// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import path from "node:path";
import type { InteropAgentId, InteropAgentKind, InteropInventoryLayout } from "../domains/interop/types.js";
import { relativePathEscapes } from "./path-containment.js";
import { explicitAgentHome, interopUserHome } from "./xdg.js";

export const INTEROP_REVIEW = "/hub interop";

const skill = { path: "skills", kind: "skill" as const, extensions: [".md"] };
const agent = { path: "agents", kind: "agent" as const, extensions: [".md", ".toml"] };
const prompt = (path: string, ext = ".md") => ({ path, kind: "prompt" as const, extensions: [ext] });
const hooks = (path: string) => ({ path, kind: "hook" as const, key: "hooks" });
const mcp = (path: string, key = "mcpServers") => ({ path, kind: "mcp" as const, key });
const MARKDOWN_ROOTS = [skill, agent, prompt("commands")];
const OPENCODE_CONFIGS = [mcp("opencode.json", "mcp"), mcp("opencode.jsonc", "mcp")];
const INVENTORIES: Partial<Record<InteropAgentId, InteropInventoryLayout>> = {
	"claude-code": {
		userDeclarations: [mcp(".claude.json")],
		projectDeclarations: [mcp(".mcp.json")],
		userRoot: ".claude",
		userInstructions: ["CLAUDE.md"],
		homeEnv: "CLAUDE_CONFIG_DIR",
		projectRoots: [".claude"],
		roots: [...MARKDOWN_ROOTS, { path: "output-styles", kind: "output-style", extensions: [".md"] }],
		declarations: [hooks("settings.json"), hooks("settings.local.json"), hooks("hooks/hooks.json"), mcp(".mcp.json")],
		pluginManifests: ["plugin.json", ".claude-plugin/plugin.json"],
		installedRegistry: "plugins/installed_plugins.json",
	},
	codex: {
		settingsRegistry: "codex",
		cacheMarketplace: true,
		userRoot: ".codex",
		userInstructions: ["AGENTS.md"],
		homeEnv: "CODEX_HOME",
		projectRoots: [".codex"],
		roots: [skill, agent, prompt("prompts")],
		declarations: [mcp("config.toml", "mcp_servers"), mcp("mcp.json"), hooks("hooks.json"), hooks("hooks/hooks.json")],
		pluginDirs: ["plugins/cache"],
		pluginManifests: ["plugin.json", ".codex-plugin/plugin.json"],
	},
	antigravity: {
		settingsRegistry: "antigravity",
		userRoot: ".gemini/antigravity-cli",
		homeEnv: "ANTIGRAVITY_HOME",
		projectRoots: [".agents"],
		roots: MARKDOWN_ROOTS,
		declarations: [hooks("hooks.json"), mcp("mcp_config.json")],
		pluginDirs: ["plugins"],
		pluginManifests: ["plugin.json"],
	},
	copilot: {
		settingsRegistry: "copilot",
		userRoot: ".copilot",
		userInstructions: ["copilot-instructions.md"],
		homeEnv: "COPILOT_HOME",
		projectRoots: [".github", ".copilot"],
		projectDeclarations: [mcp(".mcp.json")],
		roots: [...MARKDOWN_ROOTS, prompt("prompts"), { path: "hooks", kind: "hook", extensions: [".json"] }],
		declarations: [
			mcp("mcp-config.json"),
			mcp("mcp.json"),
			mcp(".mcp.json"),
			hooks("settings.json"),
			hooks("copilot/settings.json"),
		],
		pluginDirs: ["installed-plugins", "plugins"],
		pluginManifests: ["plugin.json", ".claude-plugin/plugin.json"],
	},
	opencode: {
		projectDeclarations: OPENCODE_CONFIGS,
		xdgConfigSubdir: "opencode",
		userRoot: ".config/opencode",
		homeEnv: "OPENCODE_CONFIG_DIR",
		projectRoots: [".opencode"],
		roots: [
			...MARKDOWN_ROOTS,
			{ ...agent, path: "agent" },
			prompt("command"),
			{ path: "plugins", kind: "executable", extensions: [".js", ".ts", ".mjs"] },
			{ path: "tools", kind: "executable", extensions: [".js", ".ts"] },
		],
		declarations: OPENCODE_CONFIGS,
	},
	gemini: {
		userRoot: ".gemini",
		userInstructions: ["GEMINI.md"],
		homeEnv: "GEMINI_CLI_HOME",
		projectRoots: [".gemini"],
		roots: [skill, agent, prompt("commands", ".toml")],
		declarations: [mcp("settings.json"), hooks("settings.json")],
	},
	cursor: {
		userRoot: ".cursor",
		projectRoots: [".cursor"],
		roots: MARKDOWN_ROOTS,
		declarations: [mcp("mcp.json"), hooks("hooks.json")],
	},
	pi: {
		userRoot: ".pi/agent",
		userInstructions: ["AGENTS.md"],
		projectRoots: [".pi"],
		roots: [
			skill,
			agent,
			prompt("prompts"),
			{ path: "extensions", kind: "executable", extensions: [".js", ".ts", ".mjs"] },
		],
		declarations: [],
	},
	windsurf: {
		userRoot: ".codeium/windsurf",
		userInstructions: ["memories/global_rules.md", "global_rules.md"],
		projectRoots: [".windsurf"],
		roots: [skill, prompt("workflows")],
		declarations: [mcp("mcp_config.json"), hooks("hooks.json")],
	},
	cline: {
		userRoot: ".cline",
		homeEnv: "CLINE_DIR",
		additionalUserRoots: ["Documents/Cline"],
		projectRoots: [".cline", ".clinerules"],
		roots: [skill, agent, prompt("workflows")],
		declarations: [mcp("data/settings/cline_mcp_settings.json")],
	},
	agents: {
		userRoot: ".agents",
		userInstructions: ["AGENTS.md"],
		projectRoots: [".agents"],
		roots: [skill],
		declarations: [],
	},
};

/**
 * The known agents, in preference order. Order is load-bearing: equal-precedence
 * skill roots break their tie by this index rather than by path spelling, so a
 * symlinked skill resolves to the same winner on every machine.
 */
export const INTEROP_AGENT_KINDS: ReadonlyArray<InteropAgentKind> = [
	{
		id: "claude-code",
		label: "Claude Code",
		binaryNames: ["claude"],
		userDir: ".claude",
		projectDir: ".claude",
		userSkillRoot: ".claude/skills",
		projectSkillRoot: ".claude/skills",
		userPromptRoot: ".claude/commands",
		projectPromptRoot: ".claude/commands",
		instructionFiles: ["CLAUDE.md", ".claude/CLAUDE.md"],
		acp: {
			command: "npx",
			args: ["-y", "@agentclientprotocol/claude-agent-acp@0.86.0"],
			npmPackage: "@agentclientprotocol/claude-agent-acp",
			npmPackageBin: "claude-agent-acp",
		},
		headlessRuntimeId: "claude-code",
		adoptionProvider: "claude-code",
		skillSource: "claude",
	},
	{
		id: "codex",
		label: "Codex",
		binaryNames: ["codex"],
		userDir: ".codex",
		projectDir: ".codex",
		userSkillRoot: ".codex/skills",
		projectSkillRoot: ".codex/skills",
		userPromptRoot: ".codex/prompts",
		projectPromptRoot: ".codex/prompts",
		instructionFiles: ["AGENTS.md", "CODEX.md", ".codex/AGENTS.md"],
		acp: {
			command: "npx",
			args: ["-y", "@agentclientprotocol/codex-acp@2.1.1"],
			npmPackage: "@agentclientprotocol/codex-acp",
			npmPackageBin: "codex-acp",
		},
		headlessRuntimeId: "codex-cli",
		adoptionProvider: "codex",
		skillSource: "codex",
	},
	{
		id: "opencode",
		label: "OpenCode",
		binaryNames: ["opencode"],
		userDir: ".config/opencode",
		projectDir: ".opencode",
		userSkillRoot: ".config/opencode/skills",
		projectSkillRoot: ".opencode/skills",
		userPromptRoot: ".config/opencode/command",
		projectPromptRoot: ".opencode/command",
		instructionFiles: [],
		acp: { command: "opencode", args: ["acp", "--cwd", "."] },
		headlessRuntimeId: "opencode-cli",
		adoptionProvider: "opencode",
		skillSource: "opencode",
	},
	{
		id: "gemini",
		label: "Gemini",
		binaryNames: ["gemini"],
		userDir: ".gemini",
		projectDir: ".gemini",
		instructionFiles: ["GEMINI.md", ".gemini/GEMINI.md"],
		adoptionProvider: "gemini",
	},
	{
		id: "copilot",
		label: "GitHub Copilot",
		binaryNames: ["copilot"],
		userDir: ".copilot",
		userSkillRoot: ".copilot/skills",
		projectSkillRoot: ".github/skills",
		instructionFiles: [".github/copilot-instructions.md"],
		ruleDirs: [{ path: ".github/instructions", suffixes: [".instructions.md"], depth: 2 }],
		acp: { command: "copilot", args: ["--acp"] },
		adoptionProvider: "copilot",
		skillSource: "copilot",
	},
	{
		id: "cursor",
		label: "Cursor",
		binaryNames: ["cursor-agent"],
		userDir: ".cursor",
		projectDir: ".cursor",
		instructionFiles: [],
		rootInstructionFiles: [".cursorrules"],
		ruleDirs: [{ path: ".cursor/rules", suffixes: [".md", ".mdc"], depth: 0 }],
		adoptionProvider: "cursor",
	},
	{
		id: "antigravity",
		label: "Antigravity CLI",
		binaryNames: ["agy"],
		userDir: ".gemini/antigravity-cli",
		legacyUserDirs: [".antigravitycli", ".gemini/config"],
		projectDir: ".gemini/antigravity-cli",
		legacyProjectDirs: [".antigravitycli"],
		instructionFiles: [],
		// Shares the CLI's own login and store: agy keeps app data at <gemini-dir>/<app-data-dir>, here
		// ~/.gemini/antigravity-cli. An isolated profile is an entry pointing these flags elsewhere. PanCode expands `~`
		// at launch (core/antigravity-profile.ts); agy never sees it.
		acp: {
			command: "agy",
			args: ["acp", "--gemini-dir", "~/.gemini", "--app-data-dir", "antigravity-cli"],
		},
		versionProbe: false,
	},
	{
		id: "pi",
		label: "Pi CLI",
		binaryNames: ["pi"],
		userDir: ".pi/agent",
		projectDir: ".pi",
		instructionFiles: ["AGENTS.md"],
		headlessRuntimeId: "pi-cli",
	},
	{
		id: "windsurf",
		label: "Windsurf",
		binaryNames: ["windsurf"],
		userDir: ".codeium/windsurf",
		projectDir: ".windsurf",
		instructionFiles: [],
		rootInstructionFiles: [".windsurfrules"],
		ruleDirs: [{ path: ".windsurf/rules", suffixes: [".md"], depth: 0 }],
		adoptionProvider: "windsurf",
	},
	{
		id: "cline",
		label: "Cline",
		binaryNames: ["cline"],
		userDir: ".cline",
		legacyUserDirs: ["Documents/Cline"],
		projectDir: ".cline",
		legacyProjectDirs: [".clinerules"],
		instructionFiles: [],
		rootInstructionFiles: [".clinerules"],
		ruleDirs: [
			{ path: ".clinerules", suffixes: [".md", ".txt"], depth: 0 },
			{ path: ".cline/rules", suffixes: [".md", ".txt"], depth: 0 },
		],
		adoptionProvider: "cline",
	},
	{
		id: "aider",
		label: "Aider",
		binaryNames: ["aider"],
		userDir: ".aider",
		instructionFiles: [],
		rootInstructionFiles: ["CONVENTIONS.md"],
		adoptionProvider: "aider",
	},
	{
		id: "agents",
		label: "Agent Skills",
		binaryNames: [],
		userDir: ".agents",
		projectDir: ".agents",
		userSkillRoot: ".agents/skills",
		projectSkillRoot: ".agents/skills",
		instructionFiles: [],
		adoptionProvider: "agents",
		skillSource: "agents",
	},
].map((kind) => ({
	...kind,
	...(INVENTORIES[kind.id as InteropAgentId] ? { inventory: INVENTORIES[kind.id as InteropAgentId] } : {}),
})) as ReadonlyArray<InteropAgentKind>;

const BY_ID = new Map<InteropAgentId, InteropAgentKind>(INTEROP_AGENT_KINDS.map((kind) => [kind.id, kind]));

export function interopAgentKind(id: InteropAgentId): InteropAgentKind | undefined {
	return BY_ID.get(id);
}

/**
 * The directory an agent itself reads as its user root: its home variable
 * (explicitAgentHome), else `$XDG_CONFIG_HOME/<xdgConfigSubdir>` for an agent
 * that follows XDG (opencode), else `<home>/<userRoot>`. Inventory, detection
 * and the skill and prompt loaders all resolve through this, so a skill the
 * inventory lists is one the loader loads. A null home (PANCODE_INTEROP_HOME=none)
 * yields undefined.
 */
export function interopAgentUserDir(
	layout: InteropInventoryLayout,
	home: string | null,
	env: NodeJS.ProcessEnv = process.env,
): string | undefined {
	const named = explicitAgentHome(layout.homeEnv, env);
	// GEMINI_CLI_HOME is the parent home that holds `.gemini`, unlike the other host vars which replace the root itself.
	if (named !== undefined) return layout.homeEnv === "GEMINI_CLI_HOME" ? path.join(named, layout.userRoot) : named;
	if (home === null) return undefined;
	// The XDG spec ignores a relative XDG_CONFIG_HOME.
	const xdg = env.XDG_CONFIG_HOME?.trim();
	return layout.xdgConfigSubdir && xdg && path.isAbsolute(xdg)
		? path.join(xdg, layout.xdgConfigSubdir)
		: path.join(home, layout.userRoot);
}

/**
 * Where one of an agent's user roots lives (`relative` is home-relative, such as
 * `.claude/skills`) and the directory that contains it, or null when PanCode reads
 * no foreign user roots. The agent's own home variable (CLAUDE_CONFIG_DIR,
 * CODEX_HOME, ...) or XDG_CONFIG_HOME for opencode moves every root under its
 * userRoot, the way the agent and inventory read it (interopAgentUserDir);
 * otherwise the root sits under interopUserHome. A caller that pins `home`
 * gets that home and no variable.
 */
export function interopUserRoot(
	kind: InteropAgentKind,
	relative: string,
	home?: string,
): { path: string; containment: string } | null {
	if (home !== undefined) return { path: path.join(home, relative), containment: home };
	const userHome = interopUserHome();
	const layout = kind.inventory;
	const agentDir = layout === undefined ? undefined : interopAgentUserDir(layout, userHome);
	// The default location keeps the home as containment; only a moved root is contained by itself.
	if (layout !== undefined && agentDir !== undefined && userHome !== null) {
		const root = path.resolve(agentDir);
		const inner = path.relative(layout.userRoot, relative);
		if (root !== path.resolve(userHome, layout.userRoot) && !relativePathEscapes(inner))
			return { path: path.join(root, inner), containment: root };
	}
	return userHome === null ? null : { path: path.join(userHome, relative), containment: userHome };
}

/** Rank of a skill source in the registry order; unknown sources sort last. */
export function interopSourceRank(source: string): number {
	const index = INTEROP_AGENT_KINDS.findIndex((kind) => kind.skillSource === source);
	return index === -1 ? INTEROP_AGENT_KINDS.length : index;
}

/**
 * Directories PanCode must never write into: every registered agent's own home
 * and project directory. PanCode reads these roots for skills, prompts, and rule
 * prose; it has no reason to author another agent's configuration.
 */
export function foreignAgentDirs(): ReadonlyArray<string> {
	const dirs: string[] = [];
	for (const kind of INTEROP_AGENT_KINDS) {
		dirs.push(`~/${kind.userDir}/`);
		for (const legacy of kind.legacyUserDirs ?? []) dirs.push(`~/${legacy}/`);
		if (kind.projectDir !== undefined) dirs.push(`${kind.projectDir}/`);
		for (const legacy of kind.legacyProjectDirs ?? []) dirs.push(`${legacy}/`);
	}
	return [...new Set(dirs)];
}
