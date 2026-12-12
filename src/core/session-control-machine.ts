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

interface MachineState {
	readonly config: SessionControlMachineConfig;
	readonly epoch: number;
	readonly independentHost: boolean;
	linkSeq: number;
	grantSeq: number;
	messageSeq: number;
	eventSeq: number;
	mode: SessionControlMode;
	work: SessionControlWorkState;
	workBeforeDecision: "idle" | "running";
	grant: SessionControlGrant;
	headlessCaller: HeadlessCallerState;
	readonly links: Map<string, LiveLink>;
	readonly messages: SessionControlMessageRecord[];
	readonly messageKeys: Set<string>;
	readonly pendingQuestions: Map<string, SessionControlPendingQuestion>;
	readonly closedQuestions: Map<string, "answered" | "cancelled" | "expired">;
	readonly pendingApprovals: Map<string, SessionControlPendingApproval>;
	readonly closedApprovals: Map<string, "granted" | "denied" | "expired">;
}

function deny(code: SessionControlDenialCode, reason: string): SessionControlResult<never> {
	return { ok: false, code, reason };
}

function isLiveLink(link: LiveLink | undefined): link is LiveLink {
	return link !== undefined && link.connected && link.admitted;
}

function nextLinkId(m: MachineState): string {
	m.linkSeq += 1;
	return `lnk-${m.epoch}-${m.linkSeq}`;
}

function nextGrantId(m: MachineState): string {
	m.grantSeq += 1;
	return `g-${m.epoch}-${m.grantSeq}`;
}

function summarizeLink(m: MachineState, link: LiveLink): SessionControlLinkSummary {
	return {
		linkId: link.linkId,
		principalId: link.principalId,
		principalKind: link.principalKind,
		surface: link.surface,
		...(link.label !== undefined ? { label: link.label } : {}),
		isOwner: link.principalId === m.config.ownerPrincipalId,
		inputEligible: link.inputEligible,
		canApprove: link.canApprove,
		canAnswerOperatorOnly: link.canAnswerOperatorOnly,
		canRescueHeadless: link.canRescueHeadless,
		canStop: link.canStop,
		holdsInput: m.grant.state === "held" && m.grant.linkId === link.linkId,
	};
}

function canLinkRescue(m: MachineState, link: LiveLink): boolean {
	return (
		m.mode === "headless" &&
		m.headlessCaller.status === "waiting" &&
		m.independentHost &&
		isLiveLink(link) &&
		link.inputEligible &&
		link.canRescueHeadless &&
		(link.principalKind === "human" || link.principalKind === "panos-agent")
	);
}

function buildControlView(m: MachineState, forLinkId?: string): SessionControlView {
	const liveLinks = [...m.links.values()].filter(isLiveLink);
	const holderLink = m.grant.state === "held" ? m.links.get(m.grant.linkId) : undefined;
	const holder = isLiveLink(holderLink) ? summarizeLink(m, holderLink) : null;
	const viewerLink = forLinkId !== undefined ? m.links.get(forLinkId) : undefined;
	const viewer = isLiveLink(viewerLink) ? viewerLink : null;
	const you = viewer !== null ? summarizeLink(m, viewer) : null;
	const transferTargets =
		m.mode === "interactive" && m.grant.state === "held"
			? liveLinks.filter((link) => link.inputEligible && link.linkId !== m.grant.linkId).map((link) => link.linkId)
			: [];
	const isHolder = viewer !== null && m.grant.state === "held" && m.grant.linkId === viewer.linkId;
	const hasAnswerableQuestion =
		viewer !== null &&
		[...m.pendingQuestions.values()].some((q) => !q.operatorOnly || viewer.canAnswerOperatorOnly);
	const hasDecidableApproval =
		viewer !== null &&
		[...m.pendingApprovals.values()].some((a) => !a.operatorOnly || viewer.canAnswerOperatorOnly);
	const permitted: SessionControlPermissions = {
		input: m.mode === "interactive" && isHolder,
		steer: m.mode === "interactive" && isHolder && m.work === "running",
		interrupt: m.mode === "interactive" && isHolder && m.work !== "idle",
		answerQuestion: m.mode === "interactive" && isHolder && hasAnswerableQuestion,
		approve: m.mode !== "ended" && viewer !== null && viewer.canApprove && hasDecidableApproval,
		handover: m.mode === "interactive" && isHolder && transferTargets.length > 0,
		reclaim:
			m.mode === "interactive" &&
			m.grant.state === "reserved" &&
			viewer !== null &&
			viewer.inputEligible &&
			viewer.principalId === m.config.ownerPrincipalId,
		rescueHeadless: viewer !== null && canLinkRescue(m, viewer),
		stop: m.mode !== "ended" && viewer !== null && viewer.canStop,
	};
	return {
		sessionId: m.config.sessionId,
		mode: m.mode,
		work: m.work,
		grantState: m.grant.state,
		holder,
		lostHolderPrincipalId: m.grant.state === "reserved" ? m.grant.previousPrincipalId : null,
		you,
		links: liveLinks.map((link) => summarizeLink(m, link)),
		transferTargets,
		permitted,
	};
}

