// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Host-authoritative session control state machine (Landing 3).
 *
 * Enforces the single-input-holder invariant across interactive, headless,
 * attach, ACP, voice, and GUI endpoints:
 * - Every live session has exactly one input grant slot: either held on one
 *   connected, admitted, input-eligible link, or reserved after holder loss.
 * - Joining, reconnecting, refreshing, or gaining eligibility never transfers
 *   input control; only explicit handover by the current holder, verified
 *   owner reclaim after confirmed holder loss, or explicit watched headless
 *   job rescue moves the grant.
 * - Pending questions transfer once with the input grant without closing,
 *   duplicating, or re-asking. Approvals keep their own separate permission
 *   check, and input never adds approval rights or bypasses operator-only.
 * - Headless rescue requires an admitted, authorized human or Panos agent
 *   already watching a live headless job whose host can continue independently;
 *   on rescue, the waiting CLI caller releases exactly once with exit 6 and a
 *   one-line notice naming the session ID while the session stays live.
 * - Every rejected or stale action is a strict no-op.
 */

import { EXIT_CODES } from "./exit-codes.js";
import {
	formatHeadlessTakeoverNotice,
	HEADLESS_TAKEOVER_EXIT_CODE,
	type SessionControlDenialCode,
	type SessionControlEventBody,
	type SessionControlFrame,
	type SessionControlGrantState,
	type SessionControlLinkSummary,
	type SessionControlMessageRecord,
	type SessionControlMode,
	type SessionControlPendingApproval,
	type SessionControlPendingQuestion,
	type SessionControlPermissions,
	type SessionControlSnapshot,
	type SessionControlView,
	type SessionControlWorkState,
	type SessionLinkSurface,
	type SessionPrincipalKind,
} from "./views/session-control.js";

export interface SessionControlLinkConfig {
	readonly principalId: string;
	readonly principalKind: SessionPrincipalKind;
	readonly surface: SessionLinkSurface;
	readonly label?: string;
	readonly inputEligible: boolean;
	readonly canApprove: boolean;
	readonly canAnswerOperatorOnly: boolean;
	readonly canRescueHeadless: boolean;
	readonly canStop: boolean;
}

export interface HeadlessCallerExitEvent {
	readonly sessionId: string;
	readonly reason: "rescued" | "completed" | "failed" | "timed_out" | "canceled";
	readonly exitCode: number;
	readonly notice: string | null;
}

export interface SessionControlMachineConfig {
	readonly sessionId: string;
	readonly ownerPrincipalId: string;
	readonly initialMode: "interactive" | "headless";
	readonly starter: SessionControlLinkConfig;
	/** True only when the host process continues independently after a waiting headless caller exits. */
	readonly independentHost?: boolean;
	/** Starting work state; defaults to "running" for headless and "idle" for interactive. */
	readonly initialWork?: "idle" | "running";
	/** Monotonic epoch so resumed session hosts never reuse link or grant IDs from an earlier owner. */
	readonly epoch?: number;
	/** Called synchronously for each connected, admitted link when a host event is emitted. */
	readonly onFrame?: (frame: SessionControlFrame) => void;
	/** Called at most once when a waiting headless caller exits (rescue, completion, failure, timeout, cancel). */
	readonly onHeadlessCallerExit?: (event: HeadlessCallerExitEvent) => void;
}

export type SessionControlGrant =
	| { readonly state: "held"; readonly grantId: string; readonly linkId: string; readonly principalId: string }
	| { readonly state: "reserved"; readonly lostGrantId: string; readonly previousPrincipalId: string }
	| { readonly state: "ended" };

export interface HeadlessCallerState {
	readonly status: "none" | "waiting" | "released";
	readonly exitCount: number;
	readonly lastExit: HeadlessCallerExitEvent | null;
}

export type SessionControlResult<T extends Record<string, unknown> = Record<string, never>> =
	| ({ readonly ok: true } & T)
	| { readonly ok: false; readonly code: SessionControlDenialCode; readonly reason: string };

export interface SessionControlStateSnapshot {
	readonly sessionId: string;
	readonly ownerPrincipalId: string;
	readonly mode: SessionControlMode;
	readonly work: SessionControlWorkState;
	readonly grant: SessionControlGrant;
	readonly independentHost: boolean;
	readonly headlessCaller: HeadlessCallerState;
	readonly eventSeq: number;
	readonly messages: ReadonlyArray<SessionControlMessageRecord>;
	readonly pendingQuestions: ReadonlyArray<SessionControlPendingQuestion>;
	readonly closedQuestions: ReadonlyMap<string, "answered" | "cancelled" | "expired">;
	readonly pendingApprovals: ReadonlyArray<SessionControlPendingApproval>;
	readonly closedApprovals: ReadonlyMap<string, "granted" | "denied" | "expired">;
}

