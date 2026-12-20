// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Shared read-only DTOs, strict validators, and row-boundary chunking helpers for cross-host discovery,
 * active-tool progress, and direct-child task watching. Pure data and guards only — no domain imports.
 */
import { isRecord } from "../../core/type-guards.js";
import { isSessionAddress, type SessionAddress, TASK_RECEIPT_STATES, type TaskReceiptState } from "./envelope.js";

/** Fixed allow-listed labels for active-tool progress; never raw arguments, paths, or output text. */
export const ACTIVE_TOOL_NAMES = ["bash", "run_script", "verify", "monitor", "dispatch", "gateway", "tool"] as const;
export type ActiveToolName = (typeof ACTIVE_TOOL_NAMES)[number];

const ACTIVE_TOOL_NAME_SET: ReadonlySet<string> = new Set(ACTIVE_TOOL_NAMES);

/** Sanitized snapshot of a live session's selected active tool call, without owner credentials or snippets. */
export interface ActiveToolSnapshot {
	tool: ActiveToolName;
	/** Unix epoch milliseconds when the selected tool call began. */
	startedAt: number;
	/** Unix epoch milliseconds of the last measured byte increase, or null before the first byte or when unknown. */
	lastOutputAt: number | null;
	/** Cumulative output bytes when the tool exposes a reliable counter, else null. */
	bytes: number | null;
	/** Number of other concurrent active tool calls on the same session besides the selected one. */
	others: number;
}

export type WatchTaskState = "waiting" | "ready" | TaskReceiptState;
export type WatchSessionState = "idle" | "working" | "awaiting-approval" | "awaiting-answer" | "ended";
export type WatchSessionSurface = "tui" | "run" | "acp" | "worker";
export type RemoteSessionRelation = "child" | "peer";

/** Full read-only projection of one held task for direct-creator watching. */
export interface TaskView {
	taskId: string;
	title: string;
	state: WatchTaskState;
	assigner: SessionAddress;
	assignee: SessionAddress;
	/** Latest status note, falling back to `assignmentNote` when no status note has been recorded yet. */
	note: string;
	/** The original task brief given in `task.assign`. */
	assignmentNote: string;
	acceptance?: string;
	role?: string;
	dependsOn: string[];
	deadlineAt?: string;
	updatedAt: string;
}

/** Full read-only snapshot of a direct child session's live state, active tool, and creator-assigned tasks. */
export interface SessionView {
	address: SessionAddress;
	name?: string;
	state: WatchSessionState;
	surface?: WatchSessionSurface;
	activeTool?: ActiveToolSnapshot;
	tasks: TaskView[];
}

/** Minimal card returned by cross-host `list` discovery for allowed sessions only (no paths, URLs, or secrets). */
export interface RemoteSessionCard {
	address: SessionAddress;
	name?: string;
	state: WatchSessionState;
	surface?: WatchSessionSurface;
	relation: RemoteSessionRelation;
}

/** Hard frame budget for chunked list/snapshot payloads, comfortably under the 256 KiB relay line cap. */
export const WATCH_CHUNK_MAX_BYTES = 192 * 1024;
/** Maximum tasks included in one watched session snapshot. */
export const WATCH_MAX_TASKS = 256;
/** Maximum cards included in one remote discovery response. */
export const WATCH_MAX_LIST_CARDS = 256;

const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const ROLE_RE = /^[a-z][a-z0-9-]{0,63}$/u;
const ISO_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u;

const TASK_STATES: ReadonlySet<string> = new Set<WatchTaskState>(["waiting", "ready", ...TASK_RECEIPT_STATES]);
const SESSION_STATES: ReadonlySet<string> = new Set<WatchSessionState>([
	"idle",
	"working",
	"awaiting-approval",
	"awaiting-answer",
	"ended",
]);
const SESSION_SURFACES: ReadonlySet<string> = new Set<WatchSessionSurface>(["tui", "run", "acp", "worker"]);
const REMOTE_RELATIONS: ReadonlySet<string> = new Set<RemoteSessionRelation>(["child", "peer"]);

