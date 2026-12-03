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
import { compactKeyLabel } from "../../src/interactive/decision-island.js";
import { createKeybindingManager } from "../../src/interactive/keybinding-manager.js";
import { type OverlayState, routeOverlayKey } from "../../src/interactive/overlay-key-routing.js";
import {
	createOverlayPermissionLifecycle,
	type OverlayPermissionLifecycle,
} from "../../src/interactive/overlay-permission-lifecycle.js";
import { islandParts } from "../../src/interactive/permission-card-rows.js";
import { permissionHintEntries } from "../../src/interactive/permission-hint.js";
import { createPermissionOverlayBody, PERMISSION_OVERLAY_WIDTH } from "../../src/interactive/permission-overlay.js";
import { permissionOverlayHint } from "../../src/interactive/permission-overlay-model.js";
import { createPermissionSettleWindow, PERMISSION_SETTLE_MS } from "../../src/interactive/permission-settle.js";
import { renderToolAwaitingApproval } from "../../src/interactive/renderers/tool-approval-cards.js";
import { GLYPH, pancodeTheme } from "../../src/interactive/theme/index.js";
import {
	fitSides,
	heightClass,
	type SideUnit,
	statusChip,
	widthClass,
} from "../../src/interactive/theme/primitives.js";
import type { UnattendedTimers } from "../../src/interactive/unattended-countdown.js";
import { CALL_TARGET_MAX_CHARS, describeCallTarget } from "../../src/lib/call-target/call-target.js";
import { approvalRequestTask, mainApprovalRequestView } from "../../src/session-control/approval-request-facts.js";
import type { ApprovalRequestView } from "../../src/session-control/approval-request-view.js";
import { allowedPermissions } from "../../src/session-control/permission-history.js";
import { resolvePermission } from "../../src/session-control/permissions.js";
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
	match(plain(body.render(76)).join("\n"), /│\s+rm -rf scratch-a\s+│\n│\s+rm -rf scratch-b\s+│/u);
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
	match(rows, /“the sandbox hides ~\/\.npmrc, which the publish needs”/u);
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

function content(lines: ReadonlyArray<string>): string[] {
	return plain(lines)
		.slice(1, -1)
		.map((line) => line.slice(2, -2).trimEnd());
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
		() => settling,
	);
	const allow = `${compactKeyLabel("Enter")} Allow`;
	const allowRow = (lines: ReadonlyArray<string>): string => {
		const row = lines.find((line) => stripTerminalSequences(line).includes(allow));
		ok(row !== undefined, "the card shows the allow row");
		return row;
	};
	const denyRow = (lines: ReadonlyArray<string>): string =>
		lines.find((line) => /Esc deny/u.test(stripTerminalSequences(line))) ?? "";
	const lit = theme.paint(` ${allow} `, { fg: "info", inverse: true, bold: true });
	for (const rows of [0, 9]) {
		body.setBodyRows(rows);
		settling = true;
		const held = body.render(76);
		ok(allowRow(held).includes(theme.fg("annotation", allow)), `allow is dimmed (rows ${rows})`);
		ok(!allowRow(held).includes(lit), `allow is not the lit default (rows ${rows})`);
		ok(denyRow(held).includes(theme.fg("body", "deny")), `deny stays available (rows ${rows})`);
		settling = false;
		const live = body.render(76);
		ok(allowRow(live).includes(lit), `allow becomes the lit default (rows ${rows})`);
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
		match(text(), /Ctrl\+G X end turn/u);
		manager.reload({ "pancode.leader": "ctrl+b" });
		match(text(), /Ctrl\+B X end turn/u);
		doesNotMatch(text(), /Ctrl\+G/u);
		manager.reload({ "pancode.leader": [] });
		match(text(), /Alt\+X end turn/u);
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
		match(lines[1] ?? "", /Panos wants to write a file in this workspace\./u);
		// The path is folded under its label, never cut: every token survives.
		const joined = content(lines)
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
		match(joined, /↵ Allow Esc deny Alt\+X end turn/u);

		body.toggleTerms();
		const opened = content(body.render(width)).join(" ").replace(/\s+/gu, " ");
		ok(opened.includes("Hard-blocked actions remain blocked."));
		ok(opened.includes("Approval allows this one call to write, which writes files."));
		ok(opened.includes("Reversible: not guaranteed."));
		match(opened, /asked under default autonomy/u);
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
	const card = content(body.render(dock));
	const sentences = card
		.filter((line) => /^\s*(?:↵ Allow|!)/u.test(line))
		.map((row) => row.split(/\s{3,}Alt\+/u)[0] ?? row);
	strictEqual(sentences.length, 1, card.join("\n"));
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
	match(joined, /↵ Allow Esc deny Alt\+X end turn/u);
	body.toggleTerms();
	// Terms reads as the card does: its sentences stop at the callout, the call and its rule keep the dock's width.
	const terms = content(body.render(dock));
	const rule = terms.findIndex((line) => /\bTerms\b/u.test(line));
	ok(rule >= 0 && visibleWidth(terms[rule] ?? "") > CARD_CALLOUT_MAX_WIDTH, terms.join("\n"));
	ok(
		terms.slice(0, rule).some((line) => /^ +x+/.test(line) && visibleWidth(line) > CARD_CALLOUT_MAX_WIDTH),
		"the call in Terms takes the dock's width",
	);
	for (const line of terms.slice(rule + 1)) ok(visibleWidth(line) <= CARD_CALLOUT_MAX_WIDTH, line);
	body.toggleTerms();
	body.toggleInspect();
	ok(
		content(body.render(dock)).some((line) => visibleWidth(line) > CARD_CALLOUT_MAX_WIDTH),
		"the inspection lays the call out across the dock",
	);
});

