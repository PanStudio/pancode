// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * One session's mail host: it listens on the session's mailbox, admits what arrives by the session's ownership
 * graph, records its half of every envelope in the session's own agent ledger, keeps the tasks it holds (start gate,
 * deadline, receipts), and offers the model's comms operations. The delivery seam in session-control hands what it
 * admits to the model; nothing here starts a turn or touches a terminal.
 *
 * Task control admission is strictly one hop (`mail-reach.ts`), from this session's own ledger: its direct creator
 * (boss) and the children it created. Live sessions in the same trusted canonical workspace may exchange messages and
 * replies as workspace peers, while `assign`, task receipts, `close`, and foreground command interrupt stay strictly
 * one hop. Heartbeat `createdBy` is read-only metadata for listing the full tree, surfacing orphans and naming the
 * owner in refusal reasons; it never grants authority. Only host-side operator rail messages (`operatorSend`) cross
 * workspace and hop boundaries.
 *
 * A task receipt wakes the assigner only on an outcome (blocked, done, failed, timeout); `claimed` is recorded and
 * shown in `list` and `tasks`, never handed to the model. Receipts go only to the assigner.
 *
 * A receipt for its assigner and a reply are answers a busy session is waiting on, so they are delivered urgent, as
 * mail its sender marked urgent is. Other mail waits for the turn boundary, and `inbox` asks the seam for it sooner.
 *
 * A `withdraw` is settled between the two hosts and never reaches a model. The receiver decides it at admission: it
 * asks the seam for the named mail, which the seam gives up only while its model has not read it, and answers through
 * the receipt's `outcome`. Only a message or reply the same sender sent here can be withdrawn; a task cannot.
 */
import { randomUUID } from "node:crypto";
import { UNTRUSTED_CONTENT_BANNER } from "../../core/untrusted-content.js";
import {
	type LiveSessionView,
	listLiveSessions,
	ownerOnThisHost,
	setSessionLiveCreator,
} from "../../lib/heartbeat/heartbeat.js";
import {
	addressedSession,
	type Envelope,
	type EnvelopeDraft,
	isSessionAddress,
	type LaunchRecord,
	parseEnvelope,
	type SessionAddress,
	sessionAddress,
	TASK_RECEIPT_STATES,
	TASK_TERMINAL_STATES,
	type TaskReceiptState,
	type WithdrawOutcome,
} from "../../lib/mailbox/envelope.js";
import {
	awaitReceipt,
	claimLaunch,
	forgetLaunch,
	launchedSession,
	mailboxRoot,
	mailRoute,
	newLaunchToken,
	type OpenMailbox,
	openMailbox,
	postEnvelope,
	readReceipt,
	routedOutbox,
	stageLaunch,
	sweepMailboxes,
} from "../../lib/mailbox/store.js";
import { normalizeLedgerId } from "./contests.js";
import type { AgentLedger } from "./ledger.js";
import {
	type AssignedTask,
	applyMailLine,
	foldMail,
	type HeldTask,
	type MailLine,
	type MailRecord,
	type MailState,
	type ReadableMail,
	taskKey,
} from "./mail-lines.js";
import type {
	ActiveToolSnapshot,
	AgentCommsOps,
	AgentListing,
	AgentRelation,
	AssignInput,
	LaunchFirst,
	MailSendResult,
	MailTaskState,
	MailTaskView,
	MailWithdrawResult,
	SessionLaunch,
} from "./mail-ops.js";
import { type CreationTree, invertKin, kinOf, type ReachOp, reachRefusal } from "./mail-reach.js";
import { closeMailRelays, type RelayEndpoint, resumeMailRelays, stageHostLaunch } from "./mail-relay.js";
import {
	type ActiveToolSidecarWriter,
	createActiveToolSidecarWriter,
	readActiveToolSidecar,
} from "./mail-tool-activity.js";
import { readAgentLedgerFiles } from "./store.js";
import { workspaceKeyOf } from "./workspace.js";
import { heldLedger, hostLedger, releaseHostLedger } from "./writer-registry.js";

/** How long a send waits for the receiver's admission before it reports the envelope as pending. */
const RECEIPT_WAIT_MS = 3000;
/** Poll interval while watching a pending envelope's receipt in the background. */
const LATE_RECEIPT_POLL_MS = 2000;
/** setTimeout's ceiling; a later deadline is re-armed when this fires. */
const TIMER_MAX_MS = 2_147_000_000;
/** Receipt states recorded and shown but never handed to the model: they start no turn (maintainer, 2026-12-10). */
const SILENT_RECEIPTS: ReadonlySet<string> = new Set<TaskReceiptState>(["claimed"]);
/** How much of a message's text names it in the waiting-mail notice. */
const LABEL_SUBJECT_CHARS = 60;
const LAUNCH_TOKEN = /^[0-9a-f]{32}$/u;

/** One admitted envelope for the model, rendered under the untrusted-content banner with its sender's address. */
export interface MailDelivery {
	/** The envelope id, or a host notice's own id. */
	id: string;
	text: string;
	/** Who sent it, in words for the transcript. */
	origin: string;
	urgent: boolean;
	/**
	 * Host-derived authority to stop a foreground `bash` or `run_script` command: set only for explicit
	 * `urgent: true` messages/replies from this session's ledger-recorded direct creator or the operator rail.
	 */
	interruptCommand?: true;
	/** The held task this delivery starts, `assigner\ntaskId`. */
	task?: string;
	/** What the mail is about, for the session title: a task's title or a message's text. A receipt or notice has none. */
	subject?: string;
	/** Its kind, sender and task id or subject in a few words, for the waiting-mail notice. A host notice has none. */
	label?: string;
}

export interface MailHost extends AgentCommsOps {
	readonly sessionId: string;
	/** This session's direct creator (boss), as its own ledger records it; null when the operator started it. */
	creator(): SessionAddress | null;
	/** Operator-initiated message from the rail; crosses hops because the operator acts directly, never the model. */
	operatorSend(input: { to: string; text: string; urgent?: boolean }): Promise<MailSendResult>;
	/** Whether a held task can still be started (not settled, not timed out). */
	taskOpen(task: string): boolean;
	/** The seam handed this task to the model. */
	claimed(task: string): void;
	/** Record a launch this session staged, so the child that claims it is recognised as created here. */
	noteLaunch(line: Extract<MailRecord, { kind: "launch" }>): Promise<void>;
	/** The turn or run that carried a task ended and the model never reported it. */
	settled(task: string, outcome: "done" | "failed", note: string): void;
	/** The mail waiting for this session's turn boundary, taken from the seam: each is handed over once, here. */
	inbox(): MailDelivery[];
	/** The session that claimed a launch this session staged, once recorded here; null after `timeoutMs`. */
	childOf(token: string, timeoutMs: number, signal?: AbortSignal): Promise<SessionAddress | null>;
	/** Publish this session's reduced active-tool snapshot (or null when idle) to the mailbox sidecar. */
	setActiveTool?(snapshot: ActiveToolSnapshot | null): void;
	close(): Promise<void>;
}

interface MailHostOptions {
	sessionId: string;
	deliver(delivery: MailDelivery): void;
	/**
	 * A held task's deadline passed while the session was working on it (`task` is `assigner\ntaskId`). Stop that
	 * work through the session's own turn-cancel path, the one Esc takes, then hand the model `notice`; answer what was
	 * stopped, and what could not be, in one clause for the timeout receipt. Without it the host only sends the receipt.
	 */
	interruptTask?(task: string, notice: string): Promise<string>;
	/**
	 * Take every delivery the seam still holds for the turn boundary and count it delivered, so the model can read it
	 * mid-turn. Without it the inbox is always empty.
	 */
	takeWaiting?(): MailDelivery[];
	/**
	 * Its sender took back the mail with this envelope id. Remove it if the model has not read it (`withdrawn`); a mail
	 * the seam no longer holds as unread is `delivered` and stays so. Without it every withdraw comes too late.
	 */
	withdraw?(mailId: string): WithdrawOutcome;
	/**
	 * True when this process created the session. Only such a session claims the launch it was started under: a
	 * launch token handed to a process that resumes an existing session must not make its sender that session's
	 * creator.
	 */
	fresh?: boolean;
	/** Mailbox wake sources; every one is on by default. */
	wake?: { nudge?: boolean; watch?: boolean; pollMs?: number };
	/** Working directory of this session, used for canonical workspace matching on peer mail and ledger stamping. */
	cwd?: string;
	/** Test roots. */
	root?: { mailbox?: string; ledger?: string };
}

