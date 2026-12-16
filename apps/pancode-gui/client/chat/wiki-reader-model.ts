// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { CommandCatalog, CommandRequest, CommandResult } from "../../contracts/steering.js";
import type { ControlState } from "./control-model.js";

const CURSOR_TOKEN_RE = /^cursor:v1:[A-Za-z0-9_-]{1,190}$/u;
const NEXT_LINE_RE = /^Next: \/context wiki (cursor:v1:[A-Za-z0-9_-]{1,190})(?: \((lines \d+-\d+ of \d+)\))?$/u;
const OPEN_LINE_RE = /^ {2}open: \/context wiki (cursor:v1:[A-Za-z0-9_-]{1,190})$/u;
const ENTRY_ID_RE = /^- (\S+) \[/u;

export type WikiCursorToken = `cursor:v1:${string}`;
export type WikiActionToken = "--changed" | "update" | WikiCursorToken;

export interface WikiReaderAccess {
	readonly supported: boolean;
	readonly canInvoke: boolean;
	readonly grantId: string | null;
	readonly reason: string | null;
	readonly reasonTone: "note" | "error";
}

export type WikiRequestToken = { readonly seq: number; readonly sessionId: string; readonly grantId: string };
export type WikiTokenAction = { readonly label: string; readonly token: WikiCursorToken };

export interface WikiReadView {
	readonly text: string;
	readonly isError: boolean;
	readonly openActions: readonly WikiTokenAction[];
	readonly next: WikiTokenAction | null;
}

export const isValidWikiCursorToken = (token: string): token is WikiCursorToken => CURSOR_TOKEN_RE.test(token);

export function wikiCommandAdvertised(catalog: CommandCatalog | undefined): boolean {
	const command = catalog?.commands.find((entry) => entry.name === "context");
	return Boolean(command?.args.subcommands && Object.hasOwn(command.args.subcommands, "wiki"));
}

const deny = (
	supported: boolean,
	reason: string,
	reasonTone: "note" | "error" = "note",
	grantId: string | null = null,
): WikiReaderAccess => ({ supported, canInvoke: false, grantId, reason, reasonTone });

export function wikiReaderAccess(input: {
	readonly sessionOpen: boolean;
	readonly hasCommandsCapability: boolean;
	readonly catalogPending: boolean;
	readonly catalogError: string | null;
	readonly catalog: CommandCatalog | undefined;
	readonly controlState: ControlState;
	readonly busy: boolean;
	readonly inFlight: boolean;
}): WikiReaderAccess {
	if (!input.sessionOpen) return deny(false, "Open this session to read the project wiki.");
	if (!input.hasCommandsCapability) return deny(false, "This session does not advertise session commands.");
	if (input.catalogPending) return deny(false, "Checking session command catalog…");
	if (input.catalogError !== null) return deny(false, input.catalogError, "error");
	if (!wikiCommandAdvertised(input.catalog)) return deny(false, "This session does not advertise /context wiki.");
	const ctl = input.controlState;
	if (ctl.kind === "viewing") {
		const who = ctl.controller.label;
		return deny(true, `Viewing session held by ${who}. Input control is required to read the project wiki.`);
	}
	if (ctl.kind === "reserved") {
		return deny(true, "Session control is reserved. Reclaim control to read the project wiki.");
	}
	if (ctl.kind !== "yours") {
		return deny(true, "Waiting for an active session control grant before reading the project wiki.");
	}
	if (input.busy) {
		return deny(true, "Wait for the session to become idle before reading the project wiki.", "note", ctl.grantId);
	}
	return { supported: true, canInvoke: !input.inFlight, grantId: ctl.grantId, reason: null, reasonTone: "note" };
}

export function buildWikiCommandRequest(token?: string): CommandRequest | null {
	if (token === undefined) return { command: "context", argv: ["wiki"] };
	if (token === "--changed") return { command: "context", argv: ["wiki", "--changed"] };
	if (token === "update") return { command: "context", argv: ["wiki", "update"] };
	return isValidWikiCursorToken(token) ? { command: "context", argv: ["wiki", token] } : null;
}

export function isCurrentWikiReply(active: WikiRequestToken | null, reply: WikiRequestToken): boolean {
	return (
		active !== null &&
		active.seq === reply.seq &&
		active.sessionId === reply.sessionId &&
		active.grantId === reply.grantId
	);
}

export function parseWikiReadResult(result: Pick<CommandResult, "level" | "lines">): WikiReadView {
	const { lines } = result;
	const isError = result.level === "error";
	if (lines.length === 0) return { text: "No wiki output was returned.", isError, openActions: [], next: null };
	const nextMatch = NEXT_LINE_RE.exec(lines[lines.length - 1] ?? "");
	const next: WikiTokenAction | null = nextMatch?.[1]
		? { token: nextMatch[1] as WikiCursorToken, label: nextMatch[2] ? `Next (${nextMatch[2]})` : "Next" }
		: null;
	const openActions: WikiTokenAction[] = [];
	if (!(lines[0] ?? "").includes(" | view: page:")) {
		const seen = new Set<string>();
		let currentId: string | null = null;
		for (let i = 0; i < (next ? lines.length - 1 : lines.length); i += 1) {
			const line = lines[i] ?? "";
			if (line === "Body (inert markdown, | prefixed):" || line === "|" || line.startsWith("| ")) break;
			const idMatch = ENTRY_ID_RE.exec(line);
			if (idMatch?.[1]) currentId = idMatch[1];
			else {
				const token = OPEN_LINE_RE.exec(line)?.[1] as WikiCursorToken | undefined;
				if (token) {
					if (!seen.has(token)) {
						seen.add(token);
						openActions.push({ token, label: currentId ? `Open ${currentId}` : "Open page" });
					}
					currentId = null;
				} else if (!line.startsWith("  ")) currentId = null;
			}
		}
	}
	return { text: lines.join("\n"), isError, openActions, next };
}
