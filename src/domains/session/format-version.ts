// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Session format admission, checked before every resume.
 *
 * This build reads exactly one format. A session from a newer PanCode is
 * refused because this build would silently drop whatever that build
 * understood, and resuming would write the truncated reading back over the
 * original. Any other version is not a session this build wrote.
 */

import { CURRENT_SESSION_FORMAT_VERSION } from "../../engine/session.js";
import { UnreadableSessionError } from "./compaction/session-entries.js";
import type { SessionMeta } from "./contract.js";

export { CURRENT_SESSION_FORMAT_VERSION };

const SAFE_SESSION_ID = /^[\w-]{1,128}$/u;

function formatVersionValue(version: unknown): string {
	if (version === undefined) return "none";
	if (typeof version === "number" && Number.isFinite(version)) return String(version);
	return "invalid";
}

/** Fixed-category reason and full message when a session's format version is not readable by this build. */
export function sessionFormatVersionIssue(
	meta: Pick<SessionMeta, "id" | "sessionFormatVersion">,
	sessionPath: string,
): { reason: string; message: string; newer: boolean } | null {
	// meta.json is read without a schema, so the field can be missing or of any type.
	const version: unknown = meta.sessionFormatVersion;
	if (version === CURRENT_SESSION_FORMAT_VERSION) return null;
	if (typeof version === "number" && Number.isFinite(version) && version > CURRENT_SESSION_FORMAT_VERSION) {
		const reason = `session was written by a newer PanCode (format version ${version}, this build reads version ${CURRENT_SESSION_FORMAT_VERSION})`;
		return {
			reason,
			message: `${reason}: ${sessionPath}. Upgrade PanCode to resume this session.`,
			newer: true,
		};
	}
	const reason = `session metadata has an unsupported format version (expected ${CURRENT_SESSION_FORMAT_VERSION}, got ${formatVersionValue(version)})`;
	const removeCommand =
		typeof meta.id === "string" && SAFE_SESSION_ID.test(meta.id)
			? `pancode session remove ${meta.id}`
			: "pancode session remove <id>";
	return {
		reason,
		message: `${reason}: ${sessionPath}. Remove it with \`${removeCommand}\`.`,
		newer: false,
	};
}

export function checkSessionFormatVersion(meta: SessionMeta, sessionPath: string): void {
	const issue = sessionFormatVersionIssue(meta, sessionPath);
	if (issue !== null) throw new UnreadableSessionError(sessionPath, issue.reason, issue.message);
}
