// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Maintainer-approved exhaustive breadth-first model check for Sessions 3
 * Slice 1 host session control (one test file, zero mocks of the logic under test).
 *
 * Exercises the real production modules:
 * - `createSessionControlMachine` & `canResumeSessionOwner` (`src/core/session-control-machine.ts`)
 * - `foldSessionControlView`, `HEADLESS_TAKEOVER_EXIT_CODE`, `formatHeadlessTakeoverNotice` (`src/core/views/session-control.ts`)
 * - `createAttachHost` (`src/domains/attach/host.ts`) & `createAttachClientView`/`applyAttachEvent`/`attachInputCommand` (`src/domains/attach/client.ts`)
 *
 * Enumerates every reachable equivalence-class state breadth-first from both
 * initial states (`interactive` and `headless`) with no depth limit, verifying
 * that every expected-valid transition succeeds, every forbidden/repeated/
 * stale-link/stale-grant/round-trip/watcher-handover/wrong-id action is denied
 * without mutating state before visited-state pruning, and every waiting state
 * makes progress, printing the shortest failing trace on any violation.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	canResumeSessionOwner,
	createSessionControlMachine,
	type HeadlessCallerExitEvent,
	type SessionControlLinkConfig,
	type SessionControlMachine,
	type SessionControlRuntimeFacts,
} from "../../src/core/session-control-machine.js";
import {
	foldSessionControlView,
	formatHeadlessTakeoverNotice,
	HEADLESS_TAKEOVER_EXIT_CODE,
	type SessionControlView,
} from "../../src/core/views/session-control.js";
import { applyAttachEvent, attachInputCommand, createAttachClientView } from "../../src/domains/attach/client.js";
import { createAttachHost } from "../../src/domains/attach/host.js";
import {
	ATTACH_PROTOCOL_VERSION,
	type AttachApprovalView,
	type AttachQuestionView,
	attachQuestionView,
	parseAttachEvent,
} from "../../src/domains/attach/protocol.js";
import { ApplicationInputTuiAltScreen, type Terminal } from "../../src/engine/tui.js";
import { composeAskUserKeyScreens } from "../../src/interactive/application/overlays.js";
import {
	type AskUserClosedQuestion,
	createOverlayAskUserLifecycle,
} from "../../src/interactive/overlay-ask-user-lifecycle.js";
import type { OverlayState } from "../../src/interactive/overlay-key-routing.js";
import { openAskUserOverlay } from "../../src/interactive/overlays/ask-user.js";

const SESSION_ID = "sess-walk-1";
const OTHER_SESSION_ID = "sess-other-9";

type Actor = "O" | "P1" | "P2";
type P1Tier = "watch" | "elig" | "full";
type P2Tier = "watch" | "agent";
type DecisionKind = "none" | "q-norm" | "q-op" | "a-norm" | "a-op";
type HeadlessOrdinaryReason = "completed" | "failed" | "timed_out" | "canceled";

type WalkAction =
	| { readonly op: "admit"; readonly actor: Actor }
	| { readonly op: "lose"; readonly actor: Actor }
	| { readonly op: "set-p1-tier"; readonly tier: P1Tier }
	| { readonly op: "set-p2-tier"; readonly tier: P2Tier }
	| { readonly op: "handover"; readonly from: Actor; readonly to: Actor }
	| { readonly op: "reclaim"; readonly actor: Actor }
	| { readonly op: "rescue"; readonly actor: Actor }
	| { readonly op: "start-work"; readonly actor: Actor }
	| { readonly op: "finish-work" }
	| { readonly op: "interrupt"; readonly actor: Actor }
	| { readonly op: "open-decision"; readonly kind: Exclude<DecisionKind, "none"> }
	| { readonly op: "resolve-decision"; readonly actor: Actor }
	| { readonly op: "expire-decision" }
	| { readonly op: "settle-headless"; readonly reason: HeadlessOrdinaryReason }
	| { readonly op: "stop"; readonly actor: Actor };

function formatAction(action: WalkAction): string {
	switch (action.op) {
		case "admit":
			return `admit(${action.actor})`;
		case "lose":
			return `lose(${action.actor})`;
		case "set-p1-tier":
			return `setP1Tier(${action.tier})`;
		case "set-p2-tier":
			return `setP2Tier(${action.tier})`;
		case "handover":
			return `handover(${action.from}->${action.to})`;
		case "reclaim":
			return `reclaim(${action.actor})`;
		case "rescue":
			return `rescue(${action.actor})`;
		case "start-work":
			return `startWork(${action.actor})`;
		case "finish-work":
			return "finishWork()";
		case "interrupt":
			return `interrupt(${action.actor})`;
		case "open-decision":
			return `openDecision(${action.kind})`;
		case "resolve-decision":
			return `resolveDecision(${action.actor})`;
		case "expire-decision":
			return "expireDecision()";
		case "settle-headless":
			return `settleHeadless(${action.reason})`;
		case "stop":
			return `stop(${action.actor})`;
	}
}

function formatTrace(
	initialMode: "interactive" | "headless",
	path: readonly WalkAction[],
	failingStep?: string,
): string {
	const steps = path.map((step, i) => `  ${i + 1}. ${formatAction(step)}`);
	if (failingStep !== undefined) steps.push(`  FAIL -> ${failingStep}`);
	return `Shortest trace from initialMode=${initialMode} (length ${path.length}):\n${steps.join("\n")}`;
}

interface ActorSlot {
	liveLinkId: string | null;
	staleLinkId: string | null;
	staleGrantId: string | null;
	/** Stale grant captured specifically on the CURRENT live link before control left and returned. */
	sameLinkStaleGrantId: string | null;
	foldedView: SessionControlView | null;
}

interface Harness {
	readonly initialMode: "interactive" | "headless";
	readonly machine: SessionControlMachine;
	readonly callerExits: HeadlessCallerExitEvent[];
	readonly actors: Record<Actor, ActorSlot>;
	p1Tier: P1Tier;
	p2Tier: P2Tier;
	work: "idle" | "running";
	decision: DecisionKind;
	decisionSeq: number;
	activeRequestId: string | null;
	closedRequestId: string | null;
	settledDecisionIds: Set<string>;
	facts(): SessionControlRuntimeFacts;
	canonicalKey(): string;
	currentHolderActor(): Actor | "job" | "reserved" | "ended";
}

function linkConfigFor(actor: Actor, p1Tier: P1Tier, p2Tier: P2Tier): SessionControlLinkConfig {
	if (actor === "O") {
		return {
			principalId: "owner",
			principalKind: "human",
			surface: "tui",
			label: "owner",
			inputEligible: true,
			canApprove: true,
			canAnswerOperatorOnly: true,
			canRescueHeadless: true,
			canStop: true,
		};
	}
	if (actor === "P1") {
		return {
			principalId: "peer1",
			principalKind: "human",
			surface: "attach",
			label: "peer1",
			inputEligible: p1Tier !== "watch",
			canApprove: p1Tier === "full",
			canAnswerOperatorOnly: false,
			canRescueHeadless: p1Tier === "full",
			canStop: p1Tier === "full",
		};
	}
	return {
		principalId: "peer2",
		principalKind: "panos-agent",
		surface: "acp",
		label: "peer2",
		inputEligible: p2Tier === "agent",
		canApprove: false,
		canAnswerOperatorOnly: false,
		canRescueHeadless: p2Tier === "agent",
		canStop: false,
	};
}

function ordinaryExitCode(reason: HeadlessOrdinaryReason): number {
	switch (reason) {
		case "completed":
			return 0;
		case "failed":
			return 1;
		case "timed_out":
			return 124;
		case "canceled":
			return 130;
	}
}

