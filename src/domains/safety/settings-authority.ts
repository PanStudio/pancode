// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import path from "node:path";
import { canonicalizePath } from "../../core/path-canonical.js";
import { isSameOrDescendant } from "../../core/path-containment.js";
import { COMMAND_SEPARATORS, type ShellToken, shellCommandArguments, splitSegments } from "../../core/shell-scan.js";
import { commandAssignments, setsVariablesAtRunTime } from "./command-pins.js";
import { readCommand } from "./command-reading.js";
import { heredocInertRedirectTokens, withoutDataHeredocBodies } from "./heredoc-scan.js";
import { INNER_SHELL_MAX_DEPTH, inlineShellScript, segmentShellScript } from "./shell-segments.js";

/**
 * PanCode's own settings, credentials and trust are the operator's. A model that
 * shells out to the settings CLI (`pancode configure --id ...`) saves
 * settings.yaml with no card and no diff; the sandbox refuses the write, and a
 * rerun with `unsandboxed: true` reached the safety judge, which allowed it
 * because the operator had asked for the setup. The model proposes a change
 * through configure_pancode instead, and the operator runs the credential commands.
 */
export const SETTINGS_AUTHORITY_RULE_ID = "settings-authority";

export const SETTINGS_AUTHORITY_REASON =
	"PanCode's settings, credentials and trust, the operator's tasks and an arena's votes change only through the operator: propose a settings change with configure_pancode, which shows the operator the exact diff, and ask the operator to run credential commands such as `pancode auth login` themselves. A command for a scratch home inside the workspace or a scratch root runs when it is one plain command (no pipe, chain, heredoc or substitution) prefixed with literal absolute `PANCODE_CONFIG_DIR`, `PANCODE_DATA_DIR` and `PANCODE_STATE_DIR` paths";

const LAUNCHER_PATH = /(?:^|\/)pancode[^/]*\/(?:.*\/)?(?:dist\/cli\/index\.js|src\/cli\/index\.ts|bin\/pancode\.cjs)$/u;
const PACKAGE_SPEC = /^pancode(?:@\S*)?$/u;
const HELP = new Set(["--help", "-h"]);
const REDIRECT = /^(?:\d*[<>]{1,2}[&|]?|&>>?|<<<?-?)$/u;
/**
 * FX-9: a word that may hand a here-document body to a shell the body scan does not see as its reader: a shell named
 * as an argument (`docker exec -i c sh`), a remote, login or privileged shell (`ssh node`, `su`, `sudo -s`).
 */
const BODY_SHELL_RUNNER =
	/^(?:(?:ba|da|z|k|mk|c|tc|a|fi|y|r)?sh|busybox|source|\.|eval|exec|xargs|ssh|su|runuser|sudo|doas|pkexec|docker|podman|kubectl|lxc|chroot|nsenter|machinectl|script|expect)$/u;

