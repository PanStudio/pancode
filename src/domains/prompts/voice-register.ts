// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { systemReminderBlock } from "../../core/reminder-framing.js";
import { loadFragments } from "../../lib/fragments/fragment-loader.js";
import { stripRowMarkers } from "../../lib/fragments/preconditions.js";

/**
 * Panos's voice register for one turn or side question, framed as the host's
 * own reminder ahead of the operator's words. A turn origin never reaches the
 * model, so the surface that knows a request is meant for the ear (attach, for
 * PanVoice) frames it here; the system prompt is untouched and its cached
 * prefix with it (#422). Loaded fresh on each call so a fragment edit shows on
 * the next request.
 */
export function withVoiceRegister(text: string): string {
	const fragment = loadFragments().byId.get("identity.voice-register");
	const body = fragment === undefined ? "" : stripRowMarkers(fragment.body).trim();
	return body.length === 0 ? text : `${systemReminderBlock([body])}\n\n${text}`;
}
