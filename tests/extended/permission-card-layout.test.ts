// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, doesNotMatch, match, ok, strictEqual } from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import { createTelemetryHub } from "../../src/core/telemetry/hub.js";
import type { PermissionResolvedPayload } from "../../src/core/telemetry/live-events.js";
import { ToolNames } from "../../src/core/tool-names.js";
import { type MainCallReach, mainCallReach } from "../../src/domains/safety/call-consequence.js";
import type { SafetyDecision } from "../../src/domains/safety/contract.js";
import {
	classifyDecisionPresentation,
	decisionFactsForPermission,
} from "../../src/domains/safety/decision-presentation.js";
import { SANDBOX_ESCAPE_REASON, SANDBOX_ESCAPE_RULE_ID } from "../../src/domains/safety/sandbox-escape.js";
import {
	AWAY_ASK_WINDOW_MS,
	permissionCardWindowMs,
	UNATTENDED_ALLOWED_BY,
	YOLO_ASK_WINDOW_FLOOR_SECONDS,
} from "../../src/domains/safety/unattended.js";
import { getKeybindings, setKeybindings, stripTerminalSequences, visibleWidth } from "../../src/engine/tui.js";
import { createWorkerSafety } from "../../src/engine/worker-tools.js";
import { CARD_CALLOUT_MAX_WIDTH } from "../../src/interactive/card.js";
import { createKeybindingManager } from "../../src/interactive/keybinding-manager.js";
import { type OverlayState, routeOverlayKey } from "../../src/interactive/overlay-key-routing.js";
import {
	createOverlayPermissionLifecycle,
	type OverlayPermissionLifecycle,
} from "../../src/interactive/overlay-permission-lifecycle.js";
import { permissionHintEntries, slashDraftUnderApprovalNotice } from "../../src/interactive/permission-hint.js";
import { createPermissionOverlayBody, PERMISSION_OVERLAY_WIDTH } from "../../src/interactive/permission-overlay.js";
import { permissionOverlayHint } from "../../src/interactive/permission-overlay-model.js";
import { createPermissionSettleWindow, PERMISSION_SETTLE_MS } from "../../src/interactive/permission-settle.js";
import { renderToolAwaitingApproval } from "../../src/interactive/renderers/tool-approval-cards.js";
import { GLYPH, pancodeTheme } from "../../src/interactive/theme/index.js";
import {
	fitSides,
	heightClass,
	keyCap,
	openIsland,
	type SideUnit,
	statusChip,
	widthClass,
} from "../../src/interactive/theme/primitives.js";
import type { UnattendedTimers } from "../../src/interactive/unattended-countdown.js";
import { CALL_TARGET_MAX_CHARS, describeCallTarget } from "../../src/lib/call-target/call-target.js";
import { mainApprovalRequestView } from "../../src/session-control/approval-request-facts.js";
import type { ApprovalRequestView } from "../../src/session-control/approval-request-view.js";
import { createConfigurePancodeTool } from "../../src/tools/configure-pancode.js";
import { createRegistry } from "../../src/tools/registry.js";
import { writeTool } from "../../src/tools/write.js";

const DEEP_TARGET =
	"/home/researcher/projects/high-entropy-alloys/sigma-phase-onset/.research/tasks/task-03/task-03-protocol-arc-melting-and-aging.md · content=<string 4173 bytes>";

test("a worker bash target keeps command boundaries without terminal controls", () => {
	const command = "rm -rf scratch-a\r\nrm -rf scratch-b";
	const target = describeCallTarget("bash", { command, output_policy: "bounded" });
	strictEqual(target, "rm -rf scratch-a ⏎ rm -rf scratch-b");
	const hostile = describeCallTarget("bash", {
		command: `rm -rf scratch-a\u001b]0;hidden\ntext\u0007\nrm -rf scratch-b`,
	});
	strictEqual(hostile, "rm -rf scratch-a\\u{1b}]0;hidden ⏎ text\\u{7} ⏎ rm -rf scratch-b");
	const body = createPermissionOverlayBody({
		...WRITE_VIEW,
		tool: "bash",
		actionClass: "execute",
		target,
		origin: { kind: "worker", runId: "worker-1", agentId: "coder" },
	});
	match(plain(body.render(76)).join(" "), /scratch-a ⏎ rm -rf scratch-b/u);
	const bounded = describeCallTarget("bash", { command: `${command}\n`.repeat(30) });
	ok(bounded.length <= CALL_TARGET_MAX_CHARS);
	ok(/ … \+\d+ more characters$/u.test(bounded));
});

test("an escape card shows the agent's stated reason as its words, sanitized, and no other card does", () => {
	const escapeAsk = {
		kind: "ask",
		classification: { actionClass: "execute", reasons: [SANDBOX_ESCAPE_REASON] },
		rejection: { short: "bash asks: sandbox escape", detail: SANDBOX_ESCAPE_REASON, hints: [] },
		policy: { ruleId: SANDBOX_ESCAPE_RULE_ID, reasonCode: SANDBOX_ESCAPE_RULE_ID, reasons: [SANDBOX_ESCAPE_REASON] },
	} as unknown as SafetyDecision;
	const args = {
		command: "npm publish",
		unsandboxed: true,
		unsandboxed_reason: "the sandbox hides\u001b[2J ~/.npmrc,\n which the publish needs",
	};
	const view = mainApprovalRequestView({ tool: ToolNames.Bash, args }, escapeAsk, undefined, "default", undefined);
	strictEqual(view.escapeReason, "the sandbox hides ~/.npmrc, which the publish needs");
	const rows = plain(createPermissionOverlayBody(view).render(contentWidth(120))).join("\n");
	match(rows, /agent says\s+the sandbox hides/u);
	const contained = {
		...escapeAsk,
		classification: { actionClass: "execute", reasons: [] },
		policy: { ruleId: "default-execute", reasonCode: "default-execute", reasons: [] },
	} as unknown as SafetyDecision;
	strictEqual(
		mainApprovalRequestView({ tool: ToolNames.Bash, args }, contained, undefined, "default", undefined).escapeReason,
		undefined,
	);
});