/** Whether a quoted here-document body may be skipped: no word outside the bodies may run one as shell. */
function bodiesStayData(script: string): boolean {
	return !readCommand(script).bodyless.some((token) => {
		if (token.operator) return false;
		const word = token.value.replace(/^['"]|['"]$/gu, "");
		return BODY_SHELL_RUNNER.test(word.slice(word.lastIndexOf("/") + 1));
	});
}

/** Deep token scan skipping quoted inert here-document bodies (FX-9), matching `scanShellLikeDeep(text, 0, true)`. */
function deepTokensSkippingInertHeredocs(text: string, depth = 0): ShellToken[] {
	const inert = heredocInertRedirectTokens(text);
	const tokens = [...(inert ?? readCommand(text).tokens)];
	if (depth >= INNER_SHELL_MAX_DEPTH) return tokens;
	const inner = tokens.flatMap((token) =>
		(token.substitutions ?? []).flatMap((script) => [
			{ value: ";", operator: true, quoted: false, start: token.start, end: token.start },
			...deepTokensSkippingInertHeredocs(script, depth + 1),
		]),
	);
	for (const segment of splitSegments(tokens)) {
		const script = segmentShellScript(shellCommandArguments(segment));
		if (typeof script === "string") {
			inner.push({ value: ";", operator: true, quoted: false, start: 0, end: 0 });
			for (const nested of deepTokensSkippingInertHeredocs(script, depth + 1)) inner.push(nested);
		}
	}
	return [...tokens, ...inner];
}

function isLauncher(token: ShellToken): boolean {
	const word = token.value.replace(/^['"]|['"]$/gu, "");
	// `PANCODE_HOME=/x/pancode` assigns a variable; only a word after it can launch.
	if (/^[A-Za-z_]\w*\+?=/u.test(word)) return false;
	const base = word.slice(word.lastIndexOf("/") + 1);
	if (base === "pancode" || base === "pancode.cjs") return true;
	if (PACKAGE_SPEC.test(word) || LAUNCHER_PATH.test(word)) return true;
	// `$(which pancode) configure` runs the launcher the substitution names.
	return (token.substitutions ?? []).some((script) => /\bpancode\b/u.test(script));
}

/** Root CLI options whose next argv token is their value, before subcommand dispatch (`src/cli/argv.ts`). */
export const PANCODE_ROOT_VALUE_FLAGS: ReadonlySet<string> = new Set([
	"--api-key",
	"--skill",
	"--autonomy",
	"--allow-tools",
	"--delegate-tools",
	"--deny-tools",
	"--session-file",
	"--max-context-tokens",
	"--connection",
	"--model",
	"--thinking",
	"--route",
	"--routes",
	"--config-dir",
	"--data-dir",
	"--state-dir",
	"--cache-dir",
]);

function stripLeadingGlobalFlags(args: ReadonlyArray<string>): ReadonlyArray<string> {
	let index = 0;
	while (index < args.length) {
		const arg = args[index];
		if (arg === undefined || !arg.startsWith("-")) break;
		if (arg === "--") return args.slice(index + 1);
		index += PANCODE_ROOT_VALUE_FLAGS.has(arg) ? 2 : 1;
	}
	return args.slice(index);
}

function positional(args: ReadonlyArray<string>, valueFlags: ReadonlySet<string> = new Set()): string[] {
	const words: string[] = [];
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];
		if (arg === undefined) continue;
		if (valueFlags.has(arg)) {
			index += 1;
			continue;
		}
		if (!arg.startsWith("-")) words.push(arg);
	}
	return words;
}

function targetsScope(args: ReadonlyArray<string>, scope: "project" | "user"): boolean {
	const flag = `--${scope}`;
	const inline = `--scope=${scope}`;
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];
		if (arg === flag || arg === inline) return true;
		if (arg === "--scope" && args[index + 1] === scope) return true;
	}
	return false;
}

function targetsProjectRoutesScope(args: ReadonlyArray<string>): boolean {
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];
		if (
			arg === "--project" ||
			arg === "--local" ||
			arg === "--scope=project" ||
			arg === "--scope=local" ||
			arg === "--scope=project.local"
		) {
			return true;
		}
		if (arg === "--scope") {
			const next = args[index + 1];
			if (next === "project" || next === "local" || next === "project.local") return true;
		}
	}
	return false;
}

function hasConfirmFlag(args: ReadonlyArray<string>): boolean {
	return args.includes("--yes") || args.includes("-y");
}

const CONFIG_VALUE_FLAGS = new Set(["--scope", "--hash"]);
const SCOPE_VALUE_FLAGS = new Set(["--scope"]);
const ROUTES_VALUE_FLAGS = new Set(["--scope", "--host", "--order", "--why"]);
const VERIFIERS_BOOLEAN_FLAGS = new Set(["--yes", "-y", "--json"]);

