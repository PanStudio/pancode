// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The agent-facing comms operations and the ownership relation they admit by (envelope and address in
 * `src/lib/mailbox/envelope.ts`).
 *
 * Ownership. A session's graph is its creator, the sessions it created, the workers it dispatched, and the sessions
 * the operator adopted into its team. `createdBy` is recorded by both halves in their own ledgers: the creator stages
 * a launch (`prepareSessionLaunch`) before it starts a child PanCode and passes `PANCODE_MAIL_LAUNCH` to it; the child
 * claims the launch once at boot and records its creator; the creator resolves the launch to the child's session from
 * that claim. A dispatched worker's creator is its run's dispatching session, which dispatch already records. Every
 * other live session on this machine is visible and unreachable until the operator adopts it.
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

/** How an agent relates to the session asking. Only `foreign` is unreachable. */
export type AgentRelation = "creator" | "child" | "team" | "worker" | "foreign";

export interface AgentListing {
	address: AgentAddress;
	relation: AgentRelation;
	/** False for a foreign session: listed, never sent to. */
	reachable: boolean;
	/** Thread title or session name, for addressing by name. */
	name?: string;
	cwd?: string;
	/** `ended` for an owned session that is not running. */
	state?: "idle" | "working" | "awaiting-approval" | "awaiting-answer" | "ended";
	surface?: "tui" | "run" | "acp" | "worker";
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
	/** Owned and visible agents; foreign ones are listed with `reachable: false`. */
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