const WRITE_VIEW: ApprovalRequestView = {
	requestId: "req-1",
	tool: "write",
	actionClass: "write",
	axis: { kind: "autonomy", level: "default" },
	origin: { kind: "main" },
	reach: "workspace",
	reason: "write blocked: write",
	target: DEEP_TARGET,
	mutation: { kind: "write", bytes: 4173, replacements: 1, digest: "6e068cd0028e23c4" },
};

function plain(lines: ReadonlyArray<string>): string[] {
	return lines.map((line) => stripTerminalSequences(line));
}

/** The content width a boxed frame hands the card at a terminal width: the box, clamped, minus borders and pads. */
function contentWidth(columns: number): number {
	return Math.min(PERMISSION_OVERLAY_WIDTH, columns) - 4;
}

test("a card claims the workspace, and its allow button names it, only for a reach every named place shows", (t) => {
	const parent = realpathSync(mkdtempSync(join(tmpdir(), "pancode-reach-")));
	t.after(() => rmSync(parent, { recursive: true, force: true }));
	const ws = join(parent, "ws");
	mkdirSync(join(ws, "docs"), { recursive: true });
	const decision = { kind: "ask" } as unknown as SafetyDecision;
	const reach = (tool: string, args: Record<string, unknown>) => mainCallReach({ tool, args }, decision, ws);
	strictEqual(reach(ToolNames.Write, { path: "routes/$id.tsx", content: "x" }), "workspace");
	strictEqual(reach(ToolNames.Write, { path: "../w.txt", content: "x" }), "outside-workspace");
	// A sandboxed shell can read anywhere, so naming only workspace files does not establish the workspace.
	strictEqual(reach(ToolNames.Bash, { command: "cat README.md" }), "unknown");
	strictEqual(reach(ToolNames.Bash, { command: "cat ../note.txt" }), "outside-workspace");
	strictEqual(reach(ToolNames.Bash, { command: "cd docs && cat ../README.md" }), "unknown");
	strictEqual(reach(ToolNames.Bash, { command: "cd docs && touch ../note.txt" }), "unknown");
	strictEqual(reach(ToolNames.Bash, { command: "cd docs && cd ../.. && ls" }), "outside-workspace");
	strictEqual(reach(ToolNames.RunScript, { script: "x.py", inputs: [join(parent, "blob.txt")] }), "outside-workspace");
	strictEqual(reach(ToolNames.RunScript, { script: "x.py", inputs: ["t1:b.txt"] }), "unknown");
	const allowLabel = (callReach: MainCallReach) =>
		classifyDecisionPresentation(
			decisionFactsForPermission({
				tool: ToolNames.Bash,
				actionClass: "execute",
				axis: { kind: "autonomy", level: "default" },
				origin: { kind: "main" },
				reach: callReach,
			}),
		).requiredActions.find((action) => action.id === "approve-once")?.label;
	strictEqual(allowLabel("workspace"), "Approve workspace action once");
	strictEqual(allowLabel("outside-workspace"), "Approve action once");
	strictEqual(allowLabel("unknown"), "Approve action once");
});

test("a fresh card shows allow dimmed while Enter cannot answer it yet, in the same words", () => {
	const theme = pancodeTheme();
	let settling = true;
	const body = createPermissionOverlayBody(
		WRITE_VIEW,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		() => settling,
	);
	const allowRow = (lines: ReadonlyArray<string>): string => {
		const row = lines.find((line) => /\[Enter\] allow/u.test(stripTerminalSequences(line)));
		ok(row !== undefined, "the card shows the allow row");
		return row;
	};
	const denyRow = (lines: ReadonlyArray<string>): string =>
		lines.find((line) => /\[Esc\]\s+deny/u.test(stripTerminalSequences(line))) ?? "";
	for (const rows of [0, 9]) {
		body.setBodyRows(rows);
		settling = true;
		const held = body.render(76);
		ok(allowRow(held).includes(theme.fg("annotation", "[Enter]")), `allow is dimmed (rows ${rows})`);
		ok(!allowRow(held).includes(keyCap(theme, "Enter")), `allow lost its key color (rows ${rows})`);
		ok(denyRow(held).includes(keyCap(theme, "Esc")), `deny keeps its key color (rows ${rows})`);
		settling = false;
		const live = body.render(76);
		ok(allowRow(live).includes(keyCap(theme, "Enter")), `allow returns to the key color (rows ${rows})`);
		deepStrictEqual(plain(held), plain(live));
	}
});

test("a permission card refreshes portable hints when the menu key changes", () => {
	const previous = getKeybindings();
	const terminal = process.env.TERM_PROGRAM;
	process.env.TERM_PROGRAM = "Apple_Terminal";
	const manager = createKeybindingManager(DEFAULT_SETTINGS, {});
	try {
		const body = createPermissionOverlayBody(WRITE_VIEW);
		const text = () => plain(body.render(contentWidth(120))).join(" ");
		match(text(), /\[Ctrl\+G X\] deny and stop/u);
		manager.reload({ "pancode.leader": "ctrl+b" });
		match(text(), /\[Ctrl\+B X\] deny and stop/u);
		doesNotMatch(text(), /Ctrl\+G/u);
		manager.reload({ "pancode.leader": [] });
		match(text(), /\[Alt\+X\] deny and stop/u);
	} finally {
		setKeybindings(previous);
		if (terminal === undefined) delete process.env.TERM_PROGRAM;
		else process.env.TERM_PROGRAM = terminal;
	}
});

