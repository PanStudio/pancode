// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { hostFramedTexts, neutralizeFraming, systemReminderBlock } from "../../core/reminder-framing.js";
import { loadFragments } from "../../lib/fragments/fragment-loader.js";
import { stripRowMarkers } from "../../lib/fragments/preconditions.js";

const VOICE_REGISTER_ID = "identity.voice-register";
const VOICE_ORIGIN_RE = /^attach (?:(?:observer|approver|pair) )?[^\s()]+ \(panvoice\)$/u;

function voiceRegisterBody(): string {
	const fragment = loadFragments().byId.get(VOICE_REGISTER_ID);
	return fragment === undefined ? "" : stripRowMarkers(fragment.body).trim();
}

function carriesVoiceRegister(text: string, body: string): boolean {
	const framed = neutralizeFraming(body);
	return hostFramedTexts([{ role: "user", content: text }]).some((block) => block.includes(framed));
}

/**
 * The voice-register fragment body when `origin` selects it (and `text` does not already carry it), or empty.
 * Loaded only when selected so non-voice turns pay no disk read and edits apply on the next request.
 */
export function voiceRegisterForOrigin(origin: string | undefined, text?: string): string {
	if (origin === undefined || !VOICE_ORIGIN_RE.test(origin)) return "";
	const body = voiceRegisterBody();
	return body.length > 0 && (text === undefined || !carriesVoiceRegister(text, body)) ? body : "";
}

/**
 * Frame `text` in Panos's voice register as a host reminder ahead of the operator's words, leaving the cached system
 * prompt untouched (#422). Idempotent when `text` already carries the voice-register reminder.
 */
export function withVoiceRegister(text: string): string {
	const body = voiceRegisterBody();
	if (body.length === 0 || carriesVoiceRegister(text, body)) return text;
	return `${systemReminderBlock([body])}\n\n${text}`;
}

/** Frame `text` in Panos's voice register when `origin` selects it; otherwise return `text` unchanged. */
export function withVoiceRegisterForOrigin(text: string, origin: string | undefined): string {
	return origin !== undefined && VOICE_ORIGIN_RE.test(origin) ? withVoiceRegister(text) : text;
}
