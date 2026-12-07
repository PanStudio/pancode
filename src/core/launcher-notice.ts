// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * One-shot startup notice handed by a desktop launcher (Linux desktop entry, Windows Start Menu / Jump List)
 * when a launch falls back — for example, when a recent project folder no longer exists and PanCode opens in
 * the default folder instead. Consumed and deleted from `process.env` at boot so no tool command, peer pane,
 * or `/restart` handoff inherits it.
 */

export const LAUNCHER_NOTICE_ENV = "PANCODE_LAUNCHER_NOTICE";

const MAX_LAUNCHER_NOTICE_CHARS = 512;
const ESC_CHAR = String.fromCharCode(27);
const BEL_CHAR = String.fromCharCode(7);
const OSC_PATTERN = new RegExp(`${ESC_CHAR}\\][\\s\\S]*?(?:${BEL_CHAR}|${ESC_CHAR}\\\\|$)`, "g");
const CSI_PATTERN = new RegExp(`${ESC_CHAR}\\[[0-9:;<=>?]*[\\x20-\\x2f]*[@-~]`, "g");
const ESC_TWO_CHAR = new RegExp(`${ESC_CHAR}[@-Z\\\\-_]`, "g");
const FORMAT_CONTROL = /\p{Cf}/gu;

function stripControlChars(input: string): string {
	let out = "";
	let prevSpace = false;
	for (const char of input) {
		const code = char.codePointAt(0) ?? 0;
		if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) {
			if (!prevSpace) {
				out += " ";
				prevSpace = true;
			}
			continue;
		}
		out += char;
		prevSpace = char === " ";
	}
	return out;
}

function sanitizeLauncherNotice(raw: string | undefined): string | null {
	if (typeof raw !== "string") return null;
	const stripped = raw
		.replace(OSC_PATTERN, "")
		.replace(CSI_PATTERN, "")
		.replace(ESC_TWO_CHAR, "")
		.replace(FORMAT_CONTROL, "");
	const clean = stripControlChars(stripped).trim();
	if (!clean) return null;
	return clean.length > MAX_LAUNCHER_NOTICE_CHARS ? `${clean.slice(0, MAX_LAUNCHER_NOTICE_CHARS - 1)}\u2026` : clean;
}

/**
 * Read, sanitize, and immediately delete `PANCODE_LAUNCHER_NOTICE` from `env` so only the launched PanCode
 * window consumes it once.
 */
export function consumeLauncherNotice(env: NodeJS.ProcessEnv = process.env): string | null {
	const notice = sanitizeLauncherNotice(env[LAUNCHER_NOTICE_ENV]);
	Reflect.deleteProperty(env, LAUNCHER_NOTICE_ENV);
	return notice;
}