function createHarness(initialMode: "interactive" | "headless"): Harness {
	const callerExits: HeadlessCallerExitEvent[] = [];
	const settledDecisionIds = new Set<string>();
	const actors: Record<Actor, ActorSlot> = {
		O: { liveLinkId: null, staleLinkId: null, staleGrantId: null, sameLinkStaleGrantId: null, foldedView: null },
		P1: { liveLinkId: null, staleLinkId: null, staleGrantId: null, sameLinkStaleGrantId: null, foldedView: null },
		P2: { liveLinkId: null, staleLinkId: null, staleGrantId: null, sameLinkStaleGrantId: null, foldedView: null },
	};
	let p1Tier: P1Tier = "watch";
	let p2Tier: P2Tier = "watch";
	let work: "idle" | "running" = initialMode === "headless" ? "running" : "idle";
	let decision: DecisionKind = "none";
	let decisionSeq = 0;
	let activeRequestId: string | null = null;
	let closedRequestId: string | null = null;

	const facts = (): SessionControlRuntimeFacts => {
		const pendingQuestions =
			activeRequestId !== null && (decision === "q-norm" || decision === "q-op")
				? [{ requestId: activeRequestId, ...(decision === "q-op" ? { operatorOnly: true } : {}) }]
				: [];
		const pendingApprovals =
			activeRequestId !== null && (decision === "a-norm" || decision === "a-op")
				? [{ requestId: activeRequestId, ...(decision === "a-op" ? { operatorOnly: true } : {}) }]
				: [];
		return {
			work: pendingQuestions.length > 0 || pendingApprovals.length > 0 ? "waiting-decision" : work,
			pendingQuestions,
			pendingApprovals,
		};
	};

	const machine = createSessionControlMachine({
		sessionId: SESSION_ID,
		ownerPrincipalId: "owner",
		initialMode,
		independentHost: true,
		starter:
			initialMode === "interactive"
				? linkConfigFor("O", p1Tier, p2Tier)
				: {
						principalId: "headless-job",
						principalKind: "headless-job",
						surface: "headless",
						label: "job",
						inputEligible: true,
						canApprove: false,
						canAnswerOperatorOnly: false,
						canRescueHeadless: false,
						canStop: false,
					},
		readFacts: facts,
		onHeadlessCallerExit: (event) => {
			callerExits.push(event);
		},
	});

	if (initialMode === "interactive") {
		actors.O.liveLinkId = machine.initialLinkId;
		actors.O.foldedView = foldSessionControlView(
			null,
			machine.controlView(machine.initialLinkId),
			SESSION_ID,
			machine.initialLinkId,
		);
	}

	const currentHolderActor = (): Actor | "job" | "reserved" | "ended" => {
		const st = machine.state();
		if (st.grant.state === "ended") return "ended";
		if (st.grant.state === "reserved") return "reserved";
		for (const a of ["O", "P1", "P2"] as const) {
			if (actors[a].liveLinkId === st.grant.linkId) return a;
		}
		return "job";
	};

	const canonicalKey = (): string => {
		const st = machine.state();
		const holder = currentHolderActor();
		const actorCode = (a: Actor): string => {
			const slot = actors[a];
			const conn = slot.liveLinkId !== null ? "L" : slot.staleLinkId !== null ? "S" : "A";
			const tier = a === "O" ? "O" : a === "P1" ? p1Tier : p2Tier;
			const sg = slot.sameLinkStaleGrantId !== null ? "R" : slot.staleGrantId !== null ? "G" : "-";
			return `${conn}:${tier}:${sg}`;
		};
		const caller =
			st.headlessCaller.status === "released"
				? `rel-${st.headlessCaller.lastExit?.reason ?? "unknown"}`
				: st.headlessCaller.status;
		return [
			st.mode,
			work,
			holder,
			caller,
			decision,
			closedRequestId !== null ? "C" : "-",
			actorCode("O"),
			actorCode("P1"),
			actorCode("P2"),
		].join("|");
	};

	return {
		initialMode,
		machine,
		callerExits,
		actors,
		settledDecisionIds,
		get p1Tier() {
			return p1Tier;
		},
		set p1Tier(v: P1Tier) {
			p1Tier = v;
		},
		get p2Tier() {
			return p2Tier;
		},
		set p2Tier(v: P2Tier) {
			p2Tier = v;
		},
		get work() {
			return work;
		},
		set work(v: "idle" | "running") {
			work = v;
		},
		get decision() {
			return decision;
		},
		set decision(v: DecisionKind) {
			decision = v;
		},
		get decisionSeq() {
			return decisionSeq;
		},
		set decisionSeq(v: number) {
			decisionSeq = v;
		},
		get activeRequestId() {
			return activeRequestId;
		},
		set activeRequestId(v: string | null) {
			activeRequestId = v;
		},
		get closedRequestId() {
			return closedRequestId;
		},
		set closedRequestId(v: string | null) {
			closedRequestId = v;
		},
		facts,
		canonicalKey,
		currentHolderActor,
	};
}

function recordLostGrant(h: Harness, previousGrant: ReturnType<SessionControlMachine["state"]>["grant"]): void {
	if (previousGrant.state !== "held") return;
	const currentGrant = h.machine.state().grant;
	if (currentGrant.state === "held" && currentGrant.grantId === previousGrant.grantId) return;
	for (const a of ["O", "P1", "P2"] as const) {
		const slot = h.actors[a];
		if (slot.liveLinkId === previousGrant.linkId) {
			slot.staleGrantId = previousGrant.grantId;
			slot.sameLinkStaleGrantId = previousGrant.grantId;
		} else if (slot.staleLinkId === previousGrant.linkId) {
			slot.staleGrantId = previousGrant.grantId;
		}
	}
}

function syncFoldedViews(h: Harness, path: readonly WalkAction[]): void {
	const trace = () => formatTrace(h.initialMode, path, "syncFoldedViews");
	for (const a of ["O", "P1", "P2"] as const) {
		const slot = h.actors[a];
		if (slot.liveLinkId === null) continue;
		const fresh = h.machine.controlView(slot.liveLinkId);
		const prev = slot.foldedView;
		const next = foldSessionControlView(prev, fresh, SESSION_ID, slot.liveLinkId);
		assert.notEqual(next, null, `folded view must exist for live link ${a}\n${trace()}`);
		if (prev === null || fresh.seq > prev.seq) {
			assert.deepEqual(next, fresh, `folded view must converge on newer seq for ${a}\n${trace()}`);
		}
		// Equal-seq late frame must NOT overwrite or roll back.
		const equalSeqMutated: SessionControlView = {
			...fresh,
			work: fresh.work === "idle" ? "running" : "idle",
		};
		const afterEqual = foldSessionControlView(next, equalSeqMutated, SESSION_ID, slot.liveLinkId);
		assert.deepEqual(afterEqual, next, `equal-seq frame rolled back view for ${a}\n${trace()}`);
		// Foreign session frame must be ignored.
		const foreignFrame: SessionControlView = { ...fresh, seq: fresh.seq + 10, sessionId: OTHER_SESSION_ID };
		assert.deepEqual(
			foldSessionControlView(next, foreignFrame, SESSION_ID, slot.liveLinkId),
			next,
			`foreign session frame altered view for ${a}\n${trace()}`,
		);
		slot.foldedView = next;
	}
}

/** Independent specification oracle: whether `action` MUST succeed from state `h`. */
function expectedSuccess(h: Harness, action: WalkAction): boolean {
	const st = h.machine.state();
	if (st.mode === "ended") return false;
	switch (action.op) {
		case "admit":
			return h.actors[action.actor].liveLinkId === null;
		case "lose":
			return h.actors[action.actor].liveLinkId !== null;
		case "set-p1-tier":
			return h.actors.P1.liveLinkId !== null && h.p1Tier !== action.tier;
		case "set-p2-tier":
			return h.actors.P2.liveLinkId !== null && h.p2Tier !== action.tier;
		case "handover": {
			if (st.mode !== "interactive" || st.grant.state !== "held") return false;
			const fromId = h.actors[action.from].liveLinkId;
			const toId = h.actors[action.to].liveLinkId;
			if (fromId === null || toId === null || fromId === toId || st.grant.linkId !== fromId) return false;
			return linkConfigFor(action.to, h.p1Tier, h.p2Tier).inputEligible;
		}
		case "reclaim":
			return (
				st.mode === "interactive" && st.grant.state === "reserved" && action.actor === "O" && h.actors.O.liveLinkId !== null
			);
		case "rescue": {
			if (st.mode !== "headless" || st.headlessCaller.status !== "waiting") return false;
			if (h.actors[action.actor].liveLinkId === null) return false;
			const cfg = linkConfigFor(action.actor, h.p1Tier, h.p2Tier);
			return cfg.inputEligible && cfg.canRescueHeadless;
		}
		case "start-work": {
			const id = h.actors[action.actor].liveLinkId;
			return (
				st.mode === "interactive" &&
				st.grant.state === "held" &&
				id !== null &&
				st.grant.linkId === id &&
				h.work === "idle" &&
				h.decision === "none"
			);
		}
		case "finish-work":
			return h.work === "running" && h.decision === "none";
		case "interrupt": {
			const id = h.actors[action.actor].liveLinkId;
			return (
				st.grant.state === "held" &&
				id !== null &&
				st.grant.linkId === id &&
				(h.work === "running" || h.decision !== "none")
			);
		}
		case "open-decision":
			return h.work === "running" && h.decision === "none";
		case "resolve-decision": {
			const id = h.actors[action.actor].liveLinkId;
			if (st.grant.state !== "held" || id === null || st.grant.linkId !== id || h.decision === "none") return false;
			const cfg = linkConfigFor(action.actor, h.p1Tier, h.p2Tier);
			const isApproval = h.decision === "a-norm" || h.decision === "a-op";
			const operatorOnly = h.decision === "q-op" || h.decision === "a-op";
			if (isApproval && !cfg.canApprove) return false;
			if (operatorOnly && !cfg.canAnswerOperatorOnly) return false;
			return true;
		}
		case "expire-decision":
			return h.decision !== "none" && h.activeRequestId !== null;
		case "settle-headless":
			return st.mode === "headless" && st.headlessCaller.status === "waiting";
		case "stop": {
			const id = h.actors[action.actor].liveLinkId;
			if (st.grant.state !== "held" || id === null || st.grant.linkId !== id) return false;
			return linkConfigFor(action.actor, h.p1Tier, h.p2Tier).canStop;
		}
	}
}

