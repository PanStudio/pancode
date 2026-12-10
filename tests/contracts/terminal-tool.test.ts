// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { match, ok, strictEqual } from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { TERMINAL_SURFACE_RULE_ID } from "../../src/core/views/approval-words.js";
import type { LaunchFirst } from "../../src/domains/agentives/mail-ops.js";
import type { SafetyDecision } from "../../src/domains/safety/contract.js";
import { operatorOnlyAsk } from "../../src/domains/safety/safety-judge.js";
import { asksToLeaveSandbox } from "../../src/domains/safety/sandbox-escape.js";
import { createWorkerSafety } from "../../src/engine/worker-tools.js";
import { describeCallTarget } from "../../src/lib/call-target/call-target.js";
import { TASK_RECEIPT_STATES } from "../../src/lib/mailbox/envelope.js";
import type { PantermEvent, PantermOpenTabRequest, PantermSurface } from "../../src/lib/panterm/control-types.js";
import { mainApprovalRequestView } from "../../src/session-control/approval-request-facts.js";
import {
	createTerminalHost,
	type PantermClient,
	type TerminalBinding,
} from "../../src/session-control/terminal-host.js";
import { registerAllTools } from "../../src/tools/bootstrap.js";
import { createRegistry } from "../../src/tools/registry.js";
import { TERMINAL_OWNED_CAP } from "../../src/tools/terminal-registry.js";

const tempRoots: string[] = [];

interface FakePanterm {
	readonly surfaces: Map<string, PantermSurface>;
	readonly opened: PantermOpenTabRequest[];
	readonly sent: Array<{ id: string; text: string }>;
	readonly closed: string[];
	readonly focused: string[];
	readonly staged: Array<{ creator: string; first: LaunchFirst | undefined }>;
	readonly client: PantermClient;
	readonly binding: TerminalBinding;
	clientCalls: number;
}

function makeWorkspace(): string {
	const root = mkdtempSync(path.join(tmpdir(), "pc-term-"));
	tempRoots.push(root);
	const work = path.join(root, "work");
	mkdirSync(work, { recursive: true });
	return work;
}

