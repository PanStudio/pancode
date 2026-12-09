// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { afterEach, it } from "node:test";
import { DEFAULT_SETTINGS, nextOutputStyle } from "../../src/core/defaults.js";
import { presentationTier, setPresentationTier } from "../../src/core/presentation-tier.js";
import type { FleetRunPreview } from "../../src/domains/dispatch/fleet-run-preview.js";
import type { SessionContract, SessionMeta } from "../../src/domains/session/index.js";
import { CURRENT_SESSION_FORMAT_VERSION } from "../../src/engine/session.js";
import type { ProcessTerminal } from "../../src/engine/tui.js";
import {
	ApplicationInputTuiAltScreen,
	type Component,
	getKeybindings,
	Input,
	ScrollView,
	SelectList,
	setKeybindings,
	stripTerminalSequences,
	type Terminal,
	Text,
	VStack,
	visibleWidth,
} from "../../src/engine/tui.js";
import { createCommandClipboard, extractApprovalCommand } from "../../src/interactive/command-clipboard.js";
import { dockBodyRows, dockTop } from "../../src/interactive/dock.js";
import { createEditorSubmitController } from "../../src/interactive/editor-submit.js";
import { buildFooterDashboard } from "../../src/interactive/footer/dashboard.js";
import { createInteractiveInputRuntime } from "../../src/interactive/interactive-input-runtime.js";
import { dispatchInteractiveAction } from "../../src/interactive/interactive-key-actions.js";
import { createKeybindingManager } from "../../src/interactive/keybinding-manager.js";
import { createOverlayAskUserLifecycle } from "../../src/interactive/overlay-ask-user-lifecycle.js";
import { DEFAULT_SELECT_THEME, FocusBox, showPancodeOverlayFrame } from "../../src/interactive/overlay-frame.js";
import type { OverlayState } from "../../src/interactive/overlay-key-routing.js";
import { openAskUserOverlay } from "../../src/interactive/overlays/ask-user.js";
import { openExtensionViewPanel } from "../../src/interactive/overlays/extension-view-panel.js";
import { openFleetRunApprovalOverlay } from "../../src/interactive/overlays/fleet-run-approval.js";
import { openHelpOverlay } from "../../src/interactive/overlays/help-reference.js";
import { openHubReviewOverlay } from "../../src/interactive/overlays/hub-review.js";
import { openInteropOverlay } from "../../src/interactive/overlays/interop.js";
import { ListOverlayView } from "../../src/interactive/overlays/list-overlay.js";
import { ModelOverlayView } from "../../src/interactive/overlays/model-selector.js";
import { openSessionOverlay } from "../../src/interactive/overlays/session-selector.js";
import { SettingsCenter } from "../../src/interactive/overlays/settings.js";
import { PancodeEditor } from "../../src/interactive/pancode-editor.js";
import { permissionCopyKeyLabel } from "../../src/interactive/permission-hint.js";
import { createPermissionOverlayBody } from "../../src/interactive/permission-overlay.js";
import { createProcessTerminalLease } from "../../src/interactive/terminal-lease.js";
import { ViewOverlayView } from "../../src/interactive/view/view-overlay.js";
import { createAskUserToolPolicy } from "../../src/session-control/chat-loop/messages.js";
import type { SlashCommandContext } from "../../src/session-control/slash-command-types.js";
import { createAskUserTool } from "../../src/tools/ask-user.js";
import { hubApplyFixture, hubPlanFixture } from "../harness/hub-plan-fixture.js";
import { isolatePancodeEnvForTest } from "../harness/scratch-env.js";

