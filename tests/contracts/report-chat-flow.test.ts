// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { NotificationLevel } from "../../src/core/views/notice-words.js";
import { newReportId } from "../../src/domains/report/draft.js";
import {
	forgetReport,
	type LocalIdentity,
	localIdentity,
	outboxEntry,
	planReport,
	type ReportDraft,
	readReportDraft,
	saveReportDraft,
	sessionReportStatus,
	snapshotReportDraft,
	updateOutbox,
	verifyReportDraftSnapshot,
} from "../../src/domains/report/index.js";
import { createReportTextHost } from "../../src/domains/report/text-flow.js";
import { type OverlayHandle, stripTerminalSequences, type TUI } from "../../src/engine/tui.js";
import type { OverlayState } from "../../src/interactive/overlay-key-routing.js";
import type { OverlayTransitions } from "../../src/interactive/overlay-transitions.js";
import {
	HOST_REPORT_REVIEW_INPUT_GUARD_MS,
	openReportReviewOverlay,
	type ReportReviewDone,
	type ReportReviewOptions,
	type ReportReviewOverlaySession,
} from "../../src/interactive/overlays/report-review.js";
import { createReportHost } from "../../src/interactive/report-flow.js";
import { createReportTool, type ReportToolDeps } from "../../src/tools/report.js";
import type { ToolResult } from "../../src/tools/tool-spec.js";
import { scratchPancodeEnvVars, withPancodeEnv } from "../harness/scratch-env.js";

const SECRET_TOKEN = "sk-test-secret-token-9999999999";
const LOCAL_SECRET_PATH = "/home/test-user/private-repo/secret.ts";
const TEST_ENV: NodeJS.ProcessEnv = { HOME: "/home/test-user", USER: "test-user" };

