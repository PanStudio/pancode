// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The agent-facing comms operations and the ownership relation they admit by (envelope and address in
 * `src/lib/mailbox/envelope.ts`).
 *
 * Ownership. Sessions form a creation tree with strictly one-hop task control and same-workspace peer messaging
 * (`mail-reach.ts`). Cross-host sessions on registered `fleet.hosts` are addressed explicitly as
 * `session:<id>@<hostId>` (or discovered via `list` with `to: "@<hostId>"`), while bare names/prefixes remain
 * local and bare known routed creator/children follow their persisted binding without falling back across hosts.
 */
import type {
	AgentAddress,
	EnvelopeDraft,
	SessionAddress,
	TaskAssign,
	TaskReceiptState,
	WithdrawOutcome,
} from "../../lib/mailbox/envelope.js";
import type {
	ActiveToolName,
	ActiveToolSnapshot,
	RemoteSessionCard,
	SessionView,
	TaskView,
} from "../../lib/mailbox/watch.js";

export type { ActiveToolName, ActiveToolSnapshot, RemoteSessionCard, SessionView, TaskView };

/**
 * How an agent relates to the session asking: its direct creator (boss), a direct child it created (one-hop task
 * control), `team` (a live peer session in the same canonical workspace, reachable for `message` and `reply` only;
 * `assign`, `receipt`, and `close` stay strictly one hop), a worker it dispatched, or `foreign` (other-workspace or
 * unknown-workspace sessions, visible read-only).
 */
export type AgentRelation = "creator" | "child" | "team" | "worker" | "foreign";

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
	/** Host owning the live session (or registered fleet host id for a routed session). */
	host?: string;
	/** Set to the registered fleet host id when this listing names a routed cross-host session. */
	remoteHostId?: string;
	/** `ended` for an owned session that is not running. */
	state?: "idle" | "working" | "awaiting-approval" | "awaiting-answer" | "ended";
	surface?: "tui" | "run" | "acp" | "worker";
	/** The task this session assigned it most recently, at the state its receipts last reported. */
	task?: { id: string; state: MailTaskState };
	/** Measured active-tool progress for a live local direct child, when any tool call is running. */
	activeTool?: ActiveToolSnapshot;
	/** For a direct child, what became of the team routes this session sent it. */
	teamRoutes?: string;
}

/**
 * What a send came to. `accepted` and `refused` are the receiver's answer from its receipt (or the sender's own
 * pre-check, which refuses with no envelope id). `pending` means the envelope is in the receiver's mailbox or routed
 * outbox and has not settled yet. `hostId` is set when the target is on a registered remote host for UI display.
 */
export type MailSendResult =
	| { status: "accepted"; id: string; to: AgentAddress; hostId?: string; outcome?: WithdrawOutcome }
	| { status: "refused"; id: string | null; to: string; hostId?: string; reason: string }
	| { status: "pending"; id: string; to: AgentAddress; hostId?: string; reason: string };

/**
 * What a withdraw came to. `withdrawn`: the receiver's model had not read the mail and never will. `delivered`: it
 * already had it, and nothing changed there. `pending`: the receiver's host has not answered yet.
 */
export type MailWithdrawResult =
	| { status: WithdrawOutcome; mailId: string; to: SessionAddress; hostId?: string }
	| { status: "pending"; mailId: string; to: SessionAddress; hostId?: string; reason: string }
	| { status: "refused"; mailId: string; to: SessionAddress | null; hostId?: string; reason: string };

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
	/** Latest status note when reported, or absent before a status note is set on assigned views. */
	note?: string;
	/** Original assignment brief from `task.assign`. */
	assignmentNote?: string;
	acceptance?: string;
	role?: string;
	updatedAt: string;
}

/** Result of discovering allowed sessions on one registered fleet host (`list` with `to: "@<hostId>"`). */
export type RemoteListResult =
	| { ok: true; hostId: string; sessions: RemoteSessionCard[] }
	| { ok: false; hostId: string; reason: string };

/** Result of fetching or watching a remote direct child's task/tool view (`status` with remote `to`). */
export type RemoteWatchResult =
	| { ok: true; hostId: string; target: SessionAddress; view: SessionView; stale?: boolean; endCode?: string }
	| { ok: false; hostId?: string; target: string; reason: string };

/** The comms operations one session offers its model, whatever surface it runs on. */
export interface AgentCommsOps {
	/**
	 * The creation tree around this session (its ancestors, every live local session, and the children it recorded),
	 * synchronous for existing callers. Does not initiate SSH.
	 */
	list(): AgentListing[];
	/** `to` is an address (`session:<id>` or `session:<id>@<hostId>`), a local prefix/name, or `"creator"`. */
	send(input: { to: string; text: string; urgent?: boolean }): Promise<MailSendResult>;
	assign(input: AssignInput): Promise<MailSendResult>;
	/** Answer an envelope this session received, by its id. */
	reply(input: { inReplyTo: string; text: string; urgent?: boolean }): Promise<MailSendResult>;
	/** Take back a message or reply this session sent, by its mail id, while its receiver's model has not read it. */
	withdraw(input: { mailId: string }): Promise<MailWithdrawResult>;
	/**
	 * As the assignee: report a held task's state. The receipt goes to its `reportTo` when `notifyOn` names that state.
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
