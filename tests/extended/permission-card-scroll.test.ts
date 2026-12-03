// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { doesNotMatch, match, ok, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import { DISPATCH_READ_ROOTS_RULE_ID } from "../../src/core/views/approval-words.js";
import { stripTerminalSequences } from "../../src/engine/tui.js";
import type { MutationPreview } from "../../src/interactive/mutation-preview.js";
import { PancodeOverlayFrame } from "../../src/interactive/overlay-frame.js";
import { routeOverlayKey } from "../../src/interactive/overlay-key-routing.js";
import { createPermissionOverlayBody, PERMISSION_OVERLAY_WIDTH } from "../../src/interactive/permission-overlay.js";
import { permissionOverlayHint } from "../../src/interactive/permission-overlay-model.js";
import { describeReadRoots } from "../../src/lib/call-target/call-target.js";
import { mainApprovalRequestView } from "../../src/session-control/approval-request-facts.js";
import type { ApprovalRequestView } from "../../src/session-control/approval-request-view.js";

// BT-005: at 60x40 the safety-net card had 17 rows above the composer, and
// `?` opened terms that ended at "… 3 more rows" with no key that reached them.
const NET_VIEW: ApprovalRequestView = {
	requestId: "req-bt005",
	tool: "bash",
	actionClass: "execute",
	axis: { kind: "net", ruleId: "bash-hidden-content" },
	origin: { kind: "main" },
	reason: "bash blocked: execute",
	target: 'node -e "console.log(41+1)"',
};

const COLUMNS = 60;
const ROW_BUDGET = 12;
const CONTENT = Math.min(PERMISSION_OVERLAY_WIDTH, COLUMNS) - 4;

function plain(lines: ReadonlyArray<string>): string[] {
	return lines.map((line) => stripTerminalSequences(line));
}

test("open terms that overflow the frame scroll inside it and every row is reachable", () => {
	const body = createPermissionOverlayBody(NET_VIEW);
	body.toggleTerms();
	const frame = new PancodeOverlayFrame(body, "Safety-net confirmation", undefined, PERMISSION_OVERLAY_WIDTH);
	frame.setRowBudget(ROW_BUDGET);

	// Body rows sit between `│ ` and ` │`; the borders are the first and last rows.
	const inner = (rows: string[]): string[] => rows.slice(1, -1).map((row) => row.slice(2, -2).trimEnd());
	const seen = new Set<string>();
	let screen = plain(frame.render(COLUMNS));
	strictEqual(screen.length, ROW_BUDGET, "the card fills its rows and no more");
	ok(body.isCardScrollable(), "the open terms do not fit, so the card scrolls");
	doesNotMatch(screen.join("\n"), /more rows/u, "the frame never has to cut the card");
	match(screen[2] ?? "", /Panos wants to run a command\./u, "the call's identity stays at the top");
	match(screen.join("\n"), /↑↓ scroll/u, "the card names its scroll keys");
	match(screen.join("\n"), /Esc or Alt\+T hides/u, "the terms name their own way out");
	for (const row of inner(screen)) seen.add(row);

	// The terms are a layer of their own: the answer keys move to the rail while they are open.
	strictEqual(body.isShowingChoices(), false);
	match(permissionOverlayHint(COLUMNS - 4, "none", "open", true, false), /\[Enter\] allow/u);
	for (let step = 0; step < 20; step++) {
		ok(body.scrollCard(1), "a scrollable card consumes the arrow even at its end");
		screen = plain(frame.render(COLUMNS));
		strictEqual(screen.length, ROW_BUDGET);
		match(screen[2] ?? "", /Panos wants to run a command\./u);
		for (const row of inner(screen)) seen.add(row);
	}
	const whole = createPermissionOverlayBody(NET_VIEW);
	whole.toggleTerms();
	const rows = plain(whole.render(CONTENT)).map((row) => row.trimEnd());
	match(rows.join("\n"), /Hard-blocked actions remain blocked\./u);
	for (const row of rows) ok(seen.has(row), `unreachable card row: ${row}`);

	// Rows too few for the facts: the identity is on screen in every frame the keys are live.
	const pinned = createPermissionOverlayBody(NET_VIEW);
	pinned.toggleTerms();
	const tightFrame = new PancodeOverlayFrame(pinned, "Safety-net confirmation", undefined, PERMISSION_OVERLAY_WIDTH);
	tightFrame.setRowBudget(7);
	const reached = new Set<string>();
	for (const step of [...Array(30).fill(-1), ...Array(40).fill(1)]) {
		const frameRows = inner(plain(tightFrame.render(COLUMNS)));
		match(frameRows[1] ?? "", /Panos wants to run a command\./u, "the identity stays pinned");
		for (const row of frameRows) reached.add(row);
		pinned.scrollCard(step);
	}
	const unpinned = createPermissionOverlayBody(NET_VIEW);
	unpinned.toggleTerms();
	const unbudgeted = plain(unpinned.render(CONTENT)).slice(0, -1);
	for (const row of unbudgeted.filter((row) => !/\[(?:Enter|Esc|Alt\+X)\]/u.test(row)))
		ok(reached.has(row), `unreachable: ${row}`);
});

