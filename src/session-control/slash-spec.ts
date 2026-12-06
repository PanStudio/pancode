// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { flagValuePlaceholder, renderArgsSpec } from "../core/views/slash-words.js";
import type { SlashCommand } from "./slash-command-types.js";

export interface CommandFlagSpec {
	/** Unique flag name, e.g. "--connection". */
	name: string;
	/** True when the flag consumes the next token as its value. */
	takesValue?: boolean;
	/** True when every occurrence is retained; see {@link CommandArgsSpec.strictFlags} for a repeat of any other flag. */
	repeatable?: boolean;
	/** Closed set of legal values; parse failure produces the usage result. */
	values?: ReadonlyArray<string>;
	/** Usage placeholder, e.g. "slot" renders as `[--slot <slot>]`. */
	valueName?: string;
	/** Runtime completion source attached by name; providers are wired separately. */
	completionSlot?: CompletionSlotName;
}

export interface CommandPositionalSpec {
	name: string; // e.g. "agent", "task"
	required: boolean;
	/** Closed values in semantic/manifest order. */
	values?: ReadonlyArray<string>;
	/** Greedy tail: consumes the rest of the line verbatim (task text, compact instructions). */
	rest?: boolean;
	/** Runtime completion source attached by name; providers are wired separately. */
	completionSlot?: CompletionSlotName;
}

/**
 * Stable names for dynamic completion sources. The interactive presentation
 * supplies a read-only catalog for every slot; declare a slot only with its source.
 */
export const COMPLETION_SLOT_NAMES = [
	"agents",
	"presets",
	"connections",
	"models",
	"external-agents",
	"rosters",
	"shareable-runs",
	"skills",
	"playbooks",
	"tasks",
	"runs",
	"pane-presets",
	"thinking-levels",
	"paths",
] as const;

export type CompletionSlotName = (typeof COMPLETION_SLOT_NAMES)[number];

export interface CommandArgsSpec {
	flags?: ReadonlyArray<CommandFlagSpec>;
	positionals?: ReadonlyArray<CommandPositionalSpec>;
	/** Subcommands with their own args, e.g. archive export/import. */
	subcommands?: Record<string, CommandArgsSpec>;
	/**
	 * For commands shaped like `<name> <rest...>`, continue recognizing
	 * declared flags after earlier positionals until the first non-declared-flag
	 * token starts the rest text. Off by default so established rest commands
	 * keep their byte-for-byte parsing.
	 */
	parseFlagsBeforeRest?: boolean;
	/** Recognize flags throughout a rest positional (operator task acceptance). */
	parseFlagsInRest?: boolean;
	/**
	 * Strict flag parsing: a non-repeatable flag given twice is a usage error,
	 * and an unquoted `--word` after a value flag is the next flag, not its
	 * value. Off by default, where the last occurrence wins (`/run --model a
	 * --model b` runs on b) and the next token is the value whatever it is.
	 */
	strictFlags?: boolean;
	/**
	 * Complete declared flags between the words of a rest positional that
	 * `parseFlagsInRest` reads. Off by default, so a rest slot stops completing
	 * once its text begins (`/fleet run <playbook> <task>`).
	 */
	completeFlagsInRest?: boolean;
}

export interface ParsedArgs {
	flags: Map<string, string | true>;
	flagValues: Map<string, string[]>;
	positionals: string[];
	rest?: string;
	subcommand?: string;
	error?: string; // human-readable cause used in the usage notice
}

