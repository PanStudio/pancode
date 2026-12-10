// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The agent-facing comms operations and the ownership relation they admit by (envelope and address in
 * `src/lib/mailbox/envelope.ts`).
 *
 * Ownership. Sessions form a creation tree. `createdBy` is recorded by both halves in their own ledgers: the creator
 * stages a launch (`prepareSessionLaunch`) before it starts a child PanCode and passes `PANCODE_MAIL_LAUNCH` to it; the
 * child claims the launch once at boot and records its creator and that creator's lineage; the creator resolves the
 * launch to the child's session from that claim. Every live session's heartbeat carries its `createdBy`, so any
 * session can lay out the whole tree. Reach runs down it (`mail-reach.ts`): an ancestor reaches every descendant, a
 * descendant only its direct creator. A dispatched worker's creator is its run's dispatching session, which dispatch
 * already records. Every other live session on this machine is visible and unreachable.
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
} from "../../lib/mailbox/envelope.js";

/**
 * How an agent relates to the session asking: its creator and the creator's ancestors above it, the sessions it
 * created and theirs below it, a worker it dispatched, or `foreign` (anything else on this machine).
 */
export type AgentRelation = "creator" | "ancestor" | "child" | "descendant" | "team" | "worker" | "foreign";

export interface AgentListing {
	address: AgentAddress;
	relation: AgentRelation;
	/**
	 * Whether this session may message it or assign it a task: false for a foreign session (see only) and for an
	 * ancestor above the creator, which takes only the receipts and answers it asked for.
	 */
	reachable: boolean;
	/** Its creator, which places it in the tree; absent for a session the operator started. */
	createdBy?: SessionAddress;
	/** Thread title or session name, for addressing by name. */
	name?: string;
	cwd?: string;
	/** `ended` for an owned session that is not running. */
	state?: "idle" | "working" | "awaiting-approval" | "awaiting-answer" | "ended";
	surface?: "tui" | "run" | "acp" | "worker";
	/** The task this session assigned it most recently, at the state its receipts last reported. */
	task?: { id: string; state: MailTaskState };
}

/**
 * What a send came to. `accepted` and `refused` are the receiver's answer from its receipt (or the sender's own
 * pre-check, which refuses with no envelope id). `pending` means the envelope is in the receiver's mailbox and its
 * host has not answered yet; it will be admitted or refused there, never lost.
 */
export type MailSendResult =
	| { status: "accepted"; id: string; to: AgentAddress }
	| { status: "refused"; id: string | null; to: string; reason: string }
	| { status: "pending"; id: string; to: AgentAddress; reason: string };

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
