// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { requestProse } from "../../core/request-prose.js";
import type { MiddlewareHookRegistration } from "./runtime.js";
import type { MiddlewareEffect } from "./types.js";
import { metadataNumber } from "./types.js";

/**
 * Bare sign-off and acknowledgement guard, packaged as a main-session turn_start hook.
 *
 * When the operator sends an unambiguous social closing or bare acknowledgement with no task
 * (such as "thanks", "thanks, that's all for now", "ok cool", or "bye"), lock tools so `finish`
 * and other tools cannot run on a zero-work turn and give the model a quiet request-tail reminder
 * to answer directly in one short phrase. Ambiguous go-aheads ("ok", "yes", "sounds good") are
 * never matched, so an operator advancing a pending step keeps the full tool surface.
 */

const SIGN_OFF_CUE_REGISTRATION_ID = "nudge.sign-off";
const SIGN_OFF_MAX_CHARS = 60;
const NONE: ReadonlyArray<MiddlewareEffect> = [];

const SIGN_OFF_REMINDER =
	"This message is a brief sign-off or acknowledgement with no task. Reply directly to the operator in one short phrase (2-8 words) and stop. Do not narrate and do not call finish or any other tool.";

const DISQUALIFYING_CHARS = /[?`/@:\d\r\n]/u;

const OPTIONAL_LEAD =
	/^(?:(?:ok(?:ay)?|alright|all\s+right|cool|great|nice|awesome|perfect|got\s+it|gotcha|sounds\s+good|ah|oh|hey|well|so|yep|yeah)[\s,]+)+/iu;

const THANKS_SIGN_OFF =
	/^(?:thanks?(?:\s+you)?|thank\s+you|thx|ty|cheers|appreciate\s+it|much\s+appreciated)(?:[\s,]+(?:so\s+much|a\s+lot|again|panos|mate|man|buddy|for\s+now|that'?s\s+(?:all|it)(?:\s+for\s+now)?|all\s+(?:good|done)(?:\s+for\s+now)?|we'?re\s+(?:good|done)(?:\s+for\s+now)?|nothing\s+else|have\s+a\s+good\s+one|take\s+care|see\s+(?:ya|you)|bye|goodbye))*$/iu;

const CLOSING_SIGN_OFF =
	/^(?:that'?s\s+(?:all|it)(?:\s+for\s+now)?|all\s+done(?:\s+for\s+now)?|done\s+for\s+now|nothing\s+else|we'?re\s+(?:good|done)(?:\s+for\s+now)?|all\s+good\s+for\s+now|bye|goodbye|see\s+(?:ya|you)(?:\s+later)?|catch\s+you\s+later|later|signing\s+off|peace\s+out)$/iu;

const CASUAL_ACK = /^(?:(?:ok(?:ay)?|alright|all\s+right)\s+cool|cool\s+cool|all\s+good)$/iu;

/** True when `raw` is an unambiguous bare sign-off, thanks, or casual double-acknowledgement with no task. */
export function isBareSignOff(raw: string): boolean {
	const trimmed = raw.trim();
	if (trimmed.length === 0 || trimmed.length > SIGN_OFF_MAX_CHARS) return false;
	if (DISQUALIFYING_CHARS.test(trimmed)) return false;
	const normalized = trimmed
		.replace(/[\u2018\u2019]/gu, "'")
		.replace(/[.!~,;…]+$/u, "")
		.replace(/\s+/gu, " ")
		.trim();
	if (normalized.length === 0) return false;
	if (CASUAL_ACK.test(normalized) || THANKS_SIGN_OFF.test(normalized) || CLOSING_SIGN_OFF.test(normalized)) {
		return true;
	}
	const stripped = normalized.replace(OPTIONAL_LEAD, "").trim();
	if (stripped.length === 0 || stripped === normalized) return false;
	return THANKS_SIGN_OFF.test(stripped) || CLOSING_SIGN_OFF.test(stripped);
}

export function createSignOffCueRegistration(): MiddlewareHookRegistration {
	return {
		id: SIGN_OFF_CUE_REGISTRATION_ID,
		description: "on an operator's bare sign-off or thanks turn, locks tools and reminds the model to reply briefly",
		hooks: ["turn_start"],
		evidence: "pattern:bare-sign-off@operator-request",
		evaluate(input): ReadonlyArray<MiddlewareEffect> {
			if (input.hook !== "turn_start") return NONE;
			const origin = input.metadata?.turnOrigin;
			if (input.metadata?.requestContinuation === true || (origin !== undefined && origin !== "operator")) return NONE;
			if (input.metadata?.turnStepPolicy === true) return NONE;
			if ((metadataNumber(input, "pendingSkillRequests") ?? 0) > 0) return NONE;
			if (!isBareSignOff(requestProse(input.text ?? ""))) return NONE;
			return [
				{ kind: "inject_reminder", severity: "info", audience: "model", message: SIGN_OFF_REMINDER },
				{ kind: "lock_tools" },
			];
		},
	};
}