export function usageLine(entry: { name: string; args?: CommandArgsSpec }, subcommand?: string): string {
	const prefix = `/${entry.name}`;
	const argsSpec = entry.args ?? {};

	if (subcommand && argsSpec.subcommands?.[subcommand]) {
		const subSpec = argsSpec.subcommands[subcommand];
		const subStr = renderArgsSpec(subSpec);
		return `\nusage: ${prefix} ${subcommand}${subStr ? ` ${subStr}` : ""}\n`;
	}

	if (argsSpec.subcommands) {
		const subParts: string[] = [];
		const rootSpec: CommandArgsSpec = {
			...(argsSpec.flags ? { flags: argsSpec.flags } : {}),
			...(argsSpec.positionals ? { positionals: argsSpec.positionals } : {}),
		};
		const rootStr = renderArgsSpec(rootSpec);
		if (rootStr.length > 0) subParts.push(`${prefix} ${rootStr}`);
		for (const [subName, subSpec] of Object.entries(argsSpec.subcommands)) {
			const subStr = renderArgsSpec(subSpec);
			subParts.push(`${prefix} ${subName}${subStr ? ` ${subStr}` : ""}`);
		}
		return `\nusage: ${subParts.join(" | ")}\n`;
	}

	const argsStr = renderArgsSpec(argsSpec);
	return `\nusage: ${prefix}${argsStr ? ` ${argsStr}` : ""}\n`;
}

/** One argument token: its value, its source text, and whether the source opened with a quote. */
interface ArgToken {
	token: string;
	raw: string;
	quoted: boolean;
}

/** A token source the parser walks: a typed line, or argv whose elements are already tokens. */
interface ArgCursor {
	/** True when only whitespace remains. */
	atEnd(): boolean;
	mark(): number;
	reset(mark: number): void;
	/** The next token after any whitespace, or null at the end. */
	read(): ArgToken | null;
	/** Everything left, trimmed, as rest text; consumes it. */
	rest(): string;
}

function lineCursor(argsLine: string): ArgCursor {
	let index = 0;
	const skipWhitespace = (): void => {
		while (index < argsLine.length && /\s/.test(argsLine[index] ?? "")) index++;
	};
	return {
		atEnd() {
			skipWhitespace();
			return index >= argsLine.length;
		},
		mark: () => index,
		reset(mark) {
			index = mark;
		},
		// A token ends at whitespace unless a quote is open: `--var task="do it"`
		// and `--var "task=do it"` both carry the spaces through, and the quotes
		// themselves are dropped. An unterminated quote runs to the end of the line.
		read() {
			skipWhitespace();
			const tokenStart = index;
			let token = "";
			let quote: string | null = null;
			while (index < argsLine.length) {
				const char = argsLine[index] ?? "";
				if (quote !== null) {
					if (char === quote) quote = null;
					else token += char;
					index++;
					continue;
				}
				if (char === '"' || char === "'") {
					quote = char;
					index++;
					continue;
				}
				if (/\s/.test(char)) break;
				token += char;
				index++;
			}
			if (index === tokenStart) return null;
			const first = argsLine[tokenStart];
			return { token, raw: argsLine.slice(tokenStart, index), quoted: first === '"' || first === "'" };
		},
		rest() {
			const text = argsLine.slice(index).trim();
			index = argsLine.length;
			return text;
		},
	};
}

/**
 * Parse a typed argument line with the terminal's grammar: a quoted `--word`
 * stays a value and rest text after `--` stays verbatim, so an ACP prompt line
 * reaches the same values the terminal would.
 */
export function parseCommandArgsLine(spec: CommandArgsSpec, argsLine: string): ParsedArgs {
	return parseArgs(spec, lineCursor(argsLine));
}

/** Pre-tokenized argv (ACP): each element is one token verbatim, so its spaces and quotes stay inside it. */
function argvCursor(argv: ReadonlyArray<string>): ArgCursor {
	let index = 0;
	return {
		atEnd: () => index >= argv.length,
		mark: () => index,
		reset(mark) {
			index = mark;
		},
		read() {
			if (index >= argv.length) return null;
			const token = argv[index++] ?? "";
			return { token, raw: token, quoted: false };
		},
		rest() {
			const text = argv.slice(index).join(" ").trim();
			index = argv.length;
			return text;
		},
	};
}

