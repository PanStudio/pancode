// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { memo } from "react";
import type { SessionSnapshot } from "../../contracts/sessions.js";
import type { Client } from "../api/client.js";
import { Explained } from "../telemetry/Explained.js";
import { contextMeter } from "./overview-model.js";
import type { PaneView } from "./pane-model.js";
import {
	useContextLedger,
	useSessionCapabilities,
	useSessionTelemetry,
	useSessionUsage,
	useTelemetrySession,
} from "./session-telemetry.js";
import type { Spend } from "./session-usage-model.js";
import { chipFigures, contextFigure, quotaChip, sessionSpend } from "./session-usage-model.js";
import "./usage-panel.css";

const RING = 2 * Math.PI * 6;
const SOURCE_TITLE: Record<Spend["source"], string> = {
	telemetry: "PanCode's telemetry figures for this chat",
	none: "The recorded cost for this chat",
};

/**
 * The top bar's live readout: how full the window is, a provider window close to its limit, and what the chat
 * has spent. The figures are the ones the pane shows, from the same reads; the quota chip opens the Usage view.
 */
export const TelemetryChips = memo(function TelemetryChips({
	client,
	sessionId,
	state,
	turns,
	onOpen,
}: {
	client: Client;
	sessionId: string;
	state: SessionSnapshot["state"];
	turns: SessionSnapshot["turns"];
	onOpen: (view: PaneView, trigger: string) => void;
}) {
	const open = state === "open";
	const capabilities = useSessionCapabilities(client, sessionId, open);
	const ledger = useContextLedger(client, sessionId, open && !!capabilities.data?.context);
	const usage = useSessionUsage(client, sessionId, open && !!capabilities.data?.telemetry);
	const telemetryUsage = useSessionTelemetry(client, sessionId, "usage");
	// The live hint's ledger carries the same server displays as the ledger read (#434).
	const live = telemetryUsage?.context;
	const meter = ledger.data ? contextMeter(ledger.data) : live ? contextMeter(live) : null;
	const cold = useTelemetrySession(client, sessionId, true);
	const context = telemetryUsage?.session?.context ?? cold.data?.context;
	const spend = sessionSpend({
		usage: usage.data,
		live: turns.at(-1)?.status === "running" || !usage.data || usage.isPlaceholderData ? telemetryUsage : undefined,
		cold: cold.data,
	});
	const figures = chipFigures(spend);
	const share = meter ? contextFigure(context?.share, meter.figure) : null;
	// A task that is not open has no live ledger: its ring is the last reading it retained, and says so.
	const lastKnown = !open;
	// A parked task's cached quota reading may already have reset, so only an open task warns.
	const quota = open ? quotaChip(usage.data) : null;
	const contextId = `${sessionId}-chip-context`;
	const quotaId = `${sessionId}-chip-quota`;
	const spendId = `${sessionId}-chip-spend`;
	return (
		<>
			{meter ? (
				<div
					id={contextId}
					className="wb-chip wb-chip--meter"
					data-tone={lastKnown ? "neutral" : meter.tone}
					title={lastKnown ? `${meter.text} · last known` : meter.text}
				>
					<svg className="wb-ring" viewBox="0 0 16 16" aria-hidden="true">
						<circle cx="8" cy="8" r="6" className="wb-ring__track" />
						<circle
							cx="8"
							cy="8"
							r="6"
							className="wb-ring__fill"
							strokeDasharray={`${(meter.percent / 100) * RING} ${RING}`}
						/>
					</svg>
					<span className="wb-chip__label">Context</span>
					{share === null ? (
						<span className="sr-only">{meter.text}</span>
					) : share.fromShare ? (
						<Explained client={client} label="Context share" value={share.text} factRef={context?.share.ref ?? null} />
					) : (
						<span>{share.text}</span>
					)}
					{lastKnown ? <span className="wb-chip__qualifier">last known</span> : null}
				</div>
			) : null}
			{quota ? (
				<button
					id={quotaId}
					type="button"
					className="wb-chip wb-chip--figure wb-chip--quota"
					data-tone={quota.tone}
					title={quota.title}
					onClick={() => onOpen("usage", quotaId)}
				>
					<span>{quota.text}</span>
				</button>
			) : null}
			{figures.cost !== null || figures.tokens !== null ? (
				<div id={spendId} className="wb-chip wb-chip--figure" title={SOURCE_TITLE[spend.source]}>
					{figures.tokens !== null ? (
						<span className="wb-chip__value">
							<Explained client={client} label="Tokens" value={figures.tokens} factRef={spend.refs.tokens} />
						</span>
					) : null}
					{figures.cost !== null ? (
						<span className="wb-chip__value">
							<Explained client={client} label="Cost" value={figures.cost} factRef={spend.refs.cost} />
						</span>
					) : null}
				</div>
			) : null}
		</>
	);
});
