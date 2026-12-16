// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/** Keybinding dispatch: which action a matched key runs, and the harness feature it records. */
import type { PancodeKeybinding } from "../domains/config/keybindings.js";
import type { PanelId } from "./panel-router.js";

export interface KeyBindingDeps {
	/**
	 * Keybinding lookup injected by startInteractive. Defaults come from
	 * PANCODE_KEYBINDINGS; user overrides from settings.interface.keybindings. Tests may
	 * substitute a narrower matcher via createKeybindingManagerView.
	 */
	matches: (data: string, id: PancodeKeybinding) => boolean;
	/** App exit follows pi's editor rule: Ctrl+D exits only when the editor is empty. */
	canExit?: () => boolean;
	cycleThinking: () => void;
	requestShutdown: () => void;
	suspendProcess?: () => void;
	toggleStatus: () => void;
	/** Managed-window Projects/Fleet side rail: expand or collapse on demand. */
	toggleSidebar?: () => boolean;
	/** Open the local PanTerm Panes & Tabs manager overlay. */
	openPanesManager?: () => void;
	toggleContextBoard: () => void;
	/** Give the keyboard to the thread header; false when it is not on screen. */
	focusHeader?: () => boolean;
	openDecisions: () => void;
	backgroundDispatch: () => void;
	openModelSelector: () => void;
	openHub: () => void;
	openTree: () => void;
	cycleScopedModelForward: () => void;
	cycleScopedModelBackward: () => void;
	dismissNotifications: () => void;
	cycleOutputStyle: () => void;
	toggleAutonomy?: () => void;
	/** Note a harness feature the operator used, so its tip retires. */
	recordFeature?: (feature: string) => void;
	openExternalEditor: () => void;
	/** Copy the latest structured approval command to the system clipboard (write-only). */
	copyCommand?: () => void;
	/** Rotate inline next-prompt suggestions on a clean empty composer (#55). */
	rotateSuggestion?: () => boolean;
	/** Empty the composer; false when there is no draft to clear. */
	clearDraft?: () => boolean;
	/** Start or stop dictation into the draft; returns false when blocked by a non-composer surface. */
	dictate?: () => boolean;
	interruptWithMessage: () => void;
	restoreQueuedFollowUps: () => void;
	openQueueNavigator: () => void;
	/** Switch to one of the five internal panels; the active panel's own key returns to Chat. */
	selectPanel?: (panel: PanelId) => boolean;
}

const ACTION_FEATURES: Partial<Record<PancodeKeybinding, string>> = {
	"pancode.output.cycle": "output-style",
	"pancode.model.select": "/model",
	"pancode.session.tree": "/tree",
	"pancode.panel.agents": "/fleet",
	"pancode.panel.tasks": "/tasks",
	"pancode.thinking.cycle": "/thinking",
	"pancode.message.interrupt": "steer",
};

export function dispatchInteractiveAction(id: PancodeKeybinding, deps: KeyBindingDeps): boolean {
	const feature = ACTION_FEATURES[id];
	if (feature !== undefined) deps.recordFeature?.(feature);
	// A key the operator pressed retires the tip that would teach it.
	deps.recordFeature?.(`key:${id}`);
	switch (id) {
		case "pancode.suspend":
			if (!deps.suspendProcess) return false;
			deps.suspendProcess();
			return true;
		case "pancode.output.cycle":
			deps.cycleOutputStyle();
			return true;
		case "pancode.autonomy.toggle":
			if (!deps.toggleAutonomy) return false;
			deps.toggleAutonomy();
			return true;
		case "pancode.notifications.dismiss":
			deps.dismissNotifications();
			return true;
		case "pancode.editor.external":
			deps.openExternalEditor();
			return true;
		case "pancode.command.copy":
			if (!deps.copyCommand) return false;
			deps.copyCommand();
			return true;
		case "pancode.suggestion.rotate":
			return deps.rotateSuggestion?.() ?? false;
		case "pancode.editor.clear":
			return deps.clearDraft?.() ?? false;
		case "pancode.dictation.toggle":
			return deps.dictate?.() ?? false;
		case "pancode.message.interrupt":
			deps.interruptWithMessage();
			return true;
		case "pancode.message.dequeue":
			deps.restoreQueuedFollowUps();
			return true;
		case "pancode.queue.open":
			deps.openQueueNavigator();
			return true;
		case "pancode.status.toggle":
			deps.toggleStatus();
			return true;
		case "pancode.sidebar.toggle":
			return deps.toggleSidebar?.() ?? false;
		case "pancode.panes.open":
			if (!deps.openPanesManager) return false;
			deps.openPanesManager();
			return true;
		case "pancode.context.board":
			deps.toggleContextBoard();
			return true;
		case "pancode.header.focus":
			return deps.focusHeader?.() ?? false;
		case "pancode.thinking.cycle":
			deps.cycleThinking();
			return true;
		case "pancode.session.tree":
			deps.openTree();
			return true;
		case "pancode.decisions.open":
			deps.openDecisions();
			return true;
		case "pancode.dispatch.background":
			deps.backgroundDispatch();
			return true;
		case "pancode.model.select":
			deps.openModelSelector();
			return true;
		case "pancode.hub.toggle":
			deps.openHub();
			return true;
		case "pancode.model.cycleBackward":
			deps.cycleScopedModelBackward();
			return true;
		case "pancode.model.cycleForward":
			deps.cycleScopedModelForward();
			return true;
		case "pancode.exit":
			if (deps.canExit && !deps.canExit()) return false;
			deps.requestShutdown();
			return true;
		case "pancode.panel.chat":
			return deps.selectPanel?.("chat") ?? false;
		case "pancode.panel.agents":
			return deps.selectPanel?.("agents") ?? false;
		case "pancode.panel.tasks":
			return deps.selectPanel?.("tasks") ?? false;
		case "pancode.panel.board":
			return deps.selectPanel?.("board") ?? false;
		case "pancode.panel.views":
			return deps.selectPanel?.("views") ?? false;
		case "pancode.leader":
			return false;
	}
}
