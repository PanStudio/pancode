// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * Sudo and polkit/pkexec failures that happen because a command PanCode runs has no controlling terminal to prompt
 * for the operator's password. The agent's bash tool and the operator's `!` line both recognize them, so the match
 * lives here rather than in either surface.
 */
export const SUDO_PASSWORD_FAILURE =
	/sudo: a password is required|a terminal is required to read the password|no tty present and no askpass program specified|sudo: no password was provided|Interactive authentication required|Error executing command as another user: Not authorized/iu;