export interface SessionControlMachine {
	readonly sessionId: string;
	readonly initialLinkId: string;
	readonly initialGrantId: string;
	state(): SessionControlStateSnapshot;
	controlView(forLinkId?: string): SessionControlView;
	/** Returns the active grantId only when `linkId` currently holds input; otherwise null. */
	grantFor(linkId: string): string | null;
	snapshotFor(linkId: string): SessionControlResult<{ readonly snapshot: SessionControlSnapshot }>;
	admitLink(
		input: SessionControlLinkConfig & { readonly sessionId: string },
	): SessionControlResult<{ readonly linkId: string; readonly snapshot: SessionControlSnapshot }>;
	updateLinkRights(input: {
		readonly sessionId: string;
		readonly linkId: string;
		readonly admitted?: boolean;
		readonly inputEligible?: boolean;
		readonly canApprove?: boolean;
		readonly canAnswerOperatorOnly?: boolean;
		readonly canRescueHeadless?: boolean;
		readonly canStop?: boolean;
	}): SessionControlResult<{ readonly control: SessionControlView }>;
	loseLink(input: {
		readonly sessionId: string;
		readonly linkId: string;
		readonly reason?: string;
	}): SessionControlResult<{ readonly wasHolder: boolean }>;
	handoverControl(input: {
		readonly sessionId: string;
		readonly fromLinkId: string;
		readonly grantId: string;
		readonly toLinkId: string;
	}): SessionControlResult<{ readonly grantId: string; readonly holderLinkId: string }>;
	reclaimControl(input: {
		readonly sessionId: string;
		readonly linkId: string;
	}): SessionControlResult<{ readonly grantId: string; readonly holderLinkId: string }>;
	rescueHeadless(input: {
		readonly sessionId: string;
		readonly linkId: string;
	}): SessionControlResult<{
		readonly grantId: string;
		readonly holderLinkId: string;
		readonly callerExit: HeadlessCallerExitEvent;
	}>;
	/** Re-check session, current link, current grant, and eligibility right before an action takes effect. */
	checkInputGrant(input: {
		readonly sessionId: string;
		readonly linkId: string;
		readonly grantId: string;
	}): SessionControlResult<{ readonly linkId: string; readonly grantId: string }>;
	submitInput(input: {
		readonly sessionId: string;
		readonly linkId: string;
		readonly grantId: string;
		readonly kind: "message" | "steer" | "interrupt";
		readonly text?: string;
		readonly messageKey?: string;
	}): SessionControlResult<{ readonly messageKey?: string }>;
	openQuestion(input: {
		readonly requestId: string;
		readonly operatorOnly?: boolean;
	}): SessionControlResult<{ readonly requestId: string }>;
	answerQuestion(input: {
		readonly sessionId: string;
		readonly linkId: string;
		readonly grantId: string;
		readonly requestId: string;
		readonly answer: string;
	}): SessionControlResult<{ readonly requestId: string }>;
	closeQuestion(input: {
		readonly requestId: string;
		readonly status: "cancelled" | "expired";
	}): SessionControlResult<{ readonly requestId: string }>;
	openApproval(input: {
		readonly requestId: string;
		readonly operatorOnly?: boolean;
	}): SessionControlResult<{ readonly requestId: string }>;
	decideApproval(input: {
		readonly sessionId: string;
		readonly linkId: string;
		readonly requestId: string;
		readonly decision: "approve" | "deny";
	}): SessionControlResult<{ readonly requestId: string }>;
	closeApproval(input: {
		readonly requestId: string;
		readonly status: "expired" | "denied";
	}): SessionControlResult<{ readonly requestId: string }>;
	finishWork(): SessionControlResult<{ readonly callerExit?: HeadlessCallerExitEvent }>;
	settleHeadlessCaller(input: {
		readonly reason: "completed" | "failed" | "timed_out" | "canceled";
		readonly exitCode: number;
	}): SessionControlResult<{ readonly callerExit: HeadlessCallerExitEvent }>;
	stopSession(input: {
		readonly sessionId: string;
		readonly linkId: string;
		readonly reason?: string;
	}): SessionControlResult<{ readonly callerExit?: HeadlessCallerExitEvent }>;
	endSession(reason: string): SessionControlResult<{ readonly callerExit?: HeadlessCallerExitEvent }>;
}

interface LiveLink {
	readonly linkId: string;
	readonly principalId: string;
	readonly principalKind: SessionPrincipalKind;
	readonly surface: SessionLinkSurface;
	readonly label?: string;
	connected: boolean;
	admitted: boolean;
	inputEligible: boolean;
	canApprove: boolean;
	canAnswerOperatorOnly: boolean;
	canRescueHeadless: boolean;
	canStop: boolean;
}

function deny(code: SessionControlDenialCode, reason: string): SessionControlResult<never> {
	return { ok: false, code, reason };
}