function applyAction(h: Harness, action: WalkAction): boolean {
	const beforeGrant = h.machine.state().grant;
	switch (action.op) {
		case "admit": {
			const slot = h.actors[action.actor];
			if (slot.liveLinkId !== null) return false;
			const cfg = linkConfigFor(action.actor, h.p1Tier, h.p2Tier);
			const res = h.machine.admitLink({ sessionId: SESSION_ID, ...cfg });
			if (!res.ok) return false;
			slot.liveLinkId = res.linkId;
			slot.sameLinkStaleGrantId = null;
			slot.foldedView = foldSessionControlView(null, res.control, SESSION_ID, res.linkId);
			return true;
		}
		case "lose": {
			const slot = h.actors[action.actor];
			if (slot.liveLinkId === null) return false;
			const lostId = slot.liveLinkId;
			const res = h.machine.loseLink({ sessionId: SESSION_ID, linkId: lostId });
			if (!res.ok) return false;
			slot.staleLinkId = lostId;
			slot.liveLinkId = null;
			slot.sameLinkStaleGrantId = null;
			slot.foldedView = null;
			recordLostGrant(h, beforeGrant);
			return true;
		}
		case "set-p1-tier": {
			const slot = h.actors.P1;
			if (slot.liveLinkId === null || h.p1Tier === action.tier) return false;
			h.p1Tier = action.tier;
			const cfg = linkConfigFor("P1", h.p1Tier, h.p2Tier);
			const res = h.machine.updateLinkRights({
				sessionId: SESSION_ID,
				linkId: slot.liveLinkId,
				inputEligible: cfg.inputEligible,
				canApprove: cfg.canApprove,
				canRescueHeadless: cfg.canRescueHeadless,
				canStop: cfg.canStop,
			});
			if (!res.ok) return false;
			if (h.machine.state().grant.state !== "held") recordLostGrant(h, beforeGrant);
			return true;
		}
		case "set-p2-tier": {
			const slot = h.actors.P2;
			if (slot.liveLinkId === null || h.p2Tier === action.tier) return false;
			h.p2Tier = action.tier;
			const cfg = linkConfigFor("P2", h.p1Tier, h.p2Tier);
			const res = h.machine.updateLinkRights({
				sessionId: SESSION_ID,
				linkId: slot.liveLinkId,
				inputEligible: cfg.inputEligible,
				canRescueHeadless: cfg.canRescueHeadless,
			});
			if (!res.ok) return false;
			if (h.machine.state().grant.state !== "held") recordLostGrant(h, beforeGrant);
			return true;
		}
		case "handover": {
			const fromSlot = h.actors[action.from];
			const toSlot = h.actors[action.to];
			if (fromSlot.liveLinkId === null || toSlot.liveLinkId === null) return false;
			const grantId = h.machine.grantFor(fromSlot.liveLinkId);
			if (grantId === null) return false;
			const res = h.machine.handoverControl({
				sessionId: SESSION_ID,
				fromLinkId: fromSlot.liveLinkId,
				grantId,
				toLinkId: toSlot.liveLinkId,
			});
			if (!res.ok) return false;
			recordLostGrant(h, beforeGrant);
			return true;
		}
		case "reclaim": {
			const slot = h.actors[action.actor];
			if (slot.liveLinkId === null) return false;
			const res = h.machine.reclaimControl({ sessionId: SESSION_ID, linkId: slot.liveLinkId });
			return res.ok;
		}
		case "rescue": {
			const slot = h.actors[action.actor];
			if (slot.liveLinkId === null) return false;
			const res = h.machine.rescueHeadless({ sessionId: SESSION_ID, linkId: slot.liveLinkId });
			return res.ok;
		}
		case "start-work": {
			const slot = h.actors[action.actor];
			if (slot.liveLinkId === null) return false;
			const grantId = h.machine.grantFor(slot.liveLinkId);
			if (grantId === null) return false;
			const auth = h.machine.authorizeInput({
				sessionId: SESSION_ID,
				linkId: slot.liveLinkId,
				grantId,
				kind: "message",
			});
			if (!auth.ok) return false;
			h.work = "running";
			h.machine.bumpViewSeq();
			return true;
		}
		case "finish-work": {
			if (h.machine.state().mode === "ended" || h.work !== "running" || h.decision !== "none") return false;
			h.work = "idle";
			if (h.machine.state().mode === "headless") {
				h.machine.settleHeadlessCaller({ reason: "completed", exitCode: 0 });
			} else {
				h.machine.bumpViewSeq();
			}
			return true;
		}
		case "interrupt": {
			const slot = h.actors[action.actor];
			if (slot.liveLinkId === null) return false;
			const grantId = h.machine.grantFor(slot.liveLinkId);
			if (grantId === null) return false;
			const auth = h.machine.authorizeInput({
				sessionId: SESSION_ID,
				linkId: slot.liveLinkId,
				grantId,
				kind: "interrupt",
			});
			if (!auth.ok) return false;
			if (h.activeRequestId !== null) {
				h.settledDecisionIds.add(h.activeRequestId);
				h.closedRequestId = h.activeRequestId;
				h.activeRequestId = null;
				h.decision = "none";
			}
			h.work = "idle";
			h.machine.bumpViewSeq();
			return true;
		}
		case "open-decision": {
			if (h.machine.state().mode === "ended" || h.work !== "running" || h.decision !== "none") return false;
			h.decisionSeq += 1;
			h.activeRequestId = `${action.kind}-${h.decisionSeq}`;
			h.decision = action.kind;
			h.machine.bumpViewSeq();
			return true;
		}
		case "resolve-decision": {
			const slot = h.actors[action.actor];
			if (slot.liveLinkId === null || h.decision === "none" || h.activeRequestId === null) return false;
			const grantId = h.machine.grantFor(slot.liveLinkId);
			if (grantId === null) return false;
			const isQuestion = h.decision === "q-norm" || h.decision === "q-op";
			const operatorOnly = h.decision === "q-op" || h.decision === "a-op";
			const auth = isQuestion
				? h.machine.authorizeQuestionAnswer({
						sessionId: SESSION_ID,
						linkId: slot.liveLinkId,
						grantId,
						operatorOnly,
					})
				: h.machine.authorizeApproval({
						sessionId: SESSION_ID,
						linkId: slot.liveLinkId,
						grantId,
						operatorOnly,
					});
			if (!auth.ok) return false;
			assert.equal(h.settledDecisionIds.has(h.activeRequestId), false, "pending decision settled more than once");
			h.settledDecisionIds.add(h.activeRequestId);
			h.closedRequestId = h.activeRequestId;
			h.activeRequestId = null;
			h.decision = "none";
			h.machine.bumpViewSeq();
			return true;
		}
		case "expire-decision": {
			if (h.machine.state().mode === "ended" || h.decision === "none" || h.activeRequestId === null) return false;
			h.settledDecisionIds.add(h.activeRequestId);
			h.closedRequestId = h.activeRequestId;
			h.activeRequestId = null;
			h.decision = "none";
			h.machine.bumpViewSeq();
			return true;
		}
		case "settle-headless": {
			const settled = h.machine.settleHeadlessCaller({
				reason: action.reason,
				exitCode: ordinaryExitCode(action.reason),
			});
			return settled.ok;
		}
		case "stop": {
			const slot = h.actors[action.actor];
			if (slot.liveLinkId === null) return false;
			const grantId = h.machine.grantFor(slot.liveLinkId);
			if (grantId === null) return false;
			const res = h.machine.stopSession({ sessionId: SESSION_ID, linkId: slot.liveLinkId, grantId });
			if (!res.ok) return false;
			for (const a of ["O", "P1", "P2"] as const) {
				if (h.actors[a].liveLinkId !== null) {
					h.actors[a].staleLinkId = h.actors[a].liveLinkId;
					h.actors[a].liveLinkId = null;
					h.actors[a].sameLinkStaleGrantId = null;
				}
			}
			if (h.activeRequestId !== null) {
				h.settledDecisionIds.add(h.activeRequestId);
				h.closedRequestId = h.activeRequestId;
				h.activeRequestId = null;
				h.decision = "none";
			}
			h.work = "idle";
			return true;
		}
	}
}

function replay(initialMode: "interactive" | "headless", path: readonly WalkAction[]): Harness {
	const h = createHarness(initialMode);
	for (const step of path) {
		const ok = applyAction(h, step);
		assert.equal(ok, true, `replay failed on ${formatAction(step)}\n${formatTrace(initialMode, path)}`);
	}
	return h;
}

function stateDigest(h: Harness): string {
	const st = h.machine.state();
	return JSON.stringify({
		mode: st.mode,
		seq: st.seq,
		grant: st.grant,
		headlessCaller: st.headlessCaller,
		liveLinkIds: st.liveLinkIds,
		work: h.work,
		decision: h.decision,
		activeRequestId: h.activeRequestId,
	});
}

