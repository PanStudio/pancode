// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Binds the rail's agent tab verbs (`AgentTabs`) to L2's {@link TerminalHost}: focusing a live session's or worker's
 * PanTerm tab/pane, opening (resuming an ended child via `launchPancode`, focusing a live tab or opening an observer
 * / worker-view tab), and closing a PanTerm surface (confirming before closing a tab this session did not open).
 */
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { hostname } from "node:os";
import { attachSocketPath } from "../domains/attach/socket.js";
import { sanitizeCallTargetText } from "../lib/call-target/call-target.js";
import { liveSessionView } from "../lib/heartbeat/heartbeat.js";
import { listPantermSurfaces } from "../lib/panterm/control.js";
import type { PantermSurface } from "../lib/panterm/control-types.js";
import { pantermTabTitle } from "../lib/panterm/thread-tabs.js";
import type { TerminalHost } from "../session-control/terminal-host.js";
import type { TerminalEntry, TerminalSnapshot } from "../tools/terminal-registry.js";
import type { AgentTabs, AgentTabTarget } from "./sidebar-agents.js";
import { clipPlain } from "./sidebar-popup.js";

const WORKER_PREFIX = "worker:";
const SESSION_PREFIX = "session:";
const CONFIRM_NAME_CELLS = 40;

export interface AgentTabsDeps {
	defaultCwd(): string;
	/** Operator confirmation before closing a tab this session did not open (or holding foreign panes). */
	confirm?: (question: string, yes: string) => Promise<boolean>;
}

function canonicalDir(dir: string | undefined): string | null {
	if (!dir) return null;
	let real: string;
	try {
		real = realpathSync(dir);
	} catch {
		real = dir;
	}
	// Windows PanTerm reports an OSC 7 folder as `C:/Users/...`; Windows paths compare without case or slash style.
	if (process.platform === "win32") {
		return real
			.replaceAll("/", "\\")
			.replace(/(?<!^[A-Za-z]:)\\+$/u, "")
			.toLowerCase();
	}
	return real.length > 1 ? real.replace(/\/+$/u, "") : real;
}

/** `pid` and its ancestors on Linux (for matching a session started inside a tab's shell). */
function ancestorPids(pid: number): Set<number> {
	const seen = new Set<number>([pid]);
	if (process.platform !== "linux") return seen;
	let current = pid;
	for (let depth = 0; depth < 12; depth += 1) {
		let stat: string;
		try {
			stat = readFileSync(`/proc/${current}/stat`, "utf8");
		} catch {
			// Process exited or /proc is unavailable; keep the ancestors collected so far.
			break;
		}
		const close = stat.lastIndexOf(")");
		if (close < 0) break;
		const ppid = Number(
			stat
				.slice(close + 1)
				.trim()
				.split(/\s+/u)[1],
		);
		if (!Number.isSafeInteger(ppid) || ppid <= 1 || seen.has(ppid)) break;
		seen.add(ppid);
		current = ppid;
	}
	return seen;
}

function safeNameBase(prefix: string, id: string): string {
	const cleaned = id.replace(/[^A-Za-z0-9._-]/gu, "").slice(0, 24);
	return `${prefix}-${cleaned || "item"}`;
}

function freeName(snapshot: TerminalSnapshot, base: string): string {
	for (let index = 1; ; index += 1) {
		const candidate = index === 1 ? base : `${base}-${index}`;
		if (snapshot.find(candidate) === undefined) return candidate;
	}
}

function attachSocketReady(sessionId: string): boolean {
	try {
		return lstatSync(attachSocketPath(sessionId), { throwIfNoEntry: false })?.isSocket() === true;
	} catch {
		// Invalid id or unreadable state dir means attach is unavailable.
		return false;
	}
}

type MatchResult = { readonly entry: TerminalEntry } | { readonly reason: string };

function uniqueMatch(
	matches: readonly TerminalEntry[],
	label: string,
): { readonly found: TerminalEntry } | { readonly ambiguous: string } | null {
	if (matches.length === 1 && matches[0] !== undefined) return { found: matches[0] };
	if (matches.length > 1)
		return { ambiguous: `More than one PanTerm tab matches "${label}"; switch to it from PanTerm.` };
	return null;
}

