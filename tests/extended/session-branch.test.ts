// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, notStrictEqual, ok, strictEqual } from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { DomainContext } from "../../src/core/domain-loader.js";
import type { SessionContract, SessionMeta } from "../../src/domains/session/contract.js";
import { createSessionBundle } from "../../src/domains/session/extension.js";
import {
	emptyWorkspaceSnapshot,
	type GitStatusProbeResult,
	type WorkspaceSnapshot,
} from "../../src/domains/session/workspace/index.js";
import { readSessionMeta, sessionPaths } from "../../src/engine/session.js";
import { type Component, stripTerminalSequences, type TUI } from "../../src/engine/tui.js";
import { createChatPanel } from "../../src/interactive/chat-panel.js";
import { dockTop } from "../../src/interactive/dock.js";
import type { OverlaySessionLifecycleDeps } from "../../src/interactive/overlay-session-lifecycle.js";
import { createOverlaySessionLifecycle } from "../../src/interactive/overlay-session-lifecycle.js";
import {
	type OpenCwdFallbackOverlayDeps,
	openCwdFallbackOverlay,
} from "../../src/interactive/overlays/cwd-fallback.js";
import { buildMessagePickerRows } from "../../src/interactive/overlays/message-picker.js";
import { TreeOverlayView } from "../../src/interactive/overlays/tree-selector.js";
import { createWorkspaceFacts } from "../../src/interactive/workspace-facts.js";
import type { SlashCommandContext } from "../../src/session-control/slash-command-types.js";
import { parseSlashCommand } from "../../src/session-control/slash-commands.js";
import { dispatchSlashCommand } from "../../src/session-control/slash-dispatch.js";
import { type IsolatedPancodeEnv, isolatePancodeEnv } from "../harness/scratch-env.js";