function assertInvariants(h: Harness, path: readonly WalkAction[], contextStep: string): void {
	const fail = (msg: string) => `${msg}\n${formatTrace(h.initialMode, path, contextStep)}`;
	const st = h.machine.state();
	const view = h.machine.controlView();

	// 1. Single input holder invariant.
	const holders = view.links.filter((l) => l.holdsInput);
	if (st.grant.state === "held") {
		assert.equal(holders.length, 1, fail(`expected exactly 1 holder when grant is held, got ${holders.length}`));
		assert.equal(holders[0]?.linkId, st.grant.linkId, fail("holder linkId mismatch"));
		assert.equal(view.holder?.linkId, st.grant.linkId, fail("view.holder mismatch"));
		assert.equal(h.machine.grantFor(st.grant.linkId), st.grant.grantId, fail("grantFor mismatch"));
	} else {
		assert.equal(holders.length, 0, fail(`expected 0 holders when grant is ${st.grant.state}`));
		assert.equal(view.holder, null, fail(`expected null holder when grant is ${st.grant.state}`));
	}

	// 2. Ended sessions have zero live links and no usable grant.
	if (st.mode === "ended") {
		assert.equal(st.liveLinkIds.length, 0, fail("ended session still has live links"));
		assert.equal(st.grant.state, "ended", fail("ended session grant must be ended"));
	}

	// 3. Headless caller exits at most once, with exact exit code 6 + notice on rescue, or exact ordinary code.
	assert.ok(h.callerExits.length <= 1, fail(`headless caller exited ${h.callerExits.length} times`));
	assert.equal(st.headlessCaller.exitCount, h.callerExits.length, fail("caller exitCount mismatch"));
	const firstExit = h.callerExits[0];
	if (firstExit !== undefined) {
		if (firstExit.reason === "rescued") {
			assert.equal(firstExit.exitCode, HEADLESS_TAKEOVER_EXIT_CODE, fail("rescued exit code must be 6"));
			assert.equal(
				firstExit.notice,
				formatHeadlessTakeoverNotice(SESSION_ID),
				fail("rescued notice must name session ID"),
			);
		} else {
			assert.equal(
				firstExit.exitCode,
				ordinaryExitCode(firstExit.reason),
				fail(`ordinary exit code mismatch for ${firstExit.reason}`),
			);
		}
	}

	// 4. Scoped grant secrecy & permission view consistency across every live actor.
	for (const a of ["O", "P1", "P2"] as const) {
		const linkId = h.actors[a].liveLinkId;
		if (linkId === null) continue;
		const scoped = h.machine.controlView(linkId);
		const isHolder = st.grant.state === "held" && st.grant.linkId === linkId;
		if (isHolder) {
			assert.equal(scoped.yourGrantId, st.grant.grantId, fail(`holder ${a} missing own yourGrantId`));
		} else {
			assert.equal(scoped.yourGrantId, undefined, fail(`non-holder ${a} leaked yourGrantId`));
		}
		if (h.decision !== "none") {
			assert.equal(scoped.permitted.input, false, fail(`input advertised during ${h.decision} for ${a}`));
			assert.equal(scoped.permitted.steer, false, fail(`steer advertised during ${h.decision} for ${a}`));
		}
		if (!isHolder) {
			assert.equal(scoped.permitted.input, false, fail(`watcher ${a} permitted input`));
			assert.equal(scoped.permitted.steer, false, fail(`watcher ${a} permitted steer`));
			assert.equal(scoped.permitted.interrupt, false, fail(`watcher ${a} permitted interrupt`));
			assert.equal(scoped.permitted.answerQuestion, false, fail(`watcher ${a} permitted answerQuestion`));
			assert.equal(scoped.permitted.approve, false, fail(`watcher ${a} permitted approve`));
			assert.equal(scoped.permitted.handover, false, fail(`watcher ${a} permitted handover`));
			assert.equal(scoped.permitted.stop, false, fail(`watcher ${a} permitted stop`));
		}
	}
}

/**
 * Check EVERY forbidden, repeated, stale-link, stale-grant, round-trip, watcher-handover,
 * and cross-session edge from the current state, asserting denial AND zero state mutation.
 */
function assertForbiddenEdgesAndNoOp(h: Harness, path: readonly WalkAction[]): number {
	let checks = 0;
	const before = stateDigest(h);
	const assertDeniedNoOp = (
		label: string,
		res: { readonly ok: boolean; readonly code?: string },
		expectedCodes?: ReadonlyArray<string>,
	): void => {
		checks += 1;
		const trace = () => formatTrace(h.initialMode, path, `FORBIDDEN ${label}`);
		assert.equal(res.ok, false, `expected denial for ${label}, got ok\n${trace()}`);
		if (expectedCodes !== undefined && res.code !== undefined) {
			assert.ok(
				expectedCodes.includes(res.code),
				`unexpected denial code '${res.code}' for ${label}, expected one of ${expectedCodes.join(",")}\n${trace()}`,
			);
		}
		assert.equal(stateDigest(h), before, `rejected action ${label} mutated host state\n${trace()}`);
	};

	const st = h.machine.state();
	const activeGrantId = st.grant.state === "held" ? st.grant.grantId : "g-bogus";
	const activeHolderId = st.grant.state === "held" ? st.grant.linkId : "lnk-bogus";

	// 1. Foreign session ID must always fail with session-mismatch or session-ended.
	assertDeniedNoOp(
		"foreign-session-check",
		h.machine.checkInputGrant({ sessionId: OTHER_SESSION_ID, linkId: activeHolderId, grantId: activeGrantId }),
		["session-mismatch", "session-ended"],
	);

	// 2. Per-actor forbidden edges: watcher (including watcher-handover!), stale link, stale grant (A-B-A!), missing rights.
	for (const a of ["O", "P1", "P2"] as const) {
		const slot = h.actors[a];
		const liveId = slot.liveLinkId;

		// Delayed close of already-disconnected link must NEVER dislodge current holder.
		if (slot.staleLinkId !== null) {
			assertDeniedNoOp(`delayed-lose(${a})`, h.machine.loseLink({ sessionId: SESSION_ID, linkId: slot.staleLinkId }), [
				"stale-link",
				"session-ended",
			]);
			assertDeniedNoOp(
				`stale-link-input(${a})`,
				h.machine.authorizeInput({
					sessionId: SESSION_ID,
					linkId: slot.staleLinkId,
					grantId: slot.staleGrantId ?? activeGrantId,
					kind: "message",
				}),
				["stale-link", "session-ended"],
			);
		}

		// Same-link stale grant after control left and returned (round-trip) MUST NEVER authorize!
		if (liveId !== null && slot.sameLinkStaleGrantId !== null) {
			const isCurrentlyHolder = st.grant.state === "held" && st.grant.linkId === liveId;
			const expected = isCurrentlyHolder
				? ["stale-grant", "session-ended"]
				: ["not-holder", "not-eligible", "session-ended"];
			assertDeniedNoOp(
				`roundtrip-stale-grant-input(${a})`,
				h.machine.authorizeInput({
					sessionId: SESSION_ID,
					linkId: liveId,
					grantId: slot.sameLinkStaleGrantId,
					kind: "message",
				}),
				expected,
			);
			assertDeniedNoOp(
				`roundtrip-stale-grant-approval(${a})`,
				h.machine.authorizeApproval({
					sessionId: SESSION_ID,
					linkId: liveId,
					grantId: slot.sameLinkStaleGrantId,
				}),
				expected,
			);
			assertDeniedNoOp(
				`roundtrip-stale-grant-stop(${a})`,
				h.machine.stopSession({
					sessionId: SESSION_ID,
					linkId: liveId,
					grantId: slot.sameLinkStaleGrantId,
				}),
				expected,
			);
			const otherLive = (["O", "P1", "P2"] as const)
				.map((other) => h.actors[other].liveLinkId)
				.find((id) => id !== null && id !== liveId);
			if (otherLive !== undefined && otherLive !== null) {
				assertDeniedNoOp(
					`roundtrip-stale-grant-handover(${a})`,
					h.machine.handoverControl({
						sessionId: SESSION_ID,
						fromLinkId: liveId,
						grantId: slot.sameLinkStaleGrantId,
						toLinkId: otherLive,
					}),
					[...expected, "headless-requires-rescue"],
				);
			}
		}

		if (liveId !== null) {
			const isHolder = st.grant.state === "held" && st.grant.linkId === liveId;
			const myGrant = h.machine.grantFor(liveId);

			// Non-holder watcher cannot approve, answer, stop, input, OR hand over control!
			if (!isHolder) {
				assertDeniedNoOp(
					`watcher-approve(${a})`,
					h.machine.authorizeApproval({ sessionId: SESSION_ID, linkId: liveId, grantId: activeGrantId }),
				);
				assertDeniedNoOp(
					`watcher-answer(${a})`,
					h.machine.authorizeQuestionAnswer({ sessionId: SESSION_ID, linkId: liveId, grantId: activeGrantId }),
				);
				assertDeniedNoOp(
					`watcher-stop(${a})`,
					h.machine.stopSession({ sessionId: SESSION_ID, linkId: liveId, grantId: activeGrantId }),
				);
				assertDeniedNoOp(
					`watcher-input(${a})`,
					h.machine.authorizeInput({ sessionId: SESSION_ID, linkId: liveId, grantId: activeGrantId, kind: "message" }),
				);
				assertDeniedNoOp(
					`watcher-handover(${a})`,
					h.machine.handoverControl({
						sessionId: SESSION_ID,
						fromLinkId: liveId,
						grantId: activeGrantId,
						toLinkId: activeHolderId !== liveId ? activeHolderId : "lnk-other",
					}),
				);
			}

			// Holder checks: self-handover, ineligible target handover, pending decision input block, missing rights.
			if (isHolder && myGrant !== null) {
				assertDeniedNoOp(
					`self-handover(${a})`,
					h.machine.handoverControl({ sessionId: SESSION_ID, fromLinkId: liveId, grantId: myGrant, toLinkId: liveId }),
					["invalid-target", "headless-requires-rescue", "session-ended"],
				);
				if (h.decision !== "none") {
					assertDeniedNoOp(
						`input-while-decision(${a})`,
						h.machine.authorizeInput({ sessionId: SESSION_ID, linkId: liveId, grantId: myGrant, kind: "message" }),
						["decision-pending", "session-ended"],
					);
				}
				const cfg = linkConfigFor(a, h.p1Tier, h.p2Tier);
				if (!cfg.canApprove) {
					assertDeniedNoOp(
						`holder-without-approve(${a})`,
						h.machine.authorizeApproval({ sessionId: SESSION_ID, linkId: liveId, grantId: myGrant }),
						["not-authorized", "session-ended"],
					);
				}
				if (!cfg.canStop) {
					assertDeniedNoOp(
						`holder-without-stop(${a})`,
						h.machine.stopSession({ sessionId: SESSION_ID, linkId: liveId, grantId: myGrant }),
						["not-authorized", "session-ended"],
					);
				}
				if (!cfg.canAnswerOperatorOnly) {
					assertDeniedNoOp(
						`holder-operator-only-question(${a})`,
						h.machine.authorizeQuestionAnswer({
							sessionId: SESSION_ID,
							linkId: liveId,
							grantId: myGrant,
							operatorOnly: true,
						}),
						["operator-only", "session-ended"],
					);
					if (cfg.canApprove) {
						assertDeniedNoOp(
							`holder-operator-only-approval(${a})`,
							h.machine.authorizeApproval({
								sessionId: SESSION_ID,
								linkId: liveId,
								grantId: myGrant,
								operatorOnly: true,
							}),
							["operator-only", "session-ended"],
						);
					}
				}
			}

			// Reclaim while holder is still active, or by non-owner, or in headless mode MUST fail.
			if (a !== "O" || st.grant.state !== "reserved" || st.mode !== "interactive") {
				assertDeniedNoOp(`forbidden-reclaim(${a})`, h.machine.reclaimControl({ sessionId: SESSION_ID, linkId: liveId }));
			}

			// Rescue in non-headless mode, or by ineligible/non-rescue link MUST fail.
			const cfg = linkConfigFor(a, h.p1Tier, h.p2Tier);
			if (st.mode !== "headless" || !cfg.inputEligible || !cfg.canRescueHeadless) {
				assertDeniedNoOp(`forbidden-rescue(${a})`, h.machine.rescueHeadless({ sessionId: SESSION_ID, linkId: liveId }));
			}
		}
	}

	// 3. Ordinary headless settlement must be refused once already rescued or ended.
	if (st.mode !== "headless") {
		assertDeniedNoOp("late-headless-settle", h.machine.settleHeadlessCaller({ reason: "completed", exitCode: 0 }), [
			"caller-already-released",
			"session-ended",
		]);
	}

	return checks;
}