for (const columns of [80, 120, 160]) {
	test(`${columns} columns: the folded card leads with the call and keeps the whole target`, () => {
		const width = contentWidth(columns);
		const body = createPermissionOverlayBody(WRITE_VIEW);
		const lines = plain(body.render(width));
		for (const line of lines) ok(visibleWidth(line) <= width, `${visibleWidth(line)} > ${width}: ${line}`);
		strictEqual(lines[0], "± write · default autonomy");
		// The path is folded under its label, never cut: every token survives.
		const joined = lines
			.join(" ")
			.replace(/\s*▌\s*/gu, " ")
			.replace(/\s+/g, " ");
		for (const token of ["task-03-protocol-arc-melting-and-aging.md", "sha256 6e068cd0028e23c4"]) {
			ok(joined.includes(token), `${columns}: lost "${token}"`);
		}
		doesNotMatch(joined, /…/u, "nothing is ellipsized");
		doesNotMatch(joined, /content=</u, "the size placeholder is left to the mutation row");
		ok(lines.length <= 10, `${lines.length} rows: the folded card stays short`);
		ok(!joined.includes("Hard-blocked actions remain blocked"), "standing terms are folded");
		ok(!joined.includes("Consequence:"), "standing terms are folded");
		match(
			joined,
			/\[Enter\] allow\s+runs this one call \[Esc\] deny\s+skips it \[Alt\+X\] deny and stop\s+ends the turn/u,
		);
		match(lines[0] ?? "", /default autonomy/u);

		body.toggleTerms();
		const opened = plain(body.render(width)).join(" ");
		ok(opened.includes("Hard-blocked actions remain blocked."));
		ok(opened.includes("Approval allows this one call to write, which writes files."));
		ok(opened.includes("Reversible: not guaranteed."));
		body.toggleTerms();
		strictEqual(body.isShowingTerms(), false);
	});
}

test("in a wide dock the card's sentences stop at the callout width, its facts and inspection keep the dock's columns", () => {
	const dock = 196;
	const advisory =
		"PanCode's safety judge gave no verdict because its answer could not be read, so this call needs your decision.";
	const command = `node scripts/release.mjs --channel nightly --notes ${"x".repeat(150)}`;
	const { mutation: _write, ...call } = WRITE_VIEW;
	const body = createPermissionOverlayBody(
		{ ...call, tool: "bash", actionClass: "execute", target: command },
		undefined,
		() => ({ command }),
		() => advisory,
	);
	const card = plain(body.render(dock));
	const sentences = card.filter((line) => /^\s*(?:\[(?:Enter|Esc|Alt\+X)\]|!)/u.test(line));
	ok(sentences.length >= 3, card.join("\n"));
	for (const line of sentences) ok(visibleWidth(line) <= CARD_CALLOUT_MAX_WIDTH, `${visibleWidth(line)}: ${line}`);
	ok(
		card.some((line) => /^\s*advisory\b/u.test(line) && visibleWidth(line) > CARD_CALLOUT_MAX_WIDTH),
		"a fact row takes the dock's width",
	);
	const joined = card.join(" ").replace(/\s+/gu, " ");
	ok(joined.includes("so this call needs your decision."), joined);
	ok(
		card
			.join("")
			.replace(/[\s▌│]/gu, "")
			.includes("x".repeat(150)),
		"the whole target survives the narrower card",
	);
	match(joined, /\[Enter\] allow\s+runs this one call/u);
	body.toggleTerms();
	// Terms reads as the card does: its sentences stop at the callout, the call and its rule keep the dock's width.
	const terms = plain(body.render(dock));
	const rule = terms.findIndex((line) => /\bTerms\b/u.test(line));
	ok(rule >= 0 && visibleWidth(terms[rule] ?? "") > CARD_CALLOUT_MAX_WIDTH, terms.join("\n"));
	ok(
		terms
			.slice(0, rule)
			.join("")
			.replace(/[\s▌│]/gu, "")
			.includes("x".repeat(150)),
		"the call in Terms takes the dock's width",
	);
	for (const line of terms.slice(rule + 1)) ok(visibleWidth(line) <= CARD_CALLOUT_MAX_WIDTH, line);
	body.toggleTerms();
	body.toggleInspect();
	ok(
		plain(body.render(dock)).some((line) => visibleWidth(line) > CARD_CALLOUT_MAX_WIDTH),
		"the inspection lays the call out across the dock",
	);
});

test("worker terms say an approval covers one call and a denial holds within the run", () => {
	const body = createPermissionOverlayBody({
		...WRITE_VIEW,
		origin: { kind: "worker", agentId: "coder", runId: "run-1" },
	});
	const folded = plain(body.render(76)).join(" ").replace(/\s+/g, " ");
	match(folded, /allow\s+runs this one call; an identical call asks again/u);
	match(folded, /deny\s+skips it; an identical call in this run is refused without asking/u);
	body.toggleTerms();
	const terms = plain(body.render(76)).join(" ").replace(/\s+/g, " ");
	match(terms, /remembers a denial of exactly this call/u);
	match(terms, /Each call still passes the safety net/u);
	match(terms, /refuses identical calls/u);
	doesNotMatch(terms, /authorizes one|only.*exact request/u);
});

