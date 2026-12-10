// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { Type } from "typebox";
import type { PancodeSettings } from "../../core/config.js";
import { semanticUsable } from "../../core/config.js";
import { ToolNames } from "../../core/tool-names.js";
import { SEMANTIC_SOURCE_KINDS } from "../../domains/semantic/types.js";
import { StringEnum } from "../../engine/ai.js";
import type { ToolSurface } from "../lazy-tool.js";

/** Session settings fix the advertised semantic capability at registration (#432). */
export function createContextToolSurface(
	settings?: Pick<PancodeSettings, "connections" | "routes" | "routeSets" | "context">,
): ToolSurface {
	const usable = semanticUsable(settings);
	return {
		name: ToolNames.Context,
		description:
			"Environment context. scope=workspace: git/project snapshot; settings: effective settings, resolved routes and inventory without credentials; plan: computed default route plan with reasons and proposals; review: harness-computed findings on routes, connections and orphans with fixes; keys: effective keymap including overrides; budget: live request budget; skills: list or load skills; recall: evicted result by ref or path." +
			(usable
				? " semantic: opt-in bounded source search by meaning (query required); inspect originals before claims."
				: "") +
			" Repo code/wiki: code_nav.",
		parameters: Type.Object({
			scope: StringEnum(
				["workspace", "settings", "plan", "review", "keys", "skills", "recall", "budget", ...(usable ? ["semantic"] : [])],
				{
					description: "Context source.",
				},
			),
			query: Type.Optional(
				Type.String({
					description:
						"settings: path/section/terms; keys: action/key filter; recall (no ref): path/tool/ref terms; skills: narrow the list." +
						(usable ? " semantic: required search text (max 2000 characters)." : ""),
				}),
			),
			name: Type.Optional(Type.String({ description: "skills: the skill to load." })),
			release: Type.Optional(Type.String({ description: "skills: a skill you chose to load, to release when done." })),
			limit: Type.Optional(
				Type.Number({
					description:
						"settings/recall: page size (max 12); skills: rows (max 200)." +
						(usable ? " semantic: candidates (1-20, default 5)." : ""),
				}),
			),
			...(usable
				? {
						kinds: Type.Optional(
							Type.Array(StringEnum([...SEMANTIC_SOURCE_KINDS]), {
								minItems: 1,
								maxItems: 6,
								description: "semantic: source kinds to include.",
							}),
						),
						run_id: Type.Optional(Type.String({ maxLength: 256, description: "semantic: restrict to this run." })),
						media_type: Type.Optional(Type.String({ maxLength: 256, description: "semantic: restrict to this MIME type." })),
						after: Type.Optional(
							Type.String({ maxLength: 32, description: "semantic: earliest source date or ISO timestamp (UTC)." }),
						),
						before: Type.Optional(
							Type.String({ maxLength: 32, description: "semantic: latest source date or ISO timestamp (UTC)." }),
						),
					}
				: {}),
			ref: Type.Optional(Type.String({ description: "recall: result ref; omit to discover." })),
			path: Type.Optional(Type.String({ description: "recall: newest evicted read of this file." })),
			offset: Type.Optional(
				Type.Number({ description: "settings, recall or skills: 0-based offset; follow nextOffset." }),
			),
			include_tree: Type.Optional(Type.Boolean({ description: "skills: list the skill's files." })),
			file: Type.Optional(
				Type.String({ description: "skills: one file of a loaded MCP skill, by its path in the skill." }),
			),
		}),
		baseActionClass: "read",
		executionMode: "parallel",
	};
}
