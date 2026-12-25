// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { randomUUID } from "node:crypto";
import { boundedText } from "../../../contracts/session-projection.js";
import { BudgetBlock, MemoryCapture } from "../../../contracts/session-telemetry.js";
import { Provenance, TurnDetails, Usage } from "../../../contracts/sessions.js";
import { isTranscriptNoticeKey, TRANSCRIPT_NOTICE_KIND } from "../../../contracts/transcript-notice.js";
import {
	ACP_AGENT_META_KEY,
	ACP_BUDGET_META_KEY,
	ACP_MEMORY_CAPTURE_META_KEY,
	ACP_NOTICE_META_KEY,
	ACP_REPLAY_META_KEY,
	ACP_SELF_SENT_META_KEY,
	ACP_SELF_TURN_META_KEY,
	ACP_SESSION_META_KEY,
	ACP_TURN_META_KEY,
	ACP_USAGE_META_KEY,
} from "../../../contracts/wire.js";
import { AcpProtocolError } from "../../pancode/http-shims.js";
import { AppProblem, cleanSchema } from "../../services/problem.js";
import type { Entry } from "../child-entry.js";
import { FrameFault } from "../child-lifecycle.js";
import { acpProblem, record } from "../client.js";
import { projectConfigOptions } from "../session-config.js";
import { projectTelemetryValue, sessionInfoTitle, sessionUpdateTelemetry } from "../telemetry.js";
import { findToolCall, projectToolCall } from "../tool-content.js";
import { selfTurnChanged } from "./job-projection.js";
import { moveTo, resetTimeline, type TimelineHost } from "./timeline.js";
import { nextTurn } from "./turn-life.js";
import { begin, finishReplay } from "./turn-slots.js";

/** The Supervisor members the session/update projection reads and writes. */
export interface SessionUpdateHost extends TimelineHost {
	notice(entry: Entry, value: string): void;
}