test("the footer names the terms key and drops it before any answer key", () => {
	const wide = permissionOverlayHint(100, false, "closed", "closed");
	match(wide, /\[Alt\+T\] terms/u);
	match(wide, /\[Enter\] allow/u);
	doesNotMatch(wide, /allow once/u);
	match(wide, /\[Alt\+X\] deny and stop/u);
	const open = permissionOverlayHint(100, false, "closed", "open");
	match(open, /\[Esc\] hide terms/u);
	doesNotMatch(open, /\[Alt\+T\]/u);
	// The longer modifier labels shorten at the 80-column box.
	strictEqual(
		permissionOverlayHint(80, false, "closed", "closed"),
		"[Enter] allow · [Alt+T] terms · [Alt+V] inspect · [Alt+X] stop · [Esc] deny",
	);
	// Narrower still, both reading keys yield to the decision keys.
	strictEqual(permissionOverlayHint(60, false, "closed", "closed"), "[Enter] allow · [Alt+X] stop · [Esc] deny");
	const narrow = permissionOverlayHint(36, false, "closed", "closed");
	doesNotMatch(narrow, /terms/u);
	match(narrow, /allow/u);
	// On the card view the choice rows name stop with its consequence, so the narrow rail keeps Esc (7.4).
	strictEqual(narrow, "[Enter] allow · [Esc] deny");
	// With the terms open nothing else names stop, so the rail keeps it.
	match(permissionOverlayHint(36, false, "closed", "open"), /stop/u);
	// The composer rail asks without a terms state and stays as it was.
	ok(!permissionHintEntries(false, "closed").some((entry) => entry.key === "alt+t"));
});

test("Alt+T folds the terms while the card owns the keys and yields while the mutation is open", () => {
	const calls: string[] = [];
	const deps = {
		cancelPermission: () => calls.push("cancel"),
		confirmPermission: () => calls.push("confirm"),
		stopTurnFromPermission: () => calls.push("stop"),
		togglePermissionTerms: () => calls.push("terms"),
		isInspectingMutation: () => false,
		closeOverlay: () => calls.push("close"),
	};
	const matches = () => false;
	ok(routeOverlayKey("\x1bt", "permission-confirm", deps as never, matches));
	ok(routeOverlayKey("\r", "permission-confirm", deps as never, matches));
	deps.isInspectingMutation = () => true;
	routeOverlayKey("\x1bt", "permission-confirm", deps as never, matches);
	strictEqual(calls.filter((call) => call === "terms").length, 1, "the key is inert while the mutation is open");
	ok(calls.includes("confirm"));
});

test("Enter on a /fork draft under the card allows nothing and names the card and its keys (bt-11 p)", () => {
	const calls: string[] = [];
	const deps = {
		cancelPermission: () => calls.push("cancel"),
		confirmPermission: () => calls.push("confirm"),
		stopTurnFromPermission: () => calls.push("stop"),
		composerHasDraft: () => true,
		explainHeldDraft: () => calls.push("explain"),
	};
	ok(routeOverlayKey("\r", "permission-confirm", deps as never, () => false));
	deepStrictEqual(calls, ["explain"]);
	const notice = slashDraftUnderApprovalNotice("/fork");
	match(
		notice ?? "",
		/^\/fork waits for the approval card: Esc denies the call or .+ stops the turn, then Enter runs \/fork\.$/u,
	);
	strictEqual(slashDraftUnderApprovalNotice("please fork it"), null);
});

test("local invocation inspection scrolls complete redacted arguments without adding them to the shared approval view", () => {
	const view: ApprovalRequestView = { ...WRITE_VIEW, tool: "bash", actionClass: "unknown", target: "preview" };
	delete view.mutation;
	const before = JSON.stringify(view);
	const body = createPermissionOverlayBody(view, undefined, () => ({
		command: `first\n${"middle\n".repeat(40)}final-command`,
		api_key: "secret-never-shown",
	}));
	ok(body.canInspect());
	body.toggleInspect();
	match(plain(body.render(60)).join("\n"), /bash[^\n]*\nExact invocation/);
	body.scrollInspect(1000);
	const tail = plain(body.render(60)).join("\n");
	match(tail, /final-command/);
	doesNotMatch(tail, /secret-never-shown/);
	strictEqual(JSON.stringify(view), before);
	body.toggleInspect();
	ok(!body.isInspecting());
});

test("a dispatch card reads write roots against the workspace, and its every-field view states durations in configured units (FX-16)", () => {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "pancode-plan-scope-")));
	const workspace = join(base, "proj");
	mkdirSync(join(workspace, "src"), { recursive: true });
	mkdirSync(join(base, "elsewhere"));
	symlinkSync(workspace, join(base, "alias"));
	symlinkSync(join(base, "elsewhere"), join(workspace, "escape"));
	const originalCwd = process.cwd();
	process.chdir(workspace);
	try {
		const card = (writes: string) => {
			const view: ApprovalRequestView = {
				...WRITE_VIEW,
				tool: "dispatch",
				actionClass: "execute",
				artifact: {
					kind: "dispatch-plan",
					text: [
						"dispatch plan: topology=parallel tasks=1",
						"advisory session cost baseline: unavailable",
						"deadline: none (advisory planning)",
						'  1. agent=coder target=copilot model=gpt-6-luna node=local posture=balanced maxCostUsd=none deadlineMs=none minimumQuality=none locality=any task_bytes=14 task_sha256=00 task_preview="wait 5 ms here"',
						"    limits: unpriced route: each response stops at 10m, and the run stops at its 30m wall clock; planned for about 150 tool calls",
						`    writes: ${writes}`,
					].join("\n"),
				},
			};
			delete view.mutation;
			delete view.target;
			return createPermissionOverlayBody(view, undefined, () => ({ tasks: [] }));
		};
		const scope = (writes: string) =>
			plain(card(writes).render(76)).find((row) => row.trimStart().startsWith("scope")) ?? "";
		for (const inside of [
			`roots ${workspace}/src/math.js, ${workspace}/src/mul.js`,
			`roots ${base}/alias/src/new.js`,
			"roots src/math.js",
			`own worktree, merges back only ${workspace}/src`,
		]) {
			match(scope(inside), /writes in the workspace/u, inside);
		}
		for (const outside of [
			`roots ${workspace}/src/math.js, ../elsewhere/x.js`,
			"roots escape/x.js",
			"roots ~/x.js",
			`roots ${workspace}/../elsewhere`,
		]) {
			match(scope(outside), /writes outside the workspace/u, outside);
		}
		const body = card(`roots ${workspace}/src/math.js`);
		body.toggleInspect();
		body.scrollInspect(-1000);
		const detail = plain(body.render(200)).join("\n");
		match(detail, /each response stops at 10m, and the run stops at its 30m wall clock/u);
		match(
			plain(card(`roots ${workspace}/src/math.js`).render(76)).join("\n"),
			/10m per response · 30m per run · about 150 tool calls/u,
		);
		match(detail, /maxCostUsd=none no deadline minimumQuality/u);
		match(detail, /task_preview="wait 5 ms here"/u, "the task's own words keep their bytes");
		doesNotMatch(detail, /1800000|600 s|deadlineMs/u);
	} finally {
		process.chdir(originalCwd);
		rmSync(base, { recursive: true, force: true });
	}
});

