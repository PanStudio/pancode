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
			"Environment context. scope=workspace: git/project snapshot, and for a dispatched worker the PanCode window's tabs and panes; settings: settings, routes and inventory; plan: default route plan; review: route/connection findings and fixes; keys: keymap; budget: request budget; skills: list/load; recall: evicted result." +
			(usable ? " semantic: source search by meaning (query required); inspect originals." : "") +
			" Code/wiki: code_nav.",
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
						"settings: path/terms; keys: action/key; recall: path/tool/ref; skills: filter." +
						(usable ? " semantic: search text (<=2000 chars)." : ""),
				}),
			),
			name: Type.Optional(Type.String({ description: "skills: skill to load." })),
			release: Type.Optional(Type.String({ description: "skills: loaded skill to release." })),
			limit: Type.Optional(
				Type.Number({
					description: `settings/recall: page (<=12); skills: rows (<=200).${usable ? " semantic: 1-20 (default 5)." : ""}`,
				}),
			),
			...(usable
				? {
						kinds: Type.Optional(
							Type.Array(StringEnum([...SEMANTIC_SOURCE_KINDS]), {
								minItems: 1,
								maxItems: 6,
								description: "semantic: source kinds.",
							}),
						),
						run_id: Type.Optional(Type.String({ maxLength: 256, description: "semantic: restrict to run." })),
						media_type: Type.Optional(Type.String({ maxLength: 256, description: "semantic: restrict to MIME type." })),
						after: Type.Optional(Type.String({ maxLength: 32, description: "semantic: earliest date/ISO timestamp (UTC)." })),
						before: Type.Optional(Type.String({ maxLength: 32, description: "semantic: latest date/ISO timestamp (UTC)." })),
					}
				: {}),
			ref: Type.Optional(Type.String({ description: "recall: result ref." })),
			path: Type.Optional(Type.String({ description: "recall: newest evicted file read." })),
			offset: Type.Optional(Type.Number({ description: "0-based offset; follow nextOffset." })),
			include_tree: Type.Optional(Type.Boolean({ description: "skills: list files." })),
			file: Type.Optional(Type.String({ description: "skills: MCP skill file path." })),
		}),
	};
}
