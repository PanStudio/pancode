// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * pi-ai formats an HTTP error from the parsed JSON body and keeps only its first
 * 4000 characters. PanCode's fetch wrapper sees the same response first, so the
 * discarded tail can be restored when the captured body provably is the one the
 * SDK truncated. Anything else leaves the SDK diagnostic unchanged.
 */
import { redactCommandOutputSecrets } from "../lib/secrets/redact.js";
import { redactSecretString } from "../lib/secrets/redaction.js";

const SDK_BODY_CHARS = 4000;
const SDK_MARKER = /\.\.\. \[truncated (\d+) chars\]/u;
/** Bounds both the capture read and the restored diagnostic kept in the ledger. */
const MAX_RESTORED_ERROR_BODY_CHARS = 65_536;
const MAX_CAPTURE_BYTES = 4 * 1024 * 1024;

/**
 * Pass a non-2xx response body through to the SDK without cloning or awaiting
 * it, reporting the full UTF-8 body once the SDK finishes reading it (or null
 * when the body exceeds the capture bound).
 */
export function observeErrorBody(response: Response, onBody: (body: string | null) => void): Response {
	if (response.ok || response.body === null) return response;
	const decoder = new TextDecoder();
	let text = "";
	let bytes = 0;
	let overflow = false;
	const stream = response.body.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				controller.enqueue(chunk);
				if (overflow) return;
				bytes += chunk.byteLength;
				// A body too large to hold cannot be compared exactly; keep the SDK text.
				if (bytes > MAX_CAPTURE_BYTES) {
					overflow = true;
					text = "";
					return;
				}
				text += decoder.decode(chunk, { stream: true });
			},
			flush() {
				onBody(overflow ? null : text + decoder.decode());
			},
		}),
	);
	return new Response(stream, {
		status: response.status,
		statusText: response.statusText,
		headers: response.headers,
	});
}

export function restoreTruncatedErrorBody(message: string, capturedBody: string | null): string {
	if (capturedBody === null) return message;
	const marker = SDK_MARKER.exec(message);
	if (marker === null || marker.index < SDK_BODY_CHARS) return message;
	let parsed: unknown;
	try {
		parsed = JSON.parse(capturedBody);
	} catch {
		return message;
	}
	const start = marker.index - SDK_BODY_CHARS;
	const kept = message.slice(start, marker.index);
	const dropped = Number(marker[1]);
	// The openai SDK exposes the body's `error` member when present, else the body.
	const nested = typeof parsed === "object" && parsed !== null ? (parsed as { error?: unknown }).error : undefined;
	for (const candidate of [nested, parsed]) {
		if (typeof candidate !== "object" || candidate === null) continue;
		const full = JSON.stringify(candidate).trim();
		if (full.length - SDK_BODY_CHARS !== dropped || !full.startsWith(kept)) continue;
		const sanitized = redactCommandOutputSecrets(redactSecretString(full));
		const restored =
			sanitized.length > MAX_RESTORED_ERROR_BODY_CHARS
				? `${sanitized.slice(0, MAX_RESTORED_ERROR_BODY_CHARS)}... [truncated ${sanitized.length - MAX_RESTORED_ERROR_BODY_CHARS} chars]`
				: sanitized;
		return `${message.slice(0, start)}${restored}${message.slice(marker.index + marker[0].length)}`;
	}
	return message;
}