class KeyboardTerminal implements Terminal {
	columns = 100;
	rows = 32;
	kittyProtocolActive = false;
	output = "";
	private deliver: (data: string) => void = () => {};
	start(input: (data: string) => void): void {
		this.deliver = input;
	}
	send(...keys: string[]): void {
		for (const key of keys) this.deliver(key);
	}
	stop(): void {}
	async drainInput(): Promise<void> {}
	write(data: string): void {
		this.output += data;
	}
	moveBy(): void {}
	hideCursor(): void {}
	showCursor(): void {}
	clearLine(): void {}
	clearFromCursor(): void {}
	clearScreen(): void {}
	setTitle(): void {}
	setProgress(): void {}
	setProgramStatus(): void {}
}
const ctrlC = "\x03";
const ctrlG = "\x07";
const esc = "\x1b";
const enter = "\r";
const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const noop = () => {};
function fixture(overrides: Record<string, string | string[]> = {}) {
	const previousKeys = getKeybindings();
	const settings = structuredClone(DEFAULT_SETTINGS);
	settings.interface.keybindings = overrides;
	const keys = createKeybindingManager(settings, {});
	cleanups.push(() => setKeybindings(previousKeys));
	const terminal = new KeyboardTerminal();
	const tui = new ApplicationInputTuiAltScreen(terminal);
	const active = {
		streaming: true,
		queued: false,
		parked: false,
		inspectable: false,
		inspecting: false,
		terms: false,
		detail: false,
		armed: false,
		canConfirmSession: false,
		settling: false,
	};
	const editor = new PancodeEditor(tui, {});
	let state: OverlayState = "closed";
	let handle: ReturnType<typeof tui.showOverlay> | null = null;
	const counts = {
		hub: 0,
		cancel: 0,
		submit: 0,
		status: 0,
		allow: 0,
		allowSession: 0,
		stop: 0,
		dismiss: 0,
		shutdown: 0,
		runCancel: 0,
		steer: 0,
		output: 0,
		agents: 0,
		tasks: 0,
		sidebar: 0,
	};
	const count =
		(action: keyof typeof counts, by = 1) =>
		() => {
			counts[action] += by;
		};
	const previousTier = presentationTier();
	cleanups.push(() => setPresentationTier(previousTier));
	editor.onSubmit = count("submit");
	const close = () => {
		handle?.hide();
		handle = null;
		state = "closed";
		tui.setFocus(editor);
	};
	const open = (next: OverlayState, component: Component = new Text("owned", 0, 0)) => {
		state = next;
		handle = showPancodeOverlayFrame(tui, component, { title: next, markerId: "keyboard-test" });
	};
	const openHub = () => {
		counts.hub++;
		const list = new ListOverlayView(
			{
				title: "Hub",
				items: [
					{ id: "a", label: "alpha" },
					{ id: "b", label: "beta" },
				],
				filterable: true,
				explicitSearch: true,
				onClose: close,
			},
			() => tui.requestRender(),
		);
		open("skills-hub", list);
	};
	const controller = createInteractiveInputRuntime({
		tui,
		keybindings: keys,
		dispatchAction: dispatchInteractiveAction,
		actions: {
			canExit: () => !active.streaming && !active.queued && editor.getText().length === 0,
			cycleOutputStyle: () => {
				counts.output++;
				setPresentationTier(nextOutputStyle(presentationTier()));
			},
			availableThinkingLevels: () => ["off"],
			onCycleThinking: noop,
			cycleScopedModelForward: noop,
			cycleScopedModelBackward: noop,
			backgroundActiveDispatch: noop,
			openQueueNavigator: noop,
			selectPanel: (panel) => {
				if (panel === "agents" || panel === "tasks") counts[panel]++;
				return true;
			},
			toggleSidebar: () => {
				counts.sidebar++;
				return true;
			},
		},
		overlay: {
			getState: () => state,
			closeOverlay: close,
			cancelPermission: close,
			retryPendingPermission: () => {
				if (state !== "closed" || !active.parked) return false;
				active.parked = false;
				open("permission-confirm");
				return true;
			},
			confirmPermission: count("allow"),
			canConfirmPermissionForSession: () => active.canConfirmSession,
			confirmPermissionForSession: count("allowSession"),
			isPermissionSettling: () => active.settling,
			stopTurnFromPermission: count("stop"),
			canInspectMutation: () => active.inspectable,
			isInspectingMutation: () => active.inspecting,
			toggleMutationInspection: () => {
				active.inspecting = !active.inspecting;
			},
			scrollMutationInspection: noop,
			togglePermissionTerms: () => {
				active.terms = !active.terms;
			},
			isShowingPermissionTerms: () => active.terms,
			scrollPermissionCard: () => false,
			cancelAskUser: close,
			toggleFooterDashboardState: count("status"),
			toggleDispatchBoardOverlay: noop,
			openModelOverlayState: noop,
			openSkillsHubState: openHub,
			openTreeOverlayState: noop,
			openTasksOverlayState: noop,
			openDecisionsOverlayState: noop,
		},
		refreshFooter: noop,
		dispatchBoard: {
			selectPrevious: noop,
			selectNext: noop,
			toggleDetail: () => {
				active.detail = !active.detail;
			},
			detailExpanded: () => active.detail,
			cancelArmed: () => active.armed,
			armCancel: (on: boolean) => {
				active.armed = on;
			},
		},
		steerSelectedDispatch: count("steer"),
		cancelSelectedDispatch: count("runCancel"),
		cancelActiveEditorBash: () => false,
		isStreaming: () => active.streaming,
		hasQueuedMessages: () => active.queued,
		cancelActiveRun: count("cancel"),
		editor,
		editorSubmit: {
			openExternalEditorForInput: noop,
			interruptFromEditor: noop,
			restoreQueuedFollowUpsToEditor: noop,
		},
		requestRender: () => tui.requestRender(),
		notifications: {
			list: () => [{ id: "a" }, { id: "b" }],
			dismiss: count("dismiss"),
			dismissAll: count("dismiss", 100),
		},
		shutdown: {
			stopTickers: noop,
			disposeInteractiveTickers: noop,
			disposeBeforeStatus: noop,
			disposeProjectionPrimary: noop,
			disposeStatus: noop,
			disposeProjectionRemaining: noop,
			disposeOverlay: close,
			stopAgentProgress: noop,
			disposeChat: noop,
			disposeSubscriptions: noop,
		},
		stopUi: () => tui.stop(),
		cancelParkedCalls: noop,
		onShutdown: async () => {
			counts.shutdown++;
		},
		registerInputListener: (listener) => {
			tui.setApplicationInputPolicy(listener);
		},
		registerTerminalTeardown: noop,
		signals: { takeInterruptOwnership: () => noop, on: noop, off: noop },
	});
	const root = new VStack();
	root.addChild(new ScrollView(new Text("alpha one\nalpha two\nalpha three", 0, 0), { primary: true, follow: "end" }), {
		grow: 1,
	});
	root.addChild(editor);
	tui.addChild(root);
	tui.setFocus(editor);
	tui.start();
	tui.renderNow();
	cleanups.push(() => controller.shutdown());
	const routingFacts = () => ({
		...counts,
		...active,
		state,
		draft: editor.getText(),
		searchFocused: tui.isSearchFocused,
	});
	type RoutingFacts = ReturnType<typeof routingFacts>;
	const expectAfter = (keys: string | string[], expected: Partial<RoutingFacts>, why?: string) => {
		terminal.send(...(typeof keys === "string" ? [keys] : keys));
		const facts = routingFacts();
		for (const key of Object.keys(expected) as Array<keyof RoutingFacts>)
			assert.equal(facts[key], expected[key], `${why ?? JSON.stringify(keys)}: ${key}`);
	};
	return {
		terminal,
		tui,
		editor,
		keys,
		counts,
		controller,
		expectAfter,
		open,
		close,
		active,
		state: () => state,
		mount(next: OverlayState, factory: () => ReturnType<typeof tui.showOverlay>) {
			state = next;
			handle = factory();
			return handle;
		},
	};
}
it("routes press/repeat/release before viewport and keeps literal paste inert", () => {
	const f = fixture();
	f.expectAfter("\x1b[108;3u", { state: "skills-hub" });
	f.expectAfter(["\x1b[108;3:2u", "\x1b[108;3:3u"], { hub: 1, state: "skills-hub" });
	f.expectAfter("\x1b[108;3u", { state: "closed" });
	f.expectAfter("\x1b[200~/model\n\x1b[201~", { submit: 0, draft: "/model\n" });
	f.expectAfter(enter, { submit: 1 });
});
it("empty-composer Down, Right and Left open Agents, Tasks and the side rail on the first press only", () => {
	const f = fixture();
	f.expectAfter("\x1b[B", { agents: 1, tasks: 0, sidebar: 0 });
	f.expectAfter("\x1b[C", { agents: 1, tasks: 1, sidebar: 0 });
	f.expectAfter("\x1b[D", { agents: 1, tasks: 1, sidebar: 1 });
	f.expectAfter(["\x1b[1;1:2B", "\x1b[1;1:2C", "\x1b[1;1:2D"], { agents: 1, tasks: 1, sidebar: 1 }, "auto-repeat");
	f.terminal.send("x");
	f.expectAfter(["\x1b[B", "\x1b[C", "\x1b[D"], { agents: 1, tasks: 1, sidebar: 1, draft: "x" }, "a draft");
});
it("Ctrl+X clears the whole draft in one press and undo brings it back (TUI-5)", () => {
	const f = fixture();
	f.terminal.send("first line", "\x1b[200~pasted\nsecond\x1b[201~");
	const draft = f.editor.getText();
	f.expectAfter("\x18", { draft: "", cancel: 0 }, "clearing the draft leaves the run alone");
	f.expectAfter("\x1f", { draft: draft });
});
it("keeps search focused ahead of globals and Ctrl+C leaves the active run alive", () => {
	const f = fixture();
	f.editor.setText("draft");
	f.expectAfter("\x12", { searchFocused: true });
	f.expectAfter(["\x1bu", "\x1bl", "\x11"], { status: 0, hub: 0, draft: "draft" });
	f.expectAfter(["alpha", enter, "\x1b[A", ctrlC], { searchFocused: false, cancel: 0 });
	f.open("permission-confirm");
	f.expectAfter("\x12", { searchFocused: false });
	f.expectAfter("\x1b[200~s\nv\n\x03\x1b[201~", { allow: 0, cancel: 0, draft: "drafts\nv\n" });
	f.editor.setText("");
	for (const key of "make it shorter?") f.terminal.send(key);
	assert.equal(f.editor.getText(), "make it shorter?");
	assert.equal(f.state(), "permission-confirm");
	for (const key of ["\x1b[120;3:2u", "\x1b[120;3:3u", "\x1b[13;1:2u", "\x1b[27;1:2u"]) f.terminal.send(key);
	assert.equal(f.counts.stop, 0);
	assert.equal(f.counts.allow, 0);
	assert.equal(f.state(), "permission-confirm");
	f.expectAfter("\x1bx", { stop: 1 });
});
it("nonempty permission opens in steer, rebound submit sends steer without approving, and Esc returns Enter to allow", () => {
	const f = fixture({ "tui.input.submit": "ctrl+u", "tui.editor.deleteToLineStart": "ctrl+x" });
	f.editor.setText("draft");
	f.active.parked = true;
	f.expectAfter(enter, { state: "permission-confirm", submit: 0, draft: "draft" });
	// Card opened with text in the composer, so focus starts in the steer: Enter allows nothing and rebound Ctrl+U sends the steer without allowing.
	f.expectAfter(enter, { allow: 0 });
	f.expectAfter("\x15", { allow: 0, submit: 1 });
	// A second Enter on the emptied steer stays in steer focus and still allows nothing until Esc returns to the card.
	f.expectAfter(enter, { allow: 0 });
	// Typing stays in steer; Esc returns focus to the card keeping text, and from there Enter allows.
	f.expectAfter(["k", esc], { allow: 0, draft: "k" });
	f.expectAfter(enter, { allow: 1 });
});
it("offers permission-local stop, inspection and terms through the portable menu", () => {
	const f = fixture();
	f.active.inspectable = true;
	f.open("permission-confirm");
	const menu = (key: string) => {
		f.terminal.send(ctrlG, key);
	};
	menu("t");
	assert.equal(f.active.terms, true);
	menu("v");
	assert.equal(f.active.inspecting, true);
	menu("t");
	assert.equal(f.active.terms, true, "terms stay inert while inspecting");
	f.terminal.send(ctrlG);
	menu("v");
	assert.equal(f.active.inspecting, false);
	menu("x");
	assert.equal(f.counts.stop, 1);
	assert.equal(f.counts.dismiss, 0);
	assert.equal(f.counts.allow, 0);
	assert.equal(f.counts.submit, 0);
	f.expectAfter("xvt", { draft: "xvt" }, "unprefixed letters still edit the composer");
});
it("leader toggles its owner, survives delay/unknown suffix, and Ctrl+C closes only the menu", async () => {
	const f = fixture();
	f.editor.setText("unchanged");
	f.terminal.send(ctrlG, "?");
	await new Promise((resolve) => setTimeout(resolve, 1700));
	f.tui.renderNow();
	assert.match(f.terminal.output, /No action for this key/u);
	assert.equal(f.editor.getText(), "unchanged");
	f.expectAfter("l", { state: "skills-hub" });
	f.expectAfter([ctrlG, "l"], { state: "closed" });
	f.expectAfter([ctrlG, ctrlC], { cancel: 0 });
	f.expectAfter(ctrlC, { cancel: 1 });
});
it("Alt+O cycles the tier from the plan review card and the card redraws at the new tier (FX-13)", () => {
	const f = fixture();
	setPresentationTier("standard");
	const preview = {
		name: "review",
		planHash: "abc",
		plan: { hash: "def" },
		waves: [
			{
				index: 0,
				steps: [
					{
						kind: "agent",
						stepId: "review",
						agentId: "scout",
						scope: "readonly",
						writes: [],
						route: { connectionId: "blade", wireModelId: "dynamo/qwopus", hostId: "local" },
					},
				],
			},
		],
		budget: { playbookUsd: null, ceilingUsd: 2, currentUsd: 0 },
	} as unknown as FleetRunPreview;
	let cancelled = 0;
	const card = f.mount("fleet-run-approval", () =>
		openFleetRunApprovalOverlay(f.tui, {
			subject: { ok: true, preview },
			columns: 100,
			onAccept: noop,
			onCancel: () => {
				cancelled++;
			},
		}),
	);
	cleanups.push(() => card.hide());
	const frame = () => {
		const from = f.terminal.output.length;
		f.tui.renderNow();
		return stripTerminalSequences(f.terminal.output.slice(from));
	};
	const standard = frame();
	assert.match(standard, /blade · dynamo\/qwopus/u, "no tier approves an unseen route");
	assert.doesNotMatch(standard, /host local/u, "standard keeps the step facts off the card");
	const order = ["standard"];
	for (let press = 0; press < 3; press++) {
		f.terminal.send("\x1bo");
		order.push(presentationTier());
		if (presentationTier() === "detailed") assert.match(frame(), /host local/u, "the held card redraws");
	}
	assert.equal(f.counts.output, 3);
	assert.deepEqual(new Set(order), new Set(["compact", "standard", "detailed"]));
	assert.equal(f.state(), "fleet-run-approval");
	assert.equal(cancelled, 0);
	f.expectAfter([ctrlG, "o"], { output: 4 }, "Ctrl+G O reaches the tier from the card");
});
it("Alt+O and Ctrl+G O reach the tier from every surface family and leave the surface open (FX-13)", async () => {
	const f = fixture();
	const surface = (family: string, state: OverlayState, show = () => f.open(state)) => ({
		family,
		state,
		open: () => {
			show();
			return noop;
		},
	});
	const rows = [
		surface("approval card", "permission-confirm"),
		{
			family: "interview",
			state: "ask-user",
			open: () => {
				const interview = openAskUserOverlay(f.tui, { onCancel: f.close });
				f.mount("ask-user", () => interview);
				const answered = interview.ask([{ question: "First", options: [{ label: "Choose" }] }]);
				return async () => {
					interview.cancel();
					await answered;
				};
			},
		},
		surface("side question", "side-question"),
		surface("picker", "skills-hub", () => f.terminal.send("\x1bl")),
		surface("Fleet Runs board", "dispatch-board"),
		surface("/usage", "usage"),
		// The in-TUI fleet band under the composer never takes the keyboard: the composer keeps it, so the key routes as from the composer.
		{ family: "dock under the composer", state: "closed", open: () => noop },
	];
	f.editor.setText("draft");
	for (const row of rows) {
		const teardown = row.open();
		assert.equal(f.state(), row.state, row.family);
		const before = f.counts.output;
		const tier = presentationTier();
		f.expectAfter("\x1bo", { output: before + 1 }, `${row.family}: Alt+O cycles the tier`);
		assert.equal(presentationTier(), nextOutputStyle(tier), row.family);
		f.expectAfter([ctrlG, "o"], { output: before + 2 }, `${row.family}: Ctrl+G O cycles the tier`);
		assert.equal(f.state(), row.state, `${row.family} stays open`);
		assert.equal(f.editor.getText(), "draft", `${row.family}: the draft is untouched`);
		assert.equal(f.counts.allow + f.counts.stop + f.counts.submit + f.counts.runCancel, 0, row.family);
		await teardown();
		if (f.state() !== "closed") f.close();
	}
	// Transcript search is a focused owner too.
	f.expectAfter("\x12", { searchFocused: true });
	f.expectAfter("\x1bo", { output: rows.length * 2 + 1, searchFocused: true }, "search: Alt+O cycles the tier");
});
it("permits printable editing repeats and live reload cancels a pending menu", () => {
	const f = fixture();
	f.expectAfter(["\x1b[97u", "\x1b[97;1:2u"], { draft: "aa" });
	const input = new Input();
	const box = new FocusBox(input);
	f.open("auth", box);
	f.terminal.send("\x1b[98u", "\x1b[98;1:2u");
	assert.equal(input.getValue(), "bb");
	f.close();
	f.terminal.send(ctrlG);
	f.keys.reload({ "pancode.hub.toggle": "alt+p" });
	f.expectAfter("l", { draft: "aal" });
	f.expectAfter("\x1bl", { state: "closed" });
	f.expectAfter("\x1bp", { state: "skills-hub" });
});
it("reports genuine effective collisions, disables direct and leader routes, and dismisses one notice per call", () => {
	const f = fixture({
		"pancode.hub.toggle": [],
		"pancode.model.select": "alt+l",
		"tui.input.tab": "ctrl+i",
		toString: "alt+y",
	});
	assert.equal(f.keys.matches("\x1bl", "pancode.hub.toggle"), false);
	assert.equal(
		f.keys.leaderTargets().some((entry) => entry.id === "pancode.hub.toggle"),
		false,
	);
	assert.equal(f.keys.invalidCount(), 1);
	assert.equal(
		f.keys.getConflicts().some((entry) => entry.key === "enter"),
		false,
	);
	f.keys.reload({ "pancode.model.select": "alt+l" });
	assert.ok(f.keys.getConflicts().some((entry) => entry.key === "alt+l"));
	f.controller.dismissNotifications();
	f.controller.dismissNotifications();
	assert.equal(f.counts.dismiss, 2);
});

