// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The rail's agents section: its listing and its verbs. The listing is this session's mail host's (`list()` of the
 * agent comms ops: the creation tree around this session, then every other live session on this machine) and a
 * message goes through the same ops the `agents` tool uses; a worker is messaged as a steer, as the tool does. Nothing is read
 * until the expanded rail first asks; then the listing is re-read once per heartbeat interval while the rail stays
 * expanded, and the rail repaints only when it changed. Those beats also carry other processes' thread states to the
 * goal rows. Tab verbs go through {@link AgentTabs}, the terminal host's seam; without one they are off.
 */
import type { AgentListing, MailHost, MailSendResult } from "../domains/agentives/index.js";
import { mailHost } from "../domains/agentives/index.js";
import { sanitizeCallTargetText } from "../lib/call-target/call-target.js";
import { HEARTBEAT_INTERVAL_MS } from "../lib/heartbeat/heartbeat.js";
import type { AskUserHandler } from "../tools/ask-user.js";
import { askOne } from "./sidebar-goals.js";
import type { SidebarGoalActionResult } from "./sidebar-nav.js";
import type { SidebarAgentsInput, SidebarMenuAction } from "./sidebar-nav-model.js";
import { clipPlain } from "./sidebar-popup.js";

/** The disabled tab entries' word, and what a row's click says, when no PanTerm control channel is bound. */
const TABS_OFF = "no PanTerm";
const TABS_OFF_REASON = "Tab control needs PanCode running directly inside PanTerm with its control channel.";

