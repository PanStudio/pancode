// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { Type } from "typebox";
import { ToolNames } from "../core/tool-names.js";
import { StringEnum } from "../engine/ai.js";
import type { ToolSurface } from "./lazy-tool.js";

export const steerToolSurface = {
	name: ToolNames.Steer,
	description:
		"Guide or cancel a running native worker by run id, answer a worker's permission request (approve/deny with request_id), or apply R3 live graph edits to an open collective (revise, collective cancel, admit_proposal, refuse_proposal).",
	parameters: Type.Object({
		run_id: Type.Optional(Type.String({ description: "Run id from dispatch output or monitor list." })),
		action: StringEnum(["guide", "cancel", "approve", "deny", "revise", "admit_proposal", "refuse_proposal"], {
			description: "What to do.",
		}),
		message: Type.Optional(
			Type.String({ description: "action=guide: steering message; action=revise: revised task prompt." }),
		),
		request_id: Type.Optional(
			Type.String({ description: "action=approve or deny: the worker permission request id to answer." }),
		),
		collective: Type.Optional(
			Type.String({
				description: "Open collective id for live graph edits (revise, cancel, admit_proposal, refuse_proposal).",
			}),
		),
		task: Type.Optional(Type.String({ description: "Target task or step id in the collective for revise or cancel." })),
		base: Type.Optional(
			Type.Integer({
				minimum: 1,
				description: "Expected task revision (optimistic concurrency base) for revise or collective cancel.",
			}),
		),
		writes: Type.Optional(
			Type.Array(Type.String(), {
				description: "Revised write roots for action=revise (cannot widen a live task's sandbox).",
			}),
		),
		depends_on: Type.Optional(
			Type.Array(Type.String(), {
				description: "Revised dependency list for action=revise (rewires the task's incoming edges).",
			}),
		),
		on_running: Type.Optional(
			StringEnum(["refuse", "restart"], {
				description: "Behavior when revising a running task: refuse (default) or restart on rev+1.",
			}),
		),
		proposal_id: Type.Optional(
			Type.String({ description: "Pending graph.propose entry id for admit_proposal or refuse_proposal." }),
		),
		agent: Type.Optional(
			Type.String({ description: "Optional agent recipe id override for tasks admitted from a graph.propose." }),
		),
		reason: Type.Optional(
			Type.String({ description: "Reason recorded for revise, cancel, admit_proposal, or refuse_proposal." }),
		),
		revise: Type.Optional(
			Type.Array(
				Type.Object({
					task: Type.String(),
					base: Type.Integer({ minimum: 1 }),
					prompt: Type.Optional(Type.String()),
					writes: Type.Optional(Type.Array(Type.String())),
					depends_on: Type.Optional(Type.Array(Type.String())),
				}),
				{ description: "Batch of task revisions applied atomically in one graph.revise." },
			),
		),
		rewire: Type.Optional(
			Type.Array(
				Type.Object({
					task: Type.String(),
					base: Type.Integer({ minimum: 1 }),
					depends_on: Type.Array(Type.String()),
				}),
				{ description: "Batch of task dependency rewires applied atomically in one graph.revise." },
			),
		),
		cancel: Type.Optional(
			Type.Array(
				Type.Object({
					task: Type.String(),
					base: Type.Integer({ minimum: 1 }),
				}),
				{ description: "Batch of task cancellations applied atomically in one graph.revise." },
			),
		),
	}),
	baseActionClass: "dispatch",
	executionMode: "sequential",
} satisfies ToolSurface;