const plain = (component: Component | null, width = 100) =>
	component?.render(width).map(stripTerminalSequences).join("\n") ?? "";
/**
 * What the composer draws. A modal surface docks in the composer's slot and its
 * engine overlay paints no rows, so the focused component renders nothing and
 * the surface is read where the operator sees it.
 */
const composerText = (editor: Component, width = 100) => plain(editor, width);
it("edits search at Home/End and changes the visible match index in both directions", () => {
	const f = fixture();
	f.editor.setText("composer survives");
	f.terminal.send("\x12", "alpha");
	f.tui.renderNow();
	const search = () => plain(f.tui.getFocusedComponent());
	assert.match(search(), /[123]\/3/);
	const first = search().match(/([123])\/3/)?.[1];
	f.terminal.send(enter);
	f.tui.renderNow();
	assert.notEqual(search().match(/([123])\/3/)?.[1], first);
	f.terminal.send("\x1b[A");
	f.tui.renderNow();
	assert.equal(search().match(/([123])\/3/)?.[1], first);
	f.terminal.send("\x1b[H", "x");
	f.tui.renderNow();
	assert.match(search(), /xalpha/);
	assert.match(search(), /No matches/);
	f.terminal.send("\x7f", "\x1b[F", "z");
	f.tui.renderNow();
	assert.match(search(), /alphaz/);
	f.expectAfter(["\x7f", ctrlC], { draft: "composer survives" });
});
it("keeps model filter Escape local and edits actual settings and View filters", () => {
	const f = fixture();
	const model = new ModelOverlayView(
		[],
		{ totalModels: 0, connections: 0, localModels: 0, cloudModels: 0, activeRef: "" },
		noop,
		undefined,
		f.close,
	);
	f.open("model", model);
	f.terminal.send("\x1b[97u", "\x1b[98;1:2u");
	assert.equal(model.keyboardScope, "edit");
	f.expectAfter(esc, { state: "model" });
	assert.equal(model.keyboardScope, "browse");
	f.expectAfter(esc, { state: "closed" });
	const settings = new SettingsCenter([], {
		getBodyHeight: () => 20,
		prepareChange: () => null,
		onApply: noop,
		onCancel: f.close,
	});
	f.open("settings", settings);
	f.terminal.send("/", "\x1b[200~alpha beta\x1b[201~", "\x1bb", "X");
	assert.match(plain(settings), /alpha Xbeta/);
	f.expectAfter(esc, { state: "settings" });
	assert.doesNotMatch(plain(settings), /alpha Xbeta/);
	f.close();
	const view = new ViewOverlayView({ providers: [], getBodyHeight: () => 20, onClose: f.close, initialFilter: "alpha" });
	f.open("view", view);
	f.terminal.send("\x1b[F", "\x1b[98u");
	assert.match(plain(view), /> alphab/);
	f.terminal.send(ctrlG, "z");
	assert.match(plain(view), /> alpha/);
	assert.doesNotMatch(plain(view), /> alphab/);
});
it("keeps interview word editing on its answer and Escape on the local question", async () => {
	const f = fixture();
	const interview = openAskUserOverlay(f.tui, { onCancel: f.close });
	f.mount("ask-user", () => interview);
	const result = interview.ask([
		{ question: "First", options: [{ label: "Choose" }, { label: "Other" }] },
		{ question: "Second" },
	]);
	f.terminal.send("t", "\x1b[200~alpha beta\x1b[201~", "\x1bb", "X");
	assert.match(composerText(f.editor), /alpha Xbeta/);
	assert.doesNotMatch(composerText(f.editor), /Alt\+Left/);
	f.expectAfter(esc, { state: "ask-user" });
	assert.doesNotMatch(composerText(f.editor), /alpha Xbeta/);
	interview.cancel();
	await result;
});
it("hands an answered interview back to the composer without waiting for the model and keeps follow-up history", async (t) => {
	await isolatePancodeEnvForTest(t);
	let now = 0;
	t.mock.method(performance, "now", () => now);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const advance = (ms: number) => {
		now += ms;
		t.mock.timers.tick(ms);
	};
	const terminal = new KeyboardTerminal();
	const tui = new ApplicationInputTuiAltScreen(terminal);
	const editor = new PancodeEditor(tui, {});
	tui.addChild(editor);
	tui.setFocus(editor);
	tui.start();
	let state: OverlayState = "closed";
	let handle: ReturnType<typeof openAskUserOverlay> | null = null;
	const interview = createOverlayAskUserLifecycle({
		tui,
		getOverlayState: () => state,
		setOverlayState: (next) => {
			state = next;
		},
		getOverlayHandle: () => handle,
		setOverlayHandle: (next) => {
			handle = next;
		},
		renderContextIsland: noop,
		renderTaskIsland: noop,
		requestRender: () => tui.requestRender(),
	});
	t.after(() => {
		interview.dispose();
		tui.stop();
	});
	const tool = createAskUserTool({ askUser: interview.handler });
	const askUserPolicy = createAskUserToolPolicy([tool]);
	assert.ok(askUserPolicy);
	const ask = (question: string, label: string) =>
		tool.run(
			{ questions: [{ question, options: [{ label }, { label: "Skip" }] }] },
			{ turnId: "interview", toolCallId: question, askUserPolicy },
		);
	const submit = () => {
		advance(500);
		terminal.send(enter);
	};

	const first = ask("Shape?", "Circle");
	await nextTurn();
	const frame = dockTop(tui);
	assert.ok(frame);
	submit();
	assert.equal((await first).kind, "ok");
	advance(90);
	assert.equal(dockTop(tui), frame, "no transcript flash before the rapid follow-up");
	const second = ask("Color?", "Blue");
	await nextTurn();
	advance(100);
	assert.equal(dockTop(tui), frame, "the original dismissal must not take round 2 off screen");
	assert.match(composerText(editor), /Color\?/u);
	submit();
	assert.equal((await second).kind, "ok");

	let releaseResponse: () => void = noop;
	const heldResponse = new Promise<void>((resolve) => {
		releaseResponse = resolve;
	});
	const third = heldResponse.then(() => ask("Border?", "Thin"));
	advance(250);
	assert.ok(!dockTop(tui), "final Enter releases the transcript while the response is still held");
	terminal.send("x");
	assert.equal(editor.getText(), "x", "the composer owns input again");
	releaseResponse();
	await nextTurn();
	assert.match(composerText(editor), /Round 3/u);
	advance(500);
	terminal.send("a");
	const history = composerText(editor);
	assert.match(history, /Circle/u);
	assert.match(history, /Blue/u);
	terminal.send(enter);
	assert.equal((await third).kind, "ok");
	assert.deepEqual(
		askUserPolicy.rounds.map((round) => round.answers.map((answer) => answer.answer)),
		[["Circle"], ["Blue"], ["Thin"]],
	);
});
it("honors resume selection overrides and refreshes help while it remains open", () => {
	const f = fixture({ "tui.select.down": "ctrl+n", "tui.select.confirm": "ctrl+y" });
	const sessions: SessionMeta[] = ["first", "second"].map((id) => ({
		id,
		cwd: "/fixture",
		cwdHash: "fixture",
		createdAt: "2026-09-10T00:00:00Z",
		endedAt: null,
		model: "fixture",
		connection: "fixture",
		pancodeVersion: "0.4.7",
		piMonoVersion: "0.85.1",
		platform: "linux",
		nodeVersion: process.version,
		sessionFormatVersion: CURRENT_SESSION_FORMAT_VERSION,
	}));
	let resumed = "";
	f.mount("resume", () =>
		openSessionOverlay(f.tui, {
			session: { history: () => sessions } as unknown as SessionContract,
			onResume: (id) => {
				resumed = id;
			},
			onClose: f.close,
		}),
	);
	f.terminal.send("\x0e", "\x19");
	assert.equal(resumed, "second");
	f.mount("help", () => openHelpOverlay(f.tui, f.keys, f.close, "Hub (composer)"));
	assert.match(composerText(f.editor, 120), /Alt\+L/);
	f.keys.reload({ "pancode.hub.toggle": "alt+p" });
	assert.equal(f.state(), "help");
	assert.match(composerText(f.editor, 120), /Alt\+P/);
	assert.doesNotMatch(composerText(f.editor, 120), /Alt\+L/);
});
it("Help is a pick list: after an arrow, a typed j goes to the filter, not the selection (E-13)", () => {
	const f = fixture();
	f.mount("help", () => openHelpOverlay(f.tui, f.keys, f.close));
	f.terminal.send("\x1b[B", "j");
	assert.match(composerText(f.editor, 120), /> j/);
});
it("WTF-P F11: /help <plugin> lists the plugin's prompts beside its extension commands, a takeover once", () => {
	const f = fixture();
	const takeover = {
		origin: "extension" as const,
		invocation: "desk:progress",
		extensionId: "desk",
		scope: "user" as const,
		description: "Progress, computed locally.",
		generation: 1,
		available: true,
		replaces: "prompt" as const,
	};
	f.mount("help", () =>
		openHelpOverlay(f.tui, f.keys, f.close, "desk", [takeover], undefined, undefined, [
			{ name: "desk:progress", description: "Progress prompt", source: "plugin desk" },
			{ name: "desk:plan-section", description: "Plan one section", source: "plugin desk", argumentHint: "<section>" },
		]),
	);
	const shown = composerText(f.editor, 120);
	assert.match(shown, /\/desk:plan-section/);
	assert.match(shown, /Plan one section/);
	assert.equal(shown.match(/\/desk:progress\b/gu)?.length, 1);
});
it("blocks repeated app actions even when a custom key collides with draft deletion", () => {
	const f = fixture({ "pancode.hub.toggle": "ctrl+d" });
	f.editor.setText("draft");
	f.expectAfter("\x1b[100;5:2u", { state: "closed", draft: "draft" });
});

