// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Maintainer-approved exhaustive breadth-first model check for Landing 3
 * session control (one test file, zero mocks of the logic under test).
 *
 * Exercises the real production modules:
 * - `createSessionControlMachine` & `canResumeSessionOwner` (`src/core/session-control-machine.ts`)
 * - `foldSessionControlView`, `HEADLESS_TAKEOVER_EXIT_CODE`, `formatHeadlessTakeoverNotice` (`src/core/views/session-control.ts`)
 * - `createHeadlessHostLifetime` & `runWatchedHeadlessCaller` (`src/core/headless-rescue.ts`)
 * - `createAttachHost` (`src/domains/attach/host.ts`) & `createAttachClientView`/`applyAttachEvent` (`src/domains/attach/client.ts`)
 *
 * Enumerates every reachable equivalence-class state breadth-first from both
 * initial states (`interactive` and `headless`) with no depth limit, verifying
 * every allowed, forbidden, repeated, stale-link, stale-grant, round-trip, and
 * liveness transition before visited-state pruning, and reporting the shortest
 * failing trace on any violation.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { Readable } from "node:stream";
import { describe, it } from "node:test";
import { createAcpElicitationChannel, createAcpInterviewChannel } from "../../src/acp/host-members.js";
import { createHeadlessHostLifetime, runWatchedHeadlessCaller } from "../../src/core/headless-rescue.js";
import {
	canResumeSessionOwner,
	createSessionControlMachine,
	type HeadlessCallerExitEvent,
	type SessionControlLinkConfig,
	type SessionControlMachine,
	type SessionControlRuntimeFacts,
} from "../../src/core/session-control-machine.js";
import { createTelemetryHub } from "../../src/core/telemetry/hub.js";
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
	attachApprovalView,
	attachQuestionView,
	parseAttachEvent,
} from "../../src/domains/attach/protocol.js";
import { createRescuedHeadlessScreenPorts } from "../../src/session-control/rescued-screen-ports.js";

const SESSION_ID = "sess-walk-1";
const OTHER_SESSION_ID = "sess-other-9";

type Actor = "O" | "P1" | "P2";
type P1Tier = "watch" | "elig" | "full";
type P2Tier = "watch" | "agent";
type DecisionKind = "none" | "q-norm" | "q-op" | "a-norm" | "a-op";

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
	| { readonly op: "settle-headless"; readonly reason: "completed" | "timed_out" }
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
	readonly lifetime: ReturnType<typeof createHeadlessHostLifetime>;
	readonly callerExits: HeadlessCallerExitEvent[];
	readonly actors: Record<Actor, ActorSlot>;
	p1Tier: P1Tier;
	p2Tier: P2Tier;
	work: "idle" | "running";
	decision: DecisionKind;
	decisionSeq: number;
	activeRequestId: string | null;
	closedRequestId: string | null;
	deadlineDisarmed: boolean;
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

