// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, ok, strictEqual } from "node:assert/strict";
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
import { createAgentTabs } from "../../src/interactive/sidebar-agent-tabs.js";
import { describeCallTarget } from "../../src/lib/call-target/call-target.js";
import { TASK_RECEIPT_STATES } from "../../src/lib/mailbox/envelope.js";
import type {
	PantermEvent,
	PantermOpenTabRequest,
	PantermPlaceRequest,
	PantermSurface,
	PantermWindowSurface,
} from "../../src/lib/panterm/control-types.js";
import { followViewOwner, viewOwner, viewOwnerArg } from "../../src/lib/panterm/view-owner.js";
import { mainApprovalRequestView } from "../../src/session-control/approval-request-facts.js";
import {
	createTerminalHost,
	type PantermClient,
	type TerminalBinding,
} from "../../src/session-control/terminal-host.js";
import { registerAllTools } from "../../src/tools/bootstrap.js";
import { createRegistry } from "../../src/tools/registry.js";
import { TERMINAL_OWNED_CAP } from "../../src/tools/terminal-registry.js";
import { paneSides } from "../../src/tools/window-map.js";

const tempRoots: string[] = [];

interface FakePanterm {
	readonly surfaces: Map<string, PantermSurface>;
	readonly opened: PantermOpenTabRequest[];
	readonly placed: PantermPlaceRequest[];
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
	options: { omitCwd?: boolean; awaitLaunch?: TerminalBinding["awaitLaunch"]; places?: boolean } = {},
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
	const placed: PantermPlaceRequest[] = [];
	const sent: Array<{ id: string; text: string }> = [];
	const closed: string[] = [];
	const focused: string[] = [];
	const staged: Array<{ creator: string; first: LaunchFirst | undefined }> = [];

