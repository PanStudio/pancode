// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * A session's half of its cross-session mail, as lines in its own agent ledger (`t: "mail"`). They ride the
 * ledger's chain, epochs and single writer, and never its collectives: no collective view, board, worker page or
 * fleet fold reads them. Each side records only what it did or decided; no session writes another's ledger.
 *
 *   out      an envelope this session sent, before it was posted
 *   refused  an envelope this session sent that never reached its receiver, or that the receiver refused
 *   in       an envelope this session's host admitted or refused; an admitted withdraw carries what it came to
 *   task     a state a task this session holds took on this host (gate, claim, report, deadline)
 *   launch   a launch this session staged for a child it was about to start
 *   child    a session that claimed one of those launches: this session created it
 *   creator  the session that created this one, from the launch this session claimed at boot
 */
import { Type } from "typebox";
import {
	ENVELOPE_MAX_BYTES,
	type Envelope,
	type LaunchRecord,
	parseEnvelope,
	type SessionAddress,
	TASK_TERMINAL_STATES,
	type TaskAssign,
	type WithdrawOutcome,
} from "../../lib/mailbox/envelope.js";
import type { MailTaskState } from "./mail-ops.js";

export const MAIL_LINE_MAX_BYTES = 16 * 1024;

const SESSION = "^session:[A-Za-z0-9][A-Za-z0-9._-]{0,127}$";
const TOKEN = "^[0-9a-f]{32}$";
const Strict = { additionalProperties: false } as const;

export const MailRecordSchema = Type.Union([
	Type.Object({ kind: Type.Literal("out"), env: Type.Object({}, { additionalProperties: true }) }, Strict),
	Type.Object(
		{ kind: Type.Literal("refused"), id: Type.String({ maxLength: 64 }), reason: Type.String({ maxLength: 400 }) },
		Strict,
	),
	Type.Object(
		{
			kind: Type.Literal("in"),
			env: Type.Object({}, { additionalProperties: true }),
			admit: Type.Union([Type.Literal("accepted"), Type.Literal("refused")]),
			reason: Type.Optional(Type.String({ maxLength: 400 })),
			outcome: Type.Optional(Type.Union([Type.Literal("withdrawn"), Type.Literal("delivered")])),
		},
		Strict,
	),
	Type.Object(
		{
			kind: Type.Literal("task"),
			assigner: Type.String({ pattern: SESSION }),
			taskId: Type.String({ maxLength: 64 }),
			state: Type.Union([
				Type.Literal("waiting"),
				Type.Literal("ready"),
				Type.Literal("claimed"),
				Type.Literal("blocked"),
				Type.Literal("done"),
				Type.Literal("failed"),
				Type.Literal("timeout"),
			]),
			note: Type.Optional(Type.String({ maxLength: 2000 })),
		},
		Strict,
	),
	Type.Object(
		{
			kind: Type.Literal("launch"),
			token: Type.String({ pattern: TOKEN }),
			first: Type.Optional(Type.Object({}, { additionalProperties: true })),
		},
		Strict,
	),
	Type.Object(
		{ kind: Type.Literal("child"), child: Type.String({ pattern: SESSION }), token: Type.String({ pattern: TOKEN }) },
		Strict,
	),
	Type.Object(
		{ kind: Type.Literal("creator"), by: Type.String({ pattern: SESSION }), token: Type.String({ pattern: TOKEN }) },
		Strict,
	),
]);

export type MailRecord =
	| { kind: "out"; env: Envelope }
	| { kind: "refused"; id: string; reason: string }
	| { kind: "in"; env: Envelope; admit: "accepted" | "refused"; reason?: string; outcome?: WithdrawOutcome }
	| { kind: "task"; assigner: SessionAddress; taskId: string; state: MailTaskState; note?: string }
	| { kind: "launch"; token: string; first?: NonNullable<LaunchRecord["first"]> }
	| { kind: "child"; child: SessionAddress; token: string }
	| { kind: "creator"; by: SessionAddress; token: string };

/** One mail line as stored: its own sequence `n`, the writer's epoch, and the chain link. */
export interface MailLine {
	t: "mail";
	v: 1;
	n: number;
	at: string;
	epoch: number;
	rec: MailRecord;
	prev: string;
}

/** The record's envelopes are checked with the envelope schema, not just as objects. */
export function wellFormedMailRecord(rec: unknown): rec is MailRecord {
	const value = rec as { kind?: unknown; env?: unknown };
	if (value.kind === "out" || value.kind === "in") return parseEnvelope(value.env).ok;
	const first = (rec as { first?: Record<string, unknown> }).first;
	if (value.kind === "launch" && first !== undefined) {
		const placeholder = "session:launch";
		return parseEnvelope({ ...first, v: 1, from: placeholder, to: placeholder }).ok;
	}
	return true;
}

