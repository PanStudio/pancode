// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * PanCode app keybinding schema. Merges pi-tui's editor/select defaults (in
 * TUI_KEYBINDINGS) with the PanCode-specific action ids so `KeybindingsManager`
 * can resolve both against user overrides stored in `settings.yaml`.
 *
 * The engine's ambient keybinding augmentation makes the PanCode action IDs
 * typed everywhere the manager is used.
 */

import { TUI_KEYBINDINGS } from "../../engine/keybinding-registry.js";
import type { KeybindingDefinitions, KeyId } from "../../engine/tui.js";

/**
 * PanCode-specific keybinding ids. Each entry represents a routable action in the
 * application controller's `CLOSED_ACTION_ORDER` or `GLOBAL_ACTION_ORDER`.
 * Ctrl+C is intentionally absent because its semantics (cancel stream, close
 * overlay, protect the queue, double-tap exit) live in the
 * controller's `resolveApplicationCtrlCAction` and are not a simple keybinding.
 */
export interface PancodeAppKeybindings {
	"pancode.output.cycle": true;
	"pancode.thinking.cycle": true;
	"pancode.autonomy.toggle": true;
	"pancode.exit": true;
	"pancode.suspend": true;
	"pancode.status.toggle": true;
	"pancode.sidebar.toggle": true;
	"pancode.panes.open": true;
	"pancode.context.board": true;
	"pancode.header.focus": true;
	"pancode.session.tree": true;
	"pancode.decisions.open": true;
	"pancode.dispatch.background": true;
	"pancode.model.select": true;
	"pancode.hub.toggle": true;
	"pancode.model.cycleForward": true;
	"pancode.model.cycleBackward": true;
	"pancode.editor.external": true;
	"pancode.editor.clear": true;
	"pancode.dictation.toggle": true;
	"pancode.command.copy": true;
	"pancode.suggestion.rotate": true;
	"pancode.message.interrupt": true;
	"pancode.message.dequeue": true;
	"pancode.queue.open": true;
	"pancode.notifications.dismiss": true;
	"pancode.panel.chat": true;
	"pancode.panel.agents": true;
	"pancode.panel.tasks": true;
	"pancode.panel.board": true;
	"pancode.panel.views": true;
	"pancode.leader": true;
}

export type PancodeKeybinding = keyof PancodeAppKeybindings;

/**
 * The keyboard model, in one rule each (#59):
 *
 *   - Ctrl edits text and talks to the terminal (pi-tui's editor defaults plus portable overrides below).
 *   - Alt+<letter> runs a PanCode action.
 *   - Ctrl+G then the same letter runs it in any terminal, including ones that do not deliver Alt.
 *   - `?` on an empty composer shows the card; `/help` lists everything.
 *
 * The menu letter equals the Alt letter for actions that have an Alt key; other actions are reached
 * through the menu only. Letters are fixed: rebinding a direct key never moves its menu letter
 * (keyboard-model contract test). `b` and `j` stay free for an active extension workspace
 * (surfaces/registry.ts).
 *
 * Named exceptions to the Alt+<letter> / Ctrl rule, each with its second route (#59):
 *
 *   - `pancode.thinking.cycle`    : Shift+Tab (second routes: menu `t`, `/thinking`).
 *   - `pancode.editor.clear`      : Ctrl+X (control byte delivered by every terminal).
 *   - `pancode.dictation.toggle`  : Ctrl+Space (second route: `/voice start|stop`).
 *   - `pancode.leader`            : Ctrl+G (second route: Ctrl+\ on hosts that intercept Ctrl+G).
 *   - `pancode.exit`              : Ctrl+D (second route: `/quit`).
 *   - `pancode.suspend`           : Ctrl+Z (Unix job control; unavailable on Windows).
 *   - pi-tui readline Alt editing keys:
 *     - `tui.editor.cursorWordLeft`     : Alt+Left (Ctrl route: Ctrl+Left).
 *     - `tui.editor.cursorWordRight`    : Alt+F, Alt+Right (Ctrl route: Ctrl+Right).
 *     - `tui.editor.deleteWordBackward` : Alt+Backspace (Ctrl routes: Ctrl+W, Ctrl+Backspace).
 *     - `tui.editor.deleteWordForward`  : Alt+D, Alt+Delete (Ctrl route: Ctrl+Delete).
 *     - `tui.editor.yankPop`            : Alt+Y (Alt-only readline exception).
 *     - `tui.input.newLine`             : Alt+Enter (second routes: Ctrl+J, Shift+Enter).
 *
 * Any new binding follows the rule or joins the list above.
 */
