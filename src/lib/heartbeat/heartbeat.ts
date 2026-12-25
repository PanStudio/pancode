// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { hostname, userInfo } from "node:os";
import { join } from "node:path";
import { readJsonFile } from "../../core/json-file.js";
import { readPancodeVersion } from "../../core/package-root.js";
import { processAlive, processBirthToken } from "../../core/process-identity.js";
import { assertSafeId } from "../../core/safe-id.js";
import { safeResourceWrite } from "../../core/safe-resource-write.js";
import { isInsideHerdr } from "../../core/terminal-host.js";
import { pancodeStateDir, stateRootRemoved } from "../../core/xdg.js";
import type { PancodeSessionMeta, PancodeSessionOwner, PancodeSessionWriter } from "../../engine/session.js";

/**
 * Session heartbeat on a shared state dir (#439). Every open session keeps
 * `live/<id>.json` fresh so another host can list it, tell a dead owner from a
 * live one by age instead of by a pid it cannot probe, and ask it to end.
 *
 * Stale after 180 s: NFS attribute caching (acregmax/acdirmax, 60 s default)
 * can hide a rename that long, login node clocks drift, and a SIGSTOPped or
 * swapped owner must survive a hiccup. 60 s cache + one 15 s beat + 105 s for
 * skew and pauses. A forced release requires that age; nothing here removes a
 * record on a guess.
 */
export const HEARTBEAT_INTERVAL_MS = 15_000;
export const HEARTBEAT_STALE_MS = 180_000;
/** `at` and the file mtime further apart than this point at writer and reader clocks that disagree. */
export const HEARTBEAT_SKEW_MS = 5_000;

type SessionSurface = "tui" | "run" | "acp";

/** Where a live session's lane stands: between turns, in a turn, or parked on the operator. */
export type LiveSessionLaneState = "idle" | "working" | "awaiting-approval" | "awaiting-answer";

/** How the last finished turn ended. */
export interface LiveSessionLastTurn {
	endedAt: string;
	stopReason: string | null;
	toolCalls: number;
	failedToolCalls: number;
}

/**
 * Sanitized, bounded description of a pending approval or ask_user card waiting
 * on the operator. Shared between `--session-file` and `stateDir/live/<id>.json`,
 * so external readers see pending cards without scraping pane text or reading raw args.
 */
export interface LiveWaitingOn {
	tool: string;
	text: string;
	kind?: "approval" | "ask_user";
	requestId?: string;
	actionClass?: string;
	origin?: string;
	agentId?: string;
	requestedBy?: string;
	reason?: string;
	target?: string;
	options?: ReadonlyArray<string>;
}

/** What an open session is currently doing, updated at every turn, wait, and queue transition. */
export interface LiveSessionActivity {
	state: LiveSessionLaneState;
	/** ISO time of the last activity state transition. */
	since: string;
	turns: number;
	lastTurn: LiveSessionLastTurn | null;
	waitingOn?: LiveWaitingOn;
	/** Pending operator decisions, in addition to the single card in front. */
	decisions?: readonly LiveWaitingOn[];
	pendingInput: { queued: number; queuedTurns: number };
}

export interface LiveSessionRecord {
	schema: 1;
	id: string;
	cwd: string;
	cwdHash: string;
	host: string;
	pid: number;
	birth: string | null;
	startedAt: string;
	at: string;
	surface: SessionSurface;
	version: string;
	user: string;
	name?: string;
	model?: string;
	connection?: string;
	activity?: LiveSessionActivity;
	/** The PanTerm pane a TUI session draws into (its `PANTERM_PANE`), which names its tab where PanTerm lists no pid. */
	pantermPane?: string;
	/**
	 * The session that launched this one (`session:<id>`), as this session's mail host recorded it from the launch it
	 * claimed; absent for a session the operator started. Every reader lays out the creation tree from it.
	 */
	createdBy?: string;
	/** What this session made of the team routes its lead sent, for the lead to read (#99). */
	teamRoutes?: LiveTeamRoutes;
}

/** `in flight`: the running turn still ends on the route before this table. `pinned`: the session's own pins of these keys win. */
export interface LiveTeamRoutes {
	rev: number;
	state: "in flight" | "adopted" | "pinned";
	pinned?: string[];
}

export interface SessionRequester {
	host: string;
	pid: number;
	user: string;
}

