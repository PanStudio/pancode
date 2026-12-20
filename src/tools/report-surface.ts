// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { Type } from "typebox";
import { ToolNames } from "../core/tool-names.js";
import { REPORT_AREAS, REPORT_KINDS, REPORT_TITLE_MAX, REPORT_TITLE_MIN } from "../domains/report/vocabulary.js";
import { StringEnum } from "../engine/ai.js";
import type { ToolSurface } from "./lazy-tool.js";

export const reportToolSurface = {
	name: ToolNames.Report,
	description:
		'Draft one or more reports about PanCode itself for the operator to review, check this session\'s report status, queue operator review of saved draft(s) from this session, or ask the operator once whether to draft one. action="draft" saves a draft (call once per distinct PanCode issue when multiple issues are reported together) and queues it for operator review once the turn settles; the harness adds versions and what it recorded. action="status" lists this session\'s reports. action="review" queues the operator\'s review overlay for draft_id, draft_ids, or all unsent drafts in this session when both are omitted. action="offer" asks first, and the host may refuse. This tool never sends or deletes anything.',
	parameters: Type.Object({
		action: StringEnum(["offer", "draft", "status", "review"], {
			description:
				"offer asks the operator once; draft writes one report (call once per distinct issue); status lists this session's reports; review queues operator review for draft_id, draft_ids, or all unsent session drafts when omitted.",
		}),
		kind: Type.Optional(
			StringEnum([...REPORT_KINDS], { description: "What kind of report (required for offer/draft)." }),
		),
		title: Type.Optional(
			Type.String({
				description: `One line naming the problem (required for offer/draft; for draft, ${REPORT_TITLE_MIN} to ${REPORT_TITLE_MAX} characters).`,
			}),
		),
		happened: Type.Optional(Type.String({ description: "What happened, plainly, in your words (required for draft)." })),
		operator_words: Type.Optional(Type.String({ description: "The operator's own sentence about it, verbatim." })),
		expected: Type.Optional(Type.String({ description: "What should have happened." })),
		reproduce: Type.Optional(Type.String({ description: "Only steps that were actually run." })),
		not_known: Type.Optional(
			Type.Array(Type.String(), {
				description: "Everything you did not verify (required for offer/draft; may be empty).",
			}),
		),
		area: Type.Optional(StringEnum([...REPORT_AREAS], { description: "The part of PanCode it concerns." })),
		draft_id: Type.Optional(
			Type.String({ description: 'Single draft id (rpt_...) from this session, for action="review".' }),
		),
		draft_ids: Type.Optional(
			Type.Array(Type.String(), {
				description: 'Multiple draft ids (rpt_...) from this session to review together, for action="review".',
			}),
		),
	}),
} satisfies ToolSurface;
