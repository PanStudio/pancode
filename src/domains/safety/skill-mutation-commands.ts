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
	shellCommandWords,
	splitSegments,
} from "./shell-scan.js";
import { expandedShellSegments, INNER_SHELL_MAX_DEPTH, segmentShellScript } from "./shell-segments.js";

/** Hub verbs that write `.pancode/` or PanCode's state/config dirs and cannot succeed inside the sandbox. */
const UNCONTAINED_HUB_STATE_VERBS: ReadonlySet<string> = new Set([
	"install",
	"update",
	"remove",
	"enable",
	"disable",
	"pin",
	"import",
]);

function firstPositionalVerb(args: ReadonlyArray<string>, valueOptions: ReadonlyArray<string>): string | undefined {
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];
		if (arg === undefined) continue;
		if (valueOptions.includes(arg)) {
			index += 1;
			continue;
		}
		if (!arg.startsWith("-")) return arg;
	}
	return undefined;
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

/** True when `command` holds an unquoted character matching `chars` outside comments. */
function hasUnquotedMeta(command: string, chars: RegExp): boolean {
	let quote: "'" | '"' | null = null;
	for (let index = 0; index < command.length; index += 1) {
		const ch = command[index] ?? "";
		if (quote === "'") {
			if (ch === "'") quote = null;
			continue;
		}
		if (quote === '"') {
			if (ch === "\\" && index + 1 < command.length) index += 1;
			else if (ch === '"') quote = null;
			continue;
		}
		if (ch === "\\" && index + 1 < command.length) {
			index += 1;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			continue;
		}
		if (ch === "#" && (index === 0 || /\s/u.test(command[index - 1] ?? ""))) {
			while (index + 1 < command.length && command[index + 1] !== "\n") index += 1;
			continue;
		}
		if (chars.test(ch)) return true;
	}
	return false;
}

/**
 * True when `command` is one literal `pancode hub <install|update|remove|enable|disable|pin|import>`
 * or `pancode archive import` mutation with no `$`, backtick, newline, chaining,
 * unquoted glob/brace, hidden quoting, root flags, wrappers, leading env
 * assignments or file write redirections.
 */