/** Exercise liveness/progress obligations directly on a replay copy of every waiting state. */
function assertProgressFromWaitingState(initialMode: "interactive" | "headless", path: readonly WalkAction[]): number {
	const h = replay(initialMode, path);
	const st = h.machine.state();
	let checks = 0;

	// Progress 1: From any reserved interactive state, owner returning and reclaiming immediately restores input.
	if (st.mode === "interactive" && st.grant.state === "reserved") {
		checks += 1;
		const copy = replay(initialMode, path);
		if (copy.actors.O.liveLinkId === null) {
			assert.equal(applyAction(copy, { op: "admit", actor: "O" }), true);
		}
		assert.equal(
			applyAction(copy, { op: "reclaim", actor: "O" }),
			true,
			`owner reclaim failed to make progress\n${formatTrace(initialMode, path, "progress:reclaim")}`,
		);
		assert.equal(copy.machine.state().grant.state, "held");
	}

	// Progress 2: From any pending question/approval (even during holder loss!), owner reclaim + answer closes it once.
	if (st.mode === "interactive" && h.decision !== "none") {
		checks += 1;
		const copy = replay(initialMode, path);
		const reqBefore = copy.activeRequestId;
		if (copy.machine.state().grant.state === "reserved") {
			if (copy.actors.O.liveLinkId === null) assert.equal(applyAction(copy, { op: "admit", actor: "O" }), true);
			assert.equal(applyAction(copy, { op: "reclaim", actor: "O" }), true);
		} else if (copy.currentHolderActor() !== "O") {
			if (copy.actors.O.liveLinkId === null) assert.equal(applyAction(copy, { op: "admit", actor: "O" }), true);
			const cur = copy.currentHolderActor();
			if (cur === "P1" || cur === "P2") {
				assert.equal(applyAction(copy, { op: "handover", from: cur, to: "O" }), true);
			}
		}
		assert.equal(
			copy.activeRequestId,
			reqBefore,
			`pending decision ID lost during control move\n${formatTrace(initialMode, path, "progress:decision-id")}`,
		);
		assert.equal(
			applyAction(copy, { op: "resolve-decision", actor: "O" }),
			true,
			`owner failed to close pending decision\n${formatTrace(initialMode, path, "progress:resolve-decision")}`,
		);
		assert.equal(copy.decision, "none");
	}

	// Progress 3: From any waiting headless state, authorized rescue releases caller once with exit 6 immediately.
	if (st.mode === "headless" && st.headlessCaller.status === "waiting") {
		checks += 1;
		const copy = replay(initialMode, path);
		if (copy.actors.O.liveLinkId === null) assert.equal(applyAction(copy, { op: "admit", actor: "O" }), true);
		assert.equal(
			applyAction(copy, { op: "rescue", actor: "O" }),
			true,
			`authorized rescue failed from headless state\n${formatTrace(initialMode, path, "progress:rescue")}`,
		);
		assert.equal(copy.callerExits.length, 1);
		assert.equal(copy.callerExits[0]?.exitCode, HEADLESS_TAKEOVER_EXIT_CODE);
		assert.equal(copy.machine.state().mode, "interactive");
	}

	return checks;
}

function candidateActions(h: Harness): WalkAction[] {
	const st = h.machine.state();
	if (st.mode === "ended") return [];
	const actions: WalkAction[] = [];
	for (const actor of ["O", "P1", "P2"] as const) {
		if (h.actors[actor].liveLinkId === null) actions.push({ op: "admit", actor });
		else actions.push({ op: "lose", actor });
	}
	if (h.actors.P1.liveLinkId !== null) {
		for (const tier of ["watch", "elig", "full"] as const) {
			if (h.p1Tier !== tier) actions.push({ op: "set-p1-tier", tier });
		}
	}
	if (h.actors.P2.liveLinkId !== null) {
		for (const tier of ["watch", "agent"] as const) {
			if (h.p2Tier !== tier) actions.push({ op: "set-p2-tier", tier });
		}
	}
	const holder = h.currentHolderActor();
	if (holder === "O" || holder === "P1" || holder === "P2") {
		for (const to of ["O", "P1", "P2"] as const) {
			if (to !== holder && h.actors[to].liveLinkId !== null) {
				actions.push({ op: "handover", from: holder, to });
			}
		}
		if (h.work === "idle" && h.decision === "none") actions.push({ op: "start-work", actor: holder });
		if (h.work === "running" || h.decision !== "none") actions.push({ op: "interrupt", actor: holder });
		if (h.decision !== "none") actions.push({ op: "resolve-decision", actor: holder });
		actions.push({ op: "stop", actor: holder });
	}
	if (st.grant.state === "reserved" && h.actors.O.liveLinkId !== null) {
		actions.push({ op: "reclaim", actor: "O" });
	}
	if (st.mode === "headless") {
		for (const actor of ["O", "P1", "P2"] as const) {
			if (h.actors[actor].liveLinkId !== null) actions.push({ op: "rescue", actor });
		}
		for (const reason of ["completed", "failed", "timed_out", "canceled"] as const) {
			actions.push({ op: "settle-headless", reason });
		}
	}
	if (h.work === "running" && h.decision === "none") {
		actions.push({ op: "finish-work" });
		actions.push({ op: "open-decision", kind: "q-norm" });
		actions.push({ op: "open-decision", kind: "q-op" });
		actions.push({ op: "open-decision", kind: "a-norm" });
		actions.push({ op: "open-decision", kind: "a-op" });
	}
	if (h.decision !== "none") {
		actions.push({ op: "expire-decision" });
	}
	return actions;
}

