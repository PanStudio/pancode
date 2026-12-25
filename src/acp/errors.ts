// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { join } from "node:path";
import { brokenLink } from "../core/broken-link.js";
import type { CallFailureRecord } from "../core/call-failure.js";
import { issuesKind, SettingsValidationError, settingsFailureHeadline } from "../core/settings-issues.js";
import { pancodeConfigPath } from "../core/xdg.js";
import { redactAllSecrets } from "../lib/secrets/redact.js";
import type { AcpErrorDetail } from "./types.js";
import { ACP_ERROR_META_KEY } from "./types.js";

export class AcpError extends Error {
	readonly code: string;
	readonly data?: unknown;

	constructor(code: string, message: string, data?: unknown) {
		super(message);
		this.name = "AcpError";
		this.code = code;
		this.data = data;
	}
}

export class AcpProtocolError extends AcpError {
	constructor(message: string, data?: unknown) {
		super("acp_protocol_error", message, data);
		this.name = "AcpProtocolError";
	}
}

export class AcpTimeoutError extends AcpError {
	constructor(message: string, data?: unknown) {
		super("acp_timeout", message, data);
		this.name = "AcpTimeoutError";
	}
}

export class AcpProcessError extends AcpError {
	constructor(message: string, data?: unknown) {
		super("acp_process_error", message, data);
		this.name = "AcpProcessError";
	}
}

/** A peer that needs its own sign-in before it opens a session; `loginCommand` is what the operator runs once. */
export class AcpAuthRequiredError extends AcpError {
	constructor(
		message: string,
		readonly loginCommand: string,
	) {
		super("acp_auth_required", message, { loginCommand });
		this.name = "AcpAuthRequiredError";
	}
}

/**
 * Upper bound on any `error.message` this process puts on the wire. A JSON-RPC
 * message is operator-facing prose, not a payload: an unbounded one lets a
 * provider response, a file body, or a stack walk cross the protocol boundary.
 */
const ACP_MAX_ERROR_MESSAGE_CHARS = 256;

/**
 * The `error.message` a failed prompt turn carries when nothing typed says why. A provider or engine failure body is
 * text this process never authored: it can name an absolute path, a URL with credentials, or a token, and stdout is
 * the one channel the client parses. The client branches on `data._meta`'s `turn_failed` code; the original prose
 * goes to the diagnostics sink (stderr) instead.
 */
const ACP_TURN_FAILED_MESSAGE = "the prompt turn failed";

/** Why a turn failed and what to do, from the typed failure record alone: an editor shows its user nothing else. */
export function acpTurnFailedMessage(failure: CallFailureRecord | undefined, connection?: string): string {
	if (failure === undefined || failure.stage === "harness" || failure.errorClass === "credential_refused")
		return ACP_TURN_FAILED_MESSAGE;
	const { stage, httpStatus, errorClass } = failure;
	const route = connection ?? "the selected connection";
	const configure = connection === undefined ? "`pancode configure`" : `\`pancode configure --id ${connection}\``;
	const answer = httpStatus === null ? "" : ` (HTTP ${httpStatus})`;
	const again = "then send the message again";
	if (stage === "auth")
		return `The sign-in for ${route} ${httpStatus === null ? "is missing or expired" : `was not accepted${answer}`}. Set it with ${configure}, ${again}.`;
	if (errorClass === "usage_limit_reached")
		return `The usage limit of ${route} is reached${answer}. Wait until it resets or choose another model, ${again}.`;
	if (httpStatus === 429)
		return `The provider limits how fast ${route} may ask${answer}. Wait a moment or choose another model, ${again}.`;
	if (httpStatus !== null && httpStatus >= 500)
		return `The provider behind ${route} failed on its side${answer}. Wait a moment or choose another model, ${again}.`;
	if (httpStatus !== null)
		return `The provider behind ${route} rejected the request${answer}. Choose another model or check ${configure}, ${again}.`;
	if (stage !== "transport") return ACP_TURN_FAILED_MESSAGE;
	return `${errorClass === "timeout" ? `${route} did not answer in time` : `The connection to ${route} failed or dropped`}. Check that its server runs or choose another model, ${again}.`;
}

/**
 * The `error.message` an unclassified handler failure always carries, for the
 * same reason as the turn-failed message above: the thrower did not choose
 * this text, so nothing bounds what it might disclose.
 */
export const ACP_INTERNAL_ERROR_MESSAGE = "internal error";

/**
 * The `error.message` an unregistered method always carries. The method name is
 * peer-controlled text, and a bounded copy of peer text is still peer text on a
 * channel where every message is authored by this process. The client already
 * knows which method it called, so echoing it back buys nothing and the frame
 * says only that the method is not served; `data._meta` carries
 * `method_not_found`.
 */
export const ACP_METHOD_NOT_FOUND_MESSAGE = "method not found";

