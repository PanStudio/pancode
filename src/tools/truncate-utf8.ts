// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

export function byteLength(text: string): number {
	return Buffer.byteLength(text, "utf8");
}

/** True when `text` encodes to at most `maxBytes` UTF-8 bytes, without scanning strings longer than `maxBytes`. */
export function fitsUtf8Bytes(text: string, maxBytes: number): boolean {
	if (maxBytes < 0) return false;
	if (text.length * 3 <= maxBytes) return true;
	if (text.length > maxBytes) return false;
	return Buffer.byteLength(text, "utf8") <= maxBytes;
}

/** Longest valid UTF-8 prefix of `text` fitting within `maxBytes` bytes. */
export function utf8Prefix(text: string, maxBytes: number): string {
	if (maxBytes <= 0 || text.length === 0) return "";
	if (fitsUtf8Bytes(text, maxBytes)) return text;
	let sliceEnd = Math.min(text.length, maxBytes);
	if (sliceEnd < text.length) {
		const last = text.charCodeAt(sliceEnd - 1);
		if (last >= 0xd800 && last <= 0xdbff) sliceEnd += 1;
	}
	const buf = Buffer.from(sliceEnd === text.length ? text : text.slice(0, sliceEnd), "utf8");
	let end = Math.min(maxBytes, buf.byteLength);
	while (end > 0 && end < buf.byteLength && ((buf[end] ?? 0) & 0xc0) === 0x80) end -= 1;
	return buf.subarray(0, end).toString("utf8");
}

/** Longest valid UTF-8 suffix of `text` fitting within `maxBytes` bytes. */
export function utf8Suffix(text: string, maxBytes: number): string {
	if (maxBytes <= 0 || text.length === 0) return "";
	if (fitsUtf8Bytes(text, maxBytes)) return text;
	let sliceStart = Math.max(0, text.length - maxBytes);
	if (sliceStart > 0) {
		const first = text.charCodeAt(sliceStart);
		if (first >= 0xdc00 && first <= 0xdfff) sliceStart -= 1;
	}
	const buf = Buffer.from(sliceStart === 0 ? text : text.slice(sliceStart), "utf8");
	if (buf.byteLength <= maxBytes) return buf.toString("utf8");
	let start = buf.byteLength - maxBytes;
	while (start < buf.byteLength && ((buf[start] ?? 0) & 0xc0) === 0x80) start += 1;
	return buf.subarray(start).toString("utf8");
}

export function truncateUtf8(text: string, maxBytes: number, marker: string): string {
	if (fitsUtf8Bytes(text, maxBytes)) return text;
	return `${utf8Prefix(text, maxBytes)}${marker}`;
}