function createFakePanterm(
	work: string,
	options: { omitCwd?: boolean; awaitLaunch?: TerminalBinding["awaitLaunch"] } = {},
): FakePanterm {
	let nextId = 10;
	let onEvent: ((event: PantermEvent) => void) | null = null;
	const surfaces = new Map<string, PantermSurface>();
	const add = (surface: PantermSurface) => surfaces.set(surface.id, surface);
	add({ id: "1", kind: "tab", tabId: "1", title: "pancode: main", cwd: "", pid: null, focused: true });
	add({ id: "2", kind: "pane", tabId: "1", title: "", cwd: work, pid: 100, focused: true });
	add({ id: "3", kind: "tab", tabId: "3", title: "zsh", cwd: "", pid: null, focused: false });
	add({ id: "4", kind: "pane", tabId: "3", title: "zsh", cwd: "/home/u", pid: 101, focused: true });

	const opened: PantermOpenTabRequest[] = [];
	const sent: Array<{ id: string; text: string }> = [];
	const closed: string[] = [];
	const focused: string[] = [];
	const staged: Array<{ creator: string; first: LaunchFirst | undefined }> = [];

	const fake: FakePanterm = {
		surfaces,
		opened,
		sent,
		closed,
		focused,
		staged,
		clientCalls: 0,
		client: {
			async list() {
				fake.clientCalls += 1;
				return { ok: true, surfaces: [...surfaces.values()] };
			},
			async open(request) {
				fake.clientCalls += 1;
				opened.push(request);
				const tabId = String(nextId++);
				const paneId = String(nextId++);
				add({
					id: tabId,
					kind: "tab",
					tabId,
					title: request.title ?? "",
					cwd: "",
					pid: null,
					focused: true,
					...(request.tag !== undefined ? { tag: request.tag } : {}),
				});
				add({
					id: paneId,
					kind: "pane",
					tabId,
					title: "",
					cwd: options.omitCwd === true ? "" : (request.cwd ?? ""),
					pid: nextId,
					focused: true,
					...(request.tag !== undefined ? { tag: request.tag } : {}),
				});
				return { ok: true, tabId, paneId };
			},
			async split(request) {
				fake.clientCalls += 1;
				const target = surfaces.get(request.target ?? "");
				if (target === undefined) return { ok: false, kind: "refused", error: `no surface ${request.target}` };
				const paneId = String(nextId++);
				add({
					id: paneId,
					kind: "pane",
					tabId: target.tabId,
					title: "",
					cwd: options.omitCwd === true ? "" : (request.cwd ?? ""),
					pid: nextId,
					focused: true,
					...(request.tag !== undefined ? { tag: request.tag } : {}),
				});
				return { ok: true, paneId };
			},
			async close(id) {
				fake.clientCalls += 1;
				const surface = surfaces.get(id);
				if (surface === undefined) return { ok: false, kind: "refused", error: `no surface ${id}` };
				closed.push(id);
				surfaces.delete(id);
				if (surface.kind === "tab") {
					for (const [paneId, pane] of surfaces) if (pane.tabId === id) surfaces.delete(paneId);
				}
				onEvent?.({ type: "closed", kind: surface.kind, id, tabId: surface.tabId });
				return { ok: true };
			},
			async focus(id) {
				fake.clientCalls += 1;
				focused.push(id);
				return { ok: true };
			},
			async title() {
				fake.clientCalls += 1;
				return { ok: true };
			},
			async resize() {
				fake.clientCalls += 1;
				return { ok: true };
			},
			async send(id, text) {
				fake.clientCalls += 1;
				sent.push({ id, text });
				return { ok: true };
			},
			subscribe(listener) {
				fake.clientCalls += 1;
				onEvent = listener;
				return () => {
					onEvent = null;
				};
			},
		},
		binding: null as unknown as TerminalBinding,
	};

	const binding: TerminalBinding = {
		client: fake.client,
		self: { tabId: "1", paneId: "2" },
		pancode: ["/usr/bin/node", "/opt/pancode/dist/cli/index.js"],
		homeEnv: {},
		async stageLaunch(creator, first) {
			staged.push({ creator, first });
			const token = "a".repeat(32);
			return { ok: true, launch: { token, env: { PANCODE_MAIL_LAUNCH: token } } };
		},
		...(options.awaitLaunch !== undefined ? { awaitLaunch: options.awaitLaunch } : {}),
		program(vector, tab, extraEnv) {
			const assignments = Object.entries(extraEnv).map(([key, value]) => `${key}=${value}`);
			const [program, ...args] = assignments.length > 0 ? ["/usr/bin/env", ...assignments, ...vector] : vector;
			return { program: program as string, args, cwd: tab.cwd, title: tab.title };
		},
	};
	(fake as { binding: TerminalBinding }).binding = binding;
	return fake;
}

function makeHarness(
	fake: FakePanterm,
	work: string,
	options: { surface?: "tui" | "run" | "acp"; autonomy?: "default" | "yolo"; sandbox?: boolean } = {},
) {
	const host = createTerminalHost({
		surface: options.surface ?? "tui",
		sessionId: () => "S1",
		bind: async () => fake.binding,
	});
	let judgeAllows = 0;
	const registry = createRegistry({
		safety: createWorkerSafety({ cwd: work }),
		autonomy: () => options.autonomy ?? "default",
		principal: "main",
		scratchRoots: () => [],
		containment: () => ({
			sandbox: options.sandbox ?? true,
			snapshots: false,
			readOnlySandbox: options.sandbox ?? true,
		}),
		safetyJudge: {
			review(subject) {
				if (operatorOnlyAsk(subject) !== null) return { kind: "skip" };
				judgeAllows += 1;
				return { kind: "allow", rule: "task-local", reason: "spy judge", build: "test", latencyMs: 1 };
			},
			operatorApproved() {},
		},
	});
	registerAllTools(registry, { mcpCapabilities: false, terminal: host });

	const invoke = (args: Record<string, unknown>) => registry.invoke({ tool: "terminal", args }, { sessionId: "S1" });

	const invokeCapturingAsk = async (args: Record<string, unknown>, answer: "deny" | "approve" = "deny") => {
		let parkedDecision: SafetyDecision | null = null;
		let parkedAxis: string | null = null;
		const unregister = registry.onPermissionRequired((_call, decision, meta) => {
			parkedDecision = decision;
			parkedAxis = meta.axis;
			queueMicrotask(() => {
				if (answer === "approve") {
					void registry.resumeParkedCalls({
						requestId: meta.requestId,
						actionClass: decision.classification.actionClass,
						requestedBy: "operator",
						issuer: "operator",
					});
				} else {
					registry.cancelParkedCall(meta.requestId, "operator denied", { denied: true });
				}
			});
		});
		const verdict = await invoke(args);
		unregister();
		return {
			verdict,
			parkedDecision: parkedDecision as SafetyDecision | null,
			parkedAxis: parkedAxis as string | null,
		};
	};

	return {
		host,
		registry,
		invoke,
		invokeCapturingAsk,
		get judgeAllows() {
			return judgeAllows;
		},
	};
}