it("docks the menu in the composer's slot at normal and small sizes, keeps the draft, and shows live hints", () => {
	for (const [columns, rows] of [
		[120, 42],
		[80, 24],
	] as const) {
		const f = fixture();
		f.terminal.columns = columns;
		f.terminal.rows = rows;
		f.editor.setText("draft stays visible");
		f.terminal.send("\x1bl");
		f.keys.reload({ "pancode.leader": "ctrl+x" });
		f.terminal.send("\x18");
		f.tui.renderNow();
		// The dock: a title rail, the body in a two-column gutter, and a hint rail,
		// every row the terminal's width and the whole within the dock budget.
		const dock = f.editor.render(columns);
		assert.ok(
			dock.length >= 3 && dock.length <= dockBodyRows(f.tui) + 2,
			`${dock.length} dock rows at ${columns}x${rows}`,
		);
		for (const line of dock) assert.equal(visibleWidth(line), columns, stripTerminalSequences(line));
		assert.match(stripTerminalSequences(dock[0] ?? ""), /━/u);
		for (const line of dock.slice(1, -1)) assert.match(stripTerminalSequences(line), /^ {2}/u);
		const text = composerText(f.editor, columns);
		assert.match(text, /Hub ·/);
		assert.doesNotMatch(text, /skills-hub|cancel owner/);
		assert.match(text, /\[↑↓\] select/);
		assert.match(text, /\[ctrl\+x\/Esc\] close/i);
		assert.equal(f.editor.getText(), "draft stays visible");
		f.expectAfter(ctrlC, { state: "skills-hub" });
		f.expectAfter(ctrlC, { state: "closed" });
		f.tui.renderNow();
		assert.match(composerText(f.editor, columns), /draft stays visible/);
	}
});
it("lets held Ctrl+D edit a draft but never quit on repeat, and protects queued work", async () => {
	const f = fixture();
	f.active.streaming = false;
	f.editor.setText("ab");
	f.expectAfter(["\x1b[H", "\x04"], { draft: "b" });
	f.expectAfter("\x1b[100;5:2u", { draft: "" });
	f.expectAfter("\x1b[100;5:2u", { shutdown: 0 });
	f.active.queued = true;
	f.expectAfter(["\x04", ctrlC, ctrlC], { shutdown: 0 });
	f.active.queued = false;
	f.terminal.send("\x04");
	await nextTurn();
	assert.equal(f.counts.shutdown, 1);
});
function bootFixture() {
	const previousKeys = getKeybindings();
	cleanups.push(() => setKeybindings(previousKeys));
	const terminal = new KeyboardTerminal();
	const tui = new ApplicationInputTuiAltScreen(terminal);
	const counts = { shutdowns: 0 };
	const clock = { now: 1 };
	const recovered: string[] = [];
	const lease = createProcessTerminalLease({
		settings: structuredClone(DEFAULT_SETTINGS),
		shutdown: () => {
			counts.shutdowns++;
		},
		testing: {
			shell: {
				terminal: terminal as unknown as ProcessTerminal,
				tui,
				mount(root, focus) {
					tui.addChild(root);
					tui.setFocus(focus);
					tui.start();
				},
				anchor: async () => 0,
				releaseAnchor: noop,
				stop: () => tui.stop(),
				settle: async () => {},
				complete: noop,
				commitCurrentFrame: async () => null,
				hasObservedBackpressure: () => false,
				setStreamPacingActive: noop,
				nextCommittedFrame: async () => null,
			},
			termination: {
				installSignalHandlers: noop,
				releaseInterruptOwnership: () => noop,
				onDrain: noop,
				shutdown: async () => {},
			},
			signals: { on: () => process, off: () => process },
			write: (_stream, text) => recovered.push(text),
			now: () => clock.now,
		},
	});
	cleanups.push(() => lease.close());
	const adopt = (options: Pick<Parameters<typeof lease.adopt>[0], "admitSubmission" | "notice">) => {
		const root = new VStack();
		root.addChild(lease.editor);
		assert.equal(lease.adopt({ root, editorChrome: {}, ...options }), true);
	};
	return { terminal, tui, lease, counts, clock, recovered, adopt };
}

