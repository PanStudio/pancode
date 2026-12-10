// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * `page_operator`: one short spoken alert to the operator's attached phone or
 * voice client. It is registered only while this terminal session has an
 * attach host open with a ceiling of pair or approver, so workers, headless
 * `pancode run` and ACP never list it.
 */

import { Type } from "typebox";
import { ToolNames } from "../core/tool-names.js";
import {
	ATTACH_PAGE_TEXT_MAX,
	ATTACH_PAGE_URGENCIES,
	type AttachPagePort,
	type AttachPageUrgency,
} from "../domains/attach/index.js";
import { builtin } from "./builtin-tool-catalog.js";
import type { ToolRegistry } from "./registry/contract.js";
import type { ToolSpec } from "./tool-spec.js";

export function createPageOperatorTool(port: AttachPagePort): ToolSpec {
	// Turns run one at a time, so the last paged turn is the whole one-page-per-run memory.
	let pagedTurn: string | null = null;
	return {
		name: ToolNames.PageOperator,
		description:
			"Page the operator: a short spoken alert pushed to their attached phone or voice client, for when they are away from the terminal. " +
			`Write what you want them to hear, in the first person and a spoken register, in at most ${ATTACH_PAGE_TEXT_MAX} characters; it is also the first thing you say if they call back. ` +
			'One page per run. Use urgency "high" only when you are blocked on the operator or something is failing; "normal" buzzes, "low" lands quietly in their inbox.',
		parameters: Type.Object(
			{
				text: Type.String({
					description: `What the operator hears: spoken register, first person, at most ${ATTACH_PAGE_TEXT_MAX} characters`,
				}),
				urgency: Type.Union(
					ATTACH_PAGE_URGENCIES.map((urgency) => Type.Literal(urgency)),
					{ description: '"low" is a quiet inbox push, "normal" buzzes, "high" stays on the lock screen until handled' },
				),
			},
			{ additionalProperties: false },
		),
		baseActionClass: "read",
		executionMode: "sequential",
		async run(args, options) {
			const text = typeof args.text === "string" ? args.text.trim() : "";
			if (text === "") return { kind: "error", message: "page_operator requires text" };
			if (text.length > ATTACH_PAGE_TEXT_MAX) {
				return {
					kind: "error",
					message: `page_operator refused: text is ${text.length} characters and the limit is ${ATTACH_PAGE_TEXT_MAX}. Say it shorter; nothing was sent.`,
				};
			}
			const urgency = ATTACH_PAGE_URGENCIES.find((known) => known === args.urgency) as AttachPageUrgency | undefined;
			if (urgency === undefined) {
				return { kind: "error", message: `page_operator urgency is one of ${ATTACH_PAGE_URGENCIES.join(", ")}` };
			}
			const turnId = options?.turnId;
			if (turnId !== undefined && turnId === pagedTurn) {
				return { kind: "error", message: "page_operator refused: already paged this run. One page per run." };
			}
			const receipt = port.page({ text, urgency, ...(turnId !== undefined ? { runId: turnId } : {}) });
			if (receipt === null) {
				return { kind: "error", message: "page_operator refused: attach no longer admits a pair or approver client." };
			}
			pagedTurn = turnId ?? null;
			return {
				kind: "ok",
				output:
					receipt.deliveredTo > 0
						? `Page ${receipt.pageId} delivered live to ${receipt.deliveredTo} attached client${receipt.deliveredTo === 1 ? "" : "s"}.`
						: `Page ${receipt.pageId} queued: no pair or approver client is attached, so it goes to the next one that joins within the hour.`,
			};
		},
	};
}

/** Keep `page_operator` in `registry` exactly while `port` can page. */
export function bindPageOperatorTool(registry: ToolRegistry, port: AttachPagePort): void {
	// One spec for the session, so its one-page-per-run memory survives `/attach off` and on again.
	const tool = builtin(createPageOperatorTool(port), { path: "src/tools/page-operator.ts", scope: "core" });
	const sync = (): void => {
		if (port.canPage()) registry.register(tool);
		else registry.unregister?.(ToolNames.PageOperator);
	};
	port.watch(sync);
	sync();
}