export interface TerminateRequest {
	schema: 1;
	requestedAt: string;
	by: SessionRequester;
	reason?: string;
	force: boolean;
}

export interface ReleasedFence {
	schema: 1;
	at: string;
	by: SessionRequester;
	reason: string;
}

let surface: SessionSurface = "tui";
let terminate: ((notice: string) => void) | null = null;
interface HeldSessionHeartbeat {
	id: string;
	updateActivity: (activity: LiveSessionActivity, name?: string | null) => void;
	/** Publish the record now, when this process still owns it. */
	republish: () => void;
}

/** Sessions this process holds, so a SIGTERM can name the terminate request that came with it. */
const heldSessions = new Map<PancodeSessionWriter, HeldSessionHeartbeat>();
/** Each session's `createdBy`, as its mail host recorded it; set before or after its heartbeat starts. */
const sessionCreators = new Map<string, string>();
/** Reads a lane's standing on its team routes at every publish, so a pin made later shows on the next beat. */
const sessionTeamRoutes = new Map<string, () => LiveTeamRoutes>();

/** A process can host several bundles. A parked writer cannot release another writer's claim. */
export function localSessionWriter(id: string, except?: PancodeSessionWriter): PancodeSessionWriter | undefined {
	for (const [writer, held] of heldSessions) {
		if (held.id === id && writer !== except && (writer.publishingClose || !writer.fenced)) return writer;
	}
	return undefined;
}

/**
 * Push the current activity and pending-card state into an open session's live
 * record (`live/<id>.json`) right away and keep it on subsequent heartbeat ticks.
 */
export function updateSessionLiveActivity(id: string, activity: LiveSessionActivity, name?: string | null): boolean {
	for (const [writer, held] of heldSessions) {
		if (held.id === id && !writer.fenced) {
			held.updateActivity(activity, name);
			return true;
		}
	}
	return false;
}

/**
 * Record the session that created `id` (`session:<id>`), or null to drop it, and publish it in the session's live
 * record now and on every later beat. Only the mail host that claimed the session's launch calls this.
 */
export function setSessionLiveCreator(id: string, createdBy: string | null): void {
	if (createdBy === null) sessionCreators.delete(id);
	else sessionCreators.set(id, createdBy);
	for (const [writer, held] of heldSessions) if (held.id === id && !writer.fenced) held.republish();
}

/** Publish how `id` stands to its team routes now and on every later beat. */
export function setSessionLiveTeamRoutes(id: string, read: () => LiveTeamRoutes): void {
	sessionTeamRoutes.set(id, read);
	for (const [writer, held] of heldSessions) if (held.id === id && !writer.fenced) held.republish();
}

/**
 * The orchestrator names its surface once at boot and hands over the one
 * shutdown path (`TerminationCoordinator.shutdown(143)`), so a terminate
 * request ends a TUI, a headless run and an ACP connection the way SIGTERM
 * does. Injected rather than imported: the coordinator's render helpers sit in
 * the Stage 0 closure and must not ride into every seam that opens a session.
 * `signalNotice` registers the line a SIGTERM prints: `session terminate`
 * signals right after writing its request, before any beat reads it.
 */
export function configureSessionHeartbeat(input: {
	surface: SessionSurface;
	terminate: (notice: string) => void;
	signalNotice: (explain: () => string | null) => void;
}): void {
	surface = input.surface;
	terminate = input.terminate;
	input.signalNotice(() => {
		for (const held of heldSessions.values()) {
			const notice = terminateNotice(held.id);
			if (notice !== null) return notice;
		}
		return null;
	});
}

export function liveSessionsDir(): string {
	return join(pancodeStateDir(), "live");
}

export function liveRecordPath(id: string): string {
	return join(liveSessionsDir(), `${id}.json`);
}

export function terminateRequestPath(id: string): string {
	return join(liveSessionsDir(), `${id}.terminate.json`);
}

export function releasedFencePath(id: string): string {
	return join(liveSessionsDir(), `${id}.released.json`);
}

export function currentRequester(): SessionRequester {
	return { host: hostname(), pid: process.pid, user: currentUser() };
}

function currentUser(): string {
	try {
		return userInfo().username;
	} catch {
		return process.env.USER ?? process.env.USERNAME ?? "unknown";
	}
}

function isOptionalString(value: unknown): boolean {
	return value === undefined || typeof value === "string";
}

function isNonNegativeInt(value: unknown): value is number {
	return Number.isSafeInteger(value) && (value as number) >= 0;
}