function runExhaustiveWalk(initialMode: "interactive" | "headless"): {
	readonly states: number;
	readonly transitions: number;
	readonly forbiddenChecks: number;
	readonly progressChecks: number;
	readonly maxDepth: number;
} {
	const init = createHarness(initialMode);
	assertInvariants(init, [], "initial");
	const visited = new Map<string, readonly WalkAction[]>();
	const initKey = init.canonicalKey();
	visited.set(initKey, []);
	const queue: Array<{ readonly key: string; readonly path: readonly WalkAction[] }> = [{ key: initKey, path: [] }];

	let transitions = 0;
	let forbiddenChecks = 0;
	let progressChecks = 0;
	let maxDepth = 0;

	for (let head = 0; head < queue.length; head += 1) {
		const node = queue[head];
		if (node === undefined) break;
		if (node.path.length > maxDepth) maxDepth = node.path.length;

		const current = replay(initialMode, node.path);
		syncFoldedViews(current, node.path);
		forbiddenChecks += assertForbiddenEdgesAndNoOp(current, node.path);
		progressChecks += assertProgressFromWaitingState(initialMode, node.path);

		for (const action of candidateActions(current)) {
			const shouldSucceed = expectedSuccess(current, action);
			const next = replay(initialMode, node.path);
			// Compare the very same machine immediately before and after the attempted step,
			// since independent replays allocate fresh link/grant IDs that appear in stateDigest.
			const beforeNextDigest = stateDigest(next);
			const nextPath: readonly WalkAction[] = [...node.path, action];
			const applied = applyAction(next, action);
			transitions += 1;
			// Explicitly assert BOTH expected successes AND expected denials (with zero state mutation) BEFORE pruning!
			assert.equal(
				applied,
				shouldSucceed,
				`transition ${formatAction(action)} returned ok=${applied}, expected ${shouldSucceed}\n${formatTrace(initialMode, nextPath)}`,
			);
			if (!applied) {
				assert.equal(
					stateDigest(next),
					beforeNextDigest,
					`denied transition ${formatAction(action)} mutated host state\n${formatTrace(initialMode, nextPath)}`,
				);
			}
			assertInvariants(next, nextPath, formatAction(action));
			syncFoldedViews(next, nextPath);
			if (!applied) continue;
			const nextKey = next.canonicalKey();
			if (!visited.has(nextKey)) {
				visited.set(nextKey, nextPath);
				queue.push({ key: nextKey, path: nextPath });
			}
		}
	}

	return { states: visited.size, transitions, forbiddenChecks, progressChecks, maxDepth };
}