const hosts = new Map<string, MailHost>();
const openingHosts = new Map<string, Promise<MailHost>>();
const closingHosts = new Map<string, Promise<void>>();
const hostMailRoots = new WeakMap<MailHost, string>();
let swept = false;

/** The mail host this process runs for a session, if any. */
export function mailHost(sessionId: string): MailHost | undefined {
	return hosts.get(sessionId);
}

const shortId = (address: string): string => address.slice(0, "session:".length + 8);

const RENDER_KIND: Record<Envelope["kind"], string> = {
	message: "message",
	reply: "reply",
	"task.assign": "task",
	"task.status": "task receipt",
	withdraw: "withdrawal",
};

/** JSON keeps a field's own newlines and markup inside its line, so mail text cannot close the block. */
const quoted = (text: string): string => JSON.stringify(text).replaceAll("</", "<\\/");

/** A message's text as one short line. */
function brief(text: string): string {
	const line = text.replace(/\s+/g, " ").trim();
	return line.length <= LABEL_SUBJECT_CHARS ? line : `${line.slice(0, LABEL_SUBJECT_CHARS - 3)}...`;
}

function renderMail(envelope: ReadableMail, name: string | undefined, me: SessionAddress): string {
	const from = `${envelope.from}${name === undefined ? "" : ` (${quoted(name)})`}`;
	const header =
		envelope.operator === true
			? `[PanCode mail ${envelope.id}] operator message via ${from}`
			: `[PanCode mail ${envelope.id}] ${RENDER_KIND[envelope.kind]} from ${from}`;
	const lines = [header, UNTRUSTED_CONTENT_BANNER, "<mail>"];
	const after: string[] = [];
	switch (envelope.kind) {
		case "message":
			lines.push(`text: ${quoted(envelope.body.text)}`);
			if (envelope.operator !== true)
				after.push(
					`If it needs an answer: gateway(op="call", capability="agents", args={action:"reply", inReplyTo:"${envelope.id}", text:"..."}).`,
				);
			break;
		case "reply":
			lines.push(`in reply to: ${envelope.inReplyTo ?? "?"}`, `text: ${quoted(envelope.body.text)}`);
			break;
		case "task.assign": {
			const task = envelope.body;
			lines.push(`task: ${task.taskId}`, `title: ${quoted(task.title)}`, `note: ${quoted(task.note)}`);
			if (task.acceptance !== undefined) lines.push(`acceptance: ${quoted(task.acceptance)}`);
			if (task.role !== undefined) lines.push(`role: ${task.role}`);
			if (task.dependsOn.length > 0) lines.push(`started after: ${task.dependsOn.join(", ")} (done)`);
			if (task.deadlineAt !== undefined) lines.push(`deadline: ${task.deadlineAt}`);
			if (task.timeoutMs !== undefined) lines.push(`timeout: ${Math.round(task.timeoutMs / 1000)} s from receipt`);
			after.push(
				`${envelope.from} assigned this task to ${me}. Do it only as far as it fits what your operator wants of this session.`,
			);
			if (task.role !== undefined) after.push(`Dispatch a ${task.role} worker for it and report from its result.`);
			after.push(
				`Report it: gateway(op="call", capability="agents", args={action:"status", taskId:"${task.taskId}", state:"done" or "blocked" or "failed", note:"..."}).`,
			);
			break;
		}
		case "task.status": {
			const status = envelope.body;
			if (status.assigner !== me) lines.push(`assigner: ${status.assigner}`);
			lines.push(`task: ${status.taskId}`, `state: ${status.state}`);
			if (status.note !== undefined) lines.push(`note: ${quoted(status.note)}`);
			break;
		}
	}
	lines.push("</mail>", ...after);
	return lines.join("\n");
}

/** Host-derived foreground command-stop authority: explicit urgent mail from ledger creator or operator rail only. */
function grantsCommandInterrupt(envelope: ReadableMail, creator: SessionAddress | null): boolean {
	if ((envelope.kind !== "message" && envelope.kind !== "reply") || envelope.urgent !== true) return false;
	return envelope.from === creator || (envelope.kind === "message" && envelope.operator === true);
}

/** An admitted envelope as the seam hands it to the model; `task` is the held task it starts. */
function deliveryOf(
	envelope: ReadableMail,
	name: string | undefined,
	me: SessionAddress,
	creator: SessionAddress | null,
	task?: string,
): MailDelivery {
	const who = `${shortId(envelope.from)}${name === undefined ? "" : ` (${name})`}`;
	const label =
		envelope.kind === "task.assign" || envelope.kind === "task.status"
			? `${RENDER_KIND[envelope.kind]} ${envelope.body.taskId} from ${who}`
			: `${envelope.operator === true ? "operator message via" : `${RENDER_KIND[envelope.kind]} from`} ${who}: ${quoted(brief(envelope.body.text))}`;
	const interruptCommand = grantsCommandInterrupt(envelope, creator);
	return {
		id: envelope.id,
		text: renderMail(envelope, name, me),
		origin: `mail from ${who}`,
		// A receipt and a reply answer something this session started: it reads them at its next steering slot, not
		// when a long turn ends. `claimed` never gets here.
		urgent:
			envelope.urgent === true ||
			envelope.kind === "reply" ||
			(envelope.kind === "task.status" && envelope.body.assigner === me),
		...(interruptCommand ? { interruptCommand: true as const } : {}),
		label,
		...(task === undefined ? {} : { task }),
		...(envelope.kind === "task.assign"
			? { subject: envelope.body.title }
			: envelope.kind === "task.status"
				? {}
				: { subject: envelope.body.text }),
	};
}
function heldView(task: HeldTask, me: SessionAddress): MailTaskView {
	return {
		assigner: task.assigner,
		assignee: me,
		taskId: task.taskId,
		title: task.def.title,
		state: task.state,
		dependsOn: [...task.def.dependsOn],
		...(task.deadline !== undefined ? { deadlineAt: new Date(task.deadline).toISOString() } : {}),
		...(task.note !== undefined ? { note: task.note } : {}),
		updatedAt: task.updatedAt,
	};
}

/** An assigned task's state as the assigner reads it: not yet answered is waiting, a refused one failed. */
function assignedState(task: AssignedTask): MailTaskState {
	return task.state === "sent" ? "waiting" : task.state === "refused" ? "failed" : task.state;
}

/** What an envelope does to its receiver; a `task.status` from the task's own assigner is that assigner's notice. */
function reachOp(kind: Envelope["kind"], body: Envelope["body"], sender: SessionAddress): ReachOp {
	if (kind === "message" || kind === "reply") return kind;
	// Only a message or a reply is withdrawn, and the two reach alike: a withdraw goes wherever its mail could.
	if (kind === "withdraw") return "message";
	if (kind === "task.assign") return "assign";
	return (body as Extract<Envelope, { kind: "task.status" }>["body"]).assigner === sender ? "assign" : "receipt";
}

function relationOf(tree: CreationTree, address: SessionAddress): AgentRelation {
	const kin = kinOf(tree, address);
	if (kin === "peer") return "team";
	return kin === "unrelated" ? "foreign" : kin;
}

/**
 * A session's view of the creation tree over its mail state: its direct creator and children from its own ledger, and
 * the live sessions on this machine with the `createdBy` and `cwd` their heartbeats carry.
 */