function isLiveWaitingOn(value: unknown): value is LiveWaitingOn {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
	const waiting = value as Partial<LiveWaitingOn>;
	return (
		typeof waiting.tool === "string" &&
		typeof waiting.text === "string" &&
		(waiting.kind === undefined || waiting.kind === "approval" || waiting.kind === "ask_user") &&
		isOptionalString(waiting.requestId) &&
		isOptionalString(waiting.actionClass) &&
		isOptionalString(waiting.origin) &&
		isOptionalString(waiting.agentId) &&
		isOptionalString(waiting.requestedBy) &&
		isOptionalString(waiting.reason) &&
		isOptionalString(waiting.target) &&
		(waiting.options === undefined ||
			(Array.isArray(waiting.options) && waiting.options.every((entry) => typeof entry === "string")))
	);
}

function isLiveLastTurn(value: unknown): value is LiveSessionLastTurn | null {
	if (value === null) return true;
	if (typeof value !== "object" || Array.isArray(value)) return false;
	const turn = value as Partial<LiveSessionLastTurn>;
	return (
		typeof turn.endedAt === "string" &&
		(turn.stopReason === null || typeof turn.stopReason === "string") &&
		isNonNegativeInt(turn.toolCalls) &&
		isNonNegativeInt(turn.failedToolCalls)
	);
}

function isLiveActivity(value: unknown): value is LiveSessionActivity {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
	const activity = value as Partial<LiveSessionActivity>;
	const pending = activity.pendingInput as Partial<LiveSessionActivity["pendingInput"]> | undefined;
	return (
		(activity.state === "idle" ||
			activity.state === "working" ||
			activity.state === "awaiting-approval" ||
			activity.state === "awaiting-answer") &&
		typeof activity.since === "string" &&
		isNonNegativeInt(activity.turns) &&
		isLiveLastTurn(activity.lastTurn) &&
		(activity.waitingOn === undefined || isLiveWaitingOn(activity.waitingOn)) &&
		(activity.decisions === undefined ||
			(Array.isArray(activity.decisions) && activity.decisions.every(isLiveWaitingOn))) &&
		pending !== null &&
		pending !== undefined &&
		typeof pending === "object" &&
		isNonNegativeInt(pending.queued) &&
		isNonNegativeInt(pending.queuedTurns)
	);
}

/**
 * Records come from other hosts and other versions, so every field a reader
 * prints or compares is checked; a file that fails reads as absent rather than
 * throwing from a timer or a listing.
 */
function isLiveRecord(value: unknown): value is LiveSessionRecord {
	const record = value as Partial<LiveSessionRecord> | null;
	return (
		record !== null &&
		typeof record === "object" &&
		record.schema === 1 &&
		typeof record.id === "string" &&
		typeof record.cwd === "string" &&
		typeof record.cwdHash === "string" &&
		typeof record.host === "string" &&
		Number.isSafeInteger(record.pid) &&
		(record.birth === null || typeof record.birth === "string") &&
		typeof record.startedAt === "string" &&
		typeof record.at === "string" &&
		(record.surface === "tui" || record.surface === "run" || record.surface === "acp") &&
		typeof record.version === "string" &&
		typeof record.user === "string" &&
		(record.name === undefined || typeof record.name === "string") &&
		(record.model === undefined || typeof record.model === "string") &&
		(record.connection === undefined || typeof record.connection === "string") &&
		isOptionalString(record.pantermPane) &&
		isOptionalString(record.createdBy) &&
		(record.teamRoutes === undefined || Number.isSafeInteger(record.teamRoutes?.rev)) &&
		(record.activity === undefined || isLiveActivity(record.activity))
	);
}

function isRequester(value: unknown): value is SessionRequester {
	const by = value as Partial<SessionRequester> | null;
	return (
		by !== null &&
		typeof by === "object" &&
		typeof by.host === "string" &&
		Number.isSafeInteger(by.pid) &&
		typeof by.user === "string"
	);
}

/** A record copied under another session's name must not stand in for it. */
function namesItself(record: LiveSessionRecord, id: string): boolean {
	if (record.id !== id) return false;
	try {
		assertSafeId(record.id, "session");
		return true;
	} catch {
		return false;
	}
}

function readLiveRecord(id: string): LiveSessionRecord | null {
	const value = readJsonFile(liveRecordPath(id));
	return isLiveRecord(value) && namesItself(value, id) ? value : null;
}

