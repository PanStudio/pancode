// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { ok, strictEqual } from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { TERMINAL_SURFACE_RULE_ID } from "../../src/core/views/approval-words.js";
import type { LaunchFirst } from "../../src/domains/agentives/mail-ops.js";
import type { SafetyDecision } from "../../src/domains/safety/contract.js";
import { operatorOnlyAsk } from "../../src/domains/safety/safety-judge.js";
import { createWorkerSafety } from "../../src/engine/worker-tools.js";
import type { PantermEvent, PantermOpenTabRequest, PantermSurface } from "../../src/lib/panterm/control-types.js";
import {
	createTerminalHost,
	type PantermClient,
	type TerminalBinding,
} from "../../src/session-control/terminal-host.js";
import { registerAllTools } from "../../src/tools/bootstrap.js";
import { createRegistry } from "../../src/tools/registry.js";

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
});