function createMailTree(me: SessionAddress, sessionId: string, state: MailState, cwd?: string) {
	const allLive = (): LiveSessionView[] =>
		listLiveSessions().sessions.filter(
			(view) => !view.stale && ownerOnThisHost(view) !== "gone" && isSessionAddress(`session:${view.record.id}`),
		);
	const live = (): LiveSessionView[] => allLive().filter((view) => `session:${view.record.id}` !== me);

	/**
	 * This session's view of the creation tree. `children` adds launches claimed but not yet recorded; `views` reuses
	 * a listing already read. Live heartbeats are read lazily, only when looking up another session's creator or
	 * workspace.
	 */
	const treeOf = (children?: ReadonlySet<SessionAddress>, views?: readonly LiveSessionView[]): CreationTree => {
		let cachedAll: readonly LiveSessionView[] | null = null;
		const resolveAll = (): readonly LiveSessionView[] => {
			cachedAll ??= allLive();
			return cachedAll;
		};
		let beats: Map<SessionAddress, SessionAddress> | null = null;
		const heartbeatCreator = (address: SessionAddress): SessionAddress | null => {
			beats ??= new Map(
				(views ?? resolveAll()).flatMap((view): Array<[SessionAddress, SessionAddress]> => {
					const by = view.record.createdBy;
					return by !== undefined && isSessionAddress(by) ? [[sessionAddress(view.record.id), by]] : [];
				}),
			);
			return beats.get(address) ?? null;
		};
		let peerCwds: Map<SessionAddress, string> | null = null;
		const peerCwdOf = (address: SessionAddress): string | undefined => {
			peerCwds ??= new Map((views ?? resolveAll()).map((view) => [sessionAddress(view.record.id), view.record.cwd]));
			return peerCwds.get(address);
		};
		let cachedMine: string | null | undefined;
		const myWorkspace = (): string | null => {
			if (cachedMine !== undefined) return cachedMine;
			const selfCwd = cwd ?? (views ?? resolveAll()).find((view) => view.record.id === sessionId)?.record.cwd;
			cachedMine = workspaceKeyOf(selfCwd);
			return cachedMine;
		};
		return {
			self: me,
			creator: state.creator,
			creatorOf(address) {
				if (address === me) return state.creator;
				if (state.children.has(address) || children?.has(address) === true) return me;
				const by = heartbeatCreator(address);
				// Only this session's own ledger makes a session its child; a heartbeat claiming so is not followed.
				return by === me ? null : by;
			},
			sameWorkspace(address) {
				if (address === me) return false;
				const mine = myWorkspace();
				if (mine === null) return false;
				const peer = workspaceKeyOf(peerCwdOf(address));
				return peer !== null && peer === mine;
			},
		};
	};

	/** Why this session may not send `op` to `to`. */
	const sendRefusal = (tree: CreationTree, to: SessionAddress, op: ReachOp): string | null =>
		reachRefusal(me, to, kinOf(tree, to), op, tree.creatorOf(to), state.creator);
	return { allLive, live, treeOf, sendRefusal };
}

/**
 * Stage a launch before starting a child PanCode (a Panos tab, a headless run): pass `env` to the child. The child
 * claims it at boot and records this session as its creator; this session records the child when it sees the claim.
 * `first` is the child's first mail from this session, such as its first task. Call it in the process that runs the
 * creator session, whose mail host is open.
 */
export async function prepareSessionLaunch(
	creatorSessionId: string,
	first?: LaunchFirst,
	/** Where the record is staged when the child starts on another machine; this machine's `.launch/` otherwise. */
	stage?: (record: LaunchRecord, mailRoot: string) => Promise<void>,
	/** A pre-minted launch token (32 lowercase hex), used when admission already baked it into the launch command. */
	presetToken?: string,
): Promise<SessionLaunch> {
	const createdBy = sessionAddress(creatorSessionId);
	// Only the process that runs the creator's session writes its ledger; another would fence that writer.
	const host = hosts.get(creatorSessionId);
	if (host === undefined) throw new Error(`agent mail is not running for session ${creatorSessionId} in this process`);
	if (presetToken !== undefined && !LAUNCH_TOKEN.test(presetToken))
		throw new Error("launch token must be 32 lowercase hex characters");
	const token = presetToken ?? newLaunchToken();
	const staged = first === undefined ? undefined : { ...first, id: randomUUID(), createdAt: new Date().toISOString() };
	const record: LaunchRecord = {
		v: 1,
		token,
		createdBy,
		createdAt: new Date().toISOString(),
		...(staged === undefined ? {} : { first: staged }),
	};
	if (staged !== undefined && !parseEnvelope({ ...staged, v: 1, from: createdBy, to: createdBy }).ok)
		throw new Error("the launch's first mail is not a valid envelope");
	await host.noteLaunch({ kind: "launch", token, ...(staged === undefined ? {} : { first: staged }) });
	if (stage === undefined) stageLaunch(record, hostMailRoots.get(host));
	else await stage(record, hostMailRoots.get(host) ?? mailboxRoot());
	return { token, env: { PANCODE_MAIL_LAUNCH: token } };
}

/**
 * `prepareSessionLaunch` for a child that starts on a fleet host: the same record, noted in the creator's ledger the
 * same way, staged in that host's `.launch/` through the creator's mail relay. Rejects when the host does not take it.
 */
export function prepareHostSessionLaunch(
	creatorSessionId: string,
	endpoint: RelayEndpoint,
	first?: LaunchFirst,
	presetToken?: string,
): Promise<SessionLaunch> {
	return prepareSessionLaunch(
		creatorSessionId,
		first,
		(record, mailRoot) => stageHostLaunch(creatorSessionId, endpoint, record, mailRoot),
		presetToken,
	);
}

/**
 * The child that claimed a launch `prepareSessionLaunch` staged, once the creator's host records it, so a launcher
 * can name the new session instead of leaving its model to find it in a list it may read before the claim.
 */