function emitBroadcast(m: MachineState, buildBody: (linkId: string) => SessionControlEventBody): void {
	m.eventSeq += 1;
	const seq = m.eventSeq;
	if (m.config.onFrame === undefined) return;
	for (const link of m.links.values()) {
		if (!isLiveLink(link)) continue;
		m.config.onFrame({
			seq,
			sessionId: m.config.sessionId,
			linkId: link.linkId,
			...buildBody(link.linkId),
		});
	}
}

function emitControlChanged(m: MachineState): void {
	emitBroadcast(m, (linkId) => ({ type: "control.changed", control: buildControlView(m, linkId) }));
}

function restoreWorkAfterDecisionClose(m: MachineState): void {
	if (m.pendingQuestions.size === 0 && m.pendingApprovals.size === 0 && m.work === "waiting-decision") {
		m.work = m.workBeforeDecision;
		emitBroadcast(m, () => ({ type: "work.changed", work: m.work }));
	}
}

function releaseHeadlessCallerOnce(
	m: MachineState,
	reason: HeadlessCallerExitEvent["reason"],
	exitCode: number,
	notice: string | null,
): HeadlessCallerExitEvent | null {
	if (m.headlessCaller.status !== "waiting") return null;
	const exitEvent: HeadlessCallerExitEvent = {
		sessionId: m.config.sessionId,
		reason,
		exitCode,
		notice,
	};
	m.headlessCaller = {
		status: "released",
		exitCount: m.headlessCaller.exitCount + 1,
		lastExit: exitEvent,
	};
	m.config.onHeadlessCallerExit?.(exitEvent);
	return exitEvent;
}

function checkSession(m: MachineState, sessionId: string): SessionControlResult<Record<string, never>> | null {
	if (m.mode === "ended") return deny("session-ended", `session ${m.config.sessionId} has ended`);
	if (sessionId !== m.config.sessionId) {
		return deny("session-mismatch", `action targeted session ${sessionId}, not ${m.config.sessionId}`);
	}
	return null;
}

function checkInputGrant(
	m: MachineState,
	input: { readonly sessionId: string; readonly linkId: string; readonly grantId: string },
): SessionControlResult<{ readonly linkId: string; readonly grantId: string }> {
	const sessionErr = checkSession(m, input.sessionId);
	if (sessionErr !== null) return sessionErr;
	const link = m.links.get(input.linkId);
	if (link === undefined || !link.connected) return deny("stale-link", `link ${input.linkId} is not connected`);
	if (!link.admitted) return deny("not-admitted", `link ${input.linkId} is not admitted`);
	if (!link.inputEligible) return deny("not-eligible", `link ${input.linkId} is not input-eligible`);
	if (m.grant.state !== "held") return deny("not-holder", "input control is currently reserved after holder loss");
	if (m.grant.linkId !== input.linkId) return deny("not-holder", `link ${input.linkId} does not hold input control`);
	if (m.grant.grantId !== input.grantId) {
		return deny("stale-grant", `grant ${input.grantId} is no longer the current input grant`);
	}
	return { ok: true, linkId: input.linkId, grantId: input.grantId };
}