const trim = (value: string, max: number): string => (value.length <= max ? value : value.slice(0, max));

function clampEnvelopeBody(kind: Envelope["kind"], body: Envelope["body"]): Envelope["body"] {
	switch (kind) {
		case "message":
		case "reply": {
			const msg = body as { text: string };
			return { text: trim(msg.text, 4000) };
		}
		case "task.assign": {
			const task = body as TaskAssign;
			return {
				...task,
				title: trim(task.title, 200),
				note: trim(task.note, 4000),
				...(task.acceptance !== undefined ? { acceptance: trim(task.acceptance, 1000) } : {}),
			};
		}
		case "task.status": {
			const status = body as Extract<Envelope, { kind: "task.status" }>["body"];
			return {
				...status,
				...(status.note !== undefined ? { note: trim(status.note, 2000) } : {}),
			};
		}
		case "withdraw":
			// Only an envelope id: redaction has no text to grow.
			return body;
	}
}

function clampEnvelope(env: Envelope): Envelope {
	let body = clampEnvelopeBody(env.kind, env.body);
	let next = { ...env, body } as Envelope;
	const over = Buffer.byteLength(JSON.stringify(next)) - ENVELOPE_MAX_BYTES;
	if (over <= 0) return next;
	// Secret redaction can expand a near-cap envelope past ENVELOPE_MAX_BYTES; trim the primary text field so replay stays valid.
	if (next.kind === "message" || next.kind === "reply") {
		let text = next.body.text;
		while (text.length > 1 && Buffer.byteLength(JSON.stringify({ ...next, body: { text } })) > ENVELOPE_MAX_BYTES)
			text = text.slice(0, Math.max(1, text.length - Math.max(64, Math.ceil(over / 2))));
		next = { ...next, body: { text } } as Envelope;
	} else if (next.kind === "task.assign" || next.kind === "task.status") {
		let note = next.body.note;
		if (note !== undefined) {
			while (
				note.length > 1 &&
				Buffer.byteLength(JSON.stringify({ ...next, body: { ...next.body, note } })) > ENVELOPE_MAX_BYTES
			)
				note = note.slice(0, Math.max(1, note.length - Math.max(64, Math.ceil(over / 2))));
			body = { ...next.body, note };
			next = { ...next, body } as Envelope;
		}
	}
	return next;
}

/**
 * Keep a redacted mail record within its schema's field bounds, so secret replacement (which can turn a short token
 * into `[redacted:assignment]`) never writes a line `scanLedger` later rejects as damaged.
 */
export function clampMailRecord(rec: MailRecord): MailRecord {
	switch (rec.kind) {
		case "refused":
			return { ...rec, reason: trim(rec.reason, 400) };
		case "task":
			return rec.note === undefined ? rec : { ...rec, note: trim(rec.note, 2000) };
		case "out":
			return { ...rec, env: clampEnvelope(rec.env) };
		case "in":
			return {
				...rec,
				env: clampEnvelope(rec.env),
				...(rec.reason !== undefined ? { reason: trim(rec.reason, 400) } : {}),
			};
		case "launch":
			return rec.first === undefined
				? rec
				: {
						...rec,
						first: {
							...rec.first,
							body: clampEnvelopeBody(rec.first.kind, rec.first.body),
						} as NonNullable<LaunchRecord["first"]>,
					};
		case "child":
		case "creator":
			return rec;
	}
}

/** Mail a model can be handed. A withdraw is the hosts' own exchange and is never rendered, kept or replied to. */
export type ReadableMail = Exclude<Envelope, { kind: "withdraw" }>;

/** A task this session holds as assignee. */
export interface HeldTask {
	assigner: SessionAddress;
	taskId: string;
	def: TaskAssign;
	envelope: string;
	receivedAt: string;
	/** Epoch ms the task times out at, when it has a deadline. */
	deadline?: number;
	state: MailTaskState;
	note?: string;
	updatedAt: string;
}

/** A task this session assigned, with the latest receipt it holds for it. */
export interface AssignedTask {
	taskId: string;
	to: SessionAddress;
	def: TaskAssign;
	envelope: string;
	state: "sent" | "refused" | MailTaskState;
	note?: string;
	updatedAt: string;
}