function parseArgs(spec: CommandArgsSpec, cursor: ArgCursor): ParsedArgs {
	const flags = new Map<string, string | true>();
	const flagValues = new Map<string, string[]>();
	const positionals: string[] = [];
	let subcommand: string | undefined;
	let rest: string | undefined;

	let currentSpec = spec;

	if (currentSpec.subcommands && !cursor.atEnd()) {
		const start = cursor.mark();
		const sub = cursor.read();
		const subSpec = sub && sub.raw === sub.token ? currentSpec.subcommands[sub.token] : undefined;
		if (sub && subSpec) {
			subcommand = sub.token;
			currentSpec = subSpec;
		} else {
			cursor.reset(start);
		}
	}

	const flagSpecs = currentSpec.flags ?? [];
	const positionalSpecs = currentSpec.positionals ?? [];
	let positionalIndex = 0;

	const seenFlags = new Set<string>();
	const consumeFlag = (matchedFlagSpec: CommandFlagSpec, token: string): string | null => {
		const flagName = matchedFlagSpec.name;
		if (currentSpec.strictFlags && !matchedFlagSpec.repeatable && seenFlags.has(flagName)) {
			return `duplicate flag: ${flagName}`;
		}
		seenFlags.add(flagName);
		if (matchedFlagSpec.takesValue) {
			const value = cursor.atEnd() ? null : cursor.read();
			if (value === null) return `Flag ${token} requires a value`;
			// An unquoted `--word` is the next flag, not this one's value; quote it to pass it as a value.
			if (currentSpec.strictFlags && !value.quoted && value.token.startsWith("--")) {
				return `Flag ${token} requires a value`;
			}
			const val = value.token;

			if (matchedFlagSpec.values && !matchedFlagSpec.values.includes(val)) {
				return `Invalid value for ${flagName}: ${val}`;
			}

			if (matchedFlagSpec.repeatable) {
				const next = [...(flagValues.get(flagName) ?? []), val];
				flagValues.set(flagName, next);
				flags.set(flagName, next.join(" "));
			} else {
				flagValues.set(flagName, [val]);
				flags.set(flagName, val);
			}
			return null;
		}
		flags.set(flagName, true);
		return null;
	};

	const errorResult = (error: string): ParsedArgs => ({
		flags,
		flagValues,
		positionals,
		...(subcommand !== undefined ? { subcommand } : {}),
		error,
	});

	while (!cursor.atEnd()) {
		const currentPositionalSpec = positionalSpecs[positionalIndex];
		if (currentPositionalSpec?.rest) {
			if (currentSpec.parseFlagsInRest) {
				const text: string[] = [];
				const failWithRest = (error: string): ParsedArgs => {
					const restVal = text.join(" ").trim();
					if (restVal) positionals.push(restVal);
					return errorResult(error);
				};
				while (!cursor.atEnd()) {
					const read = cursor.read();
					if (!read) break;
					if (read.token === "--") {
						text.push(cursor.rest());
						break;
					}
					const flag = flagSpecs.find((item) => item.name === read.token);
					if (flag) {
						const error = consumeFlag(flag, read.token);
						if (error) return failWithRest(error);
					} else if (read.token.startsWith("--")) return failWithRest(`Unknown flag: ${read.token}`);
					else text.push(read.raw);
				}
				const restVal = text.join(" ").trim();
				if (restVal) {
					positionals.push(restVal);
					rest = restVal;
				} else if (currentPositionalSpec.required) {
					return errorResult(`Missing required argument: ${currentPositionalSpec.name}`);
				}
				positionalIndex++;
				break;
			}
			if (currentSpec.parseFlagsBeforeRest) {
				while (!cursor.atEnd()) {
					const tokenStart = cursor.mark();
					const read = cursor.read();
					if (read === null) break;
					const matchedFlagSpec = flagSpecs.find((f) => f.name === read.token);
					if (!matchedFlagSpec) {
						cursor.reset(tokenStart);
						break;
					}
					const error = consumeFlag(matchedFlagSpec, read.token);
					if (error) return errorResult(error);
				}
			}
			const restVal = cursor.rest();
			if (restVal.length > 0) {
				positionals.push(restVal);
				rest = restVal;
			}
			positionalIndex++;
			break;
		}

		const read = cursor.read();
		if (read === null) break;
		const token = read.token;

		let isFlag = false;
		let matchedFlagSpec: CommandFlagSpec | undefined;

		if (token.startsWith("--")) {
			matchedFlagSpec = flagSpecs.find((f) => f.name === token);
			if (matchedFlagSpec) {
				isFlag = true;
			} else {
				return errorResult(`Unknown flag: ${token}`);
			}
		}

		if (isFlag && matchedFlagSpec) {
			const error = consumeFlag(matchedFlagSpec, token);
			if (error) return errorResult(error);
		} else {
			if (positionalIndex < positionalSpecs.length) {
				positionals.push(token);
				positionalIndex++;
			} else {
				return errorResult(`Unexpected argument: ${token}`);
			}
		}
	}

	for (let idx = positionalIndex; idx < positionalSpecs.length; idx++) {
		const spec = positionalSpecs[idx];
		if (spec?.required) {
			return {
				flags,
				flagValues,
				positionals,
				...(subcommand !== undefined ? { subcommand } : {}),
				error: `Missing required argument: ${spec.name}`,
			};
		}
	}

	return {
		flags,
		flagValues,
		positionals,
		...(subcommand !== undefined ? { subcommand } : {}),
		...(rest !== undefined ? { rest } : {}),
	};
}