function createHarness(initialMode: "interactive" | "headless"): Harness {
	const callerExits: HeadlessCallerExitEvent[] = [];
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
	let deadlineDisarmed = false;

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

	let lifetimeRef: ReturnType<typeof createHeadlessHostLifetime> | null = null;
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
			lifetimeRef?.handleCallerExit(event);
		},
	});
	const lifetime = createHeadlessHostLifetime({
		control: machine,
		disarmDeadline: () => {
			deadlineDisarmed = true;
		},
	});
	lifetimeRef = lifetime;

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
		lifetime,
		callerExits,
		actors,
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
		get deadlineDisarmed() {
			return deadlineDisarmed;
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
				h.lifetime.settleOrdinary("completed", 0);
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
			h.closedRequestId = h.activeRequestId;
			h.activeRequestId = null;
			h.decision = "none";
			h.machine.bumpViewSeq();
			return true;
		}
		case "expire-decision": {
			if (h.machine.state().mode === "ended" || h.decision === "none" || h.activeRequestId === null) return false;
			h.closedRequestId = h.activeRequestId;
			h.activeRequestId = null;
			h.decision = "none";
			h.machine.bumpViewSeq();
			return true;
		}
		case "settle-headless": {
			const settled = h.lifetime.settleOrdinary(action.reason, action.reason === "timed_out" ? 124 : 0);
			return settled !== null;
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

	// 3. Headless caller exits at most once, with exact exit code 6 + notice on rescue.
	assert.ok(h.callerExits.length <= 1, fail(`headless caller exited ${h.callerExits.length} times`));
	assert.equal(st.headlessCaller.exitCount, h.callerExits.length, fail("caller exitCount mismatch"));
	if (h.callerExits[0]?.reason === "rescued") {
		assert.equal(h.callerExits[0].exitCode, HEADLESS_TAKEOVER_EXIT_CODE, fail("rescued exit code must be 6"));
		assert.equal(
			h.callerExits[0].notice,
			formatHeadlessTakeoverNotice(SESSION_ID),
			fail("rescued notice must name session ID"),
		);
		assert.equal(h.deadlineDisarmed, true, fail("rescued job must disarm headless deadline"));
		assert.equal(h.lifetime.wasRescued(), true, fail("lifetime.wasRescued must be true after rescue"));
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
		// Never advertise input during pending decision.
		if (h.decision !== "none") {
			assert.equal(scoped.permitted.input, false, fail(`input advertised during ${h.decision} for ${a}`));
			assert.equal(scoped.permitted.steer, false, fail(`steer advertised during ${h.decision} for ${a}`));
		}
		// Non-holders are NEVER permitted to decide approvals, answer questions, stop, input, steer, interrupt, or handover.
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
 * Check EVERY forbidden, repeated, stale-link, stale-grant, round-trip, and
 * cross-session edge from the current state, asserting denial AND zero state mutation.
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

	// 2. Per-actor forbidden edges: watcher, stale link, stale grant (including same-link round-trip!), missing rights.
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

		// Same-link stale grant after control left and returned (round-trip) OR prior grant must NEVER authorize!
		if (liveId !== null && slot.sameLinkStaleGrantId !== null) {
			const isCurrentlyHolder = st.grant.state === "held" && st.grant.linkId === liveId;
			assertDeniedNoOp(
				`roundtrip-stale-grant-input(${a})`,
				h.machine.authorizeInput({
					sessionId: SESSION_ID,
					linkId: liveId,
					grantId: slot.sameLinkStaleGrantId,
					kind: "message",
				}),
				isCurrentlyHolder ? ["stale-grant", "session-ended"] : ["not-holder", "not-eligible", "session-ended"],
			);
			assertDeniedNoOp(
				`roundtrip-stale-grant-approval(${a})`,
				h.machine.authorizeApproval({
					sessionId: SESSION_ID,
					linkId: liveId,
					grantId: slot.sameLinkStaleGrantId,
				}),
				isCurrentlyHolder ? ["stale-grant", "session-ended"] : ["not-holder", "not-eligible", "session-ended"],
			);
			assertDeniedNoOp(
				`roundtrip-stale-grant-stop(${a})`,
				h.machine.stopSession({
					sessionId: SESSION_ID,
					linkId: liveId,
					grantId: slot.sameLinkStaleGrantId,
				}),
				isCurrentlyHolder ? ["stale-grant", "session-ended"] : ["not-holder", "not-eligible", "session-ended"],
			);
		}

		if (liveId !== null) {
			const isHolder = st.grant.state === "held" && st.grant.linkId === liveId;
			const myGrant = h.machine.grantFor(liveId);

			// Non-holder watcher cannot approve, answer, stop, input, or hand over (even if it has canApprove/canStop!).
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
			}

			// Holder checks: self-handover, holder-without-approve, holder-without-stop, operatorOnly, pending decision input block.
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
		// Pending decision ID MUST stay intact across handover/reclaim until answered.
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
		actions.push({ op: "settle-headless", reason: "completed" });
		actions.push({ op: "settle-headless", reason: "timed_out" });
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
			const next = replay(initialMode, node.path);
			const nextPath = [...node.path, action];
			const applied = applyAction(next, action);
			transitions += 1;
			// Check invariants BEFORE visited-state pruning on every single edge.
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

describe("session control exhaustive breadth-first walk (Landing 3)", () => {
	it("walks every reachable interactive state with zero violations", (t) => {
		const stats = runExhaustiveWalk("interactive");
		t.diagnostic(
			`interactive walk: states=${stats.states} transitions=${stats.transitions} forbiddenChecks=${stats.forbiddenChecks} progressChecks=${stats.progressChecks} maxDepth=${stats.maxDepth}`,
		);
		assert.ok(stats.states > 100, `expected rich interactive state space, got ${stats.states}`);
		assert.ok(stats.forbiddenChecks > 1000);
		assert.ok(stats.progressChecks > 50);
	});

	it("walks every reachable headless state (including rescue and ordinary exit) with zero violations", (t) => {
		const stats = runExhaustiveWalk("headless");
		t.diagnostic(
			`headless walk: states=${stats.states} transitions=${stats.transitions} forbiddenChecks=${stats.forbiddenChecks} progressChecks=${stats.progressChecks} maxDepth=${stats.maxDepth}`,
		);
		assert.ok(stats.states > 100, `expected rich headless state space, got ${stats.states}`);
		assert.ok(stats.forbiddenChecks > 1000);
		assert.ok(stats.progressChecks > 50);
	});

	it("enforces host grants, round-trip stale grant denial, cmdId correlation, and keyed fold over real attach host/client", () => {
		const said: string[] = [];
		const control = createSessionControlMachine({
			sessionId: "sess-attach-real",
			ownerPrincipalId: "host-owner",
			initialMode: "interactive",
			starter: {
				principalId: "host-owner",
				principalKind: "human",
				surface: "tui",
				inputEligible: true,
				canApprove: true,
				canAnswerOperatorOnly: true,
				canRescueHeadless: true,
				canStop: true,
			},
		});
		const host = createAttachHost({
			control,
			consent: {
				ceiling: () => "observer",
				subscribe: () => () => {},
			},
			notice: () => {},
			session: {
				sessionId: () => "sess-attach-real",
				transcript: () => [],
				status: () => ({ phase: "idle" }),
				snapshot: () => ({
					sessionId: "sess-attach-real",
					blocks: [
						{ key: "k1", block: { kind: "request", text: "same text" } },
						{ key: "k2", block: { kind: "request", text: "same text" } },
					],
					status: { phase: "idle" },
					pendingApprovals: [],
					pendingQuestions: [],
				}),
				pendingApprovals: () => [],
				resolveApproval: () => ({ status: "stale" }),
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

		const received: string[] = [];
		let closed = false;
		const channel = host.connect({
			send: (line) => received.push(line),
			close: () => {
				closed = true;
			},
		});
		const clientView = createAttachClientView();
		const drainEvents = () => {
			const out = received.splice(0).map((line) => parseAttachEvent(line));
			for (const ev of out) {
				if (ev !== null) applyAttachEvent(clientView, ev);
			}
			return out;
		};

		// Passive observer join: gets keyed snapshot (equal text with distinct keys preserved) and holdsInput=false.
		channel.receive(JSON.stringify({ v: ATTACH_PROTOCOL_VERSION, type: "hello", role: "observer", label: "viewer" }));
		drainEvents();
		assert.equal(clientView.blocks.length, 2);
		assert.equal(clientView.control?.you?.holdsInput, false);
		assert.equal(clientView.control?.yourGrantId, undefined);
		const obsLinkId = clientView.linkId;
		assert.ok(obsLinkId !== null);

		// Unauthorized say by passive observer returns structured refusal and NEVER disconnects viewer.
		channel.receive(JSON.stringify({ v: ATTACH_PROTOCOL_VERSION, type: "say", text: "denied", cmdId: "cmd-1" }));
		const refused = drainEvents().find((ev) => ev?.type === "error");
		assert.equal(refused?.type, "error");
		assert.equal(refused?.cmdId, "cmd-1");
		assert.equal(refused?.denialCode, "not-holder");
		assert.equal(closed, false);
		assert.equal(said.length, 0);

		// Explicit host-granted eligibility + handover without widening ceiling to pair!
		assert.equal(host.grantEligibility(obsLinkId, true)?.ok, true);
		const handover1 = control.handoverControl({
			sessionId: control.sessionId,
			fromLinkId: control.initialLinkId,
			grantId: control.initialGrantId,
			toLinkId: obsLinkId,
		});
		assert.equal(handover1.ok, true);
		host.broadcastControl();
		drainEvents();
		const grant1 = clientView.control?.yourGrantId;
		assert.ok(grant1 !== undefined);

		// Holder omitting grantId on raw attach wire MUST be refused as stale-grant (never substituted with grantFor!).
		channel.receive(
			JSON.stringify({ v: ATTACH_PROTOCOL_VERSION, type: "say", text: "omitted-grant", cmdId: "cmd-omit" }),
		);
		const omitErr = drainEvents().find((ev) => ev?.type === "error");
		assert.equal(omitErr?.type, "error");
		assert.equal(omitErr?.denialCode, "stale-grant");
		assert.equal(omitErr?.cmdId, "cmd-omit");
		assert.deepEqual(said, []);

		// Attach client input parser attaches captured grantId automatically and exposes :handover/:rescue/:reclaim/:control.
		const parsedSay = attachInputCommand("allowed-1", clientView);
		assert.ok("command" in parsedSay && parsedSay.command.type === "say" && parsedSay.command.grantId === grant1);
		const parsedHandover = attachInputCommand(`:handover ${control.initialLinkId}`, clientView);
		assert.ok(
			"command" in parsedHandover &&
				parsedHandover.command.type === "control.handover" &&
				parsedHandover.command.grantId === grant1 &&
				parsedHandover.command.targetLinkId === control.initialLinkId,
		);

		// Say with current grant1 succeeds with echoed cmdId.
		channel.receive(
			JSON.stringify({ v: ATTACH_PROTOCOL_VERSION, type: "say", text: "allowed-1", grantId: grant1, cmdId: "cmd-2" }),
		);
		const ok1 = drainEvents().find((ev) => ev?.type === "ok");
		assert.equal(ok1?.type, "ok");
		assert.equal(ok1?.cmdId, "cmd-2");
		assert.deepEqual(said, ["allowed-1"]);

		// Hand control back to host and then back again to obsLinkId (round-trip -> fresh grant2).
		const handoverBack = control.handoverControl({
			sessionId: control.sessionId,
			fromLinkId: obsLinkId,
			grantId: grant1,
			toLinkId: control.initialLinkId,
		});
		assert.equal(handoverBack.ok, true);
		if (!handoverBack.ok) return;
		const handover2 = control.handoverControl({
			sessionId: control.sessionId,
			fromLinkId: control.initialLinkId,
			grantId: handoverBack.grantId,
			toLinkId: obsLinkId,
		});
		assert.equal(handover2.ok, true);
		host.broadcastControl();
		drainEvents();
		const grant2 = clientView.control?.yourGrantId;
		assert.ok(grant2 !== undefined && grant2 !== grant1);

		// Late say carrying stale grant1 after round-trip MUST be rejected as stale-grant!
		channel.receive(
			JSON.stringify({ v: ATTACH_PROTOCOL_VERSION, type: "say", text: "stale", grantId: grant1, cmdId: "cmd-3" }),
		);
		const staleErr = drainEvents().find((ev) => ev?.type === "error");
		assert.equal(staleErr?.type, "error");
		assert.equal(staleErr?.denialCode, "stale-grant");
		assert.equal(staleErr?.cmdId, "cmd-3");
		assert.deepEqual(said, ["allowed-1"]);
		assert.equal(closed, false);

		// Replaying same block key deduplicates; distinct key with equal text is kept.
		host.publish({ type: "block", key: "k1", block: { kind: "request", text: "same text" } });
		host.publish({ type: "block", key: "k3", block: { kind: "request", text: "same text" } });
		drainEvents();
		assert.equal(clientView.blocks.length, 3);

		host.close("test done");
	});

	it("separates waiting headless caller exit 6 from real detached host lifetime and proves incarnation & resume bounds", async () => {
		// 1. Fresh host incarnations across separate hosts & resume owner proof.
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

		// 2. Non-independent host refuses headless rescue.
		const nonIndep = createSessionControlMachine({
			sessionId: "sess-non-indep",
			ownerPrincipalId: "owner",
			initialMode: "headless",
			independentHost: false,
			starter: {
				principalId: "job",
				principalKind: "headless-job",
				surface: "headless",
				inputEligible: true,
				canApprove: false,
				canAnswerOperatorOnly: false,
				canRescueHeadless: false,
				canStop: false,
			},
		});
		const watcher = nonIndep.admitLink({ sessionId: "sess-non-indep", ...starter });
		assert.equal(watcher.ok, true);
		if (watcher.ok) {
			const refused = nonIndep.rescueHeadless({ sessionId: "sess-non-indep", linkId: watcher.linkId });
			assert.equal(refused.ok, false);
			if (!refused.ok) assert.equal(refused.code, "host-not-independent");
		}

		// 3. Real detached child IPC rescue with private pipes: caller exits 6 immediately with one stderr line while child stays alive.
		let spawnedPid: number | undefined;
		const stderrChunks: string[] = [];
		const stdoutChunks: string[] = [];
		const rescueCode = await runWatchedHeadlessCaller({
			spawnHost: () => {
				const child = spawn(
					process.execPath,
					[
						"-e",
						`process.on("message", (m) => { if (m && m.type === "watched-host-ack") { process.send({type:"rescued",sessionId:"sess-live-42",exitCode:6,notice:${JSON.stringify(formatHeadlessTakeoverNotice("sess-live-42"))}}); process.disconnect(); setTimeout(() => { try { process.stdout.write("post-rescue-leak\\n"); } catch {} }, 50); setTimeout(() => {}, 15000); } }); process.send({type:"watched-host-hello",protocol:1});`,
					],
					{ detached: true, stdio: ["pipe", "pipe", "pipe", "ipc"] },
				);
				spawnedPid = child.pid;
				return child;
			},
			writeStdout: (c) => stdoutChunks.push(String(c)),
			writeStderr: (c) => stderrChunks.push(String(c)),
		});
		try {
			assert.equal(rescueCode, HEADLESS_TAKEOVER_EXIT_CODE);
			assert.equal(stdoutChunks.join(""), "");
			assert.equal(stderrChunks.join(""), `${formatHeadlessTakeoverNotice("sess-live-42")}\n`);
			assert.ok(spawnedPid !== undefined);
			// Independent host process MUST still be alive after caller exited with code 6!
			let alive = true;
			try {
				process.kill(spawnedPid, 0);
			} catch {
				alive = false;
			}
			assert.equal(alive, true, "detached host process died when waiting caller exited on rescue");
		} finally {
			if (spawnedPid !== undefined) {
				try {
					process.kill(spawnedPid, "SIGTERM");
				} catch {
					// Already exited.
				}
			}
		}

		// 4. Ordinary completion-first over private pipes preserves piped stdin bytes, synchronous exit-hook writeSync(1), and remapped exit code.
		const ordOut: string[] = [];
		const ordErr: string[] = [];
		const ordCode = await runWatchedHeadlessCaller({
			spawnHost: () =>
				spawn(
					process.execPath,
					[
						"-e",
						`const fs = require("node:fs"); let data = ""; process.stdin.on("data", (c) => { data += c.toString("utf8"); }); process.stdin.on("end", () => { process.once("exit", () => { process.exitCode = 4; fs.writeSync(1, JSON.stringify({ stdin: data, envelope: true }) + "\\n"); }); process.exit(0); });`,
					],
					{ detached: true, stdio: ["pipe", "pipe", "pipe", "ipc"] },
				),
			stdin: Readable.from(["verbatim-piped-task\n"]),
			writeStdout: (c) => ordOut.push(String(c)),
			writeStderr: (c) => ordErr.push(String(c)),
		});
		assert.equal(ordCode, 4);
		assert.deepEqual(JSON.parse(ordOut.join("").trim()), { stdin: "verbatim-piped-task\n", envelope: true });
		assert.equal(ordErr.join(""), "");

		// 5. Rescued headless host screen ports resolve real approval & question IDs over attach and end on control.stop.
		const bus = createTelemetryHub();
		const resumedIds: string[] = [];
		const rescuedPorts = createRescuedHeadlessScreenPorts({
			bus,
			registry: {
				resumeParkedCalls: async (req: { requestId?: string }) => {
					if (req.requestId !== undefined) resumedIds.push(req.requestId);
				},
				cancelParkedCall: () => {},
				cancelParkedCalls: () => {},
			} as unknown as Parameters<typeof createRescuedHeadlessScreenPorts>[0]["registry"],
		});
		const rescuedControl = createSessionControlMachine({
			sessionId: "sess-rescued-real",
			ownerPrincipalId: "owner",
			initialMode: "headless",
			independentHost: true,
			starter: {
				principalId: "headless-job:sess-rescued-real",
				principalKind: "headless-job",
				surface: "headless",
				inputEligible: true,
				canApprove: false,
				canAnswerOperatorOnly: false,
				canRescueHeadless: false,
				canStop: false,
			},
		});
		let stoppedReason: string | undefined;
		const rescuedHost = createAttachHost({
			control: rescuedControl,
			onSessionStopped: (reason) => {
				stoppedReason = reason ?? "stopped";
			},
			consent: { ceiling: () => "pair", subscribe: () => () => {} },
			notice: () => {},
			session: {
				sessionId: () => "sess-rescued-real",
				transcript: () => [],
				status: () => ({ phase: "idle" }),
				pendingApprovals: () => {
					const card = rescuedPorts.screen.cards?.().cardOnScreen() ?? null;
					return card === null ? [] : [attachApprovalView(card)];
				},
				resolveApproval: (requestId, decision, by) =>
					rescuedPorts.screen.cards?.().answerOnScreen(requestId, decision, {
						decidedBy: `attach:${by.clientId}`,
						name: by.clientId,
					})
						? { status: "resolved" }
						: { status: "stale" },
				pendingQuestions: () => {
					const q = rescuedPorts.screen.questions?.().questionOnScreen() ?? null;
					return q === null ? [] : [attachQuestionView(q)];
				},
				answerQuestion: (requestId, answers, by) =>
					rescuedPorts.screen.questions?.().answerOnScreen(requestId, answers, {
						answeredBy: `attach:${by.clientId}`,
					}) ?? { status: "stale" },
				say: () => ({ status: "accepted", via: "turn" }),
				ask: async () => ({ status: "refused", reason: "unused" }),
				interrupt: () => ({ status: "refused", detail: "idle" }),
				brief: () => "idle",
				instruction: () => "",
			},
		});
		const rx: string[] = [];
		const ch = rescuedHost.connect({ send: (l) => rx.push(l), close: () => {} });
		const cv = createAttachClientView();
		const drain = () => {
			const parsed = rx.splice(0).map((l) => parseAttachEvent(l));
			for (const ev of parsed) if (ev !== null) applyAttachEvent(cv, ev);
			return parsed;
		};
		ch.receive(JSON.stringify({ v: ATTACH_PROTOCOL_VERSION, type: "hello", role: "pair", label: "rescuer" }));
		drain();
		ch.receive(JSON.stringify({ v: ATTACH_PROTOCOL_VERSION, type: "control.rescue", cmdId: "r-1" }));
		const rescueOk = drain().find((ev) => ev?.type === "ok");
		assert.equal(rescueOk?.type, "ok");
		const rescuedGrant = cv.control?.yourGrantId;
		assert.ok(rescuedGrant !== undefined);
		assert.equal(cv.control?.permitted.stop, true);

		// Enqueue a real permission card and approve it by exact requestId with the rescuer's grant.
		rescuedPorts.enqueuePermission(
			{ tool: "bash", args: { command: "echo hi" } },
			{
				kind: "ask",
				classification: { actionClass: "shell_exec", readOnly: false, exposure: "local" },
				rejection: { short: "shell command", detail: "shell command" },
			} as unknown as Parameters<typeof rescuedPorts.enqueuePermission>[1],
			{ requestId: "perm-real-77" } as unknown as Parameters<typeof rescuedPorts.enqueuePermission>[2],
		);
		ch.receive(
			JSON.stringify({
				v: ATTACH_PROTOCOL_VERSION,
				type: "approve",
				requestId: "perm-real-77",
				grantId: rescuedGrant,
				cmdId: "r-2",
			}),
		);
		assert.equal(drain().find((ev) => ev?.type === "ok")?.cmdId, "r-2");
		assert.deepEqual(resumedIds, ["perm-real-77"]);

		// Open a real ask_user question and answer it by exact requestId with the rescuer's grant.
		const questionPromise = rescuedPorts.askUser([
			{ question: "Proceed?", options: [{ label: "Yes" }, { label: "No" }] },
		]);
		const openQ = rescuedPorts.screen.questions?.().questionOnScreen();
		assert.ok(openQ !== null && openQ !== undefined);
		ch.receive(
			JSON.stringify({
				v: ATTACH_PROTOCOL_VERSION,
				type: "reply",
				requestId: openQ.requestId,
				answers: [{ options: ["Yes"] }],
				grantId: rescuedGrant,
				cmdId: "r-3",
			}),
		);
		assert.equal(drain().find((ev) => ev?.type === "ok")?.cmdId, "r-3");
		const resolvedQ = await questionPromise;
		assert.equal(resolvedQ.answers[0]?.answer, "Yes");

		// End the rescued host cleanly via :stop -> control.stop with the rescuer's grant.
		const stopCmd = attachInputCommand(":stop", cv);
		assert.ok(
			"command" in stopCmd && stopCmd.command.type === "control.stop" && stopCmd.command.grantId === rescuedGrant,
		);
		ch.receive(JSON.stringify({ v: ATTACH_PROTOCOL_VERSION, ...stopCmd.command, cmdId: "r-4" }));
		assert.equal(drain().find((ev) => ev?.type === "ok")?.cmdId, "r-4");
		assert.equal(stoppedReason, "stopped");
		assert.equal(rescuedControl.state().mode, "ended");
		rescuedPorts.dispose();
		rescuedHost.close("done");
	});

	it("preserves captured grant across A-B-A, original timeout window, operator-only, and first-close-wins on ACP interviews", async () => {
		const control = createSessionControlMachine({
			sessionId: "sess-acp-int",
			ownerPrincipalId: "owner",
			initialMode: "interactive",
			starter: {
				principalId: "owner",
				principalKind: "human",
				surface: "acp",
				inputEligible: true,
				canApprove: true,
				canAnswerOperatorOnly: true,
				canRescueHeadless: true,
				canStop: true,
			},
		});
		const peer = control.admitLink({
			sessionId: "sess-acp-int",
			principalId: "peer",
			principalKind: "human",
			surface: "gui",
			inputEligible: true,
			canApprove: true,
			canAnswerOperatorOnly: false,
			canRescueHeadless: false,
			canStop: false,
		});
		assert.equal(peer.ok, true);
		if (!peer.ok) return;

		const channel = createAcpInterviewChannel();
		let resolveTransportReply = null as ((value: unknown) => void) | null;
		const detach = channel.attach({
			transport: {
				request: <T>() =>
					new Promise<T>((resolve) => {
						resolveTransportReply = (val) => resolve(val as T);
					}),
				notify: () => {},
			},
			sessionId: () => "sess-acp-int",
			enabled: () => true,
			timeoutMs: 120,
			captureDirectGrant: () => ({
				linkId: control.initialLinkId,
				grantId: control.grantFor(control.initialLinkId),
			}),
			authorizeDirectReply: (_reply, meta) => {
				if (meta.capturedGrant === null || meta.capturedGrant.grantId === null) return false;
				return control.authorizeQuestionAnswer({
					sessionId: "sess-acp-int",
					linkId: meta.capturedGrant.linkId,
					grantId: meta.capturedGrant.grantId,
					...(meta.operatorOnly ? { operatorOnly: true } : {}),
				}).ok;
			},
		});

		try {
			// 1. Open interview while owner holds initialGrantId -> A-B-A handover to peer and back -> fresh grant2.
			const askPromise = channel.ask([{ question: "Ship it?", options: [{ label: "Yes" }, { label: "No" }] }]);
			await Promise.resolve();
			const open = channel.pendingQuestions?.() ?? [];
			assert.equal(open.length, 1);
			const interviewId = open[0]?.requestId;
			assert.ok(interviewId !== undefined);

			const toPeer = control.handoverControl({
				sessionId: "sess-acp-int",
				fromLinkId: control.initialLinkId,
				grantId: control.initialGrantId,
				toLinkId: peer.linkId,
			});
			assert.equal(toPeer.ok, true);
			if (!toPeer.ok) return;
			const backToOwner = control.handoverControl({
				sessionId: "sess-acp-int",
				fromLinkId: peer.linkId,
				grantId: toPeer.grantId,
				toLinkId: control.initialLinkId,
			});
			assert.equal(backToOwner.ok, true);

			// Stale direct transport reply (using grant1 captured at open) MUST be rejected and keep interview open!
			resolveTransportReply?.({ answers: [{ question: "Ship it?", answer: "No", options: ["No"] }] });
			await Promise.resolve();
			assert.equal(channel.pendingQuestions?.().length, 1);

			// Explicit answerPending settles the exact same open interview once; second close returns stale-request.
			const first = channel.answerPending?.(interviewId, {
				answers: [{ question: "Ship it?", answer: "Yes", options: ["Yes"] }],
			});
			assert.equal(first?.ok, true);
			const second = channel.answerPending?.(interviewId, {
				answers: [{ question: "Ship it?", answer: "No", options: ["No"] }],
			});
			assert.equal(second?.ok, false);
			if (second !== undefined && !second.ok) assert.equal(second.code, "stale-request");
			const result = await askPromise;
			assert.equal(result.answers[0]?.answer, "Yes");

			// 2. Unauthorized direct reply on an operator_only round preserves remaining timeout expiry instead of hanging forever.
			const toPeer2 = control.handoverControl({
				sessionId: "sess-acp-int",
				fromLinkId: control.initialLinkId,
				grantId: control.grantFor(control.initialLinkId) ?? "",
				toLinkId: peer.linkId,
			});
			assert.equal(toPeer2.ok, true);
			const opAsk = channel.ask([{ question: "Hazard check?", operator_only: true }]);
			await Promise.resolve();
			// Direct transport reply while owner no longer holds grant is unauthorized -> falls through to remaining timeout -> timedOut.
			resolveTransportReply?.({ answers: [{ question: "Hazard check?", answer: "ignored" }] });
			const timedOutResult = await opAsk;
			assert.ok(timedOutResult.timedOut !== undefined);
		} finally {
			detach();
		}

		// 3. MCP elicitation channel: human holder accept/cancel via answerPending emits settled:true, watcher denied, expiry preserved.
		const elicitChannel = createAcpElicitationChannel();
		const cancelNotifies: Array<Record<string, unknown>> = [];
		let resolveElicitReply = null as ((value: unknown) => void) | null;
		const detachElicit = elicitChannel.attach({
			transport: {
				request: <T>() =>
					new Promise<T>((resolve) => {
						resolveElicitReply = (val) => resolve(val as T);
					}),
				notify: (_method, params) => {
					cancelNotifies.push(params as Record<string, unknown>);
				},
			},
			sessionId: () => "sess-acp-int",
			enabled: () => true,
			timeoutMs: 120,
			captureDirectGrant: () => ({
				linkId: control.initialLinkId,
				grantId: control.grantFor(control.initialLinkId),
			}),
			authorizeDirectReply: (_reply, meta) => {
				if (meta.capturedGrant === null || meta.capturedGrant.grantId === null) return false;
				const auth = control.authorizeQuestionAnswer({
					sessionId: "sess-acp-int",
					linkId: meta.capturedGrant.linkId,
					grantId: meta.capturedGrant.grantId,
				});
				if (!auth.ok) return false;
				return control.controlView(meta.capturedGrant.linkId).you?.principalKind === "human";
			},
		});
		try {
			// Peer currently holds control; owner's direct transport reply is unauthorized -> elicitation stays open until authorized holder answers.
			const abort = new AbortController();
			const elicitPromise = elicitChannel.elicit(
				"mcp-srv",
				{
					mode: "url",
					message: "Confirm link",
					url: "https://example.test",
					host: "example.test",
					domain: "example.test",
					warnings: [],
				},
				{ signal: abort.signal, awaitCompletion: false, consented: false },
			);
			await Promise.resolve();
			const pendingElicits = elicitChannel.pendingElicitations?.() ?? [];
			assert.equal(pendingElicits.length, 1);
			const elicitId = pendingElicits[0]?.requestId;
			assert.ok(elicitId !== undefined);

			// Unauthorized direct reply (owner does not hold grant) is ignored and leaves elicitation open.
			resolveElicitReply?.({ action: "accept" });
			await Promise.resolve();
			assert.equal(elicitChannel.pendingElicitations?.().length, 1);

			// Legitimate holder settles via answerPending (decline/cancel/accept) -> settled:true distinguishes from genuine cancel; second close stale.
			const settle1 = elicitChannel.answerPending?.(elicitId, { action: "decline" });
			assert.equal(settle1?.ok, true);
			const settle2 = elicitChannel.answerPending?.(elicitId, { action: "cancel" });
			assert.equal(settle2?.ok, false);
			if (settle2 !== undefined && !settle2.ok) assert.equal(settle2.code, "stale-request");
			const elicitOutcome = await elicitPromise;
			assert.deepEqual(elicitOutcome, { action: "decline" });
			assert.equal(cancelNotifies.at(-1)?.settled, true);
			assert.equal(cancelNotifies.at(-1)?.action, "decline");

			// Genuine abort produces a cancel notification WITHOUT settled:true.
			const abort2 = new AbortController();
			const elicitAbortPromise = elicitChannel.elicit(
				"mcp-srv",
				{ mode: "form", message: "Provide key", fields: [] },
				{ signal: abort2.signal, awaitCompletion: false, consented: false },
			);
			await Promise.resolve();
			abort2.abort();
			const abortedOutcome = await elicitAbortPromise;
			assert.deepEqual(abortedOutcome, { action: "cancel" });
			assert.equal(cancelNotifies.at(-1)?.settled, undefined);
			assert.equal(cancelNotifies.at(-1)?.status, "cancelled");
		} finally {
			detachElicit();
		}
	});
});
