// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Small UTF-8 and control-character helpers shared by the ACP initialize handshake and wire bounds. */

export function utf8Bytes(value: string): number {
	return Buffer.byteLength(value, "utf8");
}

export function hasControlCharacters(value: string): boolean {
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) return true;
	}
	return false;
}
