// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { basenameToken, commandTokenIndex } from "./command-token.js";
import { PANCODE_ROOT_VALUE_FLAGS } from "./settings-authority.js";
import {
	COMMAND_SEPARATORS,
	SHELL_WRITE_REDIRECTIONS,
	type ShellToken,
	scanShellLike,
	shellCommandArguments,
	splitSegments,
} from "./shell-scan.js";
import { expandedShellSegments, INNER_SHELL_MAX_DEPTH, segmentShellScript } from "./shell-segments.js";

type PancodeResource = "skills" | "hub" | "plugins" | "extensions" | "interop" | "archive";

function parsePancodeResourceArgs(
	argv: ReadonlyArray<string>,
	allowWrappers: boolean,
): { resource: PancodeResource; args: string[] } | null {
	const index = commandTokenIndex(argv);
	if (index === null || (!allowWrappers && index !== 0)) return null;
	let args = argv.slice(index);
	const executable = basenameToken(args[0]);
	if (allowWrappers && (executable === "npx" || (executable === "npm" && args[1] === "exec"))) {
		args = args.slice(executable === "npm" ? 2 : 1);
		while (args[0]?.startsWith("-")) args = args.slice(1);
	}
	const program = args[0] ?? "";
	if (allowWrappers && (basenameToken(program) === "node" || basenameToken(program) === "tsx")) {
		// The checked-in and built entry points are also operator CLIs.
		if (!/(?:^|\/)(?:src|dist)\/cli\/index\.(?:js|ts)$/.test(args[1] ?? "")) return null;
		args = args.slice(2);
	} else if (
		allowWrappers ? /^pancode(?:@[^/]+)?$/.test(program) || basenameToken(program) === "pancode" : program === "pancode"
	) {
		args = args.slice(1);
	} else return null;
	if (args.includes("--version") || args.includes("-v")) return null;
	let rootHelp = false;
	let firstRootFlag: string | undefined;
	while (args[0]?.startsWith("-")) {
		const flag = args[0];
		// Startup flags are consumed before dispatch. Help is terminal only
		// when it is the first flag left in the root dispatcher's argv.
		if (flag === "--all" || flag === "--help" || flag === "-h") firstRootFlag ??= flag;
		rootHelp = firstRootFlag === "--help" || firstRootFlag === "-h";
		args = args.slice(PANCODE_ROOT_VALUE_FLAGS.has(flag) ? 2 : 1);
	}
	if (rootHelp) return null;
	// `pancode dev archive` dispatches to `pancode archive`.
	if (args[0] === "dev" && args[1] === "archive") args = args.slice(1);
	if (
		args[0] !== "skills" &&
		args[0] !== "hub" &&
		args[0] !== "plugins" &&
		args[0] !== "extensions" &&
		args[0] !== "interop" &&
		args[0] !== "archive"
	)
		return null;
	return { resource: args[0], args: args.slice(1) };
}

function hasFileWriteRedirection(tokens: ReadonlyArray<ShellToken>): boolean {
	for (let index = 0; index < tokens.length; index += 1) {
		const token = tokens[index];
		if (!token?.operator || !SHELL_WRITE_REDIRECTIONS.has(token.value)) continue;
		const target = tokens[index + 1];
		// Allow plain fd duplication (`2>&1`, `>&-`), which writes no file.
		if (token.value === ">&" && target && !target.operator && !target.quoted && /^(?:\d+|-)$/u.test(target.value))
			continue;
		return true;
	}
	return false;
}

/**
 * True when `command` is one bare `pancode hub` or `pancode archive import`
 * mutation with no chaining, command substitution, hidden quoting, leading env
 * assignments or file write redirections. Such commands write `.pancode/` and
 * PanCode's state/config dirs, which the main sandbox binds read-only.
 */
export function isStandaloneHubStateMutation(command: string): boolean {
	if (/[\r\n]/u.test(command)) return false;
	const tokens = scanShellLike(command);
	if (tokens.length === 0) return false;
	for (const token of tokens) {
		if (token.unterminated || token.hiddenContent || token.substitutions?.length) return false;
		if (token.operator && COMMAND_SEPARATORS.has(token.value)) return false;
	}
	if (hasFileWriteRedirection(tokens)) return false;
	const parsed = parsePancodeResourceArgs(shellCommandArguments(tokens), false);
	if (parsed === null || (parsed.resource !== "hub" && parsed.resource !== "archive")) return false;
	return resourceCliMutatesSkills(parsed.resource, parsed.args, true);
}