async function matchSessionEntry(
	snapshot: TerminalSnapshot,
	sessionId: string,
	agent: AgentTabTarget,
	ownedOnly: boolean,
	rememberedId: string | undefined,
): Promise<MatchResult> {
	const candidates = snapshot.entries.filter((entry) => !entry.self && (!ownedOnly || entry.owned));
	if (rememberedId !== undefined) {
		const remembered = candidates.find((entry) => entry.id === rememberedId);
		if (remembered !== undefined) return { entry: remembered };
	}

	const live = liveSessionView(sessionId);
	let pidChecked = false;
	if (live !== null && !live.stale && live.record.host === hostname()) {
		const raw = await listPantermSurfaces();
		if (raw.ok) {
			const paneById = new Map<string, PantermSurface>();
			for (const surface of raw.surfaces) {
				if (surface.kind === "pane") paneById.set(surface.id, surface);
			}
			pidChecked = [...paneById.values()].some((pane) => pane.pid !== null);
			if (pidChecked) {
				const withPane = candidates.filter((entry) => entry.paneId !== null);
				const direct = withPane.find((entry) => paneById.get(entry.paneId as string)?.pid === live.record.pid);
				if (direct !== undefined) return { entry: direct };
				const ancestors = ancestorPids(live.record.pid);
				const byAncestor = withPane.find((entry) => {
					const pid = paneById.get(entry.paneId as string)?.pid;
					return pid !== null && pid !== undefined && ancestors.has(pid);
				});
				if (byAncestor !== undefined) return { entry: byAncestor };
				return {
					reason: ownedOnly
						? `No PanTerm tab owned by this session was found for "${agent.name}".`
						: `No PanTerm tab found for "${agent.name}".`,
				};
			}
			// Windows PanTerm reports no pid. The session's own pane names its tab once that pane reports the session's
			// folder (OSC 7): an id alone may belong to another PanTerm, or to this one before it restarted.
			const pane = live.record.pantermPane;
			const folder = canonicalDir(live.record.cwd);
			const byPane =
				pane === undefined || folder === null
					? undefined
					: candidates.find(
							(entry) =>
								entry.exited === undefined && entry.paneId === pane && canonicalDir(paneById.get(pane)?.cwd) === folder,
						);
			if (byPane !== undefined) return { entry: byPane };
		}
	}

	// Fallback when no pid or pane names the tab: require a unique match so we never act on the wrong tab.
	const liveCandidates = candidates.filter(
		(entry) => entry.exited === undefined && (!ownedOnly || entry.launch === "panos"),
	);
	const wantedTitle = pantermTabTitle(agent.name);
	const wantedCwd = canonicalDir(agent.cwd ?? live?.record.cwd);
	const byTitle = liveCandidates.filter((entry) => pantermTabTitle(entry.title) === wantedTitle);
	const titlePick = uniqueMatch(byTitle, agent.name);
	if (titlePick !== null && "found" in titlePick) return { entry: titlePick.found };
	if (byTitle.length > 1 && wantedCwd !== null) {
		const narrowed = uniqueMatch(
			byTitle.filter((entry) => canonicalDir(entry.cwd) === wantedCwd),
			agent.name,
		);
		if (narrowed !== null && "found" in narrowed) return { entry: narrowed.found };
		if (narrowed !== null && "ambiguous" in narrowed) return { reason: narrowed.ambiguous };
	}
	if (titlePick !== null && "ambiguous" in titlePick) return { reason: titlePick.ambiguous };

	if (wantedCwd !== null) {
		const byCwd = uniqueMatch(
			liveCandidates.filter((entry) => canonicalDir(entry.cwd) === wantedCwd),
			agent.name,
		);
		if (byCwd !== null && "found" in byCwd) return { entry: byCwd.found };
		if (byCwd !== null && "ambiguous" in byCwd) return { reason: byCwd.ambiguous };
	}

	return {
		reason: ownedOnly
			? `No PanTerm tab owned by this session was found for "${agent.name}".`
			: `No PanTerm tab found for "${agent.name}".`,
	};
}

function matchWorkerEntry(
	snapshot: TerminalSnapshot,
	runId: string,
	agent: AgentTabTarget,
	ownedOnly: boolean,
	rememberedId: string | undefined,
): MatchResult {
	const candidates = snapshot.entries.filter((entry) => !entry.self && (!ownedOnly || entry.owned));
	if (rememberedId !== undefined) {
		const remembered = candidates.find((entry) => entry.id === rememberedId);
		if (remembered !== undefined) return { entry: remembered };
	}
	const base = safeNameBase("w", runId);
	const byName = uniqueMatch(
		candidates.filter(
			(entry) =>
				entry.launch === "worker-view" &&
				(entry.name === base || entry.name.startsWith(`${base}-`) || entry.title.includes(runId)),
		),
		agent.name,
	);
	if (byName !== null && "found" in byName) return { entry: byName.found };
	if (byName !== null && "ambiguous" in byName) return { reason: byName.ambiguous };

	const wantedTitle = pantermTabTitle(agent.name);
	const byTitle = uniqueMatch(
		candidates.filter(
			(entry) =>
				entry.exited === undefined &&
				(!ownedOnly || entry.launch === "worker-view") &&
				pantermTabTitle(entry.title) === wantedTitle,
		),
		agent.name,
	);
	if (byTitle !== null && "found" in byTitle) return { entry: byTitle.found };
	if (byTitle !== null && "ambiguous" in byTitle) return { reason: byTitle.ambiguous };

	return {
		reason: ownedOnly
			? `No PanTerm tab owned by this session is open for worker "${agent.name}".`
			: `No PanTerm tab is open for worker "${agent.name}"; choose Open tab.`,
	};
}