function readTerminateRequest(id: string): TerminateRequest | null {
	const value = readJsonFile(terminateRequestPath(id)) as Partial<TerminateRequest> | null;
	if (value === null || typeof value !== "object" || value.schema !== 1 || !isRequester(value.by)) return null;
	if (value.reason !== undefined && typeof value.reason !== "string") return null;
	return value as TerminateRequest;
}

/** Who asked this session to end, and why, as the line the ending process prints. */
function terminateNotice(id: string): string | null {
	const request = readTerminateRequest(id);
	if (request === null) return null;
	return printable(
		`PanCode: terminated by ${request.by.user}@${request.by.host}${request.reason ? `: ${request.reason}` : ""}`,
	);
}

/** Any fence file fences, well-formed or not: it exists only because a release ran. */
function readReleasedFence(id: string): ReleasedFence | null {
	const value = readJsonFile(releasedFencePath(id)) as Partial<ReleasedFence> | null;
	if (value === null || typeof value !== "object" || value.schema !== 1 || !isRequester(value.by)) return null;
	return typeof value.reason === "string" ? (value as ReleasedFence) : null;
}

/** Control characters from a file another host wrote never reach the operator's terminal raw. */
export function printable(text: string): string {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point.
	return text.replace(/[\u0000-\u001f\u007f-\u009f]/g, "?");
}

export interface LiveSessionView {
	record: LiveSessionRecord;
	/** now − max(at, mtime): an NFS mtime is the server clock every reader shares. */
	ageMs: number;
	skewMs: number;
	stale: boolean;
	terminateRequested: boolean;
}

function viewLiveRecord(
	record: LiveSessionRecord,
	mtimeMs: number,
	nowMs: number,
	dir = liveSessionsDir(),
): LiveSessionView {
	const atMs = Date.parse(record.at);
	const beatMs = Number.isFinite(atMs) ? Math.max(atMs, mtimeMs) : mtimeMs;
	const ageMs = Math.max(0, nowMs - beatMs);
	return {
		record,
		ageMs,
		skewMs: Number.isFinite(atMs) ? Math.abs(atMs - mtimeMs) : 0,
		stale: ageMs > HEARTBEAT_STALE_MS,
		terminateRequested: existsSync(join(dir, `${record.id}.terminate.json`)),
	};
}

/**
 * One readdir plus one small read per open session; no walk of the session
 * tree. `malformed` names record files that failed validation, so a listing
 * shows them instead of failing on them.
 */
export function listLiveSessions(
	nowMs = Date.now(),
	dir = liveSessionsDir(),
): { sessions: LiveSessionView[]; malformed: string[] } {
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return { sessions: [], malformed: [] };
	}
	const sessions: LiveSessionView[] = [];
	const malformed: string[] = [];
	for (const name of names) {
		if (!name.endsWith(".json") || name.startsWith(".") || name.split(".").length !== 2) continue;
		const path = join(dir, name);
		const record = readJsonFile(path);
		if (!isLiveRecord(record) || !namesItself(record, name.slice(0, -".json".length))) {
			if (existsSync(path)) malformed.push(name);
			continue;
		}
		let mtimeMs: number;
		try {
			mtimeMs = statSync(path).mtimeMs;
		} catch {
			continue;
		}
		sessions.push(viewLiveRecord(record, mtimeMs, nowMs, dir));
	}
	sessions.sort((a, b) => a.record.startedAt.localeCompare(b.record.startedAt));
	return { sessions, malformed };
}

type OwnerOnThisHost = "alive" | "gone" | "foreign";

export function hostOwnerState(owner: { host: string; pid: number; birth: string | null }): OwnerOnThisHost {
	if (owner.host !== hostname()) return "foreign";
	if (!processAlive(owner.pid)) return "gone";
	if (owner.birth === null) return "alive";
	const current = processBirthToken(owner.pid);
	return current === null || current === owner.birth ? "alive" : "gone";
}

export function ownerOnThisHost(view: { record: PancodeSessionOwner }): OwnerOnThisHost {
	const { host, pid, birth } = view.record;
	return hostOwnerState({ host, pid, birth });
}

/**
 * Sessions that would keep writing into a state root removed under them: one
 * alive on this host however old its beat, since a stopped process still holds
 * its writers, and one still beating from another host on a shared state dir.
 * A dead owner's leftover record holds nothing. `stateDir` is explicit because
 * a lifecycle command must not create the root it is asking about.
 */
