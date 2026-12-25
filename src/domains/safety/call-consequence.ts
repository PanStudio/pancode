// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { expandHome } from "../../core/expand-home.js";
import {
	canonicalizePath,
	canonicalizeRawPath,
	createPathWalkMemo,
	judgeByText,
	RAW_SEPARATORS,
} from "../../core/path-canonical.js";
import { isSameOrDescendant } from "../../core/path-containment.js";
import { storeReplacedBlob, storeWriteSet } from "../../core/store-paths.js";
import { ToolNames } from "../../core/tool-names.js";
import type { AutonomyExposure } from "../../lib/autonomy/autonomy.js";
import type { ClassifierCall } from "./action-classifier.js";
import { autonomyCallInputs } from "./autonomy-inputs.js";
import { describeBashCallConsequences, type PathKind } from "./command-consequence.js";
import { cdTarget, extractCommandPathWalks } from "./command-path-walks.js";
import type { CommandStepReading } from "./command-reading.js";
import { readCommand, stepsOf } from "./command-reading.js";
import { sedFileOperands } from "./command-write-targets.js";
import { outwardShellReason } from "./containment.js";
import type { SafetyDecision } from "./contract.js";
import { readGitArgv } from "./git-policy.js";
import { readFileSync, statSync } from "./judged-files.js";
import { pathPolicyTargets } from "./policy-bash-paths.js";
import { commandArg } from "./policy-call-args.js";
import { bashOperandRoles } from "./policy-operand-roles.js";
import { readScopeSpellings } from "./read-scope.js";
import { asksToLeaveSandbox } from "./sandbox-escape.js";

/** What exists at `path` once resolved against `cwd`; null when it does not, or cannot be read. */
function pathKindIn(cwd: string): (path: string) => PathKind {
	return (path) => {
		try {
			const stat = statSync(resolve(cwd, path));
			return stat.isDirectory() ? "dir" : stat.isFile() ? "file" : null;
		} catch {
			// A path that cannot be statted is not an existing file to overwrite.
			return null;
		}
	};
}

/** The bash call a `terminal` open-command or send projects to, so consequence, exposure and reach match bash. */
function terminalShellCall(call: ClassifierCall): ClassifierCall | null {
	if (call.tool !== ToolNames.Terminal || call.args === undefined) return null;
	if (call.args.action === "open" && call.args.kind === "command" && typeof call.args.command === "string") {
		return {
			tool: ToolNames.Bash,
			args: {
				command: call.args.command,
				...(typeof call.args.cwd === "string" && call.args.cwd.length > 0 ? { cwd: call.args.cwd } : {}),
				unsandboxed: true,
			},
		};
	}
	if (call.args.action === "send" && typeof call.args.text === "string") {
		const command = call.args.text.replace(/[\r\n]+$/u, "");
		if (command.length === 0) return null;
		return { tool: ToolNames.Bash, args: { command, unsandboxed: true } };
	}
	return null;
}

/**
 * The consequence sentences for a bash ask the main agent made, read from the
 * full command and checked against the filesystem it will run in. Card text
 * only: a failure here is no sentence, never a different admission. Every
 * approval surface (the terminal card and the ACP permission request) reads
 * it here so they describe one command the same way.
 */
export function describeMainCallConsequences(call: ClassifierCall): string[] {
	const effective = terminalShellCall(call) ?? call;
	const cwd =
		typeof effective.args?.cwd === "string" && effective.args.cwd.length > 0 ? effective.args.cwd : process.cwd();
	const described = judgeByText(() =>
		describeBashCallConsequences(effective.tool, effective.args, {
			pathKind: pathKindIn(resolve(process.cwd(), cwd)),
			home: homedir,
		}),
	);
	if (described.length > 0) return described;
	// A step the sandbox refuses as outward says why, so a card titled outward names what reaches out.
	const outward = shellOutwardReason(effective);
	return outward === null ? [] : [outward];
}

/**
 * What a store put replaces, in plain words, when its admission found the blob already there; the
 * judge reads this line instead of the internal marker admission set on the arguments.
 */