it("keeps and recovers the Stage 0 draft on a three-second double interrupt", async () => {
	const { terminal, lease, counts, clock, recovered } = bootFixture();
	terminal.send("unsent boot draft", ctrlC);
	assert.equal(lease.editor.getText(), "unsent boot draft");
	clock.now += 1500;
	terminal.send(ctrlC);
	await nextTurn();
	assert.equal(counts.shutdowns, 1);
	assert.match(recovered.join(""), /unsent boot draft/);
});

it("disarms Stage 0 shutdown on another key or an expired window", async () => {
	const { terminal, counts, clock, lease } = bootFixture();
	terminal.send(ctrlC, "a", ctrlC);
	assert.equal(lease.editor.getText(), "a");
	assert.equal(counts.shutdowns, 0);
	clock.now += 3001;
	terminal.send(ctrlC);
	await nextTurn();
	assert.equal(counts.shutdowns, 0);
	clock.now += 1;
	terminal.send(ctrlC);
	await nextTurn();
	assert.equal(counts.shutdowns, 1);
});

it("preserves literal boot input and queued submissions across the single-editor adoption", async () => {
	const { terminal, lease, counts, adopt } = bootFixture();
	let policyCalls = 0;
	terminal.send("\x1b[200~/model\x1b[201~");
	assert.equal(lease.editor.getText(), "/model");
	terminal.send("\x1b[13;1:3u", "\x1b[13;1:2u");
	assert.equal(lease.editor.getText(), "/model");
	terminal.send(enter);
	assert.equal(lease.editor.getText(), "");
	terminal.send("\x04", ctrlC, ctrlC);
	assert.equal(counts.shutdowns, 0);
	terminal.send("new draft");
	const editor = lease.editor;
	const admitted: string[] = [];
	lease.registerApplicationInput(() => {
		policyCalls++;
		return undefined;
	});
	adopt({
		admitSubmission: async (record) => {
			admitted.push(record.rawText);
		},
	});
	await nextTurn();
	assert.deepEqual(admitted, ["/model"]);
	assert.equal(lease.editor, editor);
	assert.equal(editor.getText(), "new draft");
	terminal.send("\x1b[97;1:3u");
	assert.equal(policyCalls, 0);
	terminal.send("a");
	assert.equal(policyCalls, 1);
	assert.equal(editor.getText(), "new drafta");
});