/** An agent a tab verb names; the terminal host resolves it to its PanTerm surface. */
export interface AgentTabTarget {
	readonly address: string;
	readonly name: string;
	readonly ended: boolean;
	readonly cwd?: string;
	/** True when this agent sits below the current session in its creation tree (child or deeper descendant). */
	readonly descendant?: boolean;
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
	read(rescan?: boolean): SidebarAgentsInput;
	run(action: Extract<SidebarMenuAction, { kind: "agent" }>): Promise<SidebarGoalActionResult>;
	/** Stop polling and drop the cached listing while the rail is collapsed. */
	pause(): void;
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

function hasUnnamed(entries: readonly AgentListing[]): boolean {
	return entries.some((entry) => entry.name === undefined);
}

export function createAgentNav(deps: AgentNavDeps): AgentNav {
	let listed: AgentListing[] | null = null;
	let listedSessionId: string | null = null;
	let listedHost: MailHost | undefined;
	let signature = "";
	/** A newly listed session may not have its first message on disk yet: the next beat re-lists members once more. */
	let rescanNext = false;
	/** True while a refresh scheduled by `beat()` is pending, so `read(true)` does not scan `live/` a second time. */
	let fromBeat = false;
	let timer: NodeJS.Timeout | undefined;
	let disposed = false;

	const roster = (entries: readonly AgentListing[]): string => entries.map((entry) => entry.address).join(" ");

	const currentHost = (): { id: string | null; host: MailHost | undefined } => {
		const id = deps.sessionId();
		return { id, host: id === null ? undefined : mailHost(id) };
	};

	const pause = (): void => {
		clearInterval(timer);
		timer = undefined;
		listed = null;
		listedSessionId = null;
		listedHost = undefined;
		signature = "";
		rescanNext = false;
		fromBeat = false;
	};

	/**
	 * One beat: re-list, and repaint only on a change, re-listing goal members when sessions came or went; a collapsed
	 * rail stops the beats and drops the listing.
	 */
	const beat = (): void => {
		if (disposed || !deps.watching()) {
			pause();
			return;
		}
		const { id, host } = currentHost();
		const next = host?.list() ?? [];
		const nextSignature = JSON.stringify(next);
		const joined = id !== listedSessionId || host !== listedHost || roster(next) !== roster(listed ?? []);
		const rescan = joined || rescanNext;
		rescanNext = joined && hasUnnamed(next);
		listedSessionId = id;
		listedHost = host;
		if (!rescan && nextSignature === signature) return;
		listed = next;
		signature = nextSignature;
		fromBeat = true;
		deps.refresh(rescan);
		// Clear after the scheduled refresh turn so a no-op refresh callback cannot suppress a later rescan.
		setImmediate(() => {
			fromBeat = false;
		}).unref();
	};

	const read = (rescan = false): SidebarAgentsInput => {
		const tabsUnavailable = deps.tabs === null ? TABS_OFF : null;
		if (disposed || !deps.watching()) {
			pause();
			return { listings: [], tabsUnavailable };
		}
		const beatTriggered = fromBeat;
		fromBeat = false;
		const { id, host } = currentHost();
		const staleSource = listed === null || listedSessionId !== id || listedHost !== host;
		if (staleSource || (rescan && !beatTriggered)) {
			const prevRoster = listed === null ? null : roster(listed);
			const next = host?.list() ?? [];
			const changed = staleSource || prevRoster !== roster(next);
			listed = next;
			listedSessionId = id;
			listedHost = host;
			signature = JSON.stringify(next);
			if (changed) rescanNext = hasUnnamed(next);
		}
		if (timer === undefined) {
			timer = setInterval(beat, HEARTBEAT_INTERVAL_MS);
			timer.unref();
		}
		return { listings: listed ?? [], tabsUnavailable };
	};

	const message = async (address: string, name: string): Promise<SidebarGoalActionResult> => {
		const answer = await askOne(deps.ask, "Message", `Message to ${name}`, [], true);
		if (disposed || !answer?.text) return { status: "cancelled" };
		let outcome: SidebarGoalActionResult | string;
		if (address.startsWith(WORKER)) {
			try {
				deps.steer(address.slice(WORKER.length), answer.text);
				outcome = `Message queued for ${name}; it reads it at its next turn boundary.`;
			} catch (error) {
				outcome = { status: "blocked", reason: `Could not message ${name}: ${errorText(error)}` };
			}
		} else {
			const { host } = currentHost();
			if (host === undefined) return { status: "unavailable", reason: "Agent mail is not running for this session." };
			outcome = sendWords(name, await host.send({ to: address, text: answer.text }));
		}
		if (disposed) return { status: "cancelled" };
		if (typeof outcome !== "string") return outcome;
		deps.notify(outcome);
		return { status: "done" };
	};

	const sessionListing = (address: string): AgentListing | undefined => {
		const { id, host } = currentHost();
		const current = listed !== null && listedSessionId === id && listedHost === host ? listed : (host?.list() ?? []);
		return current.find((entry) => entry.address === address);
	};

	const run = async (action: Extract<SidebarMenuAction, { kind: "agent" }>): Promise<SidebarGoalActionResult> => {
		if (disposed) return { status: "cancelled" };
		// This session's own row: its tab is the one showing the rail.
		if (action.address === `session:${deps.sessionId()}`) return { status: "done" };
		const isWorker = action.address.startsWith(WORKER);
		const listing = isWorker ? undefined : sessionListing(action.address);
		// A label can be a whole first message; the prompt and the notice name the agent in a few words.
		const name = `"${clipPlain(sanitizeCallTargetText(action.name), NAME_CELLS)}"`;
		if (action.op === "message") {
			if (!isWorker) {
				// Fail closed on missing or foreign entries; the mail host enforces the same boundary on send.
				if (listing === undefined) return { status: "blocked", reason: `${name} is no longer listed.` };
				if (listing.relation === "ancestor")
					return { status: "blocked", reason: `${name} is above this session's creator: it takes only receipts.` };
				if (!listing.reachable || listing.relation === "foreign")
					return { status: "blocked", reason: `${name} is another operator session: see only.` };
			}
			return message(action.address, name);
		}
		if (action.op === "close" && !isWorker) {
			// The reach rule: an ancestor closes any session below it, at any depth.
			if (listing?.relation !== "child" && listing?.relation !== "descendant")
				return { status: "blocked", reason: "Only a session below this one in its creation tree closes from here." };
			if (listing.state === "ended") return { status: "blocked", reason: `${name} has already ended.` };
		}
		if (deps.tabs === null) return { status: "unavailable", reason: TABS_OFF_REASON };
		if (!isWorker) {
			if (listing === undefined) return { status: "blocked", reason: `${name} is no longer listed.` };
			if (action.op === "focus" && listing.state === "ended")
				return { status: "blocked", reason: `${name} has already ended.` };
		}
		const cwd = listing?.cwd ?? action.cwd;
		const descendant = listing?.relation === "child" || listing?.relation === "descendant";
		const why = await deps.tabs[action.op]({
			address: action.address,
			name: action.name,
			ended: listing?.state === "ended",
			...(cwd !== undefined ? { cwd } : {}),
			...(descendant ? { descendant: true } : {}),
		});
		if (disposed) return { status: "cancelled" };
		if (why !== null) return { status: "blocked", reason: why };
		listed = null;
		deps.refresh(false);
		return { status: "done" };
	};

	return {
		read,
		run,
		pause,
		dispose: () => {
			disposed = true;
			pause();
		},
	};
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
