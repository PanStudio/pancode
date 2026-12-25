// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { basenameToken, commandTokenIndex, isEnvAssignment, isRelativeCommandPath } from "../../core/command-token.js";
import { RAW_SEPARATORS } from "../../core/path-canonical.js";
import type { ShellToken } from "../../core/shell-scan.js";
import {
	COMMAND_SEPARATORS,
	cachedShellScan,
	scanShellText,
	shellCommandArguments,
	shellCommandWords,
	splitSegments,
} from "../../core/shell-scan.js";
import { checkWordOf, pastIdentityPrefix, validationWrappersInForce } from "./check-prefix.js";
import { isInterestingWriteTarget, redirectWriteTarget } from "./command-write-targets.js";
import type { GitInvocation } from "./git-policy.js";
import { gitInvocations } from "./git-policy.js";
import { withoutHeredocBodies } from "./heredoc-bodies.js";
import { homeExpanded, INNER_SHELL_MAX_DEPTH, segmentShellScript, windowsShellScript } from "./shell-segments.js";
import type { ShellScript } from "./shell-syntax.js";
import { parseShellScript } from "./shell-syntax.js";
import { checkStepMatch } from "./validation-check-match.js";

/** One simple-command segment produced by walking the command and its nested substitutions and `-c` scripts. */
export interface NestedSegment {
	readonly tokens: ReadonlyArray<ShellToken>;
	readonly depth: number;
	readonly via: "top" | "substitution" | "script";
}

/**
 * Shared step reading across all three step views (`stepsOf`, `reading.steps(home)`, `reading.checkSteps`).
 * Fields that a view does not compute are optional.
 */
export interface CommandStepReading {
	/** Tokens of this simple command segment, redirections kept. */
	tokens: ShellToken[];
	/** Literal words of the step with redirections removed (home-expanded in `steps(home)`). */
	argv: string[];
	/** Command word index in `argv` past wrappers and assignments, or null when no command stands there. */
	index: number | null;
	/** Lowercased basename of the command word, or "" for a redirect with no command. */
	executable: string;
	/** Literal words after the command word, redirections removed. */
	args: string[];
	/** Targets of `>`-style redirects that replace the file's contents; `>>` is not listed. */
	truncatingRedirects: string[];
	/** `NAME=value` words before the command word (after an `env` too), as written; absent when none. */
	assignments?: string[];
	/** The command word is a relative path such as `./sbatch` or `bin/ssh`: a workspace file, not on PATH. */
	relativePath?: true;
	/** The command word as written, home expanded, when it names a file by path (`./x.sh`, `/opt/run`, `~/bin/x`). */
	commandPath?: string;
	/**
	 * The word a check reader judges: past every built-in prefix and past a declared wrapper when the command behind
	 * it is a check (FX-44). Computed by `stepsOf` and `checkSteps`.
	 */
	check?: number | null;
	/** `check` stands behind a declared wrapper (FX-44). Computed by `stepsOf` and `checkSteps`. */
	declared?: boolean;
	/** The separator joining this step to the next; `""` where two separators meet, null for the last step. */
	joinedBy?: string | null;
	/** Subshells `(` opened right before this step. Computed by `stepsOf` and `checkSteps`. */
	opens?: number;
	/** Subshells `)` closed right after this step. Computed by `stepsOf` and `checkSteps`. */
	closes?: number;
	/** Where its command starts past leading `time`, transparent wrappers and declared check prefixes. */
	command?: number;
	/** No word is one the shell would rewrite: no expansion, substitution, glob or `~`. */
	literal?: boolean;
	/** True when this step opens or closes a subshell. */
	grouped?: boolean;
}

/** Shared, lazily computed reading of a single bash command string. */
export interface CommandReading {
	readonly text: string;
	readonly tokens: ReadonlyArray<ShellToken>;
	readonly bodyless: ReadonlyArray<ShellToken>;
	readonly nest: ReadonlyArray<NestedSegment>;
	readonly nestBodyless: ReadonlyArray<NestedSegment>;
	readonly deep: ReadonlyArray<ShellToken>;
	readonly unparsed: boolean;
	steps(home?: string): ReadonlyArray<CommandStepReading>;
	readonly checkSteps: ReadonlyArray<CommandStepReading>;
	readonly git: ReadonlyArray<GitInvocation>;
	readonly syntax: ShellScript | null;
}

