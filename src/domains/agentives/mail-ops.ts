// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The agent-facing comms operations and the ownership relation they admit by (envelope and address in
 * `src/lib/mailbox/envelope.ts`).
 *
 * Ownership. Sessions form a creation tree with strictly one-hop task control and same-workspace peer messaging
 * (`mail-reach.ts`). `createdBy` is recorded by both halves in their own ledgers: the creator stages a launch
 * (`prepareSessionLaunch`) before it starts a child PanCode and passes `PANCODE_MAIL_LAUNCH` to it; the child claims
 * the launch once at boot and records its creator; the creator resolves the launch to the child's session from that
 * claim. Every live session's heartbeat carries its `createdBy` and `cwd`, so any session and the rail can lay out the
 * whole tree read-only and surface orphans whose creator has ended. Task control (`assign`, `receipt`, `close`, and
 * foreground command interrupt) stays strictly one hop: a boss controls its direct children and a child reports task
 * receipts only to its direct boss. Live sessions in the same trusted canonical workspace (`team`) may exchange
 * messages and replies, while sessions in different or unknown workspaces (`foreign`) remain read-only; only the
 * operator acts on them from the rail. A dispatched worker's creator is its run's dispatching session, which dispatch
 * already records.
 *
 * Tool. The ops ride one new `agents` tool on the main session instead of the `ledger` tool. The ledger tool is the
 * worker-facing board of one dispatch collective: its `to` names seats of that collective, its `kind` is a board
 * entry kind, every worker carries its schema directly, and main reaches it only for an owned dispatch run. Cross-
 * session mail has its own addressee space, its own kinds and no collective; folding it into that schema would change
 * every worker's tool prefix and give a weak model two meanings for `message` and `to`. Workers do not get `agents`:
 * a worker answers its dispatcher on its board, and is reached by `send` through the worker channel.
 */
import type {
	AgentAddress,
	EnvelopeDraft,
	SessionAddress,
	TaskAssign,
	TaskReceiptState,
	WithdrawOutcome,
} from "../../lib/mailbox/envelope.js";

/**
 * How an agent relates to the session asking: its direct creator (boss), a direct child it created (one-hop task
 * control), `team` (a live peer session in the same canonical workspace, reachable for `message` and `reply` only;
 * `assign`, `receipt`, and `close` stay strictly one hop), a worker it dispatched, or `foreign` (other-workspace or
 * unknown-workspace sessions, visible read-only).
 */
export type AgentRelation = "creator" | "child" | "team" | "worker" | "foreign";

/** Fixed allow-listed labels for active-tool progress; never raw arguments, paths, or output text. */
export type ActiveToolName = "bash" | "run_script" | "verify" | "monitor" | "dispatch" | "gateway" | "tool";

/** Sanitized snapshot of a live local child's selected active tool call, without owner credentials or snippets. */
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

export interface AgentListing {
	address: AgentAddress;
	relation: AgentRelation;
	/**
	 * True for this session's direct creator, direct children, running workers, and same-workspace peer sessions
	 * (`team`, message and reply only); false for `foreign` other-workspace or unknown-workspace sessions.
	 */
	reachable: boolean;
	/** Its creator, which places it in the tree; absent for a session the operator started. */
	createdBy?: SessionAddress;
	/** True when this live session's `createdBy` boss has ended (no fresh heartbeat); only the operator acts on it. */
	orphaned?: true;
	/** Thread title or session name, for addressing by name. */
	name?: string;
	cwd?: string;
	/** Host owning the live session when its heartbeat names one. */
	host?: string;
	/** `ended` for an owned session that is not running. */
	state?: "idle" | "working" | "awaiting-approval" | "awaiting-answer" | "ended";
	surface?: "tui" | "run" | "acp" | "worker";
	/** The task this session assigned it most recently, at the state its receipts last reported. */
	task?: { id: string; state: MailTaskState };
	/** Measured active-tool progress for a live local direct child, when any tool call is running. */
	activeTool?: ActiveToolSnapshot;
}