export interface ArgCompletion {
	/** Canonical replacement for the token under the cursor. */
	token: string;
	/** Grammar hint rendered beside the suggestion, e.g. a flag's value placeholder. */
	hint?: string;
	completionSlot?: CompletionSlotName;
	description?: string;
	disabledReason?: string;
	/** A completion with another grammatical slot receives a space on Tab. */
	hasNextSlot: boolean;
	/**
	 * The parser demands this slot: a flag's awaited value or a required
	 * positional. Flags are optional; verb rows are marked by the caller, which
	 * knows whether the bare command runs.
	 */
	required: boolean;
}

interface ArgCompletionResult {
	completions: ArgCompletion[];
	/** Half-open replacement range in argumentText. Quotes are outside the range. */
	tokenStart: number;
	tokenEnd: number;
	quote?: '"' | "'";
	/** Structured second-level list, rather than a flat top-level command row. */
	submenu?: { parent: string; canGoBack: true };
}

interface CompletionToken {
	value: string;
	start: number;
	end: number;
	contentStart: number;
	contentEnd: number;
	quote?: '"' | "'";
}

/** Tokenize without losing source ranges; unterminated quotes intentionally run to EOL. */
function completionTokens(text: string): CompletionToken[] {
	const tokens: CompletionToken[] = [];
	let index = 0;
	while (index < text.length) {
		while (index < text.length && /\s/.test(text[index] ?? "")) index++;
		if (index >= text.length) break;
		const start = index;
		let quote: '"' | "'" | undefined;
		if (text[index] === '"' || text[index] === "'") {
			quote = text[index] as '"' | "'";
			index++;
		}
		const contentStart = index;
		let value = "";
		while (index < text.length) {
			const char = text[index] ?? "";
			if (quote) {
				if (char === quote) break;
			} else if (/\s/.test(char)) {
				break;
			} else if (char === '"' || char === "'") {
				// Quotes embedded in a token group their contents but are not values.
				const embedded = char;
				index++;
				while (index < text.length && text[index] !== embedded) value += text[index++] ?? "";
				if (text[index] === embedded) index++;
				continue;
			}
			value += char;
			index++;
		}
		const contentEnd = index;
		if (quote && text[index] === quote) index++;
		tokens.push({ value, start, end: index, contentStart, contentEnd, ...(quote ? { quote } : {}) });
	}
	return tokens;
}

function tokenAtCursor(text: string, cursor: number): { current: CompletionToken; completed: CompletionToken[] } {
	const safeCursor = Math.max(0, Math.min(cursor, text.length));
	const tokens = completionTokens(text);
	const containing = tokens.find((token) => safeCursor >= token.start && safeCursor <= token.end);
	if (containing) {
		return { current: containing, completed: tokens.filter((token) => token.end <= containing.start) };
	}
	return {
		current: { value: "", start: safeCursor, end: safeCursor, contentStart: safeCursor, contentEnd: safeCursor },
		completed: tokens.filter((token) => token.end <= safeCursor),
	};
}