const ACTIVE_TOOL_KEYS: ReadonlySet<string> = new Set(["tool", "startedAt", "lastOutputAt", "bytes", "others"]);
const TASK_VIEW_KEYS: ReadonlySet<string> = new Set([
	"taskId",
	"title",
	"state",
	"assigner",
	"assignee",
	"note",
	"assignmentNote",
	"acceptance",
	"role",
	"dependsOn",
	"deadlineAt",
	"updatedAt",
]);
const SESSION_VIEW_KEYS: ReadonlySet<string> = new Set(["address", "name", "state", "surface", "activeTool", "tasks"]);
const REMOTE_CARD_KEYS: ReadonlySet<string> = new Set(["address", "name", "state", "surface", "relation"]);

function hasOnlyKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
	for (const key of Object.keys(obj)) {
		if (!allowed.has(key)) return false;
	}
	return true;
}

function isIsoDate(value: unknown): value is string {
	return (
		typeof value === "string" && value.length <= 40 && ISO_TIME_RE.test(value) && Number.isFinite(Date.parse(value))
	);
}

function isBoundedText(value: unknown, max: number): value is string {
	return typeof value === "string" && value.length >= 1 && value.length <= max;
}

/** Validate an active-tool snapshot against the fixed allow-list and counter invariants. */
export function isValidActiveToolSnapshot(value: unknown): value is ActiveToolSnapshot {
	if (!isRecord(value) || !hasOnlyKeys(value, ACTIVE_TOOL_KEYS)) return false;
	if (typeof value.tool !== "string" || !ACTIVE_TOOL_NAME_SET.has(value.tool)) return false;
	if (typeof value.startedAt !== "number" || !Number.isSafeInteger(value.startedAt) || value.startedAt <= 0)
		return false;
	if (typeof value.others !== "number" || !Number.isSafeInteger(value.others) || value.others < 0) return false;
	if (value.bytes === null) return value.lastOutputAt === null;
	if (typeof value.bytes !== "number" || !Number.isSafeInteger(value.bytes) || value.bytes < 0) return false;
	if (value.bytes === 0) return value.lastOutputAt === null;
	return (
		typeof value.lastOutputAt === "number" &&
		Number.isSafeInteger(value.lastOutputAt) &&
		value.lastOutputAt >= value.startedAt
	);
}

/** Copy and return a validated active-tool snapshot, or null. */
export function parseActiveToolSnapshot(value: unknown): ActiveToolSnapshot | null {
	if (!isValidActiveToolSnapshot(value)) return null;
	return {
		tool: value.tool,
		startedAt: value.startedAt,
		lastOutputAt: value.lastOutputAt,
		bytes: value.bytes,
		others: value.others,
	};
}

/** Strict parser for one `TaskView` off the wire or from a local control reply. */
function parseTaskView(value: unknown): TaskView | null {
	if (!isRecord(value) || !hasOnlyKeys(value, TASK_VIEW_KEYS)) return null;
	if (typeof value.taskId !== "string" || !TASK_ID_RE.test(value.taskId)) return null;
	if (!isBoundedText(value.title, 200)) return null;
	if (typeof value.state !== "string" || !TASK_STATES.has(value.state)) return null;
	if (typeof value.assigner !== "string" || !isSessionAddress(value.assigner)) return null;
	if (typeof value.assignee !== "string" || !isSessionAddress(value.assignee)) return null;
	if (!isBoundedText(value.note, 4000)) return null;
	if (!isBoundedText(value.assignmentNote, 4000)) return null;
	if (value.acceptance !== undefined && !isBoundedText(value.acceptance, 1000)) return null;
	if (value.role !== undefined && (typeof value.role !== "string" || !ROLE_RE.test(value.role))) return null;
	if (!Array.isArray(value.dependsOn) || value.dependsOn.length > 16) return null;
	const dependsOn: string[] = [];
	for (const dep of value.dependsOn) {
		if (typeof dep !== "string" || !TASK_ID_RE.test(dep)) return null;
		dependsOn.push(dep);
	}
	if (value.deadlineAt !== undefined && !isIsoDate(value.deadlineAt)) return null;
	if (!isIsoDate(value.updatedAt)) return null;
	return {
		taskId: value.taskId,
		title: value.title,
		state: value.state as WatchTaskState,
		assigner: value.assigner,
		assignee: value.assignee,
		note: value.note,
		assignmentNote: value.assignmentNote,
		...(value.acceptance !== undefined ? { acceptance: value.acceptance } : {}),
		...(value.role !== undefined ? { role: value.role } : {}),
		dependsOn,
		...(value.deadlineAt !== undefined ? { deadlineAt: value.deadlineAt } : {}),
		updatedAt: value.updatedAt,
	};
}