afterEach(() => {
	while (tempRoots.length > 0) {
		const dir = tempRoots.pop();
		if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
	}
});

describe("terminal tool contract", () => {
	it("headless reports unavailable", async () => {
		const work = makeWorkspace();
		const fake = createFakePanterm(work);
		for (const surface of ["run", "acp"] as const) {
			const harness = makeHarness(fake, work, { surface });
			const listed = await harness.invoke({ action: "list" });
			strictEqual(listed.kind, "ok");
			strictEqual(listed.result.kind, "error");
			match(listed.result.message, /^terminal unavailable:/u);
			strictEqual(listed.result.details?.available, false);
			const opened = await harness.invoke({ action: "open", kind: "command", command: "rm -rf /", cwd: work });
			strictEqual(opened.kind, "ok");
			strictEqual(opened.result.kind, "error");
			match(opened.result.message, /^terminal unavailable:/u);
		}
		strictEqual(fake.clientCalls, 0);
	});

	it("a Panos open stages its task and tags the tab", async () => {
		const work = makeWorkspace();
		const fake = createFakePanterm(work);
		const harness = makeHarness(fake, work);
		const verdict = await harness.invoke({
			action: "open",
			kind: "panos",
			name: "peer",
			cwd: work,
			task: "Inspect the test suite",
		});
		strictEqual(verdict.kind, "ok");
		strictEqual(verdict.result.kind, "ok");
		strictEqual(fake.staged.length, 1);
		const staged = fake.staged[0];
		ok(staged !== undefined);
		strictEqual(staged.creator, "S1");
		ok(staged.first !== undefined && staged.first.kind === "task.assign");
		strictEqual(staged.first.body.note, "Inspect the test suite");
		strictEqual(staged.first.body.reportTo, "session:S1");
		strictEqual(staged.first.body.notifyOn.length, TASK_RECEIPT_STATES.length);
		strictEqual(fake.opened.length, 1);
		const tab = fake.opened[0];
		ok(tab !== undefined);
		strictEqual(tab.tag, "S1/panos/peer");
		ok(tab.args?.includes(`PANCODE_MAIL_LAUNCH=${"a".repeat(32)}`), `missing launch env in ${JSON.stringify(tab.args)}`);
		ok(fake.focused.includes("2"), "opening a tab returns keyboard focus to self");
	});

	it("a non-owned close asks on terminal-surface, under yolo too", async () => {
		const work = makeWorkspace();
		for (const autonomy of ["default", "yolo"] as const) {
			const fake = createFakePanterm(work);
			const harness = makeHarness(fake, work, { autonomy });
			const denied = await harness.invokeCapturingAsk({ action: "close", name: "ext-1" }, "deny");
			strictEqual(denied.verdict.kind, "blocked");
			ok(denied.parkedDecision !== null && denied.parkedDecision.kind === "ask");
			strictEqual(denied.parkedDecision.confirmationRuleId, TERMINAL_SURFACE_RULE_ID);
			strictEqual(denied.parkedAxis, `net:${TERMINAL_SURFACE_RULE_ID}`);
			strictEqual(harness.judgeAllows, 0);
			strictEqual(fake.closed.length, 0);

			const approved = await harness.invokeCapturingAsk({ action: "close", name: "ext-1" }, "approve");
			strictEqual(approved.verdict.kind, "ok");
			strictEqual(approved.verdict.result.kind, "ok");
			strictEqual(fake.closed[0], "3");
		}
	});

	it("a command open projects to the sandbox escape", async () => {
		const work = makeWorkspace();
		const fake = createFakePanterm(work);
		const harness = makeHarness(fake, work);

		const noReason = await harness.invoke({ action: "open", kind: "command", command: "htop", cwd: work });
		strictEqual(noReason.kind, "ok");
		strictEqual(noReason.result.kind, "error");
		match(noReason.result.message, /unsandboxed_reason/u);

		const args = {
			action: "open",
			kind: "command",
			name: "dev",
			command: "rm -rf build && vite --watch",
			cwd: work,
			unsandboxed_reason: "interactive dev server the operator asked to watch",
		};
		const parked = await harness.invokeCapturingAsk(args, "deny");
		strictEqual(parked.verdict.kind, "blocked");
		ok(parked.parkedDecision !== null && asksToLeaveSandbox(parked.parkedDecision));
		strictEqual(harness.judgeAllows, 0);
		ok(describeCallTarget("terminal", args).includes("rm -rf build && vite --watch"));
		const view = mainApprovalRequestView({ tool: "terminal", args }, parked.parkedDecision, undefined, "default", 1);
		strictEqual(view.escapeReason, "interactive dev server the operator asked to watch");
		ok(
			view.consequence?.some((line) => line.toLowerCase().includes("deletes")),
			`expected bash consequence: ${JSON.stringify(view.consequence)}`,
		);
		ok(
			view.consequence?.some((line) => line.includes("host network and PID namespace")),
			`expected long-running warning: ${JSON.stringify(view.consequence)}`,
		);
	});

	it("typing into a view is free, into a Panos asks, and a 201-character asked send is refused", async () => {
		const work = makeWorkspace();
		const fake = createFakePanterm(work);
		const harness = makeHarness(fake, work);

		const dashOpen = await harness.invoke({ action: "open", kind: "dashboard", name: "dash", cwd: work });
		strictEqual(dashOpen.kind, "ok");
		strictEqual(dashOpen.result.kind, "ok");
		const viewSend = await harness.invoke({ action: "send", name: "dash", text: "q" });
		strictEqual(viewSend.kind, "ok");
		strictEqual(viewSend.result.kind, "ok");
		strictEqual(fake.sent.length, 1);
		strictEqual(fake.sent[0]?.text, "q");

		const panosOpen = await harness.invoke({ action: "open", kind: "panos", name: "peer", cwd: work });
		strictEqual(panosOpen.kind, "ok");
		strictEqual(panosOpen.result.kind, "ok");
		const panosSend = await harness.invokeCapturingAsk({ action: "send", name: "peer", text: "y\r" }, "deny");
		strictEqual(panosSend.verdict.kind, "blocked");
		ok(panosSend.parkedDecision !== null && panosSend.parkedDecision.kind === "ask");
		strictEqual(panosSend.parkedDecision.confirmationRuleId, TERMINAL_SURFACE_RULE_ID);
		strictEqual(harness.judgeAllows, 0);
		strictEqual(fake.sent.length, 1);

		const tooLong = await harness.invoke({ action: "send", name: "peer", text: "x".repeat(201) });
		strictEqual(tooLong.kind, "ok");
		strictEqual(tooLong.result.kind, "error");
		match(tooLong.result.message, /at most 200 characters/u);
	});

	it("a ninth open asks", async () => {
		const work = makeWorkspace();
		const fake = createFakePanterm(work);
		const harness = makeHarness(fake, work);

		for (let index = 1; index <= TERMINAL_OWNED_CAP; index += 1) {
			const opened = await harness.invoke({
				action: "open",
				kind: "dashboard",
				name: `dash-${index}`,
				cwd: work,
			});
			strictEqual(opened.kind, "ok");
			strictEqual(opened.result.kind, "ok");
		}
		const ninth = await harness.invokeCapturingAsk(
			{ action: "open", kind: "dashboard", name: "ninth", cwd: work },
			"deny",
		);
		strictEqual(ninth.verdict.kind, "blocked");
		ok(ninth.parkedDecision !== null && ninth.parkedDecision.kind === "ask");
		strictEqual(ninth.parkedDecision.confirmationRuleId, TERMINAL_SURFACE_RULE_ID);
		match(ninth.parkedDecision.rejection.detail, /past this session's 8 open ones/u);
		strictEqual(harness.judgeAllows, 0);
	});

	it("a tag-only view adopted after a restart treats typed keys as a shell command", async () => {
		const work = makeWorkspace();
		const fake = createFakePanterm(work);
		fake.surfaces.set("50", {
			id: "50",
			kind: "tab",
			tabId: "50",
			title: "dashboard",
			cwd: "",
			pid: null,
			focused: false,
			tag: "S1/dashboard/adopted",
		});
		fake.surfaces.set("51", {
			id: "51",
			kind: "pane",
			tabId: "50",
			title: "",
			cwd: work,
			pid: 500,
			focused: true,
			tag: "S1/dashboard/adopted",
		});

		const harness = makeHarness(fake, work);
		const parked = await harness.invokeCapturingAsk({ action: "send", name: "adopted", text: "ls\r" }, "deny");
		strictEqual(parked.verdict.kind, "blocked");
		ok(parked.parkedDecision !== null && parked.parkedDecision.kind === "ask");
		strictEqual(parked.parkedDecision.policy?.tool, "bash");
		ok(asksToLeaveSandbox(parked.parkedDecision));
		strictEqual(parked.parkedDecision.confirmationRuleId, TERMINAL_SURFACE_RULE_ID);
		strictEqual(harness.judgeAllows, 0);
		strictEqual(fake.sent.length, 0);

		const hardBlocked = await harness.invoke({ action: "send", name: "adopted", text: "rm -rf /\r" });
		strictEqual(hardBlocked.kind, "blocked");
		strictEqual(hardBlocked.decision.kind, "block");
		strictEqual(fake.sent.length, 0);
	});

	it("a surface PanTerm lists with an empty folder shows the folder it was launched in", async () => {
		const work = makeWorkspace();
		const peerDir = path.join(work, "peer-dir");
		mkdirSync(peerDir, { recursive: true });
		const fake = createFakePanterm(work, { omitCwd: true });
		const harness = makeHarness(fake, work);

		const openedTab = await harness.invoke({ action: "open", kind: "panos", name: "peer", cwd: peerDir });
		strictEqual(openedTab.kind, "ok");
		strictEqual(openedTab.result.kind, "ok");
		const openedSplit = await harness.invoke({
			action: "open",
			kind: "dashboard",
			name: "dash",
			where: "right",
			near: "peer",
			cwd: work,
		});
		strictEqual(openedSplit.kind, "ok");
		strictEqual(openedSplit.result.kind, "ok");

		const listed = await harness.invoke({ action: "list" });
		strictEqual(listed.kind, "ok");
		strictEqual(listed.result.kind, "ok");
		const lines = listed.result.output.split("\n");
		ok(
			lines.some((line) => line.includes("panos peer") && line.includes(`in ${peerDir}`)),
			`expected launch folder for peer in:\n${listed.result.output}`,
		);
		ok(
			lines.some((line) => line.includes("dashboard dash") && line.includes(`in ${work}`)),
			`expected launch folder for dash split in:\n${listed.result.output}`,
		);
	});

	it("opening a Panos returns the child session address once it claims its launch, and none on timeout", async () => {
		const work = makeWorkspace();
		let nextChild: string | null = "session:S2";
		const awaited: Array<{ creator: string; token: string; timeoutMs: number }> = [];
		const fake = createFakePanterm(work, {
			async awaitLaunch(creator, token, timeoutMs) {
				awaited.push({ creator, token, timeoutMs });
				return nextChild;
			},
		});
		const harness = makeHarness(fake, work);

		const claimed = await harness.invoke({ action: "open", kind: "panos", name: "peer", cwd: work });
		strictEqual(claimed.kind, "ok");
		strictEqual(claimed.result.kind, "ok");
		strictEqual(claimed.result.details?.session, "session:S2");
		match(claimed.result.output, /It runs as session:S2\./u);
		strictEqual(awaited.length, 1);
		strictEqual(awaited[0]?.creator, "S1");
		strictEqual(awaited[0]?.token, "a".repeat(32));
		ok((awaited[0]?.timeoutMs ?? 0) > 0);

		nextChild = null;
		const timedOut = await harness.invoke({ action: "open", kind: "panos", name: "slow", cwd: work });
		strictEqual(timedOut.kind, "ok");
		strictEqual(timedOut.result.kind, "ok");
		strictEqual(timedOut.result.details?.session, undefined);
		strictEqual(/It runs as /u.test(timedOut.result.output), false);
		match(timedOut.result.output, /has not checked in after 10 s/u);
	});
});