/**
 * True when `command` chains multiple commands or uses pipes, subshells, or
 * command/process substitution (`;`, `&&`, `||`, `|`, `&`, `(`, `)`, newline
 * command separation, `$(...)`, backticks, `<(...)`, `>(...)`), including
 * inside a `sh -c` wrapper.
 */
export function hasChainedHubOperators(command: string, depth = 0): boolean {
	const tokens = scanShellLike(command);
	for (const token of tokens) {
		if (token.substitutions?.length) return true;
		if (token.operator && COMMAND_SEPARATORS.has(token.value)) return true;
	}
	const segments = splitSegments(tokens);
	if (segments.length > 1) return true;
	const only = segments[0];
	if (only === undefined || depth >= INNER_SHELL_MAX_DEPTH) return false;
	const inner = segmentShellScript(shellCommandArguments(only));
	return typeof inner === "string" && hasChainedHubOperators(inner, depth + 1);
}

/** Recognizable operator CLI installation paths invoked through a model shell.
 * This is command inspection, not confinement of arbitrary scripts or aliases.
 * `excludeHub` keeps only the hard-blocked verbs. Without it the result also
 * covers the verbs that ask the operator under the default posture: the hub,
 * a share import and the extension authoring verbs that execute package code.
 */
export function invokesPancodeSkillMutation(command: string, excludeHub = false): boolean {
	for (const segment of expandedShellSegments(command)) {
		const parsed = parsePancodeResourceArgs(shellCommandArguments(segment), true);
		if (parsed === null) continue;
		if (excludeHub && parsed.resource === "hub") continue;
		if (resourceCliMutatesSkills(parsed.resource, parsed.args, !excludeHub)) return true;
	}
	return false;
}

function resourceCliMutatesSkills(
	resource: "skills" | "hub" | "plugins" | "extensions" | "interop" | "archive",
	args: ReadonlyArray<string>,
	confirmable: boolean,
): boolean {
	// Both resource parsers accept flags before the verb. Consume their value
	// options so a catalog path called --yes or --help is not treated as a flag.
	const valueOptions =
		resource === "skills"
			? ["--name", "--category", "--scenario", "--workspace", "--timeout"]
			: resource === "archive"
				? ["--out"]
				: resource === "extensions"
					? ["--kind", "--from", "--model", "--session-tokens"]
					: ["--kind", "--from"];
	let verb: string | undefined;
	let confirmed = false;
	let dryRun = false;
	let assignsExtensionService = false;
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];
		if (arg === undefined) continue;
		if (resource === "extensions" && (arg === "--model" || arg.startsWith("--model=") || arg === "--clear")) {
			assignsExtensionService = true;
		}
		if (valueOptions.includes(arg)) {
			index += 1;
			continue;
		}
		if (arg === "--help" || arg === "-h") return false;
		if (arg === "--yes" || arg === "-y") confirmed = true;
		if (arg === "--dry-run") dryRun = true;
		if (!arg.startsWith("-")) verb ??= arg;
	}
	if (resource === "skills") return verb === "install" || verb === "update" || verb === "sync";
	// An archive import installs packages and writes resources from an archive the
	// model may have authored; its dry run only plans.
	if (resource === "archive") return confirmable && verb === "import" && !dryRun;
	if (resource === "plugins" || resource === "extensions") {
		if (["install", "update", "remove", "enable", "disable", "pin"].includes(verb ?? "")) return true;
		if (resource === "extensions" && verb === "services" && assignsExtensionService) return true;
		// Both authoring verbs run package code (startup registration, `*.test.ts`),
		// so they need the operator the way an install does.
		return resource === "extensions" && confirmable && (verb === "test" || verb === "validate");
	}
	if (resource === "interop") return verb === "adopt" && confirmed && !dryRun;
	// A package of any kind may carry skills or require a skill dependency.
	// A dry run builds the plan and writes nothing, so it never needs a confirmation.
	if (dryRun && HUB_DRY_RUN_VERBS.includes(verb ?? "")) return false;
	return HUB_MUTATION_VERBS.includes(verb ?? "");
}

/** The hub verbs that implement --dry-run (src/cli/hub.ts, src/cli/hub-import.ts). */
const HUB_DRY_RUN_VERBS = ["install", "import", "update", "enable", "disable", "remove", "package"];

const HUB_MUTATION_VERBS = [
	"install",
	"import",
	"update",
	"remove",
	"enable",
	"disable",
	"pin",
	"register",
	"package",
	"sync",
	"push",
	"remote",
];
