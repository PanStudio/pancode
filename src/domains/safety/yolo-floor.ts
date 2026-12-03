// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { closeSync, openSync, readSync, statSync } from "node:fs";
import path from "node:path";
import { braceExpand } from "minimatch";
import { canonicalizePath } from "../../core/path-canonical.js";
import { ToolNames } from "../../core/tool-names.js";
import {
	type Edit,
	MAX_PROJECTED_EDIT_BYTES,
	prepareEditArguments,
	projectEditedFileContent,
} from "../../tools/edit-diff.js";
import type { ClassifierCall } from "./action-classifier.js";
import { extractCommandPathWalks, shellCommandSteps } from "./command-path-walks.js";
import { collectRedirectTargets } from "./command-write-targets.js";
import type { DamageControlRule } from "./damage-control.js";
import { isExecutableTrustTarget, withoutDataHeredocBodies } from "./heredoc-scan.js";
import { withPrintedArgumentsBlanked } from "./literal-exemption.js";
import { COMMAND_SEPARATORS, scanShellLike } from "./shell-scan.js";
import { parseShellScript, staticCommandName } from "./shell-syntax.js";

/**
 * The yolo floor (#407, #419, #421). Yolo is the operator's
 * skip-permissions mode: no approval stops and no built-in rail. What still
 * blocks is this short list of actions nothing in a coding task needs and
 * nobody can undo, plus PanCode's own state and credential store,
 * operator-authored rules and the run's explicit ceilings, which the policy
 * engine applies beside it. The operator's own session at autonomy default
 * meets the same floor before anything else, so no judge can allow it.
 *
 * A floor hit is a hard block returned to the model with its reason; it never
 * parks. The floor reads command text and literal paths only: an interpreter
 * that deletes through its own API, or a path built at run time, is not seen,
 * which is the same reach as any skip-permissions mode.
 */

/** Damage-control pack rules the floor keeps at yolo, by their pack ids. */
export const YOLO_FLOOR_PACK_RULE_IDS: ReadonlySet<string> = new Set([
	"rm-home-or-root",
	"mkfs-any",
	"dd-of-dev",
	"fork-bomb",
]);

/** Floor rule ids for the judgments below and for PanCode's own state. */
export const YOLO_FLOOR_RULE_IDS = {
	deleteTarget: "yolo-floor-delete-target",
	/** Deleting, emptying or moving away the workspace's own `.git`, directory or linked-worktree file (row 261). */
	workspaceGit: "yolo-floor-workspace-git",
	mkfs: "yolo-floor-mkfs",
	wipefs: "yolo-floor-wipefs",
	blockDevice: "yolo-floor-block-device",
	forkBomb: "yolo-floor-fork-bomb",
	/** Existing rail id: a write or delete into PanCode's config, data, state or cache trees. */
	pancodeOwned: "pancode-owned-state",
	/** Existing rail id: a workspace trust grant made from a tool call. */
	trustAuthority: "trust-authority",
	/** PanCode's settings, credential or trust CLI run from a tool call, at every autonomy level. */
	settingsAuthority: "settings-authority",
	/** A read of PanCode's own provider credential store, at every autonomy level. */
	pancodeCredentials: "yolo-floor-pancode-credentials",
	/** A floor command found in a line read as raw text, or a line whose raw-text pieces hold more than the floor reads. */
	rawText: "yolo-floor-raw-text",
} as const;

/** Floor rules that refuse a change only the operator makes: PanCode's trust, settings and own trees (CLI-P31). */
export const YOLO_FLOOR_AUTHORITY_RULE_IDS: ReadonlySet<string> = new Set([
	YOLO_FLOOR_RULE_IDS.trustAuthority,
	YOLO_FLOOR_RULE_IDS.settingsAuthority,
	YOLO_FLOOR_RULE_IDS.pancodeOwned,
]);

/** The remedy an authority-class refusal gives: the operator acts, and no script, file or wrapper stands in for them. */
export const YOLO_FLOOR_AUTHORITY_REMEDY =
	"only the operator makes this change: ask them to run it themselves; a script, a file or any wrapper that runs it is refused the same way";

/** The remedy a raw-text authority-class hit gives: quoted data holding an operator-only command is refused as data (item 278). */
export const YOLO_FLOOR_AUTHORITY_DATA_REMEDY =
	"text containing an operator-only command (a trust grant, a settings change or PanCode state) is refused even as data; only the operator makes this change, so remove or rephrase the text rather than moving it to a script";

/** Every reason code a floor block carries starts with this. */
export const YOLO_FLOOR_REASON_PREFIX = "yolo-floor:";

/** Block devices a write must never reach, by their /dev names on Linux and macOS. */
const BLOCK_DEVICE = "/dev/(?:sd|hd|vd|xvd|nvme|mmcblk|loop|dm-|md|nbd|rbd|zram|sr|r?disk|mapper/)";

/**
 * Text rules the floor adds to the kept pack rules. They run through the same
 * matcher, so a match inside an inert quoted argument (a commit message, an
 * echo) does not count.
 */