export function openSessions(stateDir: string): LiveSessionView[] {
	return listLiveSessions(Date.now(), join(stateDir, "live")).sessions.filter((view) => {
		const owner = ownerOnThisHost(view);
		return owner === "alive" || (owner === "foreign" && !view.stale);
	});
}

/**
 * How far this host's clock is from the clock that stamps mtimes in `live/`,
 * measured by writing a probe file there. On NFS the mtime is the server's
 * clock, so a forcer whose own clock runs ahead would read fresh beats as
 * stale; this catches that. On Lustre and GPFS the mtime is the writing
 * client's clock, so the probe reads 0 there and the guard is NFS-only.
 */
export function stateDirClockOffsetMs(): number | null {
	const probe = join(liveSessionsDir(), `.clock-probe-${process.pid}-${Date.now()}`);
	try {
		const before = Date.now();
		safeResourceWrite(probe, "", { durable: false });
		const after = Date.now();
		const mtimeMs = statSync(probe).mtimeMs;
		if (mtimeMs < before - 1_000) return mtimeMs - before;
		if (mtimeMs > after + 1_000) return mtimeMs - after;
		return 0;
	} catch {
		return null;
	} finally {
		rmSync(probe, { force: true });
	}
}

/** True while the live record still names exactly this owner triple. */
export function liveRecordNames(id: string, owner: PancodeSessionOwner): boolean {
	const current = readLiveRecord(id);
	return current !== null && sameOwner(current, owner);
}

export function liveSessionView(id: string, nowMs = Date.now()): LiveSessionView | null {
	const record = readLiveRecord(id);
	if (record === null) return null;
	try {
		return viewLiveRecord(record, statSync(liveRecordPath(id)).mtimeMs, nowMs);
	} catch {
		return null;
	}
}

export function sameOwner(named: PancodeSessionOwner | undefined, owner: PancodeSessionOwner): boolean {
	return named?.host === owner.host && named.pid === owner.pid && named.birth === owner.birth;
}

function removeQuietly(path: string): void {
	try {
		rmSync(path, { force: true });
	} catch {
		// A shared filesystem that refuses the unlink leaves a record the next reader ages out.
	}
}

/**
 * Publish this session's live record and keep it fresh until `stop`. A
 * failed write is swallowed: a full parallel filesystem must never end a turn.
 * Each beat also checks for a terminate request and for a fence left by a
 * forced release, and ends the process through the one shutdown path when
 * either is present.
 */