/** Build the rail's {@link AgentTabs} seam over L2's {@link TerminalHost}. */
export function createAgentTabs(host: TerminalHost, deps: AgentTabsDeps): AgentTabs {
	const openedByAddress = new Map<string, string>();

	const find = async (agent: AgentTabTarget, ownedOnly: boolean): Promise<MatchResult> => {
		const listed = await host.snapshot();
		if (!listed.ok) return { reason: listed.error };
		const rememberedId = openedByAddress.get(agent.address);
		if (agent.address.startsWith(WORKER_PREFIX)) {
			return matchWorkerEntry(listed.snapshot, agent.address.slice(WORKER_PREFIX.length), agent, ownedOnly, rememberedId);
		}
		if (agent.address.startsWith(SESSION_PREFIX)) {
			return matchSessionEntry(
				listed.snapshot,
				agent.address.slice(SESSION_PREFIX.length),
				agent,
				ownedOnly,
				rememberedId,
			);
		}
		return { reason: `Unsupported agent address: ${agent.address}` };
	};

	const focusEntry = async (entry: TerminalEntry): Promise<string | null> => {
		const focused = await host.focus(entry);
		return focused.ok ? null : focused.error;
	};

	return {
		async focus(agent) {
			const matched = await find(agent, false);
			if ("reason" in matched) return matched.reason;
			return await focusEntry(matched.entry);
		},

		async open(agent) {
			if (agent.address.startsWith(WORKER_PREFIX)) {
				const existing = await find(agent, false);
				if ("entry" in existing) return await focusEntry(existing.entry);
				const listed = await host.snapshot();
				if (!listed.ok) return listed.error;
				const runId = agent.address.slice(WORKER_PREFIX.length);
				const opened = await host.open({
					name: freeName(listed.snapshot, safeNameBase("w", runId)),
					kind: "worker-view",
					where: "tab",
					cwd: agent.cwd ?? deps.defaultCwd(),
					run: runId,
					title: pantermTabTitle(agent.name),
				});
				if (!opened.ok) return opened.error;
				openedByAddress.set(agent.address, opened.entry.id);
				return await focusEntry(opened.entry);
			}

			if (!agent.address.startsWith(SESSION_PREFIX)) return `Unsupported agent address: ${agent.address}`;
			const sessionId = agent.address.slice(SESSION_PREFIX.length);

			if (agent.ended) {
				if (!agent.cwd) return `Cannot open "${agent.name}": its folder is unknown.`;
				const opened = await host.launchPancode({
					cwd: agent.cwd,
					title: pantermTabTitle(agent.name),
					args: ["--resume", sessionId],
				});
				if (!opened.ok) return opened.error;
				openedByAddress.set(agent.address, opened.entry.id);
				return await focusEntry(opened.entry);
			}

			const existing = await find(agent, false);
			if ("entry" in existing) return await focusEntry(existing.entry);

			if (!attachSocketReady(sessionId)) {
				return `"${agent.name}" is open in another terminal (and /attach is off); switch to its window.`;
			}
			const listed = await host.snapshot();
			if (!listed.ok) return listed.error;
			const opened = await host.open({
				name: freeName(listed.snapshot, safeNameBase("v", sessionId)),
				kind: "pancode-view",
				where: "tab",
				cwd: agent.cwd ?? deps.defaultCwd(),
				session: sessionId,
				title: pantermTabTitle(agent.name),
			});
			if (!opened.ok) return opened.error;
			openedByAddress.set(agent.address, opened.entry.id);
			return await focusEntry(opened.entry);
		},

		async close(agent) {
			const isSession = agent.address.startsWith(SESSION_PREFIX);
			const matched = await find(agent, !isSession);
			if ("reason" in matched) return matched.reason;
			const { entry } = matched;
			if (entry.self) return "This PanCode's own tab does not close from here.";
			if (!isSession && !entry.owned) return "Only a PanTerm tab opened by this session closes from here.";
			const foreignTab = !entry.owned;
			const mixedTab = entry.kind === "tab" && entry.hasForeignPanes && (!foreignTab || entry.paneId === null);
			if (foreignTab || mixedTab) {
				if (deps.confirm === undefined) {
					return foreignTab
						? "Only a PanTerm tab opened by this session closes from here."
						: "That tab holds another pane this session did not open; close it from PanTerm.";
				}
				const label = clipPlain(sanitizeCallTargetText(agent.name), CONFIRM_NAME_CELLS);
				const question = mixedTab
					? `Close "${label}"? That tab also holds another pane this session did not open.`
					: `Close "${label}"? This session did not open its PanTerm tab.`;
				if (!(await deps.confirm(question, "Close tab"))) return null;
			}
			const closed = await host.close(entry);
			if (!closed.ok) return closed.error;
			openedByAddress.delete(agent.address);
			return null;
		},
	};
}