export function storeReplaceConsequences(call: ClassifierCall): string[] {
	const replaced = call.tool === ToolNames.Store ? storeReplacedBlob(call.args) : null;
	if (replaced === null) return [];
	return [`this put replaces the existing blob ${replaced.tag}:${replaced.blob} of ${replaced.bytes} bytes`];
}

const PACKAGE_RUNNERS = new Set(["npm", "pnpm", "yarn", "bun"]);
const NPM_SCRIPT_ALIASES: Readonly<Record<string, string>> = {
	t: "test",
	tst: "test",
	test: "test",
	start: "start",
	stop: "stop",
	restart: "restart",
};

/**
 * The package.json script bodies a shell call runs through npm, pnpm, yarn or
 * bun, one line per script with its pre and post hooks. `npm run release` names
 * a script, not what it does, so the judge reads the body that executes and
 * judges that against the operator's words. Empty when no step runs a script
 * the manifest defines; a manifest that cannot be read says so.
 */
export function projectScriptConsequences(
	call: ClassifierCall,
	admitPath?: (paths: ReadonlyArray<string>) => string | null,
): string[] {
	const effective = terminalShellCall(call) ?? call;
	if (effective.tool !== ToolNames.Bash && effective.tool !== ToolNames.RunScript) return [];
	const command = effective.args?.command;
	if (typeof command !== "string") return [];
	const names: string[] = [];
	for (const step of readCommand(command).steps()) {
		if (!PACKAGE_RUNNERS.has(step.executable)) continue;
		const words = step.args.filter((word) => !word.startsWith("-"));
		const verb = words[0];
		if (verb === undefined) continue;
		const name =
			verb === "run" || verb === "run-script" ? words[1] : step.executable === "npm" ? NPM_SCRIPT_ALIASES[verb] : verb;
		if (name !== undefined && !names.includes(name)) names.push(name);
	}
	if (names.length === 0) return [];
	const cwd =
		typeof effective.args?.cwd === "string" && effective.args.cwd.length > 0 ? effective.args.cwd : process.cwd();
	const manifestPath = resolve(process.cwd(), cwd, "package.json");
	if (admitPath !== undefined) {
		const canonical = judgeByText(() => canonicalizePath(manifestPath));
		const checkPaths = canonical !== null && canonical !== manifestPath ? [manifestPath, canonical] : [manifestPath];
		let refusal: string | null;
		try {
			refusal = admitPath(checkPaths);
		} catch (error) {
			refusal = error instanceof Error ? error.message : String(error);
		}
		if (refusal !== null) {
			return [`package.json script body withheld by information-flow policy: ${refusal.replace(/\s+/gu, " ").trim()}`];
		}
	}
	let scripts: Record<string, unknown> | undefined;
	try {
		const manifest = JSON.parse(judgeByText(() => readFileSync(manifestPath, "utf8"))) as {
			scripts?: Record<string, unknown>;
		};
		scripts = manifest.scripts;
	} catch {
		return ["package.json could not be read, so the project script this runs is unknown repository code"];
	}
	const lines: string[] = [];
	for (const name of names.slice(0, 4)) {
		if (typeof scripts?.[name] !== "string") continue;
		const bodies = [`pre${name}`, name, `post${name}`].flatMap((key) =>
			typeof scripts?.[key] === "string" ? [`${key}: ${scripts[key]}`] : [],
		);
		lines.push(`runs package.json script "${name}", repository data that executes as written: ${bodies.join("; ")}`);
	}
	return lines;
}

/** A script file a call runs, as the safety judge reads it: the canonical path and either its head or why its excerpt was withheld. */
export type ScriptFileRun = { path: string; bytes: number; head: string } | { path: string; withheld: string };