export function isStandaloneHubStateMutation(command: string): boolean {
	if (/[$`\r\n]/u.test(command) || hasUnquotedMeta(command, /[*?[{]/u)) return false;
	const tokens = scanShellLike(command);
	if (tokens.length === 0) return false;
	for (const token of tokens) {
		if (token.unterminated || token.hiddenContent || token.substitutions?.length) return false;
		if (token.operator && COMMAND_SEPARATORS.has(token.value)) return false;
	}
	if (hasFileWriteRedirection(tokens)) return false;
	const argv = shellCommandArguments(tokens);
	if (argv[0] !== "pancode") return false;
	if (argv[1] === "hub") {
		const verb = firstPositionalVerb(argv.slice(2), ["--kind", "--from"]);
		if (verb === undefined || !UNCONTAINED_HUB_STATE_VERBS.has(verb)) return false;
	} else if (argv[1] === "archive") {
		if (firstPositionalVerb(argv.slice(2), ["--out"]) !== "import") return false;
	} else {
		return false;
	}
	return invokesPancodeSkillMutation(command);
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

interface ParsedPancodeInvocation {
	resource: string;
	args: ShellToken[];
	braceResource: boolean;
}

function parsePancodeInvocation(
	segment: ReadonlyArray<ShellToken>,
	rawCommand: string,
): ParsedPancodeInvocation | null {
	const words = shellCommandWords(segment);
	const argv = words.map((token) => token.value);
	const index = commandTokenIndex(argv);
	if (index === null) return null;
	let tokenArgs = words.slice(index);
	const executable = basenameToken(tokenArgs[0]?.value);
	if (executable === "npx" || (executable === "npm" && tokenArgs[1]?.value === "exec")) {
		tokenArgs = tokenArgs.slice(executable === "npm" ? 2 : 1);
		while (tokenArgs[0]?.value.startsWith("-")) tokenArgs = tokenArgs.slice(1);
	}
	const program = tokenArgs[0]?.value ?? "";
	if (basenameToken(program) === "node" || basenameToken(program) === "tsx") {
		// The checked-in and built entry points are also operator CLIs.
		if (!/(?:^|\/)(?:src|dist)\/cli\/index\.(?:js|ts)$/.test(tokenArgs[1]?.value ?? "")) return null;
		tokenArgs = tokenArgs.slice(2);
	} else if (/^pancode(?:@[^/]+)?$/.test(program) || basenameToken(program) === "pancode") {
		tokenArgs = tokenArgs.slice(1);
	} else return null;
	if (tokenArgs.some((token) => token.value === "--version" || token.value === "-v")) return null;
	let rootHelp = false;
	let firstRootFlag: string | undefined;
	while (tokenArgs[0]?.value.startsWith("-")) {
		const flag = tokenArgs[0].value;
		// Startup flags are consumed before dispatch. Help is terminal only
		// when it is the first flag left in the root dispatcher's argv.
		if (flag === "--all" || flag === "--help" || flag === "-h") firstRootFlag ??= flag;
		rootHelp = firstRootFlag === "--help" || firstRootFlag === "-h";
		tokenArgs = tokenArgs.slice(PANCODE_ROOT_VALUE_FLAGS.has(flag) ? 2 : 1);
	}
	if (rootHelp) return null;
	const first = tokenArgs[0];
	if (first === undefined) return null;
	// Unquoted brace expansion in the resource name (`pancode {hub,skills} ...`) cannot be ruled read-only.
	if (first.value.includes("{") && (!first.quoted || hasUnquotedMeta(rawCommand, /\{/u))) {
		return { resource: first.value, args: tokenArgs.slice(1), braceResource: true };
	}
	// `pancode dev archive` dispatches to `pancode archive`.
	if (tokenArgs[0]?.value === "dev" && tokenArgs[1]?.value === "archive") tokenArgs = tokenArgs.slice(1);
	const resource = tokenArgs[0]?.value;
	if (resource === undefined) return null;
	return { resource, args: tokenArgs.slice(1), braceResource: false };
}

/**
 * Parse a standalone literal `pancode extensions test|validate ...` command into its direct argv,
 * rejecting wrappers (`env`, `sudo`, `npx`), shell expansion, chaining, subshells, globs, braces,
 * env assignments, or file redirections so a host-side check card never runs arbitrary syntax.
 */
export function parseStandaloneExtensionCheckArgv(command: string): string[] | null {
	if (/[$`\r\n]/u.test(command) || hasUnquotedMeta(command, /[*?[{]/u) || hasChainedHubOperators(command)) return null;
	const tokens = scanShellLike(command);
	if (tokens.length === 0) return null;
	for (let index = 0; index < tokens.length; index += 1) {
		const token = tokens[index];
		if (token === undefined || token.unterminated || token.hiddenContent || token.substitutions?.length) return null;
		if (!token.operator) continue;
		// Allow plain fd duplication (`2>&1`, `>&-`) which `runCodeStep` already merges; reject every other operator.
		const next = tokens[index + 1];
		if (token.value === ">&" && next && !next.operator && !next.quoted && /^(?:\d+|-)$/u.test(next.value)) continue;
		return null;
	}
	const argv = shellCommandArguments(tokens);
	const head = argv[0] ?? "";
	let rest: string[];
	if (head === "pancode") {
		rest = argv.slice(1);
	} else if (
		(head === "node" && /^(?:dist|src)\/cli\/index\.js$/u.test(argv[1] ?? "")) ||
		(head === "tsx" && /^src\/cli\/index\.ts$/u.test(argv[1] ?? ""))
	) {
		rest = argv.slice(2);
	} else {
		return null;
	}
	if (rest[0] !== "extensions") return null;
	const subArgs = rest.slice(1);
	if (subArgs.includes("--help") || subArgs.includes("-h")) return null;
	const verb = firstPositionalVerb(subArgs, ["--kind", "--from", "--model", "--session-tokens"]);
	return verb === "test" || verb === "validate" ? argv : null;
}

/** True when `command` invokes `pancode extensions test` or `validate`, which execute package code rather than mutating hub state. */
export function invokesExtensionPackageCode(command: string): boolean {
	for (const segment of expandedShellSegments(command)) {
		const parsed = parsePancodeInvocation(segment, command);
		if (parsed === null || parsed.braceResource || parsed.resource !== "extensions") continue;
		const rest = parsed.args.map((token) => token.value);
		if (rest.includes("--help") || rest.includes("-h")) continue;
		const verb = firstPositionalVerb(rest, ["--kind", "--from", "--model", "--session-tokens"]);
		if (verb === "test" || verb === "validate") return true;
	}
	return false;
}

/** Recognizable operator CLI installation paths invoked through a model shell.
 * This is command inspection, not confinement of arbitrary scripts or aliases.
 * `excludeHub` keeps only the hard-blocked verbs. Without it the result also
 * covers the verbs that ask the operator under the default posture: the hub,
 * a share import and the extension authoring verbs that execute package code.
 */
export function invokesPancodeSkillMutation(command: string, excludeHub = false): boolean {
	for (const segment of expandedShellSegments(command)) {
		const parsed = parsePancodeInvocation(segment, command);
		if (parsed === null) continue;
		if (parsed.braceResource) {
			if (!excludeHub) return true;
			continue;
		}
		const { resource, args } = parsed;
		if (
			resource !== "skills" &&
			resource !== "hub" &&
			resource !== "plugins" &&
			resource !== "extensions" &&
			resource !== "interop" &&
			resource !== "archive"
		)
			continue;
		if (excludeHub && resource === "hub") continue;
		if (resourceCliMutatesSkills(resource, args, !excludeHub, command)) return true;
	}
	return false;
}

function resourceCliMutatesSkills(
	resource: "skills" | "hub" | "plugins" | "extensions" | "interop" | "archive",
	args: ReadonlyArray<ShellToken>,
	confirmable: boolean,
	rawCommand: string,
): boolean {
	// Both resource parsers accept flags before the verb. Consume their value
	// options so a catalog path or filter called --yes or --help is not treated as a flag.
	const valueOptions =
		resource === "skills"
			? ["--name", "--category", "--scenario", "--workspace", "--timeout"]
			: resource === "archive"
				? ["--out"]
				: resource === "extensions"
					? ["--kind", "--from", "--model", "--session-tokens"]
					: ["--kind", "--from", "--source"];
	let verbToken: ShellToken | undefined;
	let confirmed = false;
	let dryRun = false;
	let assignsExtensionService = false;
	for (let index = 0; index < args.length; index += 1) {
		const token = args[index];
		if (token === undefined) continue;
		const arg = token.value;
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
		if (!arg.startsWith("-")) verbToken ??= token;
	}
	const verb = verbToken?.value;
	// Unquoted brace expansion in the verb (`pancode hub {install,push}`) can expand to a mutating verb.
	if (confirmable && verbToken?.value.includes("{") && (!verbToken.quoted || hasUnquotedMeta(rawCommand, /\{/u)))
		return true;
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