test("a target the safety layer cut at its cap ends in an ellipsis on the card and the transcript row", () => {
	const command = `cd /tmp/work/demo-repo && npm test -- ${"--reporter spec ".repeat(12)}`;
	const cut = describeCallTarget("bash", { command });
	ok(cut.length <= CALL_TARGET_MAX_CHARS, "the safety layer cuts at its cap");
	ok(/ … \+\d+ more characters$/u.test(cut), "the source marks a cut for every consumer");
	const view: ApprovalRequestView = { ...WRITE_VIEW, tool: "bash", actionClass: "execute", target: cut };
	delete view.mutation;
	const card = plain(createPermissionOverlayBody(view).render(76)).join(" ").replace(/\s+/g, " ");
	match(card, /▌ cd \/tmp\/work\/demo-repo && npm test -- .*… \+\d+ more characters/u, card);
	const row = plain(
		renderToolAwaitingApproval({ toolCallId: "b", toolName: "bash", args: { command } }, 100, view),
	).join(" ");
	match(row, /target · cd .*…/u, row);
	// A target under the cap is whole, so it carries no mark.
	const whole = describeCallTarget("bash", { command: "npm test" });
	const short = plain(createPermissionOverlayBody({ ...view, target: whole }).render(76)).join(" ");
	match(short, /▌ npm test/u);
	doesNotMatch(short, /npm test…/u);
	const exact = "x".repeat(CALL_TARGET_MAX_CHARS);
	strictEqual(describeCallTarget("bash", { command: exact }), exact, "an exactly sized target remains whole");
});

/** A monotonic clock the test moves by hand, firing due timers in order. */
function manualTimers() {
	let now = 0;
	let seq = 0;
	const due = new Map<number, { at: number; callback: () => void }>();
	const timers: UnattendedTimers = {
		now: () => now,
		setTimeout: (callback, ms) => {
			seq += 1;
			due.set(seq, { at: now + ms, callback });
			return seq;
		},
		clearTimeout: (handle) => {
			due.delete(handle as number);
		},
	};
	const advance = (ms: number): void => {
		const target = now + ms;
		for (;;) {
			const next = [...due.entries()].sort((a, b) => a[1].at - b[1].at)[0];
			if (next === undefined || next[1].at > target) break;
			due.delete(next[0]);
			now = next[1].at;
			next[1].callback();
		}
		now = target;
	};
	return { timers, advance };
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const OUTSIDE_WRITE = { tool: ToolNames.Write, args: { path: "../outside.txt", content: "x" } };

/** The real registry parks an outside-workspace write; the lifecycle stands in for the TUI's card. */
function unattendedFixture(windowMs: number) {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "pancode-unattended-")));
	const root = join(base, "root");
	mkdirSync(root, { recursive: true });
	const originalCwd = process.cwd();
	process.chdir(root);
	const clock = manualTimers();
	const registry = createRegistry({ safety: createWorkerSafety({ cwd: root }), autonomy: () => "default" });
	registry.register(writeTool);
	const bus = createTelemetryHub();
	const resolved: PermissionResolvedPayload[] = [];
	bus.subscribe("approval.resolved", (payload) => {
		resolved.push(payload);
	});
	const notices: string[] = [];
	const stops: string[] = [];
	const countdowns: Array<() => number | "held" | null> = [];
	let state: OverlayState = "closed";
	const lifecycle: OverlayPermissionLifecycle = createOverlayPermissionLifecycle({
		toolRegistry: registry,
		bus,
		dispatch: {},
		getAutonomy: () => "default",
		getOverlayState: () => state,
		openPermissionOverlay: (_view, _inspect, _invocation, _advisory, countdown) => {
			if (state === "permission-confirm") return false;
			state = "permission-confirm";
			if (countdown !== undefined) countdowns.push(countdown);
			return true;
		},
		closeOverlay: () => {
			if (state !== "permission-confirm") return;
			state = "closed";
			lifecycle.onPermissionOverlayClosed();
		},
		appendNotice: (_level, text) => {
			notices.push(text);
		},
		applyApprovalState: () => {},
		requestRender: () => {},
		stopActiveTurn: (reason) => {
			stops.push(reason);
		},
		getUnattendedWindowMs: () => windowMs,
		unattendedTimers: clock.timers,
	});
	return {
		registry,
		lifecycle,
		clock,
		resolved,
		notices,
		stops,
		countdowns,
		state: () => state,
		cleanup: () => {
			lifecycle.dispose();
			process.chdir(originalCwd);
			rmSync(base, { recursive: true, force: true });
		},
	};
}