/**
 * State reached after replaying the completed tokens of an argument line
 * against a spec, mirroring parseArgs: which non-repeatable flags are spent,
 * whether the cursor sits in a flag's value slot, how many positionals are
 * filled, and whether free rest text has begun (after which nothing completes).
 */
interface CompletionWalk {
	usedFlags: Set<string>;
	awaitingValue: CommandFlagSpec | null;
	positionalIndex: number;
	restBegun: boolean;
}

function walkCompletedTokens(spec: CommandArgsSpec, tokens: ReadonlyArray<string>): CompletionWalk {
	const flagSpecs = spec.flags ?? [];
	const positionalSpecs = spec.positionals ?? [];
	const walk: CompletionWalk = { usedFlags: new Set(), awaitingValue: null, positionalIndex: 0, restBegun: false };
	for (const token of tokens) {
		if (walk.awaitingValue) {
			walk.awaitingValue = null;
			continue;
		}
		const atRest = positionalSpecs[walk.positionalIndex]?.rest === true;
		const flagsInRest = atRest && spec.parseFlagsInRest === true && spec.completeFlagsInRest === true;
		// `--` ends flag parsing inside a flag-aware rest; what follows is text.
		if (flagsInRest && token === "--") {
			walk.restBegun = true;
			break;
		}
		const flagsParseable = !atRest || spec.parseFlagsBeforeRest === true || flagsInRest;
		const matched = flagsParseable && token.startsWith("--") ? flagSpecs.find((flag) => flag.name === token) : undefined;
		if (matched) {
			walk.usedFlags.add(matched.name);
			if (matched.takesValue) walk.awaitingValue = matched;
			continue;
		}
		// Rest words between flags keep the slot open when the rest parses flags.
		if (flagsInRest) continue;
		if (atRest) {
			walk.restBegun = true;
			break;
		}
		walk.positionalIndex += 1;
	}
	return walk;
}

function flagCompletions(spec: CommandArgsSpec, walk: CompletionWalk, current: string): ArgCompletion[] {
	const available = (spec.flags ?? []).filter((flag) => flag.repeatable === true || !walk.usedFlags.has(flag.name));
	const lower = current.toLowerCase();
	const rows = available
		.filter((flag) => flag.name.toLowerCase().startsWith(lower))
		.map((flag) => ({ flag, name: flag.name }));
	return rows.map(({ flag, name }) => ({
		token: name,
		...(flag.takesValue ? { hint: `<${flagValuePlaceholder(flag)}>` } : {}),
		hasNextSlot: flag.takesValue === true,
		required: false,
	}));
}

/**
 * Complete the trailing token of a slash command's argument text against its
 * args spec: subcommand names in first position, declared flags wherever the
 * grammar still parses flags, and closed value sets in a flag's value slot.
 * Free text (positionals, open flag values, rest) never completes; returning
 * null closes the suggestion list. The walk mirrors parseArgs so a completion
 * is always a token the parser would accept.
 */