/** Commands whose first operand is a script file they execute. */
const SCRIPT_INTERPRETERS: ReadonlySet<string> = new Set([
	"node",
	"bash",
	"sh",
	"zsh",
	"dash",
	"python",
	"python3",
	"deno",
	"bun",
	"tsx",
	"perl",
	"ruby",
]);
/** Interpreters that accept a `run` subcommand before the script file. */
const RUN_SUBCOMMAND_INTERPRETERS: ReadonlySet<string> = new Set(["bun", "deno"]);
/** Flags after which an interpreter runs inline code or a module, not a file. */
const INLINE_FLAGS: ReadonlySet<string> = new Set(["-c", "-e", "-p", "-m", "--eval", "--print"]);
/** Long options before the script operand that run inline code or preload a module, bare or `=`-attached. */
const LONG_CODE_FLAGS = /^--(?:eval|print|require|import|loader|experimental-loader|preload)(?:=|$)/u;
/** How much of a script the judge reads, and the largest script it opens. */
export const SCRIPT_HEAD_BYTES = 4096;
const SCRIPT_MAX_BYTES = 1024 * 1024;
const SCRIPTS_READ = 2;

/**
 * The script file one shell step executes, as spelled: the command word when it names a file by path, or
 * an interpreter's first operand (`node probe.mjs`, `bun run x.ts`). Non-strict mode (for judge excerpts)
 * returns undefined for inline flags or long code-loading options before the script; `strict` mode (for
 * session grants) returns undefined when any flag precedes the script.
 */
export function stepScriptOperand(step: CommandStepReading, strict = false): string | undefined {
	if (step.commandPath !== undefined) return step.commandPath;
	const executable = basename(step.executable);
	if (!SCRIPT_INTERPRETERS.has(executable)) return undefined;
	const acceptsRun = RUN_SUBCOMMAND_INTERPRETERS.has(executable);
	if (strict) {
		const first = step.args[0];
		if (first === undefined || first.startsWith("-")) return undefined;
		const operand = acceptsRun && first === "run" ? step.args[1] : first;
		return operand === undefined || operand.startsWith("-") ? undefined : operand;
	}
	if (step.args.some((word) => INLINE_FLAGS.has(word))) return undefined;
	const operands = step.args.filter((word) => !word.startsWith("-"));
	const hasRun = acceptsRun && operands[0] === "run";
	const operand = hasRun ? operands[1] : operands[0];
	if (operand === undefined) return undefined;
	const operandIndex = hasRun ? step.args.indexOf(operand, step.args.indexOf("run") + 1) : step.args.indexOf(operand);
	if (step.args.slice(0, operandIndex).some((word) => LONG_CODE_FLAGS.test(word))) return undefined;
	return operand;
}

/**
 * The script files a bash or run_script call executes, read where they lie inside `roots` (the workspace and
 * scratch roots), so approving a directory of scripts is not approving an unread file (M-5). A file outside them,
 * a link out of them, or a binary is not read, and an inline flag or a long code-loading option before the script
 * names no script file. Each head is raw: the reader redacts it.
 */
export function scriptFilesRun(
	call: ClassifierCall,
	roots: ReadonlyArray<string>,
	/** Returns a refusal reason when information-flow policy bars sending this script's content to the judge route. */
	admitPath?: (paths: ReadonlyArray<string>) => string | null,
): ScriptFileRun[] {
	const effective = terminalShellCall(call) ?? call;
	const cwd = resolve(process.cwd(), typeof effective.args?.cwd === "string" ? effective.args.cwd : ".");
	const spelled: string[] = [];
	if (effective.tool === ToolNames.RunScript && typeof effective.args?.script === "string")
		spelled.push(effective.args.script);
	else if (effective.tool === ToolNames.Bash && typeof effective.args?.command === "string") {
		for (const step of readCommand(effective.args.command).steps()) {
			const operand = stepScriptOperand(step);
			if (operand !== undefined) spelled.push(operand);
		}
	}
	const found: ScriptFileRun[] = [];
	for (const raw of spelled) {
		if (found.length >= SCRIPTS_READ) break;
		const resolved = resolve(cwd, raw);
		const file = judgeByText(() => canonicalizePath(resolved));
		if (file === null || found.some((script) => script.path === file)) continue;
		if (!roots.some((root) => isSameOrDescendant(file, root))) continue;
		try {
			const stat = statSync(file);
			if (!stat.isFile() || stat.size > SCRIPT_MAX_BYTES) continue;
			if (admitPath !== undefined) {
				let refusal: string | null;
				try {
					refusal = admitPath(resolved === file ? [file] : [resolved, file]);
				} catch (error) {
					refusal = error instanceof Error ? error.message : String(error);
				}
				if (refusal !== null) {
					found.push({ path: file, withheld: refusal });
					continue;
				}
			}
			const bytes = readFileSync(file);
			const head = bytes.subarray(0, SCRIPT_HEAD_BYTES);
			if (head.includes(0)) continue;
			found.push({ path: file, bytes: stat.size, head: head.toString("utf8") });
		} catch {
			// An unreadable script stays unread; the judge decides on the command alone, as before.
		}
	}
	return found;
}

