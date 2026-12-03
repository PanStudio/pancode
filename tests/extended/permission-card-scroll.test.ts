// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { doesNotMatch, match, ok, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import { stripTerminalSequences } from "../../src/engine/tui.js";
import type { MutationPreview } from "../../src/interactive/mutation-preview.js";
import { PancodeOverlayFrame } from "../../src/interactive/overlay-frame.js";
import { routeOverlayKey } from "../../src/interactive/overlay-key-routing.js";
import { createPermissionOverlayBody, PERMISSION_OVERLAY_WIDTH } from "../../src/interactive/permission-overlay.js";
import { permissionOverlayHint } from "../../src/interactive/permission-overlay-model.js";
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

test("tiny dock budgets fit mutation preview and exact invocation without overflow and reach every line", () => {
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
	};

	for (const columns of [80, 120]) {
		const width = Math.min(PERMISSION_OVERLAY_WIDTH, columns) - 4;
		for (const rowBudget of [6, 4, 3]) {
			// Mutation preview with neutralized + tabsExpanded tail note
			const mutationBody = createPermissionOverlayBody(mutationView, () => preview);
			mutationBody.toggleInspect();
			const mutationFrame = new PancodeOverlayFrame(
				mutationBody,
				"Permission required",
				undefined,
				PERMISSION_OVERLAY_WIDTH,
			);
			const mutationSeen: string[] = [];
			for (let step = 0; step < 30; step++) {
				mutationBody.setBodyRows(rowBudget);
				const direct = plain(mutationBody.render(width));
				ok(direct.length <= rowBudget, `mutation ${columns}c/${rowBudget}r direct: ${direct.length} > ${rowBudget}`);
				const dock = plain(mutationFrame.renderDockBody(width, rowBudget));
				ok(dock.length <= rowBudget, `mutation ${columns}c/${rowBudget}r dock: ${dock.length} > ${rowBudget}`);
				doesNotMatch(dock.join("\n"), /more rows/u, `mutation ${columns}c/${rowBudget}r overflowed`);
				mutationSeen.push(...dock);
				mutationBody.scrollInspect(1);
			}
			const mutationJoined = mutationSeen.join("\n");
			for (const line of previewLines) {
				ok(mutationJoined.includes(line.trim()), `mutation ${columns}c/${rowBudget}r missed "${line}"`);
			}
			ok(
				mutationJoined.includes("tabs shown as spaces"),
				`mutation ${columns}c/${rowBudget}r missed neutralized/tabs tail note`,
			);

			// Exact invocation on bash call
			const bashBody = createPermissionOverlayBody(bashView, undefined, () => ({
				command: commandLines.join("\n"),
			}));
			bashBody.toggleInspect();
			const bashFrame = new PancodeOverlayFrame(bashBody, "Permission required", undefined, PERMISSION_OVERLAY_WIDTH);
			const bashSeen: string[] = [];
			for (let step = 0; step < 30; step++) {
				bashBody.setBodyRows(rowBudget);
				const direct = plain(bashBody.render(width));
				ok(direct.length <= rowBudget, `bash ${columns}c/${rowBudget}r direct: ${direct.length} > ${rowBudget}`);
				const dock = plain(bashFrame.renderDockBody(width, rowBudget));
				ok(dock.length <= rowBudget, `bash ${columns}c/${rowBudget}r dock: ${dock.length} > ${rowBudget}`);
				doesNotMatch(dock.join("\n"), /more rows/u, `bash ${columns}c/${rowBudget}r overflowed`);
				bashSeen.push(...dock);
				bashBody.scrollInspect(1);
			}
			const bashJoined = bashSeen.join("\n");
			for (const line of commandLines) {
				ok(bashJoined.includes(line), `bash ${columns}c/${rowBudget}r missed "${line}"`);
			}
			ok(bashJoined.includes("Exact invocation"), `bash ${columns}c/${rowBudget}r missed invocation header`);
		}
	}
});
