// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Host-authoritative session control state machine (Landing 3).
 *
 * Tracks only live links, the single input grant slot, and headless caller
 * settlement—never duplicating transcript history or decision storage.
 *
 * Invariants:
 * - Every live session has exactly one input grant slot: either held on one
 *   connected, admitted, input-eligible link, or reserved after holder loss.
 * - Joining, reconnecting, refreshing, or gaining eligibility never transfers
 *   control; only explicit handover by the current holder, verified owner
 *   reclaim after confirmed holder loss, or explicit watched headless rescue
 *   issues a fresh grant.
 * - Input, question answers, approvals, and link-initiated stops all require
 *   the current input grant PLUS their own separate permission check
 *   (`canApprove`, `canStop`, and `canAnswerOperatorOnly` for operator-only).
 * - Headless rescue requires an admitted, eligible, authorized human or Panos
 *   agent already watching a live headless job whose host continues
 *   independently, releasing the waiting CLI caller once with exit 6 and a
 *   one-line stderr notice naming the session ID.
 * - Every rejected or stale action is a strict no-op, and dead links are
 *   removed immediately so a delayed close cannot dislodge a new holder.
 */

import { randomUUID } from "node:crypto";
import { EXIT_CODES } from "./exit-codes.js";
import {
	formatHeadlessTakeoverNotice,
	HEADLESS_TAKEOVER_EXIT_CODE,
	type SessionControlDenialCode,
	type SessionControlLinkSummary,
	type SessionControlMode,
	type SessionControlPermissions,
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

/** Live work/decision facts read from the real host session when projecting `SessionControlView`. */
export interface SessionControlRuntimeFacts {
	readonly work: SessionControlWorkState;
	readonly pendingQuestions: ReadonlyArray<{ readonly requestId: string; readonly operatorOnly?: boolean }>;
	readonly pendingApprovals: ReadonlyArray<{ readonly requestId: string; readonly operatorOnly?: boolean }>;
}

export interface SessionControlMachineConfig {
	readonly sessionId: string;
	readonly ownerPrincipalId: string;
	readonly initialMode: "interactive" | "headless";
	readonly starter: SessionControlLinkConfig;
	/** True only when the host process continues independently after a waiting headless caller exits. */
	readonly independentHost?: boolean;
	/** Optional explicit incarnation id; defaults to a fresh process-restart-safe incarnation per host instance. */
	readonly incarnation?: string;
	/** Reads the host's live work and pending decisions so control projections never duplicate them. */
	readonly readFacts?: () => SessionControlRuntimeFacts;
	/** Notified whenever control state changes; errors thrown by a listener never suppress settlement. */
	readonly onChange?: () => void;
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

export interface SessionControlDenial {
	readonly ok: false;
	readonly code: SessionControlDenialCode;
	readonly reason: string;
}

export type SessionControlResult<T extends Record<string, unknown> = Record<string, never>> =
	| ({ readonly ok: true } & T)
	| SessionControlDenial;

export interface SessionControlStateSnapshot {
	readonly sessionId: string;
	readonly incarnation: string;
	readonly ownerPrincipalId: string;
	readonly mode: SessionControlMode;
	readonly seq: number;
	readonly grant: SessionControlGrant;
	readonly independentHost: boolean;
	readonly headlessCaller: HeadlessCallerState;
	readonly liveLinkIds: ReadonlyArray<string>;
}

export interface SessionControlMachine {
	readonly sessionId: string;
	readonly incarnation: string;
	readonly initialLinkId: string;
	readonly initialGrantId: string;
	state(): SessionControlStateSnapshot;
	controlView(forLinkId?: string, facts?: SessionControlRuntimeFacts): SessionControlView;
	/** Advance view sequence and notify observers when external runtime facts (work/decisions) changed. */
	bumpViewSeq(): void;
	/** Returns the active grantId only when `linkId` currently holds input; otherwise null. */
	/** A machine built before the host's session existed takes the first real id, keeping its links and grants. Returns false unless it is still "pending". */
	adoptSessionId(sessionId: string): boolean;
	grantFor(linkId: string): string | null;
	hasLiveLink(linkId: string): boolean;
	admitLink(
		input: SessionControlLinkConfig & { readonly sessionId: string },
	): SessionControlResult<{ readonly linkId: string; readonly control: SessionControlView }>;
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
	rescueHeadless(input: { readonly sessionId: string; readonly linkId: string }): SessionControlResult<{
		readonly grantId: string;
		readonly holderLinkId: string;
		readonly callerExit: HeadlessCallerExitEvent;
	}>;
	/** Re-check session, live link, exact grantId, and eligibility right before an action takes effect. */
	checkInputGrant(input: {
		readonly sessionId: string;
		readonly linkId: string;
		readonly grantId: string;
	}): SessionControlResult<{ readonly linkId: string; readonly grantId: string }>;
	authorizeInput(input: {
		readonly sessionId: string;
		readonly linkId: string;
		readonly grantId: string;
		readonly kind: "message" | "steer" | "interrupt";
		readonly facts?: SessionControlRuntimeFacts;
	}): SessionControlResult<{ readonly linkId: string; readonly grantId: string }>;
	authorizeQuestionAnswer(input: {
		readonly sessionId: string;
		readonly linkId: string;
		readonly grantId: string;
		readonly operatorOnly?: boolean;
	}): SessionControlResult<{ readonly linkId: string; readonly grantId: string }>;
	authorizeApproval(input: {
		readonly sessionId: string;
		readonly linkId: string;
		readonly grantId: string;
		readonly operatorOnly?: boolean;
	}): SessionControlResult<{ readonly linkId: string; readonly grantId: string }>;
	authorizeStop(input: {
		readonly sessionId: string;
		readonly linkId: string;
		readonly grantId: string;
	}): SessionControlResult<{ readonly linkId: string; readonly grantId: string }>;
	settleHeadlessCaller(input: {
		readonly reason: "completed" | "failed" | "timed_out" | "canceled";
		readonly exitCode: number;
	}): SessionControlResult<{ readonly callerExit: HeadlessCallerExitEvent }>;
	stopSession(input: {
		readonly sessionId: string;
		readonly linkId: string;
		readonly grantId: string;
		readonly reason?: string;
	}): SessionControlResult<{ readonly callerExit?: HeadlessCallerExitEvent }>;
	/** Host process lifecycle shutdown (distinct from link-initiated stop). */
	endSession(reason: string): SessionControlResult<{ readonly callerExit?: HeadlessCallerExitEvent }>;
}

interface LiveLink {
	readonly linkId: string;
	readonly principalId: string;
	readonly principalKind: SessionPrincipalKind;
	readonly surface: SessionLinkSurface;
	readonly label?: string;
	inputEligible: boolean;
	canApprove: boolean;
	canAnswerOperatorOnly: boolean;
	canRescueHeadless: boolean;
	canStop: boolean;
}

interface MachineState {
	readonly config: SessionControlMachineConfig;
	/** "pending" until the host's session exists; then the first real id, once (see adoptSessionId). */
	sessionId: string;
	readonly incarnation: string;
	readonly independentHost: boolean;
	linkSeq: number;
	grantSeq: number;
	seq: number;
	mode: SessionControlMode;
	grant: SessionControlGrant;
	headlessCaller: HeadlessCallerState;
	readonly links: Map<string, LiveLink>;
}

let nextHostIncarnation = 0;

function freshHostIncarnation(): string {
	nextHostIncarnation += 1;
	return `${randomUUID().slice(0, 12)}-${nextHostIncarnation}`;
}

const DEFAULT_FACTS: SessionControlRuntimeFacts = {
	work: "idle",
	pendingQuestions: [],
	pendingApprovals: [],
};

function deny(code: SessionControlDenialCode, reason: string): SessionControlDenial {
	return { ok: false, code, reason };
}

function nextLinkId(m: MachineState): string {
	m.linkSeq += 1;
	return `lnk-${m.incarnation}-${m.linkSeq}`;
}

function nextGrantId(m: MachineState): string {
	m.grantSeq += 1;
	return `g-${m.incarnation}-${m.grantSeq}`;
}

function notifyChanged(m: MachineState): void {
	m.seq += 1;
	if (m.config.onChange === undefined) return;
	try {
		m.config.onChange();
	} catch {
		// A broken viewer callback must never suppress host state or caller settlement.
	}
}

function summarizeLink(m: MachineState, link: LiveLink, heldLinkId: string | null): SessionControlLinkSummary {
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
		holdsInput: heldLinkId === link.linkId,
	};
}

function canLinkRescue(m: MachineState, link: LiveLink): boolean {
	return (
		m.mode === "headless" &&
		m.headlessCaller.status === "waiting" &&
		m.independentHost &&
		link.inputEligible &&
		link.canRescueHeadless &&
		(link.principalKind === "human" || link.principalKind === "panos-agent")
	);
}

function readRuntimeFacts(m: MachineState, override?: SessionControlRuntimeFacts): SessionControlRuntimeFacts {
	if (override !== undefined) return override;
	if (m.config.readFacts !== undefined) return m.config.readFacts();
	return m.mode === "headless" ? { ...DEFAULT_FACTS, work: "running" } : DEFAULT_FACTS;
}

function buildControlView(
	m: MachineState,
	forLinkId?: string,
	factsOverride?: SessionControlRuntimeFacts,
): SessionControlView {
	const facts = m.mode === "ended" ? DEFAULT_FACTS : readRuntimeFacts(m, factsOverride);
	const currentGrant = m.grant;
	const heldLinkId = currentGrant.state === "held" ? currentGrant.linkId : null;
	const liveLinks = [...m.links.values()];
	const holderLink = heldLinkId !== null ? m.links.get(heldLinkId) : undefined;
	const holder = holderLink !== undefined ? summarizeLink(m, holderLink, heldLinkId) : null;
	const viewer = forLinkId !== undefined ? (m.links.get(forLinkId) ?? null) : null;
	const you = viewer !== null ? summarizeLink(m, viewer, heldLinkId) : null;
	const transferTargets =
		m.mode === "interactive" && heldLinkId !== null
			? liveLinks.filter((link) => link.inputEligible && link.linkId !== heldLinkId).map((link) => link.linkId)
			: [];
	const isHolder = viewer !== null && heldLinkId === viewer.linkId;
	const hasPendingDecision =
		facts.work === "waiting-decision" || facts.pendingQuestions.length > 0 || facts.pendingApprovals.length > 0;
	const hasAnswerableQuestion =
		viewer !== null && facts.pendingQuestions.some((q) => q.operatorOnly !== true || viewer.canAnswerOperatorOnly);
	const hasDecidableApproval =
		viewer !== null && facts.pendingApprovals.some((a) => a.operatorOnly !== true || viewer.canAnswerOperatorOnly);
	const permitted: SessionControlPermissions = {
		input: m.mode === "interactive" && isHolder && facts.work === "idle" && !hasPendingDecision,
		steer: m.mode === "interactive" && isHolder && facts.work === "running" && !hasPendingDecision,
		interrupt: m.mode === "interactive" && isHolder && facts.work !== "idle",
		answerQuestion: m.mode === "interactive" && isHolder && hasAnswerableQuestion,
		approve: m.mode === "interactive" && isHolder && viewer.canApprove && hasDecidableApproval,
		handover: m.mode === "interactive" && isHolder && transferTargets.length > 0,
		reclaim:
			m.mode === "interactive" &&
			currentGrant.state === "reserved" &&
			viewer?.inputEligible === true &&
			viewer.principalId === m.config.ownerPrincipalId,
		rescueHeadless: viewer !== null && canLinkRescue(m, viewer),
		stop: m.mode === "interactive" && isHolder && viewer.canStop,
	};
	return {
		seq: m.seq,
		sessionId: m.sessionId,
		mode: m.mode,
		work: facts.work,
		grantState: currentGrant.state,
		holder,
		lostHolderPrincipalId: currentGrant.state === "reserved" ? currentGrant.previousPrincipalId : null,
		you,
		...(isHolder && currentGrant.state === "held" ? { yourGrantId: currentGrant.grantId } : {}),
		links: liveLinks.map((link) => summarizeLink(m, link, heldLinkId)),
		transferTargets,
		permitted,
	};
}

function releaseHeadlessCallerOnce(
	m: MachineState,
	reason: HeadlessCallerExitEvent["reason"],
	exitCode: number,
	notice: string | null,
): HeadlessCallerExitEvent | null {
	if (m.headlessCaller.status !== "waiting") return null;
	const exitEvent: HeadlessCallerExitEvent = {
		sessionId: m.sessionId,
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

function checkSession(m: MachineState, sessionId: string): SessionControlDenial | null {
	if (m.mode === "ended") return deny("session-ended", `session ${m.sessionId} has ended`);
	if (sessionId !== m.sessionId) {
		return deny("session-mismatch", `action targeted session ${sessionId}, not ${m.sessionId}`);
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
	if (link === undefined) return deny("stale-link", `link ${input.linkId} is not connected`);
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
	callerSettlement?: { reason: HeadlessCallerExitEvent["reason"]; exitCode: number },
): { callerExit?: HeadlessCallerExitEvent } {
	m.mode = "ended";
	m.grant = { state: "ended" };
	m.links.clear();
	// Settle waiting caller before firing viewer notifications so a broken observer never suppresses caller exit.
	const callerExit =
		callerSettlement !== undefined
			? releaseHeadlessCallerOnce(m, callerSettlement.reason, callerSettlement.exitCode, null)
			: releaseHeadlessCallerOnce(m, "canceled", EXIT_CODES.sigterm, null);
	notifyChanged(m);
	return callerExit !== null ? { callerExit } : {};
}

/** Resume requires proof the previous owner ended; an unreachable or foreign host is never proof. */
export function canResumeSessionOwner(ownerState: "alive" | "gone" | "foreign" | "unknown", ended: boolean): boolean {
	return ended || ownerState === "gone";
}

export function createSessionControlMachine(config: SessionControlMachineConfig): SessionControlMachine {
	if (!config.starter.inputEligible) {
		throw new Error("initial session starter link must be input-eligible");
	}
	const incarnation = config.incarnation ?? freshHostIncarnation();
	const m: MachineState = {
		config,
		sessionId: config.sessionId,
		incarnation,
		independentHost: config.independentHost === true,
		linkSeq: 0,
		grantSeq: 0,
		seq: 0,
		mode: config.initialMode,
		grant: { state: "ended" },
		headlessCaller:
			config.initialMode === "headless"
				? { status: "waiting", exitCount: 0, lastExit: null }
				: { status: "none", exitCount: 0, lastExit: null },
		links: new Map(),
	};
	const initialLinkId = nextLinkId(m);
	const initialGrantId = nextGrantId(m);
	m.links.set(initialLinkId, {
		linkId: initialLinkId,
		principalId: config.starter.principalId,
		principalKind: config.starter.principalKind,
		surface: config.starter.surface,
		...(config.starter.label !== undefined ? { label: config.starter.label } : {}),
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

	const authorizeStop = (input: {
		readonly sessionId: string;
		readonly linkId: string;
		readonly grantId: string;
	}): SessionControlResult<{ readonly linkId: string; readonly grantId: string }> => {
		const held = checkInputGrant(m, input);
		if (!held.ok) return held;
		const link = m.links.get(input.linkId);
		if (link === undefined) return deny("stale-link", `link ${input.linkId} is not connected`);
		if (!link.canStop) return deny("not-authorized", `link ${input.linkId} is not authorized to stop this session`);
		return held;
	};

	return {
		get sessionId() {
			return m.sessionId;
		},
		incarnation,
		initialLinkId,
		initialGrantId,
		state: () => ({
			sessionId: m.sessionId,
			incarnation,
			ownerPrincipalId: config.ownerPrincipalId,
			mode: m.mode,
			seq: m.seq,
			grant: m.grant,
			independentHost: m.independentHost,
			headlessCaller: m.headlessCaller,
			liveLinkIds: [...m.links.keys()],
		}),
		controlView: (forLinkId, facts) => buildControlView(m, forLinkId, facts),
		bumpViewSeq: () => notifyChanged(m),
		adoptSessionId: (sessionId) => {
			if (m.sessionId !== "pending" || m.mode === "ended") return false;
			m.sessionId = sessionId;
			notifyChanged(m);
			return true;
		},
		grantFor: (linkId) => (m.grant.state === "held" && m.grant.linkId === linkId ? m.grant.grantId : null),
		hasLiveLink: (linkId) => m.links.has(linkId),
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
				inputEligible: input.inputEligible,
				canApprove: input.canApprove,
				canAnswerOperatorOnly: input.canAnswerOperatorOnly,
				canRescueHeadless: input.canRescueHeadless,
				canStop: input.canStop,
			});
			notifyChanged(m);
			return { ok: true, linkId, control: buildControlView(m, linkId) };
		},
		updateLinkRights: (input) => {
			const sessionErr = checkSession(m, input.sessionId);
			if (sessionErr !== null) return sessionErr;
			const link = m.links.get(input.linkId);
			if (link === undefined) return deny("stale-link", `link ${input.linkId} is not connected`);
			const removed = input.admitted === false;
			if (removed) {
				m.links.delete(link.linkId);
			} else {
				if (input.inputEligible !== undefined) link.inputEligible = input.inputEligible;
				if (input.canApprove !== undefined) link.canApprove = input.canApprove;
				if (input.canAnswerOperatorOnly !== undefined) link.canAnswerOperatorOnly = input.canAnswerOperatorOnly;
				if (input.canRescueHeadless !== undefined) link.canRescueHeadless = input.canRescueHeadless;
				if (input.canStop !== undefined) link.canStop = input.canStop;
			}
			if (m.grant.state === "held" && m.grant.linkId === link.linkId && (removed || !link.inputEligible)) {
				m.grant = {
					state: "reserved",
					lostGrantId: m.grant.grantId,
					previousPrincipalId: m.grant.principalId,
				};
			}
			notifyChanged(m);
			return { ok: true, control: buildControlView(m, removed ? undefined : link.linkId) };
		},
		loseLink: (input) => {
			const sessionErr = checkSession(m, input.sessionId);
			if (sessionErr !== null) return sessionErr;
			if (!m.links.delete(input.linkId)) {
				return deny("stale-link", `link ${input.linkId} is already disconnected`);
			}
			const wasHolder = m.grant.state === "held" && m.grant.linkId === input.linkId;
			if (wasHolder && m.grant.state === "held") {
				m.grant = {
					state: "reserved",
					lostGrantId: m.grant.grantId,
					previousPrincipalId: m.grant.principalId,
				};
			}
			notifyChanged(m);
			return { ok: true, wasHolder };
		},
		handoverControl: (input) => {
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
			if (target === undefined) return deny("invalid-target", `target link ${input.toLinkId} is not connected`);
			if (!target.inputEligible) return deny("not-eligible", `target link ${input.toLinkId} is not input-eligible`);
			const freshGrantId = nextGrantId(m);
			m.grant = { state: "held", grantId: freshGrantId, linkId: target.linkId, principalId: target.principalId };
			notifyChanged(m);
			return { ok: true, grantId: freshGrantId, holderLinkId: target.linkId };
		},
		reclaimControl: (input) => {
			const sessionErr = checkSession(m, input.sessionId);
			if (sessionErr !== null) return sessionErr;
			if (m.mode === "headless") {
				return deny("headless-requires-rescue", "headless sessions require explicit rescue, not owner reclaim");
			}
			const link = m.links.get(input.linkId);
			if (link === undefined) return deny("stale-link", `link ${input.linkId} is not connected`);
			if (link.principalId !== m.config.ownerPrincipalId) {
				return deny("not-owner", "only the verified session owner can reclaim control");
			}
			if (!link.inputEligible) return deny("not-eligible", `owner link ${input.linkId} is not input-eligible`);
			if (m.grant.state !== "reserved") {
				return deny("holder-still-active", "input control is still held; owner reclaim requires confirmed holder loss");
			}
			const freshGrantId = nextGrantId(m);
			m.grant = { state: "held", grantId: freshGrantId, linkId: link.linkId, principalId: link.principalId };
			notifyChanged(m);
			return { ok: true, grantId: freshGrantId, holderLinkId: link.linkId };
		},
		rescueHeadless: (input) => {
			const sessionErr = checkSession(m, input.sessionId);
			if (sessionErr !== null) return sessionErr;
			if (m.mode !== "headless" || m.headlessCaller.status !== "waiting") {
				return deny("not-headless", "only a live watched headless job can be rescued");
			}
			if (!m.independentHost) {
				return deny("host-not-independent", "host cannot continue independently after headless caller exits");
			}
			const link = m.links.get(input.linkId);
			if (link === undefined) return deny("stale-link", `link ${input.linkId} is not connected`);
			if (link.principalKind !== "human" && link.principalKind !== "panos-agent") {
				return deny("not-authorized", "only an authorized human or Panos agent watching the job can rescue it");
			}
			if (!link.canRescueHeadless) {
				return deny("not-authorized", `link ${input.linkId} is not authorized to rescue a headless job`);
			}
			if (!link.inputEligible) return deny("not-eligible", `link ${input.linkId} is not input-eligible`);
			if (m.grant.state === "held") {
				const jobLink = m.links.get(m.grant.linkId);
				if (jobLink !== undefined && jobLink.principalKind === "headless-job") m.links.delete(jobLink.linkId);
			}
			const freshGrantId = nextGrantId(m);
			m.mode = "interactive";
			m.grant = { state: "held", grantId: freshGrantId, linkId: link.linkId, principalId: link.principalId };
			const callerExit = releaseHeadlessCallerOnce(
				m,
				"rescued",
				HEADLESS_TAKEOVER_EXIT_CODE,
				formatHeadlessTakeoverNotice(m.sessionId),
			);
			if (callerExit === null) return deny("caller-already-released", "headless caller was already released");
			notifyChanged(m);
			return { ok: true, grantId: freshGrantId, holderLinkId: link.linkId, callerExit };
		},
		checkInputGrant: (input) => checkInputGrant(m, input),
		authorizeInput: (input) => {
			const held = checkInputGrant(m, input);
			if (!held.ok) return held;
			const facts = readRuntimeFacts(m, input.facts);
			if (input.kind === "interrupt") {
				return facts.work === "idle" ? deny("invalid-work-state", "no active turn to interrupt") : held;
			}
			const hasPendingDecision =
				facts.work === "waiting-decision" || facts.pendingQuestions.length > 0 || facts.pendingApprovals.length > 0;
			if (hasPendingDecision) {
				return deny("decision-pending", "a pending decision must be settled before sending input");
			}
			if (input.kind === "message" && facts.work !== "idle") {
				return deny("invalid-work-state", "turn is already running; steer instead");
			}
			if (input.kind === "steer" && facts.work !== "running") {
				return deny("invalid-work-state", "cannot steer while no turn is running");
			}
			return held;
		},
		authorizeQuestionAnswer: (input) => {
			const held = checkInputGrant(m, input);
			if (!held.ok) return held;
			const link = m.links.get(input.linkId);
			if (link === undefined) return deny("stale-link", `link ${input.linkId} is not connected`);
			if (input.operatorOnly === true && !link.canAnswerOperatorOnly) {
				return deny("operator-only", "question is restricted to an authorized operator");
			}
			return held;
		},
		authorizeApproval: (input) => {
			const held = checkInputGrant(m, input);
			if (!held.ok) return held;
			const link = m.links.get(input.linkId);
			if (link === undefined) return deny("stale-link", `link ${input.linkId} is not connected`);
			// Separate permission check: holding input never adds approval rights.
			if (!link.canApprove) return deny("not-authorized", `link ${input.linkId} does not hold approval rights`);
			if (input.operatorOnly === true && !link.canAnswerOperatorOnly) {
				return deny("operator-only", "approval is restricted to an authorized operator");
			}
			return held;
		},
		authorizeStop,
		settleHeadlessCaller: (input) => {
			if (m.mode === "ended") return deny("session-ended", `session ${m.sessionId} has ended`);
			if (m.mode !== "headless" || m.headlessCaller.status !== "waiting") {
				return deny("caller-already-released", "headless caller is not waiting");
			}
			const ended = finalizeSessionEnd(m, { reason: input.reason, exitCode: input.exitCode });
			if (ended.callerExit === undefined) {
				return deny("caller-already-released", "headless caller was already released");
			}
			return { ok: true, callerExit: ended.callerExit };
		},
		stopSession: (input) => {
			const allowed = authorizeStop(input);
			if (!allowed.ok) return allowed;
			const ended = finalizeSessionEnd(m);
			return { ok: true, ...ended };
		},
		endSession: () => {
			if (m.mode === "ended") return deny("session-ended", `session ${m.sessionId} has already ended`);
			const ended = finalizeSessionEnd(m);
			return { ok: true, ...ended };
		},
	};
}