describe("session control exhaustive breadth-first walk (Slice 1)", () => {
	it("walks every reachable interactive state with zero violations", (t) => {
		const stats = runExhaustiveWalk("interactive");
		t.diagnostic(
			`interactive walk: states=${stats.states} transitions=${stats.transitions} forbiddenChecks=${stats.forbiddenChecks} progressChecks=${stats.progressChecks} maxDepth=${stats.maxDepth}`,
		);
		assert.ok(stats.states > 100, `expected rich interactive state space, got ${stats.states}`);
		assert.ok(stats.forbiddenChecks > 1000);
		assert.ok(stats.progressChecks > 50);
	});

	it("walks every reachable headless state (including rescue and all ordinary exits) with zero violations", (t) => {
		const stats = runExhaustiveWalk("headless");
		t.diagnostic(
			`headless walk: states=${stats.states} transitions=${stats.transitions} forbiddenChecks=${stats.forbiddenChecks} progressChecks=${stats.progressChecks} maxDepth=${stats.maxDepth}`,
		);
		assert.ok(stats.states > 100, `expected rich headless state space, got ${stats.states}`);
		assert.ok(stats.forbiddenChecks > 1000);
		assert.ok(stats.progressChecks > 50);
	});

	it("enforces host grants, real pending decision settlement across transfer, round-trip stale grant, reconnect keyed replay, and owner reclaim over createAttachHost", async () => {
		const said: string[] = [];
		const blockedNotices: string[] = [];
		const reclaimedNotices: string[] = [];
		const openedQuestions: AttachQuestionView[] = [];
		const closedQuestions: AskUserClosedQuestion[] = [];
		let openApproval: {
			readonly view: AttachApprovalView;
			readonly resolve: (decision: "approve" | "deny") => void;
		} | null = null;

		let deliverKey: (data: string) => void = () => {};
		const terminal: Terminal = {
			columns: 100,
			rows: 32,
			kittyProtocolActive: false,
			start: (onInput) => {
				deliverKey = onInput;
			},
			stop: () => {},
			drainInput: async () => {},
			write: () => {},
			moveBy: () => {},
			hideCursor: () => {},
			showCursor: () => {},
			clearLine: () => {},
			clearFromCursor: () => {},
			clearScreen: () => {},
			setTitle: () => {},
			setProgress: () => {},
			setProgramStatus: () => {},
		};
		const tui = new ApplicationInputTuiAltScreen(terminal);
		tui.start();

		let overlayState: OverlayState = "closed";
		let overlayHandle: unknown = null;

		const control = createSessionControlMachine({
			sessionId: "sess-attach-real",
			ownerPrincipalId: "host-owner",
			initialMode: "interactive",
			starter: {
				principalId: "host-owner",
				principalKind: "human",
				surface: "tui",
				label: "host-tui",
				inputEligible: true,
				canApprove: true,
				canAnswerOperatorOnly: true,
				canRescueHeadless: true,
				canStop: true,
			},
			readFacts: () => {
				const q = askLifecycle.questionOnScreen();
				return {
					work: q !== null || openApproval !== null ? "waiting-decision" : "idle",
					pendingQuestions: q !== null ? [{ requestId: q.requestId }] : [],
					pendingApprovals: openApproval !== null ? [{ requestId: openApproval.view.requestId }] : [],
				};
			},
		});

		const askLifecycle = createOverlayAskUserLifecycle({
			tui,
			getOverlayState: () => overlayState,
			setOverlayState: (next) => {
				overlayState = next;
			},
			getOverlayHandle: () => overlayHandle,
			setOverlayHandle: (next) => {
				overlayHandle = next;
			},
			renderContextIsland: () => {},
			renderTaskIsland: () => {},
			requestRender: () => {},
			openAskUserOverlay: (overlayTui, card) =>
				openAskUserOverlay(overlayTui, {
					...card,
					screenKeys: composeAskUserKeyScreens((data) => [data], card.screenKeys),
				}),
			canLocalAnswer: () => {
				const grantId = control.grantFor(control.initialLinkId);
				if (grantId === null) return { ok: false, reason: "local host link does not currently hold input control" };
				const res = control.checkInputGrant({
					sessionId: control.sessionId,
					linkId: control.initialLinkId,
					grantId,
				});
				return res.ok ? { ok: true } : { ok: false, reason: res.reason };
			},
			canReclaimOnLoss: () => {
				const view = control.controlView(control.initialLinkId);
				return view.grantState === "reserved" && view.permitted.reclaim;
			},
			reclaimLocalControl: () => {
				const res = control.reclaimControl({ sessionId: control.sessionId, linkId: control.initialLinkId });
				if (res.ok) host.broadcastControl();
				return res.ok ? { ok: true } : { ok: false, reason: res.reason };
			},
			onLocalReclaimed: (reason) => reclaimedNotices.push(reason),
			onLocalBlocked: (reason) => blockedNotices.push(reason),
		});

		const host = createAttachHost({
			control,
			consent: {
				ceiling: () => "pair",
				subscribe: () => () => {},
			},
			notice: () => {},
			session: {
				snapshot: () => {
					const q = askLifecycle.questionOnScreen();
					return {
						sessionId: "sess-attach-real",
						blocks: [
							{ key: "k1", block: { kind: "request", text: "same text" } },
							{ key: "k2", block: { kind: "request", text: "same text" } },
						],
						status: { phase: "idle" },
						pendingApprovals: openApproval !== null ? [openApproval.view] : [],
						pendingQuestions: q !== null ? [attachQuestionView(q)] : [],
					};
				},
				pendingApprovals: () => (openApproval !== null ? [openApproval.view] : []),
				resolveApproval: (requestId, decision) => {
					if (openApproval === null || openApproval.view.requestId !== requestId) return { status: "stale" };
					const current = openApproval;
					openApproval = null;
					current.resolve(decision);
					return { status: "resolved" };
				},
				pendingQuestions: () => {
					const q = askLifecycle.questionOnScreen();
					return q !== null ? [attachQuestionView(q)] : [];
				},
				answerQuestion: (requestId, answers, by) =>
					askLifecycle.answerOnScreen(requestId, answers, { answeredBy: by.label ?? by.clientId }),
				say: (text, by) => {
					if (by.linkId === undefined || by.grantId === undefined) return { status: "refused", detail: "no grant" };
					const check = control.checkInputGrant({
						sessionId: control.sessionId,
						linkId: by.linkId,
						grantId: by.grantId,
					});
					if (!check.ok) return { status: "refused", detail: check.reason };
					said.push(text);
					return { status: "accepted", via: "turn" };
				},
				ask: async () => ({ status: "refused", reason: "unused" }),
				interrupt: () => ({ status: "refused", detail: "idle" }),
				brief: () => "idle",
				instruction: () => "",
			},
		});

		const offOpen = askLifecycle.onQuestionOpened((view) => {
			const wireView = attachQuestionView(view);
			openedQuestions.push(wireView);
			host.publish({ type: "question.open", request: wireView });
			control.bumpViewSeq();
			host.broadcastControl();
		});
		const offClose = askLifecycle.onQuestionClosed((event) => {
			closedQuestions.push(event);
			host.publish({
				type: "question.closed",
				requestId: event.requestId,
				status: event.status,
				...(event.answeredBy !== undefined ? { answeredBy: event.answeredBy } : {}),
			});
			control.bumpViewSeq();
			host.broadcastControl();
		});

		try {
			const connectClient = (label: string, role: "observer" | "pair") => {
				const received: string[] = [];
				let closed = false;
				const channel = host.connect({
					send: (line) => received.push(line),
					close: () => {
						closed = true;
					},
				});
				const view = createAttachClientView();
				const drain = () => {
					const out = received.splice(0).map((line) => parseAttachEvent(line));
					for (const ev of out) {
						if (ev !== null) applyAttachEvent(view, ev);
					}
					return out;
				};
				channel.receive(JSON.stringify({ v: ATTACH_PROTOCOL_VERSION, type: "hello", role, label }));
				drain();
				return { channel, view, drain, isClosed: () => closed };
			};

			const viewer = connectClient("viewer", "observer");
			const peerA = connectClient("peerA", "pair");
			const peerB = connectClient("peerB", "pair");
			assert.equal(peerA.view.blocks.length, 2);
			assert.equal(viewer.view.control?.you?.inputEligible, false);
			assert.equal(peerA.view.control?.you?.inputEligible, true);
			assert.equal(peerA.view.control?.you?.holdsInput, false);
			assert.equal(peerA.view.control?.yourGrantId, undefined);
			const linkA = peerA.view.linkId;
			const linkB = peerB.view.linkId;
			assert.ok(linkA !== null && linkB !== null && linkA !== linkB);

			// 1. Passive observer refused on say (not-holder) and handover (not-eligible), stays connected.
			viewer.channel.receive(
				JSON.stringify({ v: ATTACH_PROTOCOL_VERSION, type: "say", text: "denied-viewer", cmdId: "cmd-v1" }),
			);
			const refusedViewerSay = viewer.drain().find((ev) => ev?.type === "error");
			assert.equal(refusedViewerSay?.type, "error");
			assert.equal(refusedViewerSay?.cmdId, "cmd-v1");
			assert.equal(refusedViewerSay?.denialCode, "not-holder");
			assert.equal(viewer.isClosed(), false);

			viewer.channel.receive(
				JSON.stringify({
					v: ATTACH_PROTOCOL_VERSION,
					type: "control.handover",
					targetLinkId: linkB,
					grantId: control.initialGrantId,
					cmdId: "cmd-vwh",
				}),
			);
			const refusedViewerHandover = viewer.drain().find((ev) => ev?.type === "error");
			assert.equal(refusedViewerHandover?.type, "error");
			assert.equal(refusedViewerHandover?.cmdId, "cmd-vwh");
			assert.equal(refusedViewerHandover?.denialCode, "not-eligible");
			assert.equal(viewer.isClosed(), false);

			// 1b. Eligible non-holder (pair) refused on say and handover with not-holder (NOT not-eligible), stays connected.
			peerA.channel.receive(JSON.stringify({ v: ATTACH_PROTOCOL_VERSION, type: "say", text: "denied", cmdId: "cmd-1" }));
			const refusedSay = peerA.drain().find((ev) => ev?.type === "error");
			assert.equal(refusedSay?.type, "error");
			assert.equal(refusedSay?.cmdId, "cmd-1");
			assert.equal(refusedSay?.denialCode, "not-holder");
			assert.equal(peerA.isClosed(), false);

			peerA.channel.receive(
				JSON.stringify({
					v: ATTACH_PROTOCOL_VERSION,
					type: "control.handover",
					targetLinkId: linkB,
					grantId: control.initialGrantId,
					cmdId: "cmd-wh",
				}),
			);
			const refusedHandover = peerA.drain().find((ev) => ev?.type === "error");
			assert.equal(refusedHandover?.type, "error");
			assert.equal(refusedHandover?.cmdId, "cmd-wh");
			assert.equal(refusedHandover?.denialCode, "not-holder");
			assert.equal(peerA.isClosed(), false);

			// 2. Explicit handover from host owner to eligible pair peerA.
			const ho1 = control.handoverControl({
				sessionId: control.sessionId,
				fromLinkId: control.initialLinkId,
				grantId: control.initialGrantId,
				toLinkId: linkA,
			});
			assert.equal(ho1.ok, true);
			host.broadcastControl();
			peerA.drain();
			peerB.drain();
			const grantA1 = peerA.view.control?.yourGrantId;
			assert.ok(grantA1 !== undefined);
			assert.equal(peerB.view.control?.yourGrantId, undefined);

			// 3. Holder omitting grantId on raw attach wire refused as stale-grant.
			peerA.channel.receive(
				JSON.stringify({ v: ATTACH_PROTOCOL_VERSION, type: "say", text: "omit-grant", cmdId: "cmd-omit" }),
			);
			const omitErr = peerA.drain().find((ev) => ev?.type === "error");
			assert.equal(omitErr?.type, "error");
			assert.equal(omitErr?.denialCode, "stale-grant");
			assert.equal(omitErr?.cmdId, "cmd-omit");
			assert.deepEqual(said, []);

			// 4. Attach client parser carries captured grantId and succeeds.
			const parsedSay = attachInputCommand("allowed-1", peerA.view);
			assert.ok("command" in parsedSay && parsedSay.command.type === "say" && parsedSay.command.grantId === grantA1);
			peerA.channel.receive(JSON.stringify({ v: ATTACH_PROTOCOL_VERSION, ...parsedSay.command, cmdId: "cmd-2" }));
			assert.equal(peerA.drain().find((ev) => ev?.type === "ok")?.cmdId, "cmd-2");
			assert.deepEqual(said, ["allowed-1"]);

			// 5. Real tool-backed pending question via createOverlayAskUserLifecycle:
			//    local TUI keypresses blocked while peerA holds -> wrong ID stale -> watcher peerB refused ->
			//    handover peerA -> peerB -> old holder peerA refused -> new holder peerB settles through
			//    answerOnScreen -> real answerRound resolves original handler promise ONCE -> repeated close stale!
			const qPromise = askLifecycle.handler(
				[
					{
						question: "Choose color?",
						options: [{ label: "Blue" }, { label: "Red" }],
						fixedChoices: true,
					},
				],
				{ turnId: "turn-1", toolCallId: "tc-1" },
			);
			await Promise.resolve();
			const openedQ = openedQuestions.at(-1);
			assert.ok(openedQ !== undefined, "expected real onQuestionOpened to publish the pending question");
			const realQuestionId = openedQ.requestId;
			peerA.drain();
			peerB.drain();

			// Local host keypresses (Enter & Esc) must be blocked by composed screenKeys while peerA holds control!
			deliverKey("\r");
			deliverKey("\x1b");
			assert.ok(blockedNotices.length >= 2, "expected local TUI keypresses to be blocked while remote holds control");
			assert.equal(askLifecycle.questionOnScreen()?.requestId, realQuestionId);
			assert.equal(closedQuestions.length, 0);

			// Wrong requestId -> stale, real question stays open!
			peerA.channel.receive(
				JSON.stringify({
					v: ATTACH_PROTOCOL_VERSION,
					type: "reply",
					requestId: "q-wrong-99",
					answers: [{ options: ["Blue"] }],
					grantId: grantA1,
					cmdId: "q-wrong",
				}),
			);
			assert.equal(peerA.drain().find((ev) => ev?.type === "error")?.code, "stale");
			assert.equal(askLifecycle.questionOnScreen()?.requestId, realQuestionId);

			// Watcher peerB trying to reply -> refused, stays connected, question stays open!
			peerB.channel.receive(
				JSON.stringify({
					v: ATTACH_PROTOCOL_VERSION,
					type: "reply",
					requestId: realQuestionId,
					answers: [{ options: ["Red"] }],
					grantId: grantA1,
					cmdId: "q-watch",
				}),
			);
			assert.equal(peerB.drain().find((ev) => ev?.type === "error")?.denialCode, "not-holder");
			assert.equal(peerB.isClosed(), false);
			assert.equal(askLifecycle.questionOnScreen()?.requestId, realQuestionId);

			// Handover peerA -> peerB while real question is pending!
			const parsedHo = attachInputCommand(`:handover ${linkB}`, peerA.view);
			assert.ok("command" in parsedHo && parsedHo.command.type === "control.handover");
			peerA.channel.receive(JSON.stringify({ v: ATTACH_PROTOCOL_VERSION, ...parsedHo.command, cmdId: "ho-ab" }));
			assert.equal(peerA.drain().find((ev) => ev?.type === "ok")?.cmdId, "ho-ab");
			peerB.drain();
			const grantB1 = peerB.view.control?.yourGrantId;
			assert.ok(grantB1 !== undefined && grantB1 !== grantA1);

			// Old holder peerA trying to answer with old grantA1 -> refused!
			peerA.channel.receive(
				JSON.stringify({
					v: ATTACH_PROTOCOL_VERSION,
					type: "reply",
					requestId: realQuestionId,
					answers: [{ options: ["Red"] }],
					grantId: grantA1,
					cmdId: "q-old",
				}),
			);
			assert.equal(peerA.drain().find((ev) => ev?.type === "error")?.denialCode, "not-holder");
			assert.equal(askLifecycle.questionOnScreen()?.requestId, realQuestionId);

			// New holder peerB answers -> routes through answerOnScreen + real answerRound -> resolves handler ONCE!
			peerB.channel.receive(
				JSON.stringify({
					v: ATTACH_PROTOCOL_VERSION,
					type: "reply",
					requestId: realQuestionId,
					answers: [{ options: ["Blue"] }],
					grantId: grantB1,
					cmdId: "q-win",
				}),
			);
			assert.equal(peerB.drain().find((ev) => ev?.type === "ok")?.cmdId, "q-win");
			const qResult = await qPromise;
			assert.equal(qResult.cancelled, undefined);
			assert.equal(qResult.answers.length, 1);
			assert.equal(qResult.answers[0]?.answer, "Blue");
			assert.deepEqual(qResult.answers[0]?.options, ["Blue"]);
			assert.equal(closedQuestions.length, 1);
			assert.deepEqual(closedQuestions[0], {
				requestId: realQuestionId,
				status: "answered",
				answeredBy: "peerB",
			});

			// Repeated reply to closed realQuestionId -> stale, no second close!
			peerB.channel.receive(
				JSON.stringify({
					v: ATTACH_PROTOCOL_VERSION,
					type: "reply",
					requestId: realQuestionId,
					answers: [{ options: ["Red"] }],
					grantId: grantB1,
					cmdId: "q-dup",
				}),
			);
			assert.equal(peerB.drain().find((ev) => ev?.type === "error")?.code, "stale");
			assert.equal(closedQuestions.length, 1);

			// 6. Round-trip handover peerB -> peerA: stale grantA1 MUST be refused as stale-grant!
			peerB.channel.receive(
				JSON.stringify({
					v: ATTACH_PROTOCOL_VERSION,
					type: "control.handover",
					targetLinkId: linkA,
					grantId: grantB1,
					cmdId: "ho-ba",
				}),
			);
			assert.equal(peerB.drain().find((ev) => ev?.type === "ok")?.cmdId, "ho-ba");
			peerA.drain();
			const grantA2 = peerA.view.control?.yourGrantId;
			assert.ok(grantA2 !== undefined && grantA2 !== grantA1);

			peerA.channel.receive(
				JSON.stringify({
					v: ATTACH_PROTOCOL_VERSION,
					type: "say",
					text: "stale-aba",
					grantId: grantA1,
					cmdId: "cmd-aba",
				}),
			);
			const abaErr = peerA.drain().find((ev) => ev?.type === "error");
			assert.equal(abaErr?.denialCode, "stale-grant");
			assert.equal(abaErr?.cmdId, "cmd-aba");
			assert.deepEqual(said, ["allowed-1"]);

			// 7. Holder loss while a question waits -> grantState reserved -> reconnect keyed replay ->
			//    explicit local Alt+R reclaim while the question stays open and unanswered!
			const q2Promise = askLifecycle.handler(
				[{ question: "Proceed after loss?", options: [{ label: "Yes" }, { label: "No" }], fixedChoices: true }],
				{ turnId: "turn-2", toolCallId: "tc-2" },
			);
			await Promise.resolve();
			const q2 = openedQuestions.at(-1);
			assert.ok(q2 !== undefined && q2.requestId !== realQuestionId);

			peerA.channel.disconnected();
			peerB.drain();
			assert.equal(control.state().grant.state, "reserved");
			assert.equal(peerB.view.control?.grantState, "reserved");

			// Reconnect peerA2: gets keyed replay snapshot (distinct keys with equal text kept; duplicate key deduped).
			const peerA2 = connectClient("peerA-reconnected", "pair");
			assert.equal(peerA2.view.blocks.length, 2);
			assert.equal(peerA2.view.control?.grantState, "reserved");
			assert.notEqual(peerA2.view.linkId, linkA);
			host.publish({ type: "block", key: "k1", block: { kind: "request", text: "same text" } });
			host.publish({ type: "block", key: "k3", block: { kind: "request", text: "same text" } });
			peerA2.drain();
			assert.equal(peerA2.view.blocks.length, 3);

			// Non-reclaim keypress while reserved is blocked with reclaim hint; question stays open.
			const blockedBeforeLossKey = blockedNotices.length;
			deliverKey("\r");
			assert.equal(blockedNotices.length, blockedBeforeLossKey + 1);
			assert.match(blockedNotices.at(-1) ?? "", /Alt\+R/);
			assert.equal(control.state().grant.state, "reserved");
			assert.equal(askLifecycle.questionOnScreen()?.requestId, q2.requestId);

			// Explicit Alt+R reclaims local host control without answering or cancelling q2.
			deliverKey("\x1br");
			assert.equal(reclaimedNotices.length, 1);
			assert.equal(control.state().grant.state, "held");
			assert.equal(askLifecycle.questionOnScreen()?.requestId, q2.requestId);
			peerA2.drain();
			assert.equal(peerA2.view.control?.grantState, "held");
			assert.equal(peerA2.view.control?.holder?.linkId, control.initialLinkId);

			// Cleanly settle q2 through answerOnScreen so the real handler resolves with no dangling timer.
			const settledQ2 = askLifecycle.answerOnScreen(q2.requestId, [{ options: ["Yes"] }], {
				answeredBy: "host-owner",
			});
			assert.equal(settledQ2.status, "resolved");
			const q2Result = await q2Promise;
			assert.equal(q2Result.answers[0]?.answer, "Yes");
		} finally {
			offOpen();
			offClose();
			askLifecycle.dispose();
			tui.stop();
			host.close("test done");
		}
	});

	it("proves fresh host incarnations, owner resume bounds, non-independent rescue refusal, and all ordinary headless exit outcomes", () => {
		const starter: SessionControlLinkConfig = {
			principalId: "owner",
			principalKind: "human",
			surface: "tui",
			inputEligible: true,
			canApprove: true,
			canAnswerOperatorOnly: true,
			canRescueHeadless: true,
			canStop: true,
		};
		const m1 = createSessionControlMachine({
			sessionId: "sess-restart",
			ownerPrincipalId: "owner",
			initialMode: "interactive",
			starter,
		});
		const m2 = createSessionControlMachine({
			sessionId: "sess-restart",
			ownerPrincipalId: "owner",
			initialMode: "interactive",
			starter,
		});
		assert.notEqual(m1.incarnation, m2.incarnation);
		assert.notEqual(m1.initialLinkId, m2.initialLinkId);
		assert.notEqual(m1.initialGrantId, m2.initialGrantId);
		assert.equal(canResumeSessionOwner("alive", false), false);
		assert.equal(canResumeSessionOwner("foreign", false), false);
		assert.equal(canResumeSessionOwner("unknown", false), false);
		assert.equal(canResumeSessionOwner("gone", false), true);
		assert.equal(canResumeSessionOwner("alive", true), true);

		// Non-independent headless host refuses rescue.
		const jobStarter: SessionControlLinkConfig = {
			principalId: "job",
			principalKind: "headless-job",
			surface: "headless",
			inputEligible: true,
			canApprove: false,
			canAnswerOperatorOnly: false,
			canRescueHeadless: false,
			canStop: false,
		};
		const nonIndep = createSessionControlMachine({
			sessionId: "sess-non-indep",
			ownerPrincipalId: "owner",
			initialMode: "headless",
			independentHost: false,
			starter: jobStarter,
		});
		const watcher = nonIndep.admitLink({ sessionId: "sess-non-indep", ...starter });
		assert.equal(watcher.ok, true);
		if (watcher.ok) {
			const refused = nonIndep.rescueHeadless({ sessionId: "sess-non-indep", linkId: watcher.linkId });
			assert.equal(refused.ok, false);
			if (!refused.ok) assert.equal(refused.code, "host-not-independent");
		}

		// Every ordinary headless outcome (completed, failed, timed_out, canceled) exits once and refuses late rescue.
		for (const reason of ["completed", "failed", "timed_out", "canceled"] as const) {
			const exits: HeadlessCallerExitEvent[] = [];
			const hm = createSessionControlMachine({
				sessionId: `sess-ord-${reason}`,
				ownerPrincipalId: "owner",
				initialMode: "headless",
				independentHost: true,
				starter: jobStarter,
				onHeadlessCallerExit: (ev) => exits.push(ev),
			});
			const w = hm.admitLink({ sessionId: `sess-ord-${reason}`, ...starter });
			assert.equal(w.ok, true);
			const code = ordinaryExitCode(reason);
			const settled = hm.settleHeadlessCaller({ reason, exitCode: code });
			assert.equal(settled.ok, true);
			assert.equal(exits.length, 1);
			assert.equal(exits[0]?.reason, reason);
			assert.equal(exits[0]?.exitCode, code);
			// Duplicate settle and post-settlement rescue MUST both fail without emitting a second exit.
			assert.equal(hm.settleHeadlessCaller({ reason: "completed", exitCode: 0 }).ok, false);
			if (w.ok) {
				assert.equal(hm.rescueHeadless({ sessionId: `sess-ord-${reason}`, linkId: w.linkId }).ok, false);
			}
			assert.equal(exits.length, 1);
		}
	});
});