/** First positional verb of `pancode verifiers`, skipping every `--flag value` option `verifiers.ts` accepts before it. */
function verifiersVerb(args: ReadonlyArray<string>): string | undefined {
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];
		if (arg === undefined) continue;
		if (VERIFIERS_BOOLEAN_FLAGS.has(arg)) continue;
		if (arg.startsWith("--")) {
			if (!arg.includes("=")) index += 1;
			continue;
		}
		if (!arg.startsWith("-")) return arg;
	}
	return undefined;
}

/**
 * Whether the words after the launcher change settings, credentials, trust or
 * PanCode's own state, and whether that write targets the user home or the
 * workspace `.pancode/` tree (which relocating `PANCODE_*` does not isolate).
 */
function settingsMutationScope(args: ReadonlyArray<string>): "none" | "home" | "project" {
	if (args.some((arg) => arg === "--api-key" || arg.startsWith("--api-key="))) return "home";
	if (args.some((arg) => HELP.has(arg))) return "none";
	const subArgs = stripLeadingGlobalFlags(args);
	const [command, sub, third] = positional(subArgs);
	const scope = (): "home" | "project" => (targetsScope(subArgs, "project") ? "project" : "home");
	const home = (mutates: boolean): "none" | "home" => (mutates ? "home" : "none");
	switch (command) {
		case "configure": {
			// Bare `configure` is the setup wizard; only the listing forms read.
			const rest = subArgs.slice(subArgs.indexOf(command) + 1);
			return home(rest.length === 0 || !rest.every((arg) => ["--json", "--list", "--all"].includes(arg)));
		}
		case "connections":
			return home(
				sub === "profile"
					? third !== undefined && third !== "list" && third !== "bindings"
					: sub !== undefined && ["add", "use", "convert", "remove", "rename"].includes(sub),
			);
		case "auth":
			return home(sub === "login" || sub === "logout");
		case "config": {
			// `config set`, `config unset` and `config trust` accept `--scope` or `--hash` before the verb;
			// `config import` always writes user settings.yaml regardless of flags (274).
			const verb = positional(subArgs.slice(1), CONFIG_VALUE_FLAGS)[0];
			return verb === "import" ? "home" : verb === "trust" || verb === "set" || verb === "unset" ? scope() : "none";
		}
		case "routes": {
			const verb = positional(subArgs.slice(1), ROUTES_VALUE_FLAGS)[0];
			const mutates =
				verb === "set" ||
				verb === "clear" ||
				verb === "unset" ||
				verb === "use" ||
				(verb === "plan" && subArgs.includes("--apply"));
			return mutates ? (targetsProjectRoutesScope(subArgs) ? "project" : "home") : "none";
		}
		case "mcp":
			if (sub === undefined || !["trust", "untrust", "add", "remove", "login", "logout"].includes(sub)) return "none";
			// `mcp remove` without `--scope user` edits `.pancode/mcp.yaml` when the id is declared there.
			return sub === "remove" && !targetsScope(subArgs, "user") ? "project" : scope();
		case "systemone": {
			// `systemone` accepts `--scope <scope>` before the verb.
			const verb = positional(subArgs.slice(1), SCOPE_VALUE_FLAGS)[0];
			return verb === "use" || verb === "off" ? scope() : "none";
		}
		case "semantic":
			return sub === "configure" || sub === "qualify" || (sub === "inbox" && (third === "add" || third === "remove"))
				? scope()
				: "none";
		case "telemetry":
			return home(sub === "consent" && !(subArgs.includes("--list") && !subArgs.includes("--revoke")));
		case "interop":
			// `adopt` without `--yes`/`-y` only prints the plan on non-TTY; `--dry-run` writes nothing.
			// Project-scoped hooks and MCP servers still land in `.pancode/` even when `--user` is passed.
			return sub === "adopt" && !subArgs.includes("--dry-run") && hasConfirmFlag(subArgs) ? "project" : "none";
		case "fleet":
			return home(
				sub === "hosts" &&
					(third === "test"
						? subArgs.includes("--record")
						: third !== undefined && ["add", "remove", "setup", "install", "programs"].includes(third)),
			);
		case "verifiers": {
			const verb = verifiersVerb(subArgs.slice(1));
			return verb !== undefined && ["author", "add", "edit", "rename", "remove"].includes(verb) && hasConfirmFlag(subArgs)
				? "project"
				: "none";
		}
		case "tasks":
			// The operator taskboard is operator-only; an agent must not impersonate the operator via `pancode tasks add|hand`.
			return sub !== undefined && ["add", "edit", "reorder", "hand", "block", "unblock", "done", "remove"].includes(sub)
				? "project"
				: "none";
		case "arena":
			// The vote is the operator's own blind judgment, and it says who was who; a model may list, show and read standings.
			return subArgs.includes("vote") ? "project" : "none";
		case "doctor":
			return subArgs.includes("--fix") ? "project" : "none";
		case "programs":
			return home(sub === "install" || sub === "remove");
		case "reset":
		case "uninstall":
		case "upgrade":
			return home(!subArgs.includes("--dry-run"));
		default:
			return "none";
	}
}