export function completeArgs(
	spec: CommandArgsSpec,
	argumentText: string,
	cursor = argumentText.length,
): ArgCompletionResult | null {
	const { current: currentToken, completed: completedTokens } = tokenAtCursor(argumentText, cursor);
	const current = currentToken.value.slice(0, Math.max(0, cursor - currentToken.contentStart));
	const completed = completedTokens.map((token) => token.value);
	const range = {
		tokenStart: currentToken.contentStart,
		tokenEnd: currentToken.contentEnd,
		...(currentToken.quote ? { quote: currentToken.quote } : {}),
	};

	const completions: ArgCompletion[] = [];
	let active = spec;
	let walkTokens = completed;
	let submenu: ArgCompletionResult["submenu"];

	if (spec.subcommands) {
		const first = completed[0];
		if (first === undefined) {
			for (const [name, subSpec] of Object.entries(spec.subcommands)) {
				if (!name.toLowerCase().startsWith(current.toLowerCase())) continue;
				const hint = renderArgsSpec(subSpec);
				completions.push({
					token: name,
					...(hint.length > 0 ? { hint } : {}),
					hasNextSlot: hint.length > 0,
					required: false,
				});
			}
			submenu = { parent: "", canGoBack: true };
		} else if (spec.subcommands[first]) {
			active = spec.subcommands[first];
			walkTokens = completed.slice(1);
		}
	}

	const walk = walkCompletedTokens(active, walkTokens);

	if (walk.restBegun) {
		return completions.length > 0 ? { completions, ...range, ...(submenu ? { submenu } : {}) } : null;
	}

	if (walk.awaitingValue) {
		for (const value of walk.awaitingValue.values ?? []) {
			if (value.toLowerCase().startsWith(current.toLowerCase()))
				completions.push({ token: value, hasNextSlot: true, required: true });
		}
		if (walk.awaitingValue.completionSlot) {
			completions.push({
				token: current,
				completionSlot: walk.awaitingValue.completionSlot,
				hasNextSlot: true,
				required: true,
			});
		}
		return completions.length > 0 ? { completions, ...range, ...(submenu ? { submenu } : {}) } : null;
	}

	const atRest = (active.positionals ?? [])[walk.positionalIndex]?.rest === true;
	const positional = (active.positionals ?? [])[walk.positionalIndex];
	const positionalRequired = positional?.required === true;
	for (const value of positional?.values ?? []) {
		if (value.toLowerCase().startsWith(current.toLowerCase())) {
			completions.push({
				token: value,
				hasNextSlot: walk.positionalIndex + 1 < (active.positionals?.length ?? 0),
				required: positionalRequired,
			});
		}
	}
	if (positional?.completionSlot && !current.startsWith("-")) {
		completions.push({
			token: current,
			completionSlot: positional.completionSlot,
			hasNextSlot: walk.positionalIndex + 1 < (active.positionals?.length ?? 0),
			required: positionalRequired,
		});
	}
	const flagsParseable =
		!atRest ||
		active.parseFlagsBeforeRest === true ||
		(active.parseFlagsInRest === true && active.completeFlagsInRest === true);
	if (flagsParseable && (current.length === 0 || current.startsWith("-"))) {
		completions.push(...flagCompletions(active, walk, current));
	}

	return completions.length > 0 ? { completions, ...range, ...(submenu ? { submenu } : {}) } : null;
}

export function matchFromSpec(
	entry: {
		name: string;
		args?: CommandArgsSpec;
		fromArgs?: (parsed: ParsedArgs, trimmed: string) => SlashCommand;
	},
	trimmed: string,
): SlashCommand | null {
	const matchedPrefix = `/${entry.name}`;
	if (trimmed !== matchedPrefix && !trimmed.startsWith(`${matchedPrefix} `)) return null;
	const argsLine = trimmed.slice(matchedPrefix.length);
	const parsed = parseArgs(entry.args ?? {}, lineCursor(argsLine));

	if (entry.fromArgs) {
		const command = entry.fromArgs(parsed, trimmed);
		// A command typed with no arguments at all is a question, not a mistake.
		if (command.kind === "usage-error" && argsLine.trim().length === 0) return { ...command, bare: true };
		return command;
	}

	return null;
}

/**
 * Parse a spec-typed command from argv whose elements are already tokens (ACP):
 * `["edit", "u1", "--note", "retry twice"]` keeps "retry twice" as one value
 * wherever it stands, which a line rebuilt from the elements could not.
 * Returns null when the entry has no spec parser.
 */
export function matchFromSpecArgv(
	entry: {
		name: string;
		args?: CommandArgsSpec;
		fromArgs?: (parsed: ParsedArgs, trimmed: string) => SlashCommand;
	},
	argv: ReadonlyArray<string>,
): SlashCommand | null {
	if (!entry.fromArgs) return null;
	const parsed = parseArgs(entry.args ?? {}, argvCursor(argv));
	const line = argv.length === 0 ? `/${entry.name}` : `/${entry.name} ${argv.join(" ")}`;
	const command = entry.fromArgs(parsed, line);
	if (command.kind === "usage-error" && argv.length === 0) return { ...command, bare: true };
	return command;
}