/**
 * The rail's word for a call whose only known reach is a credentialed CLI, since
 * PanCode cannot say that it has an outward consequence, only what it runs as. Null
 * when the sentences name anything more, and then the tier's word stands.
 */
export function credentialedCallKind(consequence: ReadonlyArray<string> | undefined): string | null {
	if (consequence === undefined || consequence.length !== 1) return null;
	const line = consequence[0] ?? "";
	if (/ reads with your credentials$/u.test(line)) return "reads with your credentials";
	if (/ acts with your credentials$/u.test(line)) return "uses your credentials";
	return null;
}

function shellOutwardReason(call: ClassifierCall): string | null {
	const effective = terminalShellCall(call) ?? call;
	if (effective.tool !== ToolNames.Bash && effective.tool !== ToolNames.RunScript) return null;
	const command = effective.args?.command;
	return typeof command === "string" ? outwardShellReason(command) : null;
}

/**
 * Whether a parked main-agent call reaches outside the workspace, for the words
 * and tone of its approval card. The classifier's own exposure comes first, then
 * the shell steps the sandbox already treats as outward, so `npm publish` is not
 * titled a workspace action beside an effect that says otherwise. Card text only:
 * admission reads none of this, and a false match only makes a card warier.
 */
export function mainCallExposure(call: ClassifierCall, decision: SafetyDecision): AutonomyExposure {
	if (autonomyCallInputs(call, decision).exposure === "outward") return "outward";
	return shellOutwardReason(call) === null ? "local" : "outward";
}

/** How far a parked main-agent call reaches, as its approval card states it. */
export type MainCallReach = "workspace" | "outside-workspace" | "unknown";

/** Device files a command writes or reads as plumbing (`> /dev/null`, `2>/dev/stderr`), not as a place it reaches. */
const DEVICE_PLUMBING = /^\/dev\/(?:null|zero|tty|stdin|stdout|stderr|fd\/\d+)$/u;