function finalizeSessionEnd(
	m: MachineState,
	reason: string,
	callerSettlement?: { reason: HeadlessCallerExitEvent["reason"]; exitCode: number },
): { callerExit?: HeadlessCallerExitEvent } {
	for (const requestId of [...m.pendingQuestions.keys()]) {
		m.pendingQuestions.delete(requestId);
		m.closedQuestions.set(requestId, "cancelled");
	}
	for (const requestId of [...m.pendingApprovals.keys()]) {
		m.pendingApprovals.delete(requestId);
		m.closedApprovals.set(requestId, "expired");
	}
	m.mode = "ended";
	m.work = "idle";
	m.grant = { state: "ended" };
	const liveRecipients = [...m.links.values()].filter(isLiveLink);
	for (const link of m.links.values()) link.connected = false;
	m.eventSeq += 1;
	const seq = m.eventSeq;
	if (m.config.onFrame !== undefined) {
		for (const recipient of liveRecipients) {
			m.config.onFrame({
				seq,
				sessionId: m.config.sessionId,
				linkId: recipient.linkId,
				type: "session.ended",
				reason,
				control: buildControlView(m, recipient.linkId),
			});
		}
	}
	const callerExit =
		callerSettlement !== undefined
			? releaseHeadlessCallerOnce(m, callerSettlement.reason, callerSettlement.exitCode, null)
			: releaseHeadlessCallerOnce(m, "canceled", EXIT_CODES.sigterm, null);
	return callerExit !== null ? { callerExit } : {};
}

function buildSnapshot(m: MachineState, linkId: string): SessionControlSnapshot {
	return {
		type: "snapshot",
		seq: m.eventSeq,
		sessionId: m.config.sessionId,
		linkId,
		control: buildControlView(m, linkId),
		messages: [...m.messages],
		pendingQuestions: [...m.pendingQuestions.values()],
		pendingApprovals: [...m.pendingApprovals.values()],
	};
}

function applyHandover(
	m: MachineState,
	input: { readonly sessionId: string; readonly fromLinkId: string; readonly grantId: string; readonly toLinkId: string },
): SessionControlResult<{ readonly grantId: string; readonly holderLinkId: string }> {
	const sessionErr = checkSession(m, input.sessionId);
	if (sessionErr !== null) return sessionErr;
	if (m.mode === "headless") {
		return deny("headless-requires-rescue", "headless sessions require explicit rescue, not handover");
	}
	const heldCheck = checkInputGrant(m, {
		sessionId: input.sessionId,
		linkId: input.fromLinkId,
		grantId: input.grantId,
	});
	if (!heldCheck.ok) return heldCheck;
	if (input.toLinkId === input.fromLinkId) {
		return deny("invalid-target", "handover target must be a different live link");
	}
	const target = m.links.get(input.toLinkId);
	if (!isLiveLink(target)) {
		return deny("invalid-target", `target link ${input.toLinkId} is not connected and admitted`);
	}
	if (!target.inputEligible) return deny("not-eligible", `target link ${input.toLinkId} is not input-eligible`);
	const freshGrantId = nextGrantId(m);
	m.grant = { state: "held", grantId: freshGrantId, linkId: target.linkId, principalId: target.principalId };
	emitControlChanged(m);
	return { ok: true, grantId: freshGrantId, holderLinkId: target.linkId };
}

