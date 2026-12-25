// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Agent-to-agent mail between PanCode sessions: the envelope every cross-session message, task and receipt travels
 * in. The taskboard (`.pancode/user-tasks.json`) stays the operator's channel to one session; nothing here reads or
 * writes it, and no agent reaches another session's board.
 *
 * Address. `session:<sessionId>` names a PanCode session on this machine; `worker:<runId>[/<seat>]` names a worker
 * this session dispatched, local or ssh-placed, reached through the existing worker channel (steer) and never through
 * a mailbox.
 *
 * Envelope. The sender's host writes one file into the receiver's mailbox (`<state>/mailbox/<sessionId>/incoming/`).
 * `from` is stamped by the sending host from its own session and is never taken from a model's arguments. The
 * mailbox root lies under the state dir, which the main sandbox binds read-only and the worker sandbox masks, so a
 * model's sandboxed shell cannot forge an envelope; an unsandboxed command the operator approved runs as the
 * operator and can.
 *
 * Admission is the receiver's, by the one-hop creation rule (`src/domains/agentives/mail-reach.ts`): each session
 * has one boss (its creator) and a direct team (the sessions it created). A boss reaches its direct team (message,
 * assign, close), and a team member reaches only its boss (message, reply, and task receipts for tasks that boss
 * assigned). Receipts go only to the assigner. Everything else is refused with a reason naming the owner to go
 * through; only an operator rail message (`operator: true`) crosses hops. Each side records its own half in its own
 * agent ledger; no session writes another's.
 *
 * `task.assign` (v2) carries a task across sessions. The assignee's host enforces the `dependsOn` start gate and the
 * deadline, and sends `task.status` receipts to the assigner for the states `notifyOn` names. A `role` asks the
 * assignee to dispatch that worker role for the task.
 *
 * `withdraw` takes back a `message` or `reply` its sender posted earlier, named by `body.mailId`. It is the two hosts'
 * own exchange and never reaches a model: the receiver's host removes the mail if its model has not read it, and its
 * receipt's `outcome` says which happened.
 *
 * `routes` carries a lead's whole team route table to a session it started. Like `withdraw` it is the two hosts' own
 * exchange: the receiver's host puts the table in force or refuses it, and no model turn runs for it (#99).
 */
import type { Static, TSchema } from "typebox";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { TeamRouteTable } from "../../core/session-routing.js";
import { checkRecordSchema } from "../../core/telemetry/record-check.js";

/** One envelope's JSON; a larger one is refused, never truncated. */
export const ENVELOPE_MAX_BYTES = 12 * 1024;

const SAFE_ID = "[A-Za-z0-9][A-Za-z0-9._-]{0,127}";
const SESSION_ADDRESS = new RegExp(`^session:${SAFE_ID}$`);
const WORKER_ADDRESS = new RegExp(`^worker:${SAFE_ID}(?:/m[1-9][0-9]{0,3})?$`);
const ENVELOPE_ID = "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";
/** A task id the assigner chose: short enough for a weak model to retype, unique per assigner. */
const TASK_ID = "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$";
const ISO_TIME = "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?Z$";

export type SessionAddress = `session:${string}`;
export type WorkerAddress = `worker:${string}`;
export type AgentAddress = SessionAddress | WorkerAddress;

const SessionAddressSchema = Type.String({ pattern: SESSION_ADDRESS.source });
const EnvelopeId = Type.String({ pattern: ENVELOPE_ID });
const TaskId = Type.String({ pattern: TASK_ID });
const IsoTime = Type.String({ pattern: ISO_TIME, maxLength: 40 });
const Text = (max: number) => Type.String({ minLength: 1, maxLength: max });
const Strict = { additionalProperties: false } as const;

/** The task states a receipt carries; the assignee's host decides each one. */
export const TASK_RECEIPT_STATES = ["claimed", "blocked", "done", "failed", "timeout"] as const;
export type TaskReceiptState = (typeof TASK_RECEIPT_STATES)[number];
/** Nothing moves a task out of these. */
export const TASK_TERMINAL_STATES: ReadonlySet<string> = new Set<TaskReceiptState>(["done", "failed", "timeout"]);
/** A task's longest relative deadline: one day. */
export const TASK_TIMEOUT_MAX_MS = 24 * 60 * 60 * 1000;

const ReceiptState = Type.Union([
	Type.Literal("claimed"),
	Type.Literal("blocked"),
	Type.Literal("done"),
	Type.Literal("failed"),
	Type.Literal("timeout"),
]);

