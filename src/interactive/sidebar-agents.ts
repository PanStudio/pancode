// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The rail's agents section: its listing and its verbs. The listing is this session's mail host's (`list()` of the
 * agent comms ops: its creator, the sessions it created, every other live session on this machine) and a message goes
 * through the same ops the `agents` tool uses; a worker is messaged as a steer, as the tool does. Nothing is read
 * until the expanded rail first asks; then the listing is re-read once per heartbeat interval while the rail stays
 * expanded, and the rail repaints only when it changed. Those beats also carry other processes' thread states to the
 * goal rows. Tab verbs go through {@link AgentTabs}, the terminal host's seam; without one they are off.
 */
import { type AgentListing, type MailSendResult, mailHost } from "../domains/agentives/index.js";
import { HEARTBEAT_INTERVAL_MS } from "../lib/heartbeat/heartbeat.js";
import type { AskUserHandler } from "../tools/ask-user.js";
import { askOne } from "./sidebar-goals.js";
import type { SidebarGoalActionResult } from "./sidebar-nav.js";
import type { SidebarAgentsInput, SidebarMenuAction } from "./sidebar-nav-model.js";
import { clipPlain } from "./sidebar-popup.js";

/** The disabled tab entries' word, and what a row's click says, until the terminal host is bound. */
const TABS_OFF = "not yet";
const TABS_OFF_REASON =
	"Tab control for agents comes with PanTerm's terminal host, which this build does not carry yet.";

/** An agent a tab verb names; the terminal host resolves it to its PanTerm surface. */
export interface AgentTabTarget {
	readonly address: string;
	readonly name: string;
	readonly ended: boolean;
	readonly cwd?: string;
}

/** The terminal host's tab verbs on an agent; each answers null when done, else why it did not. */
export interface AgentTabs {
	focus(agent: AgentTabTarget): Promise<string | null>;
	open(agent: AgentTabTarget): Promise<string | null>;
	close(agent: AgentTabTarget): Promise<string | null>;
}

export interface AgentNavDeps {
	sessionId(): string | null;
	/** Whether the rail is expanded; the listing is kept fresh only then. */
	watching(): boolean;
	/** Re-read the rail's snapshot and repaint it; `rescan` re-lists goal members, where agents get their names. */
	refresh(rescan: boolean): void;
	ask: AskUserHandler;
	/** Steer a running worker this session dispatched; throws when it cannot. */
	steer(runId: string, text: string): void;
	notify(text: string): void;
	tabs: AgentTabs | null;
}

export interface AgentNav {
	read(): SidebarAgentsInput;
	run(action: Extract<SidebarMenuAction, { kind: "agent" }>): Promise<SidebarGoalActionResult>;
	dispose(): void;
}

const WORKER = "worker:";
const NAME_CELLS = 40;

function sendWords(name: string, result: MailSendResult): SidebarGoalActionResult | string {
	if (result.status === "refused") return { status: "blocked", reason: `${name} refused the message: ${result.reason}` };
	return result.status === "accepted"
		? `${name} took the message.`
		: `The message waits in the mailbox of ${name}; it has not answered yet.`;
}

export function createAgentNav(deps: AgentNavDeps): AgentNav {
	let listed: AgentListing[] | null = null;
	let signature = "";
	/** A session first listed may not have its first message on disk yet: the next beat re-lists members once more. */
	let rescanNext = false;
	let timer: NodeJS.Timeout | undefined;

	const roster = (entries: readonly AgentListing[]): string => entries.map((entry) => entry.address).join(" ");

	const list = (): AgentListing[] => {
		const id = deps.sessionId();
		return (id === null ? undefined : mailHost(id))?.list() ?? [];
	};

	const stop = (): void => {
		clearInterval(timer);
		timer = undefined;
		listed = null;
	};

	/**
	 * One beat: re-list, and repaint only on a change, re-listing goal members when sessions came or went; a collapsed
	 * rail stops the beats and drops the listing.
	 */
	const beat = (): void => {
		if (!deps.watching()) {
			stop();
			return;
		}
		const next = list();
		const nextSignature = JSON.stringify(next);
		const joined = roster(next) !== roster(listed ?? []);
		const rescan = joined || rescanNext;
		rescanNext = joined;
		if (!rescan && nextSignature === signature) return;
		listed = next;
		signature = nextSignature;
		deps.refresh(rescan);
	};

	const read = (): SidebarAgentsInput => {
		if (listed === null) {
			listed = list();
			signature = JSON.stringify(listed);
			rescanNext = true;
		}
		if (timer === undefined) {
			timer = setInterval(beat, HEARTBEAT_INTERVAL_MS);
			timer.unref();
		}
		return { listings: listed, tabsUnavailable: deps.tabs === null ? TABS_OFF : null };
	};

	const message = async (address: string, name: string): Promise<SidebarGoalActionResult> => {
		const answer = await askOne(deps.ask, "Message", `Message to ${name}`, [], true);
		if (!answer?.text) return { status: "cancelled" };
		let outcome: SidebarGoalActionResult | string;
		if (address.startsWith(WORKER)) {
			try {
				deps.steer(address.slice(WORKER.length), answer.text);
				outcome = `Message queued for ${name}; it reads it at its next turn boundary.`;
			} catch (error) {
				outcome = { status: "blocked", reason: `Could not message ${name}: ${errorText(error)}` };
			}
		} else {
			const id = deps.sessionId();
			const host = id === null ? undefined : mailHost(id);
			if (host === undefined) return { status: "unavailable", reason: "Agent mail is not running for this session." };
			outcome = sendWords(name, await host.send({ to: address, text: answer.text }));
		}
		if (typeof outcome !== "string") return outcome;
		deps.notify(outcome);
		return { status: "done" };
	};

	const run = async (action: Extract<SidebarMenuAction, { kind: "agent" }>): Promise<SidebarGoalActionResult> => {
		const listing = listed?.find((entry) => entry.address === action.address);
		// A label can be a whole first message; the prompt and the notice name the agent in a few words.
		const name = `"${clipPlain(action.name, NAME_CELLS)}"`;
		if (action.op === "message") {
			// The listing is the admission the menu showed; the mail host refuses a foreign session again on send.
			if (listing !== undefined && !listing.reachable)
				return { status: "blocked", reason: `${name} is another operator session: see only.` };
			return message(action.address, name);
		}
		if (deps.tabs === null) return { status: "unavailable", reason: TABS_OFF_REASON };
		if (action.op === "close" && listing !== undefined && listing.relation !== "child")
			return { status: "blocked", reason: "Only a session this one created closes from here." };
		const why = await deps.tabs[action.op]({
			address: action.address,
			name: action.name,
			ended: listing?.state === "ended",
			...(listing?.cwd !== undefined ? { cwd: listing.cwd } : {}),
		});
		if (why !== null) return { status: "blocked", reason: why };
		listed = null;
		deps.refresh(false);
		return { status: "done" };
	};

	return { read, run, dispose: stop };
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
