// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { Type } from "typebox";
import { PANE_PEER_IDS } from "../core/pane-peers.js";
import { ToolNames } from "../core/tool-names.js";
import { PANE_INTERRUPT_KEYS, PANE_LAYOUTS, PANE_PLACEMENTS, PANES_VIEWS } from "../domains/panes/operations.js";
import { StringEnum } from "../engine/ai.js";
import type { ToolSurface } from "./lazy-tool.js";

/**
 * The model's door to terminals and layout in PanCode's pane host.
 *
 * Every pane and tab is addressed by name; pane host ids never appear in
 * tool results. Arbitrary argv stays operator-only through `/panes open`.
 */
export const panesToolSurface = {
	name: ToolNames.Panes,
	description:
		"Manage PanCode-owned panes and tabs by name: open a view (files, workers, board, logs, shell), focus a pane, tab, or self, rename an owned pane or tab, resize, zoom, park or wake, arrange a tab's layout, close, or list. list reports tabs, docks, and panes by name with kind, tab, visibility, status, and focus.",
	parameters: Type.Object({
		action: StringEnum(
			[
				"list",
				"open",
				"focus",
				"rename",
				"resize",
				"zoom",
				"park",
				"wake",
				"arrange",
				"close",
				"show",
				"handoff",
				"send",
				"wait",
				"read",
			],
			{
				description:
					"list inspects tabs, docks, and panes. open creates a view pane (files, workers, board, logs, shell). focus moves keyboard focus to a pane, tab, or self. rename renames an owned pane or tab. resize sets a pane's share of its split. zoom zooms or unzooms a pane or self. park hides a pane with its process alive; wake brings it back. arrange lays out a tab's panes. close closes a pane, tab, or all.",
			},
		),
		name: Type.Optional(
			Type.String({
				description: "open or rename: unique name for the pane or tab (1-48 chars, not a reserved name).",
			}),
		),
		view: Type.Optional(
			StringEnum([...PANES_VIEWS], {
				description: "open: PanCode view to open (files, workers, board, logs, shell).",
			}),
		),
		where: Type.Optional(
			StringEnum([...PANE_PLACEMENTS], {
				description: "open: placement (beside, below, tab, or background). Default beside.",
			}),
		),
		tab: Type.Optional(
			Type.String({
				description: "open (with where=tab): tab name to create or reuse. arrange: optional owned tab name.",
			}),
		),
		share: Type.Optional(
			Type.Number({
				description: "resize or open: fraction of the split axis, strictly between 0.05 and 0.95.",
			}),
		),
		zoom: Type.Optional(
			StringEnum(["on", "off"], {
				description: "zoom: whether to zoom on or off.",
			}),
		),
		layout: Type.Optional(
			StringEnum([...PANE_LAYOUTS], {
				description: "arrange: layout preset (columns, rows, grid, main-left, main-top).",
			}),
		),
		target: Type.Optional(
			Type.String({
				description:
					'focus: pane name, tab name, or "self". rename: current pane or tab name. resize, park, wake: pane name. zoom: pane name or "self". close: pane name, tab name, or "all". show: agent id or run id prefix. send, wait, read: handoff peer name.',
			}),
		),
		text: Type.Optional(
			Type.String({
				description: "send: a prompt for the peer, max 8192 bytes. Refused while the peer is blocked.",
			}),
		),
		interrupt: Type.Optional(
			StringEnum([...PANE_INTERRUPT_KEYS], {
				description: "send: interrupt the peer instead of prompting it. Not with text.",
			}),
		),
		lines: Type.Optional(Type.Number({ description: "read: how many recent lines, default 120, max 400." })),
		timeout_ms: Type.Optional(Type.Number({ description: "wait: budget in milliseconds, default 120000, max 600000." })),
		peer: Type.Optional(
			StringEnum([...PANE_PEER_IDS], { description: "handoff: coding CLI to launch; use claude-code to run Claude." }),
		),
		brief: Type.Optional(
			Type.String({
				description:
					"handoff: optional initial user prompt passed to the coding CLI, max 8192 bytes. Omit when the operator only wants to start the CLI. This is a task prompt, not a launcher instruction.",
			}),
		),
		cwd: Type.Optional(Type.String({ description: "open or handoff: working directory path." })),
	}),
	baseActionClass: "read",
	executionMode: "sequential",
} satisfies ToolSurface;