const TaskAssignBody = Type.Object(
	{
		taskId: TaskId,
		title: Text(200),
		note: Text(4000),
		/** What "done" means, in the assigner's words. */
		acceptance: Type.Optional(Text(1000)),
		/** A worker role (coder, verifier, ...) the assignee dispatches for the task. */
		role: Type.Optional(Type.String({ pattern: "^[a-z][a-z0-9-]{0,63}$" })),
		/** Task ids of the same assigner that must be done before this one starts. */
		dependsOn: Type.Array(TaskId, { maxItems: 16 }),
		/** Absolute deadline; exclusive with `timeoutMs`. */
		deadlineAt: Type.Optional(IsoTime),
		/** Deadline relative to the assignee's admission; exclusive with `deadlineAt`. */
		timeoutMs: Type.Optional(Type.Integer({ minimum: 1000, maximum: TASK_TIMEOUT_MAX_MS })),
		/** Where receipts go; a session address. */
		reportTo: SessionAddressSchema,
		notifyOn: Type.Array(ReceiptState, { maxItems: TASK_RECEIPT_STATES.length }),
	},
	Strict,
);

/**
 * A task's state as its assignee's host decided it: the receipt `reportTo` receives, and the dependency notice an
 * assigner forwards to the holder of a task that `dependsOn` it. `assigner` and `taskId` name the task together.
 */
const TaskStatusBody = Type.Object(
	{
		assigner: SessionAddressSchema,
		taskId: TaskId,
		state: ReceiptState,
		note: Type.Optional(Text(2000)),
	},
	Strict,
);

/** The receiver checks each route against its own settings, so only the table's shape is checked here. */
const TeamRoutes = Type.Unsafe<TeamRouteTable>(
	Type.Object(
		{ rev: Type.Integer({ minimum: 1 }), routes: Type.Record(Type.String({ maxLength: 128 }), Type.Unknown()) },
		Strict,
	),
);

const MAIL_BODIES = {
	message: Type.Object({ text: Text(4000) }, Strict),
	reply: Type.Object({ text: Text(4000) }, Strict),
	"task.assign": TaskAssignBody,
	"task.status": TaskStatusBody,
	/** The id of the envelope this one takes back. */
	withdraw: Type.Object({ mailId: EnvelopeId }, Strict),
	routes: TeamRoutes,
} as const;

export type MailKind = keyof typeof MAIL_BODIES;
export type MailBody<K extends MailKind> = Static<(typeof MAIL_BODIES)[K]>;
export type TaskAssign = MailBody<"task.assign">;

const EnvelopeSchema = Type.Object(
	{
		v: Type.Literal(1),
		id: EnvelopeId,
		/** Stamped by the sending host from its own session; never from a model's arguments. */
		from: SessionAddressSchema,
		/** A mailbox carries only session mail; a worker is reached through its dispatcher's worker channel. */
		to: SessionAddressSchema,
		kind: Type.Union([
			Type.Literal("message"),
			Type.Literal("reply"),
			Type.Literal("task.assign"),
			Type.Literal("task.status"),
			Type.Literal("withdraw"),
			Type.Literal("routes"),
		]),
		body: Type.Object({}, { additionalProperties: true }),
		/** The envelope this one answers; required on a `reply`. */
		inReplyTo: Type.Optional(EnvelopeId),
		/** Deliver at the receiver's next steering slot instead of its next turn boundary. */
		urgent: Type.Optional(Type.Boolean()),
		/** Set only by host-side operator rail actions; never set by a model's `agents` tool. */
		operator: Type.Optional(Type.Literal(true)),
		createdAt: IsoTime,
	},
	Strict,
);

type EnvelopeOf<K extends MailKind> = Omit<Static<typeof EnvelopeSchema>, "kind" | "body" | "from" | "to"> & {
	from: SessionAddress;
	to: SessionAddress;
	kind: K;
	body: MailBody<K>;
};
export type Envelope = { [K in MailKind]: EnvelopeOf<K> }[MailKind];
/** An envelope before its host stamps `v`, `id`, `from` and `createdAt`. */
export type EnvelopeDraft = {
	[K in MailKind]: Pick<EnvelopeOf<K>, "to" | "kind" | "body" | "inReplyTo" | "urgent" | "operator">;
}[MailKind];

/** What the receiver answered at admission, written into its mailbox's `receipts/` for the sender to read. */
const MailReceiptSchema = Type.Object(
	{
		v: Type.Literal(1),
		id: EnvelopeId,
		status: Type.Union([Type.Literal("accepted"), Type.Literal("refused")]),
		/** A refusal's reason, one sentence the sender's model can act on. */
		reason: Type.Optional(Text(400)),
		/**
		 * An accepted `withdraw` only: whether the mail was still unread and is gone, or had already been delivered. It is
		 * a field of its own so that "too late" never reads as a refusal.
		 */
		outcome: Type.Optional(Type.Union([Type.Literal("withdrawn"), Type.Literal("delivered")])),
		at: IsoTime,
	},
	Strict,
);
export type MailReceipt = Static<typeof MailReceiptSchema>;
/** What a withdraw came to on the receiver: the mail was removed unread, or its model already had it. */
export type WithdrawOutcome = NonNullable<MailReceipt["outcome"]>;