interface NestWalkState {
	nest: NestedSegment[];
	unparsed: boolean;
	sawHeredoc: boolean;
}

interface NestWalkResult extends NestWalkState {
	deep: ShellToken[];
}

function walkLevel(
	src: string,
	preScannedTokens: ShellToken[] | undefined,
	depth: number,
	via: "top" | "substitution" | "script",
	skipHeredocBodies: boolean,
	state: NestWalkState,
): ShellToken[] {
	if (src.includes("<<")) state.sawHeredoc = true;
	const tokens = preScannedTokens ?? scanShellText(skipHeredocBodies ? withoutHeredocBodies(src, true) : src);
	const segments = splitSegments(tokens);
	const subDeeps: Array<{ start: number; tokens: ShellToken[] }> = [];
	const scriptDeeps: ShellToken[][] = [];
	for (const segment of segments) {
		state.nest.push({ tokens: segment, depth, via });
		const words = shellCommandArguments(segment);
		let script = segmentShellScript(words);
		if (script === null) script = windowsShellScript(words);
		if (script === undefined) state.unparsed = true;
		for (const token of segment) {
			for (const substitution of token.substitutions ?? []) {
				if (depth >= INNER_SHELL_MAX_DEPTH) {
					state.unparsed = true;
				} else {
					const subTokens = walkLevel(substitution, undefined, depth + 1, "substitution", skipHeredocBodies, state);
					if (!skipHeredocBodies) subDeeps.push({ start: token.start, tokens: subTokens });
				}
			}
		}
		if (typeof script === "string") {
			if (depth >= INNER_SHELL_MAX_DEPTH) {
				state.unparsed = true;
			} else {
				const scriptTokens = walkLevel(script, undefined, depth + 1, "script", skipHeredocBodies, state);
				if (!skipHeredocBodies) scriptDeeps.push(scriptTokens);
			}
		}
	}
	if (skipHeredocBodies || depth >= INNER_SHELL_MAX_DEPTH) return tokens;
	// Pushed one by one: spreading a very long nested command into `push` overflows the call stack.
	const deep: ShellToken[] = [...tokens];
	for (const { start, tokens: subTokens } of subDeeps) {
		deep.push({ value: ";", operator: true, quoted: false, start, end: start });
		for (const token of subTokens) deep.push(token);
	}
	for (const scriptTokens of scriptDeeps) {
		deep.push({ value: ";", operator: true, quoted: false, start: 0, end: 0 });
		for (const token of scriptTokens) deep.push(token);
	}
	return deep;
}

function walkNest(src: string, preScannedTokens: ShellToken[] | undefined, skipHeredocBodies: boolean): NestWalkResult {
	const state: NestWalkState = { nest: [], unparsed: false, sawHeredoc: false };
	const deep = walkLevel(src, preScannedTokens, 0, "top", skipHeredocBodies, state);
	return { ...state, deep };
}

function truncatingRedirectsOf(segment: ReadonlyArray<ShellToken>, home?: string): string[] {
	const truncatingRedirects: string[] = [];
	for (let index = 0; index < segment.length - 1; index += 1) {
		const operator = segment[index];
		// `<>` opens read-write and does not truncate.
		if (operator === undefined || [">>", "&>>", "<>"].includes(operator.value)) continue;
		const target = redirectWriteTarget(operator, segment[index + 1]);
		const targetToken = segment[index + 1];
		if (target !== null && targetToken !== undefined && isInterestingWriteTarget(target)) {
			truncatingRedirects.push(homeExpanded(targetToken, home));
		}
	}
	return truncatingRedirects;
}

