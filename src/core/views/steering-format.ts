// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The operator-mail frame: how a run of queued operator messages reaches the model as one user message, and how
 * each delivered member is labelled in the transcript and on replay. Browser-safe: no imports.
 */

export type SteeringSlot = "steer" | "follow-up";

/** Structural subset of the stored triage verdict the frame and badges read (Slice 3 fills it). */
export interface SteeringTriageTagInput {
	relation: string;
	routedKind: SteeringSlot;
	probabilities: boolean;
	relationMass?: number;
	supersedesEarlier?: boolean | number;
}

export interface FramedEntryInput {
	shortId: number;
	enqueuedAt: number;
	kind: SteeringSlot;
	text: string;
	pinned?: boolean;
	triage?: SteeringTriageTagInput;
}

export type FramedTombstoneInput =
	| { shortId: number; enqueuedAt: number; status: "withdrawn" }
	| { shortId: number; enqueuedAt: number; status: "replaced"; replacedByShortId: number };

/** One delivered member as transcript and replay render it: typed words only, never inlined bodies or withdrawn text. */
export interface QueuedMemberView {
	id: string;
	shortId: number;
	enqueuedAt: number;
	ageMs: number;
	kind: SteeringSlot;
	originalKind: SteeringSlot;
	pinned: boolean;
	displayText: string;
	displayNote?: string;
	triageSummary?: string;
}

/** Calibrated supersedes probability at or above which the frame flags a possible override of earlier mail. */
const SUPERSEDES_THRESHOLD = 0.7;

/** `12s`, `4m`, `2h`: how long an entry has been waiting. */
export function formatQueueAge(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m`;
	return `${Math.floor(minutes / 60)}h`;
}

function slotWord(kind: SteeringSlot): "steer" | "later" {
	return kind === "steer" ? "steer" : "later";
}

function percent(mass: number): string {
	return `${Math.round(mass * 100)}%`;
}

/** The advisory triage tag an entry carries in the frame, or undefined for a pinned or untriaged entry. */
export function steeringTriageTag(entry: FramedEntryInput): string | undefined {
	const triage = entry.triage;
	if (entry.pinned === true || triage === undefined) return undefined;
	let tag = `triage: ${triage.relation}, ${triage.routedKind === "steer" ? "next-slot" : "end-of-turn"}`;
	const mass = triage.relationMass;
	if (triage.probabilities === true && typeof mass === "number" && Number.isFinite(mass) && mass >= 0 && mass <= 1) {
		tag += `, ${percent(mass)}`;
	}
	const supersedes = triage.supersedesEarlier;
	if (triage.probabilities === true && typeof supersedes === "number" && supersedes >= SUPERSEDES_THRESHOLD) {
		tag += " \u00b7 supersedes earlier?";
	}
	return tag;
}

function entryBlock(entry: FramedEntryInput, now: number): string {
	const tag = steeringTriageTag(entry);
	const head = `#${entry.shortId} (+${formatQueueAge(now - entry.enqueuedAt)} \u00b7 ${slotWord(entry.kind)}${tag ? ` \u00b7 ${tag}` : ""})`;
	// The operator's words cross byte-exact, never trimmed (issue #244).
	return `${head}\n${entry.text}`;
}

function tombstoneLine(tombstone: FramedTombstoneInput, now: number): string {
	const age = formatQueueAge(now - tombstone.enqueuedAt);
	const what =
		tombstone.status === "withdrawn" ? "withdrawn by operator" : `replaced by #${tombstone.replacedByShortId}`;
	return `#${tombstone.shortId} (+${age} \u00b7 ${what})`;
}

/**
 * One framed user message for a run of operator entries, in delivery order, with withdrawn and replaced entries
 * standing as tombstone lines at their `#n` position. The caller guarantees at least one active entry.
 */
export function renderOperatorFrame(
	entries: ReadonlyArray<FramedEntryInput>,
	tombstones: ReadonlyArray<FramedTombstoneInput>,
	now: number,
): string {
	const withdrawn = tombstones.filter((tombstone) => tombstone.status === "withdrawn").length;
	const replaced = tombstones.length - withdrawn;
	const header = `[Operator messages queued while you worked: ${entries.length} active${withdrawn > 0 ? `, ${withdrawn} withdrawn` : ""}${replaced > 0 ? `, ${replaced} replaced` : ""}, in delivery order; later entries override earlier ones where they conflict]`;
	const pending = [...tombstones].sort((a, b) => a.shortId - b.shortId);
	const blocks: string[] = [header];
	for (const entry of entries) {
		while (pending.length > 0 && (pending[0] as FramedTombstoneInput).shortId < entry.shortId) {
			blocks.push(tombstoneLine(pending.shift() as FramedTombstoneInput, now));
		}
		blocks.push(entryBlock(entry, now));
	}
	for (const tombstone of pending) blocks.push(tombstoneLine(tombstone, now));
	return blocks.join("\n\n");
}

/** The muted label a delivered member shows under its words: `#3 +12s · steer`. */
export function queuedMemberBadge(member: QueuedMemberView): string {
	return `#${member.shortId} +${formatQueueAge(member.ageMs)} \u00b7 ${slotWord(member.kind)}${member.triageSummary ? ` \u00b7 ${member.triageSummary}` : ""}`;
}

function isSlot(value: unknown): value is SteeringSlot {
	return value === "steer" || value === "follow-up";
}

function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function parseMember(value: unknown): QueuedMemberView | null {
	if (typeof value !== "object" || value === null) return null;
	const record = value as Record<string, unknown>;
	const { id, shortId, enqueuedAt, ageMs, kind, originalKind, pinned, displayText, displayNote, triageSummary } = record;
	if (typeof id !== "string" || !isFiniteNumber(shortId) || !isFiniteNumber(enqueuedAt) || !isFiniteNumber(ageMs)) {
		return null;
	}
	if (!isSlot(kind) || !isSlot(originalKind) || typeof pinned !== "boolean" || typeof displayText !== "string") {
		return null;
	}
	if (displayNote !== undefined && typeof displayNote !== "string") return null;
	if (triageSummary !== undefined && typeof triageSummary !== "string") return null;
	return {
		id,
		shortId,
		enqueuedAt,
		ageMs,
		kind,
		originalKind,
		pinned,
		displayText,
		...(displayNote !== undefined ? { displayNote } : {}),
		...(triageSummary !== undefined ? { triageSummary } : {}),
	};
}

/** The members a persisted delivery row carries, or null when the value is absent or malformed. */
export function parseQueuedMembers(value: unknown): QueuedMemberView[] | null {
	if (!Array.isArray(value)) return null;
	const members: QueuedMemberView[] = [];
	for (const item of value) {
		const member = parseMember(item);
		if (member === null) return null;
		members.push(member);
	}
	return members;
}