test("a dispatch root grant waits for every root, including those off the first page", () => {
	const paths = Array.from({ length: 16 }, (_, i) => `/outside/directory-${String(i).padStart(2, "0")}`);
	const view = mainApprovalRequestView(
		{ tool: "read", args: { paths } },
		{
			kind: "ask",
			classification: { actionClass: "read", reasons: [] },
			confirmationRuleId: DISPATCH_READ_ROOTS_RULE_ID,
			rejection: {
				short: describeReadRoots(paths),
				detail: "Each run may read only the outside roots it requested.",
				hints: [],
			},
		},
		{ requestId: "many", axis: `net:${DISPATCH_READ_ROOTS_RULE_ID}`, approvalAuthority: "operator" },
		"default",
		1,
	);
	strictEqual(view.netReason, "Each run may read only the outside roots it requested.");
	const body = createPermissionOverlayBody(view, undefined, () => ({ paths }));
	body.setBodyRows(8);
	let screen = plain(body.render(44)).join("\n");
	ok(body.choicesOutOfView());
	body.toggleInspect();
	body.render(44);
	ok(body.choicesOutOfView(), "raw arguments cannot release an unread scope");
	body.toggleInspect();
	for (let i = 0; i < 80 && body.choicesOutOfView(); i++) {
		body.scrollCard(1);
		screen += plain(body.render(44)).join("\n");
	}
	strictEqual(body.choicesOutOfView(), false);
	for (const path of paths) ok(screen.includes(path), `never displayed ${path}`);
});

test("a card that fits does not scroll and folding the terms resets the window", () => {
	const body = createPermissionOverlayBody(NET_VIEW);
	body.setBodyRows(ROW_BUDGET - 2);
	body.render(CONTENT);
	strictEqual(body.isCardScrollable(), false, "the folded card fits in 10 rows");
	strictEqual(body.scrollCard(1), false, "an arrow on a card that fits is not consumed");

	body.toggleTerms();
	body.render(CONTENT);
	ok(body.scrollCard(5));
	body.toggleTerms();
	body.toggleTerms();
	const reopened = plain(body.render(CONTENT)).join("\n");
	match(reopened, /^│ \[Enter\] allow\s+runs this one call/mu, "reopened terms start at their top");

	body.setBodyRows(0);
	const unbounded = plain(body.render(CONTENT)).join("\n");
	doesNotMatch(unbounded, /↑↓ scroll/u, "with no known budget the card renders whole");
	match(unbounded, /Hard-blocked actions remain blocked\./u);
});