test("a card nobody answers denies its call after the window, and the turn continues (#421)", async () => {
	const f = unattendedFixture(5_000);
	try {
		const verdict = f.registry.invoke(OUTSIDE_WRITE, { turnId: "turn-1" });
		await tick();
		strictEqual(f.countdowns[0]?.(), 5_000);
		const card = plain(
			createPermissionOverlayBody(WRITE_VIEW, undefined, undefined, undefined, f.countdowns[0]).render(76),
		);
		match(
			card.join(" "),
			/No answer in 0:05 denies this call and PanCode continues without it\.\s+Any\s+key\s+holds the card\./u,
		);
		// The clock keeps one m:ss shape across the minute (bt-11 q).
		for (const [ms, shown] of [
			[61_000, "1:01"],
			[59_000, "0:59"],
		] as const) {
			const at = plain(createPermissionOverlayBody(WRITE_VIEW, undefined, undefined, undefined, () => ms).render(76));
			match(at.join(" "), new RegExp(`No answer in ${shown} denies this call`, "u"));
		}
		f.clock.advance(5_000);
		const settled = await verdict;
		strictEqual(settled.kind, "blocked");
		if (settled.kind !== "blocked") return;
		strictEqual(settled.deniedPark, true);
		match(settled.reason, /did not answer this write approval within 5 s, so PanCode denied it automatically/u);
		strictEqual(settled.denial?.allowedBy, UNATTENDED_ALLOWED_BY);
		deepStrictEqual(f.stops, [], "a timeout never stops the turn");
		strictEqual(f.state(), "closed");
		strictEqual(f.resolved[0]?.decidedBy, "unattended");
		match(f.notices.at(-1) ?? "", /No answer within 5 s: PanCode denied write, which did not run/u);
		// Nobody can approve the identical call later in the turn, so it is refused without another wait.
		const repeat = await f.registry.invoke(OUTSIDE_WRITE, { turnId: "turn-1" });
		strictEqual(repeat.kind, "blocked");
		strictEqual(f.countdowns.length, 1, "the repeat never parked");
	} finally {
		f.cleanup();
	}
});

test("a key on the card holds its countdown, and a 0 window waits forever (#421)", async () => {
	for (const windowMs of [5_000, 0]) {
		const f = unattendedFixture(windowMs);
		try {
			let settled = false;
			const verdict = f.registry.invoke(OUTSIDE_WRITE, { turnId: "turn-1" });
			void verdict.then(() => {
				settled = true;
			});
			await tick();
			if (windowMs > 0) f.lifecycle.notePresence();
			strictEqual(f.countdowns[0]?.(), windowMs > 0 ? "held" : null, "no countdown left to run");
			f.clock.advance(600_000);
			await tick();
			strictEqual(settled, false, `${windowMs}: the card still waits for the operator`);
			strictEqual(f.resolved.length, 0);
			f.lifecycle.cancel();
			strictEqual((await verdict).kind, "blocked");
			strictEqual(f.resolved[0]?.decidedBy, "operator");
		} finally {
			f.cleanup();
		}
	}
});