async function withScratchState<T>(fn: (dirs: { root: string; stateDir: string }) => Promise<T> | T): Promise<T> {
	const root = mkdtempSync(join(tmpdir(), "pancode-report-chat-flow-"));
	const stateDir = join(root, "state");
	try {
		return await withPancodeEnv({ ...process.env, ...scratchPancodeEnvVars(root) }, () => fn({ root, stateDir }));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

function makeDraft(overrides: Partial<ReportDraft> = {}): ReportDraft {
	return {
		id: newReportId(),
		createdAt: "2026-12-15T18:00:00.000Z",
		kind: "bug",
		origin: "agent",
		title: "Test report title",
		sections: {
			happened: `Body containing ${SECRET_TOKEN} at ${LOCAL_SECRET_PATH}`,
			operatorWords: "",
			expected: "",
			reproduce: "",
			notKnown: ["Not verified in another workspace"],
		},
		observed: [],
		environment: {
			pancode: "0.9.12",
			platform: "linux-x64",
			node: "24.22",
			install: "source",
			surface: "tui",
			autonomy: "yolo",
			runtime: "copilot-long",
			model: "claude-haiku-5.5",
		},
		includeModel: false,
		area: "cli",
		trigger: "agent",
		cause: null,
		fingerprint: null,
		links: [],
		sessionId: "sess-A",
		unmasked: [],
		credit: false,
		...overrides,
	};
}

function makeStubTui(): TUI {
	const handle: OverlayHandle = {
		hide() {},
		setHidden() {},
		isHidden: () => false,
		focus() {},
		unfocus() {},
		isFocused: () => true,
		getBounds: () => undefined,
	};
	return {
		requestRender() {},
		showOverlay() {
			return handle;
		},
	} as unknown as TUI;
}

function makeStubTransitions(): OverlayTransitions {
	let state: OverlayState = "closed";
	let handle: OverlayHandle | null = null;
	return {
		get state() {
			return state;
		},
		set state(next) {
			state = next;
		},
		get handle() {
			return handle;
		},
		set handle(next) {
			handle = next;
		},
		showPermission() {
			return false;
		},
		close() {
			handle?.hide();
			state = "closed";
			handle = null;
		},
	};
}

function renderPlain(session: ReportReviewOverlaySession, width = 100, rows = 30): string {
	return session.review
		.render(width, rows)
		.map((line) => stripTerminalSequences(line))
		.join("\n");
}

function makeTool(stateDir: string, overrides: Partial<ReportToolDeps> = {}): ReturnType<typeof createReportTool> {
	return createReportTool({
		stateDir,
		version: "0.9.12",
		surface: "tui",
		session: () => ({ id: "sess-A", cwd: stateDir }),
		offers: () => "off",
		writeOffersOff: () => {},
		attended: () => true,
		openReview: () => null,
		identitySettings: () => ({}),
		env: TEST_ENV,
		...overrides,
	});
}

async function runToolOk(
	tool: ReturnType<typeof createReportTool>,
	args: Record<string, unknown>,
): Promise<Extract<ToolResult, { kind: "ok" }>> {
	const result = await tool.run(args, {
		signal: new AbortController().signal,
		onUpdate: () => {},
	} as unknown as Parameters<typeof tool.run>[1]);
	strictEqual(result.kind, "ok", `expected ok tool result, got: ${JSON.stringify(result)}`);
	return result;
}

describe("report chat flow: (a) forget confirmation and input guards", () => {
	it("omits forget on an unsaved draft so f is hidden and inert", async () => {
		await withScratchState(async ({ stateDir }) => {
			const identity: LocalIdentity = await localIdentity(stateDir, {}, { env: TEST_ENV });
			const draft = makeDraft({ title: "Unsaved draft" });
			let nowMs = 1_000;
			let cancelled = false;
			const doneOutcomes: ReportReviewDone[] = [];

			const session = openReportReviewOverlay(makeStubTui(), {
				draft,
				columns: 100,
				plan: (current) => planReport(current, { identity, transport: { kind: "file" }, stateDir }),
				edit: () => null,
				send: async () => {
					throw new Error("send must not run");
				},
				onCancel: () => {
					cancelled = true;
				},
				onDone: (outcome) => {
					doneOutcomes.push(outcome);
				},
				inputGuardMs: HOST_REPORT_REVIEW_INPUT_GUARD_MS,
				now: () => nowMs,
			});

			ok(!session.review.hints().some((hint) => hint.key === "f"), "unsaved draft must hide f hint");
			renderPlain(session);
			nowMs += HOST_REPORT_REVIEW_INPUT_GUARD_MS + 100;
			session.review.handleInput("f");

			strictEqual(session.review.step(), "review");
			const text = renderPlain(session);
			ok(!text.includes("Forget this draft?"));
			ok(!text.includes("permanently deletes"));
			strictEqual(cancelled, false);
			strictEqual(doneOutcomes.length, 0);
		});
	});

	it("requires f then d to forget, ignores Enter and f at confirm, and returns to review on Esc", async () => {
		await withScratchState(async ({ stateDir }) => {
			const identity = await localIdentity(stateDir, {}, { env: TEST_ENV });
			const draft = makeDraft({ sessionId: "sess-A", title: "Saved draft to forget" });
			saveReportDraft(stateDir, draft);
			updateOutbox(stateDir, draft.id, {
				kind: draft.kind,
				title: draft.title,
				state: "draft",
				sessionId: "sess-A",
			});
			const snap = snapshotReportDraft(stateDir, draft.id);
			ok(snap !== null);

			let prepareCalls = 0;
			let cancelled = false;
			const doneOutcomes: ReportReviewDone[] = [];

			const session = openReportReviewOverlay(makeStubTui(), {
				draft,
				columns: 100,
				plan: (current) => planReport(current, { identity, transport: { kind: "file" }, stateDir }),
				prepare: async () => {
					prepareCalls += 1;
					return true;
				},
				edit: () => null,
				forget: (current) => forgetReport(stateDir, current.id, snap),
				send: async () => {
					throw new Error("send must not run");
				},
				onCancel: () => {
					cancelled = true;
				},
				onDone: (outcome) => {
					doneOutcomes.push(outcome);
				},
			});

			ok(
				session.review.hints().some((hint) => hint.key === "f"),
				"saved draft must offer f hint",
			);

			// Step 1: f enters forget confirmation step
			session.review.handleInput("f");
			strictEqual(session.review.step(), "forget");
			const confirmView = renderPlain(session);
			ok(confirmView.includes(draft.id), "confirm step must show draft id");
			ok(confirmView.includes("permanently deletes"), "confirm step must show irreversible warning");

			// Step 2: Enter and f are inert at confirm step
			session.review.handleInput("\r");
			session.review.handleInput("f");
			strictEqual(session.review.step(), "forget");
			ok(readReportDraft(stateDir, draft.id) !== null, "Enter and f must keep draft on disk");
			strictEqual(doneOutcomes.length, 0);

			// Step 3: Esc returns to review and keeps draft
			session.review.handleInput("\x1b");
			strictEqual(session.review.step(), "review");
			strictEqual(cancelled, false);
			ok(readReportDraft(stateDir, draft.id) !== null, "Esc at confirm must keep draft");

			// Step 4: f then d deletes draft, transitions to done, and Enter completes with outcome forgotten
			session.review.handleInput("f");
			strictEqual(session.review.step(), "forget");
			session.review.handleInput("d");
			strictEqual(session.review.step(), "done");
			strictEqual(readReportDraft(stateDir, draft.id), null);

			session.review.handleInput("\r");
			strictEqual(doneOutcomes.length, 1);
			const finished = doneOutcomes[0];
			ok(finished !== undefined);
			strictEqual(finished.kind, "forgotten");
			if (finished.kind === "forgotten") {
				strictEqual(finished.id, draft.id);
			}
			const after = outboxEntry(stateDir, draft.id);
			strictEqual(after?.state, "withdrawn");
			strictEqual(after?.sessionId, "sess-A");
			strictEqual(prepareCalls, 0);
		});
	});

	it("enforces 400 ms settle, 250 ms burst, and per-step render guards with a fake clock", async () => {
		await withScratchState(async ({ stateDir }) => {
			const identity = await localIdentity(stateDir, {}, { env: TEST_ENV });
			const draft = makeDraft({ sessionId: "sess-A", title: "Guarded draft" });
			saveReportDraft(stateDir, draft);
			updateOutbox(stateDir, draft.id, {
				kind: draft.kind,
				title: draft.title,
				state: "draft",
				sessionId: "sess-A",
			});
			const snap = snapshotReportDraft(stateDir, draft.id);
			ok(snap !== null);

			let nowMs = 1_000;
			const doneOutcomes: ReportReviewDone[] = [];
			const session = openReportReviewOverlay(makeStubTui(), {
				draft,
				columns: 100,
				plan: (current) => planReport(current, { identity, transport: { kind: "file" }, stateDir }),
				edit: () => null,
				forget: (current) => forgetReport(stateDir, current.id, snap),
				send: async () => {
					throw new Error("send must not run");
				},
				onCancel: () => {},
				onDone: (outcome) => {
					doneOutcomes.push(outcome);
				},
				inputGuardMs: HOST_REPORT_REVIEW_INPUT_GUARD_MS,
				now: () => nowMs,
			});

			// Before opening frame renders: non-Esc input is dropped
			session.review.handleInput("f");
			strictEqual(session.review.step(), "review");

			// Opening frame renders at t = 1000 -> settle guard lasts until t = 1400
			renderPlain(session);

			// At t = 1399 (inside 400 ms settle guard): dropped, and burst guard extends to 1399 + 250 = 1649
			nowMs = 1_399;
			session.review.handleInput("f");
			strictEqual(session.review.step(), "review");

			// At t = 1648 (past initial 400 ms, still inside 250 ms burst extension): dropped, extends to 1648 + 250 = 1898
			nowMs = 1_648;
			session.review.handleInput("f");
			strictEqual(session.review.step(), "review");

			// At t = 1898 (guard elapsed): f enters forget step
			nowMs = 1_898;
			session.review.handleInput("f");
			strictEqual(session.review.step(), "forget");

			// Per-step render guard: before rendering forget step, d is dropped even after clock advances
			nowMs = 2_500;
			session.review.handleInput("d");
			strictEqual(session.review.step(), "forget");
			ok(readReportDraft(stateDir, draft.id) !== null);

			// After rendering forget step, d succeeds
			renderPlain(session);
			session.review.handleInput("d");
			strictEqual(session.review.step(), "done");
			strictEqual(readReportDraft(stateDir, draft.id), null);

			// Per-step render guard also applies on done before Enter closes
			session.review.handleInput("\r");
			strictEqual(doneOutcomes.length, 0);
			renderPlain(session);
			session.review.handleInput("\r");
			strictEqual(doneOutcomes[0]?.kind, "forgotten");

			// Esc bypasses the settle guard so the operator can always cancel immediately
			let cancelledDuringGuard = false;
			let escClock = 5_000;
			const escSession = openReportReviewOverlay(makeStubTui(), {
				draft: makeDraft({ title: "Cancel during guard" }),
				columns: 100,
				plan: (current) => planReport(current, { identity, transport: { kind: "file" }, stateDir }),
				edit: () => null,
				send: async () => {
					throw new Error("send must not run");
				},
				onCancel: () => {
					cancelledDuringGuard = true;
				},
				onDone: () => {},
				inputGuardMs: HOST_REPORT_REVIEW_INPUT_GUARD_MS,
				now: () => escClock,
			});
			renderPlain(escSession);
			escClock += 50;
			escSession.review.handleInput("\x1b");
			strictEqual(cancelledDuringGuard, true);
		});
	});

	it("wires host-opened forget and snapshot verification through createReportHost", async () => {
		await withScratchState(async ({ stateDir }) => {
			const notices: Array<{ level: NotificationLevel; text: string }> = [];
			const transitions = makeStubTransitions();
			let detectCalls = 0;
			let nowMs = 10_000;
			let resolveOpened: ((session: ReportReviewOverlaySession) => void) | null = null;
			const nextOpened = (): Promise<ReportReviewOverlaySession> =>
				new Promise((resolve) => {
					resolveOpened = resolve;
				});

			const host = createReportHost({
				tui: makeStubTui(),
				transitions,
				stateDir,
				cwd: stateDir,
				env: TEST_ENV,
				findGh: () => null,
				detect: async () => {
					detectCalls += 1;
					return { kind: "file" };
				},
				now: () => nowMs,
				notify: (level, text) => {
					notices.push({ level, text });
				},
				openReview: (tui, options: Omit<ReportReviewOptions, "requestRender"> & { columns: number }) => {
					const session = openReportReviewOverlay(tui, options);
					resolveOpened?.(session);
					resolveOpened = null;
					return session;
				},
			});

			// 1. Host-opened saved draft: guarded forget flow deletes draft and notifies success
			const draft1 = makeDraft({ sessionId: "sess-A", title: "Host forget draft" });
			saveReportDraft(stateDir, draft1);
			updateOutbox(stateDir, draft1.id, {
				kind: draft1.kind,
				title: draft1.title,
				state: "draft",
				sessionId: "sess-A",
			});

			const opened1Promise = nextOpened();
			host.open({ kind: "draft", draftId: draft1.id }, { hostOpened: true });
			const session1 = await opened1Promise;
			strictEqual(transitions.state, "report-review");

			renderPlain(session1);
			nowMs += 200;
			session1.review.handleInput("f");
			strictEqual(session1.review.step(), "review", "host-opened review must apply settle guard");

			nowMs += 500;
			session1.review.handleInput("f");
			strictEqual(session1.review.step(), "forget");
			renderPlain(session1);
			session1.review.handleInput("d");
			strictEqual(session1.review.step(), "done");
			renderPlain(session1);
			session1.review.handleInput("\r");

			strictEqual(transitions.state, "closed");
			strictEqual(readReportDraft(stateDir, draft1.id), null);
			strictEqual(outboxEntry(stateDir, draft1.id)?.state, "withdrawn");
			strictEqual(outboxEntry(stateDir, draft1.id)?.sessionId, "sess-A");
			ok(notices.some((n) => n.level === "success" && n.text.includes(`forgot ${draft1.id}`)));

			// 2. Concurrent modification on disk: forget refuses stale snapshot, cancel does not overwrite newer draft
			const draft2 = makeDraft({ sessionId: "sess-A", title: "Original host title" });
			saveReportDraft(stateDir, draft2);
			updateOutbox(stateDir, draft2.id, {
				kind: draft2.kind,
				title: draft2.title,
				state: "draft",
				sessionId: "sess-A",
			});

			const opened2Promise = nextOpened();
			host.open({ kind: "draft", draftId: draft2.id });
			const session2 = await opened2Promise;

			// Modify draft on disk while review is open
			saveReportDraft(stateDir, { ...draft2, title: "Updated externally on disk" });

			session2.review.handleInput("f");
			strictEqual(session2.review.step(), "forget");
			session2.review.handleInput("d");
			strictEqual(session2.review.step(), "review", "stale snapshot refusal must return to review");
			ok(renderPlain(session2).includes("draft changed since review"));
			strictEqual(readReportDraft(stateDir, draft2.id)?.title, "Updated externally on disk");

			// Esc on review must not clobber the externally updated draft
			session2.review.handleInput("\x1b");
			strictEqual(transitions.state, "closed");
			strictEqual(readReportDraft(stateDir, draft2.id)?.title, "Updated externally on disk");
			ok(notices.some((n) => n.text.includes("draft already updated on disk")));
			strictEqual(detectCalls, 0);
		});
	});
});

describe("report chat flow: (b) forgetReport", () => {
	it("deletes the draft file, marks outbox withdrawn, preserves sessionId, and leaves no lock file", async () => {
		await withScratchState(({ stateDir }) => {
			const draft = makeDraft({ sessionId: "sess-A", title: "Draft to withdraw" });
			saveReportDraft(stateDir, draft);
			updateOutbox(stateDir, draft.id, {
				kind: draft.kind,
				title: draft.title,
				state: "draft",
				sessionId: "sess-A",
			});

			const result = forgetReport(stateDir, draft.id);
			strictEqual(result.ok, true);
			strictEqual(readReportDraft(stateDir, draft.id), null);

			const entry = outboxEntry(stateDir, draft.id);
			strictEqual(entry?.state, "withdrawn");
			strictEqual(entry?.sessionId, "sess-A");
			strictEqual(existsSync(join(stateDir, "reports", "outbox.json.lock")), false);
		});
	});

	it("refuses a stale snapshot when the draft was modified on disk, leaving the modified draft intact", async () => {
		await withScratchState(({ stateDir }) => {
			const draft = makeDraft({ sessionId: "sess-A", title: "Before edit" });
			saveReportDraft(stateDir, draft);
			updateOutbox(stateDir, draft.id, {
				kind: draft.kind,
				title: draft.title,
				state: "draft",
				sessionId: "sess-A",
			});

			const snap = snapshotReportDraft(stateDir, draft.id);
			ok(snap !== null);
			strictEqual(verifyReportDraftSnapshot(stateDir, draft.id, snap).ok, true);

			saveReportDraft(stateDir, { ...draft, title: "Modified after snapshot" });
			strictEqual(verifyReportDraftSnapshot(stateDir, draft.id, snap).ok, false);

			const result = forgetReport(stateDir, draft.id, snap);
			strictEqual(result.ok, false);
			if (!result.ok) ok(result.reason.includes("draft changed since review"));
			strictEqual(readReportDraft(stateDir, draft.id)?.title, "Modified after snapshot");
			strictEqual(outboxEntry(stateDir, draft.id)?.state, "draft");
			strictEqual(existsSync(join(stateDir, "reports", "outbox.json.lock")), false);
		});
	});

	it("refuses a sending draft and leaves its outbox state as sending", async () => {
		await withScratchState(({ stateDir }) => {
			const draft = makeDraft({ sessionId: "sess-A", title: "In-flight sending draft" });
			saveReportDraft(stateDir, draft);
			updateOutbox(stateDir, draft.id, {
				kind: draft.kind,
				title: draft.title,
				state: "sending",
				sessionId: "sess-A",
			});

			const result = forgetReport(stateDir, draft.id);
			strictEqual(result.ok, false);
			if (!result.ok) ok(result.reason.includes(`pancode report send ${draft.id}`));
			strictEqual(outboxEntry(stateDir, draft.id)?.state, "sending");
			ok(readReportDraft(stateDir, draft.id) !== null);
			strictEqual(existsSync(join(stateDir, "reports", "outbox.json.lock")), false);
		});
	});
});

describe("report chat flow: (c) session-scoped review", () => {
	it("isolates sessionReportStatus to the calling session and exposes urls only for published states", async () => {
		await withScratchState(({ stateDir }) => {
			const dADraft = makeDraft({ sessionId: "sess-A", title: "Session A draft" });
			saveReportDraft(stateDir, dADraft);
			updateOutbox(stateDir, dADraft.id, {
				kind: "bug",
				title: dADraft.title,
				state: "draft",
				sessionId: "sess-A",
			});

			const dASending = makeDraft({ sessionId: "sess-A", title: "Session A sending" });
			saveReportDraft(stateDir, dASending);
			updateOutbox(stateDir, dASending.id, {
				kind: "bug",
				title: dASending.title,
				state: "sending",
				sessionId: "sess-A",
			});

			const dASent = makeDraft({ sessionId: "sess-A", title: "Session A sent" });
			updateOutbox(stateDir, dASent.id, {
				kind: "bug",
				title: dASent.title,
				state: "sent",
				sessionId: "sess-A",
				url: "https://github.com/panmorphic/pancode/issues/42",
				number: 42,
			});

			const dBDraft = makeDraft({ sessionId: "sess-B", title: "Session B draft" });
			saveReportDraft(stateDir, dBDraft);
			updateOutbox(stateDir, dBDraft.id, {
				kind: "bug",
				title: dBDraft.title,
				state: "draft",
				sessionId: "sess-B",
			});

			const dNull = makeDraft({ sessionId: null, title: "Null session draft" });
			saveReportDraft(stateDir, dNull);
			updateOutbox(stateDir, dNull.id, {
				kind: "bug",
				title: dNull.title,
				state: "draft",
			});

			const rowsA = sessionReportStatus(stateDir, "sess-A");
			deepStrictEqual(rowsA.map((row) => row.id).sort(), [dADraft.id, dASending.id, dASent.id].sort());
			strictEqual(rowsA.find((row) => row.id === dASent.id)?.number, 42);
			strictEqual(rowsA.find((row) => row.id === dASent.id)?.url, "https://github.com/panmorphic/pancode/issues/42");
			strictEqual(rowsA.find((row) => row.id === dADraft.id)?.url, null);
			strictEqual(rowsA.find((row) => row.id === dASending.id)?.url, null);
			deepStrictEqual(sessionReportStatus(stateDir, ""), []);
		});
	});

	it("refuses non-owned drafts with an identical uniform message and no cross-session state oracle", async () => {
		await withScratchState(async ({ stateDir }) => {
			const dBDraft = makeDraft({ sessionId: "sess-B", title: "Other session draft" });
			saveReportDraft(stateDir, dBDraft);
			updateOutbox(stateDir, dBDraft.id, {
				kind: "bug",
				title: dBDraft.title,
				state: "draft",
				sessionId: "sess-B",
			});

			const dBSending = makeDraft({ sessionId: "sess-B", title: "Other session sending" });
			saveReportDraft(stateDir, dBSending);
			updateOutbox(stateDir, dBSending.id, {
				kind: "bug",
				title: dBSending.title,
				state: "sending",
				sessionId: "sess-B",
			});

			const dNull = makeDraft({ sessionId: null, title: "Null session draft" });
			saveReportDraft(stateDir, dNull);
			updateOutbox(stateDir, dNull.id, {
				kind: "bug",
				title: dNull.title,
				state: "draft",
			});

			const queued: string[] = [];
			const tool = makeTool(stateDir, {
				openReview: () => (id) => {
					queued.push(id);
				},
			});

			const nonOwnedIds = [dBDraft.id, dBSending.id, dNull.id, newReportId()];
			for (const id of nonOwnedIds) {
				const res = await runToolOk(tool, { action: "review", draft_id: id });
				strictEqual(res.output, `Draft ${id} is not an unsent draft in this session.`);
				strictEqual(res.details?.queued, false);
				strictEqual(res.details?.state, undefined);
			}
			deepStrictEqual(queued, []);
		});
	});

	it("refuses same-session sending draft and queues same-session draft when attended", async () => {
		await withScratchState(async ({ stateDir }) => {
			const dASending = makeDraft({ sessionId: "sess-A", title: "Session A sending" });
			saveReportDraft(stateDir, dASending);
			updateOutbox(stateDir, dASending.id, {
				kind: "bug",
				title: dASending.title,
				state: "sending",
				sessionId: "sess-A",
			});

			const dADraft = makeDraft({ sessionId: "sess-A", title: "Session A reviewable draft" });
			saveReportDraft(stateDir, dADraft);
			updateOutbox(stateDir, dADraft.id, {
				kind: "bug",
				title: dADraft.title,
				state: "draft",
				sessionId: "sess-A",
			});

			const queued: string[] = [];
			const tool = makeTool(stateDir, {
				openReview: () => (id) => {
					queued.push(id);
				},
			});

			const sendingRes = await runToolOk(tool, { action: "review", draft_id: dASending.id });
			strictEqual(sendingRes.details?.queued, false);
			strictEqual(sendingRes.details?.state, "sending");
			ok(sendingRes.output.includes(`pancode report send ${dASending.id}`));
			deepStrictEqual(queued, []);

			const draftRes = await runToolOk(tool, { action: "review", draft_id: dADraft.id });
			strictEqual(draftRes.details?.queued, true);
			ok(draftRes.output.includes(`Queued operator review for ${dADraft.id}`));
			deepStrictEqual(queued, [dADraft.id]);
			ok(readReportDraft(stateDir, dADraft.id) !== null, "review must not delete draft");
			strictEqual(outboxEntry(stateDir, dADraft.id)?.state, "draft");
		});
	});
});

describe("report chat flow: (d) bounded status view", () => {
	it("caps rows at 15 and bytes at 3500, reports truncation, and leaks no body, secret, or other sessions", async () => {
		await withScratchState(async ({ stateDir }) => {
			// Seed 21 reports in sess-A (including drafts with secret + local path in body)
			const dADraft = makeDraft({ sessionId: "sess-A", title: "Session A active draft" });
			saveReportDraft(stateDir, dADraft);
			updateOutbox(stateDir, dADraft.id, {
				kind: "bug",
				title: dADraft.title,
				state: "draft",
				sessionId: "sess-A",
			});

			for (let i = 0; i < 20; i += 1) {
				const extra = makeDraft({
					sessionId: "sess-A",
					title: `Session A report ${i} ${"x".repeat(45)}`,
				});
				saveReportDraft(stateDir, extra);
				updateOutbox(stateDir, extra.id, {
					kind: "bug",
					title: extra.title,
					state: "withdrawn",
					sessionId: "sess-A",
				});
			}

			// Seed other session and null session reports that must not appear
			const dB = makeDraft({ sessionId: "sess-B", title: "Session B private title" });
			saveReportDraft(stateDir, dB);
			updateOutbox(stateDir, dB.id, { kind: "bug", title: dB.title, state: "draft", sessionId: "sess-B" });

			const dNull = makeDraft({ sessionId: null, title: "Null session private title" });
			saveReportDraft(stateDir, dNull);
			updateOutbox(stateDir, dNull.id, { kind: "bug", title: dNull.title, state: "draft" });

			const tool = makeTool(stateDir);
			const res = await runToolOk(tool, { action: "status" });

			const byteLength = Buffer.byteLength(res.output, "utf8");
			ok(byteLength <= 3_500, `status output exceeded 3500 bytes: ${byteLength}`);
			const reports = res.details?.reports as unknown[];
			ok(Array.isArray(reports));
			ok(reports.length > 0 && reports.length <= 15);
			strictEqual(res.details?.total, 21);
			strictEqual(res.details?.truncated, 21 - reports.length);
			ok((res.details?.truncated as number) >= 6);
			ok(res.output.includes(`... and ${21 - reports.length} older report(s) in this session`));

			// No leakage of draft body, secrets, local paths, or other sessions
			ok(!res.output.includes(SECRET_TOKEN), "status leaked secret token");
			ok(!res.output.includes(LOCAL_SECRET_PATH), "status leaked local path");
			ok(!res.output.includes("Body containing"), "status leaked draft body");
			ok(!res.output.includes("Session B"), "status leaked another session's title");
			ok(!res.output.includes("Null session"), "status leaked null-session title");
		});
	});

	it("enforces the 3500-byte budget below 15 rows on long titles and returns 0 reports for a null session", async () => {
		await withScratchState(async ({ stateDir }) => {
			for (let i = 0; i < 14; i += 1) {
				const longDraft = makeDraft({
					sessionId: "sess-long",
					title: `Long title ${i} ${"z".repeat(320)}`,
				});
				updateOutbox(stateDir, longDraft.id, {
					kind: "bug",
					title: longDraft.title,
					state: "draft",
					sessionId: "sess-long",
				});
			}

			let activeSession: string | null = "sess-long";
			const tool = makeTool(stateDir, {
				session: () => (activeSession === null ? null : { id: activeSession, cwd: stateDir }),
			});

			const longRes = await runToolOk(tool, { action: "status" });
			const bytes = Buffer.byteLength(longRes.output, "utf8");
			ok(bytes <= 3_500, `long-title status exceeded 3500 bytes: ${bytes}`);
			const shown = longRes.details?.reports as unknown[];
			ok(shown.length < 14, `expected byte cap to truncate below 14 rows, got ${shown.length}`);
			strictEqual(longRes.details?.total, 14);
			strictEqual(longRes.details?.truncated, 14 - shown.length);
			ok(longRes.output.includes("older report(s) in this session"));

			activeSession = null;
			const nullRes = await runToolOk(tool, { action: "status" });
			strictEqual(nullRes.details?.total, 0);
			strictEqual(nullRes.details?.truncated, 0);
			deepStrictEqual(nullRes.details?.reports, []);
		});
	});
});

describe("report chat flow: (e) headless and ACP boundaries", () => {
	it("refuses queueing review on headless and ACP surfaces without openReview and keeps the draft", async () => {
		await withScratchState(async ({ stateDir }) => {
			const draft = makeDraft({ sessionId: "sess-A", title: "Headless boundary draft" });
			saveReportDraft(stateDir, draft);
			updateOutbox(stateDir, draft.id, {
				kind: "bug",
				title: draft.title,
				state: "draft",
				sessionId: "sess-A",
			});

			for (const surface of ["headless", "acp"] as const) {
				const tool = makeTool(stateDir, { surface, openReview: () => null });
				const res = await runToolOk(tool, { action: "review", draft_id: draft.id });
				strictEqual(res.details?.queued, false);
				ok(res.output.includes(`pancode report send ${draft.id}`));
				ok(readReportDraft(stateDir, draft.id) !== null, `draft must remain on disk on ${surface}`);
				strictEqual(outboxEntry(stateDir, draft.id)?.state, "draft");
			}
		});
	});

	it("refuses sending an agent-origin draft over ACP via createReportTextHost with terminal guidance", async () => {
		await withScratchState(async ({ stateDir }) => {
			const draft = makeDraft({ origin: "agent", sessionId: "sess-A", title: "Agent-origin ACP draft" });
			saveReportDraft(stateDir, draft);
			updateOutbox(stateDir, draft.id, {
				kind: "bug",
				title: draft.title,
				state: "draft",
				sessionId: "sess-A",
			});

			const textHost = createReportTextHost({
				stateDir,
				cwd: () => stateDir,
				env: TEST_ENV,
				session: () => null,
				identitySettings: () => ({}),
				findGh: () => null,
				detect: async () => {
					throw new Error("detect must not run for refused agent draft");
				},
				run: async () => {
					throw new Error("subprocess must not run for refused agent draft");
				},
			});

			const reply = await textHost.send(draft.id);
			strictEqual(reply.level, "warn");
			deepStrictEqual(reply.report, { draftId: draft.id, state: "draft" });
			ok(reply.text.includes(`pancode report send ${draft.id}`));
			ok(readReportDraft(stateDir, draft.id) !== null, "refused ACP send must keep draft on disk");
			strictEqual(outboxEntry(stateDir, draft.id)?.state, "draft");
		});
	});
});
