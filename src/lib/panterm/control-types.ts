// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * PanTerm control channel v2 (`apps/panterm/patches/0010-control.patch`): the wire contract and client types.
 *
 * Framing: each frame is a little-endian u32 byte length, then UTF-8 fields that each end in NUL; at most 1 MiB.
 * A connection carries one request and one reply, except streams (`events`, `watch-window`, `watch-window-2`,
 * `lane-ssh`). A reply is `ok` and its values, or `error` and a message.
 *
 * Surfaces: tabs and the panes inside them. Every id is a decimal string, unique across tabs and panes for the
 * life of the PanTerm process and never reused. A pane's child sees `PANTERM_TAB` (its launch tab id), `PANTERM_PANE`
 * (its pane id) and `PANTERM_CONTROL` (the socket path or pipe name).
 *
 * A surface record is nine fields: `kind, id, tab, focused, title, cwd, pid, exit, tag`.
 * - `kind` is `tab` or `pane`; `tab` is the tab id (a tab names itself).
 * - `focused` is `1`/`0`: the selected tab of its window, or the active pane of its tab.
 * - `title`: the tab's displayed title, or the pane's own terminal title (may be empty).
 * - `cwd` (panes only, else empty): the directory the pane last reported by OSC 7 (`file://host/path`, a host
 *   naming another machine ignored), else on Unix its foreground process's directory, else the directory the pane
 *   was opened in, when PanTerm was told one. A WSL program reports its Linux path through Windows PanTerm as is.
 * - `pid` (panes only, else empty): the child's pid on Unix; empty on Windows.
 * - `exit` (panes only): empty while the child runs, its exit code once it exited and the pane is held open.
 *   A Unix signal is reported as 128 + the signal number, an unknown status as -1.
 * - `tag`: the opaque string the creator passed to `open-tab` or `open-pane`, else empty.
 *
 * | Request                                              | Reply values      | Notes                                           |
 * | ---------------------------------------------------- | ----------------- | ----------------------------------------------- |
 * | `list`                                               | records...        | Per window, each tab then its panes in view order. Hidden tabs are left out. |
 * | `list-all`                                           | records + `hidden`... | `list`, then every hidden tab with its panes; each record ends in a tenth field, `1` for a hidden surface, else `0`. |
 * | `layout`                                             | `pane, x, y, width, height`... | Every pane of every visible tab, as whole numbers in one unit from the tab's top left corner. |
 * | `open-tab, cwd, title, tag, n, env×n, program, args...` | `tab, pane`    | Focused window; empty program runs `[shell]`. Tag marks tab and pane. |
 * | `open-tab-hidden, cwd, title, tag, n, env×n, program, args...` | `tab, pane` | `open-tab` for a tab that starts hidden (#63): it runs with no place in the strip and is never selected. |
 * | `hide, id`                                           | (none)            | Tabs only: takes the tab out of the strip; what runs in it keeps running. A window's last visible tab is refused. |
 * | `show, id`                                           | (none)            | Tabs only: puts a hidden tab back in the strip without selecting it. |
 * | `open-pane, target, dir, ratio, cwd, tag, n, env×n, program, args...` | `pane` | `target` pane, tab (its active pane) or empty (focused pane); `dir` `right`/`down`; `ratio` the new pane's share, empty is 0.5, clamped to 0.1..0.9. |
 * | `close, id`                                          | (none)            | A tab closes with its panes; a window's last tab is refused. |
 * | `focus, id`                                          | (none)            | Selects the tab (and the pane); raises the window unless it is hidden (tray, `--hidden`). |
 * | `title, id, text`                                    | (none)            | Tabs only; empty text restores the automatic title. |
 * | `style-tab, id, color, status, pinned`               | (none)            | A tab, or with only `status` set one of its panes, which the tab rolls up. An empty field leaves that property alone. |
 * | `resize, id, ratio`                                  | (none)            | Panes only: the pane's share of its split, 0.1..0.9. |
 * | `send, id, text`                                     | (none)            | Writes text as typed to the pane (a tab: its active pane). |
 * | `events`                                             | (none), then frames | One frame per event until the client disconnects. |
 * | `place-pane, source, where, target, ratio, x, y, width, height, focus, ...` | `tab, pane` | Move a pane or start one in place. See below. |
 * | `watch-window`                                       | (none), then frames | Initial snapshot followed by atomic batches (21-field surface frames). See below. |
 * | `watch-window-2`                                     | (none), then frames | Extended watch stream (35+ field surface frames with colour, pin, group, fold, mark, zoom, share, float rect, label). |
 * | `move-tab, id, how, ref`                             | `index`           | Reorder a strip tab (`index`, `first`, `last`, `before`, `after`) without selecting it. |
 * | `group-tab, id, mode, key`                           | `group, index`    | Set a tab's grouping (`auto`, `none`, or `set` with key) and move a strip tab to its group run. |
 * | `fold-group, id, state`                              | `group, folded`   | Set manual fold (`1`) or automatic (`0`) for a strip tab's group; reports effective draw state. |
 * | `float-order, id, to`                                | `z, count`        | Reorder a float (`front`, `back`, `up`, `down`, or `1..count`) without changing focus. |
 * | `zoom-pane, id, state`                               | `zoomed`          | Zoom (`1`) or unzoom (`0`) a tiled pane so it fills its tab while siblings keep running. |
 * | `title-pane, id, text`                               | (none)            | Set or clear (empty) a pane's label, separate from its OSC terminal title. |
 * | `next-waiting`                                       | `tab, pane`       | Focus the next pane waiting for input. |
 * | `tab-layout, id`                                     | layout body       | Read a tab's split tree, floats and zoomed pane. See below. |
 * | `apply-layout, id, body...`                          | layout body       | Atomically rebuild a tab's split tree, floats and zoom over its existing panes. |
 * | `swap-panes, a, b`                                   | `tabA, tabB`      | Exchange two live local panes between their slots within one window. |
 * | `workspace-target, pane`                             | (none) or `cwd, session` | Saved target for an activated tab's pane; empty `session` is folder-only. |
 * | `workspace-bind, pane, cwd, session`                 | (none)            | Records the pane's current folder and resumable session id. |
 * | `workspace-target-ssh, pane, cap`                    | `1, windowVersion, generation, id, peer, ref, cwd, member, ticket` | Saved or fresh remote-tab target for a marked pane. |
 * | `workspace-bind-ssh, pane, cap, generation, seq, id, peer, ref, cwd, member` | (none) | Records the remote pane's verified peer, host ref, folder and member. |
 * | `attachment-state, pane, cap, generation, seq, state, activity` | (none) | Reports remote attachment lifecycle and activity to the window. |
 * | `lane-ssh, pane, cap, generation, request, policy, op, handle, args...` | `pending, request`, then `lane-result, request, outcome, value` | Private per-request lane stream; never broadcast or reused. |
 *
 * Launch environment: `n` is a decimal count and each of the `n` fields after it is `NAME=value`. The pane's program
 * gets PanTerm's own environment with these set on top. A name that is empty, holds `=`, `:`, or `/`, starts with
 * `PANTERM_` or is `WSLENV` (any case) is refused: PanTerm sets those itself, and `:` and `/` are `WSLENV` syntax.
 * On Windows PanTerm adds every name to the pane's `WSLENV`, so a `wsl.exe` program carries them into WSL.
 *
 * Event frames: `opened` + a record; `closed, kind, id, tab`; `exited, pane, code`; `focus, kind, id` (a surface
 * became focused); `title, kind, id, title`; `hidden, tab` and `shown, tab` (a tab left or rejoined the strip).
 *
 * `place-pane`: all nine fields after the verb are mandatory; unused fields are empty strings.
 * `source` is an existing pane id (no tail) or `new` followed AFTER `focus` by
 * `cwd, title, tag, ref, n, env×n, program, args...` (same launch rules as open-tab). Title is for a new tab only;
 * `ref` is a run/session id for a view, else empty; not a command or authorization. Use the usual creator tag.
 * `where` is `tab` (new tab), `parked` (hidden singleton, never Panos), `right` or `down` (target tiled pane id;
 * ratio as open-pane), or `float` (target tab id; x,y,width,height integer thousandths of its content box, positive
 * size, entirely inside 0..1000). `focus` is `1` to select, `0` to preserve
 * focus when possible; parked requires `0`. Same window, local only. A move keeps the pane id, tag and child;
 * resolve its current tab by pane id, never from PANTERM_TAB. An old window refuses the verb; never emulate a move.
 * Session task board: `place-pane, new, float` with tag `<session>/dashboard/<name>` and ref `<session>`.
 * Use that ref's saved rectangle, else the last rectangle the person gave a board, else the requested rectangle
 * (default 667,0,333,500). PanCode alone remembers whether to reopen the board when that Panos resumes.
 *
 * `watch-window` / `watch-window-2`: `ok`, then zero or more `surface` frames and `ready` alone, then batches of
 * `surface` and `removed, id` ending in `sync` alone. Apply each batch as one change; a moved id is upserted, not
 * closed. Discard incomplete batches and resubscribe for a full replacement on disconnect. No remote or offered panes.
 * `watch-window` sends 21-field `surface` frames (an older window: fields 22..35 are unknown):
 * `surface, kind, id, tab, focused, title, cwd, pid, exit, tag, hidden, window, order, place, x, y, width, height, z, status, ref`
 * starts with the ten list-all fields. `window` is an opaque id. `order` is zero-based within visible tabs,
 * parked tabs or panes of a tab. `place` = `tab` on a strip tab, `tile` or `float` on its panes, `parked` on
 * a hidden tab and its panes. Rect is as `layout` (physical pixels), four empties for tabs or parked panes.
 * `z` = 1..N for floats back to front, 0 otherwise. `status` is one SurfaceState; `ref` as above or empty.
 * Focus is local to window/tab as in list; parked surfaces never have effective focus.
 * `watch-window-2` appends fourteen fields (22..35; extra trailing fields are ignored):
 * `color, pinned, group, grouping, folded, fold, mark, zoomed, share, fx, fy, fw, fh, label`.
 * Tabs fill 22..28 (`color` swatch or `custom`, `pinned` `1`/`0`, `group` effective key or empty, `grouping`
 * `auto`/`none`/`set`, `folded` `1`/`0` or empty when parked, `fold` `manual`/`auto` or empty when ungrouped, `mark`
 * the tab's own status mark) and leave 29..35 empty. Panes leave 22..28 empty and fill 29..35 (`zoomed` `1`/`0`,
 * `share` thousandths when inside a split, `fx,fy,fw,fh` float thousandths when floating, `label` from `title-pane`).
 *
 * Layout body (`tab-layout` reply, `apply-layout` request tail and reply): flat fields in order:
 * 1. `zoomed`: pane id, or empty.
 * 2. `nfloat`: decimal count, then per float back to front `pane, x, y, width, height` (thousandths).
 * 3. Tiled tree in preorder: leaf `p, <pane id>`, or split `s, <right|down>, <ratio>` (second child's share in
 *    thousandths, 100..900) followed by its first subtree then its second.
 *
 * Disk only (PanTerm owns workspace.json): v3 = {version:3,tabs:[{title,custom,color,pinned,layout,group,floats}],
 * boards:[{ref,rect}],last_board:rect|null}. Floating task boards save only their rectangles, not a float target.
 * `group` is null for automatic, "" for deliberately ungrouped, otherwise the chosen group key. `layout` is the
 * v2 tiled SavedNode. `floats` is [{rect:{x,y,width,height},target}] back to front, in place-pane thousandths.
 * Leaf and float targets keep v2 local/ssh shapes, or {origin:"inactive",kind,title,ref} for a non-replayable
 * command/view. No commands, environments or capabilities. Parked tabs are omitted. v1/v2 remain readable.
 *
 * Errors carry PanTerm's message: an unknown id (`no surface <id>`), a malformed field, the last-tab refusal, a
 * pane that is not split, a surface that did not start, an unknown request. A change to a request's fields renames
 * its verb so an older PanTerm answers it as unknown instead of reading a shifted field as the program.
 *
 * WSL cannot open a Windows named pipe, so PanCode keeps one `panterm.exe --control-relay` open. Its stdin and
 * stdout carry the same frames with a leading sequence field: the client writes `seq, request...`; for every
 * frame PanTerm sends back the relay writes `seq, reply...`, `seq, unreachable, message` when the pipe cannot be
 * opened, and `seq` alone when that request's connection ends. The relay exits when its stdin closes.
 *
 * Client (`control.ts`), each never throwing and answering {@link PantermControlResult}: `listPantermSurfaces`,
 * `listPantermWindow`, `layoutPantermPanes`, `hidePantermTab`, `showPantermTab`,
 * `openPantermTab`, `splitPantermPane`, `closePantermSurface`, `focusPantermTab`, `titlePantermTab`,
 * `markPantermTab`, `stylePantermTab`, `resizePantermPane`, `sendPantermText`, `movePantermTab`, `groupPantermTab`,
 * `foldPantermGroup`, `orderPantermFloat`, `zoomPantermPane`, `titlePantermPane`, `focusNextWaitingPanterm`,
 * `readPantermTabLayout`, `applyPantermTabLayout`, `swapPantermPanes`, `subscribePantermEvents`,
 * `watchPantermWindow`, `queryPantermWorkspaceTarget`, `bindPantermWorkspace`, `queryPantermSshWorkspaceTarget`,
 * `bindPantermSshWorkspace`, `reportPantermAttachmentState`, `requestPantermLane`.
 */

import type { SurfaceState } from "../../core/views/surface-state.js";

export type PantermSurfaceKind = "tab" | "pane";

/** The states a tab shows in the strip, one mark each: the shared set (#65); the window draws nothing for `idle`. */
export type PantermTabStatus = SurfaceState;

export type PantermTabColor = "default" | "red" | "orange" | "yellow" | "green" | "blue" | "purple";

export type PantermTabGrouping = "auto" | "none" | "set";

export type PantermTabFold = "manual" | "auto";

export type PantermTabMoveHow = "index" | "first" | "last" | "before" | "after";

export type PantermFloatOrder = "front" | "back" | "up" | "down" | number;

export interface PantermTabStyle {
	readonly color?: PantermTabColor;
	readonly status?: PantermTabStatus;
	readonly pinned?: boolean;
}

export type PantermSplitDirection = "right" | "down";

export interface PantermSurface {
	readonly id: string;
	readonly kind: PantermSurfaceKind;
	/** The containing tab's id; a tab's own id for a tab. */
	readonly tabId: string;
	readonly title: string;
	/** The pane's OSC 7 report, else its Unix foreground directory, else its launch folder; empty when none is known. */
	readonly cwd: string;
	/** The pane child's pid on Unix; null for a tab and on Windows. */
	readonly pid: number | null;
	/** A tab: selected in its window. A pane: the active pane of its tab. */
	readonly focused: boolean;
	/** Set once a pane's child exited and PanTerm holds the pane open. */
	readonly exited?: { readonly code: number };
	/** The creator's opaque tag (the creating session id), when one was given. */
	readonly tag?: string;
	/** A tab with no place in the strip, or a pane of one (#63). It runs and keeps its output, and is never focused. */
	readonly hidden?: true;
}

/** Where a pane sits in its tab, in the window's own unit from the tab's top left corner. */
export interface PantermPaneRect {
	readonly paneId: string;
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
}

export interface PantermLaunch {
	/** Working directory; empty or absent uses PanTerm's default. */
	readonly cwd?: string;
	readonly tag?: string;
	/**
	 * Variables the pane's program gets on top of PanTerm's own environment; only these names, never this process's
	 * environment. `PANTERM_*` and `WSLENV` are PanTerm's and refused.
	 */
	readonly env?: Readonly<Record<string, string>>;
	/** Absent or empty runs the configured `[shell]` (PanCode). */
	readonly program?: string;
	readonly args?: ReadonlyArray<string>;
}

export interface PantermOpenTabRequest extends PantermLaunch {
	readonly title?: string;
	/** Start the tab hidden (#63). */
	readonly hidden?: boolean;
}

export interface PantermSplitRequest extends PantermLaunch {
	/** Pane or tab id to split; empty or absent splits the focused window's active pane. */
	readonly target?: string;
	readonly direction: PantermSplitDirection;
	/** The new pane's share of the split space; absent is 0.5, PanTerm clamps to 0.1..0.9. */
	readonly ratio?: number;
}

export interface PantermFloatRect {
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
}

export type PantermPlacement =
	| { readonly where: "tab" | "parked" }
	| { readonly where: PantermSplitDirection; readonly target: string; readonly ratio?: number }
	| { readonly where: "float"; readonly target: string; readonly rect: PantermFloatRect };

export type PantermPlaceRequest = PantermPlacement & {
	readonly focus: boolean;
} & (
		| { readonly source: "new"; readonly launch: PantermLaunch & { readonly title?: string; readonly ref?: string } }
		| { readonly source: string; readonly launch?: never }
	);

export interface PantermWindowSurface extends PantermSurface {
	readonly windowId: string;
	readonly order: number;
	readonly place: "tab" | "tile" | "float" | "parked";
	readonly rect?: PantermPaneRect;
	readonly z: number;
	readonly status: SurfaceState;
	readonly ref?: string;
	/** True when reported by `watch-window-2` (35+ fields); false for 21-field `watch-window`. */
	readonly extended: boolean;
	readonly color?: PantermTabColor | "custom";
	readonly pinned?: boolean;
	readonly group?: string;
	readonly grouping?: PantermTabGrouping;
	readonly folded?: boolean;
	readonly fold?: PantermTabFold;
	readonly mark?: SurfaceState;
	readonly zoomed?: boolean;
	/** A tiled pane's share of its split, in thousandths (100..900). */
	readonly share?: number;
	/** A floating pane's rectangle in thousandths of the tab's content box. */
	readonly floatRect?: PantermFloatRect;
	/** Pane label set by `title-pane`, separate from the program's OSC terminal title. */
	readonly label?: string;
}

/** A node in a tab's tiled split tree; `ratio` is the second child's share in thousandths (100..900). */
export type PantermLayoutNode =
	| { readonly pane: string }
	| {
			readonly split: PantermSplitDirection;
			readonly ratio: number;
			readonly first: PantermLayoutNode;
			readonly second: PantermLayoutNode;
	  };

/** A tab's full arrangement as returned by `tab-layout` and accepted by `apply-layout`. */
export interface PantermTabLayout {
	readonly zoomed: string | null;
	readonly floats: ReadonlyArray<{ readonly pane: string; readonly rect: PantermFloatRect }>;
	readonly tiles: PantermLayoutNode;
}

export type PantermWindowEvent =
	| { readonly type: "surface"; readonly surface: PantermWindowSurface }
	| { readonly type: "removed"; readonly id: string }
	| { readonly type: "ready" | "sync" };

export interface PantermWorkspaceTarget {
	readonly cwd: string;
	readonly session: string;
}

/**
 * Result of `workspace-target`: either an ordinary launch (`target: null`), a saved target, a decoded `ok` reply with
 * an unexpected field count (`kind: "invalid-reply"`), or a control refusal / transport failure.
 */
export type PantermWorkspaceTargetResult =
	| { readonly ok: true; readonly target: PantermWorkspaceTarget | null }
	| { readonly ok: false; readonly kind: "invalid-reply"; readonly fieldCount: number; readonly error: string }
	| PantermControlFailure;

export type PantermEvent =
	| { readonly type: "opened"; readonly surface: PantermSurface }
	| { readonly type: "closed"; readonly kind: PantermSurfaceKind; readonly id: string; readonly tabId: string }
	| { readonly type: "exited"; readonly id: string; readonly code: number }
	| { readonly type: "focus"; readonly kind: PantermSurfaceKind; readonly id: string }
	| { readonly type: "title"; readonly kind: PantermSurfaceKind; readonly id: string; readonly title: string }
	| { readonly type: "hidden" | "shown"; readonly id: string };

/**
 * Why a control call failed:
 * - `unavailable`: this process does not draw into PanTerm (no `PANTERM_CONTROL`, or inside herdr).
 * - `not-running`: the channel is gone, so the PanTerm that published it exited.
 * - `timeout`: no reply in time.
 * - `not-found`: WSL found no panterm.exe to relay through.
 * - `not-executable`: WSL sees panterm.exe without exec bits (`pancode doctor --fix` repairs it).
 * - `noexec`: the drive holding panterm.exe is mounted noexec.
 * - `refused`: PanTerm answered `error` (unknown id, bad field, last tab).
 * - `failed`: anything else (malformed frame, relay died, spawn error).
 */
export type PantermControlErrorKind =
	| "unavailable"
	| "not-running"
	| "timeout"
	| "not-found"
	| "not-executable"
	| "noexec"
	| "refused"
	| "failed";

export interface PantermControlFailure {
	readonly ok: false;
	readonly kind: PantermControlErrorKind;
	readonly error: string;
}

export type PantermControlResult<T extends object = object> = ({ readonly ok: true } & T) | PantermControlFailure;

export interface PantermSshWorkspaceTarget {
	readonly protocol: 1;
	readonly windowVersion: string;
	readonly generation: string;
	readonly hostId: string;
	readonly peer: string;
	readonly ref: string;
	readonly cwd: string;
	readonly member: string;
	/** Optional one-use child launch ticket delivered once in memory and never on Retry. */
	readonly ticket: string;
}

export type PantermSshWorkspaceTargetResult =
	| { readonly ok: true; readonly target: PantermSshWorkspaceTarget }
	| { readonly ok: false; readonly kind: "invalid-reply"; readonly fieldCount: number; readonly error: string }
	| PantermControlFailure;

export interface PantermSshWorkspaceBindRequest {
	readonly paneId: string;
	readonly capability: string;
	readonly generation: string;
	readonly seq: number;
	readonly hostId: string;
	readonly peer: string;
	readonly ref: string;
	readonly cwd: string;
	readonly member: string;
}

export type PantermAttachmentState = "connecting" | "attached" | "disconnected" | "detached" | "ended";

export type PantermAttachmentActivity = "idle" | "working" | "waiting" | "done" | "failed" | "unknown";

export type PantermRemoteActionName = "detach" | "reattach" | "end" | "orphans";

export type PantermRemoteActionResult = PantermControlResult<{ readonly action: PantermRemoteActionName | null }>;

export interface PantermAttachmentStateRequest {
	readonly paneId: string;
	readonly capability: string;
	readonly generation: string;
	readonly seq: number;
	readonly state: PantermAttachmentState;
	readonly activity: PantermAttachmentActivity;
}

export type PantermLanePolicy = "tailnet-yolo" | "normal" | "outside";

export type PantermLaneOutcome = "opened" | "allowed" | "denied" | "failed";

interface PantermLaneRequestBase {
	readonly paneId: string;
	readonly capability: string;
	readonly generation: string;
	readonly requestId: string;
	readonly policy: PantermLanePolicy;
}

export type PantermLaneAction =
	| {
			readonly op: "open";
			/** Target host: `""` means the origin remote host, `"local"` means local PanTerm, else a fleet host id. */
			readonly destination: string;
			readonly cwd: string;
			/** Optional one-use same-host `PANCODE_MAIL_LAUNCH` token; never allowed cross-host. */
			readonly ticket: string;
	  }
	| {
			readonly op: "split";
			/** Owned opaque handle, or `""` for self. */
			readonly handle: string;
			readonly direction: PantermSplitDirection;
			readonly cwd: string;
			readonly ticket: string;
	  }
	| {
			readonly op: "close";
			readonly handle: string;
	  }
	| {
			readonly op: "send";
			readonly handle: string;
			readonly text: string;
	  };

export type PantermLaneRequest = PantermLaneRequestBase & PantermLaneAction;

export type PantermLaneResult = PantermControlResult<{
	readonly requestId: string;
	readonly outcome: PantermLaneOutcome;
	readonly value: string;
}>;