test("worker terms say an approval covers one call and a denial holds within the run", () => {
	const body = createPermissionOverlayBody({
		...WRITE_VIEW,
		origin: { kind: "worker", agentId: "coder", runId: "run-1" },
	});
	body.toggleTerms();
	const terms = content(body.render(76)).join(" ").replace(/\s+/g, " ");
	match(terms, /allow\s+runs this one call; an identical call asks again/u);
	match(terms, /remembers a denial of exactly this call/u);
	match(terms, /Each call still passes the safety net/u);
	match(terms, /refuses identical calls/u);
	doesNotMatch(terms, /authorizes one|only.*exact request/u);
});

test("the footer fills in keys not shown on the island", () => {
	const wide = permissionOverlayHint(100, "closed", "closed");
	doesNotMatch(wide, /\[Alt\+T\] terms/u);
	doesNotMatch(wide, /\[Enter\] allow/u);
	doesNotMatch(wide, /allow once/u);
	doesNotMatch(wide, /\[Alt\+X\] deny and end turn/u);
	const open = permissionOverlayHint(100, "closed", "open");
	match(open, /\[Esc\] hide terms/u);
	doesNotMatch(open, /\[Alt\+T\]/u);
	// Browsing keys stay reachable while the answers live on the island.
	strictEqual(permissionOverlayHint(80, "closed", "closed"), "[Alt+V] inspect details");
	strictEqual(permissionOverlayHint(60, "closed", "closed"), "[Alt+V] inspect details");
	const narrow = permissionOverlayHint(36, "closed", "closed");
	doesNotMatch(narrow, /terms/u);
	doesNotMatch(narrow, /allow/u);
	strictEqual(narrow, "[Alt+V] inspect details");
	for (const width of [80, 60, 36]) {
		const edge = plain(createPermissionOverlayBody(WRITE_VIEW).render(width)).at(-1) ?? "";
		match(edge, /Alt\+T terms/u, `${width} columns`);
	}
	// With the terms open nothing else names stop, so the rail keeps it.
	match(permissionOverlayHint(36, "closed", "open"), /end turn/u);
	// The composer rail asks without a terms state and stays as it was.
	ok(!permissionHintEntries("closed").some((entry) => entry.key === "alt+t"));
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

test("Enter in an open approval steer sends the steer and never allows the card (#186)", () => {
	const calls: string[] = [];
	let steering = true;
	const deps = {
		cancelPermission: () => calls.push("cancel"),
		confirmPermission: () => calls.push("confirm"),
		stopTurnFromPermission: () => calls.push("stop"),
		isSteeringApproval: () => steering,
		submitApprovalSteer: () => calls.push("steer"),
		closeApprovalSteer: () => {
			steering = false;
		},
	};
	ok(routeOverlayKey("\r", "permission-confirm", deps as never, () => false));
	deepStrictEqual(calls, ["steer"]);
	routeOverlayKey("\x1b", "permission-confirm", deps as never, () => false);
	routeOverlayKey("\r", "permission-confirm", deps as never, () => false);
	deepStrictEqual(calls, ["steer", "confirm"]);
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
	match(plain(body.render(60)).join("\n"), /Panos wants to run a command\.[^\n]*\n│ Exact invocation/u);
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
			content(card(writes).render(76)).find((row) => row.trimStart().startsWith("scope")) ?? "";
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
		const detail = content(body.render(200)).join(" ").replace(/\s+/gu, " ");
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

test("a target cut at the safety layer cap is marked on the island and in the transcript", () => {
	const command = `cd /tmp/work/demo-repo && npm test -- ${"--reporter spec ".repeat(12)}`;
	const cut = describeCallTarget("bash", { command });
	ok(cut.length <= CALL_TARGET_MAX_CHARS, "the safety layer cuts at its cap");
	ok(/ … \+\d+ more characters$/u.test(cut), "the source marks a cut for every consumer");
	const view: ApprovalRequestView = { ...WRITE_VIEW, tool: "bash", actionClass: "execute", target: cut };
	delete view.mutation;
	const card = content(createPermissionOverlayBody(view).render(76)).join(" ").replace(/\s+/g, " ");
	match(card, /(…|\.\.\.) \+\d+ more characters/u, card);
	const row = plain(
		renderToolAwaitingApproval({ toolCallId: "b", toolName: "bash", args: { command } }, 100, view),
	).join(" ");
	match(row, /target · cd .*…/u, row);
	// A target under the cap is whole, so it carries no mark.
	const whole = describeCallTarget("bash", { command: "npm test" });
	const short = content(createPermissionOverlayBody({ ...view, target: whole }).render(76)).join(" ");
	match(short, /\bnpm test\b/u);
	doesNotMatch(short, /(…|\.\.\.) \+\d+ more characters/u);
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
function unattendedFixture(windowMs: number, autonomy: "default" | "yolo" = "default") {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "pancode-unattended-")));
	const root = join(base, "root");
	mkdirSync(root, { recursive: true });
	const originalCwd = process.cwd();
	process.chdir(root);
	const clock = manualTimers();
	const registry = createRegistry({
		safety: createWorkerSafety({ cwd: root }),
		autonomy: () => autonomy,
		...(autonomy === "yolo" ? { scratchRoots: () => [], operatorAttends: () => true } : {}),
	});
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

test("the session's process-local approval history keeps redacted grants, not denials", () => {
	const bus = createTelemetryHub();
	const audit: PermissionResolvedPayload[] = [];
	bus.subscribe("approval.resolved", (payload) => {
		audit.push(payload);
	});
	const view = {
		...WRITE_VIEW,
		requestId: "history-request",
		target: "https://example-user:history-secret@example.test/path",
	};
	const sessionId = "history-session";
	const payload = { requestId: view.requestId, sessionId, tool: view.tool, actionClass: view.actionClass };
	const history = { sessionId, view, lifetime: "once" as const };
	resolvePermission({ bus }, { action: "deny", payload: { ...payload, status: "denied" }, history });
	deepStrictEqual(allowedPermissions(sessionId), []);
	resolvePermission(
		{ bus },
		{ action: "grant", payload: { ...payload, status: "granted" }, grantRequestedBy: "tool:one_shot", history },
	);
	deepStrictEqual(
		allowedPermissions(sessionId).map((entry) => [entry.requestId, entry.target, entry.lifetime]),
		[[view.requestId, "https://example-user:[redacted]@example.test/path", "once"]],
	);
	deepStrictEqual(allowedPermissions("another-session"), []);
	deepStrictEqual(
		audit,
		[
			{ ...payload, status: "denied" },
			{ ...payload, status: "granted" },
		],
		"the existing audit event carries no target or history",
	);
});

test("a card nobody answers denies its call after the window, and the turn continues (#421)", async () => {
	const f = unattendedFixture(5_000);
	try {
		const verdict = f.registry.invoke(OUTSIDE_WRITE, { turnId: "turn-1" });
		await tick();
		strictEqual(f.countdowns[0]?.(), 5_000);
		const body = createPermissionOverlayBody(WRITE_VIEW, undefined, undefined, undefined, f.countdowns[0]);
		const card = plain(body.render(76));
		match(card.at(-1) ?? "", /0:05/u);
		// The timer edge gives the exact remaining time in the final 30 seconds; before then it shows the bar alone.
		const edge = (ms: number) =>
			plain(createPermissionOverlayBody(WRITE_VIEW, undefined, undefined, undefined, () => ms).render(76)).at(-1) ?? "";
		match(edge(30_000), /0:30/u);
		doesNotMatch(edge(31_000), /\d:\d\d/u);
		body.toggleTerms();
		const terms = content(body.render(76)).join(" ");
		for (const [ms, shown] of [
			[61_000, "1:01"],
			[59_000, "0:59"],
		] as const) {
			const timed = createPermissionOverlayBody(WRITE_VIEW, undefined, undefined, undefined, () => ms);
			timed.toggleTerms();
			match(content(timed.render(76)).join(" "), new RegExp(`No answer in ${shown} denies this call`, "u"));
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
		match(terms, /No answer in 0:05 denies this call and PanCode continues without it\.\s+Any\s+key\s+holds the card\./u);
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
	for (const [timeoutMs, ctx, expected] of [
		[0, { yolo: false, away: false, settingsChange: false }, 0],
		[0, { yolo: false, away: false, settingsChange: true }, floorMs],
		[0, { yolo: true, away: false, settingsChange: true }, floorMs],
		[0, { yolo: true, away: false, settingsChange: false }, floorMs],
		[0, { yolo: false, away: true, settingsChange: true }, AWAY_ASK_WINDOW_MS],
		[0, { yolo: true, away: true, settingsChange: true }, AWAY_ASK_WINDOW_MS],
		[10_000, { yolo: false, away: true, settingsChange: true }, 10_000],
	] as const) {
		strictEqual(permissionCardWindowMs(timeoutMs, ctx), expected);
	}

	for (const autonomy of ["default", "yolo"] as const) {
		const f = unattendedFixture(0, autonomy);
		const writeSettings = (path: string) =>
			f.registry.invoke({ tool: ToolNames.Write, args: { path, content: "version: 1\n" } }, { turnId: "turn-1" });
		try {
			// Card 1: 0 window still arms the floor for settings cards and auto-denies.
			const first = writeSettings(".pancode/settings.yaml");
			await tick();
			strictEqual(f.countdowns[0]?.(), floorMs, `${autonomy}: floor window`);
			f.clock.advance(floorMs);
			strictEqual((await first).kind, "blocked", autonomy);
			strictEqual(f.resolved[0]?.decidedBy, "unattended", autonomy);

			// Card 2: away latch clamps the next settings card to AWAY_ASK_WINDOW_MS.
			const second = writeSettings(".pancode/settings.local.yaml");
			await tick();
			strictEqual(f.countdowns[1]?.(), AWAY_ASK_WINDOW_MS, `${autonomy}: away clamp`);
			f.clock.advance(AWAY_ASK_WINDOW_MS);
			strictEqual((await second).kind, "blocked", autonomy);
			strictEqual(f.resolved[1]?.decidedBy, "unattended", autonomy);

			// Card 3: operator presence holds the card and clears the away latch for later cards.
			const third = writeSettings(".pancode/mcp.yaml");
			await tick();
			strictEqual(f.countdowns[2]?.(), AWAY_ASK_WINDOW_MS);
			f.lifecycle.notePresence();
			strictEqual(f.countdowns[2]?.(), "held");
			f.lifecycle.cancel();
			strictEqual((await third).kind, "blocked");

			const fourth = writeSettings(".pancode/hooks.yaml");
			await tick();
			strictEqual(f.countdowns[3]?.(), floorMs, `${autonomy}: presence clears away latch`);
			if (autonomy === "default") {
				// Lapse again, then answer an untimed non-settings card: that answer must also clear the away latch.
				f.clock.advance(floorMs);
				strictEqual((await fourth).kind, "blocked");
				const untimed = f.registry.invoke(OUTSIDE_WRITE, { turnId: "turn-1" });
				await tick();
				strictEqual(f.countdowns[4]?.(), null, "default non-settings card with 0 window stays untimed");
				f.lifecycle.cancel();
				strictEqual((await untimed).kind, "blocked");
				const fifth = writeSettings(".pancode/hooks.local.yaml");
				await tick();
				strictEqual(f.countdowns[5]?.(), floorMs, "answering an untimed card clears the away latch");
				f.lifecycle.cancel();
				strictEqual((await fifth).kind, "blocked");
			} else {
				f.lifecycle.cancel();
				strictEqual((await fourth).kind, "blocked");
			}
		} finally {
			f.cleanup();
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

test("shared primitives fit the status line and mark a pending chip", () => {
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

test("the card face discloses escape session scope and worker git-hook drift without opening Terms", () => {
	const { mutation: _write, ...call } = WRITE_VIEW;
	const escapeView: ApprovalRequestView = {
		...call,
		tool: "bash",
		actionClass: "execute",
		axis: { kind: "net", ruleId: SANDBOX_ESCAPE_RULE_ID },
		target: "python3 scripts/build.py",
		escapeReason: "needs docker socket",
		escapeScope: {
			label: "Allow for this session: run scripts/build.py outside the sandbox",
			consequence: "reruns of this unchanged file run without asking",
		},
	};
	const workerBase: ApprovalRequestView = {
		...call,
		tool: "bash",
		actionClass: "execute",
		origin: { kind: "worker", agentId: "coder", runId: "run-1" },
		target: "git commit -m fix",
	};
	// markForwarded always sets forwardedByMain: true on the git-hook-drift path.
	const hookDriftView: ApprovalRequestView = {
		...workerBase,
		workerGrant: { authority: "main", forwardedByMain: true, fromJudge: true },
	};
	const plainWorkerView: ApprovalRequestView = {
		...workerBase,
		workerGrant: { authority: "main", forwardedByMain: true },
	};
	for (const columns of [80, 120]) {
		const width = contentWidth(columns);
		const face = (view: ApprovalRequestView) =>
			content(createPermissionOverlayBody(view).render(width)).join(" ").replace(/\s+/gu, " ");
		const escapeFace = face(escapeView);
		match(escapeFace, /session\s+run scripts\/build\.py outside the sandbox/u, `${columns} cols: escape scope`);
		doesNotMatch(escapeFace, /Allow for this session:/u, `${columns} cols: stripped prefix`);
		match(
			face(hookDriftView),
			/hooks\s+git hooks changed; only you decide this call; allowing accepts them/u,
			`${columns} cols: git-hook drift`,
		);
		doesNotMatch(face(plainWorkerView), /git hooks changed/u, `${columns} cols: no hook-drift fact`);
	}
});

test("council same-model warning counts distinct debating seats without synthesis and preserves fleet routing note (62)", () => {
	const plan = [
		"dispatch plan: topology=council tasks=7",
		'  1. agent=architect connection=copilot model=gpt-6.2-sol task_preview="review auth"',
		"    council label=architect",
		"    route: fleet profile judge",
		'  2. agent=oracle connection=copilot model=gpt-6.2-sol task_preview="review auth"',
		"    council label=oracle",
		"    route: fleet default",
		'  3. agent=reviewer connection=copilot model=gpt-6.2-sol task_preview="review auth"',
		"    council label=reviewer",
		"    route: fleet profile judge",
		'  4. agent=architect connection=copilot model=gpt-6.2-sol task_preview="review auth"',
		"    council label=architect",
		"    route: fleet profile judge",
		'  5. agent=oracle connection=copilot model=gpt-6.2-sol task_preview="review auth"',
		"    council label=oracle",
		"    route: fleet default",
		'  6. agent=reviewer connection=copilot model=gpt-6.2-sol task_preview="review auth"',
		"    council label=reviewer",
		"    route: fleet profile judge",
		'  7. agent=reviewer connection=copilot model=claude-opus-5.5 task_preview="synthesize"',
		"    council label=synthesis",
		"    route: connection named in the call",
	].join("\n");
	const card = islandParts(
		{
			requestId: "req-62",
			tool: ToolNames.Dispatch,
			actionClass: "read",
			axis: { kind: "autonomy", level: "default" },
			origin: { kind: "main" },
			reason: "dispatch requests read",
			artifact: { kind: "dispatch-plan", text: plan },
			exposure: "local",
			reach: "workspace",
		},
		100,
		"",
		true,
		false,
		false,
	);
	const body = stripTerminalSequences(card.body.join(" ")).replace(/\s+/gu, " ");
	match(body, /all 3 seats resolve to the same model \(copilot · gpt-6\.2-sol\)/u);
	doesNotMatch(body, /all [467] seats/u);
	match(body, /workers follow fleet routing, not the session's \/model/u);
});

test("compete dispatch card verdict names candidates and judge instead of counting the judge as a candidate (153)", () => {
	const plan = [
		"dispatch plan: topology=compete tasks=3",
		'  1. role=candidate#1 agent=coder target=copilot model=gpt-6-luna node=local task_preview="fix bug"',
		'  2. role=candidate#2 agent=coder target=copilot model=gpt-6-luna node=local task_preview="fix bug"',
		'  3. role=judge#1 agent=reviewer target=copilot model=gpt-6-luna node=local task_preview="fix bug"',
	].join("\n");
	const card = islandParts(
		{
			requestId: "req-153",
			tool: ToolNames.Dispatch,
			actionClass: "execute",
			axis: { kind: "autonomy", level: "default" },
			origin: { kind: "main" },
			reason: "dispatch requests execute",
			artifact: { kind: "dispatch-plan", text: plan },
			exposure: "local",
			reach: "workspace",
		},
		100,
		"",
		true,
		false,
		false,
	);
	const face = stripTerminalSequences([...card.verdict, ...card.body].join(" ")).replace(/\s+/gu, " ");
	match(face, /Panos wants to start 2 candidates and a judge\./u);
	doesNotMatch(face, /to start 3 workers/u);
	match(face, /2 candidates compete on: fix bug; judge#1 picks, you confirm/u);
});

test("shared external-read approval card shows every long task without a single-task prefix (134)", () => {
	const longA = `Inspect API endpoints ${"a".repeat(260)} alpha-end`;
	const longB = `Inspect CLI handlers ${"b".repeat(260)} beta-end`;
	const longC = `Inspect test fixtures ${"c".repeat(260)} gamma-end`;
	const task = approvalRequestTask(
		{
			dispatchTask: {
				text: `(3 tasks read this root) #1: ${longA} | #2: ${longB} | #3: ${longC}`,
				position: 1,
				count: 3,
			},
		},
		undefined,
	);
	ok(task !== undefined);
	const card = islandParts(
		{
			requestId: "req-134",
			tool: ToolNames.Dispatch,
			actionClass: "read",
			axis: { kind: "net", ruleId: "external-read" },
			origin: { kind: "main" },
			reason: "dispatch external read",
			target: "/external/sibling-repo",
			task,
			exposure: "local",
			reach: "outside-workspace",
		},
		100,
		"",
		true,
		false,
		false,
	);
	const body = stripTerminalSequences(card.body.join(" ")).replace(/\s+/gu, " ");
	match(body, /dispatch: "\(3 tasks read this root\) #1: Inspect API endpoints/u);
	match(body, /#2: Inspect CLI handlers/u);
	match(body, /#3: Inspect test fixtures/u);
	doesNotMatch(body, /dispatch task 1 of 3:/u);
});