/** What a session's mail lines add up to; rebuilt on every open, so a resumed session keeps its graph and tasks. */
export interface MailState {
	creator: SessionAddress | null;
	children: Map<SessionAddress, string>;
	/** Launches staged and not yet claimed, by token, with the first mail each carries. */
	launches: Map<string, NonNullable<LaunchRecord["first"]> | null>;
	/** Every incoming envelope id this session decided, mapped to its refusal reason or null when accepted. */
	inDecisions: Map<string, string | null>;
	/** Admitted envelopes by id, for replies. */
	received: Map<string, ReadableMail>;
	/**
	 * Messages and replies this session sent, by envelope id: what a later withdraw needs to find its receiver again.
	 * `operator` marks one the operator sent from the rail, which is not the model's to take back.
	 */
	sent: Map<string, { to: SessionAddress; kind: "message" | "reply"; operator: boolean }>;
	/** Received mail its sender took back before this session's model read it, by envelope id. */
	withdrawn: Set<string>;
	held: Map<string, HeldTask>;
	assigned: Map<string, AssignedTask>;
	/** Tasks of another assigner this session was told reached a terminal state, `assigner\ntaskId` to the state. */
	settledElsewhere: Map<string, string>;
}

export function taskKey(assigner: SessionAddress, taskId: string): string {
	return `${assigner}\n${taskId}`;
}

function emptyMailState(): MailState {
	return {
		creator: null,
		children: new Map(),
		launches: new Map(),
		inDecisions: new Map(),
		received: new Map(),
		sent: new Map(),
		withdrawn: new Set(),
		held: new Map(),
		assigned: new Map(),
		settledElsewhere: new Map(),
	};
}

/** Fold one line into the state; the host applies the same fold to what it records live. */
export function applyMailLine(state: MailState, line: Pick<MailLine, "at" | "rec">): void {
	const { rec, at } = line;
	switch (rec.kind) {
		case "launch":
			state.launches.set(rec.token, rec.first ?? null);
			return;
		case "child":
			state.launches.delete(rec.token);
			state.children.set(rec.child, rec.token);
			return;
		case "creator":
			// A session's creator is recorded once at boot and never overwritten by a later claim.
			if (state.creator === null) state.creator = rec.by;
			return;
		case "out": {
			if (rec.env.kind === "task.assign")
				state.assigned.set(rec.env.body.taskId, {
					taskId: rec.env.body.taskId,
					to: rec.env.to,
					def: rec.env.body,
					envelope: rec.env.id,
					state: "sent",
					updatedAt: at,
				});
			else if (rec.env.kind === "message" || rec.env.kind === "reply")
				state.sent.set(rec.env.id, { to: rec.env.to, kind: rec.env.kind, operator: rec.env.operator === true });
			return;
		}
		case "refused": {
			for (const task of state.assigned.values())
				if (task.envelope === rec.id) Object.assign(task, { state: "refused", note: rec.reason, updatedAt: at });
			return;
		}
		case "in":
			state.inDecisions.set(rec.env.id, rec.admit === "accepted" ? null : (rec.reason ?? "refused"));
			if (rec.admit !== "accepted") return;
			if (rec.env.kind === "withdraw") {
				if (rec.outcome === "withdrawn") state.withdrawn.add(rec.env.body.mailId);
				return;
			}
			applyAdmitted(state, rec.env, at);
			return;
		case "task": {
			const held = state.held.get(taskKey(rec.assigner, rec.taskId));
			if (held === undefined) return;
			held.state = rec.state;
			held.updatedAt = at;
			if (rec.note !== undefined) held.note = rec.note;
			return;
		}
	}
}

function applyAdmitted(state: MailState, env: ReadableMail, at: string): void {
	state.received.set(env.id, env);
	if (env.kind === "task.assign") {
		const received = Date.parse(env.createdAt) <= Date.parse(at) ? at : env.createdAt;
		const deadline =
			env.body.deadlineAt !== undefined
				? Date.parse(env.body.deadlineAt)
				: env.body.timeoutMs !== undefined
					? Date.parse(received) + env.body.timeoutMs
					: undefined;
		state.held.set(taskKey(env.from, env.body.taskId), {
			assigner: env.from,
			taskId: env.body.taskId,
			def: env.body,
			envelope: env.id,
			receivedAt: received,
			...(deadline !== undefined && Number.isFinite(deadline) ? { deadline } : {}),
			state: "waiting",
			updatedAt: at,
		});
		return;
	}
	if (env.kind !== "task.status") return;
	const { assigner, taskId, state: reported, note } = env.body;
	const mine = state.assigned.get(taskId);
	if (assigner === env.to && mine !== undefined && mine.to === env.from) {
		if (TASK_TERMINAL_STATES.has(mine.state)) return;
		mine.state = reported;
		mine.updatedAt = at;
		if (note !== undefined) mine.note = note;
		return;
	}
	if (assigner === env.from && TASK_TERMINAL_STATES.has(reported))
		state.settledElsewhere.set(taskKey(assigner, taskId), reported);
}

export function foldMail(lines: readonly Pick<MailLine, "at" | "rec">[]): MailState {
	const state = emptyMailState();
	for (const line of lines) applyMailLine(state, line);
	return state;
}