export async function launchedChild(
	creatorSessionId: string,
	token: string,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<SessionAddress | null> {
	return (await hosts.get(creatorSessionId)?.childOf(token, timeoutMs, signal)) ?? null;
}

/** Pure admission check for one incoming envelope against this session's ledger state and creation tree. */
function admitRefusal(envelope: Envelope, me: SessionAddress, state: MailState, tree: CreationTree): string | null {
	let refusal: string | null = null;
	if (envelope.to !== me) refusal = `addressed to ${envelope.to}, not ${me}`;
	else if (envelope.from === me) refusal = "a session does not take mail from itself";
	else if (envelope.kind === "message" && envelope.operator === true) refusal = null;
	else
		refusal = reachRefusal(
			envelope.from,
			me,
			invertKin(kinOf(tree, envelope.from)),
			reachOp(envelope.kind, envelope.body, envelope.from),
			tree.creatorOf(me),
			tree.creatorOf(envelope.from),
		);
	if (refusal === null && envelope.kind === "task.assign") {
		const reportTo = envelope.body.reportTo as SessionAddress;
		if (state.held.has(taskKey(envelope.from, envelope.body.taskId)))
			refusal = `task ${envelope.body.taskId} from ${envelope.from} is already held here; assign a new task id`;
		else if (reportTo === me) refusal = "task.assign reportTo cannot name the assignee itself";
		else if (reportTo !== envelope.from)
			refusal = `task.assign reportTo ${reportTo} must name the assigner ${envelope.from}; receipts go only to the assigner (one hop only)`;
	} else if (refusal === null && envelope.kind === "task.status") {
		const { assigner, taskId, state: reported } = envelope.body;
		if (assigner === me) {
			const mine = state.assigned.get(taskId);
			if (mine === undefined) refusal = `${me} did not assign task ${taskId}`;
			else if (mine.to !== envelope.from) refusal = `task ${taskId} was assigned to ${mine.to}, not ${envelope.from}`;
			else if (TASK_TERMINAL_STATES.has(mine.state)) refusal = `task ${taskId} is already ${mine.state}`;
		} else if (assigner === envelope.from) {
			if (!TASK_TERMINAL_STATES.has(reported)) refusal = "only terminal task states settle a dependency";
		} else {
			refusal = `task ${taskId} receipts go only to the assigner ${assigner}, not ${me}`;
		}
	} else if (refusal === null && envelope.kind === "withdraw") {
		const { mailId } = envelope.body;
		const target = state.received.get(mailId);
		// Mail from anyone else is answered as unknown: a sender learns nothing about what others sent here.
		if (target === undefined || target.from !== envelope.from)
			refusal = `${me} accepted no mail ${mailId} from ${envelope.from}; there is nothing to withdraw`;
		else if (target.kind !== "message" && target.kind !== "reply")
			refusal = `mail ${mailId} is a ${RENDER_KIND[target.kind]}; only a message or a reply can be withdrawn`;
		else if (target.operator === true)
			refusal = `mail ${mailId} is the operator's message; an agent does not withdraw it`;
	}
	return refusal;
}

/** Open the mail host for a session this process owns. The ledger's mail lines rebuild its graph and tasks. */
export async function openMailHost(options: MailHostOptions): Promise<MailHost> {
	const existing = hosts.get(options.sessionId);
	if (existing !== undefined) return existing;
	const pending = openingHosts.get(options.sessionId);
	if (pending !== undefined) return pending;
	const run = (closingHosts.get(options.sessionId)?.catch(() => undefined) ?? Promise.resolve())
		.then(() => openMailHostNow(options))
		.finally(() => {
			if (openingHosts.get(options.sessionId) === run) openingHosts.delete(options.sessionId);
		});
	openingHosts.set(options.sessionId, run);
	return run;
}

async function openMailHostNow(options: MailHostOptions): Promise<MailHost> {
	const existing = hosts.get(options.sessionId);
	if (existing !== undefined) return existing;
	const me = sessionAddress(options.sessionId);
	const ledgerId = normalizeLedgerId(options.sessionId);
	const mailRoot = options.root?.mailbox ?? mailboxRoot();
	const writer = (): Promise<AgentLedger> => hostLedger(ledgerId, options.root?.ledger, options.cwd);
	// Read, not opened: a session that never sends or receives mail never takes its ledger's writer.
	const initialMail =
		heldLedger(ledgerId, options.root?.ledger)?.mail ?? readAgentLedgerFiles(ledgerId, options.root?.ledger).mail;
	const state: MailState = foldMail(initialMail);
	const recordedRefusals = new Set<string>(
		initialMail.flatMap((line) => (line.rec.kind === "refused" ? [line.rec.id] : [])),
	);
	const timers = new Map<string, NodeJS.Timeout>();
	/** Launchers waiting for the child that claims a launch, by token. */
	const launchWaiters = new Map<string, Set<(child: SessionAddress | null) => void>>();
	const cancelLaunchWaiters = (): void => {
		for (const waiters of [...launchWaiters.values()]) for (const resolve of [...waiters]) resolve(null);
	};
	let mailbox: OpenMailbox | null = null;
	let activeToolWriter: ActiveToolSidecarWriter | null = null;
	let bufferedActiveTool: ActiveToolSnapshot | null | undefined;
	let closing = false;
	let closed = false;
	let tail: Promise<unknown> = Promise.resolve();
	/** Every state change runs here, one at a time, so a wake, a send and a timer never interleave. */
	const serial = <T>(work: () => Promise<T> | T): Promise<T> => {
		const run = tail.then(work, work);
		tail = run.catch(() => undefined);
		return run;
	};

	const record = async (rec: MailRecord): Promise<void> => {
		const ledger = await writer();
		const line = ledger.recordMail(rec);
		applyMailLine(state, line);
		if (rec.kind === "refused") recordedRefusals.add(rec.id);
	};
	const recordRefusal = (id: string, reason: string): Promise<void> =>
		serial(async () => {
			if (closed || closing || recordedRefusals.has(id)) return;
			await record({ kind: "refused", id, reason: reason.slice(0, 400) });
		});
	const flushHeldLedger = async (): Promise<void> => {
		const held = heldLedger(ledgerId, options.root?.ledger);
		if (held !== undefined) await held.flush();
	};
	const receipts = createReceiptWatcher({
		sessionId: options.sessionId,
		mailRoot,
		pollMs: Math.min(LATE_RECEIPT_POLL_MS, Math.max(50, options.wake?.pollMs ?? LATE_RECEIPT_POLL_MS)),
		isClosed: () => closed || closing,
		recordRefusal,
		flushLedger: () => serial(() => (closed || closing ? undefined : flushHeldLedger())),
	});

	const { allLive, live, treeOf, sendRefusal } = createMailTree(me, options.sessionId, state, options.cwd);

	const nameOf = (address: SessionAddress): string | undefined =>
		live().find((view) => view.record.id === addressedSession(address))?.record.name;

	const peekClaimedLaunches = () => readClaimedLaunches(state.launches, options.sessionId, mailRoot);

	const forwardSettledDeps = (to: SessionAddress, dependsOn: readonly string[]): void => {
		for (const dep of dependsOn) {
			const prev = state.assigned.get(dep);
			if (prev === undefined || prev.to === to || !TASK_TERMINAL_STATES.has(prev.state)) continue;
			const sent = post({
				to,
				kind: "task.status",
				body: { assigner: me, taskId: dep, state: prev.state as TaskReceiptState },
			});
			void sent.catch(() => undefined);
		}
	};

	/**
	 * A child that claimed one of this session's launches is recorded as created by it, and the first mail the launch
	 * carried as sent to it, so a task it held is this session's to track and to depend on.
	 */
	const resolveLaunches = async (): Promise<void> => {
		for (const [token, first] of [...state.launches]) {
			const child = launchedSession(token, mailRoot);
			if (child === null || child === options.sessionId) continue;
			const to = sessionAddress(child);
			await record({ kind: "child", child: to, token });
			try {
				const sent = first === null ? null : parseEnvelope({ ...first, v: 1, from: me, to });
				if (sent?.ok === true) {
					await record({ kind: "out", env: sent.value });
					if (sent.value.kind === "task.assign") forwardSettledDeps(to, sent.value.body.dependsOn);
				}
				forgetLaunch(token, mailRoot);
			} finally {
				for (const resolve of [...(launchWaiters.get(token) ?? [])]) resolve(to);
			}
		}
	};

	const deliver = (envelope: ReadableMail, task?: string): void =>
		options.deliver(deliveryOf(envelope, nameOf(envelope.from), me, state.creator, task));

	const post: MailCore["post"] = (draftOrBuild) =>
		postMail(
			{ me, mailRoot, serial, record, writer, treeOf, sendRefusal, recordRefusal, watchReceipt: receipts.watch },
			draftOrBuild,
		);

	/**
	 * Move a held task and send its receipt when the assigner asked for that state. The send is handed back, never
	 * awaited here: it queues behind the work that called this, so awaiting it inside that work would deadlock.
	 */
	const move = async (
		task: HeldTask,
		next: MailTaskState,
		note?: string,
	): Promise<{ sent: Promise<MailSendResult> } | null> => {
		const trimmed = note?.slice(0, 2000);
		await record({
			kind: "task",
			assigner: task.assigner,
			taskId: task.taskId,
			state: next,
			...(trimmed === undefined || trimmed.length === 0 ? {} : { note: trimmed }),
		});
		const key = taskKey(task.assigner, task.taskId);
		if (TASK_TERMINAL_STATES.has(next)) {
			clearTimeout(timers.get(key));
			timers.delete(key);
		}
		if (
			!(TASK_RECEIPT_STATES as readonly string[]).includes(next) ||
			!task.def.notifyOn.includes(next as TaskReceiptState)
		)
			return null;
		const draft: EnvelopeDraft = {
			to: task.def.reportTo as SessionAddress,
			kind: "task.status",
			body: {
				assigner: task.assigner,
				taskId: task.taskId,
				state: next as TaskReceiptState,
				...(trimmed === undefined || trimmed.length === 0 ? {} : { note: trimmed }),
			},
		};
		const sent = post(draft);
		void sent.catch(() => undefined);
		return { sent };
	};

	const armDeadline = (task: HeldTask): void => {
		const key = taskKey(task.assigner, task.taskId);
		if (task.deadline === undefined || TASK_TERMINAL_STATES.has(task.state) || timers.has(key)) return;
		const wait = Math.max(0, Math.min(task.deadline - Date.now(), TIMER_MAX_MS));
		const timer = setTimeout(() => {
			timers.delete(key);
			void serial(async () => {
				const current = state.held.get(key);
				if (current === undefined || closed || TASK_TERMINAL_STATES.has(current.state)) return;
				if (current.deadline !== undefined && current.deadline > Date.now()) return armDeadline(current);
				const deadline = new Date(current.deadline ?? Date.now()).toISOString();
				let stopped: string | null = null;
				if (
					(current.state === "ready" || current.state === "claimed" || current.state === "blocked") &&
					options.interruptTask !== undefined
				) {
					const notice = `[PanCode mail host] Task ${current.taskId} from ${current.assigner} reached its deadline (${deadline}). PanCode stopped the turn working on it and sent its assigner a timeout receipt; do not resume the task.`;
					try {
						stopped = await options.interruptTask(key, notice);
					} catch (error) {
						stopped = `the assignee could not stop its work: ${error instanceof Error ? error.message : String(error)}`;
					}
				}
				await move(current, "timeout", `deadline ${deadline} passed${stopped === null ? "" : `; ${stopped}`}`);
			});
		}, wait);
		timer.unref();
		timers.set(key, timer);
	};

	/** Start what the gate now allows; fail what a failed dependency can never allow; time out expired tasks first. */
	const openGates = async (): Promise<void> => {
		const now = Date.now();
		for (const task of state.held.values()) {
			if (task.state !== "waiting") continue;
			if (task.deadline !== undefined && task.deadline <= now) {
				await move(task, "timeout", `deadline ${new Date(task.deadline).toISOString()} passed`);
				continue;
			}
			let blockedBy: string | null = null;
			let pending = false;
			for (const dep of task.def.dependsOn) {
				const key = taskKey(task.assigner, dep);
				const outcome = state.held.get(key)?.state ?? state.settledElsewhere.get(key);
				if (outcome === "done") continue;
				if (outcome === "failed" || outcome === "timeout") blockedBy = `dependency ${dep} ${outcome}`;
				pending = true;
			}
			if (blockedBy !== null) {
				await move(task, "failed", `${blockedBy}; the task never started`);
				continue;
			}
			if (pending) continue;
			await move(task, "ready");
			const envelope = state.received.get(task.envelope);
			if (envelope !== undefined) deliver(envelope, taskKey(task.assigner, task.taskId));
		}
	};

	/** Tell the holder of each task that depends on a settled one of this session's, unless it holds both. */
	const forwardSettled = async (taskId: string, settledBy: SessionAddress, outcome: TaskReceiptState): Promise<void> => {
		if (!TASK_TERMINAL_STATES.has(outcome)) return;
		const holders = new Set<SessionAddress>();
		for (const task of state.assigned.values()) {
			if (task.to === settledBy || !task.def.dependsOn.includes(taskId) || TASK_TERMINAL_STATES.has(task.state)) continue;
			holders.add(task.to);
		}
		for (const holder of holders) {
			const sent = post({ to: holder, kind: "task.status", body: { assigner: me, taskId, state: outcome } });
			void sent.catch(() => undefined);
		}
	};

	/**
	 * Admit one envelope by this session's own records; the receipt is the sender's answer. An admitted withdraw is
	 * carried out here, before that answer is written, so the answer says what became of the mail.
	 */
	const admit = async (
		value: unknown,
	): Promise<{ envelope: Envelope | null; refusal: string | null; added: boolean; outcome?: WithdrawOutcome }> => {
		const parsed = parseEnvelope(value);
		if (!parsed.ok)
			return { envelope: null, refusal: `malformed envelope: ${parsed.reason}`.slice(0, 400), added: false };
		const envelope = parsed.value;
		const prior = state.inDecisions.get(envelope.id);
		if (prior !== undefined) {
			// A withdraw decided before a crash is answered again from the ledger, not asked of the seam a second time.
			const decided: WithdrawOutcome | undefined =
				prior !== null || envelope.kind !== "withdraw"
					? undefined
					: state.withdrawn.has(envelope.body.mailId)
						? "withdrawn"
						: "delivered";
			return { envelope, refusal: prior, added: false, ...(decided === undefined ? {} : { outcome: decided }) };
		}
		const refusal = admitRefusal(envelope, me, state, treeOf());
		let outcome: WithdrawOutcome | undefined;
		if (refusal === null && envelope.kind === "withdraw") {
			const { mailId } = envelope.body;
			// A mail withdrawn once stays withdrawn: a repeat is told so instead of "delivered", which it never was.
			outcome = state.withdrawn.has(mailId) ? "withdrawn" : (options.withdraw?.(mailId) ?? "delivered");
		}
		await record({
			kind: "in",
			env: envelope,
			admit: refusal === null ? "accepted" : "refused",
			...(refusal === null ? {} : { reason: refusal }),
			...(outcome === undefined ? {} : { outcome }),
		});
		return { envelope, refusal, added: refusal === null, ...(outcome === undefined ? {} : { outcome }) };
	};

	/** What an admitted envelope sets going. */
	const after = async (envelope: Envelope): Promise<void> => {
		switch (envelope.kind) {
			case "message":
			case "reply":
				deliver(envelope);
				return;
			case "task.assign": {
				const task = state.held.get(taskKey(envelope.from, envelope.body.taskId));
				if (task !== undefined) armDeadline(task);
				return;
			}
			case "task.status": {
				const { assigner, taskId, state: reported } = envelope.body;
				if (assigner === me) {
					if (!SILENT_RECEIPTS.has(reported)) deliver(envelope);
					await forwardSettled(taskId, envelope.from, reported);
				}
				return;
			}
			case "withdraw":
				// Carried out at admission; nothing is handed to the model.
				return;
		}
	};

	const wakeNow = async (): Promise<void> => {
		if (closed || mailbox === null) return;
		await resolveLaunches();
		for (const claim of mailbox.take()) {
			const { envelope, refusal, added, outcome } = await admit(claim.value);
			if (envelope !== null) await (await writer()).flush();
			mailbox.answer({
				v: 1,
				id: claim.id,
				status: refusal === null ? "accepted" : "refused",
				...(refusal === null ? {} : { reason: refusal }),
				...(outcome === undefined ? {} : { outcome }),
				at: new Date().toISOString(),
			});
			if ((added || (claim.recovered && refusal === null)) && envelope !== null) await after(envelope);
			mailbox.release(claim.id);
		}
		await openGates();
	};
	const wake = (): void => {
		void serial(wakeNow).catch(() => undefined);
	};

	/** A launch this process was started under: the creator is recorded and its first mail admitted. */
	const claimOwnLaunch = async (): Promise<void> => {
		const token = process.env.PANCODE_MAIL_LAUNCH;
		if (token === undefined) return;
		// One claim per process: a later session here, and every process this one starts, is not that child.
		delete process.env.PANCODE_MAIL_LAUNCH;
		if (options.fresh !== true || state.creator !== null) return;
		const launch = claimLaunch(token, options.sessionId, mailRoot);
		if (launch === null || launch.createdBy === me) return;
		await record({ kind: "creator", by: launch.createdBy, token });
		if (launch.first === undefined) return;
		const admitted = await admit({ ...launch.first, v: 1, from: launch.createdBy, to: me });
		if (admitted.added && admitted.envelope !== null) await after(admitted.envelope);
	};

	const ops = createMailOps({
		me,
		mailRoot,
		state,
		routed: (address) => mailRoute(addressedSession(address), options.sessionId, mailRoot),
		allLive,
		live,
		treeOf,
		peekClaimedLaunches,
		serial,
		resolveLaunches,
		post,
		move,
		openGates,
		forwardSettledDeps,
	});
	const host: MailHost = {
		sessionId: options.sessionId,
		...ops.publicOps,
		creator: () => state.creator,
		operatorSend: ops.operatorSend,
		taskOpen(task) {
			const held = state.held.get(task);
			return held !== undefined && (held.state === "ready" || held.state === "claimed");
		},
		noteLaunch(line) {
			return serial(async () => {
				await record(line);
				await (await writer()).flush();
			});
		},
		claimed(task) {
			void serial(async () => {
				const held = state.held.get(task);
				if (held?.state === "ready") await move(held, "claimed");
			}).catch(() => undefined);
		},
		inbox: () => options.takeWaiting?.() ?? [],
		settled(task, outcome, note) {
			void serial(async () => {
				const held = state.held.get(task);
				if (held === undefined || (held.state !== "claimed" && held.state !== "ready")) return;
				await move(held, outcome, note);
				await openGates();
			}).catch(() => undefined);
		},
		childOf(token, timeoutMs, signal) {
			for (const [child, claimed] of state.children) if (claimed === token) return Promise.resolve(child);
			if (closed || closing || signal?.aborted === true || !state.launches.has(token)) return Promise.resolve(null);
			const waitMs = Number.isFinite(timeoutMs) ? Math.max(0, Math.min(Math.floor(timeoutMs), TIMER_MAX_MS)) : 0;
			return new Promise((resolve) => {
				const waiters = launchWaiters.get(token) ?? new Set();
				launchWaiters.set(token, waiters);
				let settled = false;
				const done = (child: SessionAddress | null): void => {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					signal?.removeEventListener("abort", onAbort);
					waiters.delete(done);
					if (waiters.size === 0) launchWaiters.delete(token);
					resolve(child);
				};
				const onAbort = (): void => done(null);
				const timer = setTimeout(() => done(null), waitMs);
				timer.unref();
				waiters.add(done);
				signal?.addEventListener("abort", onAbort, { once: true });
				// A claim that landed before this wait finds no nudge left; the wake records it now.
				wake();
			});
		},
		setActiveTool(snapshot) {
			if (closed || closing) return;
			if (activeToolWriter === null) {
				bufferedActiveTool = snapshot;
				return;
			}
			activeToolWriter.publish(snapshot);
		},
		async close() {
			if (closed || closing) return;
			closing = true;
			bufferedActiveTool = undefined;
			activeToolWriter?.close();
			hosts.delete(options.sessionId);
			setSessionLiveCreator(options.sessionId, null);
			cancelLaunchWaiters();
			receipts.cancel();
			closeMailRelays(options.sessionId);
			const done = serial(async () => {
				closed = true;
				for (const timer of timers.values()) clearTimeout(timer);
				timers.clear();
				receipts.cancel();
				cancelLaunchWaiters();
				const shutdownReceipts = await collectShutdownReceipts(state, me, record, treeOf, sendRefusal);
				const held = heldLedger(ledgerId, options.root?.ledger);
				if (held !== undefined) await held.flush();
				for (const env of shutdownReceipts) postEnvelope(env, mailRoot);
				activeToolWriter?.close();
				mailbox?.close(true);
				if (held !== undefined) await releaseHostLedger(ledgerId, options.root?.ledger);
			})
				.catch(() => undefined)
				.finally(() => {
					if (closingHosts.get(options.sessionId) === done) closingHosts.delete(options.sessionId);
				});
			closingHosts.set(options.sessionId, done);
			await done;
		},
	};
	hosts.set(options.sessionId, host);
	hostMailRoots.set(host, mailRoot);
	sweepMailboxesOnce(mailRoot);
	// Enqueue init ahead of mailbox wakes so crash recovery, creator admission and gates run before incoming mail.
	const init = serial(async () => {
		await recoverHeldTasksAtBoot(state, move, armDeadline, deliver);
		await claimOwnLaunch();
		if (state.creator !== null) setSessionLiveCreator(options.sessionId, state.creator);
		for (const task of state.held.values()) armDeadline(task);
		await openGates();
		await flushHeldLedger();
	});
	mailbox = openMailbox(options.sessionId, wake, options.wake ?? {}, mailRoot);
	activeToolWriter = createActiveToolSidecarWriter(options.sessionId, mailRoot);
	if (!closed && !closing && bufferedActiveTool !== undefined) {
		activeToolWriter.publish(bufferedActiveTool);
		bufferedActiveTool = undefined;
	}
	await init;
	resumeRelaysAtBoot(options.sessionId, mailRoot);
	try {
		await receipts.reconcileAtBoot(heldLedger(ledgerId, options.root?.ledger)?.mail ?? initialMail);
	} catch {
		// A refusal not recorded now is found again at the next boot, and pending ones keep their watcher.
	}
	return host;
}

/** Fail unfinished held tasks on session shutdown and return the receipts to post after the ledger flushes. */
async function collectShutdownReceipts(
	state: MailState,
	me: SessionAddress,
	record: (rec: MailRecord) => Promise<void>,
	treeOf: () => CreationTree,
	sendRefusal: (tree: CreationTree, to: SessionAddress, op: ReachOp) => string | null,
): Promise<Envelope[]> {
	const shutdownReceipts: Envelope[] = [];
	for (const task of state.held.values()) {
		if (TASK_TERMINAL_STATES.has(task.state)) continue;
		const note = "the assignee session closed before the task finished";
		await record({ kind: "task", assigner: task.assigner, taskId: task.taskId, state: "failed", note });
		const reportTo = task.def.reportTo as SessionAddress;
		if (!task.def.notifyOn.includes("failed") || reportTo !== task.assigner || reportTo === me) continue;
		if (sendRefusal(treeOf(), reportTo, "receipt") !== null) continue;
		const parsed = parseEnvelope({
			v: 1,
			id: randomUUID(),
			from: me,
			to: reportTo,
			kind: "task.status",
			body: { assigner: task.assigner, taskId: task.taskId, state: "failed", note },
			createdAt: new Date().toISOString(),
		});
		if (!parsed.ok) continue;
		await record({ kind: "out", env: parsed.value });
		shutdownReceipts.push(parsed.value);
	}
	return shutdownReceipts;
}

/** Settle crashed claimed tasks and re-deliver still-ready held tasks when a mail host opens. */
async function recoverHeldTasksAtBoot(
	state: MailState,
	move: (task: HeldTask, next: MailTaskState, note?: string) => Promise<{ sent: Promise<MailSendResult> } | null>,
	armDeadline: (task: HeldTask) => void,
	deliver: (envelope: ReadableMail, task?: string) => void,
): Promise<void> {
	const now = Date.now();
	for (const task of state.held.values()) {
		if (task.state === "claimed") {
			await move(task, "failed", "the assignee process ended before the task finished");
			continue;
		}
		if (task.state === "ready") {
			if (task.deadline !== undefined && task.deadline <= now) {
				await move(task, "timeout", `deadline ${new Date(task.deadline).toISOString()} passed`);
				continue;
			}
			armDeadline(task);
			const envelope = state.received.get(task.envelope);
			if (envelope !== undefined) deliver(envelope, taskKey(task.assigner, task.taskId));
		}
	}
}

/** What posting one envelope needs from its session's host. */
interface PostCore {
	me: SessionAddress;
	mailRoot: string;
	serial<T>(work: () => Promise<T> | T): Promise<T>;
	record(rec: MailRecord): Promise<void>;
	writer(): Promise<AgentLedger>;
	treeOf(): CreationTree;
	sendRefusal(tree: CreationTree, to: SessionAddress, op: ReachOp): string | null;
	/** Record a refusal that came back for an envelope this session sent. */
	recordRefusal(id: string, reason: string): Promise<void>;
	/** Keep watching an envelope whose receipt did not come back in time, so a late refusal is still recorded. */
	watchReceipt(receiverId: string, envelopeId: string): void;
}

/** Write, post and wait for the receiver's answer. */
async function postMail(
	core: PostCore,
	draftOrBuild: EnvelopeDraft | (() => Promise<EnvelopeDraft | MailSendResult> | EnvelopeDraft | MailSendResult),
): Promise<MailSendResult> {
	const { me, mailRoot, serial, record, writer, treeOf, sendRefusal, recordRefusal, watchReceipt } = core;
	const staged = await serial(async (): Promise<{ envelope: Envelope; problem: string | null } | MailSendResult> => {
		const draft = typeof draftOrBuild === "function" ? await draftOrBuild() : draftOrBuild;
		if ("status" in draft) return draft;
		const to = draft.to;
		if (to === me) return { status: "refused", id: null, to, reason: "a session does not send mail to itself" };
		if (!(draft.kind === "message" && draft.operator === true)) {
			const unreachable = sendRefusal(treeOf(), to, reachOp(draft.kind, draft.body, me));
			if (unreachable !== null) return { status: "refused", id: null, to, reason: unreachable };
		}
		const envelope = { ...draft, v: 1, id: randomUUID(), from: me, createdAt: new Date().toISOString() };
		const parsed = parseEnvelope(envelope);
		if (!parsed.ok) return { status: "refused", id: null, to, reason: parsed.reason };
		await record({ kind: "out", env: parsed.value });
		await (await writer()).flush();
		const why = postEnvelope(parsed.value, mailRoot);
		if (why !== null) await record({ kind: "refused", id: envelope.id, reason: why.slice(0, 400) });
		return { envelope: parsed.value, problem: why };
	});
	if ("status" in staged) return staged;
	const { envelope, problem } = staged;
	if (problem !== null) return { status: "refused", id: envelope.id, to: envelope.to, reason: problem };
	const receipt = await awaitReceipt(addressedSession(envelope.to), envelope.id, RECEIPT_WAIT_MS, mailRoot);
	if (receipt === null) {
		watchReceipt(addressedSession(envelope.to), envelope.id);
		return {
			status: "pending",
			id: envelope.id,
			to: envelope.to,
			reason: "the receiver has not answered yet; it admits or refuses the envelope when its host next wakes",
		};
	}
	if (receipt.status === "refused") {
		const reason = receipt.reason ?? "refused";
		await recordRefusal(envelope.id, reason);
		return { status: "refused", id: envelope.id, to: envelope.to, reason };
	}
	return {
		status: "accepted",
		id: envelope.id,
		to: envelope.to,
		...(receipt.outcome === undefined ? {} : { outcome: receipt.outcome }),
	};
}

function readClaimedLaunches(
	launches: ReadonlyMap<string, NonNullable<LaunchRecord["first"]> | null>,
	sessionId: string,
	mailRoot: string,
): Array<{ token: string; child: SessionAddress; first: NonNullable<LaunchRecord["first"]> | null }> {
	const claimed: Array<{ token: string; child: SessionAddress; first: NonNullable<LaunchRecord["first"]> | null }> = [];
	for (const [token, first] of launches) {
		const child = launchedSession(token, mailRoot);
		if (child === null || child === sessionId) continue;
		claimed.push({ token, child: sessionAddress(child), first });
	}
	return claimed;
}

function sweepMailboxesOnce(mailRoot: string): void {
	if (swept) return;
	swept = true;
	try {
		sweepMailboxes(mailRoot);
	} catch {
		// Housekeeping only: a leftover mailbox refuses senders on its own.
	}
}

interface ReceiptWatcherDeps {
	sessionId: string;
	mailRoot: string;
	pollMs: number;
	isClosed(): boolean;
	recordRefusal(id: string, reason: string): Promise<void>;
	flushLedger(): Promise<void>;
}

interface ReceiptWatcher {
	/** Poll an in-flight envelope's receipt in the background until it settles or the host closes. */
	watch(receiverId: string, envelopeId: string): void;
	/** At boot: record any refusals already on disk for routed `out` envelopes, and watch the ones still in an outbox. */
	reconcileAtBoot(lines: readonly MailLine[]): Promise<void>;
	/** Stop every background receipt poll timer. */
	cancel(): void;
}

/**
 * Watches receipts for envelopes that were still pending when `post` returned, and at boot reconciles routed `out`
 * envelopes whose receipt arrived or is still waiting in a routed outbox.
 */
function createReceiptWatcher(deps: ReceiptWatcherDeps): ReceiptWatcher {
	const timers = new Map<string, NodeJS.Timeout>();
	const cancel = (): void => {
		for (const timer of timers.values()) clearTimeout(timer);
		timers.clear();
	};
	const watch = (receiverId: string, envelopeId: string): void => {
		if (deps.isClosed() || timers.has(envelopeId)) return;
		const schedule = (): void => {
			if (deps.isClosed() || timers.has(envelopeId)) return;
			const timer = setTimeout(poll, deps.pollMs);
			timer.unref();
			timers.set(envelopeId, timer);
		};
		const poll = (): void => {
			timers.delete(envelopeId);
			if (deps.isClosed()) return;
			void awaitReceipt(receiverId, envelopeId, 0, deps.mailRoot).then(
				(receipt) => {
					if (deps.isClosed()) return;
					if (receipt === null) {
						schedule();
						return;
					}
					if (receipt.status === "refused") {
						const reason = receipt.reason ?? "refused";
						void deps.recordRefusal(envelopeId, reason).catch(() => undefined);
					}
				},
				() => {
					// Transient read failure; retry on the next poll while the host stays open.
					if (!deps.isClosed()) schedule();
				},
			);
		};
		schedule();
	};
	const reconcileAtBoot = async (lines: readonly MailLine[]): Promise<void> => {
		if (deps.isClosed()) return;
		const refusedIds = new Set<string>();
		for (const line of lines) {
			if (line.rec.kind === "refused") refusedIds.add(line.rec.id);
		}
		const routeCache = new Map<string, boolean>();
		const outboxCache = new Map<string, ReadonlySet<string>>();
		const seenOut = new Set<string>();
		const refusals: Array<{ id: string; reason: string }> = [];
		const inFlight: Array<{ peerId: string; id: string }> = [];
		for (const line of lines) {
			if (line.rec.kind !== "out") continue;
			const { id, to } = line.rec.env;
			if (refusedIds.has(id) || seenOut.has(id)) continue;
			seenOut.add(id);
			const peerId = addressedSession(to);
			let routed = routeCache.get(peerId);
			if (routed === undefined) {
				routed = mailRoute(peerId, deps.sessionId, deps.mailRoot) !== null;
				routeCache.set(peerId, routed);
			}
			if (!routed) continue;
			let waiting = outboxCache.get(peerId);
			if (waiting === undefined) {
				// Snapshot the outbox before reading receipts so a concurrent settleRouted cannot hide a receipt.
				waiting = new Set(routedOutbox(peerId, deps.mailRoot).map((entry) => entry.id));
				outboxCache.set(peerId, waiting);
			}
			const receipt = readReceipt(peerId, id, deps.mailRoot);
			if (receipt !== null) {
				if (receipt.status === "refused") refusals.push({ id, reason: receipt.reason ?? "refused" });
				continue;
			}
			if (waiting.has(id)) inFlight.push({ peerId, id });
		}
		if (refusals.length > 0 && !deps.isClosed()) {
			for (const { id, reason } of refusals) await deps.recordRefusal(id, reason);
			await deps.flushLedger();
		}
		for (const { peerId, id } of inFlight) watch(peerId, id);
	};
	return { watch, reconcileAtBoot, cancel };
}

/** At boot: children this session started on fleet hosts get their mail moving again. It never fails the open. */
function resumeRelaysAtBoot(sessionId: string, mailRoot: string): void {
	try {
		resumeMailRelays(sessionId, mailRoot);
	} catch {
		// Mail on this machine does not wait for a relay; a routed post stays in its outbox.
	}
}
/** What the comms operations need from their session's host. */
interface MailCore {
	me: SessionAddress;
	mailRoot: string;
	state: MailState;
	/** The route to a session on another machine, when this session has one. */
	routed(address: SessionAddress): { host?: string } | null;
	allLive(): LiveSessionView[];
	live(): LiveSessionView[];
	treeOf(children?: ReadonlySet<SessionAddress>, views?: readonly LiveSessionView[]): CreationTree;
	peekClaimedLaunches(): Array<{
		token: string;
		child: SessionAddress;
		first: NonNullable<LaunchRecord["first"]> | null;
	}>;
	serial<T>(work: () => Promise<T> | T): Promise<T>;
	resolveLaunches(): Promise<void>;
	post(
		draftOrBuild: EnvelopeDraft | (() => Promise<EnvelopeDraft | MailSendResult> | EnvelopeDraft | MailSendResult),
	): Promise<MailSendResult>;
	move(task: HeldTask, next: MailTaskState, note?: string): Promise<{ sent: Promise<MailSendResult> } | null>;
	openGates(): Promise<void>;
	forwardSettledDeps(to: SessionAddress, dependsOn: readonly string[]): void;
}

/** The model's comms operations over one session's host, plus the rail's operator send. */
function createMailOps(core: MailCore): {
	publicOps: AgentCommsOps;
	operatorSend: MailHost["operatorSend"];
} {
	const {
		me,
		mailRoot,
		state,
		routed,
		allLive,
		live,
		treeOf,
		peekClaimedLaunches,
		serial,
		resolveLaunches,
		post,
		move,
		openGates,
		forwardSettledDeps,
	} = core;
	const resolveTo = (to: string): SessionAddress | string => {
		const wanted = to.trim();
		if (wanted === "creator" || wanted === "parent") return state.creator ?? "this session has no creator";
		if (isSessionAddress(wanted)) return wanted;
		const candidates = new Map<SessionAddress, string | undefined>();
		for (const view of live()) candidates.set(sessionAddress(view.record.id), view.record.name);
		for (const known of [...(state.creator === null ? [] : [state.creator]), ...state.children.keys()])
			if (!candidates.has(known)) candidates.set(known, undefined);
		const lower = wanted.toLowerCase();
		const byName = [...candidates].filter(([, name]) => name !== undefined && name.toLowerCase() === lower);
		if (byName.length === 1) return byName[0]?.[0] as SessionAddress;
		const byId =
			wanted.length >= 4 ? [...candidates.keys()].filter((address) => addressedSession(address).startsWith(wanted)) : [];
		if (byId.length === 1) return byId[0] as SessionAddress;
		if (byName.length + byId.length > 1) return `${to} names more than one session; use its session:<id> address`;
		return `no session on this machine matches ${to}; the agents list action shows who is reachable`;
	};

	const resolved = (to: string): SessionAddress | MailSendResult => {
		const address = resolveTo(to);
		return isSessionAddress(address) ? address : { status: "refused", id: null, to, reason: address };
	};

	const operatorSend: MailHost["operatorSend"] = async (input) => {
		await serial(resolveLaunches);
		const to = resolved(input.to);
		if (typeof to !== "string") return to;
		return post({
			to,
			kind: "message",
			body: { text: input.text },
			operator: true,
			...(input.urgent === true ? { urgent: true } : {}),
		});
	};

	const publicOps: AgentCommsOps = {
		list() {
			const claimed = peekClaimedLaunches();
			if (claimed.length > 0) void serial(resolveLaunches).catch(() => undefined);
			const all = allLive();
			const views = all.filter((view) => `session:${view.record.id}` !== me);
			const tree = treeOf(new Set(claimed.map((entry) => entry.child)), all);
			const latest = new Map<SessionAddress, AssignedTask>();
			for (const task of state.assigned.values()) {
				const prior = latest.get(task.to);
				if (prior === undefined || prior.updatedAt <= task.updatedAt) latest.set(task.to, task);
			}
			const byAddress = new Map(views.map((view) => [sessionAddress(view.record.id), view]));
			const listing = (address: SessionAddress): AgentListing => {
				const view = byAddress.get(address);
				const relation = relationOf(tree, address);
				const createdBy = tree.creatorOf(address);
				const task = latest.get(address);
				// A session on another machine has no heartbeat here; its route says it is reachable, not ended.
				const route = view === undefined ? routed(address) : null;
				// A live session whose boss has no fresh heartbeat is orphaned; only the operator acts on it.
				const orphaned = view !== undefined && createdBy !== null && createdBy !== me && !byAddress.has(createdBy);
				const activeTool =
					relation === "child" && view !== undefined && !view.stale && ownerOnThisHost(view) === "alive"
						? readActiveToolSidecar(addressedSession(address), view.record, mailRoot)
						: null;
				const heartbeatState = view?.record.activity?.state;
				const listingState: AgentListing["state"] =
					view === undefined
						? route === null
							? "ended"
							: undefined
						: activeTool !== null && (heartbeatState === undefined || heartbeatState === "idle")
							? "working"
							: heartbeatState;
				return {
					address,
					relation,
					reachable: relation !== "foreign",
					...(createdBy !== null ? { createdBy } : {}),
					...(orphaned ? { orphaned: true as const } : {}),
					...(view?.record.name !== undefined ? { name: view.record.name } : {}),
					...(view !== undefined ? { cwd: view.record.cwd, host: view.record.host, surface: view.record.surface } : {}),
					...(route?.host !== undefined ? { host: route.host } : {}),
					...(listingState !== undefined ? { state: listingState } : {}),
					...(task !== undefined ? { task: { id: task.taskId, state: assignedState(task) } } : {}),
					...(activeTool !== null ? { activeTool } : {}),
				};
			};
			const order = [
				...(state.creator === null ? [] : [state.creator]),
				...byAddress.keys(),
				...state.children.keys(),
				...claimed.map((entry) => entry.child),
			];
			return [...new Set(order)].filter((address) => address !== me).map(listing);
		},
		async send(input) {
			await serial(resolveLaunches);
			const to = resolved(input.to);
			if (typeof to !== "string") return to;
			return post({ to, kind: "message", body: { text: input.text }, ...(input.urgent === true ? { urgent: true } : {}) });
		},
		async assign(input: AssignInput) {
			let resolvedTo: SessionAddress | null = null;
			let dependsOn: string[] = [];
			const result = await post(async (): Promise<EnvelopeDraft | MailSendResult> => {
				await resolveLaunches();
				const to = resolved(input.to);
				if (typeof to !== "string") return to;
				if (input.reportTo !== undefined) {
					const target = resolveTo(input.reportTo);
					if (!isSessionAddress(target)) return { status: "refused", id: null, to: input.reportTo, reason: target };
					if (target !== me)
						return {
							status: "refused",
							id: null,
							to,
							reason: `task.assign reportTo ${target} must name the assigner ${me}; receipts go only to the assigner (one hop only)`,
						};
				}
				const reportTo: SessionAddress = me;
				let taskId = input.taskId;
				if (taskId === undefined) {
					let n = state.assigned.size + 1;
					while (state.assigned.has(`t${n}`)) n += 1;
					taskId = `t${n}`;
				} else if (state.assigned.has(taskId)) {
					return {
						status: "refused",
						id: null,
						to,
						reason: `task id ${taskId} is already used by this session; pick another`,
					};
				}
				dependsOn = [...new Set(input.dependsOn ?? [])];
				const unknown = dependsOn.filter((dep) => !state.assigned.has(dep));
				if (unknown.length > 0)
					return {
						status: "refused",
						id: null,
						to,
						reason: `dependsOn names tasks this session never assigned: ${unknown.join(", ")}`,
					};
				const refusedDeps = dependsOn.filter((dep) => state.assigned.get(dep)?.state === "refused");
				if (refusedDeps.length > 0)
					return {
						status: "refused",
						id: null,
						to,
						reason: `dependsOn names tasks that were refused: ${refusedDeps.join(", ")}`,
					};
				const notifyOn = input.notifyOn === undefined ? [...TASK_RECEIPT_STATES] : [...new Set(input.notifyOn)];
				resolvedTo = to;
				return {
					to,
					kind: "task.assign",
					body: {
						taskId,
						title: input.title,
						note: input.note,
						...(input.acceptance !== undefined ? { acceptance: input.acceptance } : {}),
						...(input.role !== undefined ? { role: input.role } : {}),
						dependsOn,
						...(input.deadlineAt !== undefined ? { deadlineAt: input.deadlineAt } : {}),
						...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
						reportTo,
						notifyOn,
					},
				};
			});
			if (result.status !== "refused" && resolvedTo !== null) forwardSettledDeps(resolvedTo, dependsOn);
			return result;
		},
		async reply(input) {
			await serial(resolveLaunches);
			const original = state.received.get(input.inReplyTo);
			if (original === undefined)
				return {
					status: "refused",
					id: null,
					to: input.inReplyTo,
					reason: `no mail ${input.inReplyTo} reached this session; reply names the id a delivered mail shows`,
				};
			return post({
				to: original.from,
				kind: "reply",
				body: { text: input.text },
				inReplyTo: original.id,
				...(input.urgent === true ? { urgent: true } : {}),
			});
		},
		async withdraw(input): Promise<MailWithdrawResult> {
			await serial(resolveLaunches);
			const mailId = input.mailId.trim();
			const sent = state.sent.get(mailId);
			if (sent === undefined) {
				const task = [...state.assigned.values()].find((assigned) => assigned.envelope === mailId);
				return {
					status: "refused",
					mailId,
					to: task?.to ?? null,
					reason:
						task === undefined
							? `this session sent no message or reply ${mailId}; withdraw names the id a send or reply returned`
							: `mail ${mailId} assigned task ${task.taskId}; only a message or a reply can be withdrawn`,
				};
			}
			const { to } = sent;
			if (sent.operator)
				return {
					status: "refused",
					mailId,
					to,
					reason: `mail ${mailId} is the operator's message; an agent does not withdraw it`,
				};
			const result = await post({ to, kind: "withdraw", body: { mailId } });
			if (result.status === "refused") return { status: "refused", mailId, to, reason: result.reason };
			if (result.status === "pending")
				return {
					status: "pending",
					mailId,
					to,
					reason: "the receiver has not answered yet; its host decides the withdraw when it next wakes",
				};
			// Every host that admits a withdraw says what became of the mail; without that, nothing is known to have changed.
			if (result.outcome === undefined)
				return {
					status: "refused",
					mailId,
					to,
					reason: "the receiver accepted the withdraw without saying whether the mail was still unread",
				};
			return { status: result.outcome, mailId, to };
		},
		async report(input) {
			const matches = [...state.held.values()].filter(
				(task) =>
					task.taskId === input.taskId &&
					(input.assigner === undefined || task.assigner === input.assigner || task.assigner.startsWith(input.assigner)),
			);
			if (matches.length !== 1)
				return {
					state: null,
					receipt: null,
					reason:
						matches.length === 0
							? `this session holds no task ${input.taskId}`
							: `more than one assigner gave this session a task ${input.taskId}; name its assigner`,
				};
			const task = matches[0] as HeldTask;
			if (TASK_TERMINAL_STATES.has(task.state))
				return { state: task.state, receipt: null, reason: `task ${task.taskId} is already ${task.state}` };
			if (task.state === "waiting")
				return {
					state: task.state,
					receipt: null,
					reason: `task ${task.taskId} is waiting on dependencies (${task.def.dependsOn.join(", ")}) and has not started yet`,
				};
			const moved = await serial(async () => {
				const sent = await move(task, input.state, input.note);
				if (TASK_TERMINAL_STATES.has(input.state)) await openGates();
				return sent;
			});
			return { state: input.state, receipt: moved === null ? null : await moved.sent, reason: null };
		},
		tasks() {
			const claimed = peekClaimedLaunches();
			if (claimed.length > 0) void serial(resolveLaunches).catch(() => undefined);
			const assigned: MailTaskView[] = [...state.assigned.values()].map((task) => ({
				assigner: me,
				assignee: task.to,
				taskId: task.taskId,
				title: task.def.title,
				state: assignedState(task),
				dependsOn: [...task.def.dependsOn],
				...(task.def.deadlineAt !== undefined ? { deadlineAt: task.def.deadlineAt } : {}),
				...(task.note !== undefined ? { note: task.note } : {}),
				updatedAt: task.updatedAt,
			}));
			for (const entry of claimed) {
				if (entry.first?.kind !== "task.assign" || state.assigned.has(entry.first.body.taskId)) continue;
				const body = entry.first.body;
				assigned.push({
					assigner: me,
					assignee: entry.child,
					taskId: body.taskId,
					title: body.title,
					state: "waiting",
					dependsOn: [...body.dependsOn],
					...(body.deadlineAt !== undefined ? { deadlineAt: body.deadlineAt } : {}),
					updatedAt: entry.first.createdAt,
				});
			}
			return {
				assigned,
				held: [...state.held.values()].map((task) => heldView(task, me)),
			};
		},
	};
	return { publicOps, operatorSend };
}