/** Resume requires proof the previous owner ended; an unreachable or foreign host is never proof. */
export function canResumeSessionOwner(ownerState: "alive" | "gone" | "foreign" | "unknown", ended: boolean): boolean {
	return ended || ownerState === "gone";
}

export function createSessionControlMachine(config: SessionControlMachineConfig): SessionControlMachine {
	if (!config.starter.inputEligible) {
		throw new Error("initial session starter link must be input-eligible");
	}
	const epoch = config.epoch ?? 1;
	const independentHost = config.independentHost === true;
	let linkSeq = 0;
	let grantSeq = 0;
	let messageSeq = 0;
	let eventSeq = 0;
	const nextLinkId = (): string => `lnk-${epoch}-${++linkSeq}`;
	const nextGrantId = (): string => `g-${epoch}-${++grantSeq}`;

	const startWork: "idle" | "running" = config.initialWork ?? (config.initialMode === "headless" ? "running" : "idle");
	let mode: SessionControlMode = config.initialMode;
	let work: SessionControlWorkState = startWork;
	let workBeforeDecision: "idle" | "running" = startWork;

	const links = new Map<string, LiveLink>();
	const messages: SessionControlMessageRecord[] = [];
	const messageKeys = new Set<string>();
	const pendingQuestions = new Map<string, SessionControlPendingQuestion>();
	const closedQuestions = new Map<string, "answered" | "cancelled" | "expired">();
	const pendingApprovals = new Map<string, SessionControlPendingApproval>();
	const closedApprovals = new Map<string, "granted" | "denied" | "expired">();

	const initialLinkId = nextLinkId();
	const initialGrantId = nextGrantId();
	links.set(initialLinkId, {
		linkId: initialLinkId,
		principalId: config.starter.principalId,
		principalKind: config.starter.principalKind,
		surface: config.starter.surface,
		...(config.starter.label !== undefined ? { label: config.starter.label } : {}),
		connected: true,
		admitted: true,
		inputEligible: config.starter.inputEligible,
		canApprove: config.starter.canApprove,
		canAnswerOperatorOnly: config.starter.canAnswerOperatorOnly,
		canRescueHeadless: config.starter.canRescueHeadless,
		canStop: config.starter.canStop,
	});
	let grant: SessionControlGrant = {
		state: "held",
		grantId: initialGrantId,
		linkId: initialLinkId,
		principalId: config.starter.principalId,
	};
	let headlessCaller: HeadlessCallerState =
		config.initialMode === "headless"
			? { status: "waiting", exitCount: 0, lastExit: null }
			: { status: "none", exitCount: 0, lastExit: null };

	const isLiveLink = (link: LiveLink | undefined): link is LiveLink =>
		link !== undefined && link.connected && link.admitted;

	const summarizeLink = (link: LiveLink): SessionControlLinkSummary => ({
		linkId: link.linkId,
		principalId: link.principalId,
		principalKind: link.principalKind,
		surface: link.surface,
		...(link.label !== undefined ? { label: link.label } : {}),
		isOwner: link.principalId === config.ownerPrincipalId,
		inputEligible: link.inputEligible,
		canApprove: link.canApprove,
		canAnswerOperatorOnly: link.canAnswerOperatorOnly,
		canRescueHeadless: link.canRescueHeadless,
		canStop: link.canStop,
		holdsInput: grant.state === "held" && grant.linkId === link.linkId,
	});

	const canLinkRescue = (link: LiveLink): boolean =>
		mode === "headless" &&
		headlessCaller.status === "waiting" &&
		independentHost &&
		isLiveLink(link) &&
		link.inputEligible &&
		link.canRescueHeadless &&
		(link.principalKind === "human" || link.principalKind === "panos-agent");

	const buildControlView = (forLinkId?: string): SessionControlView => {
		const liveLinks = [...links.values()].filter(isLiveLink);
		const holderLink = grant.state === "held" ? links.get(grant.linkId) : undefined;
		const holder = isLiveLink(holderLink) ? summarizeLink(holderLink) : null;
		const viewerLink = forLinkId !== undefined ? links.get(forLinkId) : undefined;
		const viewer = isLiveLink(viewerLink) ? viewerLink : null;
		const you = viewer !== null ? summarizeLink(viewer) : null;
		const transferTargets =
			mode === "interactive" && grant.state === "held"
				? liveLinks.filter((link) => link.inputEligible && link.linkId !== grant.linkId).map((link) => link.linkId)
				: [];
		const isHolder = viewer !== null && grant.state === "held" && grant.linkId === viewer.linkId;
		const hasAnswerableQuestion =
			viewer !== null &&
			[...pendingQuestions.values()].some((q) => !q.operatorOnly || viewer.canAnswerOperatorOnly);
		const hasDecidableApproval =
			viewer !== null &&
			[...pendingApprovals.values()].some((a) => !a.operatorOnly || viewer.canAnswerOperatorOnly);
		const permitted: SessionControlPermissions = {
			input: mode === "interactive" && isHolder,
			steer: mode === "interactive" && isHolder && work === "running",
			interrupt: mode === "interactive" && isHolder && work !== "idle",
			answerQuestion: mode === "interactive" && isHolder && hasAnswerableQuestion,
			approve: mode !== "ended" && viewer !== null && viewer.canApprove && hasDecidableApproval,
			handover: mode === "interactive" && isHolder && transferTargets.length > 0,
			reclaim:
				mode === "interactive" &&
				grant.state === "reserved" &&
				viewer !== null &&
				viewer.inputEligible &&
				viewer.principalId === config.ownerPrincipalId,
			rescueHeadless: viewer !== null && canLinkRescue(viewer),
			stop: mode !== "ended" && viewer !== null && viewer.canStop,
		};
		const grantState: SessionControlGrantState = grant.state;
		return {
			sessionId: config.sessionId,
			mode,
			work,
			grantState,
			holder,
			lostHolderPrincipalId: grant.state === "reserved" ? grant.previousPrincipalId : null,
			you,
			links: liveLinks.map(summarizeLink),
			transferTargets,
			permitted,
		};
	};

	const emitBroadcast = (buildBody: (linkId: string) => SessionControlEventBody): void => {
		eventSeq += 1;
		const seq = eventSeq;
		if (config.onFrame === undefined) return;
		for (const link of links.values()) {
			if (!isLiveLink(link)) continue;
			config.onFrame({
				seq,
				sessionId: config.sessionId,
				linkId: link.linkId,
				...buildBody(link.linkId),
			});
		}
	};

	const emitControlChanged = (): void => {
		emitBroadcast((linkId) => ({ type: "control.changed", control: buildControlView(linkId) }));
	};

	const restoreWorkAfterDecisionClose = (): void => {
		if (pendingQuestions.size === 0 && pendingApprovals.size === 0 && work === "waiting-decision") {
			work = workBeforeDecision;
			emitBroadcast(() => ({ type: "work.changed", work }));
		}
	};

	const releaseHeadlessCallerOnce = (
		reason: HeadlessCallerExitEvent["reason"],
		exitCode: number,
		notice: string | null,
	): HeadlessCallerExitEvent | null => {
		if (headlessCaller.status !== "waiting") return null;
		const exitEvent: HeadlessCallerExitEvent = {
			sessionId: config.sessionId,
			reason,
			exitCode,
			notice,
		};
		headlessCaller = {
			status: "released",
			exitCount: headlessCaller.exitCount + 1,
			lastExit: exitEvent,
		};
		config.onHeadlessCallerExit?.(exitEvent);
		return exitEvent;
	};

	const checkSession = (sessionId: string): SessionControlResult<Record<string, never>> | null => {
		if (mode === "ended") return deny("session-ended", `session ${config.sessionId} has ended`);
		if (sessionId !== config.sessionId) {
			return deny("session-mismatch", `action targeted session ${sessionId}, not ${config.sessionId}`);
		}
		return null;
	};

	const checkInputGrant = (input: {
		readonly sessionId: string;
		readonly linkId: string;
		readonly grantId: string;
	}): SessionControlResult<{ readonly linkId: string; readonly grantId: string }> => {
		const sessionErr = checkSession(input.sessionId);
		if (sessionErr !== null) return sessionErr;
		const link = links.get(input.linkId);
		if (link === undefined || !link.connected) {
			return deny("stale-link", `link ${input.linkId} is not connected`);
		}
		if (!link.admitted) return deny("not-admitted", `link ${input.linkId} is not admitted`);
		if (!link.inputEligible) return deny("not-eligible", `link ${input.linkId} is not input-eligible`);
		if (grant.state !== "held") {
			return deny("not-holder", "input control is currently reserved after holder loss");
		}
		if (grant.linkId !== input.linkId) {
			return deny("not-holder", `link ${input.linkId} does not hold input control`);
		}
		if (grant.grantId !== input.grantId) {
			return deny("stale-grant", `grant ${input.grantId} is no longer the current input grant`);
		}
		return { ok: true, linkId: input.linkId, grantId: input.grantId };
	};

	const finalizeSessionEnd = (
		reason: string,
		callerSettlement?: { reason: HeadlessCallerExitEvent["reason"]; exitCode: number },
	): { callerExit?: HeadlessCallerExitEvent } => {
		const openQuestionIds = [...pendingQuestions.keys()];
		const openApprovalIds = [...pendingApprovals.keys()];
		for (const requestId of openQuestionIds) {
			pendingQuestions.delete(requestId);
			closedQuestions.set(requestId, "cancelled");
		}
		for (const requestId of openApprovalIds) {
			pendingApprovals.delete(requestId);
			closedApprovals.set(requestId, "expired");
		}
		mode = "ended";
		work = "idle";
		grant = { state: "ended" };
		const liveRecipients = [...links.values()].filter(isLiveLink);
		for (const link of links.values()) link.connected = false;
		eventSeq += 1;
		const seq = eventSeq;
		if (config.onFrame !== undefined) {
			for (const recipient of liveRecipients) {
				config.onFrame({
					seq,
					sessionId: config.sessionId,
					linkId: recipient.linkId,
					type: "session.ended",
					reason,
					control: buildControlView(recipient.linkId),
				});
			}
		}
		const callerExit =
			callerSettlement !== undefined
				? releaseHeadlessCallerOnce(callerSettlement.reason, callerSettlement.exitCode, null)
				: releaseHeadlessCallerOnce("canceled", EXIT_CODES.sigterm, null);
		return callerExit !== null ? { callerExit } : {};
	};

	const buildSnapshot = (linkId: string): SessionControlSnapshot => ({
		type: "snapshot",
		seq: eventSeq,
		sessionId: config.sessionId,
		linkId,
		control: buildControlView(linkId),
		messages: [...messages],
		pendingQuestions: [...pendingQuestions.values()],
		pendingApprovals: [...pendingApprovals.values()],
	});

	return {
		sessionId: config.sessionId,
		initialLinkId,
		initialGrantId,
		state: () => ({
			sessionId: config.sessionId,
			ownerPrincipalId: config.ownerPrincipalId,
			mode,
			work,
			grant,
			independentHost,
			headlessCaller,
			eventSeq,
			messages: [...messages],
			pendingQuestions: [...pendingQuestions.values()],
			closedQuestions: new Map(closedQuestions),
			pendingApprovals: [...pendingApprovals.values()],
			closedApprovals: new Map(closedApprovals),
		}),
		controlView: buildControlView,
		grantFor: (linkId) => (grant.state === "held" && grant.linkId === linkId ? grant.grantId : null),
		snapshotFor: (linkId) => {
			if (mode === "ended") return deny("session-ended", `session ${config.sessionId} has ended`);
			const link = links.get(linkId);
			if (link === undefined || !link.connected) return deny("stale-link", `link ${linkId} is not connected`);
			if (!link.admitted) return deny("not-admitted", `link ${linkId} is not admitted`);
			return { ok: true, snapshot: buildSnapshot(linkId) };
		},
		admitLink: (input) => {
			const sessionErr = checkSession(input.sessionId);
			if (sessionErr !== null) return sessionErr;
			const linkId = nextLinkId();
			links.set(linkId, {
				linkId,
				principalId: input.principalId,
				principalKind: input.principalKind,
				surface: input.surface,
				...(input.label !== undefined ? { label: input.label } : {}),
				connected: true,
				admitted: true,
				inputEligible: input.inputEligible,
				canApprove: input.canApprove,
				canAnswerOperatorOnly: input.canAnswerOperatorOnly,
				canRescueHeadless: input.canRescueHeadless,
				canStop: input.canStop,
			});
			emitControlChanged();
			return { ok: true, linkId, snapshot: buildSnapshot(linkId) };
		},
		updateLinkRights: (input) => {
			const sessionErr = checkSession(input.sessionId);
			if (sessionErr !== null) return sessionErr;
			const link = links.get(input.linkId);
			if (link === undefined || !link.connected) {
				return deny("stale-link", `link ${input.linkId} is not connected`);
			}
			if (input.admitted !== undefined) link.admitted = input.admitted;
			if (input.inputEligible !== undefined) link.inputEligible = input.inputEligible;
			if (input.canApprove !== undefined) link.canApprove = input.canApprove;
			if (input.canAnswerOperatorOnly !== undefined) link.canAnswerOperatorOnly = input.canAnswerOperatorOnly;
			if (input.canRescueHeadless !== undefined) link.canRescueHeadless = input.canRescueHeadless;
			if (input.canStop !== undefined) link.canStop = input.canStop;
			if (!link.admitted) link.connected = false;
			if (grant.state === "held" && grant.linkId === link.linkId && (!link.connected || !link.inputEligible)) {
				grant = {
					state: "reserved",
					lostGrantId: grant.grantId,
					previousPrincipalId: grant.principalId,
				};
			}
			emitControlChanged();
			return { ok: true, control: buildControlView(link.linkId) };
		},
		loseLink: (input) => {
			const sessionErr = checkSession(input.sessionId);
			if (sessionErr !== null) return sessionErr;
			const link = links.get(input.linkId);
			if (link === undefined || !link.connected) {
				return deny("stale-link", `link ${input.linkId} is already disconnected`);
			}
			link.connected = false;
			const wasHolder = grant.state === "held" && grant.linkId === link.linkId;
			if (wasHolder && grant.state === "held") {
				grant = {
					state: "reserved",
					lostGrantId: grant.grantId,
					previousPrincipalId: grant.principalId,
				};
			}
			emitControlChanged();
			return { ok: true, wasHolder };
		},
		handoverControl: (input) => {
			const sessionErr = checkSession(input.sessionId);
			if (sessionErr !== null) return sessionErr;
			if (mode === "headless") {
				return deny("headless-requires-rescue", "headless sessions require explicit rescue, not handover");
			}
			const heldCheck = checkInputGrant({
				sessionId: input.sessionId,
				linkId: input.fromLinkId,
				grantId: input.grantId,
			});
			if (!heldCheck.ok) return heldCheck;
			if (input.toLinkId === input.fromLinkId) {
				return deny("invalid-target", "handover target must be a different live link");
			}
			const target = links.get(input.toLinkId);
			if (!isLiveLink(target)) {
				return deny("invalid-target", `target link ${input.toLinkId} is not connected and admitted`);
			}
			if (!target.inputEligible) {
				return deny("not-eligible", `target link ${input.toLinkId} is not input-eligible`);
			}
			// Retire old grant before issuing a fresh one.
			const freshGrantId = nextGrantId();
			grant = {
				state: "held",
				grantId: freshGrantId,
				linkId: target.linkId,
				principalId: target.principalId,
			};
			emitControlChanged();
			return { ok: true, grantId: freshGrantId, holderLinkId: target.linkId };
		},
		reclaimControl: (input) => {
			const sessionErr = checkSession(input.sessionId);
			if (sessionErr !== null) return sessionErr;
			if (mode === "headless") {
				return deny("headless-requires-rescue", "headless sessions require explicit rescue, not owner reclaim");
			}
			const link = links.get(input.linkId);
			if (link === undefined || !link.connected) return deny("stale-link", `link ${input.linkId} is not connected`);
			if (!link.admitted) return deny("not-admitted", `link ${input.linkId} is not admitted`);
			if (link.principalId !== config.ownerPrincipalId) {
				return deny("not-owner", "only the verified session owner can reclaim control");
			}
			if (!link.inputEligible) {
				return deny("not-eligible", `owner link ${input.linkId} is not input-eligible`);
			}
			if (grant.state !== "reserved") {
				return deny("holder-still-active", "input control is still held; owner reclaim requires confirmed holder loss");
			}
			const freshGrantId = nextGrantId();
			grant = {
				state: "held",
				grantId: freshGrantId,
				linkId: link.linkId,
				principalId: link.principalId,
			};
			emitControlChanged();
			return { ok: true, grantId: freshGrantId, holderLinkId: link.linkId };
		},
		rescueHeadless: (input) => {
			const sessionErr = checkSession(input.sessionId);
			if (sessionErr !== null) return sessionErr;
			if (mode !== "headless" || headlessCaller.status !== "waiting") {
				return deny("not-headless", "only a live watched headless job can be rescued");
			}
			if (!independentHost) {
				return deny("host-not-independent", "host cannot continue independently after headless caller exits");
			}
			const link = links.get(input.linkId);
			if (link === undefined || !link.connected) return deny("stale-link", `link ${input.linkId} is not connected`);
			if (!link.admitted) return deny("not-admitted", `link ${input.linkId} is not admitted`);
			if (link.principalKind !== "human" && link.principalKind !== "panos-agent") {
				return deny("not-authorized", "only an authorized human or Panos agent watching the job can rescue it");
			}
			if (!link.canRescueHeadless) {
				return deny("not-authorized", `link ${input.linkId} is not authorized to rescue a headless job`);
			}
			if (!link.inputEligible) {
				return deny("not-eligible", `link ${input.linkId} is not input-eligible`);
			}
			// Retire the headless job link and grant, replace with the rescuer's fresh grant, and release caller once.
			if (grant.state === "held") {
				const jobLink = links.get(grant.linkId);
				if (jobLink !== undefined && jobLink.principalKind === "headless-job") jobLink.connected = false;
			}
			const freshGrantId = nextGrantId();
			mode = "interactive";
			grant = {
				state: "held",
				grantId: freshGrantId,
				linkId: link.linkId,
				principalId: link.principalId,
			};
			const callerExit = releaseHeadlessCallerOnce(
				"rescued",
				HEADLESS_TAKEOVER_EXIT_CODE,
				formatHeadlessTakeoverNotice(config.sessionId),
			);
			if (callerExit === null) {
				return deny("caller-already-released", "headless caller was already released");
			}
			emitControlChanged();
			return { ok: true, grantId: freshGrantId, holderLinkId: link.linkId, callerExit };
		},
		checkInputGrant,
		submitInput: (input) => {
			const heldCheck = checkInputGrant({
				sessionId: input.sessionId,
				linkId: input.linkId,
				grantId: input.grantId,
			});
			if (!heldCheck.ok) return heldCheck;
			if (input.kind === "interrupt") {
				if (work === "idle") return deny("invalid-work-state", "no active turn to interrupt");
				for (const requestId of [...pendingQuestions.keys()]) {
					pendingQuestions.delete(requestId);
					closedQuestions.set(requestId, "cancelled");
					emitBroadcast(() => ({
						type: "question.closed",
						requestId,
						status: "cancelled",
						answeredBy: input.linkId,
					}));
				}
				for (const requestId of [...pendingApprovals.keys()]) {
					pendingApprovals.delete(requestId);
					closedApprovals.set(requestId, "expired");
					emitBroadcast(() => ({
						type: "approval.closed",
						requestId,
						status: "expired",
					}));
				}
				work = "idle";
				workBeforeDecision = "idle";
				emitBroadcast(() => ({ type: "work.changed", work }));
				emitControlChanged();
				return { ok: true };
			}
			const rawText = input.text;
			if (rawText === undefined || rawText.trim().length === 0) {
				return deny("invalid-input", "input text must be non-empty");
			}
			if (pendingQuestions.size > 0 || pendingApprovals.size > 0 || work === "waiting-decision") {
				return deny("decision-pending", "a pending decision must be settled before sending input");
			}
			const key = input.messageKey ?? `msg-${epoch}-${++messageSeq}`;
			if (messageKeys.has(key)) {
				return deny("duplicate-request", `message key ${key} was already applied`);
			}
			if (input.kind === "message") {
				if (work !== "idle") return deny("invalid-work-state", "turn is already running; steer instead");
				const record: SessionControlMessageRecord = {
					key,
					kind: "message",
					text: rawText,
					linkId: input.linkId,
				};
				messageKeys.add(key);
				messages.push(record);
				work = "running";
				workBeforeDecision = "running";
				emitBroadcast(() => ({ type: "message.added", message: record }));
				emitBroadcast(() => ({ type: "work.changed", work }));
				emitControlChanged();
				return { ok: true, messageKey: key };
			}
			if (work !== "running") return deny("invalid-work-state", "cannot steer while no turn is running");
			const record: SessionControlMessageRecord = {
				key,
				kind: "steer",
				text: rawText,
				linkId: input.linkId,
			};
			messageKeys.add(key);
			messages.push(record);
			emitBroadcast(() => ({ type: "message.added", message: record }));
			return { ok: true, messageKey: key };
		},
		openQuestion: (input) => {
			if (mode === "ended") return deny("session-ended", `session ${config.sessionId} has ended`);
			if (pendingQuestions.has(input.requestId) || closedQuestions.has(input.requestId)) {
				return deny("duplicate-request", `question ${input.requestId} already exists`);
			}
			const question: SessionControlPendingQuestion = {
				requestId: input.requestId,
				operatorOnly: input.operatorOnly === true,
			};
			if (work !== "waiting-decision") workBeforeDecision = work;
			pendingQuestions.set(input.requestId, question);
			work = "waiting-decision";
			emitBroadcast(() => ({ type: "question.opened", question }));
			emitControlChanged();
			return { ok: true, requestId: input.requestId };
		},
		answerQuestion: (input) => {
			const heldCheck = checkInputGrant({
				sessionId: input.sessionId,
				linkId: input.linkId,
				grantId: input.grantId,
			});
			if (!heldCheck.ok) return heldCheck;
			const question = pendingQuestions.get(input.requestId);
			if (question === undefined) {
				return deny("stale-request", `question ${input.requestId} is not pending`);
			}
			const link = links.get(input.linkId);
			if (link === undefined) return deny("stale-link", `link ${input.linkId} is not connected`);
			if (question.operatorOnly && !link.canAnswerOperatorOnly) {
				return deny("operator-only", `question ${input.requestId} is restricted to an authorized operator`);
			}
			if (input.answer.trim().length === 0) {
				return deny("invalid-input", "question answer must be non-empty");
			}
			pendingQuestions.delete(input.requestId);
			closedQuestions.set(input.requestId, "answered");
			emitBroadcast(() => ({
				type: "question.closed",
				requestId: input.requestId,
				status: "answered",
				answeredBy: input.linkId,
			}));
			restoreWorkAfterDecisionClose();
			emitControlChanged();
			return { ok: true, requestId: input.requestId };
		},
		closeQuestion: (input) => {
			if (mode === "ended") return deny("session-ended", `session ${config.sessionId} has ended`);
			if (!pendingQuestions.has(input.requestId)) {
				return deny("stale-request", `question ${input.requestId} is not pending`);
			}
			pendingQuestions.delete(input.requestId);
			closedQuestions.set(input.requestId, input.status);
			emitBroadcast(() => ({
				type: "question.closed",
				requestId: input.requestId,
				status: input.status,
			}));
			restoreWorkAfterDecisionClose();
			emitControlChanged();
			return { ok: true, requestId: input.requestId };
		},
		openApproval: (input) => {
			if (mode === "ended") return deny("session-ended", `session ${config.sessionId} has ended`);
			if (pendingApprovals.has(input.requestId) || closedApprovals.has(input.requestId)) {
				return deny("duplicate-request", `approval ${input.requestId} already exists`);
			}
			const approval: SessionControlPendingApproval = {
				requestId: input.requestId,
				operatorOnly: input.operatorOnly === true,
			};
			if (work !== "waiting-decision") workBeforeDecision = work;
			pendingApprovals.set(input.requestId, approval);
			work = "waiting-decision";
			emitBroadcast(() => ({ type: "approval.opened", approval }));
			emitControlChanged();
			return { ok: true, requestId: input.requestId };
		},
		decideApproval: (input) => {
			const sessionErr = checkSession(input.sessionId);
			if (sessionErr !== null) return sessionErr;
			const link = links.get(input.linkId);
			if (link === undefined || !link.connected) return deny("stale-link", `link ${input.linkId} is not connected`);
			if (!link.admitted) return deny("not-admitted", `link ${input.linkId} is not admitted`);
			// Separate permission check: holding input never adds approval rights.
			if (!link.canApprove) {
				return deny("not-authorized", `link ${input.linkId} does not hold approval rights`);
			}
			const approval = pendingApprovals.get(input.requestId);
			if (approval === undefined) {
				return deny("stale-request", `approval ${input.requestId} is not pending`);
			}
			if (approval.operatorOnly && !link.canAnswerOperatorOnly) {
				return deny("operator-only", `approval ${input.requestId} is restricted to an authorized operator`);
			}
			const status = input.decision === "approve" ? "granted" : "denied";
			pendingApprovals.delete(input.requestId);
			closedApprovals.set(input.requestId, status);
			emitBroadcast(() => ({
				type: "approval.closed",
				requestId: input.requestId,
				status,
				decidedBy: input.linkId,
			}));
			restoreWorkAfterDecisionClose();
			emitControlChanged();
			return { ok: true, requestId: input.requestId };
		},
		closeApproval: (input) => {
			if (mode === "ended") return deny("session-ended", `session ${config.sessionId} has ended`);
			if (!pendingApprovals.has(input.requestId)) {
				return deny("stale-request", `approval ${input.requestId} is not pending`);
			}
			pendingApprovals.delete(input.requestId);
			closedApprovals.set(input.requestId, input.status);
			emitBroadcast(() => ({
				type: "approval.closed",
				requestId: input.requestId,
				status: input.status,
			}));
			restoreWorkAfterDecisionClose();
			emitControlChanged();
			return { ok: true, requestId: input.requestId };
		},
		finishWork: () => {
			if (mode === "ended") return deny("session-ended", `session ${config.sessionId} has ended`);
			if (work !== "running") return deny("invalid-work-state", "no running turn to complete");
			work = "idle";
			workBeforeDecision = "idle";
			if (mode === "headless" && headlessCaller.status === "waiting") {
				const ended = finalizeSessionEnd("headless job completed", {
					reason: "completed",
					exitCode: EXIT_CODES.success,
				});
				return { ok: true, ...ended };
			}
			emitBroadcast(() => ({ type: "work.changed", work }));
			emitControlChanged();
			return { ok: true };
		},
		settleHeadlessCaller: (input) => {
			if (mode === "ended") return deny("session-ended", `session ${config.sessionId} has ended`);
			if (mode !== "headless" || headlessCaller.status !== "waiting") {
				return deny("caller-already-released", "headless caller is not waiting");
			}
			const ended = finalizeSessionEnd(`headless job ${input.reason}`, {
				reason: input.reason,
				exitCode: input.exitCode,
			});
			if (ended.callerExit === undefined) {
				return deny("caller-already-released", "headless caller was already released");
			}
			return { ok: true, callerExit: ended.callerExit };
		},
		stopSession: (input) => {
			const sessionErr = checkSession(input.sessionId);
			if (sessionErr !== null) return sessionErr;
			const link = links.get(input.linkId);
			if (link === undefined || !link.connected) return deny("stale-link", `link ${input.linkId} is not connected`);
			if (!link.admitted) return deny("not-admitted", `link ${input.linkId} is not admitted`);
			if (!link.canStop) return deny("not-authorized", `link ${input.linkId} is not authorized to stop this session`);
			const ended = finalizeSessionEnd(input.reason ?? "stopped by authorized link");
			return { ok: true, ...ended };
		},
		endSession: (reason) => {
			if (mode === "ended") return deny("session-ended", `session ${config.sessionId} has already ended`);
			const ended = finalizeSessionEnd(reason);
			return { ok: true, ...ended };
		},
	};
}
