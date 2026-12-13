// SPDX-License-Identifier: LicenseRef-PanCode-1.0 AND MIT
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type { SettingsAreaId } from "../core/settings-areas.js";
import { isExtensionCommandToken } from "../domains/extensions/operator-commands.js";
import type { ExtensionReloadOutcome } from "../entry/extension-reload.js";
import type { NoticeLevel } from "./notice-source.js";
import type {
	BuiltinSlashCommand,
	SlashCommand,
	SlashCommandContext,
	SlashCommandKind,
} from "./slash-command-types.js";
import { COMPACT_POSITIONALS, CONTEXT_SLASH_COMMANDS } from "./slash-handlers/context.js";
import { FLEET_SLASH_COMMANDS } from "./slash-handlers/fleet.js";
import { HARNESS_SLASH_COMMANDS } from "./slash-handlers/harness.js";
import { MEMORY_SLASH_COMMANDS } from "./slash-handlers/memory.js";
import { MODEL_SLASH_COMMANDS } from "./slash-handlers/model.js";
import { SESSION_SLASH_COMMANDS } from "./slash-handlers/session.js";
import { fromArgsOrUsage, usageError } from "./slash-handlers/usage-error.js";
import { WORK_SLASH_COMMANDS } from "./slash-handlers/work.js";
import { matchFromSpec, type ParsedArgs, usageLine } from "./slash-spec.js";

/**
 * Ported from pi-coding-agent's BUILTIN_SLASH_COMMANDS registry. Each entry owns
 * one user-facing slash command: how it parses, which SlashCommand kinds it
 * produces, and how those kinds execute. Adding a new command is one entry
 * rather than extending two parallel switches.
 *
 * This module is a CLI seam, which constrains what it may import.
 * `src/cli/run.ts` reaches `parseSlashCommand` here so a headless
 * `pancode run "/typo"` refuses the token by the same shape test and the same
 * registry membership the editor uses; a second copy of the parser would drift
 * from this one on the first command added. That makes the CLI a reacher of
 * everything this file statically imports, so nothing here may reach the
 * interactive render graph: no theme, no overlay frame, no overlay module, no
 * `../engine/tui.js`. Those modules share one bundle chunk with the instant
 * shell's Stage 0 closure, and a second, disjoint reacher makes esbuild split
 * it, which is a startup-latency regression rather than a style problem. The
 * parse-time data tables the registry needs live in leaves for that reason,
 * such as `COUNCIL_SYNTHESIS_LABEL` in `./council.js`. Import from those,
 * not from overlays that re-export them.
 *
 * Boundaries rule6 in `tests/boundaries/check-boundaries.ts` refuses a violation
 * at lint time; `tests/extended/instant-shell-import-graph.test.ts` is the
 * measurement it protects.
 *
 * The registry entries live in `./slash-handlers/`, and this file imports them
 * statically, so the same constraint holds for every module there.
 */

export type { SettingsAreaId };

function usageNotice(entry: BuiltinSlashCommand, subcommand?: string): string {
	return usageLine(entry, subcommand).trim();
}

/**
 * Prints the one usage answer and keeps the draft: a bare command is a
 * question and gets its usage as information; anything else is a mistake and
 * gets an error naming the reason, then the usage line.
 */
export function answerUsage(
	command: Extract<SlashCommand, { kind: "usage-error" }>,
	ctx: SlashCommandContext,
): "rejected" {
	const entry = BUILTIN_SLASH_COMMANDS.find((candidate) => candidate.name === command.command);
	const usage = entry ? usageNotice(entry, command.subcommand) : `usage: /${command.command}`;
	const reason = command.reason?.trim().replace(/\.+$/u, "") ?? "";
	if (command.bare === true || reason.length === 0) ctx.notice("info", usage);
	else ctx.notice("error", `${reason}. ${usage}`);
	ctx.render?.();
	return "rejected";
}

