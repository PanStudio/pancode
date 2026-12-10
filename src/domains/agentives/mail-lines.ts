// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * A session's half of its cross-session mail, as lines in its own agent ledger (`t: "mail"`). They ride the
 * ledger's chain, epochs and single writer, and never its collectives: no collective view, board, worker page or
 * fleet fold reads them. Each side records only what it did or decided; no session writes another's ledger.
 *
 *   out      an envelope this session sent, before it was posted
 *   refused  an envelope this session sent that never reached its receiver, or that the receiver refused
 *   in       an envelope this session's host admitted or refused
 *   task     a state a task this session holds took on this host (gate, claim, report, deadline)
 *   launch   a launch this session staged for a child it was about to start
 *   child    a session that claimed one of those launches: this session created it
 *   creator  the session that created this one, from the launch this session claimed at boot
 */
import { Type } from "typebox";
import {
	type Envelope,
	type LaunchRecord,
	parseEnvelope,
	type SessionAddress,
	TASK_TERMINAL_STATES,
	type TaskAssign,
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
	| { kind: "in"; env: Envelope; admit: "accepted" | "refused"; reason?: string }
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
	/** Every envelope id this session sent or admitted, so a resend is recognised. */
	seen: Set<string>;
	/** Admitted envelopes by id, for replies. */
	received: Map<string, Envelope>;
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
		seen: new Set(),
		received: new Map(),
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
			state.creator = rec.by;
			return;
		case "out": {
			state.seen.add(rec.env.id);
			if (rec.env.kind === "task.assign")
				state.assigned.set(rec.env.body.taskId, {
					taskId: rec.env.body.taskId,
					to: rec.env.to,
					def: rec.env.body,
					envelope: rec.env.id,
					state: "sent",
					updatedAt: at,
				});
			return;
		}
		case "refused": {
			for (const task of state.assigned.values())
				if (task.envelope === rec.id) Object.assign(task, { state: "refused", note: rec.reason, updatedAt: at });
			return;
		}
		case "in":
			state.seen.add(rec.env.id);
			if (rec.admit === "accepted") applyAdmitted(state, rec.env, at);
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

function applyAdmitted(state: MailState, env: Envelope, at: string): void {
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