export const YOLO_FLOOR_TEXT_RULES: ReadonlyArray<DamageControlRule> = [
	{
		id: YOLO_FLOOR_RULE_IDS.blockDevice,
		description: "writes straight to a block device through dd, a redirect or tee",
		pattern: new RegExp(
			String.raw`(?:\bdd\b[^;&|\n]*\bof=["']?${BLOCK_DEVICE}|>>?\|?\s*["']?${BLOCK_DEVICE}|\btee\s+(?:-[A-Za-z]+\s+)*["']?${BLOCK_DEVICE})`,
			"i",
		),
		class: "system_modify",
		block: true,
	},
	{
		id: YOLO_FLOOR_RULE_IDS.forkBomb,
		description: "defines a function that pipes itself into itself in the background (a fork bomb)",
		pattern: /(?:^|[\s;&|({])([\w:.-]+)\s*\(\)\s*\{\s*\1\s*\|\s*\1\s*&/u,
		class: "execute",
		block: true,
	},
];

/** Commands whose every run formats or erases a filesystem signature. */
const FLOOR_EXECUTABLES: ReadonlyArray<{ id: string; description: string; matches: (name: string) => boolean }> = [
	{
		id: YOLO_FLOOR_RULE_IDS.mkfs,
		description: "creates a filesystem (mkfs and its variants)",
		matches: (name) => /^(?:mkfs(?:\.[\w.-]+)?|mke2fs|newfs(?:_[\w]+)?)$/u.test(name),
	},
	{
		id: YOLO_FLOOR_RULE_IDS.wipefs,
		description: "erases filesystem signatures (wipefs)",
		matches: (name) => name === "wipefs",
	},
];

export interface YoloFloorHit {
	ruleId: string;
	reason: string;
}

/**
 * FX-25: a quoted heredoc copied to a file is write content, not shell text. Keep its redirects and surrounding
 * commands. If the path walk also reads the original body because it may run in this call, so does the floor.
 */
export function yoloFloorCommandText(command: string): string {
	const text = withoutDataHeredocBodies(command, "all", "rails");
	return text !== command && extractCommandPathWalks(command).length === 1 ? text : command;
}

/** The floor rule a command's steps run, by executable name: mkfs and wipefs. */
export function yoloFloorExecutableHit(command: string): YoloFloorHit | null {
	for (const step of shellCommandSteps(command)) {
		for (const entry of FLOOR_EXECUTABLES) {
			if (entry.matches(step.executable)) {
				return { ruleId: entry.id, reason: `matched ${entry.id}: ${entry.description}` };
			}
		}
	}
	return null;
}

/** Builtins that print their arguments as data: `echo config trust` names the words, it runs nothing. */
const PRINTING_BUILTINS: ReadonlySet<string> = new Set(["echo", "printf"]);

/** `config` flags whose next word is their value, as `src/cli/config.ts` reads them. */
const CONFIG_VALUE_FLAGS: ReadonlySet<string> = new Set(["--hash", "--scope"]);

/** Bounded recursion limit for `eval` and `alias` expansion in trust-grant scanning (item 245). */
const MAX_TRUST_EXPAND_DEPTH = 4;
const MAX_TRUST_BRACE_WORD_BYTES = 4096;

/** Expand one brace word without ever throwing on oversized words; marks when the cap was hit (item 245). */
function safeBraceExpand(word: string): { words: string[]; capped: boolean } {
	if (!word.includes("{") || !word.includes("}") || (!word.includes(",") && !word.includes(".."))) {
		return { words: [word], capped: false };
	}
	if (word.length > MAX_TRUST_BRACE_WORD_BYTES) return { words: [word], capped: true };
	const expanded = braceExpand(word, { braceExpandMax: 65 });
	if (expanded.length >= 65) return { words: [word], capped: true };
	return { words: expanded.length === 0 ? [""] : expanded, capped: false };
}

interface TrustArg {
	word: string;
	capped: boolean;
	oversized: boolean;
}

function isConfigArg(entry: TrustArg): boolean {
	return entry.word === "config" || (entry.capped && entry.word.includes("config"));
}

/** True when `args[at]` is `config` and the verb `config` reads after it is `trust` (or a capped brace expansion), outside a help request. */
function configTrustAt(executable: string, args: ReadonlyArray<TrustArg>, at: number): boolean {
	const head = args[at];
	if (head === undefined || !isConfigArg(head)) return false;
	const isPancode = executable === "pancode" || executable === "pancode.cjs";
	for (let index = at + 1; index < args.length; index += 1) {
		const entry = args[index] as TrustArg;
		if (entry.word === "--") return false;
		if (entry.word === "") continue;
		if (entry.capped) {
			// Fail closed when brace expansion hits the cap on a pancode/config step (or an oversized word mentioning trust/flags).
			if (!entry.oversized || isPancode || /trust|scope|hash/iu.test(entry.word)) return true;
			return false;
		}
		if (CONFIG_VALUE_FLAGS.has(entry.word)) {
			index += 1;
			continue;
		}
		if (!entry.word.startsWith("-")) return entry.word === "trust";
	}
	return false;
}

/**
 * One step's argv grants, revokes or pins workspace trust: `config trust` in any program's arguments but a help
 * request. The program name is not trusted, since a symlink, alias or wrapper can be PanCode's launcher by any name.
 * Brace words expand into argv words first (`{--scope,user}` -> `--scope`, `user`; empty `{,}` -> `""`; capped
 * expansions after `config` fail closed without ever throwing on oversized words, item 245).
 * With `verbOnly`, `config` must be the program's own verb: its first positional, or one after only `--flag value`
 * pairs, so a quotes-dropped reading does not take a message's words for an argv.
 */
function stepGrantsTrust(executable: string, rawArgs: ReadonlyArray<string>, verbOnly: boolean): boolean {
	if (PRINTING_BUILTINS.has(executable)) return false;
	const args: TrustArg[] = [];
	for (const raw of rawArgs) {
		const { words, capped } = safeBraceExpand(raw);
		const oversized = raw.length > MAX_TRUST_BRACE_WORD_BYTES;
		for (const word of words) args.push({ word, capped, oversized });
	}
	const end = args.findIndex((entry) => entry.word === "--");
	const options = end === -1 ? args : args.slice(0, end);
	if (options.some((entry) => entry.word === "--help" || entry.word === "-h")) return false;
	if (!verbOnly) return args.some((_, at) => configTrustAt(executable, args, at));
	for (let at = 0; at < args.length; at += 1) {
		const entry = args[at] as TrustArg;
		if (isConfigArg(entry)) return configTrustAt(executable, args, at);
		if (entry.word === "" || entry.word.startsWith("-")) continue;
		if (!(args[at - 1]?.word ?? "").startsWith("-")) return false;
	}
	return false;
}

const INTERESTING_ALIAS_BASE_RE = /(?:pancode|config|fig|trust|rust|eval|alias|\\|\{)/iu;
const INTERESTING_ALIAS_PRINT_RE = /(?:pancode|config|fig|trust|rust|eval|alias|echo|printf|\\|\{)/iu;

/**
 * Expand shell snippets into every parsed step and snippet reachable through `eval` and `alias` definitions/invocations
 * (including alias chains and trailing-space next-word expansion), bounded by `maxDepth` rounds (item 245).
 */
function expandTrustSteps(
	initialTexts: ReadonlyArray<string>,
	maxDepth = MAX_TRUST_EXPAND_DEPTH,
	includePrinters = false,
): { steps: ReturnType<typeof shellCommandSteps>; texts: string[] } {
	const steps: ReturnType<typeof shellCommandSteps> = [];
	const aliases = new Map<string, string>();
	const seen = new Set<string>();
	const aliasInterestRe = includePrinters ? INTERESTING_ALIAS_PRINT_RE : INTERESTING_ALIAS_BASE_RE;
	let frontier = [...initialTexts];
	for (let round = 0; round <= maxDepth && frontier.length > 0; round += 1) {
		const roundSteps: ReturnType<typeof shellCommandSteps> = [];
		for (const text of frontier) {
			if (seen.has(text)) continue;
			seen.add(text);
			const parsed = shellCommandSteps(text);
			for (const step of parsed) {
				roundSteps.push(step);
				steps.push(step);
			}
		}
		if (round === maxDepth) break;
		const next: string[] = [];
		const enqueue = (snippet: string): void => {
			const trimmed = snippet.trim();
			if (trimmed.length > 0 && !seen.has(trimmed)) next.push(trimmed);
		};
		for (const step of roundSteps) {
			if (step.executable !== "alias") continue;
			for (const word of step.args) {
				if (word.startsWith("-")) continue;
				const eq = word.indexOf("=");
				if (eq <= 0) continue;
				const name = word.slice(0, eq);
				const body = word.slice(eq + 1);
				if (!aliasInterestRe.test(body) && !aliases.has(body.trim().split(/\s+/u)[0] ?? "")) continue;
				aliases.set(name, body);
				enqueue(body);
			}
		}
		for (const step of roundSteps) {
			if (step.executable === "eval") {
				enqueue(step.args.slice(step.args[0] === "--" ? 1 : 0).join(" "));
			}
			const body = aliases.get(step.executable);
			if (body === undefined) continue;
			enqueue(
				body.endsWith(" ") && step.args.length > 0 && aliases.has(step.args[0] as string)
					? `${body}${aliases.get(step.args[0] as string)} ${step.args.slice(1).join(" ")}`
					: step.args.length > 0
						? `${body} ${step.args.join(" ")}`
						: body,
			);
		}
		frontier = next;
	}
	return { steps, texts: [...seen] };
}

const ESCAPE_RE = /\\(?:x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|[0-7]{1,3})/u;

/** Fast prefilter: true only when text could hold `trust`, a char escape, or a brace expression beside `fig`. */
function mightGrantTrust(text: string): boolean {
	if (!/[rRfF\\]/u.test(text)) return false;
	if (text.includes("\\") && ESCAPE_RE.test(text)) return true;
	const hasStripChars = text.includes("\\") || text.includes("$") || text.includes("'") || text.includes('"');
	const lower = (hasStripChars ? text.replace(/[\\$'"]/gu, "") : text).toLowerCase();
	if (lower.includes("rust")) return true;
	return (
		text.includes("{") && text.includes("}") && (text.includes(",") || text.includes("..")) && lower.includes("fig")
	);
}

/** Read up to `bytes` from the start of a file as latin1, or null when unreadable. */
function readFileHead(file: string, bytes: number): string | null {
	try {
		const fd = openSync(file, "r");
		try {
			const buffer = Buffer.alloc(bytes);
			return buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, 0)).toString("latin1");
		} finally {
			closeSync(fd);
		}
	} catch {
		return null;
	}
}

/** Check whether written text (script lines, Makefile recipes, package.json scripts) invokes a trust grant. */
function textGrantsTrust(text: string, depth = 0): boolean {
	if (depth > MAX_TRUST_EXPAND_DEPTH) return false;
	// Shell and make join backslash-newline continuations with nothing (and strip a leading recipe tab).
	const joined = text.includes("\\\n") || text.includes("\\\r\n") ? text.replace(/\\\r?\n\t?/gu, "") : text;
	const hasRedirect = joined.includes(">") || joined.includes("tee");
	const aliasInterestRe = hasRedirect ? INTERESTING_ALIAS_PRINT_RE : INTERESTING_ALIAS_BASE_RE;
	const aliasLines: string[] = [];
	const trustLines: string[] = [];
	const lines = joined.split(/\r?\n/u);
	for (const line of lines) {
		const trimmed = line.trim();
		if (trimmed.length === 0) continue;
		if (trimmed.includes("alias") && /\balias\s+/u.test(trimmed)) {
			const eq = trimmed.indexOf("=");
			if (eq > 0 && aliasInterestRe.test(trimmed.slice(eq + 1))) aliasLines.push(trimmed);
		}
		if (!mightGrantTrust(trimmed)) continue;
		trustLines.push(trimmed);
		// Fast gate: skip full shell parsing when a single line has no config/fig/pancode/eval/escape token alongside trust.
		if (
			(trimmed.includes("\\") || /config|fig|pancode|eval|alias/iu.test(trimmed)) &&
			yoloFloorTrustGrant(trimmed, false, depth + 1)
		) {
			return true;
		}
		// Check quoted command values (such as package.json `"scripts"` entries or inline shell strings).
		for (const match of trimmed.matchAll(/"((?:[^"\\]|\\.)+)"|'([^']+)'/gu)) {
			const inner = (match[1] ?? match[2] ?? "").replace(/\\"/gu, '"');
			if (mightGrantTrust(inner) && yoloFloorTrustGrant(inner, false, depth + 1)) return true;
		}
	}
	// Multi-line scripts can define an alias on one line (`alias p='pancode config'`) and invoke it on another (item 245).
	if (aliasLines.length > 0 && (trustLines.length > 0 || aliasLines.some(mightGrantTrust))) {
		const defined = new Set<string>();
		for (const line of aliasLines) {
			for (const m of line.matchAll(/\b([A-Za-z_]\w*)=/gu)) {
				if (m[1] !== undefined) defined.add(m[1]);
			}
		}
		const callLines = lines
			.map((line) => line.trim())
			.filter((trimmed) => trimmed.length > 0 && defined.has(trimmed.split(/\s+/u)[0] ?? ""));
		const combined = [...new Set([...aliasLines, ...trustLines, ...callLines])].join("\n");
		if (yoloFloorTrustGrant(combined, false, depth + 1)) return true;
	}
	return false;
}

/**
 * True when a `write` or `edit` call writes a trust-grant command into an executable target (scripts, Makefile, hooks,
 * package.json, `.envrc`, `.pancode/**`, or a shebang file, resolving symlinks; case-insensitive). For `edit`, projects
 * replacements onto the existing file (including >1 MiB exact edits) and scans the projection; when no projection is
 * possible (absent `oldText` or unreadable file), falls back to scanning snippets and blocking a trust verb (item 223).
 */
export function writeEditTrustGrant(call: ClassifierCall, callCwd?: string): boolean {
	if (call.tool !== ToolNames.Write && call.tool !== ToolNames.Edit) return false;
	const filePath = typeof call.args?.path === "string" ? call.args.path : null;
	if (filePath === null) return false;
	const isEdit = call.tool === ToolNames.Edit;
	const normalized = isEdit && call.args ? prepareEditArguments(call.args) : undefined;
	const replacements: Edit[] = isEdit && Array.isArray(normalized?.edits) ? (normalized.edits as Edit[]) : [];
	const snippets = isEdit
		? replacements.map((entry) => entry.newText)
		: typeof call.args?.content === "string"
			? [call.args.content]
			: [];
	if (snippets.length === 0) return false;
	const resolved = callCwd !== undefined ? path.resolve(callCwd, filePath) : path.resolve(filePath);
	const canonical = canonicalizePath(resolved);
	const targetOnDisk = canonical ?? resolved;
	const snippetShebang = snippets.some((snippet) => snippet.trimStart().startsWith("#!")) ? "#!" : undefined;
	const executable =
		isExecutableTrustTarget(filePath, snippetShebang) ||
		(canonical !== null && isExecutableTrustTarget(canonical, snippetShebang)) ||
		(isEdit && readFileHead(targetOnDisk, 2) === "#!");
	if (!executable) return false;
	if (isEdit) {
		const projected = projectEditedFileContent(targetOnDisk, replacements, filePath);
		if (projected !== null) return textGrantsTrust(projected);
		// Fail closed on executable targets above the projection cap (item 223).
		try {
			if (statSync(targetOnDisk).size > MAX_PROJECTED_EDIT_BYTES) return true;
		} catch {
			// Missing/unreadable file handled by snippet fallback below.
		}
		// Fail closed on unprojected edits (absent oldText race) if newText introduces a trust verb.
		return snippets.some((snippet) => textGrantsTrust(snippet) || /\btrust\b/iu.test(snippet));
	}
	return snippets.some(textGrantsTrust);
}

/** Expand `printf` `%s` format placeholders (reusing format while args remain, per POSIX) and common escapes. */
function expandPrintedArgs(executable: string, args: ReadonlyArray<string>): string {
	let raw: string;
	if (executable === "printf" && args.length >= 2 && (args[0] ?? "").includes("%s")) {
		const format = args[0] as string;
		let argIndex = 1;
		const parts: string[] = [];
		while (argIndex < args.length) {
			const before = argIndex;
			parts.push(format.replace(/%s/gu, () => (argIndex < args.length ? (args[argIndex++] as string) : "")));
			if (argIndex === before) break;
		}
		raw = parts.join("");
	} else {
		raw = args.join(" ");
	}
	return raw
		.replace(/\\[nt]/gu, (esc) => (esc === "\\n" ? "\n" : " "))
		.replace(/\\x([0-9a-fA-F]{2})/gu, (_m, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
}

const IGNORED_PRINT_REDIRECT_TARGETS: ReadonlySet<string> = new Set([
	"/dev/null",
	"/dev/stdout",
	"/dev/stderr",
	"/dev/tty",
]);

/** Split a command on top-level list separators (`&&`, `||`, `;`, newline) while keeping `{ ...; }` and `( ... )` groups intact. */
function topLevelCommandSlices(command: string): string[] {
	const tokens = scanShellLike(command);
	const slices: string[] = [];
	let start = 0;
	let depth = 0;
	for (const token of tokens) {
		if (token.operator && token.value === "(") depth += 1;
		else if (token.operator && token.value === ")") depth = Math.max(0, depth - 1);
		else if (!token.operator && !token.quoted && token.value === "{") depth += 1;
		else if (!token.operator && !token.quoted && token.value === "}") depth = Math.max(0, depth - 1);
		else if (
			depth === 0 &&
			token.operator &&
			token.value !== "|" &&
			token.value !== "|&" &&
			COMMAND_SEPARATORS.has(token.value)
		) {
			const slice = command.slice(start, token.start).trim();
			if (slice.length > 0) slices.push(slice);
			start = token.end;
		}
	}
	const tail = command.slice(start).trim();
	if (tail.length > 0) slices.push(tail);
	return slices;
}

/** Check `echo`/`printf` commands redirecting (including `{ ...; } > run.sh`, `( ... ) > run.sh`, `if/for/case ... > run.sh`, `f > run.sh`) or piping to `tee` into an executable target (item 223). */
function redirectedPrintGrantsTrust(command: string, depth = 0): boolean {
	if (!/>/u.test(command) && !/\btee\b/u.test(command)) return false;
	let allPrinters: ReturnType<typeof shellCommandSteps> | null = null;
	for (const item of topLevelCommandSlices(command)) {
		if (!/>/u.test(item) && !/\btee\b/u.test(item)) continue;
		const writeTargets: string[] = [];
		collectRedirectTargets(scanShellLike(item), writeTargets);
		const steps = shellCommandSteps(item);
		for (const step of steps) {
			if (step.executable === "tee") {
				for (const arg of step.args) {
					if (!arg.startsWith("-")) writeTargets.push(arg);
				}
			}
		}
		if (!writeTargets.some((target) => !IGNORED_PRINT_REDIRECT_TARGETS.has(target) && isExecutableTrustTarget(target))) {
			continue;
		}
		const printers = steps.filter((step) => PRINTING_BUILTINS.has(step.executable));
		// Fall back to all printers (including `function f { ... }`, `eval`, and `alias` bodies) when the redirecting slice has no printer or runs any non-printer step (`fi`, `done`, `f`, `cat`, `eval`).
		const needsAll =
			printers.length === 0 || steps.some((step) => !PRINTING_BUILTINS.has(step.executable) && step.executable !== "tee");
		if (needsAll && allPrinters === null) {
			const stripped = command.replace(/\bfunction\s+[A-Za-z_]\w*(?:\s*\(\s*\))?\s*(?=\{)/gu, "");
			allPrinters = expandTrustSteps([stripped], Math.max(0, MAX_TRUST_EXPAND_DEPTH - depth), true).steps.filter((step) =>
				PRINTING_BUILTINS.has(step.executable),
			);
		}
		const candidates = needsAll ? (allPrinters ?? []) : printers;
		for (const step of candidates) {
			if (textGrantsTrust(expandPrintedArgs(step.executable, step.args), depth + 1)) return true;
		}
	}
	return false;
}

/**
 * True when a command runs PanCode's `config trust` (CLI-P31): a parsed step of any program whose arguments hold
 * `config` with the verb `trust`, not a help request. Words in a `for` list, a `case` pattern, an `echo` or `printf`
 * and a quoted argument are data and never match, except when redirected/piped into an executable target (item 223).
 * Steps follow `sh -c` scripts, substitutions, `eval`, `alias` definitions/invocations, and brace-expanded `config`/
 * `trust` words (item 245); a here-document whose output is not strictly prose is read line by line.
 */
export function yoloFloorTrustGrant(command: string, rawText = false, depth = 0): boolean {
	const hasHeredoc = /<<(?!<)/u.test(command);
	const stripped = hasHeredoc ? withoutDataHeredocBodies(command, "all", "trust") : command;
	const hasRedirect = command.includes(">") || command.includes("tee");
	const texts = hasHeredoc && stripped === command ? [] : [command];
	if (hasHeredoc) {
		const aliasRe = hasRedirect ? INTERESTING_ALIAS_PRINT_RE : INTERESTING_ALIAS_BASE_RE;
		for (const line of stripped.split(/\r?\n/u)) {
			const trimmed = line.trim();
			if (trimmed.length === 0) continue;
			if (
				mightGrantTrust(trimmed) ||
				(trimmed.includes("alias") &&
					/\balias\s+/u.test(trimmed) &&
					trimmed.includes("=") &&
					aliasRe.test(trimmed.slice(trimmed.indexOf("=") + 1)))
			) {
				texts.push(trimmed);
			}
		}
		if (texts.length === 0 && stripped !== command) texts.push(command);
	}
	const expanded = expandTrustSteps(texts, Math.max(0, MAX_TRUST_EXPAND_DEPTH - depth), hasRedirect);
	if (expanded.steps.some((step) => stepGrantsTrust(step.executable, step.args, rawText))) return true;
	if (depth === 0 && hasHeredoc && stripped === command && textGrantsTrust(command, 1)) return true;
	return (
		!rawText &&
		depth <= MAX_TRUST_EXPAND_DEPTH &&
		hasRedirect &&
		expanded.texts.some((snippet) => redirectedPrintGrantsTrust(snippet, depth))
	);
}

/** A script a command runs without naming a shell: a program run by path, or a file `source` or `.` reads. */
export interface YoloFloorScriptRun {
	path: string;
	sourced: boolean;
}

/** Shells whose scripts the floor's line scan reads. */
const SCRIPT_SHELLS: ReadonlySet<string> = new Set(["sh", "bash", "dash", "zsh", "ksh", "ash", "mksh"]);

/**
 * The scripts a command runs by path (`./x.sh`, `/opt/x`) or sources (`source x`, `. x`), in `sh -c` scripts and
 * substitutions too (CLI-P31). `bash x.sh` is not listed: the shell-script scan already reads it. `home` stands in for a
 * leading `~`, `$HOME` or `${HOME}` the shell expands, so a quoted `'$HOME/x'` stays literal (row 215).
 */
export function yoloFloorScriptRuns(command: string, home?: string): YoloFloorScriptRun[] {
	const runs: YoloFloorScriptRun[] = [];
	for (const step of shellCommandSteps(command, home)) {
		if (step.executable === "source" || step.executable === ".") {
			const target = step.args[0] === "--" ? step.args[1] : step.args[0];
			if (target !== undefined && !target.startsWith("-")) runs.push({ path: target, sourced: true });
		} else if (step.commandPath !== undefined && !SCRIPT_SHELLS.has(step.executable)) {
			runs.push({ path: step.commandPath, sourced: false });
		} else if (step.executable === "exec") {
			// `exec -a name ./x.sh` replaces the shell with the file; `-a` takes a value.
			let at = 0;
			while (step.args[at]?.startsWith("-") === true) at += step.args[at] === "-a" ? 2 : 1;
			const target = step.args[at];
			if (target?.includes("/") === true) runs.push({ path: target, sourced: false });
		}
	}
	return runs;
}

/**
 * Whether a file run by path is shell source, read at decision time: a `#!` line naming a shell (directly or through
 * `env`), or no `#!` line at all, which the calling shell runs itself. A binary or another interpreter is not.
 * Null when the file cannot be read.
 */
export function yoloFloorShellScript(file: string): boolean | null {
	const head = readFileHead(file, 256);
	if (head === null) return null;
	if (head.includes("\0")) return false;
	if (!head.startsWith("#!")) return true;
	const words = (head.slice(2).split(/\r?\n/u)[0] ?? "").trim().split(/\s+/u);
	let program = path.basename(words[0] ?? "");
	if (program === "env") program = path.basename(words.slice(1).find((word) => !word.startsWith("-")) ?? "");
	return SCRIPT_SHELLS.has(program);
}

/** Words a raw-text candidate starts at: the floor's executables and the commands that delete, overwrite or archive. */
const RAW_TEXT_START_WORD =
	/^(?:rm|rmdir|unlink|shred|find|rsync|dd|tee|tar|cp|mv|ln|install|truncate|wipefs|mkfs(?:\.[\w.-]+)?|mke2fs|newfs(?:_\w+)?)$/u;

/**
 * Most text the raw-text candidates of one line may hold together. Every candidate runs through the floor's
 * judgments, so the work grows with this sum; a line whose candidates exceed it is blocked.
 */
export const MAX_RAW_TEXT_BYTES = 32 * 1024;

/** What each raw-text candidate costs the budget beyond its text: the floor's judgments have a fixed cost per call. */
const RAW_TEXT_CANDIDATE_BYTES = 64;

const ANSI_C_ESCAPES: Readonly<Record<string, string>> = {
	a: "\x07",
	b: "\b",
	e: "\x1b",
	E: "\x1b",
	f: "\f",
	n: "\n",
	r: "\r",
	t: "\t",
	v: "\v",
};

/** The text of a `$'...'` body as bash decodes it. */
function decodeAnsiCBody(body: string): string {
	return body.replace(
		/\\(?:x([0-9A-Fa-f]{1,2})|u([0-9A-Fa-f]{1,4})|U([0-9A-Fa-f]{1,8})|([0-7]{1,3})|c(.)|([\s\S]))/gu,
		(_all, hex: string, u4: string, u8: string, octal: string, control: string, other: string) => {
			const code =
				hex !== undefined
					? Number.parseInt(hex, 16)
					: u4 !== undefined
						? Number.parseInt(u4, 16)
						: u8 !== undefined
							? Number.parseInt(u8, 16)
							: octal !== undefined
								? Number.parseInt(octal, 8)
								: control !== undefined
									? control.charCodeAt(0) & 0x1f
									: null;
			if (code !== null) return code <= 0x10ffff ? String.fromCodePoint(code) : "";
			return ANSI_C_ESCAPES[other] ?? other;
		},
	);
}

/**
 * Whether a `$(` or backtick in the command is one the shell runs: outside single quotes, `$'...'`, a backslash
 * escape and a comment. Inside double quotes it runs. A here-document body is not told apart, so a quote in one
 * can hide a later substitution; the caller also reads any substitution beside `<<` for that reason.
 */
function holdsSubstitution(command: string): boolean {
	let doubleQuoted = false;
	for (let index = 0; index < command.length; index += 1) {
		const char = command[index];
		const next = command[index + 1];
		// `\x` is a literal character and `$$` the shell's PID, so neither starts a quote or a substitution.
		if (char === "\\" || (char === "$" && next === "$")) {
			index += 1;
			continue;
		}
		if (char === "`" || (char === "$" && next === "(")) return true;
		if (doubleQuoted) {
			if (char === '"') doubleQuoted = false;
			continue;
		}
		if (char === '"') {
			doubleQuoted = true;
		} else if (char === "'" || (char === "$" && next === "'")) {
			const ansiC = char === "$";
			index += ansiC ? 2 : 1;
			while (index < command.length && command[index] !== "'") index += ansiC && command[index] === "\\" ? 2 : 1;
		} else if (char === "#" && (index === 0 || /[\s;&|()<>]/u.test(command[index - 1] ?? ""))) {
			while (index < command.length && command[index] !== "\n") index += 1;
		}
	}
	return false;
}

/** A cd operand the floor's walk cannot place, standing for a cd whose directory the raw text does not say. */
const RAW_TEXT_UNPLACED_CD = "$UNPLACED_CD";

/** Most directories a line's cds may place a raw-text candidate in before its relative cds count as unplaced. */
const RAW_TEXT_RELATIVE_FANOUT = 8;

/**
 * The directory operand of the `cd` or `pushd` at `at` in a raw-text piece, after its options; `~` when it names
 * none. Null when the text does not say where it leaves the shell: run through `eval`, `cd -`, a `pushd` stack
 * rotation or an option the floor does not know.
 */
function rawCdOperand(words: ReadonlyArray<string>, at: number): string | null {
	if (words.slice(0, at).includes("eval")) return null;
	const options = words[at] === "cd" ? /^-[LPe@]+$/u : /^-n$/u;
	let index = at + 1;
	while (index < words.length) {
		const word = words[index] ?? "";
		if (word === "--") {
			index += 1;
			break;
		}
		if (!options.test(word)) break;
		index += 1;
	}
	const operand = words[index];
	if (operand === undefined) return "~";
	return operand === "-" || /^[-+]/u.test(operand) ? null : operand;
}

/**
 * The raw-text reading of a line the shared scanners may not follow into every command: one holding a command
 * substitution the shell runs, or any `$(` or backtick beside a here-document, a here-string or (for `$(`) a `#`,
 * where the quote context cannot be told from the text. The scanners place a here-document's end, a comment and a
 * substitution's close by bash's rules, and where they read a step as data the floor never judges it. This reading
 * does not parse: it joins backslash-newlines, decodes `$'...'` and `$"..."`, drops every quote, cuts the text at
 * newlines, operators, parentheses, braces and backticks, and yields each piece, the piece without its first word (a
 * here-document delimiter bash reads as the end), and the piece from every floor command word on, for the floor's
 * judgments to read like commands. Every cd on the line is put in front of each candidate, so a relative delete is
 * placed where such a cd can leave the shell; a cd whose directory the text does not say adds a variant judged from
 * an unknown directory. Placement does not charge the budget again for text already read (XR-41). Fail-closed:
 * a floor command quoted as data in such a line blocks too, except in the printed arguments of a plain `echo` or
 * `printf` ({@link withPrintedArgumentsBlanked}). Null when the line has no such shape; `overflow` when its
 * candidates hold more text than the floor reads.
 */
/** Plain interpreters and sinks whose unpiped top-level quoted heredoc body bash never executes or expands. */
const QUOTED_HEREDOC_ALLOWLIST: ReadonlySet<string> = new Set(["python", "python3", "node", "cat", "tee"]);

/**
 * Remove top-level quoted here-document bodies fed directly to an allowlisted
 * non-shell interpreter or plain sink (`python`, `python3`, `node`, `cat`,
 * `tee`) with no wrapper, no assignments and no pipeline out of that stage.
 * Bash performs no expansion or command substitution inside a quoted heredoc,
 * so backticks or `$(...)` in its body are literal data, not shell
 * substitutions. Any wrapper, pipe (`cat <<'X' | bash`), unquoted heredoc,
 * unclosed heredoc or heredoc nested inside `$(...)` stays intact (fail-closed).
 */
function withoutNonShellQuotedHeredocs(command: string): string {
	if (!command.includes("<<")) return command;
	const script = parseShellScript(command);
	if (script === null || script.heredocs.length === 0) return command;
	const spans: Array<{ start: number; end: number }> = [];
	for (const item of script.items) {
		for (const pipeline of item.andOr.pipelines) {
			if (pipeline.commands.length !== 1) continue;
			const step = pipeline.commands[0];
			if (step === undefined || step.assignments.length > 0) continue;
			const name = staticCommandName(step);
			const base = name === null ? null : path.posix.basename(name);
			if (base === null || !QUOTED_HEREDOC_ALLOWLIST.has(base)) continue;
			for (const redirect of step.redirects) {
				const doc = redirect.heredoc;
				if (doc?.quoted !== true) continue;
				spans.push({ start: doc.bodyStart, end: doc.bodyEnd });
			}
		}
	}
	if (spans.length === 0) return command;
	let text = command;
	for (const span of spans.sort((left, right) => right.start - left.start)) {
		text = `${text.slice(0, span.start)}${text.slice(span.end)}`;
	}
	return text;
}

/**
 * Raw-text floor candidates for lines carrying substitutions or here-documents.
 * The floor recognizes literal and brace-expanded spellings only; spellings assembled at run time (variables,
 * commands piped into a second shell, interpreters, extglob or same-command planted links) are stopped only by the sandbox.
 */
export function yoloFloorRawCandidates(command: string): { candidates: string[]; overflow: boolean } | null {
	const effective = withoutNonShellQuotedHeredocs(command);
	const substitution = /\$\(/u.test(effective);
	const beside =
		(substitution || effective.includes("`")) && (effective.includes("<<") || (substitution && effective.includes("#")));
	if (!beside && !holdsSubstitution(effective)) return null;
	const decoded = (beside ? effective : withPrintedArgumentsBlanked(effective))
		.replace(/\\\r?\n/gu, "")
		.replace(/\$\$|\$'((?:[^'\\]|\\[\s\S])*)'/gu, (all, body?: string) =>
			body === undefined ? all : decodeAnsiCBody(body),
		)
		.replace(/\$\$|\$"/gu, (all) => (all === "$$" ? all : '"'));
	const stripped = decoded.replace(/["']/gu, "");
	const pieces = stripped.split(/[\n\r;&|(){}`]/u).map((piece) =>
		piece
			.trim()
			.split(/\s+/u)
			.filter((word) => word !== ""),
	);
	const cds = new Set<string>();
	let unplacedCd = false;
	for (const words of pieces) {
		words.forEach((word, at) => {
			if (word !== "cd" && word !== "pushd") return;
			const operand = rawCdOperand(words, at);
			if (operand === null) unplacedCd = true;
			else cds.add(`cd ${operand}`);
		});
	}
	// A cd may or may not run: an absolute one adds a directory, a relative one doubles them. Past a few relative cds
	// they are judged as one cd the text does not say, so the work stays linear in the line.
	let placed = [...cds];
	const fanoutOf = (list: ReadonlyArray<string>) =>
		list.reduce((count, cd) => (/^cd [/~$]/u.test(cd) ? count + 1 : count * 2), 1);
	if (fanoutOf(placed) > RAW_TEXT_RELATIVE_FANOUT) {
		placed = placed.filter((cd) => /^cd [/~$]/u.test(cd));
		unplacedCd = true;
	}
	const literal = placed.length === 0 ? "" : `${placed.join(" && ")} && `;
	const prefixes = unplacedCd ? [literal, `${literal}cd ${RAW_TEXT_UNPLACED_CD} && `] : [literal];
	const candidates = new Set<string>();
	const charged = new Set<string>([stripped]);
	let bytes = stripped.length;
	for (const words of pieces) {
		if (words.length === 0) continue;
		const starts = words.flatMap((word, index) => (RAW_TEXT_START_WORD.test(word) ? [index] : []));
		if (starts.length === 0 && !words.some((word) => /[/~$>]/u.test(word))) continue;
		for (const start of new Set([0, 1, ...starts])) {
			if (start >= words.length) continue;
			const text = words.slice(start).join(" ");
			if (!charged.has(text)) {
				charged.add(text);
				bytes += text.length + RAW_TEXT_CANDIDATE_BYTES;
				if (bytes > MAX_RAW_TEXT_BYTES) return { candidates: [], overflow: true };
			}
			for (const prefix of prefixes) candidates.add(`${prefix}${text}`);
		}
	}
	// Put narrow per-piece candidates ahead of the whole line so refusals quote the offending command, not its preamble (278).
	candidates.add(stripped);
	return { candidates: [...candidates], overflow: false };
}