const SURFACE_SLASH_COMMANDS: ReadonlyArray<BuiltinSlashCommand> = [
	{
		name: "attach",
		rank: 3,
		acp: false,
		description: "Let another terminal watch this session, answer its approvals, or pair",
		group: "PanCode",
		kinds: ["attach"],
		args: {
			subcommands: {
				observe: {},
				approve: {},
				pair: {},
				off: {},
				eligible: { positionals: [{ name: "link-id", required: true }] },
				revoke: { positionals: [{ name: "link-id", required: true }] },
				handover: { positionals: [{ name: "link-id", required: true }] },
				reclaim: {},
			},
		},
		subcommandDescriptions: {
			observe: "Open attach for watchers only",
			approve: "Also let attached clients answer the approval card",
			pair: "Also let attached clients steer or start turns with plain text",
			off: "Close the attach socket and drop every client",
			eligible: "Grant input eligibility to one live admitted link without widening global consent",
			revoke: "Revoke input eligibility from one live admitted link",
			handover: "Hand input control from this host to one live eligible link",
			reclaim: "Reclaim input control for the owner after confirmed holder loss",
		},
		fromArgs(parsed) {
			if (parsed.error) return usageError("attach", parsed.error, parsed.subcommand);
			const action = parsed.subcommand;
			if (action === "eligible" || action === "revoke" || action === "handover") {
				const targetLinkId = parsed.positionals[0];
				if (!targetLinkId) return usageError("attach", `${action} requires a live target linkId`, action);
				if (parsed.positionals.length > 1)
					return usageError("attach", `Unexpected argument: ${parsed.positionals[1]}`, action);
				return { kind: "attach", action, targetLinkId };
			}
			if (parsed.positionals.length > 0) return usageError("attach", `Unexpected argument: ${parsed.positionals[0]}`);
			if (action === "observe" || action === "approve" || action === "pair" || action === "off" || action === "reclaim")
				return { kind: "attach", action };
			return { kind: "attach", action: "status" };
		},
		handle(command, ctx) {
			if (command.kind !== "attach") return;
			if (!ctx.attach) {
				ctx.notice("warn", "attach is available only in the interactive terminal");
				return "rejected";
			}
			if (command.action === "status") {
				ctx.notice("info", ctx.attach.status());
				return;
			}
			if (command.action === "reclaim") {
				if (!ctx.attach.localLinkId || !ctx.attach.reclaimControl) {
					ctx.notice("warn", "host session control is unavailable on this surface");
					return "rejected";
				}
				const res = ctx.attach.reclaimControl(ctx.attach.localLinkId());
				if (!res.ok) {
					ctx.notice("warn", `attach reclaim refused (${res.code}): ${res.reason}`);
					return "rejected";
				}
				ctx.notice("info", "reclaimed input control for this terminal");
				return;
			}
			if (command.action === "eligible" || command.action === "revoke") {
				if (!ctx.attach.checkLocalInputGrant || !ctx.attach.grantEligibility || !command.targetLinkId) {
					ctx.notice("warn", "host session control is unavailable on this surface");
					return "rejected";
				}
				const held = ctx.attach.checkLocalInputGrant();
				if (!held.ok) {
					ctx.notice("warn", `attach ${command.action} refused (${held.code}): ${held.reason}`);
					return "rejected";
				}
				const res = ctx.attach.grantEligibility(command.targetLinkId, command.action === "eligible");
				if (!res.ok) {
					ctx.notice("warn", `attach ${command.action} refused (${res.code}): ${res.reason}`);
					return "rejected";
				}
				ctx.notice(
					"info",
					`${command.action === "eligible" ? "granted" : "revoked"} input eligibility for ${command.targetLinkId}`,
				);
				return;
			}
			if (command.action === "handover") {
				if (!ctx.attach.localLinkId || !ctx.attach.localGrantId || !ctx.attach.handoverControl || !command.targetLinkId) {
					ctx.notice("warn", "host session control is unavailable on this surface");
					return "rejected";
				}
				const grantId = ctx.attach.localGrantId();
				if (grantId === null) {
					ctx.notice("warn", "attach handover refused (not-holder): this terminal does not currently hold input control");
					return "rejected";
				}
				const res = ctx.attach.handoverControl(ctx.attach.localLinkId(), grantId, command.targetLinkId);
				if (!res.ok) {
					ctx.notice("warn", `attach handover refused (${res.code}): ${res.reason}`);
					return "rejected";
				}
				ctx.notice("info", `handed input control to ${res.holderLinkId}`);
				return;
			}
			const ceiling =
				command.action === "off"
					? null
					: command.action === "observe"
						? "observer"
						: command.action === "approve"
							? "approver"
							: "pair";
			void ctx.attach.admit(ceiling).then((result) => ctx.notice(result.level, result.text));
		},
	},
	{
		name: "voice",
		rank: 2,
		acp: false,
		description: "Open the voice menu, check readiness, or control local dictation",
		group: "PanCode",
		kinds: ["voice"],
		args: {
			subcommands: { status: {}, start: {}, stop: {}, cancel: {}, models: {}, words: {}, phone: {}, settings: {} },
		},
		subcommandDescriptions: {
			status: "Show voice state, keybinding, recorder, engine, model, and platform requirements",
			start: "Start local dictation into the composer",
			stop: "Stop listening and transcribe into the composer",
			cancel: "Abort dictation without inserting text",
			models: "Choose the pinned Moonshine model or a local streaming GGUF verified by SHA-256",
			words: "Inspect, add, change, or remove saved dictation words and phrase expansions",
			phone: "Inspect PanVoice phone status, redacted logs, opt-in setup/restart, or open a read-only line",
			settings: "Open Keyboard settings to change the voice trigger key",
		},
		fromArgs(parsed) {
			if (parsed.error) return usageError("voice", parsed.error, parsed.subcommand);
			if (parsed.positionals.length > 0) return usageError("voice", `Unexpected argument: ${parsed.positionals[0]}`);
			const action = parsed.subcommand;
			if (
				action === "status" ||
				action === "start" ||
				action === "stop" ||
				action === "cancel" ||
				action === "models" ||
				action === "words" ||
				action === "phone" ||
				action === "settings"
			)
				return { kind: "voice", action };
			return { kind: "voice", action: "menu" };
		},
		handle(command, ctx) {
			if (command.kind !== "voice") return;
			if (!ctx.voice) {
				ctx.notice("warn", "voice is available only in the interactive terminal");
				return "rejected";
			}
			ctx.voice(command.action);
		},
	},
	{
		name: "board",
		rank: 3,
		acp: false,
		description: "Show or hide the Board panel: Data, Chart, and Experiment views in-process",
		group: "PanCode",
		kinds: ["board"],
		args: { positionals: [{ name: "view", required: false }], subcommands: { hide: {}, close: {} } },
		subcommandDescriptions: {
			hide: "Close the Board panel and return to Chat",
			close: "Close the Board panel and return to Chat",
		},
		fromArgs(parsed) {
			if (parsed.error) return usageError("board", parsed.error);
			if (parsed.subcommand === "hide" || parsed.subcommand === "close")
				return { kind: "board", action: parsed.subcommand };
			const view = parsed.positionals[0];
			return { kind: "board", action: view === undefined ? "toggle" : { view } };
		},
		handle(command, ctx) {
			if (command.kind !== "board") return;
			if (!ctx.openBoard) {
				ctx.notice("info", "Board panel is only available in interactive mode; /views board lists the same views.");
				return;
			}
			const result = ctx.openBoard(command.action);
			if (result.status === "not-found") {
				ctx.notice("warn", `No board view is called ${result.view}. Views: ${result.views.join(", ")}.`);
			} else if (result.status === "not-open") {
				ctx.notice("warn", "The Board panel is not open.");
			} else if (result.status === "busy") {
				ctx.notice("info", "Close the active dialog before opening Board.");
			} else if (result.status === "closed" && (command.action === "hide" || command.action === "close")) {
				ctx.notice("info", "Board panel closed.");
			}
		},
	},
	{
		name: "web",
		rank: 2,
		acp: false,
		description: "Open this session on the web (or print its URL where no browser can open)",
		group: "PanCode",
		kinds: ["web"],
		args: {},
		fromArgs: fromArgsOrUsage("web", { kind: "web" }),
		handle(_command, ctx) {
			if (ctx.openWeb) void ctx.openWeb();
			else ctx.notice("info", "/web is only available in interactive mode; run `pancode gui`");
		},
	},
];