test("settings change cards enforce the unattended floor when unattendedAfterMs is 0 and latch away in default and yolo", async () => {
	const floorMs = YOLO_ASK_WINDOW_FLOOR_SECONDS * 1000;
	strictEqual(permissionCardWindowMs(0, { yolo: false, away: false, settingsChange: false }), 0);
	strictEqual(permissionCardWindowMs(0, { yolo: false, away: false, settingsChange: true }), floorMs);
	strictEqual(permissionCardWindowMs(0, { yolo: true, away: false, settingsChange: true }), floorMs);
	strictEqual(permissionCardWindowMs(0, { yolo: true, away: false, settingsChange: false }), floorMs);
	strictEqual(permissionCardWindowMs(0, { yolo: false, away: true, settingsChange: true }), AWAY_ASK_WINDOW_MS);
	strictEqual(permissionCardWindowMs(0, { yolo: true, away: true, settingsChange: true }), AWAY_ASK_WINDOW_MS);
	strictEqual(permissionCardWindowMs(10_000, { yolo: false, away: true, settingsChange: true }), 10_000);

	for (const autonomy of ["default", "yolo"] as const) {
		const base = realpathSync(mkdtempSync(join(tmpdir(), `pancode-unattended-settings-${autonomy}-`)));
		const root = join(base, "root");
		mkdirSync(root, { recursive: true });
		const originalCwd = process.cwd();
		process.chdir(root);
		const clock = manualTimers();
		const registry = createRegistry({
			safety: createWorkerSafety({ cwd: root }),
			autonomy: () => autonomy,
			scratchRoots: () => [],
			operatorAttends: () => true,
		});
		registry.register(createConfigurePancodeTool({ interactive: true, getAutonomy: () => autonomy }));
		registry.register(writeTool);
		const bus = createTelemetryHub();
		const resolved: PermissionResolvedPayload[] = [];
		bus.subscribe("approval.resolved", (payload) => {
			resolved.push(payload);
		});
		const countdowns: Array<() => number | "held" | null> = [];
		let state: OverlayState = "closed";
		const lifecycle: OverlayPermissionLifecycle = createOverlayPermissionLifecycle({
			toolRegistry: registry,
			bus,
			dispatch: {},
			getAutonomy: () => autonomy,
			getOverlayState: () => state,
			openPermissionOverlay: (_view, _inspect, _invocation, _advisory, countdown) => {
				if (state === "permission-confirm") return false;
				state = "permission-confirm";
				if (countdown !== undefined) countdowns.push(countdown);
				return true;
			},
			closeOverlay: () => {
				if (state !== "permission-confirm") return;
				state = "closed";
				lifecycle.onPermissionOverlayClosed();
			},
			appendNotice: () => {},
			applyApprovalState: () => {},
			requestRender: () => {},
			stopActiveTurn: () => {},
			getUnattendedWindowMs: () => 0,
			unattendedTimers: clock.timers,
		});
		try {
			// Card 1: unattendedAfterMs is 0, yet a settings card still arms the floor window and auto-denies.
			const first = registry.invoke(
				{ tool: ToolNames.Write, args: { path: ".pancode/settings.yaml", content: "chat: {}\n" } },
				{ turnId: "turn-1" },
			);
			await tick();
			strictEqual(countdowns[0]?.(), floorMs, `${autonomy}: settings card must arm the floor window`);
			clock.advance(floorMs);
			const settledFirst = await first;
			strictEqual(settledFirst.kind, "blocked", autonomy);
			strictEqual(resolved[0]?.decidedBy, "unattended", autonomy);

			// Card 2: after Card 1 lapsed, the away latch shortens the next settings card to AWAY_ASK_WINDOW_MS.
			const second = registry.invoke(
				{ tool: ToolNames.Write, args: { path: ".pancode/settings.local.yaml", content: "chat: {}\n" } },
				{ turnId: "turn-1" },
			);
			await tick();
			strictEqual(countdowns[1]?.(), AWAY_ASK_WINDOW_MS, `${autonomy}: away latch must clamp to 30 s`);
			clock.advance(AWAY_ASK_WINDOW_MS);
			const settledSecond = await second;
			strictEqual(settledSecond.kind, "blocked", autonomy);
			strictEqual(resolved[1]?.decidedBy, "unattended", autonomy);

			// Card 3: operator presence clears the away latch for later cards.
			const third = registry.invoke(
				{ tool: ToolNames.Write, args: { path: ".pancode/mcp.yaml", content: "version: 1\n" } },
				{ turnId: "turn-1" },
			);
			await tick();
			strictEqual(countdowns[2]?.(), AWAY_ASK_WINDOW_MS);
			lifecycle.notePresence();
			strictEqual(countdowns[2]?.(), "held");
			lifecycle.cancel();
			strictEqual((await third).kind, "blocked");

			const fourth = registry.invoke(
				{ tool: ToolNames.Write, args: { path: ".pancode/hooks.yaml", content: "[]\n" } },
				{ turnId: "turn-1" },
			);
			await tick();
			strictEqual(countdowns[3]?.(), floorMs, `${autonomy}: presence clears the away latch`);
			if (autonomy === "default") {
				// Lapse again, then answer an untimed non-settings card: that answer must also clear the away latch.
				clock.advance(floorMs);
				strictEqual((await fourth).kind, "blocked");
				const untimed = registry.invoke(
					{ tool: ToolNames.Write, args: { path: join(base, "outside.txt"), content: "x\n" } },
					{ turnId: "turn-1" },
				);
				await tick();
				strictEqual(countdowns[4]?.(), null, "default non-settings card with 0 window stays untimed");
				lifecycle.cancel();
				strictEqual((await untimed).kind, "blocked");
				const fifth = registry.invoke(
					{ tool: ToolNames.Write, args: { path: ".pancode/hooks.local.yaml", content: "[]\n" } },
					{ turnId: "turn-1" },
				);
				await tick();
				strictEqual(countdowns[5]?.(), floorMs, "answering an untimed card clears the away latch");
				lifecycle.cancel();
				strictEqual((await fifth).kind, "blocked");
			} else {
				lifecycle.cancel();
				strictEqual((await fourth).kind, "blocked");
			}
		} finally {
			lifecycle.dispose();
			process.chdir(originalCwd);
			rmSync(base, { recursive: true, force: true });
		}
	}
});

test("the settle window paints once when it ends, restarts for a replacing card, and never after dispose", () => {
	mock.timers.enable({ apis: ["setTimeout", "Date"] });
	try {
		let renders = 0;
		const settle = createPermissionSettleWindow({ now: () => Date.now(), requestRender: () => renders++ });
		settle.open();
		mock.timers.tick(PERMISSION_SETTLE_MS - 1);
		strictEqual(settle.settling(), true);
		strictEqual(renders, 0);
		mock.timers.tick(1);
		strictEqual(settle.settling(), false);
		strictEqual(renders, 1);
		mock.timers.tick(PERMISSION_SETTLE_MS * 4);
		strictEqual(renders, 1, "the end-of-window frame fires once");

		settle.open();
		mock.timers.tick(PERMISSION_SETTLE_MS / 2);
		settle.open();
		mock.timers.tick(PERMISSION_SETTLE_MS / 2);
		strictEqual(renders, 1, "a replacing card restarts the window instead of painting the old one's end");
		strictEqual(settle.settling(), true);
		mock.timers.tick(PERMISSION_SETTLE_MS);
		strictEqual(renders, 2, "one frame for the two cards, at the second card's end");

		settle.open();
		settle.dispose();
		mock.timers.tick(PERMISSION_SETTLE_MS * 2);
		strictEqual(renders, 2, "no frame after dispose");
	} finally {
		mock.timers.reset();
	}
});