function applyReclaim(
	m: MachineState,
	input: { readonly sessionId: string; readonly linkId: string },
): SessionControlResult<{ readonly grantId: string; readonly holderLinkId: string }> {
	const sessionErr = checkSession(m, input.sessionId);
	if (sessionErr !== null) return sessionErr;
	if (m.mode === "headless") {
		return deny("headless-requires-rescue", "headless sessions require explicit rescue, not owner reclaim");
	}
	const link = m.links.get(input.linkId);
	if (link === undefined || !link.connected) return deny("stale-link", `link ${input.linkId} is not connected`);
	if (!link.admitted) return deny("not-admitted", `link ${input.linkId} is not admitted`);
	if (link.principalId !== m.config.ownerPrincipalId) {
		return deny("not-owner", "only the verified session owner can reclaim control");
	}
	if (!link.inputEligible) return deny("not-eligible", `owner link ${input.linkId} is not input-eligible`);
	if (m.grant.state !== "reserved") {
		return deny("holder-still-active", "input control is still held; owner reclaim requires confirmed holder loss");
	}
	const freshGrantId = nextGrantId(m);
	m.grant = { state: "held", grantId: freshGrantId, linkId: link.linkId, principalId: link.principalId };
	emitControlChanged(m);
	return { ok: true, grantId: freshGrantId, holderLinkId: link.linkId };
}

function applyRescueHeadless(
	m: MachineState,
	input: { readonly sessionId: string; readonly linkId: string },
): SessionControlResult<{
	readonly grantId: string;
	readonly holderLinkId: string;
	readonly callerExit: HeadlessCallerExitEvent;
}> {
	const sessionErr = checkSession(m, input.sessionId);
	if (sessionErr !== null) return sessionErr;
	if (m.mode !== "headless" || m.headlessCaller.status !== "waiting") {
		return deny("not-headless", "only a live watched headless job can be rescued");
	}
	if (!m.independentHost) {
		return deny("host-not-independent", "host cannot continue independently after headless caller exits");
	}
	const link = m.links.get(input.linkId);
	if (link === undefined || !link.connected) return deny("stale-link", `link ${input.linkId} is not connected`);
	if (!link.admitted) return deny("not-admitted", `link ${input.linkId} is not admitted`);
	if (link.principalKind !== "human" && link.principalKind !== "panos-agent") {
		return deny("not-authorized", "only an authorized human or Panos agent watching the job can rescue it");
	}
	if (!link.canRescueHeadless) {
		return deny("not-authorized", `link ${input.linkId} is not authorized to rescue a headless job`);
	}
	if (!link.inputEligible) return deny("not-eligible", `link ${input.linkId} is not input-eligible`);
	if (m.grant.state === "held") {
		const jobLink = m.links.get(m.grant.linkId);
		if (jobLink !== undefined && jobLink.principalKind === "headless-job") jobLink.connected = false;
	}
	const freshGrantId = nextGrantId(m);
	m.mode = "interactive";
	m.grant = { state: "held", grantId: freshGrantId, linkId: link.linkId, principalId: link.principalId };
	const callerExit = releaseHeadlessCallerOnce(
		m,
		"rescued",
		HEADLESS_TAKEOVER_EXIT_CODE,
		formatHeadlessTakeoverNotice(m.config.sessionId),
	);
	if (callerExit === null) return deny("caller-already-released", "headless caller was already released");
	emitControlChanged(m);
	return { ok: true, grantId: freshGrantId, holderLinkId: link.linkId, callerExit };
}