/** A time a ledger recorded, as the replay carried it; anything that is not a readable instant is no time at all. */
function recordedInstant(value: unknown): string | null {
	if (typeof value !== "string" || value.length > 64) return null;
	const ms = Date.parse(value);
	return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

export function update(host: SessionUpdateHost, entry: Entry, value: unknown) {
	const params = record(value),
		update = record(params.update),
		meta = record(params._meta);
	const metadataUpdate =
		update.sessionUpdate === "usage_update" ||
		update.sessionUpdate === "plan" ||
		update.sessionUpdate === "current_mode_update" ||
		update.sessionUpdate === "config_option_update" ||
		update.sessionUpdate === "session_info_update" ||
		update.sessionUpdate === "available_commands_update";
	// session/new can send metadata before its response binds the server's ID.
	if (metadataUpdate && !entry.bound && params.sessionId !== entry.id) return;
	if (entry.work?.kind === "moving" && !entry.work.arrived && params.sessionId !== entry.id)
		moveTo(host, entry, params.sessionId);
	if (params.sessionId !== entry.id)
		throw new FrameFault("foreign session", "ACP update has a different session identity.");
	if (update.sessionUpdate === "current_mode_update") {
		const autonomy = entry.client.modeUpdate(entry.id, update.currentModeId);
		host.publish({
			type: "session.telemetry",
			payload: { resource: entry.id, revision: host.revision(entry.id), telemetry: { autonomy } },
		});
	}
	// Startup notices arrive as session metadata, not reply text (`src/acp/server.ts`).
	const sessionNotice = record(record(update._meta)[ACP_NOTICE_META_KEY]);
	if (update.sessionUpdate === "session_info_update" && typeof sessionNotice.text === "string")
		host.notice(entry, sessionNotice.text);
	// A rename from another client of this session, or by the engine itself. A title equal to the held label is a
	// repeat or an echo and publishes nothing.
	const title = sessionInfoTitle(update);
	if (title !== undefined && title !== (host.snapshot(entry.id).label ?? null))
		host.publish({
			type: "session.labelled",
			payload: { resource: entry.id, revision: host.revision(entry.id), label: title },
		});
	// The list itself is read on demand; the counter only tells a client its copy is stale.
	if (update.sessionUpdate === "available_commands_update")
		host.publish({
			type: "session.telemetry",
			payload: {
				resource: entry.id,
				revision: host.revision(entry.id),
				telemetry: { commandsRevision: (host.snapshot(entry.id).telemetry?.commandsRevision ?? 0) + 1 },
			},
		});
	const selfTurn = record(record(update._meta)[ACP_SELF_TURN_META_KEY]);
	if (typeof selfTurn.open === "boolean")
		selfTurnChanged(
			host,
			entry,
			"self-turn",
			selfTurn.open,
			selfTurn.cancelled === true,
			selfTurn.error === undefined ? undefined : acpProblem(new AcpProtocolError("The turn failed.", selfTurn.error)),
		);
	const telemetry = sessionUpdateTelemetry(update);
	if (telemetry)
		host.publish({
			type: "session.telemetry",
			payload: { resource: entry.id, revision: host.revision(entry.id), telemetry },
		});
	if (update.sessionUpdate === "config_option_update") {
		const options = projectConfigOptions(update.configOptions);
		if (options === undefined) throw new AppProblem("upstream_acp", "PanCode omitted session configuration.");
		const connection = record(meta[ACP_SESSION_META_KEY]).connection;
		const config = {
			...entry.client.config,
			options,
			...(connection === null || (typeof connection === "string" && connection.length <= 128) ? { connection } : {}),
		};
		entry.client.config = config;
		host.publish({
			type: "session.configured",
			payload: { resource: entry.id, revision: host.revision(entry.id), config },
		});
	}
	if (metadataUpdate || entry.resuming) return;
	const replayMeta = record(meta[ACP_REPLAY_META_KEY]);
	const replay = replayMeta.turn;
	const replayId = `replay-${replay}`;
	const replayed = typeof replay === "number" && Number.isInteger(replay) && replay > 0;
	const rebasing = entry.work?.kind === "moving" || entry.work?.kind === "switching";
	// Late history of a branch change that failed or timed out: nothing waits for it, so it opens nothing.
	if (replayed && entry.bound && !rebasing) return;
	// Only the replay itself shows the agent took the switch. It can still refuse one after a notice or a job's frame.
	if (replayed && entry.work?.kind === "switching" && !entry.work.arrived) resetTimeline(host, entry);
	if (replayed && replayId !== entry.turn.turnId) {
		finishReplay(host, entry);
		const stopReason =
			typeof replayMeta.stopReason === "string" &&
			["end_turn", "cancelled", "error", "refusal", "max_tokens", "max_turn_requests"].includes(replayMeta.stopReason)
				? replayMeta.stopReason
				: "end_turn";
		const startedAt = recordedInstant(replayMeta.startedAt);
		const finishedAt = startedAt === null ? null : recordedInstant(replayMeta.finishedAt);
		const recorded = { stopReason, finishedAt };
		if (!begin(host, entry, "", { kind: "replaying", turnId: replayId, recorded }, 0, 0, startedAt))
			throw new FrameFault("replay during a turn", "ACP replayed history into a turn that is running.");
	}
	if (entry.turn.kind === "replaying" && meta[ACP_TURN_META_KEY] !== undefined) {
		const details = cleanSchema(TurnDetails, record(meta[ACP_TURN_META_KEY]), { clone: true });
		if (details !== undefined) entry.turn = nextTurn(entry.turn, { kind: "record", recorded: { details } });
	}
	if (entry.turn.kind === "replaying" && meta[ACP_USAGE_META_KEY] !== undefined) {
		const usage = cleanSchema(Usage, meta[ACP_USAGE_META_KEY]);
		if (usage !== undefined) entry.turn = nextTurn(entry.turn, { kind: "record", recorded: { usage } });
	}
	const { turnId } = entry.turn;
	if (turnId === null) throw new FrameFault("no active turn", "ACP update arrived without a turn.");
	const origin = entry.turn.kind === "replaying" ? ("replay" as const) : ("live" as const);
	const attribution = meta[ACP_AGENT_META_KEY];
	const provenance = attribution === undefined ? undefined : cleanSchema(Provenance, attribution);
	if (attribution !== undefined && provenance === undefined)
		throw new FrameFault("attribution", "ACP agent attribution is invalid.");
	const common = {
		resource: entry.id,
		revision: host.revision(entry.id),
		turnId,
		origin,
		...(provenance ? { provenance } : {}),
	};
	const kind = update.sessionUpdate;
	if (kind === "agent_message_chunk" || kind === "agent_thought_chunk" || kind === "user_message_chunk") {
		const content = record(update.content);
		if (content.type !== "text" || typeof content.text !== "string")
			throw new FrameFault("non-text chunk", "ACP message is not a text chunk.");
		if (kind === "agent_message_chunk" && meta[ACP_NOTICE_META_KEY] !== undefined) {
			// A yolo continuation is part of the turn it continues, so it stands in that turn's transcript.
			if (isTranscriptNoticeKey(record(meta[ACP_NOTICE_META_KEY]).key)) {
				host.publish({
					type: "turn.tool",
					payload: {
						resource: entry.id,
						revision: host.revision(entry.id),
						item: {
							id: `${turnId}:notice:${randomUUID()}`,
							turnId,
							sequence: 0,
							kind: "notice",
							toolKind: TRANSCRIPT_NOTICE_KIND,
							text: boundedText(content.text, 16384).trim(),
							status: "completed",
							origin,
						},
					},
				});
				return;
			}
			host.notice(entry, content.text);
			// A ceiling stop also stands as state until the turn moves again, so the
			// banner can offer the raise while the request is parked (#424).
			if (meta[ACP_BUDGET_META_KEY] !== undefined) {
				const { version: _version, ...block } = record(meta[ACP_BUDGET_META_KEY]);
				const budget = projectTelemetryValue(BudgetBlock, block);
				host.publish({
					type: "session.telemetry",
					payload: { resource: entry.id, revision: host.revision(entry.id), telemetry: { budget } },
				});
			}
			// An operator memory capture stands as the session's latest chip until the next one (or its own action).
			if (meta[ACP_MEMORY_CAPTURE_META_KEY] !== undefined) {
				const memoryCapture = projectTelemetryValue(MemoryCapture, record(meta[ACP_MEMORY_CAPTURE_META_KEY]));
				host.publish({
					type: "session.telemetry",
					payload: { resource: entry.id, revision: host.revision(entry.id), telemetry: { memoryCapture } },
				});
			}
			return;
		}
		const heading = kind === "user_message_chunk" ? meta[ACP_SELF_SENT_META_KEY] : undefined;
		host.publish({
			type: kind === "agent_message_chunk" ? "turn.text" : kind === "agent_thought_chunk" ? "turn.thought" : "turn.user",
			payload: {
				...common,
				text: boundedText(content.text, 16384),
				...(typeof heading === "string" ? { heading: boundedText(heading, 256) } : {}),
			},
		});
		return;
	}
	if (kind === "tool_call" || kind === "tool_call_update") {
		if (typeof update.toolCallId !== "string" || update.toolCallId.length > 128)
			throw new AppProblem("upstream_acp", "ACP tool identity is invalid.");
		const previous = findToolCall(host.snapshot(entry.id).timeline, turnId, update.toolCallId);
		const item = projectToolCall(update, update.toolCallId, meta, previous, turnId, origin, provenance);
		host.publish({ type: "turn.tool", payload: { resource: entry.id, revision: host.revision(entry.id), item } });
		return;
	}
	// A `sessionUpdate` kind this build does not know is a newer engine, not a
	// broken one: the spec's union grows, and the day it does, throwing here
	// would take `failTurn` -> `retireDetached` and kill a live session's
	// child mid-turn over a frame the UI would not have drawn anyway. Drop it
	// and say so. Note the sharp line: a MALFORMED frame of a kind this method
	// does handle (a chunk that is not text, a tool call with no id) still
	// throws above, because there continuing means projecting something no
	// contract describes.
	console.error(`[pancode:gui] dropped an unrecognized ACP sessionUpdate kind on session ${entry.id}`);
}