test("an open worker card leaves when another PanCode process answered its ask, and only then (M11)", () => {
	const bus = createTelemetryHub();
	const notices: string[] = [];
	let state: OverlayState = "closed";
	const lifecycle: OverlayPermissionLifecycle = createOverlayPermissionLifecycle({
		bus,
		dispatch: {},
		getAutonomy: () => "default",
		getOverlayState: () => state,
		openPermissionOverlay: () => {
			if (state === "permission-confirm") return false;
			state = "permission-confirm";
			return true;
		},
		closeOverlay: () => {
			if (state !== "permission-confirm") return;
			state = "closed";
			lifecycle.onPermissionOverlayClosed();
		},
		appendNotice: (_level, text) => {
			notices.push(text);
		},
		applyApprovalState: () => {},
		requestRender: () => {},
		stopActiveTurn: () => {},
	});
	try {
		const ask = { tool: "bash", actionClass: "execute", origin: "worker:run-x", requestedBy: "run-x", agentId: "coder" };
		bus.emit("approval.requested", { ...ask, requestId: "grant-1", escalation: true, timeoutMs: 60_000 });
		strictEqual(state, "permission-confirm");
		// Another decider's resolution, such as this process's main agent, leaves the card to its own answer.
		bus.emit("approval.resolved", { status: "granted", requestId: "grant-1", origin: "worker:run-x", decidedBy: "main" });
		strictEqual(state, "permission-confirm");
		bus.emit("approval.resolved", {
			status: "granted",
			requestId: "grant-1",
			origin: "worker:run-x",
			decidedBy: "operator:another-process",
		});
		strictEqual(state, "closed");
		ok(
			notices.some((text) => /answered in another PanCode session/u.test(text)),
			notices.join("\n"),
		);
	} finally {
		lifecycle.dispose();
	}
});

test("shared primitives fit the status line, open an island and mark a pending chip", () => {
	const theme = pancodeTheme();
	const mark: SideUnit = { text: "▐∀▌", lead: true };
	const autonomy = (word: string): SideUnit => (word === "default" ? { text: word, drop: 5 } : { text: word });
	const cwd = (full: string, tail2: string, base: string): SideUnit => ({
		text: full,
		shorter: [
			{ text: `~/…/${tail2}`, rank: 0 },
			{ text: tail2, rank: 2 },
			{ text: base, rank: 2 },
		],
		drop: 7,
	});
	const branch = (name: string): SideUnit => ({ text: name, drop: 6 });
	const route = (model: string): SideUnit[] => [{ text: "copilot", drop: 3 }, { text: model }];
	const standard = cwd("~/experiments/tmp/v090night/tui-capture/proj/standard", "proj/standard", "standard");
	const panes = cwd("~/experiments/tmp/v090night/lead-panes/proj", "lead-panes/proj", "proj");
	const cases: Array<[SideUnit[], SideUnit[], number, string]> = [
		[
			[mark, autonomy("default"), { text: "proj/compact" }, branch("main*")],
			[{ text: "gpt-6-luna" }],
			80,
			"▐∀▌ default · proj/compact · main*                                    gpt-6-luna",
		],
		[
			[mark, autonomy("default"), standard, branch("main*")],
			[{ text: "0.30 credits", drop: 1 }, ...route("gpt-6-luna")],
			80,
			"▐∀▌ default · ~/…/proj/standard · main*      0.30 credits · copilot · gpt-6-luna",
		],
		[
			[mark, autonomy("default"), standard, branch("main*")],
			[
				{ text: "2 workers", drop: 8 },
				{ text: "1 queued", drop: 4 },
				{ text: "0.30 credits", drop: 1 },
				...route("gpt-6-luna"),
			],
			80,
			"▐∀▌ default · proj/standard · main*  2 workers · 1 queued · copilot · gpt-6-luna",
		],
		[
			[mark, autonomy("YOLO"), { text: "proj/compact" }, branch("main*")],
			[{ text: "gpt-6-luna" }],
			80,
			"▐∀▌ YOLO · proj/compact · main*                                       gpt-6-luna",
		],
		[
			[mark, autonomy("default"), panes, branch("main")],
			route("gpt-6-luna"),
			65,
			"▐∀▌ default · ~/…/lead-panes/proj · main     copilot · gpt-6-luna",
		],
		[[mark, autonomy("default"), panes, branch("main")], route("gpt-6-luna"), 33, "▐∀▌ proj · main        gpt-6-luna"],
		[
			[mark, autonomy("YOLO"), panes, branch("main")],
			[
				{ text: "copilot", drop: 3 },
				{
					text: "anthropic/claude-sonnet-5.5-20261101",
					shorter: [{ text: "claude-sonnet-5.5-20261101", rank: 9 }],
					elide: { rank: 10, min: 12 },
				},
			],
			33,
			"▐∀▌ YOLO   claude-sonnet…20261101",
		],
	];
	for (const [left, right, width, expected] of cases) {
		const row = fitSides(theme, left, right, width);
		strictEqual(visibleWidth(row), width);
		strictEqual(stripTerminalSequences(row), expected);
	}
	const island = openIsland(theme, "Summary", ["a fact row that is long enough to wrap at forty cells wide"], 40);
	match(stripTerminalSequences(island[0] ?? ""), /^Summary ─+$/u);
	for (const row of island.slice(1)) match(stripTerminalSequences(row), /^ {2}\S/u);
	ok(island.every((row) => visibleWidth(row) <= 40));
	strictEqual(
		stripTerminalSequences(statusChip(theme, "pending", "waiting for you")),
		`${GLYPH.phaseBlocked} waiting for you`,
	);
	deepStrictEqual([43, 44, 71, 72, 111, 112, 151, 152].map(widthClass), [
		"W1",
		"W2",
		"W2",
		"W3",
		"W3",
		"W4",
		"W4",
		"W5",
	]);
	deepStrictEqual([19, 20, 29, 30, 43, 44].map(heightClass), ["H1", "H2", "H2", "H3", "H3", "H4"]);
});