function applySubmitInput(
	m: MachineState,
	input: {
		readonly sessionId: string;
		readonly linkId: string;
		readonly grantId: string;
		readonly kind: "message" | "steer" | "interrupt";
		readonly text?: string;
		readonly messageKey?: string;
	},
): SessionControlResult<{ readonly messageKey?: string }> {
	const heldCheck = checkInputGrant(m, {
		sessionId: input.sessionId,
		linkId: input.linkId,
		grantId: input.grantId,
	});
	if (!heldCheck.ok) return heldCheck;
	if (input.kind === "interrupt") {
		if (m.work === "idle") return deny("invalid-work-state", "no active turn to interrupt");
		for (const requestId of [...m.pendingQuestions.keys()]) {
			m.pendingQuestions.delete(requestId);
			m.closedQuestions.set(requestId, "cancelled");
			emitBroadcast(m, () => ({
				type: "question.closed",
				requestId,
				status: "cancelled",
				answeredBy: input.linkId,
			}));
		}
		for (const requestId of [...m.pendingApprovals.keys()]) {
			m.pendingApprovals.delete(requestId);
			m.closedApprovals.set(requestId, "expired");
			emitBroadcast(m, () => ({ type: "approval.closed", requestId, status: "expired" }));
		}
		m.work = "idle";
		m.workBeforeDecision = "idle";
		emitBroadcast(m, () => ({ type: "work.changed", work: m.work }));
		emitControlChanged(m);
		return { ok: true };
	}
	const rawText = input.text;
	if (rawText === undefined || rawText.trim().length === 0) {
		return deny("invalid-input", "input text must be non-empty");
	}
	if (m.pendingQuestions.size > 0 || m.pendingApprovals.size > 0 || m.work === "waiting-decision") {
		return deny("decision-pending", "a pending decision must be settled before sending input");
	}
	const key = input.messageKey ?? `msg-${m.epoch}-${++m.messageSeq}`;
	if (m.messageKeys.has(key)) return deny("duplicate-request", `message key ${key} was already applied`);
	if (input.kind === "message") {
		if (m.work !== "idle") return deny("invalid-work-state", "turn is already running; steer instead");
		const record: SessionControlMessageRecord = { key, kind: "message", text: rawText, linkId: input.linkId };
		m.messageKeys.add(key);
		m.messages.push(record);
		m.work = "running";
		m.workBeforeDecision = "running";
		emitBroadcast(m, () => ({ type: "message.added", message: record }));
		emitBroadcast(m, () => ({ type: "work.changed", work: m.work }));
		emitControlChanged(m);
		return { ok: true, messageKey: key };
	}
	if (m.work !== "running") return deny("invalid-work-state", "cannot steer while no turn is running");
	const record: SessionControlMessageRecord = { key, kind: "steer", text: rawText, linkId: input.linkId };
	m.messageKeys.add(key);
	m.messages.push(record);
	emitBroadcast(m, () => ({ type: "message.added", message: record }));
	return { ok: true, messageKey: key };
}

function applyAnswerQuestion(
	m: MachineState,
	input: {
		readonly sessionId: string;
		readonly linkId: string;
		readonly grantId: string;
		readonly requestId: string;
		readonly answer: string;
	},
): SessionControlResult<{ readonly requestId: string }> {
	const heldCheck = checkInputGrant(m, {
		sessionId: input.sessionId,
		linkId: input.linkId,
		grantId: input.grantId,
	});
	if (!heldCheck.ok) return heldCheck;
	const question = m.pendingQuestions.get(input.requestId);
	if (question === undefined) return deny("stale-request", `question ${input.requestId} is not pending`);
	const link = m.links.get(input.linkId);
	if (link === undefined) return deny("stale-link", `link ${input.linkId} is not connected`);
	if (question.operatorOnly && !link.canAnswerOperatorOnly) {
		return deny("operator-only", `question ${input.requestId} is restricted to an authorized operator`);
	}
	if (input.answer.trim().length === 0) return deny("invalid-input", "question answer must be non-empty");
	m.pendingQuestions.delete(input.requestId);
	m.closedQuestions.set(input.requestId, "answered");
	emitBroadcast(m, () => ({
		type: "question.closed",
		requestId: input.requestId,
		status: "answered",
		answeredBy: input.linkId,
	}));
	restoreWorkAfterDecisionClose(m);
	emitControlChanged(m);
	return { ok: true, requestId: input.requestId };
}