/** Strict parser for one `SessionView` off the wire or from a local control reply. */
export function parseSessionView(value: unknown): SessionView | null {
	if (!isRecord(value) || !hasOnlyKeys(value, SESSION_VIEW_KEYS)) return null;
	if (typeof value.address !== "string" || !isSessionAddress(value.address)) return null;
	if (value.name !== undefined && !isBoundedText(value.name, 200)) return null;
	if (typeof value.state !== "string" || !SESSION_STATES.has(value.state)) return null;
	if (value.surface !== undefined && (typeof value.surface !== "string" || !SESSION_SURFACES.has(value.surface)))
		return null;
	let activeTool: ActiveToolSnapshot | undefined;
	if (value.activeTool !== undefined) {
		const parsed = parseActiveToolSnapshot(value.activeTool);
		if (parsed === null) return null;
		activeTool = parsed;
	}
	if (!Array.isArray(value.tasks) || value.tasks.length > WATCH_MAX_TASKS) return null;
	const tasks: TaskView[] = [];
	for (const entry of value.tasks) {
		const parsed = parseTaskView(entry);
		if (parsed === null) return null;
		tasks.push(parsed);
	}
	return {
		address: value.address,
		...(value.name !== undefined ? { name: value.name } : {}),
		state: value.state as WatchSessionState,
		...(value.surface !== undefined ? { surface: value.surface as WatchSessionSurface } : {}),
		...(activeTool !== undefined ? { activeTool } : {}),
		tasks,
	};
}

/** Strict parser for one `RemoteSessionCard` returned by cross-host `list` discovery. */
export function parseRemoteSessionCard(value: unknown): RemoteSessionCard | null {
	if (!isRecord(value) || !hasOnlyKeys(value, REMOTE_CARD_KEYS)) return null;
	if (typeof value.address !== "string" || !isSessionAddress(value.address)) return null;
	if (value.name !== undefined && !isBoundedText(value.name, 200)) return null;
	if (typeof value.state !== "string" || !SESSION_STATES.has(value.state)) return null;
	if (value.surface !== undefined && (typeof value.surface !== "string" || !SESSION_SURFACES.has(value.surface)))
		return null;
	if (typeof value.relation !== "string" || !REMOTE_RELATIONS.has(value.relation)) return null;
	return {
		address: value.address,
		...(value.name !== undefined ? { name: value.name } : {}),
		state: value.state as WatchSessionState,
		...(value.surface !== undefined ? { surface: value.surface as WatchSessionSurface } : {}),
		relation: value.relation as RemoteSessionRelation,
	};
}

/**
 * Split rows on row boundaries so every chunk stays within `maxChunkBytes` of serialized JSON.
 * Always returns at least one chunk (`[[]]`) for an empty array so callers emit one complete part.
 */
export function chunkRowsByBytes<T>(
	rows: readonly T[],
	maxChunkBytes: number = WATCH_CHUNK_MAX_BYTES,
	overheadBytes = 1024,
): T[][] {
	const budget = Math.max(1024, maxChunkBytes - overheadBytes);
	if (rows.length === 0) return [[]];
	const chunks: T[][] = [];
	let current: T[] = [];
	let currentBytes = 2; // "[]"
	for (const row of rows) {
		const rowBytes = Buffer.byteLength(JSON.stringify(row), "utf8") + (current.length > 0 ? 1 : 0);
		if (current.length > 0 && currentBytes + rowBytes > budget) {
			chunks.push(current);
			current = [row];
			currentBytes = 2 + Buffer.byteLength(JSON.stringify(row), "utf8");
		} else {
			current.push(row);
			currentBytes += rowBytes;
		}
	}
	if (current.length > 0) chunks.push(current);
	return chunks;
}

/** Stable JSON signature for change-detected snapshot sampling. */
export function sessionViewSignature(view: SessionView): string {
	return JSON.stringify(view);
}