test("arrows and pages reach the card's scroll while it owns the keys, and the footer names them", () => {
	const deltas: number[] = [];
	let scrollable = true;
	const deps = {
		cancelPermission: () => {},
		confirmPermission: () => {},
		stopTurnFromPermission: () => {},
		isInspectingMutation: () => false,
		scrollPermissionCard: (delta: number) => {
			if (!scrollable) return false;
			deltas.push(delta);
			return true;
		},
		closeOverlay: () => {},
	};
	const matches = () => false;
	ok(routeOverlayKey("\x1b[B", "permission-confirm", deps as never, matches));
	ok(routeOverlayKey("\x1b[A", "permission-confirm", deps as never, matches));
	ok(routeOverlayKey("\x1b[6~", "permission-confirm", deps as never, matches));
	strictEqual(deltas.length, 3);
	ok((deltas[0] ?? 0) > 0 && (deltas[1] ?? 0) < 0 && (deltas[2] ?? 0) > 1);
	// A card that fits leaves the arrow to the modal, which swallows it.
	scrollable = false;
	ok(routeOverlayKey("\x1b[B", "permission-confirm", deps as never, matches));
	strictEqual(deltas.length, 3);

	match(permissionOverlayHint(100, "none", "open", true), /\[↑↓\] scroll/u);
	doesNotMatch(permissionOverlayHint(100, "none", "open", false), /scroll/u);
});

function assertBoundedInspect(
	label: string,
	body: ReturnType<typeof createPermissionOverlayBody>,
	width: number,
	rowBudget: number,
	expected: ReadonlyArray<string>,
	verdict: string,
): void {
	const frame = new PancodeOverlayFrame(body, "Permission required", undefined, PERMISSION_OVERLAY_WIDTH);
	const seen: string[] = [];
	let lastText = "";
	for (let step = 0; step < 30; step++) {
		body.setBodyRows(rowBudget);
		const direct = plain(body.render(width));
		ok(direct.length <= rowBudget, `${label} direct: ${direct.length} > ${rowBudget}`);
		const dock = plain(frame.renderDockBody(width, rowBudget));
		ok(dock.length <= rowBudget, `${label} dock: ${dock.length} > ${rowBudget}`);
		lastText = dock.join("\n");
		doesNotMatch(lastText, /more rows/u, `${label} overflowed`);
		if (rowBudget >= 6) match(lastText, /↑↓/u, `${label} step ${step}: missing scroll position cue`);
		const verdictOnScreen = lastText.includes(verdict);
		if (rowBudget >= 4) ok(verdictOnScreen, `${label} step ${step}: lost pinned "${verdict}"`);
		// Enter never answers an unnamed call: when a 3-row dock scrolls past the verdict, choicesOutOfView() gates it.
		strictEqual(body.choicesOutOfView(), !verdictOnScreen, `${label} step ${step}: choicesOutOfView mismatch`);
		if (!verdictOnScreen) {
			doesNotMatch(
				permissionOverlayHint(width, "open", "closed", false, false, undefined, false, true),
				/\[Enter\] allow/u,
				`${label} step ${step}: rail offered Enter without verdict`,
			);
		}
		seen.push(...dock);
		body.scrollInspect(1);
	}
	const joined = seen.join("\n");
	match(joined, /↑↓/u, `${label}: never showed a scroll position cue`);
	for (const text of expected) ok(joined.includes(text), `${label} missed "${text}"`);
	if (rowBudget >= 4) ok(lastText.includes(verdict), `${label} at end: lost pinned "${verdict}"`);
	else strictEqual(body.choicesOutOfView(), !lastText.includes(verdict), `${label} at end: choicesOutOfView mismatch`);
}