it("keeps a rejected queued boot command editable, replays later items, and surfaces its notice immediately (E6)", async () => {
	const { terminal, tui, lease, recovered, adopt } = bootFixture();
	terminal.send("/modle x", enter, "fix the bug", enter);
	assert.equal(lease.editor.getText(), "");
	assert.equal(lease.pending.render(100).length, 2);

	const rejected: string[] = [];
	const submitted: string[] = [];
	const notices: string[] = [];
	const dispatchCommand = (text: string) => {
		if (text === "/modle x") {
			rejected.push(text);
			return "rejected" as const;
		}
		submitted.push(text);
		return "accepted" as const;
	};
	const editorSubmit = createEditorSubmitController({
		editor: lease.editor,
		ui: tui,
		io: { stdout: noop, stderr: noop },
		chat: {
			isStreaming: () => false,
			whenSettled: async () => {},
			submit: async () => {},
			queueEntries: () => [],
			clearQueuedFollowUps: () => [],
		} as never,
		dispatch: { snapshot: () => ({ running: [], recent: [] }), steer: noop } as never,
		sessionTranscript: {
			ensureSessionForLocalEntry: noop,
			refreshChatContextFromSession: noop,
		},
		chatPanel: { appendReplayBlock: noop },
		dispatchCommand,
		dispatchCommandAsync: async (text) => dispatchCommand(text),
		expandSubmit: async (text) => ({ text, images: [] }),
		notify: noop,
	});

	lease.registerApplicationInput(() => undefined);
	adopt({
		admitSubmission: (record) => editorSubmit.admitCapturedText(record.rawText, lease.abortSignal),
		notice: (text) => notices.push(text),
	});
	await nextTurn();

	assert.deepEqual(rejected, ["/modle x"]);
	assert.equal(lease.editor.getText(), "/modle x");
	assert.deepEqual(submitted, ["fix the bug"]);
	assert.deepEqual(lease.pending.render(100), []);
	assert.equal(notices.length, 1);
	assert.match(notices[0] ?? "", /queued boot submission failed:.*needs correction/);
	assert.deepEqual(lease.takeDiagnostics(), []);
	await lease.close();
	assert.equal(
		recovered.some((line) => line.includes("queued boot submission failed")),
		false,
	);
});

it("cancels a real hub child review before its parent, without writes or global actions", () => {
	const f = fixture();
	f.editor.setText("draft");
	f.terminal.send("\x1bl");
	let writes = 0;
	let releases = 0;
	const child = openHubReviewOverlay(f.tui, {
		plan: hubPlanFixture(),
		columns: 100,
		commit: () => {
			writes++;
			return hubApplyFixture();
		},
		retryRefresh: () => hubApplyFixture().refresh,
		onCancel: () => {
			releases++;
			child.hide();
		},
		onDone: noop,
	});
	cleanups.push(() => child.hide());
	f.terminal.send("\x1bl", ctrlG, "l", "\x12", "\x1bu", "\x1b[200~\r\x03\x1b[201~");
	assert.equal(child.isHidden(), false);
	assert.equal(f.tui.isSearchFocused, false);
	assert.equal(f.counts.status, 0);
	assert.equal(writes, 0);
	assert.equal(f.editor.getText(), "draft");
	f.terminal.send(ctrlC);
	assert.equal(releases, 0, "the first Ctrl+C closes only the action menu");
	f.terminal.send(ctrlC);
	assert.equal(releases, 1);
	assert.equal(f.state(), "skills-hub");
	f.expectAfter(ctrlC, { state: "closed" });
	assert.equal(writes, 0);
});
it("Ctrl+C is Esc in Fleet Runs: it folds an open run detail before it closes the board", () => {
	const f = fixture();
	f.open("dispatch-board");
	f.expectAfter([enter, ctrlC], { state: "dispatch-board" }, "the first Ctrl+C folds the detail");
	f.expectAfter(ctrlC, { state: "closed" });
});

it("leader menu p Allow for this session respects the permission settle and choicesOutOfView gate (225)", () => {
	const f = fixture();
	f.active.canConfirmSession = true;
	f.active.settling = true;
	f.open("permission-confirm");
	f.expectAfter(
		[ctrlG, "p"],
		{ allowSession: 0 },
		"leader p is blocked while the card is settling or choices are out of view",
	);
	// Dismiss the leader menu's disabled notice before testing Alt+P and reopening leader p.
	f.expectAfter([esc, "\x1bp"], { allowSession: 0 }, "Alt+P shares the same gate");
	f.active.settling = false;
	f.expectAfter([ctrlG, "p"], { allowSession: 1 }, "leader p confirms once the gate clears");
});
it("Right or Enter opens a fleet run detail and Left or Backspace folds it; Tab moves no layer", () => {
	const f = fixture();
	f.open("dispatch-board");
	f.expectAfter("\t", { detail: false });
	f.expectAfter("\x1b[C", { detail: true });
	f.expectAfter("\x1b[D", { detail: false, state: "dispatch-board" });
	f.expectAfter([enter, "\x7f"], { detail: false, state: "dispatch-board" });
});
it("m steers a fleet run; the old s and d answer with their new key and do nothing", () => {
	const f = fixture();
	f.open("dispatch-board");
	f.expectAfter("d", { detail: false }, "d no longer toggles the detail");
	f.expectAfter(enter, { detail: true, state: "dispatch-board" }, "Enter does");
	f.expectAfter("s", { steer: 0 }, "s no longer steers");
	f.expectAfter("m", { steer: 1 });
});
it("/ in Fleet Runs stays on the board, which has no filter, and types nothing into the composer", () => {
	const f = fixture();
	f.open("dispatch-board");
	f.expectAfter("/", { state: "dispatch-board" });
	assert.equal(f.editor.getText(), "");
	assert.equal(f.active.detail, false);
});
it("x asks once before it cancels a fleet run; another key keeps the run", () => {
	const f = fixture();
	f.open("dispatch-board");
	f.expectAfter("x", { runCancel: 0, armed: true }, "the first x only asks");
	f.expectAfter("j", { armed: false }, "another key keeps the run");
	f.expectAfter(["x", "x"], { runCancel: 1 });
});
it("closes a real extension panel and cycles Interop kinds with encoded c only in browse", () => {
	const f = fixture();
	f.mount("extensions", () =>
		openExtensionViewPanel(f.tui, "fixture", {
			panel: () => ({ title: "Fixture", view: { t: "text", text: "" } }),
			press: async () => {},
			close: f.close,
		}),
	);
	f.expectAfter("\x1b[27u", { state: "closed" });
	const notices: string[] = [];
	const ctx = {
		notice: (_level: string, text: string) => notices.push(text),
		interop: {
			report: () => null,
			proposals: () => [],
			configured: () => [{ id: "fixture", command: "fixture", args: [] }],
			accept: noop,
			decline: noop,
		},
	} as unknown as SlashCommandContext;
	f.mount("interop", () => openInteropOverlay(f.tui, ctx, f.close));
	f.terminal.send("\x1b[27;1;99~");
	assert.ok(notices.includes("Adoption kind: skill."));
	f.terminal.send("j", "k");
	assert.equal(notices.length, 1);
	f.terminal.send("/", "c");
	assert.equal(notices.length, 1);
	f.expectAfter([esc, esc], { state: "interop" }, "the filter and then search mode are layers before close");
	f.terminal.send("u", "s");
	assert.deepEqual(notices.slice(1), ["Adoption destination: project."]);
});