function applyDecideApproval(
	m: MachineState,
	input: {
		readonly sessionId: string;
		readonly linkId: string;
		readonly requestId: string;
		readonly decision: "approve" | "deny";
	},
): SessionControlResult<{ readonly requestId: string }> {
	const sessionErr = checkSession(m, input.sessionId);
	if (sessionErr !== null) return sessionErr;
	const link = m.links.get(input.linkId);
	if (link === undefined || !link.connected) return deny("stale-link", `link ${input.linkId} is not connected`);
	if (!link.admitted) return deny("not-admitted", `link ${input.linkId} is not admitted`);
	// Separate permission check: holding input never adds approval rights.
	if (!link.canApprove) return deny("not-authorized", `link ${input.linkId} does not hold approval rights`);
	const approval = m.pendingApprovals.get(input.requestId);
	if (approval === undefined) return deny("stale-request", `approval ${input.requestId} is not pending`);
	if (approval.operatorOnly && !link.canAnswerOperatorOnly) {
		return deny("operator-only", `approval ${input.requestId} is restricted to an authorized operator`);
	}
	const status = input.decision === "approve" ? "granted" : "denied";
	m.pendingApprovals.delete(input.requestId);
	m.closedApprovals.set(input.requestId, status);
	emitBroadcast(m, () => ({
		type: "approval.closed",
		requestId: input.requestId,
		status,
		decidedBy: input.linkId,
	}));
	restoreWorkAfterDecisionClose(m);
	emitControlChanged(m);
	return { ok: true, requestId: input.requestId };
}

/** Resume requires proof the previous owner ended; an unreachable or foreign host is never proof. */
export function canResumeSessionOwner(ownerState: "alive" | "gone" | "foreign" | "unknown", ended: boolean): boolean {
	return ended || ownerState === "gone";
}