test("tiny dock budgets fit mutation preview and exact invocation without overflow and keep the verdict pinned", () => {
	const mutationFacts = { kind: "edit" as const, bytes: 128, replacements: 1, digest: "1234567890abcdef" };
	const mutationView: ApprovalRequestView = {
		requestId: "req-tiny-mutation",
		tool: "edit",
		actionClass: "write",
		axis: { kind: "autonomy", level: "default" },
		origin: { kind: "main" },
		reach: "workspace",
		reason: "edit blocked: write",
		target: "src/app.ts",
		mutation: mutationFacts,
	};
	const previewLines = [
		"@@ -1,4 +1,4 @@",
		" const alpha = 1;",
		"-const beta = 'old';",
		"+const beta = 'new';",
		" const gamma = 3;",
		" const delta = 4;",
	];
	const preview: MutationPreview = {
		facts: mutationFacts,
		heading: "Effective diff for src/app.ts",
		body: previewLines,
		neutralized: true,
		tabsExpanded: true,
	};
	const commandLines = [
		"echo step-one",
		"echo step-two",
		"echo step-three",
		"echo step-four",
		"echo step-five",
		"echo step-six",
	];
	const bashView: ApprovalRequestView = {
		requestId: "req-tiny-bash",
		tool: "bash",
		actionClass: "execute",
		axis: { kind: "autonomy", level: "default" },
		origin: { kind: "main" },
		reason: "bash blocked: execute",
		target: commandLines.join(" && "),
		consequence: ["modifies build artifacts outside tmp", "restarts the local daemon"],
	};

	for (const columns of [80, 120]) {
		const width = Math.min(PERMISSION_OVERLAY_WIDTH, columns) - 4;
		for (const rowBudget of [6, 4, 3]) {
			const mutationBody = createPermissionOverlayBody(mutationView, () => preview);
			mutationBody.toggleInspect();
			assertBoundedInspect(
				`mutation ${columns}c/${rowBudget}r`,
				mutationBody,
				width,
				rowBudget,
				[
					...previewLines.map((line) => line.trim()),
					"Rendered safely: control characters shown as ·, tabs shown as spaces.",
				],
				"Panos wants to edit a file",
			);

			const bashBody = createPermissionOverlayBody(bashView, undefined, () => ({
				command: commandLines.join("\n"),
			}));
			bashBody.toggleInspect();
			assertBoundedInspect(
				`bash ${columns}c/${rowBudget}r`,
				bashBody,
				width,
				rowBudget,
				[...commandLines, "Exact invocation", ...(bashView.consequence ?? [])],
				"Panos wants to run a command.",
			);
		}
	}

	// At 40 cols on a <= 8-row dock, compact mutation headers fold remaining verdict, target, consequence, and fact rows into scroll (225).
	const narrowMutation = createPermissionOverlayBody(
		{
			...mutationView,
			reach: "outside-workspace",
			target: "src/domains/interactive/deeply/nested/permission-card-layout.ts",
			consequence: ["overwrites release config"],
			netReason: "writes outside workspace",
		},
		() => preview,
	);
	narrowMutation.toggleInspect();
	assertBoundedInspect(
		"mutation 40c/6r",
		narrowMutation,
		36,
		6,
		[
			"edit a file outside this",
			"workspace.",
			"overwrites release config",
			"permission-card-layout.ts",
			"writes outside",
			"128 B",
			...previewLines.map((line) => line.trim()),
		],
		"Panos wants to",
	);

	// One-row position cue never truncates content at 40c/4r exact view or 80c/3r Terms with a wide command.
	const narrowBash = createPermissionOverlayBody(bashView, undefined, () => ({
		command: commandLines.join("\n"),
	}));
	narrowBash.toggleInspect();
	assertBoundedInspect("bash 40c/4r", narrowBash, 36, 4, ["command › echo step-one", ...commandLines], "Panos wants to");

	const wideCommand = "a".repeat(67);
	const termsBody = createPermissionOverlayBody({ ...NET_VIEW, target: wideCommand });
	termsBody.toggleTerms();
	const termsFrame = new PancodeOverlayFrame(termsBody, "Safety-net confirmation", undefined, PERMISSION_OVERLAY_WIDTH);
	let sawCommand = false;
	for (let step = 0; step < 25; step++) {
		const dock = plain(termsFrame.renderDockBody(76, 3));
		ok(dock.length <= 3, `terms 80c/3r step ${step}: overflowed`);
		const joined = dock.join("\n");
		if (joined.includes(wideCommand)) sawCommand = true;
		doesNotMatch(joined, /a+…/u, `terms 80c/3r step ${step}: wide command was cut by position cue`);
		if (!sawCommand)
			strictEqual(termsBody.choicesOutOfView(), true, `terms 80c/3r step ${step}: Enter live before full command`);
		termsBody.scrollCard(1);
	}
	ok(sawCommand, "terms 80c/3r: full wide command row was reached uncut");
	strictEqual(termsBody.choicesOutOfView(), false, "terms 80c/3r: Enter enabled once uncut command was seen");
});