const CANONICAL_SLASH_COMMANDS: ReadonlyArray<BuiltinSlashCommand> = [
	...HARNESS_SLASH_COMMANDS,
	...WORK_SLASH_COMMANDS,
	...CONTEXT_SLASH_COMMANDS,
	...FLEET_SLASH_COMMANDS,
	...MEMORY_SLASH_COMMANDS,
	...SURFACE_SLASH_COMMANDS,
	...MODEL_SLASH_COMMANDS,
	...SESSION_SLASH_COMMANDS,
];

const contextCommand = CANONICAL_SLASH_COMMANDS.find((entry) => entry.name === "context");
export const BUILTIN_SLASH_COMMANDS: ReadonlyArray<BuiltinSlashCommand> = [
	...CANONICAL_SLASH_COMMANDS,
	...(contextCommand
		? [
				{
					...contextCommand,
					aliases: [],
					name: "compact",
					rank: 1 as const,
					acp: false as const,
					kinds: [],
					description: "Shrink session context (alias for /context compact)",
					args: { positionals: [...COMPACT_POSITIONALS] },
					subcommandDescriptions: {},
					fromArgs: (parsed: ParsedArgs): SlashCommand =>
						parsed.error
							? { kind: "usage-error", command: "compact", reason: parsed.error }
							: { kind: "compact", instructions: parsed.rest },
				},
			]
		: []),
];

