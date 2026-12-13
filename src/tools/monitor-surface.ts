// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { Type } from "typebox";
import { ToolNames } from "../core/tool-names.js";
import { StringEnum } from "../engine/ai.js";
import type { ToolSurface } from "./lazy-tool.js";

export const monitorToolSurface = {
	name: ToolNames.Monitor,
	description:
		"Inspect dispatched runs and session-owned interval jobs. scope=jobs lists jobs; job_id supports status/wait, including pending match delivery. Jobs expose occurrence evidence and never worker run records. For worker runs: status, peek, record, answer, tools and wait observe; collect waits for a detached batch and returns its results.",
	parameters: Type.Object({
		scope: Type.Optional(StringEnum(["jobs"])),
		job_id: Type.Optional(Type.String({ description: "Conversation-owned job ID; supports status/wait." })),
		run_id: Type.Optional(
			Type.String({ description: "Run id from dispatch output or monitor list; omit with mode=list." }),
		),
		mode: Type.Optional(
			StringEnum(["status", "peek", "record", "answer", "list", "wait", "collect", "tools"], {
				description:
					"Defaults to status with run_id and list without. answer returns a run's sealed answer paged by byte offset (pass offset to continue). tools lists a run's tool calls with outcomes and per-tool totals.",
			}),
		),
		batch_id: Type.Optional(
			Type.String({ description: "Detached batch id, or a background command id sh-<n> (mode=collect)." }),
		),
		run_ids: Type.Optional(Type.Array(Type.String(), { description: "Run ids to collect (mode=collect)." })),
		timeout_ms: Type.Optional(
			Type.Number({
				description: "Max ms to block, at most 600000: mode=wait default 60000, mode=collect default 600000.",
			}),
		),
		offset: Type.Optional(
			Type.Integer({
				minimum: 0,
				description: "UTF-8 byte offset to start reading from (mode=answer, default 0).",
			}),
		),
	}),
	baseActionClass: "read",
	executionMode: "parallel",
} satisfies ToolSurface;