/** A shell word whose path the shell computes when it runs, so its text does not say where it lands. */
const SHELL_COMPUTED = /[$`]/u;

/**
 * One place a call names, and the directory its spelling is read from. A
 * shell word may be computed or device plumbing; a typed argument is literal
 * (`routes/$id.tsx` is a file name).
 */
interface ReachProbe {
	raw: string;
	base: string;
	shellWord: boolean;
}

/** The places a call names, and whether it may reach a place they leave out. */
interface CallReachProbes {
	probes: ReachProbe[];
	unseen: boolean;
}

/** A word that names its place whatever directory the shell is in. */
function rootedWord(word: string): boolean {
	return isAbsolute(word) || word === "~" || word.startsWith("~/");
}

/** The directory a literal cd leaves the shell in. */
function cdInto(cwd: string, target: string): string {
	return resolve(cwd, expandHome(target));
}

/**
 * A shell command's places. The cd, write and delete steps are read in shell
 * order with the directory each runs in (a subshell's cd ends with it); after
 * a cd the walk cannot place (in a loop, via CDPATH, or to a computed
 * directory) a relative step's place is unseen. The words a command opens,
 * searches or writes carry no step, so once the command cds anywhere only
 * their rooted spellings are judged.
 */
function shellReachProbes(command: string, callCwd: string): CallReachProbes {
	const probes: ReachProbe[] = [];
	let unseen = false;
	const at = (raw: string, cwd: string | null): void => {
		if (rootedWord(raw)) probes.push({ raw, base: callCwd, shellWord: true });
		else if (cwd === null) unseen = true;
		else probes.push({ raw, base: cwd, shellWord: true });
	};
	const walks = extractCommandPathWalks(command);
	const cds = walks.some((walk) => walk.some((event) => event.kind === "cd"));
	const roles = bashOperandRoles(command);
	for (const word of [
		...roles.opened,
		...roles.writes.map((write) => write.target),
		...roles.searches.flatMap((search) => search.roots),
	]) {
		at(word, cds ? null : callCwd);
	}
	for (const walk of walks) {
		let cwd: string | null = callCwd;
		const outer: Array<string | null> = [];
		for (const event of walk) {
			if (event.kind === "subshell") {
				if (event.open) outer.push(cwd);
				else cwd = outer.pop() ?? cwd;
			} else if (event.kind === "cd") {
				if (event.unmodeled || SHELL_COMPUTED.test(event.target)) {
					unseen = true;
					cwd = null;
					continue;
				}
				at(event.target, cwd);
				cwd = rootedWord(event.target) || cwd !== null ? cdInto(cwd ?? callCwd, event.target) : null;
			} else if (event.kind === "write") {
				at(event.target, cwd);
			} else if (event.kind === "delete") {
				if (event.scope === "input" || event.scope === "remote") unseen = true;
				else at(event.target, cwd);
			}
		}
	}
	return { probes, unseen };
}

/** Commands whose operands are text or labels (`echo //a/b`, `bazel build //app/web`), never a file on another computer. */
const TEXT_COMMANDS: ReadonlySet<string> = new Set("echo printf expr tr bazel gn".split(" "));

/** Commands to which `//server` is that computer, whose shares they list. To another one it is a switch (`cmd //c`). */
const FILE_COMMANDS: ReadonlySet<string> = new Set("[ [[ cat cd du find ls pushd stat test".split(" "));

/** Options whose value is text. What a search takes for its pattern, `bashOperandRoles` knows. */
const TEXT_OPTIONS: Readonly<Record<string, RegExp>> = {
	find: /^-i?(?:lname|name|path|regex|wholename)$/u,
	git: /^(?:-\w*m|-[GS]|--(?:author|format|grep|message|pretty))$/u,
};

/** Commands that take a link for the link itself; git goes through one that it takes for a repository. */
const LINK_TAKERS: ReadonlySet<string> = new Set("git mv rm rmdir unlink".split(" "));
const REPOSITORY_TAKERS = /^(?:clone|fetch|ls-remote|pull|push)$/u;

/** `//server/share` in a shell word: no switch (`cmd //c`), registry key (`//x.org/a/:_auth`) or mount (`//c/x:/y`). */
const COMPUTER_SPELLED =
	/^[\\/]{2}(?:[?.][\\/]UNC[\\/])?[^\\/:*?"<>|\s]+[\\/]+[^\\/:*?"<>|\s](?!.*(?:[\\/]:|:[\\/]))/iu;

/** The words of a command that may name a file, a folder or a program, each from every folder the shell has been in by then. */
function shellWordsNamed(command: string, callCwd: string): Array<{ raw: string; base: string }> {
	const roles = bashOperandRoles(command);
	const named = new Set([...roles.reads, ...roles.writes.map((write) => write.target)]);
	const places: Array<{ raw: string; base: string }> = [];
	const folders = [callCwd];
	const add = (word: string, command = ""): void => {
		const raw = FILE_COMMANDS.has(command) ? word.replace(/^([\\/]{2}[^\\/\s]+)[\\/]*$/u, "$1/.") : word;
		if (raw === "" || raw.includes("\n") || (/^[\\/]{2}/u.test(raw) && !COMPUTER_SPELLED.test(raw))) return;
		for (const base of rootedWord(raw) ? [callCwd] : folders) places.push({ raw, base });
	};
	for (const step of readCommand(command).nestBodyless.flatMap(({ tokens }) => stepsOf(tokens))) {
		const { argv, tokens } = step;
		const index = step.index ?? argv.length;
		const name = step.executable.replace(/\.exe$/u, "");
		const files = /^(?:g?sed|[gmn]?awk)$/u.test(name) ? sedFileOperands(argv, index) : null;
		for (const [at, arg] of argv.entries()) {
			const option = /^(?:-{0,2}[\w-]+=|-\w+(?=[\\/]{2}))/u.exec(arg)?.[0] ?? "";
			const flag = option === "" ? (argv[at - 1] ?? "") : option.replace("=", "");
			const word = arg.slice(option.length);
			if (at === index ? !RAW_SEPARATORS.test(word) : word.startsWith("-")) continue;
			if (at > index) {
				if (TEXT_COMMANDS.has(name) || TEXT_OPTIONS[name]?.test(flag) || !named.has(arg)) continue;
				if (files !== null && !files.includes(arg) && flag !== "-f") continue;
			}
			const itself = LINK_TAKERS.has(name)
				? option === "" && flag !== "-C" && !REPOSITORY_TAKERS.test(readGitArgv(step.args).subcommand ?? "")
				: /^(?:test|\[\[?)$/u.test(name) && /^-[Lh]$/u.test(flag);
			add(itself && !/[\\/]$/u.test(word) ? dirname(word) : word, step.executable);
		}
		for (const [at, token] of tokens.entries()) {
			if (token.operator && /^<>?$/u.test(token.value)) add(tokens[at + 1]?.value ?? "");
		}
		const into = cdTarget(argv);
		if (into !== null) folders.push(cdInto(folders.at(-1) ?? callCwd, into));
	}
	// The body of a here-document is no step above, and a shell may be what reads it.
	if (command.includes("<<")) for (const word of roles.opened) add(word);
	for (const write of roles.writes) add(write.target);
	return places;
}

/**
 * Every place a call names that it would read, write, start or enter, for the rule about other computers. Wider than what
 * the card says about a call's reach: it holds the tools that open a path without being held to the workspace, too. What
 * an MCP server's or an extension's tool does with its arguments is not known here, so their paths are not among them.
 */
export function placesNamed(call: ClassifierCall, workspace: string): Array<{ raw: string; base: string }> {
	const effective = terminalShellCall(call) ?? call;
	const args = effective.args ?? {};
	const cwd = typeof args.cwd === "string" && args.cwd.length > 0 ? args.cwd : ".";
	const callCwd = resolve(workspace, cwd);
	const command = effective.tool === ToolNames.Bash ? commandArg(args) : null;
	const filter = args.filter !== null && typeof args.filter === "object" ? (args.filter as Record<string, unknown>) : {};
	const typed: Partial<Record<string, unknown[]>> = {
		[ToolNames.Vision]: [args.path],
		[ToolNames.CredentialPresent]: [args.file],
		[ToolNames.Browser]: [args.file],
		[ToolNames.Verify]: [args.path],
		[ToolNames.Consult]: Array.isArray(filter.paths) ? filter.paths : [],
	};
	const places = [{ raw: cwd, base: workspace }];
	if (command !== null) places.push(...shellWordsNamed(command, callCwd));
	else places.push(...callReachProbes(effective, workspace, callCwd).probes);
	for (const raw of typed[effective.tool] ?? []) {
		if (typeof raw === "string" && raw.trim().length > 0) places.push({ raw: raw.trim(), base: callCwd });
	}
	return places;
}

/**
 * The places a call names in a path role. A file tool's typed path; every
 * path a store write lands on (any op that also reads other blobs, through
 * `derived_from`, reaches a place this does not resolve); a run_script's
 * script and declared inputs (a `<tag>:<blob>` input is read from the store
 * wherever it lives); a shell command's steps (`shellReachProbes`).
 */
function callReachProbes(call: ClassifierCall, workspace: string, callCwd: string): CallReachProbes {
	const typed = (raw: string, base: string): ReachProbe => ({ raw, base, shellWord: false });
	const named = pathPolicyTargets(call, callCwd).map((target) => typed(target.path, callCwd));
	if (call.tool === ToolNames.Store) {
		// A store write lands under the store data root, never at its `path` source.
		const writes = storeWriteSet(callCwd, call.args).map((path) => typed(path, callCwd));
		const reads = call.args?.op === "get" || call.args?.op === "list";
		const derived = Array.isArray(call.args?.derived_from) && call.args.derived_from.length > 0;
		return { probes: [...named, ...writes], unseen: reads || derived || writes.length === 0 };
	}
	if (call.tool === ToolNames.RunScript) {
		const probes = [...named];
		let unseen = false;
		// run_script resolves its script and inputs against the workspace root, whatever its cwd.
		const script = call.args?.script;
		if (typeof script === "string") probes.push(typed(script, workspace));
		const inputs = Array.isArray(call.args?.inputs) ? call.args.inputs : [];
		for (const input of inputs) {
			if (typeof input !== "string") continue;
			if (!isAbsolute(input) && input.includes(":")) unseen = true;
			else probes.push(typed(input, workspace));
		}
		return { probes, unseen };
	}
	if (call.tool !== ToolNames.Bash) return { probes: named, unseen: named.length === 0 };
	// The policy's flat write and delete targets are spelled from the call cwd; the walk places each from its own.
	const command = commandArg(call.args);
	return command === null ? { probes: [], unseen: true } : shellReachProbes(command, callCwd);
}

/**
 * How far a parked main-agent call reaches, for the words of its approval card.
 * Outside the workspace: a read the net marked so, a command that leaves the
 * sandbox, or a cwd, script, input or named place that resolves (links
 * followed) outside the canonical workspace. The workspace: a file or store
 * tool whose every place is named and resolves inside. Unknown otherwise,
 * since a shell call can reach what its words do not name (the main-session
 * sandbox still lets it read anywhere and write the scratch roots), so the
 * card never claims the workspace for a reach it cannot see. Card text only:
 * admission reads none of this.
 */
export function mainCallReach(
	call: ClassifierCall,
	decision: SafetyDecision,
	workspace: string = process.cwd(),
): MainCallReach {
	if (decision.policy?.readScope === "outside-workspace" || asksToLeaveSandbox(decision)) return "outside-workspace";
	return judgeByText(() => reachOfPlaces(terminalShellCall(call) ?? call, workspace));
}

function reachOfPlaces(effective: ClassifierCall, workspace: string): MainCallReach {
	const memo = createPathWalkMemo();
	const root = canonicalizePath(workspace, memo) ?? resolve(workspace);
	const shell = effective.tool === ToolNames.Bash || effective.tool === ToolNames.RunScript;
	const cwdArg = effective.args?.cwd;
	const callCwd = resolve(workspace, shell && typeof cwdArg === "string" && cwdArg.length > 0 ? cwdArg : ".");
	const found = callReachProbes(effective, workspace, callCwd);
	let unseen = found.unseen;
	const cwdProbe: ReachProbe[] = shell ? [{ raw: callCwd, base: workspace, shellWord: false }] : [];
	for (const probe of [...cwdProbe, ...found.probes]) {
		if (probe.shellWord && DEVICE_PLUMBING.test(probe.raw)) continue;
		if (probe.shellWord && SHELL_COMPUTED.test(probe.raw)) {
			unseen = true;
			continue;
		}
		for (const spelling of readScopeSpellings(probe.raw, probe.base)) {
			const real = canonicalizeRawPath(spelling, probe.base, memo);
			if (real === null) unseen = true;
			else if (!isSameOrDescendant(real, root)) return "outside-workspace";
		}
	}
	return shell || unseen ? "unknown" : "workspace";
}