export const HANDLER_BY_KIND = new Map<SlashCommandKind, BuiltinSlashCommand>();
const COMMAND_NAMES = new Set<string>();
for (const entry of BUILTIN_SLASH_COMMANDS) {
	if (COMMAND_NAMES.has(entry.name)) {
		throw new Error(`BUILTIN_SLASH_COMMANDS: command name "${entry.name}" is registered more than once`);
	}
	COMMAND_NAMES.add(entry.name);
	for (const kind of entry.kinds) {
		if (HANDLER_BY_KIND.has(kind)) {
			throw new Error(`BUILTIN_SLASH_COMMANDS: kind "${kind}" is owned by multiple entries`);
		}
		HANDLER_BY_KIND.set(kind, entry);
	}
}

/** Alias name to the command line it stands for, without the leading slash. */
const ALIAS_TARGETS = new Map<string, { command: string; line: string }>();
for (const entry of BUILTIN_SLASH_COMMANDS) {
	for (const alias of entry.aliases ?? []) {
		if (COMMAND_NAMES.has(alias.name)) {
			throw new Error(`BUILTIN_SLASH_COMMANDS: alias "${alias.name}" of /${entry.name} equals the command /${alias.name}`);
		}
		const other = ALIAS_TARGETS.get(alias.name);
		if (other) {
			throw new Error(
				`BUILTIN_SLASH_COMMANDS: alias "${alias.name}" is claimed by both /${other.command} and /${entry.name}`,
			);
		}
		ALIAS_TARGETS.set(alias.name, {
			command: entry.name,
			line: alias.args ? `${entry.name} ${alias.args}` : entry.name,
		});
	}
}

/** Every name a typed `/name` reaches a built-in by, so an extension's bare alias never takes one. */
export const BUILTIN_SLASH_NAMES: ReadonlySet<string> = new Set([...COMMAND_NAMES, ...ALIAS_TARGETS.keys()]);

/** `/clear foo` becomes `/new foo`; anything that is not an alias comes back unchanged. */
function resolveAlias(trimmed: string): string {
	const match = /^\/([A-Za-z][A-Za-z0-9-]*)(?=\s|$)/u.exec(trimmed);
	const target = match ? ALIAS_TARGETS.get(match[1] ?? "") : undefined;
	if (!match || !target) return trimmed;
	const rest = trimmed.slice(match[0].length).trim();
	return `/${target.line}${rest ? ` ${rest}` : ""}`;
}

/**
 * A token that could only have been meant as a command: one word of letters,
 * digits, hyphens, or colons after the leading slash. Colons are included so
 * namespaced forms such as `/skill:name` fail closed instead of becoming
 * model input.
 *
 * A spelling that names no command would otherwise reach the model as prose.
 * Measured: `/compact` sent that way was answered "/compact (completed)" in six
 * output tokens while context stayed at 9%, no compaction summary was written,
 * and no hook fired. The operator read a completion that never happened. Only
 * active commands run, so anything command-shaped that the registry does not
 * claim fails here rather than being answered by a model that will invent a
 * result.
 *
 * The shape test is what keeps that from swallowing ordinary text, because a
 * leading slash is also how an absolute path starts. `/home/user/notes` and
 * `/not/a/command` carry a separator, so they are not one word and still reach
 * the model unchanged.
 *
 * One word followed by prose stays ambiguous: `/status please` is the defect
 * and `/tmp is full` is a sentence, and nothing in the text separates them. It
 * resolves as a command, so a sentence that has to open this way needs
 * COMMAND_ESCAPE.
 */
