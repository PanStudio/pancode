// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	answeredPermissionIds,
	approvalActions,
	BUDGET_SECONDS,
	deriveApprovalTimings,
	ESCALATION_SECONDS,
	sessionScopeRows,
} from "../client/chat/approval-model.js";
import type { Permission } from "../contracts/permissions.js";
import { Permissions } from "../server/acp/permissions.js";

const REQUESTED = Date.parse("2026-09-20T10:00:00.000Z");

function permission(overrides: Partial<Permission> = {}): Permission {
	return {
		id: "perm-1",
		turnId: "turn-1",
		toolCallId: "call-1",
		title: "edit",
		kind: "edit",
		requestedAt: new Date(REQUESTED).toISOString(),
		escalateAt: new Date(REQUESTED + ESCALATION_SECONDS * 1000).toISOString(),
		expiresAt: new Date(REQUESTED + BUDGET_SECONDS * 1000).toISOString(),
		status: "pending",
		canStopTurn: false,
		...overrides,
	};
}

test("the budget expires exactly at expiresAt and the remaining countdown never goes negative", () => {
	const value = permission();
	assert.equal(deriveApprovalTimings(value, REQUESTED + BUDGET_SECONDS * 1000 - 1).expired, false);
	const over = deriveApprovalTimings(value, REQUESTED + BUDGET_SECONDS * 1000 + 60_000);
	assert.equal(over.expired, true);
	assert.equal(over.remainingMs, 0);
	assert.equal(over.remainingSeconds, 0);
});

test("an answer the server refused as a conflict counts as given, so the card submits exactly once", () => {
	const answered = answeredPermissionIds([
		{ id: "p1", status: "success", problemCode: undefined },
		{ id: "p1", status: "error", problemCode: "conflict" },
		{ id: "p2", status: "error", problemCode: "conflict" },
		{ id: "p3", status: "error", problemCode: "internal" },
		{ id: "p4", status: "pending", problemCode: undefined },
		{ id: undefined, status: "success", problemCode: undefined },
	]);
	assert.deepEqual([...answered].sort(), ["p1", "p2"]);
	assert.equal(answered.has("p3"), false, "a failed answer can be sent again");
});

// ---- asks the app shows, and asks it declines without ending the session ------------------------

const CHOICES = [
	{ optionId: "allow-once", kind: "allow_once", name: "Approve once" },
	{ optionId: "reject-once", kind: "reject_once", name: "Deny" },
];
const ROW = [
	{ turnId: "turn-1", toolCallId: "dispatch-1", status: "in_progress", title: "dispatch", toolKind: "other" },
] as never;
function bridge(timing?: { escalateMs: number; budgetMs: number }) {
	const published: Array<[string, Permission]> = [];
	const declined: string[] = [];
	let cancelled = 0;
	const permissions = new Permissions(
		(type, permission) => published.push([type, permission]),
		async () => {
			cancelled += 1;
		},
		timing,
		(reason) => declined.push(reason),
	);
	return { permissions, published, declined, cancels: () => cancelled };
}

test("a sandbox escape's session option is drawn with its scope and answers with the agent's own id", async () => {
	const { permissions, published } = bridge();
	const scope = "script /repo/check.sh (sha256:0123456789ab) · cwd /repo · no env assignments";
	const options = [
		...CHOICES,
		{ optionId: "allow-session-scope", kind: "allow_always", name: `Allow for this session: ${scope}` },
	];
	const response = permissions.request("s-1", "turn-1", { sessionId: "s-1", toolCall: {}, options }, ROW);
	const card = published[0]?.[1];
	assert.equal(card?.sessionScope, scope);
	assert.deepEqual(
		approvalActions(card ?? { canStopTurn: false }).map((action) => action.decision),
		["reject", "allow-session-scope", "allow-once"],
	);
	assert.match(sessionScopeRows(card?.sessionScope)[0]?.value ?? "", /rerun of script \/repo\/check\.sh/);
	permissions.decide(card?.id ?? "", "allow-session-scope");
	assert.equal(published.at(-1)?.[1].status, "allowed");
	assert.deepEqual(await response, { outcome: { outcome: "selected", optionId: "allow-session-scope" } });

	// An ask without the option draws no session answer, and sending one is refused rather than allowed once.
	const plain = permissions.request("s-1", "turn-1", { sessionId: "s-1", toolCall: {}, options: CHOICES }, ROW);
	const plainCard = published.at(-1)?.[1];
	assert.equal(plainCard?.sessionScope, undefined);
	assert.deepEqual(approvalActions(plainCard ?? { canStopTurn: false }).length, 2);
	assert.throws(() => permissions.decide(plainCard?.id ?? "", "allow-session-scope"), /did not offer a session/);
	permissions.decide(plainCard?.id ?? "", "reject");
	await plain;
});

test("an ask the app cannot present is declined as cancelled and says why", async () => {
	const { permissions, published, declined } = bridge();
	const call = { toolCallId: "dispatch-1", title: "dispatch" };
	const allowOnly = [CHOICES[0]];
	const cancelled = { outcome: { outcome: "cancelled" } };
	assert.deepEqual(
		await permissions.request("s-1", "turn-1", { sessionId: "s-1", toolCall: call, options: allowOnly }, ROW),
		cancelled,
	);
	assert.deepEqual(
		await permissions.request("s-1", "turn-1", { sessionId: "s-2", toolCall: call, options: CHOICES }, ROW),
		cancelled,
	);
	assert.deepEqual(
		await permissions.request("s-1", null, { sessionId: "s-1", toolCall: call, options: CHOICES }, ROW),
		cancelled,
	);
	assert.deepEqual(published, []);
	assert.deepEqual(declined, ["no one-time allow or reject choice", "foreign session", "no active turn"]);
	// A second ask while one waits is declined; the first keeps its card.
	const first = permissions.request("s-1", "turn-1", { sessionId: "s-1", toolCall: call, options: CHOICES }, ROW);
	assert.deepEqual(
		await permissions.request("s-1", "turn-1", { sessionId: "s-1", toolCall: call, options: CHOICES }, ROW),
		cancelled,
	);
	assert.equal(declined.at(-1), "another approval is waiting");
	assert.equal(published.length, 1);
	permissions.cancel();
	assert.deepEqual(await first, cancelled);
});