/**
 * What a send came to. `accepted` and `refused` are the receiver's answer from its receipt (or the sender's own
 * pre-check, which refuses with no envelope id). `pending` means the envelope is in the receiver's mailbox and its
 * host has not answered yet; it will be admitted or refused there, never lost. `outcome` is the receiver's answer to
 * a withdraw envelope and is absent on every other kind.
 */
export type MailSendResult =
	| { status: "accepted"; id: string; to: AgentAddress; outcome?: WithdrawOutcome }
	| { status: "refused"; id: string | null; to: string; reason: string }
	| { status: "pending"; id: string; to: AgentAddress; reason: string };

/**
 * What a withdraw came to. `withdrawn`: the receiver's model had not read the mail and never will. `delivered`: it
 * already had it, and nothing changed there. `pending`: the receiver's host has not answered; it decides when it next
 * wakes. `to` is null when this session has no record of whom the mail went to.
 */
export type MailWithdrawResult =
	| { status: WithdrawOutcome; mailId: string; to: SessionAddress }
	| { status: "pending"; mailId: string; to: SessionAddress; reason: string }
	| { status: "refused"; mailId: string; to: SessionAddress | null; reason: string };

/** A task as the `agents` tool assigns it; the host fills `reportTo` (this session) and `notifyOn` (every state). */
export type AssignInput = { to: string } & Pick<TaskAssign, "title" | "note"> &
	Partial<Pick<TaskAssign, "taskId" | "acceptance" | "role" | "dependsOn" | "deadlineAt" | "timeoutMs" | "notifyOn">> & {
		reportTo?: string;
	};

/** A task's state on its assignee's host: gated, ready to start, or a receipt state. */
export type MailTaskState = "waiting" | "ready" | TaskReceiptState;

export interface MailTaskView {
	assigner: SessionAddress;
	assignee: SessionAddress;
	taskId: string;
	title: string;
	state: MailTaskState;
	dependsOn: string[];
	deadlineAt?: string;
	note?: string;
	updatedAt: string;
}

/** The comms operations one session offers its model, whatever surface it runs on. */
export interface AgentCommsOps {
	/**
	 * The creation tree around this session (its ancestors, every live session and the children it recorded, each
	 * with its `createdBy`), the session itself excluded; foreign ones are listed with `reachable: false`.
	 */
	list(): AgentListing[];
	/** `to` is an address, a session id prefix or a name from `list`. */
	send(input: { to: string; text: string; urgent?: boolean }): Promise<MailSendResult>;
	assign(input: AssignInput): Promise<MailSendResult>;
	/** Answer an envelope this session received, by its id. */
	reply(input: { inReplyTo: string; text: string; urgent?: boolean }): Promise<MailSendResult>;
	/** Take back a message or reply this session sent, by its mail id, while its receiver's model has not read it. */
	withdraw(input: { mailId: string }): Promise<MailWithdrawResult>;
	/**
	 * As the assignee: report a held task's state. The receipt goes to its `reportTo` when `notifyOn` names that state
	 * (`receipt` null when it does not); `reason` says why nothing was recorded.
	 */
	report(input: {
		taskId: string;
		assigner?: string;
		state: Exclude<TaskReceiptState, "timeout">;
		note?: string;
	}): Promise<{ state: MailTaskState | null; receipt: MailSendResult | null; reason: string | null }>;
	/** Tasks this session assigned, with their latest receipts, and tasks it holds as assignee. */
	tasks(): { assigned: MailTaskView[]; held: MailTaskView[] };
}

/** A staged launch: start the child PanCode with `env` merged into its environment. */
export interface SessionLaunch {
	token: string;
	env: { PANCODE_MAIL_LAUNCH: string };
}

/** The first mail a launched child receives from its creator, such as its first task. */
export type LaunchFirst = EnvelopeDraft extends infer D ? (D extends unknown ? Omit<D, "to"> : never) : never;