/** Split a token run into command steps, tracking separators, subshell nesting and check prefixes. */
export function stepsOf(tokens: ReadonlyArray<ShellToken>): CommandStepReading[] {
	const steps: CommandStepReading[] = [];
	let current: ShellToken[] = [];
	let separator: string | null = null;
	let opens = 0;
	const endStep = (): void => {
		if (current.length === 0) return;
		const previous = steps.at(-1);
		if (previous !== undefined) previous.joinedBy = separator;
		separator = null;
		const argv = shellCommandArguments(current);
		const index = commandTokenIndex(argv);
		// A step that runs a check behind a built-in prefix or a declared wrapper is read as that check (FX-44).
		const check = checkWordOf(argv, checkStepMatch);
		const truncatingRedirects = truncatingRedirectsOf(current);
		steps.push({
			tokens: current,
			argv,
			index,
			executable: index === null ? "" : basenameToken(argv[index]),
			args: index === null ? [] : argv.slice(index + 1),
			truncatingRedirects,
			check: check.index,
			declared: check.declared,
			joinedBy: null,
			opens,
			closes: 0,
		});
		opens = 0;
		current = [];
	};
	for (const token of tokens) {
		if (token.operator && COMMAND_SEPARATORS.has(token.value)) {
			endStep();
			// A subshell's status is its last command's, so `(cd lib && make) && npm test` joins `make` to the check by `&&`.
			if (token.value === "(") opens += 1;
			else if (token.value === ")") {
				const last = steps.at(-1);
				if (opens > 0) opens -= 1;
				else if (last !== undefined) last.closes = (last.closes ?? 0) + 1;
			}
			if (token.value === "(" || token.value === ")") continue;
			// Two separators in a row (`) ;`) join no simple pair, so neither can hand a change to a check.
			separator = separator === null && steps.length > 0 ? token.value : "";
			continue;
		}
		current.push(token);
	}
	endStep();
	return steps;
}