interface AppActionDescriptor {
	defaultKeys: KeyId | KeyId[];
	/** Short name every chrome surface shows: the `?` card, the menu, the footer and the welcome. */
	label: string;
	/** The sentence `/help` shows. */
	description: string;
	/** The slash command that does the same thing, when there is one. */
	command?: string;
	scope: "composer";
	kind: "toggle" | "cycle" | "send" | "exit" | "edit" | "dismiss";
	repeat: false;
	leader?: string;
	/**
	 * A second menu letter for the same row, listed once: Workers is strip position `2` and destination `w`. The
	 * matching Alt letter belongs to it as the leader's does.
	 */
	leaderAlias?: string;
}
/** Registry order is presentation order on the `?` card and in the Ctrl+G menu. */
export const PANCODE_APP_KEYBINDINGS = {
	"pancode.model.select": {
		defaultKeys: "alt+m",
		label: "Model",
		description: "Model picker",
		command: "/model",
		scope: "composer",
		kind: "toggle",
		repeat: false,
		leader: "m",
	},
	"pancode.thinking.cycle": {
		defaultKeys: "shift+tab",
		label: "Thinking effort",
		description: "Cycle thinking effort for this session",
		command: "/thinking",
		scope: "composer",
		kind: "cycle",
		repeat: false,
		leader: "t",
	},
	"pancode.output.cycle": {
		defaultKeys: "alt+o",
		label: "Output detail",
		description: "Cycle output detail: compact, standard, detailed",
		scope: "composer",
		kind: "cycle",
		repeat: false,
		leader: "o",
	},
	"pancode.hub.toggle": {
		defaultKeys: "alt+l",
		label: "Hub",
		description: "The hub: skills, agents, prompts, playbooks, plugins, extensions and servers",
		command: "/hub",
		scope: "composer",
		kind: "toggle",
		repeat: false,
		leader: "l",
	},
	"pancode.sidebar.toggle": {
		defaultKeys: "alt+h",
		label: "Side rail",
		description: "Expand or collapse the Home, Threads and Folders side rail in the PanCode window",
		scope: "composer",
		kind: "toggle",
		repeat: false,
		leader: "h",
	},
	"pancode.panes.open": {
		defaultKeys: "alt+i",
		label: "Panes & tabs",
		description: "Manage tabs and panes in the PanCode window",
		scope: "composer",
		kind: "toggle",
		repeat: false,
		leader: "i",
	},
	"pancode.context.board": {
		defaultKeys: "alt+k",
		label: "Context board",
		description: "Show or hide the context board beside the fullscreen transcript",
		command: "/context board",
		scope: "composer",
		kind: "toggle",
		repeat: false,
		leader: "k",
	},
	// A menu letter with no direct key, so no global key is added (product spec §9); `h` is the side rail's.
	"pancode.header.focus": {
		defaultKeys: [],
		label: "Thread header",
		description: "Focus the thread header: Left and Right move, Enter does what a click does, Esc returns",
		scope: "composer",
		kind: "toggle",
		repeat: false,
		leader: "e",
	},
	"pancode.status.toggle": {
		defaultKeys: "alt+u",
		label: "Details",
		description: "Open or fold the session details: route, work, context and earlier alerts",
		scope: "composer",
		kind: "toggle",
		repeat: false,
		leader: "u",
	},
	"pancode.panel.chat": {
		defaultKeys: "alt+1",
		label: "Chat panel",
		description: "Switch to the Chat panel",
		scope: "composer",
		kind: "toggle",
		repeat: false,
		leader: "1",
	},
	// Alt+2 is the strip position and Alt+W the named destination: two permanent routes to one action.
	"pancode.panel.agents": {
		defaultKeys: ["alt+2", "alt+w"],
		label: "Workers",
		description: "Switch to the Workers panel",
		command: "/fleet",
		scope: "composer",
		kind: "toggle",
		repeat: false,
		leader: "2",
		leaderAlias: "w",
	},
	"pancode.panel.tasks": {
		defaultKeys: "alt+3",
		label: "Tasks panel",
		description: "Switch to the Tasks panel",
		command: "/tasks",
		scope: "composer",
		kind: "toggle",
		repeat: false,
		leader: "3",
	},
	"pancode.panel.board": {
		defaultKeys: "alt+4",
		label: "Board panel",
		description: "Switch to the Board panel",
		command: "/board",
		scope: "composer",
		kind: "toggle",
		repeat: false,
		leader: "4",
	},
	"pancode.panel.views": {
		defaultKeys: "alt+5",
		label: "Views panel",
		description: "Switch to the Views panel",
		command: "/views",
		scope: "composer",
		kind: "toggle",
		repeat: false,
		leader: "5",
	},
	"pancode.message.interrupt": {
		// Not alt+enter: in legacy terminal mode it is the same bytes as the
		// shift+enter newline mapping many operators install.
		defaultKeys: "alt+s",
		label: "Send now",
		description: "Send now: interrupt the run with the draft, or flush the queue",
		scope: "composer",
		kind: "send",
		repeat: false,
		leader: "s",
	},
	"pancode.queue.open": {
		// Not alt+up: pi-tui reads the legacy sequence ESC p as alt+up, so that
		// default would take Alt+P from every non-Kitty terminal.
		defaultKeys: "alt+q",
		label: "Queue",
		description: "Queue: reorder, edit, remove or send queued messages; a puts them all back in the composer",
		scope: "composer",
		kind: "toggle",
		repeat: false,
		leader: "q",
	},
	"pancode.editor.external": {
		defaultKeys: "alt+g",
		label: "External editor",
		description: "Edit the draft in $VISUAL or $EDITOR",
		scope: "composer",
		kind: "edit",
		repeat: false,
		leader: "g",
	},
	"pancode.command.copy": {
		defaultKeys: "alt+c",
		label: "Copy command",
		description: "Copy the proposed approval command to the system clipboard",
		scope: "composer",
		kind: "edit",
		repeat: false,
		leader: "c",
	},
	"pancode.suggestion.rotate": {
		defaultKeys: "alt+a",
		label: "Next suggestion",
		description: "Rotate through inline next-prompt suggestions on an empty composer",
		scope: "composer",
		kind: "cycle",
		repeat: false,
		leader: "a",
	},
	"pancode.editor.clear": {
		// Ctrl+X: no pi editor action, no tty control character, and no default in tmux, screen, zellij or Herdr.
		defaultKeys: "ctrl+x",
		label: "Clear draft",
		description: "Clear the whole draft; undo (Ctrl+_) brings it back",
		scope: "composer",
		kind: "edit",
		repeat: false,
	},
	"pancode.dictation.toggle": {
		// Core, not an extension key: pi-tui reads legacy Ctrl+Space as NUL, and extensions bind only Alt+<letter>.
		defaultKeys: "ctrl+space",
		label: "Dictate",
		description: "Dictate into the draft: tap to start and again to stop, or hold while speaking",
		scope: "composer",
		kind: "edit",
		repeat: false,
	},
	"pancode.dispatch.background": {
		defaultKeys: "alt+b",
		label: "Background",
		description: "Send the innermost running command or dispatch to the background",
		scope: "composer",
		kind: "send",
		repeat: false,
		leader: "b",
	},
	"pancode.notifications.dismiss": {
		defaultKeys: [],
		label: "Dismiss notice",
		description: "Dismiss the oldest notification",
		scope: "composer",
		kind: "dismiss",
		repeat: false,
		leader: "x",
	},
	"pancode.autonomy.toggle": {
		defaultKeys: [],
		label: "Autonomy",
		description: "Toggle default / YOLO autonomy (this session)",
		scope: "composer",
		kind: "toggle",
		repeat: false,
		leader: "y",
	},
	"pancode.leader": {
		defaultKeys: "ctrl+g",
		label: "Actions menu",
		description: "Open the actions menu: then the same letter as any Alt shortcut",
		scope: "composer",
		kind: "toggle",
		repeat: false,
	},
	"pancode.exit": {
		defaultKeys: "ctrl+d",
		label: "Exit",
		description: "Exit empty idle composer with no queued messages",
		command: "/quit",
		scope: "composer",
		kind: "exit",
		repeat: false,
	},
	"pancode.suspend": {
		defaultKeys: "ctrl+z",
		label: "Suspend",
		description: "Suspend PanCode (resume with fg; unavailable on Windows)",
		scope: "composer",
		kind: "toggle",
		repeat: false,
	},
	// Rebindable hooks with no default key and no menu letter: their boards are slash commands.
	"pancode.message.dequeue": {
		defaultKeys: [],
		label: "Restore queue",
		description: "Put every queued message back in the composer (the queue's a)",
		scope: "composer",
		kind: "send",
		repeat: false,
	},
	"pancode.decisions.open": {
		defaultKeys: [],
		label: "Decisions",
		description: "Decisions (/decisions)",
		command: "/decisions",
		scope: "composer",
		kind: "toggle",
		repeat: false,
	},
	"pancode.session.tree": {
		defaultKeys: [],
		label: "Session tree",
		description: "Session tree (/tree)",
		command: "/tree",
		scope: "composer",
		kind: "toggle",
		repeat: false,
	},
	"pancode.model.cycleForward": {
		defaultKeys: [],
		label: "Next model",
		description: "Next scoped model",
		scope: "composer",
		kind: "cycle",
		repeat: false,
	},
	"pancode.model.cycleBackward": {
		defaultKeys: [],
		label: "Previous model",
		description: "Previous scoped model",
		scope: "composer",
		kind: "cycle",
		repeat: false,
	},
} as const satisfies Record<PancodeKeybinding, AppActionDescriptor>;

