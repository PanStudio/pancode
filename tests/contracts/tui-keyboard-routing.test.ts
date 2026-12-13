// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { afterEach, it } from "node:test";
import { DEFAULT_SETTINGS, nextOutputStyle } from "../../src/core/defaults.js";
import { presentationTier, setPresentationTier } from "../../src/core/presentation-tier.js";
import {
	ApplicationInputTuiAltScreen,
	type Component,
	getKeybindings,
	ScrollView,
	setKeybindings,
	type Terminal,
	Text,
	VStack,
} from "../../src/engine/tui.js";
import { createInteractiveInputRuntime } from "../../src/interactive/interactive-input-runtime.js";
import { dispatchInteractiveAction } from "../../src/interactive/interactive-key-actions.js";
import { createKeybindingManager } from "../../src/interactive/keybinding-manager.js";
import { showPancodeOverlayFrame } from "../../src/interactive/overlay-frame.js";
import type { OverlayState } from "../../src/interactive/overlay-key-routing.js";
import { openExtensionViewPanel } from "../../src/interactive/overlays/extension-view-panel.js";
import { openInteropOverlay } from "../../src/interactive/overlays/interop.js";
import { ListOverlayView } from "../../src/interactive/overlays/list-overlay.js";
import { PancodeEditor } from "../../src/interactive/pancode-editor.js";
import type { SlashCommandContext } from "../../src/session-control/slash-command-types.js";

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

const ctrlG = "\x07";
const esc = "\x1b";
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
	let approvalSteerFocused = false;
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
		approvalSteerFocused = false;
		tui.setFocus(editor);
	};
	const open = (next: OverlayState, component: Component = new Text("owned", 0, 0)) => {
		state = next;
		approvalSteerFocused = next === "permission-confirm" && editor.getText().length > 0;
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
			toggleContextBoard: () => {},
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
			permissionSessionScopeLabel: () => "Allow for this session",
			isReviewingPermission: () => false,
			confirmReviewedPermission: noop,
			reviewAutonomyRaise: noop,
			isPermissionSettling: () => active.settling,
			isSteeringApproval: () => state === "permission-confirm" && approvalSteerFocused,
			setApprovalSteerFocused: (focused) => {
				approvalSteerFocused = focused && state === "permission-confirm";
			},
			approvalSteerTarget: () => null,
			stopTurnFromPermission: count("stop"),
			canInspectMutation: () => active.inspectable,
			isInspectingMutation: () => active.inspecting,
			toggleMutationInspection: () => {
				active.inspecting = !active.inspecting;
			},
			scrollMutationInspection: noop,
			canCopyPermissionCommand: () => false,
			copyPermissionCommand: noop,
			togglePermissionTerms: () => {
				active.terms = !active.terms;
			},
			isShowingPermissionTerms: () => active.terms,
			scrollPermissionCard: () => false,
			cancelAskUser: close,
			toggleFooterDashboardState: count("status"),
			openCollectivesOverlayState: noop,
			openModelOverlayState: noop,
			openSkillsHubState: openHub,
			openTreeOverlayState: noop,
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
	// Dismiss the leader menu's disabled notice before reopening leader p.
	f.expectAfter(esc, { allowSession: 0 });
	f.active.settling = false;
	f.expectAfter([ctrlG, "p"], { allowSession: 1 }, "leader p confirms once the gate clears");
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