/**
 * The JSON-RPC code of the `session_limit` refusal. One process hosts one session, so an opener sent while another
 * is hosted is not an invalid parameter; ACP claims -32000 and -32002 of the server range, and this is PanCode's own.
 */
export const ACP_SESSION_LIMIT_CODE = -32010;

/** `_meta` key carrying PanCode's machine-readable error detail (CONTRACT C001 §0). */

/** Version of the `pancode/error` payload shape. */
const ACP_ERROR_META_VERSION = 1;

/**
 * Machine-readable failure detail. `code` is a closed-set string the client
 * branches on; `reason` and `supported` are the two optional refinements the
 * profile defines (admission reason, supported protocol versions).
 */

/**
 * A failure whose JSON-RPC code and machine-readable detail the thrower chooses.
 * The transport serializes it verbatim; anything else it catches becomes an
 * `internal_error` with a bounded message and no stack.
 */
export class AcpRequestError extends Error {
	constructor(
		readonly rpcCode: number,
		message: string,
		readonly detail: AcpErrorDetail,
	) {
		super(message);
		this.name = "AcpRequestError";
	}
}

/** A request named a session that does not exist, so ACP wants -32002 and the requested id back (#113). */
export function unknownSession(sessionId: string): AcpRequestError {
	return new AcpRequestError(-32002, "unknown session", { code: "session_unknown", sessionId });
}

/** The same answer for a session that exists but is not active on this connection. */
export function sessionNotActive(sessionId: string, message: string): AcpRequestError {
	return new AcpRequestError(-32002, message, { code: "session_not_bound", sessionId });
}

/**
 * The answer when a domain could not load the operator's settings file, else null. An issue's own message can quote the
 * value, so only the file, the line and the key go on the wire, a secret pasted as a key masked; the whole diagnosis
 * goes to stderr and to `pancode doctor`.
 */
export function settingsRefusal(err: unknown): AcpRequestError | null {
	// No session opens while the settings, or their whole folder, are behind a link whose target is away.
	const link = brokenLink(join(pancodeConfigPath(), "settings.yaml"));
	if (link !== null)
		return new AcpRequestError(-32603, `${redactAllSecrets(link.message)}, then restart the agent from your editor.`, {
			code: "settings_invalid",
		});
	const cause = err instanceof Error ? err.cause : undefined;
	if (!(cause instanceof SettingsValidationError)) return null;
	const kind = issuesKind(cause.issues);
	const first = cause.issues[0];
	const more = cause.issues.length - 1;
	const where =
		kind !== "schema" || first === undefined
			? ""
			: `: ${first.unknownKey === true ? "unknown key " : ""}${redactAllSecrets(first.path)}${first.file !== undefined ? ` in ${first.file}:${first.line}` : ""}${more > 0 ? ` and ${more} more` : ""}`;
	return new AcpRequestError(
		-32603,
		`${settingsFailureHeadline(kind)}${where}. Run \`pancode doctor\` for the repair, then restart the agent from your editor.`,
		{ code: "settings_invalid" },
	);
}

/**
 * The only things that ever travel in a JSON-RPC `error.data` from this server:
 * one namespaced, versioned object, and the `sessionId` ACP defines for a
 * session that is not here. A strict ACP client that ignores `_meta` still sees
 * a conformant error, and nothing else can ride along.
 */
export function acpErrorData(detail: AcpErrorDetail): { sessionId?: string; _meta: Record<string, unknown> } {
	return {
		...(detail.sessionId !== undefined ? { sessionId: detail.sessionId } : {}),
		_meta: {
			[ACP_ERROR_META_KEY]: {
				version: ACP_ERROR_META_VERSION,
				code: detail.code,
				...(detail.reason !== undefined ? { reason: detail.reason } : {}),
				...(detail.stage !== undefined ? { stage: detail.stage } : {}),
				...(detail.errorClass !== undefined ? { errorClass: detail.errorClass } : {}),
				...(detail.component !== undefined ? { component: detail.component } : {}),
				...(detail.supported !== undefined ? { supported: [...detail.supported] } : {}),
				...(detail.modelSelection !== undefined
					? { modelSelection: { ...detail.modelSelection, availableModels: [...detail.modelSelection.availableModels] } }
					: {}),
			},
		},
	};
}

/**
 * One bounded single-line message from any thrown value. Newlines are what turn
 * a message into a stack dump, so every run of whitespace collapses to one
 * space before the length bound applies.
 */
export function acpErrorMessage(value: unknown): string {
	const raw = value instanceof Error ? value.message : String(value);
	const collapsed = raw.replace(/\s+/g, " ").trim();
	if (collapsed.length <= ACP_MAX_ERROR_MESSAGE_CHARS) return collapsed;
	return `${collapsed.slice(0, ACP_MAX_ERROR_MESSAGE_CHARS - 1)}…`;
}