/**
 * A home a launch may relocate PanCode into: never one of the session's own trees, always inside a tree the session
 * may write (the workspace and its scratch roots).
 */
export interface SettingsHomeScope {
	ownTrees: ReadonlyArray<string>;
	writableRoots: ReadonlyArray<string>;
}

const ROLE_VARIABLES = {
	config: "PANCODE_CONFIG_DIR",
	data: "PANCODE_DATA_DIR",
	state: "PANCODE_STATE_DIR",
} as const;
const HOME_VARIABLES: ReadonlyArray<string> = ["PANCODE_HOME", ...Object.values(ROLE_VARIABLES)];
/** A literal absolute path the shell assigns as written: no expansion, glob or quote. */
const LITERAL_ASSIGNMENT = /^([A-Z_]+)=(\/[^\s$`~*?[\]{}'"\\]*)$/u;

function inside(dir: string, roots: ReadonlyArray<string>, overlap: boolean): boolean {
	return roots.some((root) => {
		const trees = [path.resolve(root), canonicalizePath(root) ?? path.resolve(root)];
		return trees.some((tree) => isSameOrDescendant(dir, tree) || (overlap && isSameOrDescendant(tree, dir)));
	});
}

/**
 * Whether a settings launch runs against a PanCode home its own words place outside the session's trees (lane
 * pc-rc2, maintainer 2026-11-25): its prefix assigns PANCODE_CONFIG_DIR, or PANCODE_HOME while the session sets no
 * PANCODE_CONFIG_DIR, to a literal absolute path, the line assigns those variables nowhere else and sets none at run
 * time, and the config, data and state trees the launch resolves are each inside the workspace or a scratch root and
 * clear of the session's own trees. Such a launch is a write into that directory, which path policy judges.
 */
function relocatedLaunch(prefix: ReadonlyArray<ShellToken>, command: string, scope: SettingsHomeScope): boolean {
	const assigned = new Map<string, string>();
	for (const token of prefix) {
		if (token.operator || token.quoted || (token.substitutions?.length ?? 0) > 0) continue;
		const match = LITERAL_ASSIGNMENT.exec(token.value);
		if (match?.[1] !== undefined && match[2] !== undefined && HOME_VARIABLES.includes(match[1]))
			assigned.set(match[1], match[2]);
	}
	const inherited = (name: string): string | undefined => process.env[name]?.trim() || undefined;
	if (!assigned.has(ROLE_VARIABLES.config) && !(assigned.has("PANCODE_HOME") && !inherited(ROLE_VARIABLES.config)))
		return false;
	if (
		setsVariablesAtRunTime(command) ||
		commandAssignments(command).some(({ name, text }) => HOME_VARIABLES.includes(name) && assigned.get(name) !== text)
	)
		return false;
	const value = (name: string): string | undefined => assigned.get(name) ?? inherited(name);
	const home = value("PANCODE_HOME");
	return Object.entries(ROLE_VARIABLES).every(([role, name]) => {
		const dir = value(name) ?? (home === undefined ? undefined : path.join(home, role));
		if (dir === undefined || !path.isAbsolute(dir)) return false;
		const resolved = canonicalizePath(dir) ?? path.resolve(dir);
		return !inside(resolved, scope.ownTrees, true) && inside(resolved, scope.writableRoots, false);
	});
}

/**
 * Whether the line is one simple command: no separator, newline, substitution, process substitution or
 * here-document. The relocation check resolves links when the line is judged, so nothing else on the line may run
 * first and move the home it names (`ln -s <session config> /gym/h && PANCODE_CONFIG_DIR=/gym/h ...`, pc-rc2).
 */
function singleCommand(command: string): boolean {
	if (/\n|<<|`|\$\(|[<>]\(/u.test(command)) return false;
	return !readCommand(command).tokens.some((token) => token.operator && COMMAND_SEPARATORS.has(token.value));
}

/**
 * True when a shell command runs PanCode's own CLI in a form that changes its
 * settings, credentials or trust. Read forms (`configure --json`, `connections`,
 * `auth status`, `config inspect`, any `--help`) stay allowed. The launcher is
 * found by name, package spec or source path, behind env assignments, wrappers,
 * substitutions and `sh -c` scripts, so autotools `./configure` never matches.
 * With `homes`, a launch its own prefix relocates out of the session's trees
 * ({@link relocatedLaunch}) is not one.
 */
export function settingsMutationMatch(
	command: string,
	homes: SettingsHomeScope | null = null,
): { offset?: number } | null {
	const inline = inlineShellScript(command);
	const scripts = inline !== null && inline !== command ? [command, inline] : [command];
	for (const script of scripts) {
		const staysData = bodiesStayData(script);
		const scanned =
			staysData && withoutDataHeredocBodies(script, "all", "rails") === script
				? withoutDataHeredocBodies(script, "all", "trust")
				: script;
		const reading = readCommand(scanned);
		const sameSource = script === command && scanned === command;
		const topLevelCount = sameSource
			? ((staysData ? heredocInertRedirectTokens(scanned) : null) ?? reading.tokens).length
			: 0;
		let segment: ShellToken[] = [];
		const check = (topLevel: boolean): { offset?: number } | null => {
			const index = segment.findIndex(isLauncher);
			const mutationScope =
				index >= 0
					? settingsMutationScope(segment.slice(index + 1).map((token) => token.value.replace(/^['"]|['"]$/gu, "")))
					: "none";
			const hit =
				mutationScope !== "none" &&
				!(
					mutationScope === "home" &&
					homes !== null &&
					script === command &&
					singleCommand(command) &&
					relocatedLaunch(segment.slice(0, index), command, homes)
				);
			const launcher = segment[index];
			segment = [];
			if (!hit || launcher === undefined) return null;
			return sameSource && topLevel ? { offset: launcher.start } : {};
		};
		let redirectTarget = false;
		const deepTokens = staysData ? deepTokensSkippingInertHeredocs(scanned) : reading.deep;
		// FX-9 / F1: a quoted or inert unquoted prose here-document body no shell can run is data, not a launch.
		for (let i = 0; i < deepTokens.length; i += 1) {
			const token = deepTokens[i];
			if (token === undefined) continue;
			if (token.operator && REDIRECT.test(token.value)) {
				// `2>&1` and `>out.json` belong to the command: drop the fd number and the target word.
				if (/^\d+$/u.test(segment.at(-1)?.value ?? "")) segment.pop();
				redirectTarget = true;
				continue;
			}
			if (token.operator) {
				redirectTarget = false;
				const found = check(i <= topLevelCount);
				if (found !== null) return found;
				continue;
			}
			if (redirectTarget) {
				redirectTarget = false;
				continue;
			}
			segment.push(token);
		}
		const found = check(deepTokens.length <= topLevelCount);
		if (found !== null) return found;
	}
	return null;
}

export function invokesSettingsMutation(command: string, homes: SettingsHomeScope | null = null): boolean {
	return settingsMutationMatch(command, homes) !== null;
}