const COMMAND_SHAPED_TOKEN = /^[A-Za-z][A-Za-z0-9:-]*$/u;

/**
 * Prefix that sends a command-shaped line to the model as text.
 *
 * A leading space cannot be the escape: the terminal engine trims the submitted
 * line inside its own submit path, so the parser only ever sees text with the
 * whitespace already gone. A backslash survives the trim. It claims one
 * character and only in front of a slash, so `\\server\share` and
 * `\note to self` are still ordinary text.
 */
const COMMAND_ESCAPE = "\\/";

/** Pure slash-command parser: no I/O, no side effects. Walks the registry in order. */
/**
 * One notice line for a reload outcome. Success when the generation committed
 * cleanly; warn when it committed with dropped hooks or declaration issues;
 * error when it was refused and the previous generation stays active.
 */
export function formatExtensionReloadNotice(outcome: ExtensionReloadOutcome): [NoticeLevel, string] {
	if (outcome.status !== "committed") {
		return ["error", `extensions: reload rejected (${outcome.reason}); generation ${outcome.generation} stays active`];
	}
	const delta = outcome.changed
		? `changed: +${outcome.added.length} -${outcome.removed.length} ~${outcome.modified.length}`
		: "unchanged";
	const issueCount = outcome.hooks.fileIssues + outcome.hooks.issues;
	const hookParts = [`${outcome.hooks.registered} registered`];
	if (outcome.hooks.dropped > 0) hookParts.push(`${outcome.hooks.dropped} dropped`);
	if (issueCount > 0) hookParts.push(`${issueCount} issue${issueCount === 1 ? "" : "s"}`);
	if (outcome.hooks.overridden > 0) hookParts.push(`${outcome.hooks.overridden} overridden`);
	const level: NoticeLevel = outcome.hooks.dropped > 0 || issueCount > 0 ? "warn" : "success";
	return [level, `extensions: generation ${outcome.generation} committed (${delta}); hooks: ${hookParts.join(", ")}`];
}

/**
 * A rejected `/modle` stays in the composer as an editable draft, so typing
 * `/thinking` after it submits `/modle/thinking`. Every segment of that token is
 * command-shaped and the last one is a command, which a path such as
 * `/tmp/x is broken` is not; the line is refused like the typo, not sent to the model.
 */
function isComposedCommandToken(token: string): boolean {
	const segments = token.split("/");
	if (segments.length < 2 || !segments.every((segment) => COMMAND_SHAPED_TOKEN.test(segment))) return false;
	const kind = parseSlashCommand(`/${segments[segments.length - 1]}`).kind;
	return kind !== "unknown" && kind !== "unknown-command" && kind !== "empty";
}

export function parseSlashCommand(input: string): SlashCommand {
	if (/^\s*\/rename\s+$/u.test(input)) {
		return { kind: "usage-error", command: "rename", reason: "Session name must not be empty or whitespace-only" };
	}
	const trimmed = input.trim();
	if (trimmed.length === 0) return { kind: "empty" };
	if (trimmed.startsWith(COMMAND_ESCAPE)) return { kind: "unknown", text: trimmed.slice(1) };
	const resolved = resolveAlias(trimmed);
	for (const entry of BUILTIN_SLASH_COMMANDS) {
		const match = entry.match ? entry.match(resolved) : matchFromSpec(entry, resolved);
		if (match) return match;
	}
	if (trimmed.startsWith("/")) {
		const token = trimmed.slice(1).split(/\s+/u)[0] ?? "";
		if (COMMAND_SHAPED_TOKEN.test(token) || isExtensionCommandToken(token) || isComposedCommandToken(token))
			return { kind: "unknown-command", token, text: trimmed };
	}
	return { kind: "unknown", text: trimmed };
}
