// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Who started a submitted turn, as hooks and observers read it. An extension
 * that keeps run state across a prompt template's turns needs to tell an
 * operator's new prompt from PanCode's own continuation of a stopped turn: both
 * fire prompt_submit, turn_start and turn_end, and a continuation still runs
 * under the template's tool scope (WTF-P campaign, 2026-11-15).
 */
type TurnOriginKind = "operator" | "continuation" | "job" | "peer";

/**
 * A tool call as a continuation's hooks read it: the tool, its arguments
 * redacted and clipped, and how it settled (`unfinished` when the turn stopped
 * before it returned).
 */
export interface TurnToolCall {
	tool: string;
	args?: Record<string, unknown>;
	outcome: "ok" | "error" | "unfinished";
}

export interface TurnOrigin {
	origin: TurnOriginKind;
	/** A yolo continuation's place against its cap; the first continuation is 1. */
	continuation?: { index: number; cap: number };
	/** The prompt template whose tool scope bounds the turn, when one does. */
	template?: string;
	/**
	 * The last tool call the stopped turn made, on a continuation's
	 * prompt_submit only (WTF-P 0.8.3 B6). Turn metadata never carries it, so
	 * turn_start and turn_end do not see it.
	 */
	lastToolCall?: TurnToolCall;
}

/** The origin of a worker's answer the person passed on (`/share`, `--share`, `/oracle`): they sent it, the worker wrote it. */
export const WORKER_RESULT_ORIGIN = "worker result";

/** The origin of a turn the mail host starts for a notice of its own. */
export const MAIL_HOST_ORIGIN = "PanCode mail host";

/**
 * The heading of a user-role message PanCode sent by itself, from the `origin` its ledger entry records; undefined when
 * a person sent it: here (no origin), from an attached terminal, or by handing over an operator task or a worker's
 * result. The GUI and the session export print it, so neither shows such a message as the person's own request; the
 * terminal prints the origin.
 */
export function selfSentHeading(origin: string | undefined): string | undefined {
	if (origin === undefined || origin === WORKER_RESULT_ORIGIN || /^(?:attach|operator task) /u.test(origin))
		return undefined;
	if (origin === MAIL_HOST_ORIGIN) return "Sent by PanCode: mail notice";
	return `Sent by PanCode: ${origin.startsWith("job ") ? "scheduled loop" : origin.replace(/\s+/gu, " ").trim()}`;
}

type ScalarMetadata = Record<string, string | number | boolean>;

/** Flattened onto middleware metadata, which carries scalars only. */
export function turnOriginMetadata(origin: TurnOrigin | null): ScalarMetadata {
	if (origin === null) return {};
	return {
		turnOrigin: origin.origin,
		...(origin.continuation === undefined
			? {}
			: { turnContinuationIndex: origin.continuation.index, turnContinuationCap: origin.continuation.cap }),
		...(origin.template === undefined ? {} : { turnTemplate: origin.template }),
	};
}

export function turnOriginFromMetadata(metadata: Readonly<Record<string, unknown>> | undefined): TurnOrigin | null {
	const kind = metadata?.turnOrigin;
	if (kind !== "operator" && kind !== "continuation" && kind !== "job" && kind !== "peer") return null;
	const index = metadata?.turnContinuationIndex;
	const cap = metadata?.turnContinuationCap;
	const template = metadata?.turnTemplate;
	return {
		origin: kind,
		...(typeof index === "number" && typeof cap === "number" ? { continuation: { index, cap } } : {}),
		...(typeof template === "string" && template.length > 0 ? { template } : {}),
	};
}

/**
 * The label over a user-role message in a conversation a model summarizes, so a summary never says the person asked
 * for what an agent or PanCode wrote. Letters and spaces only, which is what the summarizer's splitter takes, and
 * never the origin itself: it carries ids that mean nothing to a later reader.
 */
export function userRowLabel(row: { origin?: unknown; operatorAuthored?: unknown; synthetic?: unknown }): string {
	if (row.synthetic === true) return "Sent by PanCode";
	const origin = typeof row.origin === "string" && row.operatorAuthored !== true ? row.origin : undefined;
	if (origin === WORKER_RESULT_ORIGIN) return "Worker result";
	if (selfSentHeading(origin) === undefined) return "User";
	return origin?.startsWith("mail from ") ? "Mail" : "Sent by PanCode";
}