it("Interop x asks once before it declines a proposal; another key keeps the row", () => {
	const f = fixture();
	const declined: string[] = [];
	const ctx = {
		notice: noop,
		interop: {
			report: () => null,
			proposals: () => [
				{
					kind: "claude-code",
					label: "Claude Code",
					fingerprint: "f",
					entry: { id: "claude-code", command: "npx", args: [] },
					needsNetworkInstall: false,
				},
			],
			configured: () => [],
			accept: noop,
			decline: (kind: string) => declined.push(kind),
		},
	} as unknown as SlashCommandContext;
	f.mount("interop", () => openInteropOverlay(f.tui, ctx, f.close));
	f.terminal.send("x");
	assert.deepEqual(declined, [], "the first x only arms");
	f.terminal.send("j", "x");
	assert.deepEqual(declined, [], "another key disarmed it, so this x arms again");
	f.terminal.send("x");
	assert.deepEqual(declined, ["claude-code"]);
});

it("leaves the open dashboard and the draft as they were on Alt+PgUp and Alt+PgDn", () => {
	const footer = buildFooterDashboard({
		providers: { list: () => [] } as never,
		getTerminalColumns: () => 40,
		getTerminalRows: () => 12,
		resolveCurrentBranch: async () => null,
	});
	cleanups.push(() => footer.dispose());
	const f = fixture();
	f.editor.setText("keep this draft");
	footer.setExpanded(true);
	const before = footer.view.render(40);
	f.terminal.send("\x1b[6;3~", "\x1b[5;3~");
	assert.deepEqual(footer.view.render(40), before, "the dashboard never scrolls");
	assert.equal(f.editor.getText(), "keep this draft");
	assert.doesNotMatch(before.map(stripTerminalSequences).join("\n"), /Alt\+PgUp|of \d+ rows/);
});
it("keeps pointer and focus reports out of key routing, at boot and after it", async () => {
	const motion = "\x1b[<35;10;5M";
	const f = fixture();
	f.active.streaming = false;
	f.terminal.send("?");
	assert.equal(f.tui.hasOverlay(), true);
	for (const report of [motion, "\x1b[O", "\x1b[I"]) f.terminal.send(report);
	assert.equal(f.tui.hasOverlay(), true, "quick help stays open");
	f.terminal.send(esc, ctrlC, motion, ctrlC);
	await nextTurn();
	assert.equal(f.counts.shutdown, 1, "a pointer nudge does not disarm the exit");
	const boot = bootFixture();
	boot.terminal.send(ctrlC, motion, ctrlC);
	await nextTurn();
	assert.equal(boot.counts.shutdowns, 1);
});
function twoChoices() {
	return new SelectList(
		[
			{ value: "a", label: "first choice" },
			{ value: "b", label: "second choice" },
		],
		2,
		DEFAULT_SELECT_THEME,
	);
}

function pointer(f: ReturnType<typeof fixture>) {
	const cell = (text: string) => {
		f.tui.renderNow();
		const lines = f.tui.getScreenLines().map(stripTerminalSequences);
		const row = lines.findIndex((line) => line.includes(text));
		assert.ok(row >= 0, `${text} is on screen`);
		return { x: (lines[row] ?? "").indexOf(text) + 1, y: row + 1 };
	};
	const press = (x: number, y: number, motion = false) => f.terminal.send(`\x1b[<${motion ? 32 : 0};${x};${y}M`);
	const release = (x: number, y: number) => f.terminal.send(`\x1b[<0;${x};${y}m`);
	const drag = (text: string, span = text.length - 1) => {
		const at = cell(text);
		press(at.x, at.y);
		press(at.x + span, at.y, true);
		release(at.x + span, at.y);
		f.tui.renderNow();
	};
	return { cell, press, release, drag };
}

it("selects text past focused search and a modal overlay, and choices still move only on keys", () => {
	const f = fixture();
	f.active.streaming = false;
	const { drag, cell, press, release } = pointer(f);
	f.tui.toggleSearch();
	assert.equal(f.tui.isSearchFocused, true);
	drag("alpha two");
	assert.equal(f.tui.hasActiveSelection(), true, "a drag selects while search is focused");
	assert.equal(f.tui.isSearchFocused, true);
	f.tui.closeSearch();
	f.tui.resetTextSelection();
	let confirmed = 0;
	const list = twoChoices();
	list.onSelect = () => {
		confirmed++;
	};
	f.open("model", list);
	const second = cell("second choice");
	press(second.x, second.y);
	release(second.x, second.y);
	f.tui.renderNow();
	assert.equal(list.getSelectedItem()?.value, "a", "a click does not move the choice");
	assert.equal(confirmed, 0, "a click does not confirm a choice");
	assert.equal(f.tui.hasActiveSelection(), false);
	drag("second choice");
	assert.equal(f.tui.hasActiveSelection(), true, "a drag over the overlay selects its screen rows");
	assert.equal(list.getSelectedItem()?.value, "a");
	assert.equal(confirmed, 0);
	assert.equal(f.state(), "model");
});
it("drops a screen selection when the wheel scrolls the transcript under a modal overlay", () => {
	const f = fixture();
	f.active.streaming = false;
	const list = twoChoices();
	f.open("model", list);
	const { cell, drag } = pointer(f);
	const { x, y } = cell("second choice");
	drag("second choice", 5);
	assert.equal(f.tui.hasActiveSelection(), true, "a drag over the card selects its screen rows");
	f.terminal.send(`\x1b[<64;${x};${y}M`);
	assert.equal(f.tui.hasActiveSelection(), false, "the screen rows under the selection no longer hold what it selected");
	assert.equal(list.getSelectedItem()?.value, "a", "the wheel does not move the choice");
});