function buildCheckSteps(command: string, bodyless: ReadonlyArray<ShellToken>): CommandStepReading[] {
	return stepsOf(bodyless).map((step) => {
		let start = 0;
		// Read through the same prefixes a check reader does, so `/usr/bin/timeout 300 npm test` is `npm test` (FX-44).
		for (let past = -1; past !== start; ) {
			past = start;
			start = pastIdentityPrefix(step.argv, start);
		}
		const literal = shellCommandWords(step.tokens).every((token) => {
			if (
				token.substitutions?.length ||
				token.hiddenContent ||
				token.ansiCQuoted ||
				token.homeRelative ||
				token.unquotedBrace
			)
				return false;
			const raw = command.slice(token.start, token.end);
			if (/[$`]/u.test(raw) && !/^'[^']*'$/u.test(raw)) return false;
			return token.quoted || !/[*?[]/u.test(token.value);
		});
		return {
			...step,
			command: start,
			literal,
			grouped: (step.opens ?? 0) > 0 || (step.closes ?? 0) > 0,
		};
	});
}

class LazyCommandReading implements CommandReading {
	private _tokens: ShellToken[] | undefined;
	private _bodyless: ShellToken[] | undefined;
	private _nestWalk: NestWalkResult | undefined;
	private _nestBodyless: NestedSegment[] | undefined;
	private _stepsNoHome: CommandStepReading[] | undefined;
	private _stepsByHome: Map<string, CommandStepReading[]> | undefined;
	private _checkSteps: CommandStepReading[] | undefined;
	private _git: GitInvocation[] | undefined;
	private _syntax: ShellScript | null | undefined;

	constructor(readonly text: string) {}

	get tokens(): ShellToken[] {
		this._tokens ??= scanShellText(this.text);
		return this._tokens;
	}

	get bodyless(): ShellToken[] {
		if (this._bodyless === undefined) {
			this._bodyless = this.text.includes("<<") ? [...cachedShellScan(this.text, true).tokens] : this.tokens;
		}
		return this._bodyless;
	}

	private ensureNest(): NestWalkResult {
		this._nestWalk ??= walkNest(this.text, this.tokens, false);
		return this._nestWalk;
	}

	get nest(): ReadonlyArray<NestedSegment> {
		return this.ensureNest().nest;
	}

	get nestBodyless(): ReadonlyArray<NestedSegment> {
		if (this._nestBodyless === undefined) {
			if (this._nestWalk !== undefined && !this._nestWalk.sawHeredoc) {
				this._nestBodyless = this._nestWalk.nest;
			} else if (!this.text.includes("<<")) {
				const full = this.ensureNest();
				this._nestBodyless = full.sawHeredoc ? walkNest(this.text, undefined, true).nest : full.nest;
			} else {
				this._nestBodyless = walkNest(this.text, undefined, true).nest;
			}
		}
		return this._nestBodyless;
	}

	get deep(): ShellToken[] {
		return this.ensureNest().deep;
	}

	get unparsed(): boolean {
		return this.ensureNest().unparsed;
	}

	steps(home?: string): CommandStepReading[] {
		if (home === undefined) {
			this._stepsNoHome ??= this.buildSteps(undefined);
			return [...this._stepsNoHome];
		}
		this._stepsByHome ??= new Map();
		let cached = this._stepsByHome.get(home);
		if (cached === undefined) {
			cached = this.buildSteps(home);
			this._stepsByHome.set(home, cached);
		}
		return [...cached];
	}

	get checkSteps(): CommandStepReading[] {
		// Declared validation wrappers are live settings and resolve against cwd, so only the empty-wrapper case caches.
		if (validationWrappersInForce().length > 0) return buildCheckSteps(this.text, this.bodyless);
		this._checkSteps ??= buildCheckSteps(this.text, this.bodyless);
		return this._checkSteps;
	}

	get git(): GitInvocation[] {
		if (this._git === undefined) {
			this._git = gitInvocations(this.text, /\\\r?\n/u.test(this.text) ? undefined : this.tokens);
		}
		return this._git;
	}

	get syntax(): ShellScript | null {
		if (this._syntax === undefined) {
			this._syntax = parseShellScript(this.text);
		}
		return this._syntax;
	}

	private buildSteps(home?: string): CommandStepReading[] {
		const steps: CommandStepReading[] = [];
		// A here-document body is data for the command, not commands; one surviving inside a substitution or `sh -c`
		// script cannot be told from commands, so only top-level commands are described then.
		const body = this.text.includes("<<") ? withoutHeredocBodies(this.text) : this.text;
		let segments: ReadonlyArray<ShellToken[]>;
		if (/<<(?!<)/u.test(body)) {
			segments = splitSegments(body === this.text ? this.tokens : scanShellText(body));
		} else if (body === this.text) {
			segments = this.nest.map((entry) => [...entry.tokens]);
		} else {
			segments = walkNest(body, undefined, false).nest.map((entry) => [...entry.tokens]);
		}
		for (const segment of segments) {
			const truncatingRedirects = truncatingRedirectsOf(segment, home);
			const argv = shellCommandWords(segment).map((token) => homeExpanded(token, home));
			const commandIndex = commandTokenIndex(argv);
			if (commandIndex === null) {
				if (truncatingRedirects.length > 0) {
					steps.push({
						tokens: segment,
						argv,
						index: null,
						executable: "",
						args: [],
						truncatingRedirects,
					});
				}
				continue;
			}
			const commandWord = argv[commandIndex] ?? "";
			const assignments = argv.slice(0, commandIndex).filter(isEnvAssignment);
			steps.push({
				tokens: segment,
				argv,
				index: commandIndex,
				executable: basenameToken(argv[commandIndex]),
				args: argv.slice(commandIndex + 1),
				truncatingRedirects,
				...(assignments.length > 0 ? { assignments } : {}),
				...(isRelativeCommandPath(argv[commandIndex]) ? { relativePath: true as const } : {}),
				...(RAW_SEPARATORS.test(commandWord) ? { commandPath: commandWord } : {}),
			});
		}
		return steps;
	}
}

/** Bounded LRU cache of recent readings so every safety rule judging one bash call reads the text once. */
const recentReadings = new Map<string, CommandReading>();

const RECENT_READING_LIMIT = 16;

/** Return the shared, lazily populated reading for `text`. */
export function readCommand(text: string): CommandReading {
	let reading = recentReadings.get(text);
	if (reading === undefined) {
		reading = new LazyCommandReading(text);
		if (recentReadings.size >= RECENT_READING_LIMIT) {
			const oldest = recentReadings.keys().next().value;
			if (oldest !== undefined) recentReadings.delete(oldest);
		}
	} else {
		recentReadings.delete(text);
	}
	recentReadings.set(text, reading);
	return reading;
}
