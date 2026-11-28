// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

export interface LineReader {
	write(chunk: Buffer): void;
	/** Split bytes kept while held; stops again if `hold` turns true. */
	resume(): void;
	/** Bytes read from the pipe and not yet delivered as a line. */
	heldBytes(): number;
	/** An unterminated line is pending, which a closed pipe leaves truncated. */
	truncated(): boolean;
	takeRemainder(): string | null;
}

/**
 * Bounded line reader. readline would buffer an unterminated line without
 * limit, so lines are split here and anything past the lane ceiling is
 * discarded before it can be parsed or retained. Lines are cut on raw bytes
 * and decoded whole, so a multibyte character split across two pipe chunks
 * arrives intact. While `hold` answers true the rest of the current chunk
 * stays unsplit: pausing the pipe cannot take back bytes it already delivered,
 * so they wait here as bytes rather than as parsed frames.
 */
export function createLineReader(
	maxBytes: number,
	onLine: (line: string, bytes: number) => void,
	onOversize: () => void,
	hold: () => boolean = () => false,
): LineReader {
	let pieces: Buffer[] = [];
	let pieceBytes = 0;
	let discarding = false;
	// Chunks kept unsplit while held, oldest first. Node resumes a paused
	// child stdout itself once the child exits, so more can arrive here.
	let held: Buffer[] = [];
	let heldLength = 0;

	function split(chunk: Buffer): void {
		let start = 0;
		while (start < chunk.length) {
			if (hold()) {
				held.push(chunk.subarray(start));
				heldLength += chunk.length - start;
				return;
			}
			const newline = chunk.indexOf(0x0a, start);
			if (newline < 0) {
				const rest = chunk.length - start;
				if (discarding) return;
				if (pieceBytes + rest > maxBytes) {
					pieces = [];
					pieceBytes = 0;
					discarding = true;
					return;
				}
				pieces.push(chunk.subarray(start));
				pieceBytes += rest;
				return;
			}
			const bytes = pieceBytes + newline - start;
			if (discarding) {
				discarding = false;
				onOversize();
			} else if (bytes > maxBytes) {
				onOversize();
			} else {
				const last = chunk.subarray(start, newline);
				const line = pieces.length === 0 ? last.toString("utf8") : Buffer.concat([...pieces, last]).toString("utf8");
				pieces = [];
				pieceBytes = 0;
				start = newline + 1;
				onLine(line, bytes + 1);
				continue;
			}
			pieces = [];
			pieceBytes = 0;
			start = newline + 1;
		}
	}

	return {
		write(chunk: Buffer): void {
			if (held.length === 0) {
				split(chunk);
				return;
			}
			held.push(chunk);
			heldLength += chunk.length;
		},
		resume(): void {
			const chunks = held;
			held = [];
			heldLength = 0;
			// A chunk that holds again leaves the rest queued behind it, in order.
			for (const chunk of chunks) {
				if (held.length === 0) {
					split(chunk);
					continue;
				}
				held.push(chunk);
				heldLength += chunk.length;
			}
		},
		heldBytes: () => heldLength + pieceBytes,
		truncated: () => pieceBytes > 0 || discarding,
		takeRemainder(): string | null {
			const remainder = discarding || pieceBytes === 0 ? null : Buffer.concat(pieces).toString("utf8");
			pieces = [];
			pieceBytes = 0;
			discarding = false;
			return remainder;
		},
	};
}