	const fake: FakePanterm = {
		surfaces,
		opened,
		placed,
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
			layout: async () => ({ ok: true, panes: [] }),
			hide: async () => ({ ok: true }),
			show: async () => ({ ok: true }),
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

	// The window of this sprint: it pushes whole snapshots and answers place-pane. An older one knows neither verb.
	let push = (): void => {};
	const unknown = (verb: string) => ({ ok: false, kind: "refused", error: `unknown request ${verb}` }) as const;
	const floating = new Set<string>();
	const windowed = (surface: PantermSurface, order: number): PantermWindowSurface => ({
		...surface,
		windowId: "1",
		order,
		place: surface.kind === "tab" ? (surface.hidden ? "parked" : "tab") : floating.has(surface.id) ? "float" : "tile",
		z: floating.has(surface.id) ? 1 : 0,
		status: "idle",
		extended: true,
		...(surface.kind === "tab"
			? {
					color: "default" as const,
					pinned: false,
					grouping: "auto" as const,
					...(!surface.hidden ? { folded: false } : {}),
				}
			: {
					zoomed: false,
					...(floating.has(surface.id) ? { floatRect: { x: 667, y: 0, width: 333, height: 500 } } : {}),
				}),
	});
	const client: PantermClient = {
		...fake.client,
		async watch(onSnapshot) {
			if (!options.places) return unknown("watch-window");
			push = () => onSnapshot([...surfaces.values()].map(windowed));
			push();
			return { ok: true, unsubscribe() {} };
		},
		async place(request) {
			if (!options.places) return unknown("place-pane");
			placed.push(request);
			const paneId = request.source === "new" ? String(nextId++) : request.source;
			const before = surfaces.get(paneId);
			const ownTab = !("target" in request);
			const tabId = ownTab ? String(nextId++) : (surfaces.get(request.target)?.tabId ?? "");
			const launch = request.launch;
			const about = {
				title: "",
				cwd: launch?.cwd ?? before?.cwd ?? "",
				focused: false,
				...(launch?.tag ? { tag: launch.tag } : before?.tag ? { tag: before.tag } : {}),
				...(request.where === "parked" ? { hidden: true as const } : {}),
			};
			if (ownTab) add({ ...about, id: tabId, kind: "tab", tabId, pid: null });
			add({ ...about, id: paneId, kind: "pane", tabId, pid: null });
			if (request.where === "float") floating.add(paneId);
			else floating.delete(paneId);
			push();
			return { ok: true, tabId, paneId };
		},
		async focus(id) {
			const result = await fake.client.focus(id);
			const target = surfaces.get(id);
			if (result.ok && target) {
				for (const [key, surface] of surfaces) {
					if (surface.kind === "tab") surfaces.set(key, { ...surface, focused: surface.id === target.tabId });
					else if (surface.tabId === target.tabId)
						surfaces.set(key, { ...surface, focused: surface.id === (target.kind === "pane" ? target.id : surface.id) });
				}
				push();
			}
			return result;
		},
		async close(id) {
			const result = await fake.client.close(id);
			if (result.ok) push();
			return result;
		},
		async hide(id) {
			for (const [key, surface] of surfaces)
				if (surface.tabId === id) surfaces.set(key, { ...surface, hidden: true, focused: false });
			push();
			return { ok: true };
		},
		async show(id) {
			for (const [key, surface] of surfaces)
				if (surface.tabId === id) {
					const { hidden: _hidden, ...shown } = surface;
					surfaces.set(key, shown);
				}
			push();
			return { ok: true };
		},
		async title(id, text) {
			const result = await fake.client.title(id, text);
			const surface = surfaces.get(id);
			if (result.ok && surface) {
				surfaces.set(id, { ...surface, title: text });
				push();
			}
			return result;
		},
	};

	const binding: TerminalBinding = {
		client,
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
			const [program, ...args] = vector;
			return { program: program as string, args, cwd: tab.cwd, title: tab.title, env: extraEnv };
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
		strictEqual(tab.env?.PANCODE_MAIL_LAUNCH, "a".repeat(32));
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
				run: `r-${index}`,
				cwd: work,
			});
			strictEqual(opened.kind, "ok");
			strictEqual(opened.result.kind, "ok");
		}
		const ninth = await harness.invokeCapturingAsk(
			{ action: "open", kind: "dashboard", name: "ninth", run: "r-9", cwd: work },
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

	it("a command opens hidden and comes back, but a Panos is never hidden", async () => {
		const work = makeWorkspace();
		const fake = createFakePanterm(work, { places: true });
		const { host, invoke } = makeHarness(fake, work);
		const opened = await host.open({
			kind: "command",
			name: "tests",
			where: "tab",
			hidden: true,
			command: "ls",
			cwd: work,
		});
		ok(opened.ok, JSON.stringify(opened));
		strictEqual(fake.placed[0]?.where, "parked");
		strictEqual(fake.placed[0]?.focus, false);
		const listed = await host.snapshot();
		ok(listed.ok);
		const tab = listed.snapshot.find("tests");
		strictEqual(tab?.hidden, true);
		ok(tab && (await host.show(tab)).ok);
		strictEqual(host.current()?.find("tests")?.hidden ?? false, false);

		const refused = { kind: "panos", name: "child", where: "tab", cwd: work } as const;
		strictEqual((await host.open({ ...refused, hidden: true })).ok, false);
		ok((await host.open(refused)).ok);
		const hide = await invoke({ action: "hide", name: "child" });
		ok(hide.kind === "ok" && hide.result.kind === "error");
		match(hide.result.message, /may need input/u);
	});

	it("an older window still opens tabs, and says it has no floats instead of opening one", async () => {
		const work = makeWorkspace();
		const fake = createFakePanterm(work);
		const { host } = makeHarness(fake, work);
		const board = await host.open({ kind: "dashboard", name: "tasks", where: "float", cwd: work });
		ok(!board.ok);
		match(board.error, /does not support floating panes/u);
		strictEqual(fake.opened.length, 0);
		ok((await host.open({ kind: "worker-view", name: "w", where: "tab", run: "r1", cwd: work })).ok);
		strictEqual(fake.opened.length, 1);
	});

	it("opening the task board again reuses its float", async () => {
		const work = makeWorkspace();
		const fake = createFakePanterm(work, { places: true });
		const { host } = makeHarness(fake, work);
		const plan = { kind: "dashboard", name: "tasks", where: "float", cwd: work } as const;
		const [first, second] = [await host.open(plan), await host.open({ ...plan, name: "tasks-2" })];
		ok(first.ok && second.ok, JSON.stringify([first, second]));
		strictEqual(second.entry.paneId, first.entry.paneId);
		strictEqual(fake.placed.length, 1);
		strictEqual(first.entry.tabId, "1");
	});

	it("two workers with one task each go to their own tab", async () => {
		const work = makeWorkspace();
		const fake = createFakePanterm(work, { places: true });
		const { host } = makeHarness(fake, work);
		const { TERM_PROGRAM, PANTERM_CONTROL } = process.env;
		Object.assign(process.env, { TERM_PROGRAM: "panterm", PANTERM_CONTROL: path.join(work, "control.sock") });
		try {
			const tabs = createAgentTabs(host, {
				defaultCwd: () => work,
				sessionId: () => "S1",
				rows: () => [],
				onMapChange() {},
				board: { setWindowTabs() {} },
				warn() {},
			});
			const agent = (run: string) => ({ address: `worker:${run}`, name: "check the tests", ended: false });
			ok(tabs);
			strictEqual(await tabs.open(agent("r1")), null);
			strictEqual(await tabs.open(agent("r2")), null);
			strictEqual(await tabs.open(agent("r1")), null);
			strictEqual(fake.placed.length, 2);
			strictEqual(new Set(fake.focused).size, 2);
			strictEqual(fake.focused.at(-1), fake.focused[0]);
		} finally {
			for (const [name, value] of Object.entries({ TERM_PROGRAM, PANTERM_CONTROL }))
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
		}
	});

	it("only touching panes of the tab count as neighbours", () => {
		const rect = (paneId: string, x: number, y: number, width: number, height: number) => ({
			paneId,
			x,
			y,
			width,
			height,
		});
		const layout = [rect("me", 500, 0, 500, 500), rect("l", 0, 0, 498, 1000), rect("b", 500, 502, 500, 498)];
		const sides = paneSides("me", new Set(["me", "l", "b"]), [...layout, rect("other", 0, 0, 1000, 1000)]);
		deepStrictEqual(
			[...sides],
			[
				["l", "left"],
				["b", "below"],
			],
		);
	});

	it("a view ends when the Panos that opened it is gone", async () => {
		const owner = viewOwner([viewOwnerArg("S1")]);
		ok(owner?.id === "S1" && owner.pid === process.pid);
		strictEqual(viewOwner(["--view-owner=12:x:../../etc"]), undefined);
		// No process has this pid, as after a crash of the opener.
		await new Promise<void>((finish) => {
			const held = setTimeout(() => {}, 5000);
			const stop = followViewOwner({ ...owner, pid: 2 ** 22 + 1 }, () => {
				clearTimeout(held);
				stop();
				finish();
			});
		});
	});
});