export const PANCODE_KEYBINDINGS = {
	...TUI_KEYBINDINGS,
	"tui.editor.historyPrevious": { ...TUI_KEYBINDINGS["tui.editor.historyPrevious"], defaultKeys: "ctrl+p" },
	"tui.editor.historyNext": { ...TUI_KEYBINDINGS["tui.editor.historyNext"], defaultKeys: "ctrl+n" },
	// Frees Alt+B for pancode.dispatch.background while keeping Alt+Left and Ctrl+Left (#58).
	"tui.editor.cursorWordLeft": {
		...TUI_KEYBINDINGS["tui.editor.cursorWordLeft"],
		defaultKeys: ["alt+left", "ctrl+left"],
	},
	"tui.editor.cursorLineStart": {
		...TUI_KEYBINDINGS["tui.editor.cursorLineStart"],
		defaultKeys: ["home", "ctrl+home", "ctrl+a", "super+left"],
	},
	"tui.editor.cursorLineEnd": {
		...TUI_KEYBINDINGS["tui.editor.cursorLineEnd"],
		defaultKeys: ["end", "ctrl+end", "ctrl+e", "super+right"],
	},
	"tui.editor.deleteToLineStart": {
		...TUI_KEYBINDINGS["tui.editor.deleteToLineStart"],
		defaultKeys: ["ctrl+u", "super+backspace"],
	},
	"tui.editor.deleteToLineEnd": {
		...TUI_KEYBINDINGS["tui.editor.deleteToLineEnd"],
		defaultKeys: ["ctrl+k", "super+delete"],
	},
	"tui.editor.deleteWordBackward": {
		...TUI_KEYBINDINGS["tui.editor.deleteWordBackward"],
		defaultKeys: ["ctrl+w", "alt+backspace", "ctrl+backspace"],
	},
	// Mirrors Ctrl+Backspace so word-forward delete keeps a Ctrl route where Alt does not arrive (#59).
	"tui.editor.deleteWordForward": {
		...TUI_KEYBINDINGS["tui.editor.deleteWordForward"],
		defaultKeys: ["alt+d", "alt+delete", "ctrl+delete"],
	},
	"tui.editor.undo": { ...TUI_KEYBINDINGS["tui.editor.undo"], defaultKeys: "ctrl+_" },
	// alt+enter matches CSI 13;3u under the kitty protocol. Legacy ESC CR already
	// inserts a newline through the editor's hardcoded check, so without this
	// binding default Alt+Enter depended on the terminal (#389).
	"tui.input.newLine": {
		...TUI_KEYBINDINGS["tui.input.newLine"],
		defaultKeys: ["ctrl+j", "shift+enter", "alt+enter"],
	},
	"tui.altScreen.top": { ...TUI_KEYBINDINGS["tui.altScreen.top"], defaultKeys: [] },
	"tui.altScreen.bottom": { ...TUI_KEYBINDINGS["tui.altScreen.bottom"], defaultKeys: [] },
	"tui.altScreen.previousPrompt": { ...TUI_KEYBINDINGS["tui.altScreen.previousPrompt"], defaultKeys: "ctrl+up" },
	"tui.altScreen.nextPrompt": { ...TUI_KEYBINDINGS["tui.altScreen.nextPrompt"], defaultKeys: "ctrl+down" },
	"tui.altScreen.search": { ...TUI_KEYBINDINGS["tui.altScreen.search"], defaultKeys: "ctrl+r" },
	"tui.altScreen.searchNext": { ...TUI_KEYBINDINGS["tui.altScreen.searchNext"], defaultKeys: "enter" },
	"tui.altScreen.searchPrevious": { ...TUI_KEYBINDINGS["tui.altScreen.searchPrevious"], defaultKeys: "up" },
	...PANCODE_APP_KEYBINDINGS,
} as const satisfies KeybindingDefinitions;

export const PANCODE_APP_KEYBINDING_IDS = Object.keys(PANCODE_APP_KEYBINDINGS) as ReadonlyArray<PancodeKeybinding>;