it("extracts literal redacted approval commands and routes pancode.command.copy through a stubbed clipboard seam", async () => {
	const previousKeys = getKeybindings();
	const keys = createKeybindingManager(structuredClone(DEFAULT_SETTINGS), {});
	cleanups.push(() => setKeybindings(previousKeys));

	const bashView = {
		requestId: "req-copy-1",
		tool: "bash",
		actionClass: "execute" as const,
		axis: { kind: "autonomy" as const, level: "default" },
		origin: { kind: "main" as const },
		reason: "run shell",
		target: "git status \u23ce git diff \u00b7 cwd=/tmp",
	};
	const fakeToken = `ghp_${"a".repeat(36)}`;
	assert.equal(
		extractApprovalCommand(bashView, () => ({ command: "echo one\necho two" })),
		"echo one\necho two",
	);
	assert.equal(extractApprovalCommand(bashView), "git status\ngit diff");
	assert.equal(
		extractApprovalCommand({ ...bashView, target: "echo cut \u2026 +200 more characters, Alt+V shows all" }),
		null,
	);
	const redactedBash = extractApprovalCommand(bashView, () => ({
		command: `curl -H "Authorization: Bearer ${fakeToken}" https://example.com`,
	}));
	assert.ok(redactedBash !== null && !redactedBash.includes(fakeToken), "literal secrets stay redacted in bash");
	assert.equal(
		extractApprovalCommand({ ...bashView, tool: "verify", target: "test \u00b7 runs pnpm run test \u00b7 cwd=app" }),
		"pnpm run test",
	);
	const redactedVerify = extractApprovalCommand({
		...bashView,
		tool: "verify",
		target: `test \u00b7 runs curl -H "Authorization: Bearer ${fakeToken}" https://example.com`,
	});
	assert.ok(redactedVerify !== null && !redactedVerify.includes(fakeToken), "literal secrets stay redacted in verify");
	assert.equal(
		extractApprovalCommand({ ...bashView, tool: "run_script" }, () => ({
			interpreter: "python3",
			interpreter_args: ["-B"],
			script: "run me.py",
			args: ["--flag", "a b"],
		})),
		"python3 -B 'run me.py' --flag 'a b'",
	);
	const redactedScript = extractApprovalCommand({ ...bashView, tool: "run_script" }, () => ({
		interpreter: "python3",
		script: "deploy.py",
		args: ["--token", fakeToken],
	}));
	assert.ok(
		redactedScript !== null && !redactedScript.includes(fakeToken),
		"literal secrets stay redacted in run_script",
	);
	assert.equal(
		extractApprovalCommand({ ...bashView, tool: "write", actionClass: "write" as const, target: "a.ts" }),
		null,
	);

	const copied: string[] = [];
	const notices: Array<{ level: string; text: string; key?: string }> = [];
	const clipboard = createCommandClipboard({
		copyText: async (text) => {
			copied.push(text);
			return true;
		},
		notify: (level, text, key) => {
			notices.push({ level, text, ...(key ? { key } : {}) });
		},
	});

	const bashBody = createPermissionOverlayBody(bashView, undefined, () => ({ command: "git status && git diff" }));
	const writeBody = createPermissionOverlayBody({
		...bashView,
		tool: "write",
		actionClass: "write" as const,
		target: "a.ts",
	});
	assert.equal(bashBody.canCopyCommand(), true);
	assert.equal(writeBody.canCopyCommand(), false);
	assert.match(stripTerminalSequences(bashBody.render(100).join("\n")), /Alt\+C.*copy/i);
	assert.doesNotMatch(stripTerminalSequences(writeBody.render(100).join("\n")), /\bcopy\b/i);

	// Passive recording remembers the approval command without writing the clipboard.
	assert.equal(clipboard.recordApproval(bashBody.copyableCommand() ?? ""), "git status && git diff");
	assert.equal(copied.length, 0);

	const terminal = new KeyboardTerminal();
	const tui = new ApplicationInputTuiAltScreen(terminal);
	const editor = new PancodeEditor(tui, {});
	let overlayState: OverlayState = "permission-confirm";
	let allowCount = 0;
	let cancelCount = 0;
	let stopCount = 0;
	const controller = createInteractiveInputRuntime({
		tui,
		keybindings: keys,
		dispatchAction: dispatchInteractiveAction,
		actions: {
			canExit: () => true,
			cycleOutputStyle: noop,
			availableThinkingLevels: () => ["off"],
			onCycleThinking: noop,
			cycleScopedModelForward: noop,
			cycleScopedModelBackward: noop,
			backgroundActiveDispatch: noop,
			openQueueNavigator: noop,
			hasApprovalCommand: () => clipboard.latest() !== null,
			copyCommand: () => {
				void clipboard.copyLatest();
			},
		},
		overlay: {
			getState: () => overlayState,
			closeOverlay: () => {
				overlayState = "closed";
			},
			cancelPermission: () => {
				cancelCount += 1;
				overlayState = "closed";
			},
			confirmPermission: () => {
				allowCount += 1;
			},
			stopTurnFromPermission: () => {
				stopCount += 1;
			},
			canInspectMutation: () => false,
			isInspectingMutation: () => false,
			toggleMutationInspection: noop,
			scrollMutationInspection: noop,
			togglePermissionTerms: noop,
			scrollPermissionCard: () => false,
			canCopyPermissionCommand: () => bashBody.canCopyCommand(),
			copyPermissionCommand: () => {
				const cmd = bashBody.copyableCommand();
				if (cmd !== null) {
					void clipboard.copy(cmd, { onStatus: (message) => bashBody.setCopyStatus(message) });
				}
			},
			cancelAskUser: noop,
			toggleFooterDashboardState: noop,
			toggleDispatchBoardOverlay: noop,
			openModelOverlayState: noop,
			openSkillsHubState: noop,
			openTreeOverlayState: noop,
			openTasksOverlayState: noop,
			openDecisionsOverlayState: noop,
		},
		refreshFooter: noop,
		dispatchBoard: { selectPrevious: noop, selectNext: noop, toggleDetail: noop },
		steerSelectedDispatch: noop,
		cancelSelectedDispatch: noop,
		cancelActiveEditorBash: () => false,
		isStreaming: () => false,
		cancelActiveRun: noop,
		editor,
		editorSubmit: {
			openExternalEditorForInput: noop,
			interruptFromEditor: noop,
			restoreQueuedFollowUpsToEditor: noop,
		},
		requestRender: () => tui.requestRender(),
		notifications: { list: () => [], dismiss: noop, dismissAll: noop },
		shutdown: {
			stopTickers: noop,
			disposeInteractiveTickers: noop,
			disposeBeforeStatus: noop,
			disposeProjectionPrimary: noop,
			disposeStatus: noop,
			disposeProjectionRemaining: noop,
			disposeOverlay: noop,
			stopAgentProgress: noop,
			disposeChat: noop,
			disposeSubscriptions: noop,
		},
		stopUi: noop,
		cancelParkedCalls: noop,
		onShutdown: async () => {},
		registerInputListener: (listener) => tui.addInputListener(listener),
		registerTerminalTeardown: noop,
		signals: { takeInterruptOwnership: () => noop, on: noop, off: noop },
		intervals: { setInterval: () => 0 as never, clearInterval: noop },
	});
	cleanups.push(() => controller.shutdown());
	tui.addChild(editor);
	tui.setFocus(editor);
	tui.start();

	// Default Alt+C on the approval card copies through the stub without allowing, denying, or stopping.
	terminal.send("\x1bc");
	await nextTurn();
	assert.deepStrictEqual(copied, ["git status && git diff"]);
	assert.equal(allowCount, 0);
	assert.equal(cancelCount, 0);
	assert.equal(stopCount, 0);
	assert.equal(overlayState, "permission-confirm");
	assert.match(stripTerminalSequences(bashBody.render(100).join("\n")), /Command copied to clipboard/);
	assert.equal(notices.at(-1)?.key, "clipboard:copy");

	// Leader Ctrl+G then c copies from the approval card.
	terminal.send(ctrlG, "c");
	await nextTurn();
	assert.equal(copied.length, 2);
	assert.equal(allowCount, 0);

	// Rebinding pancode.command.copy updates card hint and active key; old default stops firing.
	keys.reload({ "pancode.command.copy": "alt+y" });
	assert.equal(permissionCopyKeyLabel({}), "Alt+Y");
	assert.match(stripTerminalSequences(bashBody.render(100).join("\n")), /Alt\+Y.*copy/i);
	terminal.send("\x1bc");
	await nextTurn();
	assert.equal(copied.length, 2);
	terminal.send("\x1by");
	await nextTurn();
	assert.equal(copied.length, 3);

	// Disabling pancode.command.copy hides the hint and disables direct + leader routes.
	keys.reload({ "pancode.command.copy": [] });
	assert.equal(permissionCopyKeyLabel({}), null);
	assert.doesNotMatch(stripTerminalSequences(bashBody.render(100).join("\n")), /\bcopy\b/i);
	terminal.send("\x1by", ctrlG, "c");
	await nextTurn();
	assert.equal(copied.length, 3);

	// Back at the composer with default bindings, Alt+C and Ctrl+G c copy the recorded approval command.
	keys.reload({});
	overlayState = "closed";
	terminal.send("\x1bc");
	await nextTurn();
	assert.equal(copied.length, 4);
	terminal.send(ctrlG, "c");
	await nextTurn();
	assert.equal(copied.length, 5);

	// The stubbed seam intercepted every copy; no OSC 52 sequence was written to the terminal.
	assert.equal(terminal.output.includes("\x1b]52;"), false);
});