describe("/fork session isolation", () => {
	let scratch: IsolatedPancodeEnv;
	let session: SessionContract;

	beforeEach(async () => {
		scratch = await isolatePancodeEnv("pancode-branch-");
		session = createSessionBundle({ bus: { emit() {} } } as unknown as DomainContext).contract;
	});

	afterEach(async () => {
		await session.close();
		scratch.restore();
	});

	function append(id: string, parentId: string | null, kind: "user" | "assistant", payload = { text: id }) {
		session.append({ id, parentId, kind, payload });
	}

	function harness(overrides: Partial<OverlaySessionLifecycleDeps> = {}) {
		const notices: string[] = [];
		const forks: string[] = [];
		const picker: { onFork: ((parentTurnId: string) => Promise<void> | void) | null } = { onFork: null };
		let replayLeaf: string | null = null;
		const lifecycle = createOverlaySessionLifecycle({
			tui: {} as TUI,
			transitions: { state: "closed", handle: null, showPermission: () => false, close() {} },
			session,
			chat: {
				cancel() {},
				isStreaming: () => false,
				whenSettled: async () => {},
				resetForSession: (leaf) => {
					replayLeaf = leaf;
				},
				extractHandoff: async () => ({ status: "aborted", text: "" }),
			},
			chatPanel: createChatPanel(),
			resetTranscript() {},
			readStructuredEntries: () => [...session.readEntries()],
			getSlashNotice: () => (_level, text) => {
				notices.push(text);
			},
			onForkSession: (parent) => {
				forks.push(parent);
				session.fork(parent);
			},
			announceTaskMemorySeedOffer() {},
			refreshFooter() {},
			requestRender() {},
			stderr: (text) => {
				throw new Error(text);
			},
			notify() {},
			openMessagePickerOverlay: (_tui, deps) => {
				picker.onFork = deps.onFork;
				return { hide() {}, setHidden() {}, isHidden: () => false } as unknown as ReturnType<
					NonNullable<OverlaySessionLifecycleDeps["openMessagePickerOverlay"]>
				>;
			},
			...overrides,
		});
		/** `/fork [name]`, then Enter on `turnId` in the picker. */
		const fork = async (turnId: string, name?: string) => {
			lifecycle.openMessagePicker(name);
			await picker.onFork?.(turnId);
		};
		return { lifecycle, notices, forks, fork, pick: () => picker.onFork, replayLeaf: () => replayLeaf };
	}

	for (const name of [undefined, "alternate approach"]) {
		it(`forks ${name ? "with a saved name" : "without a name"} and keeps the parent transcript resumable and unchanged`, async () => {
			const parent = session.create({ cwd: scratch.dir, model: "model", connection: "connection" });
			append("u1", null, "user");
			append("a1", "u1", "assistant");
			const transcript = sessionPaths(parent).current;
			const before = readFileSync(transcript, "utf8");
			const workspaceFile = join(scratch.dir, "work.txt");
			writeFileSync(workspaceFile, "existing edits");
			const h = harness();
			const parsed = parseSlashCommand(name ? `/fork "${name}"` : "/fork");
			deepStrictEqual(parsed, name ? { kind: "fork", name } : { kind: "fork" });
			if (name) deepStrictEqual(parseSlashCommand(`/fork ${name}`), parsed);
			dispatchSlashCommand(parsed, {
				openMessagePicker: h.lifecycle.openMessagePicker,
			} as unknown as SlashCommandContext);
			await h.pick()?.("a1");
			const child = session.current();
			ok(child);
			notStrictEqual(child.id, parent.id);
			deepStrictEqual(h.forks, ["a1"]);
			strictEqual(h.replayLeaf(), "a1");
			strictEqual(child.parentSessionId, parent.id);
			strictEqual(child.parentTurnId, "a1");
			deepStrictEqual([child.cwd, child.model, child.connection], [parent.cwd, parent.model, parent.connection]);
			append("child-u", "a1", "user");
			append("child-a", "child-u", "assistant");
			await session.checkpoint();
			strictEqual(readFileSync(transcript, "utf8"), before);
			strictEqual(readFileSync(workspaceFile, "utf8"), "existing edits");
			const history = session.history();
			ok(history.some((entry) => entry.id === parent.id));
			strictEqual(history.find((entry) => entry.id === child.id)?.name, name);
			session.resume(parent.id);
			deepStrictEqual(
				session
					.readEntries()
					.filter((entry) => entry.kind === "message")
					.map((entry) => entry.turnId),
				["u1", "a1"],
			);
			session.resume(child.id);
			ok(session.readEntries().some((entry) => entry.turnId === "child-a"));
		});
	}

	it("lists one fork row per prompt, forking after that turn's last reply (bt-11 #3)", () => {
		session.create({ cwd: scratch.dir });
		append("u1", null, "user", { text: "Fix the bug" });
		append("a1", "u1", "assistant");
		session.append({ id: "r1", parentId: "a1", kind: "tool_result", payload: { text: "ok" } });
		append("a1-final", "r1", "assistant");
		append("u2", "a1-final", "user", { text: "Explain" });
		append("a2", "u2", "assistant");
		append("a2-final", "a2", "assistant");
		deepStrictEqual(
			buildMessagePickerRows(session.readEntries()).map((row) => [row.turnId, row.asked]),
			[
				["a2-final", "Explain"],
				["a1-final", "Fix the bug"],
			],
		);
	});

	it("settles the running turn into its parent before forking", async () => {
		const parent = session.create({ cwd: scratch.dir });
		append("u1", null, "user");
		append("a1", "u1", "assistant");
		append("u2", "a1", "user");
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let cancelled = false;
		let parentTranscript = "";
		const h = harness({
			chat: {
				cancel: () => {
					cancelled = true;
				},
				isStreaming: () => true,
				whenSettled: async () => {
					await gate;
					strictEqual(session.current()?.id, parent.id);
					append("partial-a", "u2", "assistant", { text: "interrupted response" });
					parentTranscript = readFileSync(sessionPaths(parent).current, "utf8");
				},
				resetForSession() {},
				extractHandoff: async () => ({ status: "aborted", text: "" }),
			},
		});
		const pending = h.fork("a1");
		ok(cancelled);
		deepStrictEqual(h.forks, []);
		strictEqual(session.current()?.id, parent.id);
		release();
		await pending;
		deepStrictEqual(h.forks, ["a1"]);
		append("child-u", "a1", "user");
		strictEqual(readFileSync(sessionPaths(parent).current, "utf8"), parentTranscript);
	});

	it("reports missing sessions and host fork failures without replacing the transcript", async () => {
		const h = harness({ onForkSession() {} });
		await h.fork("a1");
		match(h.notices.pop() ?? "", /no current session/);
		const parent = session.create({ cwd: scratch.dir });
		append("u1", null, "user");
		append("a1", "u1", "assistant");
		await h.fork("a1", "child");
		match(h.notices.pop() ?? "", /fork failed/);
		strictEqual(session.current()?.id, parent.id);
		strictEqual(h.replayLeaf(), null);
	});

	it("offers Fork here on missing session cwd and forks into the current directory (C199)", async () => {
		const goneDir = join(scratch.dir, "removed-project");
		mkdirSync(goneDir, { recursive: true });
		const original = session.create({ cwd: goneDir });
		append("t1", null, "user", { text: "hello" });
		append("t2", "t1", "assistant", { text: "hi" });
		rmSync(goneDir, { recursive: true, force: true });

		// Switch to a valid session in current cwd before resuming the missing-cwd session.
		session.create({ cwd: process.cwd() });

		let capturedOverlay: Component | null = null;
		let capturedDeps: OpenCwdFallbackOverlayDeps | null = null;
		const stubTui = {
			terminal: { columns: 100, rows: 30 },
			showOverlay: (component: Component) => {
				capturedOverlay = component;
				return { hide() {}, setHidden() {}, isHidden: () => false, focus() {}, unfocus() {}, isFocused: () => true };
			},
			requestRender() {},
		} as unknown as TUI;

		const transitions: OverlaySessionLifecycleDeps["transitions"] = {
			state: "closed",
			handle: null,
			showPermission: () => false,
			close() {
				this.state = "closed";
				this.handle = null;
			},
		};
		const h = harness({
			tui: stubTui,
			transitions,
			onForkSession: (parent, input) => {
				session.fork(parent, input);
			},
			openSessionOverlay: (_tui, deps) => {
				deps.onResume(original.id);
				deps.onClose();
				return {
					hide() {},
					setHidden() {},
					isHidden: () => false,
					focus() {},
					unfocus() {},
					isFocused: () => true,
					getBounds: () => ({ row: 0, col: 0, width: 80, height: 24 }),
				};
			},
			openCwdFallbackOverlay: (tui, deps) => {
				capturedDeps = deps;
				return openCwdFallbackOverlay(tui, deps);
			},
		});

		h.lifecycle.openResume();
		await new Promise((resolve) => setTimeout(resolve, 20));

		ok(capturedOverlay !== null, "cwd-fallback overlay should open for a missing cwd");
		ok(capturedDeps !== null, "cwd-fallback deps should be captured");
		const docked = dockTop(stubTui);
		ok(docked !== null, "cwd-fallback overlay should mount in the dock");
		const rendered = stripTerminalSequences(docked.frame.renderDockBody(88, 20).join("\n"));
		match(rendered, /Continue here/u);
		match(rendered, /Fork here/u);
		match(rendered, /Cancel/u);

		// Down moves from Continue here -> Fork here, Enter selects Fork here.
		(capturedOverlay as Component).handleInput?.("\x1b[B");
		(capturedOverlay as Component).handleInput?.("\r");

		const forked = session.current();
		ok(forked !== null);
		notStrictEqual(forked.id, original.id, "Fork here must create a new session");
		strictEqual(forked.cwd, process.cwd(), "Fork here must record the current working directory");
		strictEqual(forked.parentSessionId, original.id, "Fork here must link back to the original session");
		strictEqual(h.replayLeaf(), "t2", "Fork here must replay the forked branch up to its leaf");
		// Original session on disk must keep its original cwd untouched.
		strictEqual(readSessionMeta(original.id)?.cwd, goneDir);
	});

	it("Continue here runs the session in this terminal's directory for this process only (C2-U1)", async () => {
		const goneDir = join(scratch.dir, "removed-project");
		mkdirSync(goneDir, { recursive: true });
		const original = session.create({ cwd: goneDir });
		append("t1", null, "user");
		append("t2", "t1", "assistant");
		rmSync(goneDir, { recursive: true, force: true });
		const here = session.create({ cwd: process.cwd() });

		let continued: OpenCwdFallbackOverlayDeps | null = null;
		const footerCwds: Array<string | undefined> = [];
		const handle = {
			hide() {},
			setHidden() {},
			isHidden: () => false,
			focus() {},
			unfocus() {},
			isFocused: () => true,
			getBounds: () => ({ row: 0, col: 0, width: 80, height: 24 }),
		};
		const transitions: OverlaySessionLifecycleDeps["transitions"] = {
			state: "closed",
			handle: null,
			showPermission: () => false,
			close() {
				this.state = "closed";
				this.handle = null;
			},
		};
		const h = harness({
			transitions,
			refreshFooter: () => {
				footerCwds.push(session.current()?.workspace?.cwd);
			},
			openCwdFallbackOverlay: (_tui, deps) => {
				continued = deps;
				return handle;
			},
		});
		h.lifecycle.openResume(original.id);
		await new Promise((resolve) => setTimeout(resolve, 20));
		ok(continued !== null, "a gone directory offers the choice");
		strictEqual(session.current()?.cwd, goneDir);
		(continued as OpenCwdFallbackOverlayDeps).onContinue();

		// One directory everywhere: the one the tools run in.
		const bound = session.current();
		strictEqual(bound?.id, original.id);
		strictEqual(bound?.cwd, process.cwd());
		strictEqual(bound?.workspace?.cwd, process.cwd());
		strictEqual(footerCwds.at(-1), process.cwd(), "the footer redraws from the bound workspace");
		const tree = session.tree();
		strictEqual(tree.meta.cwd, process.cwd(), "/tree snapshot presents the bound working directory");
		const treeView = new TreeOverlayView({ session, cwd: process.cwd(), onSwitchTurn() {}, onClose() {} }, tree);
		treeView.handleInput("p");
		const filteredTree = stripTerminalSequences(treeView.render(88).join("\n"));
		match(filteredTree, /t1/u, "/tree current-cwd filter keeps the continued session's turns");
		ok(
			session.history().some((meta) => meta.id === here.id),
			"/resume lists this directory's sessions",
		);

		// A rename and a pin after Continue persist the recorded directory, never the binding.
		session.setName("continued");
		session.switchTurn("t1");
		strictEqual(session.current()?.name, "continued");
		strictEqual(session.current()?.cwd, process.cwd());
		const persisted = readSessionMeta(original.id) as SessionMeta | null;
		strictEqual(persisted?.cwd, goneDir);
		strictEqual(persisted?.cwdHash, original.cwdHash);
		strictEqual(persisted?.name, "continued");
		strictEqual(persisted?.workspace?.cwd, goneDir);

		// The binding ends with the session; the next resume asks again.
		transitions.close();
		session.resume(here.id);
		session.resume(original.id);
		strictEqual(session.current()?.cwd, goneDir);
		continued = null;
		h.lifecycle.probeBootResumeCwd();
		ok(continued !== null, "the next resume offers the choice again");
	});

	it("a boot-resumed session kept after Esc on the choice and on the picker runs here, as Continue here does", async () => {
		const goneDir = join(scratch.dir, "removed-project");
		mkdirSync(goneDir, { recursive: true });
		const original = session.create({ cwd: goneDir });
		append("t1", null, "user");
		rmSync(goneDir, { recursive: true, force: true });

		let choice: OpenCwdFallbackOverlayDeps | null = null;
		let picker: { onClose: () => void } | null = null;
		const footerCwds: Array<string | undefined> = [];
		const handle = {
			hide() {},
			setHidden() {},
			isHidden: () => false,
			focus() {},
			unfocus() {},
			isFocused: () => true,
			getBounds: () => ({ row: 0, col: 0, width: 80, height: 24 }),
		};
		const transitions: OverlaySessionLifecycleDeps["transitions"] = {
			state: "closed",
			handle: null,
			showPermission: () => false,
			close() {
				this.state = "closed";
				this.handle = null;
			},
		};
		const h = harness({
			transitions,
			refreshFooter: () => {
				footerCwds.push(session.current()?.workspace?.cwd);
			},
			openSessionOverlay: (_tui, deps) => {
				picker = deps;
				return handle;
			},
			openCwdFallbackOverlay: (_tui, deps) => {
				choice = deps;
				return handle;
			},
		});
		// `pancode -r <id>`: no prior session, so Esc on the choice reopens the picker, and Esc there keeps the session.
		h.lifecycle.probeBootResumeCwd();
		ok(choice !== null, "the gone directory offers the choice");
		(choice as OpenCwdFallbackOverlayDeps).onCancel();
		transitions.close();
		await new Promise((resolve) => setTimeout(resolve, 0));
		ok(picker !== null, "with no prior session, Esc reopens the picker");
		(picker as { onClose: () => void }).onClose();
		await new Promise((resolve) => setTimeout(resolve, 0));
		const kept = session.current();
		strictEqual(kept?.id, original.id);
		strictEqual(kept?.cwd, process.cwd());
		strictEqual(kept?.workspace?.cwd, process.cwd());
		strictEqual(footerCwds.at(-1), process.cwd(), "the footer redraws from the bound workspace");
		strictEqual(readSessionMeta(original.id)?.cwd, goneDir, "the recorded directory is untouched");
	});

	it("/resume <id> and a boot resume reach a session whose directory is gone, which no picker lists (C199)", async () => {
		const goneDir = join(scratch.dir, "removed-project");
		const liveDir = join(scratch.dir, "other-project");
		mkdirSync(goneDir, { recursive: true });
		mkdirSync(liveDir, { recursive: true });
		const elsewhere = session.create({ cwd: liveDir });
		append("e1", null, "user");
		const original = session.create({ cwd: goneDir });
		append("t1", null, "user");
		append("t2", "t1", "assistant");
		rmSync(goneDir, { recursive: true, force: true });
		const here = session.create({ cwd: process.cwd() });
		strictEqual(
			session.history().some((meta) => meta.id === original.id),
			false,
		);

		const opened: string[] = [];
		const reasons: string[] = [];
		const handle = {
			hide() {},
			setHidden() {},
			isHidden: () => false,
			focus() {},
			unfocus() {},
			isFocused: () => true,
			getBounds: () => ({ row: 0, col: 0, width: 80, height: 24 }),
		};
		const transitions: OverlaySessionLifecycleDeps["transitions"] = {
			state: "closed",
			handle: null,
			showPermission: () => false,
			close() {
				this.state = "closed";
				this.handle = null;
			},
		};
		const h = harness({
			transitions,
			openSessionOverlay: (_tui, deps) => {
				opened.push(deps.initialQuery ?? "");
				return handle;
			},
			openCwdFallbackOverlay: (_tui, deps) => {
				reasons.push(`${deps.reason}:${deps.sessionCwd}:${deps.onFork ? "fork" : "no-fork"}`);
				return handle;
			},
		});

		// Only an exact id reaches outside this directory's sessions.
		h.lifecycle.openResume(original.id.slice(0, 6));
		deepStrictEqual(opened, [original.id.slice(0, 6)]);
		strictEqual(session.current()?.id, here.id);
		transitions.close();

		h.lifecycle.openResume(original.id);
		await new Promise((resolve) => setTimeout(resolve, 20));
		strictEqual(session.current()?.id, original.id);
		deepStrictEqual(reasons, [`missing:${goneDir}:fork`]);
		strictEqual(opened.length, 1, "the exact id resumes without the picker");
		transitions.close();

		// A session whose directory still exists resumes from that directory, not from here.
		h.lifecycle.openResume(elsewhere.id);
		deepStrictEqual(opened, [original.id.slice(0, 6), elsewhere.id]);
		strictEqual(session.current()?.id, original.id);
		transitions.close();

		// `pancode -r <id>` resumes at boot; the first paint then offers the same choice.
		session.resume(here.id);
		h.lifecycle.probeBootResumeCwd();
		strictEqual(reasons.length, 1, "a session whose directory exists offers nothing");
		session.resume(original.id);
		h.lifecycle.probeBootResumeCwd();
		deepStrictEqual(reasons, [`missing:${goneDir}:fork`, `missing:${goneDir}:fork`]);
	});

	it("does not let an in-flight git probe for a gone directory clobber a newly bound directory's footer workspace", async () => {
		const goneDir = join(scratch.dir, "removed-project");
		const termDir = join(scratch.dir, "terminal-repo");
		let currentWorkspace: WorkspaceSnapshot = {
			...emptyWorkspaceSnapshot(goneDir),
			capturedAt: "2026-01-01T00:00:00.000Z",
		};
		const pending = new Map<string, Array<(git: GitStatusProbeResult) => void>>();
		const probedCwds: string[] = [];
		const facts = createWorkspaceFacts({
			cwd: termDir,
			getSessionWorkspace: () => currentWorkspace,
			probeWorkspace: async (cwd) => emptyWorkspaceSnapshot(cwd),
			probeGitStatus: (cwd) => {
				probedCwds.push(cwd);
				return new Promise<GitStatusProbeResult>((resolve) => {
					const list = pending.get(cwd) ?? [];
					list.push(resolve);
					pending.set(cwd, list);
				});
			},
		});

		// Footer refresh right after resuming the removed-directory session starts a git probe for goneDir.
		const goneProbe = facts.refreshLiveWorkspaceGit(true);
		deepStrictEqual(probedCwds, [goneDir]);

		// Continue here binds the terminal repository while the goneDir probe is still in flight.
		currentWorkspace = {
			...emptyWorkspaceSnapshot(termDir),
			capturedAt: "2026-01-01T00:00:01.000Z",
			isGit: true,
			branch: "main",
			dirty: false,
		};
		const immediate = facts.getLiveWorkspaceSnapshot();
		strictEqual(immediate.cwd, termDir);
		strictEqual(immediate.branch, "main");
		deepStrictEqual(probedCwds, [goneDir, termDir], "switching directories must probe the newly bound directory");

		// The stale goneDir probe settles late with no repository; it must not overwrite termDir's git state.
		pending.get(goneDir)?.shift()?.({ isGit: false, branch: null, dirty: false, remoteUrl: null });
		await goneProbe;
		const afterStale = facts.getLiveWorkspaceSnapshot();
		strictEqual(afterStale.cwd, termDir);
		strictEqual(afterStale.isGit, true);
		strictEqual(afterStale.branch, "main");

		// The bound directory's own probe joins same-directory callers and updates the live snapshot normally.
		const termProbe = facts.refreshLiveWorkspaceGit(true);
		deepStrictEqual(probedCwds, [goneDir, termDir], "same-directory refresh joins the in-flight probe");
		pending.get(termDir)?.shift()?.({ isGit: true, branch: "main", dirty: true, remoteUrl: null });
		await termProbe;
		const afterFresh = facts.getLiveWorkspaceSnapshot();
		strictEqual(afterFresh.cwd, termDir);
		strictEqual(afterFresh.isGit, true);
		strictEqual(afterFresh.branch, "main");
		strictEqual(afterFresh.dirty, true);
	});
});
