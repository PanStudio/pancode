// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { hostFramedTexts, neutralizeFraming, systemReminderBlock } from "../../core/reminder-framing.js";
import { loadFragments } from "../../lib/fragments/fragment-loader.js";
import { stripRowMarkers } from "../../lib/fragments/preconditions.js";

const VOICE_REGISTER_ID = "identity.voice-register";
/** Matches attach turn origins carrying the panvoice label, such as `attach pair c1 (panvoice)`. */
const VOICE_ORIGIN_RE = /^attach (?:(?:observer|approver|pair) )?[^\s()]+ \(panvoice\)$/u;

function voiceRegisterBody(): string {
	const fragment = loadFragments().byId.get(VOICE_REGISTER_ID);
	return fragment === undefined ? "" : stripRowMarkers(fragment.body).trim();
}

function carriesVoiceRegister(text: string, body: string): boolean {
	const framed = neutralizeFraming(body);
	return hostFramedTexts([{ role: "user", content: text }]).some((block) => block.includes(framed));
}

/** True when a turn origin names a PanVoice attach client and selects Panos's voice register. */
function isVoiceRegisterOrigin(origin: string | undefined): boolean {
	return origin !== undefined && VOICE_ORIGIN_RE.test(origin);
}

/**
 * The voice-register fragment body when `origin` selects it, or empty otherwise.
 * Loaded fresh only when selected so non-voice turns pay no disk read and a
 * fragment edit applies on the next request.
 */
export function voiceRegisterForOrigin(origin: string | undefined): string {
	return isVoiceRegisterOrigin(origin) ? voiceRegisterBody() : "";
}

/**
 * Panos's voice register for one turn or side question, framed as the host's
 * own reminder ahead of the operator's words. The system prompt is untouched
 * and its cached prefix with it (#422). Idempotent when `text` already carries
 * the voice-register reminder.
 */
export function withVoiceRegister(text: string): string {
	const body = voiceRegisterBody();
	if (body.length === 0 || carriesVoiceRegister(text, body)) return text;
	return `${systemReminderBlock([body])}\n\n${text}`;
}

/** Frame `text` in Panos's voice register when `origin` selects it; otherwise return `text` unchanged. */
export function withVoiceRegisterForOrigin(text: string, origin: string | undefined): string {
	return isVoiceRegisterOrigin(origin) ? withVoiceRegister(text) : text;
}