export function createSessionControlMachine(config: SessionControlMachineConfig): SessionControlMachine {
	if (!config.starter.inputEligible) {
		throw new Error("initial session starter link must be input-eligible");
	}
	const startWork: "idle" | "running" = config.initialWork ?? (config.initialMode === "headless" ? "running" : "idle");
	const m: MachineState = {
		config,
		epoch: config.epoch ?? 1,
		independentHost: config.independentHost === true,
		linkSeq: 0,
		grantSeq: 0,
		messageSeq: 0,
		eventSeq: 0,
		mode: config.initialMode,
		work: startWork,
		workBeforeDecision: startWork,
		grant: { state: "ended" },
		headlessCaller:
			config.initialMode === "headless"
				? { status: "waiting", exitCount: 0, lastExit: null }
				: { status: "none", exitCount: 0, lastExit: null },
		links: new Map(),
		messages: [],
		messageKeys: new Set(),
		pendingQuestions: new Map(),
		closedQuestions: new Map(),
		pendingApprovals: new Map(),
		closedApprovals: new Map(),
	};
	const initialLinkId = nextLinkId(m);
	const initialGrantId = nextGrantId(m);
	m.links.set(initialLinkId, {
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
	m.grant = {
		state: "held",
		grantId: initialGrantId,
		linkId: initialLinkId,
		principalId: config.starter.principalId,
	};

	return {
		sessionId: config.sessionId,
		initialLinkId,
		initialGrantId,
		state: () => ({
			sessionId: config.sessionId,
			ownerPrincipalId: config.ownerPrincipalId,
			mode: m.mode,
			work: m.work,
			grant: m.grant,
			independentHost: m.independentHost,
			headlessCaller: m.headlessCaller,
			eventSeq: m.eventSeq,
			messages: [...m.messages],
			pendingQuestions: [...m.pendingQuestions.values()],
			closedQuestions: new Map(m.closedQuestions),
			pendingApprovals: [...m.pendingApprovals.values()],
			closedApprovals: new Map(m.closedApprovals),
		}),
		controlView: (forLinkId) => buildControlView(m, forLinkId),
		grantFor: (linkId) => (m.grant.state === "held" && m.grant.linkId === linkId ? m.grant.grantId : null),
		snapshotFor: (linkId) => {
			if (m.mode === "ended") return deny("session-ended", `session ${config.sessionId} has ended`);
			const link = m.links.get(linkId);
			if (link === undefined || !link.connected) return deny("stale-link", `link ${linkId} is not connected`);
			if (!link.admitted) return deny("not-admitted", `link ${linkId} is not admitted`);
			return { ok: true, snapshot: buildSnapshot(m, linkId) };
		},
		admitLink: (input) => {
			const sessionErr = checkSession(m, input.sessionId);
			if (sessionErr !== null) return sessionErr;
			const linkId = nextLinkId(m);
			m.links.set(linkId, {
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
			emitControlChanged(m);
			return { ok: true, linkId, snapshot: buildSnapshot(m, linkId) };
		},
		updateLinkRights: (input) => {
			const sessionErr = checkSession(m, input.sessionId);
			if (sessionErr !== null) return sessionErr;
			const link = m.links.get(input.linkId);
			if (link === undefined || !link.connected) return deny("stale-link", `link ${input.linkId} is not connected`);
			if (input.admitted !== undefined) link.admitted = input.admitted;
			if (input.inputEligible !== undefined) link.inputEligible = input.inputEligible;
			if (input.canApprove !== undefined) link.canApprove = input.canApprove;
			if (input.canAnswerOperatorOnly !== undefined) link.canAnswerOperatorOnly = input.canAnswerOperatorOnly;
			if (input.canRescueHeadless !== undefined) link.canRescueHeadless = input.canRescueHeadless;
			if (input.canStop !== undefined) link.canStop = input.canStop;
			if (!link.admitted) link.connected = false;
			if (m.grant.state === "held" && m.grant.linkId === link.linkId && (!link.connected || !link.inputEligible)) {
				m.grant = {
					state: "reserved",
					lostGrantId: m.grant.grantId,
					previousPrincipalId: m.grant.principalId,
				};
			}
			emitControlChanged(m);
			return { ok: true, control: buildControlView(m, link.linkId) };
		},
		loseLink: (input) => {
			const sessionErr = checkSession(m, input.sessionId);
			if (sessionErr !== null) return sessionErr;
			const link = m.links.get(input.linkId);
			if (link === undefined || !link.connected) return deny("stale-link", `link ${input.linkId} is already disconnected`);
			link.connected = false;
			const wasHolder = m.grant.state === "held" && m.grant.linkId === link.linkId;
			if (wasHolder && m.grant.state === "held") {
				m.grant = {
					state: "reserved",
					lostGrantId: m.grant.grantId,
					previousPrincipalId: m.grant.principalId,
				};
			}
			emitControlChanged(m);
			return { ok: true, wasHolder };
		},
		handoverControl: (input) => applyHandover(m, input),
		reclaimControl: (input) => applyReclaim(m, input),
		rescueHeadless: (input) => applyRescueHeadless(m, input),
		checkInputGrant: (input) => checkInputGrant(m, input),
		submitInput: (input) => applySubmitInput(m, input),
		openQuestion: (input) => {
			if (m.mode === "ended") return deny("session-ended", `session ${config.sessionId} has ended`);
			if (m.pendingQuestions.has(input.requestId) || m.closedQuestions.has(input.requestId)) {
				return deny("duplicate-request", `question ${input.requestId} already exists`);
			}
			const question: SessionControlPendingQuestion = {
				requestId: input.requestId,
				operatorOnly: input.operatorOnly === true,
			};
			if (m.work !== "waiting-decision") m.workBeforeDecision = m.work;
			m.pendingQuestions.set(input.requestId, question);
			m.work = "waiting-decision";
			emitBroadcast(m, () => ({ type: "question.opened", question }));
			emitControlChanged(m);
			return { ok: true, requestId: input.requestId };
		},
		answerQuestion: (input) => applyAnswerQuestion(m, input),
		closeQuestion: (input) => {
			if (m.mode === "ended") return deny("session-ended", `session ${config.sessionId} has ended`);
			if (!m.pendingQuestions.has(input.requestId)) {
				return deny("stale-request", `question ${input.requestId} is not pending`);
			}
			m.pendingQuestions.delete(input.requestId);
			m.closedQuestions.set(input.requestId, input.status);
			emitBroadcast(m, () => ({ type: "question.closed", requestId: input.requestId, status: input.status }));
			restoreWorkAfterDecisionClose(m);
			emitControlChanged(m);
			return { ok: true, requestId: input.requestId };
		},
		openApproval: (input) => {
			if (m.mode === "ended") return deny("session-ended", `session ${config.sessionId} has ended`);
			if (m.pendingApprovals.has(input.requestId) || m.closedApprovals.has(input.requestId)) {
				return deny("duplicate-request", `approval ${input.requestId} already exists`);
			}
			const approval: SessionControlPendingApproval = {
				requestId: input.requestId,
				operatorOnly: input.operatorOnly === true,
			};
			if (m.work !== "waiting-decision") m.workBeforeDecision = m.work;
			m.pendingApprovals.set(input.requestId, approval);
			m.work = "waiting-decision";
			emitBroadcast(m, () => ({ type: "approval.opened", approval }));
			emitControlChanged(m);
			return { ok: true, requestId: input.requestId };
		},
		decideApproval: (input) => applyDecideApproval(m, input),
		closeApproval: (input) => {
			if (m.mode === "ended") return deny("session-ended", `session ${config.sessionId} has ended`);
			if (!m.pendingApprovals.has(input.requestId)) {
				return deny("stale-request", `approval ${input.requestId} is not pending`);
			}
			m.pendingApprovals.delete(input.requestId);
			m.closedApprovals.set(input.requestId, input.status);
			emitBroadcast(m, () => ({ type: "approval.closed", requestId: input.requestId, status: input.status }));
			restoreWorkAfterDecisionClose(m);
			emitControlChanged(m);
			return { ok: true, requestId: input.requestId };
		},
		finishWork: () => {
			if (m.mode === "ended") return deny("session-ended", `session ${config.sessionId} has ended`);
			if (m.work !== "running") return deny("invalid-work-state", "no running turn to complete");
			m.work = "idle";
			m.workBeforeDecision = "idle";
			if (m.mode === "headless" && m.headlessCaller.status === "waiting") {
				const ended = finalizeSessionEnd(m, "headless job completed", {
					reason: "completed",
					exitCode: EXIT_CODES.success,
				});
				return { ok: true, ...ended };
			}
			emitBroadcast(m, () => ({ type: "work.changed", work: m.work }));
			emitControlChanged(m);
			return { ok: true };
		},
		settleHeadlessCaller: (input) => {
			if (m.mode === "ended") return deny("session-ended", `session ${config.sessionId} has ended`);
			if (m.mode !== "headless" || m.headlessCaller.status !== "waiting") {
				return deny("caller-already-released", "headless caller is not waiting");
			}
			const ended = finalizeSessionEnd(m, `headless job ${input.reason}`, {
				reason: input.reason,
				exitCode: input.exitCode,
			});
			if (ended.callerExit === undefined) {
				return deny("caller-already-released", "headless caller was already released");
			}
			return { ok: true, callerExit: ended.callerExit };
		},
		stopSession: (input) => {
			const sessionErr = checkSession(m, input.sessionId);
			if (sessionErr !== null) return sessionErr;
			const link = m.links.get(input.linkId);
			if (link === undefined || !link.connected) return deny("stale-link", `link ${input.linkId} is not connected`);
			if (!link.admitted) return deny("not-admitted", `link ${input.linkId} is not admitted`);
			if (!link.canStop) return deny("not-authorized", `link ${input.linkId} is not authorized to stop this session`);
			const ended = finalizeSessionEnd(m, input.reason ?? "stopped by authorized link");
			return { ok: true, ...ended };
		},
		endSession: (reason) => {
			if (m.mode === "ended") return deny("session-ended", `session ${config.sessionId} has already ended`);
			const ended = finalizeSessionEnd(m, reason);
			return { ok: true, ...ended };
		},
	};
}
