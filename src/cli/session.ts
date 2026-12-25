// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * `pancode session list|inspect|terminate`: see, inspect, and end open sessions on a shared
 * state dir from any host (#439). The persisted-session leaves
 * (`history|show|export|artifacts|rename|fork|remove|compact`) live in session-history.ts.
 *
 * Every open session keeps `live/<id>.json` fresh (lib/heartbeat/heartbeat.ts).
 * A terminate request is a file the owner reads on its next beat; a signal is
 * sent only to a process on this host whose birth token still matches, because
 * a pid means nothing on another host. `--force` releases a session whose
 * owner cannot answer: a stale heartbeat, or a pid provably gone on this host.
 * With no live record to read, that owner is the one the session's meta.json names.
 * The release fences the old owner first, so a stopped process that wakes
 * later shuts down without writing the ledger, and then frees only records
 * whose owner is exactly the dead {host, pid, birth}.
 */

import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { formatWaitClock } from "../core/format-time.js";
import { assertSafeId } from "../core/safe-id.js";
import { safeResourceWrite } from "../core/safe-resource-write.js";
import { releaseStateLocksOwnedBy, type StateLockOwner } from "../core/state-file-lock.js";
import { pancodeStateDir } from "../core/xdg.js";
import { attachSocketReady } from "../domains/attach/socket.js";
import { releaseCapacityLeasesOwnedBy } from "../domains/dispatch/capacity-lease.js";
import { expireDispatchReservationsOwnedBy } from "../domains/dispatch/reservation-store.js";
import {
	canonicalDirOrResolve,
	endAbandonedSession,
	listSessionWorkspaces,
	listWorkspaceSessions,
	type WorkspaceSessionEntry,
} from "../domains/session/history.js";
import { readSessionMetaLenient } from "../domains/session/tree/manager.js";
import { findSessionDir, type PancodeSessionMeta } from "../engine/session.js";
import {
	currentRequester,
	HEARTBEAT_INTERVAL_MS,
	HEARTBEAT_SKEW_MS,
	HEARTBEAT_STALE_MS,
	type LiveSessionRecord,
	type LiveSessionView,
	listLiveSessions,
	liveRecordNames,
	liveRecordPath,
	liveSessionsDir,
	liveSessionView,
	ownerOnThisHost,
	printable,
	type ReleasedFence,
	releasedFencePath,
	sameOwner,
	stateDirClockOffsetMs,
	terminateRequestPath,
} from "../lib/heartbeat/heartbeat.js";
import { cleanupManagedRemoteTabForOwner, stopLiveSessionOwner } from "../lib/heartbeat/session-stop.js";
import { createManagedRemoteTabOwnerLookup, findManagedRemoteTabForOwner } from "../lib/herdr/remote-tab-host.js";
import { parseCommandFlags } from "./lib/flags.js";
import { leafUsage } from "./lib/help.js";
import { jsonDocument, jsonFailure, writeJson } from "./lib/json-out.js";
import type { ErrorSlug } from "./lib/slugs.js";
import type { SessionHistoryVerb } from "./session-history.js";
import { canonicalExistingDir, liveOwnerControl, startHostSession } from "./session-host.js";
import { leaves as sessionLeaves } from "./specs/session.js";

const USAGE = `usage: pancode ${leafUsage(sessionLeaves, "session list")}
       pancode ${leafUsage(sessionLeaves, "session start")}
       pancode ${leafUsage(sessionLeaves, "session inspect")}
       pancode ${leafUsage(sessionLeaves, "session attach")}
       pancode ${leafUsage(sessionLeaves, "session reattach")}
       pancode ${leafUsage(sessionLeaves, "session terminate")}
       pancode ${leafUsage(sessionLeaves, "session history")}
       pancode ${leafUsage(sessionLeaves, "session show")}
       pancode ${leafUsage(sessionLeaves, "session export")}
       pancode ${leafUsage(sessionLeaves, "session prompts")}
       pancode ${leafUsage(sessionLeaves, "session artifacts")}
       pancode ${leafUsage(sessionLeaves, "session rename")}
       pancode ${leafUsage(sessionLeaves, "session fork")}
       pancode session remove <session> [--yes|-y] [--json]
       pancode ${leafUsage(sessionLeaves, "session compact")}
<session> is an id, a unique id prefix or a session name in this directory; --all-projects widens reads only.
attach opens a reduced view. reattach returns to the full terminal started with --persist (Linux with herdr).
Use the id from session list. Over SSH: ssh -t <host> pancode session reattach <id>
prompts writes only your prompts as Markdown; without <session> it takes every session in this directory.
remove asks first; --yes skips the question and never removes a session open elsewhere or one with forks.
compact summarizes older history with the /context compact route and refuses a session open elsewhere.
`;
/** Persisted-session leaves, implemented in session-history.ts and loaded only when one runs (SPEC L3, L3c). */
const HISTORY_VERBS: ReadonlySet<string> = new Set([
	"history",
	"show",
	"export",
	"prompts",
	"artifacts",
	"rename",
	"fork",
	"remove",
	"compact",
]);

export async function runSessionCommand(args: ReadonlyArray<string>): Promise<number> {
	const [sub, ...rest] = args;
	const historyVerb = sub !== undefined && HISTORY_VERBS.has(sub);
	if (
		(sub === "list" ||
			sub === "start" ||
			sub === "inspect" ||
			sub === "terminate" ||
			sub === "reattach" ||
			historyVerb) &&
		(rest.includes("--help") || rest.includes("-h"))
	) {
		process.stdout.write(USAGE);
		return 0;
	}
	if (historyVerb) {
		const { runSessionHistoryCommand } = await import("./session-history.js");
		return runSessionHistoryCommand(sub as SessionHistoryVerb, rest);
	}
	if (sub === "list") return runList(rest);
	if (sub === "start") return runStart(rest);
	if (sub === "inspect") return runInspect(rest);
	if (sub === "terminate") return runTerminate(rest);
	if (sub === "attach") return (await import("./session-attach.js")).runSessionAttach(rest);
	if (sub === "reattach") {
		const [id] = rest;
		if (rest.length !== 1 || !id || id.startsWith("-") || !isSafeSessionSelector(id)) {
			process.stderr.write(`usage: pancode ${leafUsage(sessionLeaves, "session reattach")}\n`);
			return 2;
		}
		return (await import("./remote-tab.js")).runPersistentTerminal({ id });
	}
	if (sub === undefined || sub === "--help" || sub === "-h") {
		process.stdout.write(USAGE);
		return sub === undefined ? 2 : 0;
	}
	process.stderr.write(`pancode session: unknown subcommand '${sub}'\n${USAGE}`);
	return 2;
}

type PersistentHostLookup = ReturnType<typeof createManagedRemoteTabOwnerLookup>;

function persistent(view: LiveSessionView, lookup: PersistentHostLookup = findManagedRemoteTabForOwner): boolean {
	return view.record.surface === "tui" && ownerOnThisHost(view) === "alive" && lookup(view.record) !== null;
}

function stateOf(view: LiveSessionView, lookup: PersistentHostLookup = findManagedRemoteTabForOwner): string {
	const state = view.terminateRequested ? "terminating" : view.stale ? `stale ${formatWaitClock(view.ageMs)}` : "live";
	const label = persistent(view, lookup) ? `${state} persistent` : state;
	return view.skewMs > HEARTBEAT_SKEW_MS ? `${label} skew ${formatWaitClock(view.skewMs)}` : label;
}

function activitySummaryOf(view: LiveSessionView): string {
	const activity = view.record.activity;
	if (!activity) return "-";
	return activity.waitingOn ? `${activity.state}:${activity.waitingOn.tool}` : activity.state;
}

function writeAlignedTable(rows: ReadonlyArray<ReadonlyArray<string>>): void {
	const widths = rows[0]?.map((_, column) => Math.max(...rows.map((row) => row[column]?.length ?? 0))) ?? [];
	for (const row of rows) {
		process.stdout.write(
			`${row.map((cell, column) => (column === row.length - 1 ? cell : cell.padEnd(widths[column] ?? 0))).join("  ")}\n`,
		);
	}
}

function listFailure(json: boolean, slug: ErrorSlug, message: string, code: number, usage = ""): number {
	if (json) writeJson(process.stdout, jsonFailure(slug, message));
	process.stderr.write(`pancode session list: ${message}\n${usage}`);
	return code;
}

function projectUnifiedSessionRow(entry: WorkspaceSessionEntry, lookup: PersistentHostLookup): Record<string, unknown> {
	const { live, saved, owner } = entry;
	const liveRecord = live?.record ?? null;
	const isLive = owner !== null;
	const state = live
		? live.terminateRequested
			? "terminating"
			: live.stale
				? "stale"
				: "live"
		: isLive
			? "live"
			: "saved";
	const control = liveOwnerControl(live, owner);
	return {
		...(liveRecord ? liveRecord : {}),
		id: entry.id,
		cwd: entry.cwd,
		host: liveRecord?.host ?? owner?.host ?? null,
		pid: liveRecord?.pid ?? owner?.pid ?? null,
		surface: liveRecord?.surface ?? (owner ? "process" : null),
		state,
		live: isLive,
		saved: saved !== null,
		attachAvailable: live !== null ? attachSocketReady(entry.id) : false,
		persistent: live !== null && persistent(live, lookup),
		startedAt: liveRecord?.startedAt ?? saved?.createdAt ?? entry.lastActivityAt,
		createdAt: saved?.createdAt ?? liveRecord?.startedAt ?? entry.lastActivityAt,
		endedAt: saved?.endedAt ?? null,
		lastActivityAt: entry.lastActivityAt,
		...(liveRecord?.name || saved?.name ? { name: liveRecord?.name ?? saved?.name } : {}),
		...(saved?.firstMessagePreview ? { firstMessagePreview: saved.firstMessagePreview } : {}),
		...(saved?.messageCount !== undefined ? { messageCount: saved.messageCount } : {}),
		...(saved?.hasModelTurn !== undefined ? { hasModelTurn: saved.hasModelTurn } : {}),
		...(liveRecord?.model || saved?.currentModel || saved?.model
			? { model: liveRecord?.model ?? saved?.currentModel ?? saved?.model }
			: {}),
		...(liveRecord?.connection || saved?.currentConnection || saved?.connection
			? { connection: liveRecord?.connection ?? saved?.currentConnection ?? saved?.connection }
			: {}),
		...(live ? { ageMs: Math.round(live.ageMs), skewMs: Math.round(live.skewMs) } : {}),
		control,
	};
}

function runUnifiedList(options: { canonicalCwd: string | null; staleOnly: boolean; json: boolean }): number {
	const { canonicalCwd, staleOnly, json } = options;
	const entriesById = new Map<string, WorkspaceSessionEntry>();
	const unreadable: Array<{ id: string; cwd: string; path: string; reason: string; lastActivityAt: string }> = [];
	let malformed: string[] = [];
	if (canonicalCwd !== null) {
		const listed = listWorkspaceSessions(canonicalCwd);
		malformed = listed.malformed;
		for (const entry of listed.sessions) entriesById.set(entry.id, entry);
		for (const bad of listed.unreadable) {
			unreadable.push({
				id: bad.id,
				cwd: bad.cwd,
				path: bad.path,
				reason: bad.reason,
				lastActivityAt: bad.lastActivityAt,
			});
		}
	} else {
		const liveListed = listLiveSessions();
		malformed = liveListed.malformed;
		const seenCwds = new Set<string>();
		for (const ws of listSessionWorkspaces()) {
			const wsCwd = canonicalDirOrResolve(ws.cwd);
			if (seenCwds.has(wsCwd)) continue;
			seenCwds.add(wsCwd);
			const listed = listWorkspaceSessions(wsCwd);
			for (const entry of listed.sessions) if (!entriesById.has(entry.id)) entriesById.set(entry.id, entry);
			for (const bad of listed.unreadable) {
				unreadable.push({
					id: bad.id,
					cwd: bad.cwd,
					path: bad.path,
					reason: bad.reason,
					lastActivityAt: bad.lastActivityAt,
				});
			}
		}
		for (const view of liveListed.sessions) {
			if (entriesById.has(view.record.id) || ownerOnThisHost(view) === "gone") continue;
			const { record } = view;
			entriesById.set(record.id, {
				id: record.id,
				cwd: canonicalDirOrResolve(record.cwd),
				saved: null,
				live: view,
				owner: { host: record.host, pid: record.pid, birth: record.birth },
				lastActivityAt: record.at || record.startedAt,
			});
		}
	}
	const filtered = [...entriesById.values()]
		.filter((entry) => !staleOnly || entry.live?.stale === true)
		.sort((a, b) =>
			a.lastActivityAt === b.lastActivityAt ? a.id.localeCompare(b.id) : a.lastActivityAt > b.lastActivityAt ? -1 : 1,
		);
	const clockOffsetMs = filtered.some((entry) => entry.live && entry.live.record.host !== hostname())
		? stateDirClockOffsetMs()
		: 0;
	const persistentLookup = createManagedRemoteTabOwnerLookup();
	if (json) {
		writeJson(
			process.stdout,
			jsonDocument({
				stateDir: pancodeStateDir(),
				staleAfterMs: HEARTBEAT_STALE_MS,
				...(canonicalCwd !== null ? { cwd: canonicalCwd } : {}),
				sessions: filtered.map((entry) => projectUnifiedSessionRow(entry, persistentLookup)),
				unreadable,
				malformed,
				clockOffsetMs,
			}),
		);
		return 0;
	}
	if (filtered.length === 0) {
		process.stdout.write("no sessions\n");
		return 0;
	}
	writeAlignedTable([
		["ID", "STATE", "CONTROL", "ACTIVITY", "CWD"],
		...filtered
			.map((entry) => {
				const control = liveOwnerControl(entry.live, entry.owner);
				return [
					entry.id,
					entry.live ? stateOf(entry.live, persistentLookup) : entry.owner ? "live" : "saved",
					control ? `${control.surface}:${control.pid}@${control.host}` : "-",
					entry.live ? activitySummaryOf(entry.live) : "-",
					entry.cwd,
				];
			})
			.map((row) => row.map(printable)),
	]);
	return 0;
}

function runList(args: ReadonlyArray<string>): number {
	const parsed = parseCommandFlags(args, {
		json: { kind: "boolean" },
		stale: { kind: "boolean" },
		"include-saved": { kind: "boolean" },
		all: { kind: "boolean" },
		cwd: { kind: "value" },
	});
	if (!parsed.ok) return listFailure(args.includes("--json"), parsed.slug, parsed.message, 2, USAGE);
	const json = parsed.flags.json === true;
	if (parsed.positional.length > 0) {
		return listFailure(json, "usage", `unexpected argument: ${parsed.positional[0]}`, 2, USAGE);
	}
	const cwdArg = parsed.flags.cwd;
	if (cwdArg !== undefined && (cwdArg.length === 0 || cwdArg.startsWith("-"))) {
		return listFailure(json, "usage", "--cwd requires a directory path", 2, USAGE);
	}
	const staleOnly = parsed.flags.stale === true;
	const includeSaved = parsed.flags["include-saved"] === true;
	const all = parsed.flags.all === true;
	let canonicalCwd: string | null = null;
	if (cwdArg !== undefined) {
		const dir = canonicalExistingDir(cwdArg);
		if (!dir.ok) return listFailure(json, "usage", dir.error, 2);
		canonicalCwd = dir.cwd;
	}
	if (includeSaved || all) {
		return runUnifiedList({
			canonicalCwd: canonicalCwd ?? (all ? null : canonicalDirOrResolve(process.cwd())),
			staleOnly,
			json,
		});
	}
	const listed = listLiveSessions();
	const clockOffsetMs = listed.sessions.some((view) => view.record.host !== hostname()) ? stateDirClockOffsetMs() : 0;
	const clockSkewed = clockOffsetMs !== null && Math.abs(clockOffsetMs) > HEARTBEAT_SKEW_MS;
	const views = listed.sessions.filter(
		(view) =>
			(!staleOnly || view.stale) &&
			(canonicalCwd === null || canonicalDirOrResolve(view.record.cwd) === canonicalCwd) &&
			ownerOnThisHost(view) !== "gone",
	);
	const persistentLookup = createManagedRemoteTabOwnerLookup();
	if (json) {
		writeJson(
			process.stdout,
			jsonDocument({
				stateDir: pancodeStateDir(),
				staleAfterMs: HEARTBEAT_STALE_MS,
				...(canonicalCwd !== null ? { cwd: canonicalCwd } : {}),
				sessions: views.map((view) => ({
					...view.record,
					ageMs: Math.round(view.ageMs),
					skewMs: Math.round(view.skewMs),
					state: view.terminateRequested ? "terminating" : view.stale ? "stale" : "live",
					attachAvailable: attachSocketReady(view.record.id),
					persistent: persistent(view, persistentLookup),
					control: liveOwnerControl(view, {
						host: view.record.host,
						pid: view.record.pid,
						birth: view.record.birth,
					}),
				})),
				malformed: listed.malformed,
				clockOffsetMs,
			}),
		);
		return 0;
	}
	const listNotes = (): void => {
		if (clockSkewed && clockOffsetMs !== null)
			process.stdout.write(
				`warning: this host's clock is ${formatWaitClock(Math.abs(clockOffsetMs))} ${clockOffsetMs < 0 ? "ahead of" : "behind"} the state dir's file times; heartbeat ages of other hosts are off by that much\n`,
			);
		for (const name of listed.malformed)
			process.stdout.write(`malformed live record ${printable(name)} under ${liveSessionsDir()}; ignored\n`);
	};
	if (views.length === 0) {
		// `list` shows open sessions only; a newcomer read "no open sessions" as no sessions at all.
		process.stdout.write(
			`no ${staleOnly ? "stale" : "open"} sessions; \`pancode session history\` lists past sessions in this directory\n`,
		);
		listNotes();
		return 0;
	}
	writeAlignedTable([
		["ID", "HOST", "PID", "SURFACE", "STARTED", "HEARTBEAT", "STATE", "ACTIVITY", "CWD"],
		...views
			.map((view) => [
				view.record.id,
				view.record.host,
				String(view.record.pid),
				view.record.surface,
				view.record.startedAt.replace(/\.\d+Z$/, "Z"),
				`${formatWaitClock(view.ageMs)} ago`,
				stateOf(view, persistentLookup),
				activitySummaryOf(view),
				view.record.cwd,
			])
			.map((row) => row.map(printable)),
	]);
	listNotes();
	return 0;
}

function startFailure(json: boolean, slug: ErrorSlug, message: string, code: number, usage = ""): number {
	if (json) writeJson(process.stdout, jsonFailure(slug, message));
	process.stderr.write(`pancode session start: ${message}\n${usage}`);
	return code;
}

async function runStart(args: ReadonlyArray<string>): Promise<number> {
	const parsed = parseCommandFlags(args, {
		json: { kind: "boolean" },
		cwd: { kind: "value" },
		resume: { kind: "value" },
		"request-id": { kind: "value" },
	});
	if (!parsed.ok) return startFailure(args.includes("--json"), parsed.slug, parsed.message, 2, USAGE);
	const json = parsed.flags.json === true;
	if (parsed.positional.length > 0) {
		return startFailure(json, "usage", `unexpected argument: ${parsed.positional[0]}`, 2, USAGE);
	}
	const cwd = parsed.flags.cwd;
	const resume = parsed.flags.resume;
	const requestId = parsed.flags["request-id"];
	for (const [flag, value] of [
		["--cwd", cwd],
		["--resume", resume],
		["--request-id", requestId],
	] as const) {
		if (value !== undefined && (value.length === 0 || value.startsWith("-"))) {
			return startFailure(json, "usage", `${flag} requires a value`, 2, USAGE);
		}
	}
	if (cwd === undefined) {
		return startFailure(json, "usage", "missing --cwd <path>", 2, USAGE);
	}
	const result = await startHostSession({
		cwd,
		...(resume !== undefined ? { resume } : {}),
		...(requestId !== undefined ? { requestId } : {}),
	});
	if (!result.ok) return startFailure(json, result.slug, result.message, result.exitCode);
	if (json) {
		writeJson(process.stdout, jsonDocument({ ok: true, deduplicated: result.deduplicated, session: result.session }));
	} else {
		process.stdout.write(`${result.session.id}\n`);
	}
	return 0;
}

interface InspectArgs {
	id: string;
	json: boolean;
}

function parseInspect(args: ReadonlyArray<string>): InspectArgs | { slug: ErrorSlug; message: string } {
	const parsed = parseCommandFlags(args, { json: { kind: "boolean" } });
	if (!parsed.ok) return { slug: parsed.slug, message: parsed.message };
	const [id, extra] = parsed.positional;
	if (extra !== undefined) return { slug: "usage", message: `unexpected argument: ${extra}` };
	if (id === undefined) return { slug: "usage", message: "missing <id>" };
	if (id.trim().length === 0) return { slug: "usage", message: "<id> is empty" };
	return { id, json: parsed.flags.json === true };
}

function inspectFailure(json: boolean, slug: ErrorSlug, message: string, code: number, usage = ""): number {
	if (json) writeJson(process.stdout, jsonFailure(slug, message));
	process.stderr.write(`pancode session inspect: ${message}\n${usage}`);
	return code;
}

function isSafeSessionSelector(id: string): boolean {
	try {
		assertSafeId(id, "session");
		return true;
	} catch {
		return false;
	}
}

function resolveLiveInspectTarget(
	selector: string,
	sessions: ReadonlyArray<LiveSessionView>,
):
	| { kind: "found"; view: LiveSessionView }
	| { kind: "malformed"; path: string }
	| { kind: "ambiguous"; ids: string[] }
	| { kind: "not_found" } {
	const exact = sessions.find((view) => view.record.id === selector);
	if (exact !== undefined) return { kind: "found", view: exact };
	if (isSafeSessionSelector(selector) && existsSync(liveRecordPath(selector))) {
		return { kind: "malformed", path: liveRecordPath(selector) };
	}
	const matches = sessions.filter((view) => view.record.id.startsWith(selector) || view.record.name === selector);
	if (matches.length === 1 && matches[0] !== undefined) return { kind: "found", view: matches[0] };
	if (matches.length > 1) return { kind: "ambiguous", ids: matches.map((view) => view.record.id) };
	return { kind: "not_found" };
}

function runInspect(args: ReadonlyArray<string>): number {
	const parsed = parseInspect(args);
	if ("slug" in parsed) {
		return inspectFailure(args.includes("--json"), parsed.slug, parsed.message, 2, USAGE);
	}
	const { id, json } = parsed;
	const listed = listLiveSessions();
	const resolved = resolveLiveInspectTarget(id, listed.sessions);
	if (resolved.kind === "malformed") {
		return inspectFailure(
			json,
			"io",
			`live record ${resolved.path} is malformed or names another session; run pancode session list to see what is open`,
			1,
		);
	}
	if (resolved.kind === "ambiguous") {
		return inspectFailure(
			json,
			"ambiguous",
			`session '${id}' matches multiple live sessions: ${resolved.ids.join(", ")}`,
			1,
		);
	}
	if (resolved.kind === "not_found") {
		return inspectFailure(
			json,
			"not_found",
			`no live session ${id} under ${liveSessionsDir()}; run pancode session list to see open sessions`,
			1,
		);
	}
	const { view } = resolved;
	const { record } = view;
	const clockOffsetMs = record.host !== hostname() ? stateDirClockOffsetMs() : 0;
	const clockSkewed = clockOffsetMs !== null && Math.abs(clockOffsetMs) > HEARTBEAT_SKEW_MS;
	const owner = ownerOnThisHost(view);
	const attachAvailable = attachSocketReady(record.id);
	const livenessState = view.terminateRequested ? "terminating" : view.stale ? "stale" : "live";
	if (json) {
		writeJson(
			process.stdout,
			jsonDocument({
				stateDir: pancodeStateDir(),
				staleAfterMs: HEARTBEAT_STALE_MS,
				session: {
					...record,
					ageMs: Math.round(view.ageMs),
					skewMs: Math.round(view.skewMs),
					state: livenessState,
					owner,
					terminateRequested: view.terminateRequested,
					attachAvailable,
					persistent: persistent(view),
					activity: record.activity ?? null,
				},
				clockOffsetMs,
			}),
		);
		return 0;
	}
	const lines: string[] = [
		`session   ${printable(record.id)}${record.name ? ` (${printable(record.name)})` : ""}`,
		`state     ${printable(stateOf(view))} · owner ${owner} · surface ${record.surface} · pid ${record.pid} on ${printable(record.host)}`,
		`cwd       ${printable(record.cwd)}`,
	];
	if (record.connection || record.model) {
		const route = [record.connection, record.model].filter((part): part is string => Boolean(part)).join("/");
		lines.push(`model     ${printable(route)}`);
	}
	lines.push(
		`started   ${printable(record.startedAt.replace(/\.\d+Z$/, "Z"))} · heartbeat ${formatWaitClock(view.ageMs)} ago · version ${printable(record.version)}`,
	);
	if (attachAvailable) lines.push("attach    available");
	const activity = record.activity;
	if (!activity) {
		lines.push("activity  unavailable");
	} else {
		const turnsLabel = `${activity.turns} ${activity.turns === 1 ? "turn" : "turns"}`;
		lines.push(
			`activity  ${activity.state} (since ${printable(activity.since.replace(/\.\d+Z$/, "Z"))}) · ${turnsLabel} · queued ${activity.pendingInput.queued}`,
		);
		if (activity.lastTurn) {
			const last = activity.lastTurn;
			const toolsLabel = `${last.toolCalls} ${last.toolCalls === 1 ? "tool" : "tools"}`;
			const failedSuffix = last.failedToolCalls > 0 ? `, ${last.failedToolCalls} failed` : "";
			lines.push(
				`last turn ${printable(last.endedAt.replace(/\.\d+Z$/, "Z"))}${last.stopReason ? ` · stop ${printable(last.stopReason)}` : ""} · ${toolsLabel}${failedSuffix}`,
			);
		}
		if (activity.waitingOn) {
			const w = activity.waitingOn;
			const head = [
				w.kind ?? "card",
				w.actionClass ? `${w.tool} [${w.actionClass}]` : w.tool,
				...(w.origin ? [`origin ${w.origin}`] : []),
				...(w.agentId ? [`agent ${w.agentId}`] : []),
				...(w.requestId ? [`request ${w.requestId}`] : []),
			];
			lines.push(`waiting   ${printable(head.join(" · "))}`);
			if (w.reason) lines.push(`reason    ${printable(w.reason)}`);
			if (w.target) lines.push(`target    ${printable(w.target)}`);
			if (w.text && w.text !== w.target) lines.push(`text      ${printable(w.text)}`);
			if (w.options && w.options.length > 0) lines.push(`options   ${printable(w.options.join(" | "))}`);
		}
	}
	process.stdout.write(`${lines.join("\n")}\n`);
	if (clockSkewed && clockOffsetMs !== null) {
		process.stdout.write(
			`warning: this host's clock is ${formatWaitClock(Math.abs(clockOffsetMs))} ${clockOffsetMs < 0 ? "ahead of" : "behind"} the state dir's file times; heartbeat ages of other hosts are off by that much\n`,
		);
	}
	return 0;
}

interface TerminateArgs {
	id: string;
	force: boolean;
	reason: string | null;
	json: boolean;
}

function parseTerminate(args: ReadonlyArray<string>): TerminateArgs | { slug: ErrorSlug; message: string } {
	const parsed = parseCommandFlags(args, {
		force: { kind: "boolean" },
		json: { kind: "boolean" },
		reason: { kind: "value", freeText: true },
	});
	if (!parsed.ok) return { slug: parsed.slug, message: parsed.message };
	const [id, extra] = parsed.positional;
	if (extra !== undefined) return { slug: "usage", message: `unexpected argument: ${extra}` };
	if (id === undefined) return { slug: "usage", message: "missing <id>" };
	if (id.trim().length === 0) return { slug: "usage", message: "<id> is empty" };
	let reason: string | null = null;
	if (parsed.flags.reason !== undefined) {
		if (parsed.flags.reason.trim().length === 0) return { slug: "usage", message: "--reason needs a value" };
		reason = printable(parsed.flags.reason);
	}
	return { id, force: parsed.flags.force === true, reason, json: parsed.flags.json === true };
}

interface TerminateReport {
	id: string;
	host: string;
	pid: number;
	action: "requested" | "signaled" | "released" | "refused";
	message: string;
	/** Null when the owner left no beat to date. */
	ageMs: number | null;
	exited?: boolean;
	released?: ReleaseResult;
}

function emit(report: TerminateReport, json: boolean, code: number): number {
	if (json) writeJson(process.stdout, jsonDocument({ ...report }));
	else (code === 0 ? process.stdout : process.stderr).write(`pancode session terminate: ${printable(report.message)}\n`);
	return code;
}

/** A terminate that ends before any report: the stderr line, and under `--json` the failure document on stdout. */
function terminateFailure(json: boolean, slug: ErrorSlug, message: string, code: number, usage = ""): number {
	if (json) writeJson(process.stdout, jsonFailure(slug, message));
	process.stderr.write(`pancode session terminate: ${message}\n${usage}`);
	return code;
}

async function runTerminate(args: ReadonlyArray<string>): Promise<number> {
	const parsed = parseTerminate(args);
	if ("slug" in parsed) {
		return terminateFailure(args.includes("--json"), parsed.slug, parsed.message, 2, USAGE);
	}
	const { id, force, reason, json } = parsed;
	try {
		assertSafeId(id, "session");
	} catch (error) {
		return terminateFailure(json, "not_found", error instanceof Error ? error.message : String(error), 1);
	}
	const view: ReleasableSession | null = liveSessionView(id) ?? (force ? unrecordedSession(id) : null);
	if (view === null && existsSync(liveRecordPath(id))) {
		return terminateFailure(
			json,
			"io",
			`live record ${liveRecordPath(id)} is malformed or names another session; nothing done. A running owner rewrites it on its next beat; run pancode session list to see what is open`,
			1,
		);
	}
	if (view === null) {
		return terminateFailure(
			json,
			"not_found",
			`no live session ${id} under ${liveSessionsDir()}; run pancode session list to see open sessions`,
			1,
		);
	}
	const { record } = view;
	const owner = ownerOnThisHost(view);
	const ownerId = { host: record.host, pid: record.pid, birth: record.birth };
	const base = { id, host: record.host, pid: record.pid, ageMs: view.ageMs && Math.round(view.ageMs) };
	const age = formatWaitClock(view.ageMs ?? 0);

	if (force) {
		if (owner === "alive") {
			return emit(
				{
					...base,
					action: "refused",
					message: `pid ${record.pid} is alive on this host; ${view.unrecorded ? "end it there first" : "run without --force to ask it to end"}`,
				},
				json,
				2,
			);
		}
		if (owner === "foreign" && !view.stale) {
			return emit(
				{
					...base,
					action: "refused",
					message: `heartbeat from ${record.host} is ${age} old; --force needs it stale for over ${formatWaitClock(HEARTBEAT_STALE_MS)}. ${view.unrecorded ? "Its live record cannot be read; a running owner rewrites it on its next beat" : `Without --force the owner ends itself within ${formatWaitClock(HEARTBEAT_INTERVAL_MS)}`}`,
				},
				json,
				2,
			);
		}
		if (owner === "foreign" && view.ageMs !== null) {
			const offsetMs = stateDirClockOffsetMs();
			if (offsetMs === null || Math.abs(offsetMs) > HEARTBEAT_SKEW_MS) {
				return emit(
					{
						...base,
						action: "refused",
						message:
							offsetMs === null
								? `cannot write a clock probe under ${liveSessionsDir()}, so the heartbeat age ${age} cannot be trusted; nothing released`
								: `clocks disagree: this host's clock is ${formatWaitClock(Math.abs(offsetMs))} ${offsetMs < 0 ? "ahead of" : "behind"} the state dir's file times, so the heartbeat age ${age} cannot be trusted; fix the clock and retry. (Checked against NFS server time; on Lustre and GPFS file times come from the client clock and this check cannot see skew.)`,
					},
					json,
					2,
				);
			}
		}
		const why = owner === "gone" ? "pid gone" : view.ageMs === null ? "no live record" : `stale heartbeat ${age}`;
		const released = await releaseSession(view, why);
		const freed = `freed ${released.capacityLeases} capacity lease(s), ${released.reservations} reservation(s), ${released.stateLocks.length} state lock(s), ${released.checkoutLeases.length} checkout lease(s)`;
		if (released.refused !== undefined) {
			return emit({ ...base, action: "refused", message: released.refused, released }, json, 2);
		}
		if (released.failed.length > 0) {
			return emit(
				{
					...base,
					action: "refused",
					message: `partial release of ${id} (${why}); ${freed}; failed: ${released.failed.join("; ")}. The live record is kept; rerun pancode session terminate ${id} --force`,
					released,
				},
				json,
				2,
			);
		}
		if (owner === "gone") await cleanupManagedRemoteTabForOwner(ownerId);
		return emit(
			{
				...base,
				action: "released",
				message: `released ${id} (${why}); ${freed}; resume it with pancode run --resume ${id}`,
				released,
			},
			json,
			0,
		);
	}

	const stopped = await stopLiveSessionOwner(id, { reason, allowSelf: true });
	if (!stopped.ok) {
		return terminateFailure(json, stopped.kind === "malformed" ? "io" : "not_found", stopped.message, 1);
	}
	return emit(
		{
			id: stopped.id,
			host: stopped.host,
			pid: stopped.pid,
			ageMs: stopped.ageMs,
			action: stopped.action,
			...(stopped.action === "signaled" || stopped.exited === true ? { exited: stopped.exited } : {}),
			message: stopped.message,
		},
		json,
		0,
	);
}

interface ReleaseResult {
	capacityLeases: number;
	reservations: number;
	stateLocks: string[];
	checkoutLeases: string[];
	endedAtStamped: boolean;
	failed: string[];
	refused?: string;
}

/** A session to release and how long its owner has been silent; `unrecorded` when only its meta.json names that owner. */
interface ReleasableSession {
	record: Pick<LiveSessionRecord, "id" | "cwd" | "host" | "pid" | "birth">;
	/** Null when the owner left no beat to date. */
	ageMs: number | null;
	stale: boolean;
	unrecorded?: true;
}

/**
 * The session as its meta.json names it, for `--force` with no live record to read; null when it is not saved or has
 * ended. Its owner was last heard when a damaged record was written, or on any other session it still beats for.
 */
function unrecordedSession(id: string): ReleasableSession | null {
	const meta = savedMeta(id);
	const owner = meta?.owner;
	if (meta?.endedAt !== null || typeof meta.cwd !== "string" || !owner || !Number.isSafeInteger(owner.pid)) return null;
	const beats = listLiveSessions().sessions.filter(({ record }) => sameOwner(record, owner));
	const ages = beats.map((view) => view.ageMs);
	const damaged = statSync(liveRecordPath(id), { throwIfNoEntry: false });
	if (damaged) ages.push(Math.max(0, Date.now() - damaged.mtimeMs));
	const ageMs = ages.length > 0 ? Math.min(...ages) : null;
	const stale = ageMs === null || ageMs > HEARTBEAT_STALE_MS;
	return { record: { id, cwd: meta.cwd, ...owner }, ageMs, stale, unrecorded: true };
}

/** Read leniently: an older or partial meta.json still names its owner. Null when the session saved none. */
function savedMeta(id: string): Partial<PancodeSessionMeta> | null {
	try {
		return readSessionMetaLenient(join(findSessionDir(id), "meta.json"));
	} catch {
		// No session directory holds this id.
		return null;
	}
}

/**
 * Fence first: an owner that wakes mid-release finds the fence on its next
 * ledger write or beat and shuts down fenced, whatever step this process has
 * reached. Locks, leases and endedAt go next, each step caught and reported.
 * The live record and the request go last, and only when every step
 * succeeded, so an interrupted or failed release can simply be rerun.
 */
async function releaseSession(view: ReleasableSession, reason: string): Promise<ReleaseResult> {
	const { record } = view;
	const owner: StateLockOwner = { host: record.host, pid: record.pid, birth: record.birth };
	const result: ReleaseResult = {
		capacityLeases: 0,
		reservations: 0,
		stateLocks: [],
		checkoutLeases: [],
		endedAtStamped: false,
		failed: [],
	};
	/** Whether nobody took the session over: its live record or, with none to read, its meta.json names this owner. */
	const stillOwned = (): boolean =>
		view.unrecorded
			? liveSessionView(record.id) === null && sameOwner(savedMeta(record.id)?.owner, owner)
			: liveRecordNames(record.id, owner);
	// The view may be stale by now: a host that resumed the session owns a fresh record.
	if (!stillOwned()) {
		result.refused = `live record for ${record.id} no longer names pid ${record.pid} on ${record.host}; it was resumed or released meanwhile, so nothing was released`;
		return result;
	}
	const meta = savedMeta(record.id);
	const metaOwner = meta?.owner;
	if (meta?.endedAt === null && !sameOwner(metaOwner, owner)) {
		result.refused = `session ${record.id} is open under another owner (${metaOwner ? `pid ${metaOwner.pid} on ${metaOwner.host}` : "unknown"}) than its live record names; nothing was released`;
		return result;
	}
	const step = async (name: string, run: () => unknown | Promise<unknown>): Promise<void> => {
		try {
			await run();
		} catch (error) {
			result.failed.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
		}
	};
	const fence: ReleasedFence = { schema: 1, at: new Date().toISOString(), by: currentRequester(), reason };
	await step("fence", () => safeResourceWrite(releasedFencePath(record.id), `${JSON.stringify(fence)}\n`));
	if (result.failed.length > 0) return result;
	// A resumer that opened between the check above and the fence write owns a
	// fresh record now; the fence is not meant for it.
	const resumedMeanwhile = `session ${record.id} was resumed by another process during the release`;
	if (!stillOwned()) {
		rmSync(releasedFencePath(record.id), { force: true });
		result.refused = `${resumedMeanwhile}; nothing was released`;
		return result;
	}
	const stateDir = pancodeStateDir();
	// The admission lock itself may be one the dead owner held, so lockfiles go before leases.
	await step("state locks", () => {
		result.stateLocks = releaseStateLocksOwnedBy(stateDir, owner);
	});
	await step("capacity leases", async () => {
		result.capacityLeases = await releaseCapacityLeasesOwnedBy(owner);
	});
	await step("reservations", () => {
		result.reservations = expireDispatchReservationsOwnedBy(owner);
	});
	// Checkout leases carry no host. A pid plus its start tick does not recur
	// across hosts in practice, and owner.birth is never null here.
	await step("checkout leases", () => {
		result.checkoutLeases = removeOwnedRecords(join(stateDir, "checkout-writer-leases"), (value) => {
			const lease = value as { pid?: unknown; processBirthToken?: unknown };
			return lease.pid === owner.pid && lease.processBirthToken === owner.birth;
		});
	});
	// Re-read before each step that touches the session itself: only the dead
	// owner's locks are safe to free once someone else has the session open.
	if (!stillOwned()) {
		result.refused = `${resumedMeanwhile}; the dead owner's locks were freed, endedAt and the new owner's record were left alone`;
		return result;
	}
	await step("endedAt", () => {
		result.endedAtStamped = endAbandonedSession(record.cwd, record.id, owner);
	});
	if (result.failed.length > 0) return result;
	if (!stillOwned()) {
		result.refused = `${resumedMeanwhile} after endedAt was stamped; its own open rewrote meta.json, and its record was left alone`;
		return result;
	}
	await step("live record", () => rmSync(liveRecordPath(record.id), { force: true }));
	await step("terminate request", () => rmSync(terminateRequestPath(record.id), { force: true }));
	return result;
}

function removeOwnedRecords(dir: string, owned: (value: unknown) => boolean): string[] {
	let names: string[];
	try {
		names = readdirSync(dir).filter((name) => name.endsWith(".json"));
	} catch {
		return [];
	}
	const removed: string[] = [];
	for (const name of names) {
		const path = join(dir, name);
		try {
			if (!owned(JSON.parse(readFileSync(path, "utf8")))) continue;
			rmSync(path, { force: true });
			removed.push(path);
		} catch {
			// Unreadable records are not matched.
		}
	}
	return removed;
}