export function startSessionHeartbeat(input: {
	meta: PancodeSessionMeta & { name?: string };
	writer: PancodeSessionWriter;
}): () => void {
	const { meta, writer } = input;
	const owner: PancodeSessionOwner = meta.owner ?? { pid: process.pid, host: hostname(), birth: processBirthToken() };
	const startedAt = new Date().toISOString();
	const pantermPane =
		surface === "tui" && !process.env.TMUX && !process.env.ZELLIJ && !process.env.STY && !isInsideHerdr()
			? /^\d+$/u.exec(process.env.PANTERM_PANE?.trim() ?? "")?.[0]
			: undefined;
	const base = {
		schema: 1 as const,
		id: meta.id,
		cwd: meta.cwd,
		cwdHash: meta.cwdHash,
		host: owner.host,
		pid: owner.pid,
		birth: owner.birth,
		startedAt,
		surface,
		version: readPancodeVersion(),
		user: currentUser(),
		...(pantermPane !== undefined ? { pantermPane } : {}),
	};
	let stopped = false;
	let ending = false;
	let activity: LiveSessionActivity | undefined;
	let liveName: string | undefined;

	const publish = (): boolean => {
		if (stopped || ending || writer.fenced || stateRootRemoved()) return false;
		const effectiveName = liveName ?? meta.name;
		const createdBy = sessionCreators.get(meta.id);
		const teamRoutes = sessionTeamRoutes.get(meta.id)?.();
		const record: LiveSessionRecord = {
			...base,
			at: new Date().toISOString(),
			...(effectiveName ? { name: effectiveName } : {}),
			...(meta.model ? { model: meta.model } : {}),
			...(meta.connection ? { connection: meta.connection } : {}),
			...(activity !== undefined ? { activity } : {}),
			...(createdBy !== undefined ? { createdBy } : {}),
			...(teamRoutes !== undefined ? { teamRoutes } : {}),
		};
		try {
			safeResourceWrite(liveRecordPath(meta.id), `${JSON.stringify(record)}\n`, { durable: false });
			return true;
		} catch {
			// See the doc comment: a beat that cannot land is retried on the next one.
			return false;
		}
	};

	const end = (notice: string): void => {
		if (ending) return;
		ending = true;
		stop();
		if (terminate) terminate(notice);
		// A process that opened a session outside bootOrchestrator has no shutdown
		// path to call; it says so instead of carrying on silently.
		else process.stderr.write(`${notice} (no shutdown path in this process; it must end on its own)\n`);
	};

	const beat = (): void => {
		if (stopped || ending || stateRootRemoved()) return;
		const fenced = writer.fenced || existsSync(releasedFencePath(meta.id));
		const fence = fenced ? readReleasedFence(meta.id) : null;
		const current = readLiveRecord(meta.id);
		// A missing record without a fence is not a release: every release writes
		// the fence first. An operator who removed live/ gets it back on this beat.
		if (fenced || (current !== null && !sameOwner(current, owner))) {
			// Another host released this session while this process was stopped
			// or partitioned, and may already have resumed it. Fence the writer
			// before shutdown runs any persist hook against the ledger.
			writer.fence();
			if (fenced && (current === null || sameOwner(current, owner))) removeQuietly(releasedFencePath(meta.id));
			const by = fence ? printable(`${fence.by.user}@${fence.by.host}`) : "another process";
			end(
				`PanCode: session ${meta.id} was released by ${by}${fence ? ` (${printable(fence.reason)})` : ""}; this process no longer owns it and wrote nothing more.`,
			);
			return;
		}
		const notice = terminateNotice(meta.id);
		if (notice !== null) {
			end(notice);
			return;
		}
		publish();
	};

	const priorOwner = readLiveRecord(meta.id);
	// Publish this owner's live record before clearing prior control files and
	// installing the fence probe: resuming after a dead owner leaves that owner's
	// stale live/<id>.json on disk, and checking writer.fenced inside publish()
	// would otherwise probe that stale record and latch fenced=true (#420, #439).
	if (!publish() && !stopped && !ending && !writer.fenced && !stateRootRemoved()) {
		const existing = readLiveRecord(meta.id);
		if (existing !== null && !sameOwner(existing, owner)) removeQuietly(liveRecordPath(meta.id));
	}
	// A request, fence, or attach socket left by an earlier owner of this id does not apply to this open.
	removeQuietly(terminateRequestPath(meta.id));
	removeQuietly(releasedFencePath(meta.id));
	if (priorOwner === null || !sameOwner(priorOwner, owner)) {
		removeQuietly(join(liveSessionsDir(), `${meta.id}.attach.sock`));
	}
	// Checked again at every ledger write, not only on the beat: after SIGCONT
	// queued I/O or a compaction can run before the next timer tick (#439).
	const fencePath = releasedFencePath(meta.id);
	// A resumer on another host clears the fence on open, so a record that no
	// longer names this owner fences too.
	writer.fenceWhen(() => {
		if (existsSync(fencePath)) return true;
		const current = readLiveRecord(meta.id);
		return current !== null && !sameOwner(current, owner);
	});
	const republish = (): void => {
		if (stopped || ending || writer.fenced || stateRootRemoved()) return;
		if (existsSync(fencePath)) return;
		const current = readLiveRecord(meta.id);
		if (current !== null && !sameOwner(current, owner)) return;
		publish();
	};
	const updateActivity = (next: LiveSessionActivity, name?: string | null): void => {
		activity = next;
		if (name !== undefined) liveName = name ?? undefined;
		republish();
	};
	heldSessions.set(writer, { id: meta.id, updateActivity, republish });
	const timer = setInterval(beat, HEARTBEAT_INTERVAL_MS);
	timer.unref();

	function stop(): void {
		if (stopped) return;
		stopped = true;
		clearInterval(timer);
	}

	return () => {
		stop();
		heldSessions.delete(writer);
		if (stateRootRemoved() || localSessionWriter(meta.id)) return;
		// Remove only a record that still names this process; a successor's is not ours.
		const current = readLiveRecord(meta.id);
		if (current !== null && !sameOwner(current, owner)) return;
		if (current !== null) removeQuietly(liveRecordPath(meta.id));
		if (!writer.fenced) removeQuietly(terminateRequestPath(meta.id));
	};
}