/**
 * Who launched a session, as the creator stages it before the child starts (`<state>/mailbox/.launch/<token>.json`).
 * The child claims the record once at boot through `PANCODE_MAIL_LAUNCH`, records `createdBy` in its own ledger and
 * admits `first` as mail from its creator; the creator resolves the token to the child's session from the claim.
 */
const LaunchRecordSchema = Type.Object(
	{
		v: Type.Literal(1),
		token: Type.String({ pattern: "^[0-9a-f]{32}$" }),
		createdBy: SessionAddressSchema,
		createdAt: IsoTime,
		/** The child's first mail, from `createdBy`; the child addresses it to itself when it claims the launch. */
		first: Type.Optional(Type.Omit(EnvelopeSchema, ["v", "from", "to"])),
		/** The creator's team routes, which the child reads before its first turn. */
		routes: Type.Optional(TeamRoutes),
	},
	Strict,
);
export type LaunchRecord = Omit<Static<typeof LaunchRecordSchema>, "createdBy" | "first"> & {
	createdBy: SessionAddress;
	first?: { [K in MailKind]: Omit<EnvelopeOf<K>, "v" | "from" | "to"> }[MailKind];
};

type Parsed<T> = { ok: true; value: T } | { ok: false; reason: string };

function firstError(schema: TSchema, value: unknown, label: string): string {
	const [error] = [...Value.Errors(schema, value)];
	if (error === undefined) return `${label} is invalid`;
	const at = error.instancePath === "" ? label : `${label} ${error.instancePath.slice(1).replaceAll("/", ".")}`;
	return `${at} ${error.message}`;
}

/** The one envelope check: the sender's host refuses with it before writing, the receiver again at admission. */
export function parseEnvelope(value: unknown): Parsed<Envelope> {
	if (!checkRecordSchema(EnvelopeSchema, value, 1))
		return { ok: false, reason: firstError(EnvelopeSchema, value, "envelope") };
	if (!Number.isFinite(Date.parse(value.createdAt)))
		return { ok: false, reason: "envelope createdAt is not a valid date" };
	const schema = MAIL_BODIES[value.kind as MailKind];
	if (!Value.Check(schema, value.body)) return { ok: false, reason: firstError(schema, value.body, value.kind) };
	if (value.kind === "reply" && value.inReplyTo === undefined) return { ok: false, reason: "a reply names inReplyTo" };
	if (value.operator === true && value.kind !== "message")
		return { ok: false, reason: "operator mail is only a message envelope" };
	// A withdraw is handled by the receiving host at once and answers nothing, so neither field means anything on it.
	if (value.kind === "withdraw" && (value.urgent !== undefined || value.inReplyTo !== undefined))
		return { ok: false, reason: "a withdraw takes neither urgent nor inReplyTo" };
	if (value.kind === "task.assign") {
		const body = value.body as TaskAssign;
		if (body.deadlineAt !== undefined && body.timeoutMs !== undefined)
			return { ok: false, reason: "task.assign takes deadlineAt or timeoutMs, not both" };
		if (body.deadlineAt !== undefined && !Number.isFinite(Date.parse(body.deadlineAt)))
			return { ok: false, reason: "task.assign deadlineAt is not a valid date" };
		if (body.dependsOn.includes(body.taskId)) return { ok: false, reason: `task ${body.taskId} depends on itself` };
	}
	if (Buffer.byteLength(JSON.stringify(value)) > ENVELOPE_MAX_BYTES)
		return { ok: false, reason: `the envelope is over ${ENVELOPE_MAX_BYTES} bytes` };
	return { ok: true, value: value as Envelope };
}

export function parseMailReceipt(value: unknown): MailReceipt | null {
	return checkRecordSchema(MailReceiptSchema, value, 1) && Number.isFinite(Date.parse(value.at)) ? value : null;
}

export function parseLaunchRecord(value: unknown): LaunchRecord | null {
	if (!checkRecordSchema(LaunchRecordSchema, value, 1) || !Number.isFinite(Date.parse(value.createdAt))) return null;
	const first = value.first;
	if (first !== undefined && !parseEnvelope({ ...first, v: 1, from: value.createdBy, to: value.createdBy }).ok)
		return null;
	return value as LaunchRecord;
}

export function isSessionAddress(value: string): value is SessionAddress {
	return SESSION_ADDRESS.test(value);
}

export function isWorkerAddress(value: string): value is WorkerAddress {
	return WORKER_ADDRESS.test(value);
}

export function sessionAddress(sessionId: string): SessionAddress {
	const address: SessionAddress = `session:${sessionId}`;
	if (!isSessionAddress(address)) throw new Error(`session id ${JSON.stringify(sessionId)} is not addressable`);
	return address;
}

/** The session id a session address names. */
export function addressedSession(address: SessionAddress): string {
	return address.slice("session:".length);
}

/** The run and optional seat a worker address names. */
export function addressedWorker(address: WorkerAddress): { runId: string; seat?: string } {
	const [runId = "", seat] = address.slice("worker:".length).split("/");
	return seat === undefined ? { runId } : { runId, seat };
}
