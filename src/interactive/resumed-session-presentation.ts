// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { SessionContract } from "../domains/session/contract.js";
import type { SessionEntry } from "../domains/session/entries.js";
import { withContinuityReplay } from "../session-control/model-session-replay.js";
import type { ChatPanel } from "./chat-panel.js";
import { rehydrateChatPanelFromTurns } from "./chat-renderer.js";
import type { ToolTallySnapshot } from "./footer/widgets.js";
import { lastTurnSummaryFromLedger, toolCountsFromLedger } from "./session-last-turn.js";
import type { TurnSummary } from "./status/index.js";

/** The orchestrator restores model context; the terminal must replay the same active path visibly. */
export function hydrateResumedSessionPresentation(
	session: SessionContract,
	panel: ChatPanel,
	readEntries: (id: string) => ReadonlyArray<SessionEntry>,
	setSummary: (summary: TurnSummary | null) => void,
	seedToolCounts?: (counts: ToolTallySnapshot) => void,
): void {
	const meta = session.current();
	if (!meta) return;
	const leaf = session.leafId(meta.id);
	const entries = readEntries(meta.id);
	const options = withContinuityReplay(entries, leaf === null ? {} : { activeLeafTurnId: leaf }, session);
	rehydrateChatPanelFromTurns(panel, entries, options);
	setSummary(lastTurnSummaryFromLedger(entries, { connection: meta.connection, model: meta.model }, leaf));
	seedToolCounts?.(toolCountsFromLedger(entries, leaf));
}
