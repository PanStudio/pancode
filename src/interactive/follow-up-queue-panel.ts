// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { tierPolicy, tierRevision } from "../core/presentation-tier.js";
import { formatQueueAge } from "../core/views/steering-format.js";
import type { Component } from "../engine/tui.js";
import { truncateToWidth, visibleWidth } from "../engine/tui.js";
import { sanitizeCallTargetText, sanitizeMultilineDisplayText } from "../lib/call-target/call-target.js";
import type { QueuedChatMessage } from "../session-control/chat-loop.js";
import { queueEntryMarks, queueSlotWord } from "./overlays/queue-navigator.js";
import { dotSep, GLYPH, type PancodeTheme, pancodeTheme, rule } from "./theme/index.js";
import { skinEpoch } from "./theme/tokens.js";

/** Cells kept between a row's text and what sits at its right edge. */
const RIGHT_GAP = 2;
/** A row's text keeps at least this many cells; keys that would leave it less drop first. */
const MIN_TEXT_CELLS = 12;
const HELD_WORDS = "held, nothing sent";

export interface FollowUpQueuePanel extends Component {
	setMessages(messages: ReadonlyArray<QueuedChatMessage>): void;
}

export interface FollowUpQueuePanelOptions {
	/** Action labels already formatted from the live binding manager. */
	getNavigateKey?: () => string | undefined;
	getSendNowKey?: () => string | undefined;
	/** The overlay holding the keyboard, `closed` when the composer has it. */
	getOverlayState?: () => string;
	/** No run is going to take the queue, so it waits for the operator (#447). */
	isHeld?: () => boolean;
	now?: () => number;
}

/** Sanitized one-line display text for an attributed peer message (never raw expanded payload or controls). */
function peerDisplay(message: QueuedChatMessage): string {
	return sanitizeMultilineDisplayText(message.display?.text ?? message.text)
		.text.replace(/\s+/gu, " ")
		.trim();
}

/** Fit `text` to `width`, dropping the ellipsis suffix when the ellipsis itself cannot fit (ASCII on 1–2 cells). */
function fitLine(text: string, width: number): string {
	const ellipsis = visibleWidth(GLYPH.ellipsis) <= width ? GLYPH.ellipsis : "";
	return truncateToWidth(text, width, ellipsis, false);
}

/** The steer wears the user's glyph in the action tone; a message for later wears the queued glyph. */
function slotGlyph(theme: PancodeTheme, message: QueuedChatMessage): string {
	return queueSlotWord(message) === "steer" ? theme.fg("attention", GLYPH.user) : theme.fg("body", GLYPH.queued);
}

/** `left` cut with `…` to leave room for `right` at the row's right edge; `right` drops when the text would starve. */
function edgeRow(left: string, right: string, width: number): string {
	const rightWidth = visibleWidth(right);
	if (rightWidth === 0 || width - rightWidth - RIGHT_GAP < MIN_TEXT_CELLS) {
		return fitLine(left, width);
	}
	const room = width - rightWidth - RIGHT_GAP;
	const shown = fitLine(left, room);
	return `${shown}${" ".repeat(Math.max(RIGHT_GAP, width - visibleWidth(shown) - rightWidth))}${right}`;
}

const NO_ROWS: string[] = [];

/**
 * Control strip above the composer for the actionable steering queue. The transcript's live preview tail owns
 * operator prompt words; this panel avoids repeating them. Compact shows only a held warning with the review hint;
 * Standard shows the held rule and attributed peer rows; Detailed adds compact metadata-only rows (`#n`, slot/marks,
 * age) for up to three actionable entries plus peer attribution and `+N more`.
 */
export function createFollowUpQueuePanel(options: FollowUpQueuePanelOptions = {}): FollowUpQueuePanel {
	let messages: QueuedChatMessage[] = [];
	let dirty = true;
	let cachedWidth = 0;
	let cachedKey: string | undefined;
	let cachedLines: string[] = [];

	const render = (width: number): string[] => {
		if (messages.length === 0) return NO_ROWS;
		const overlay = options.getOverlayState?.() ?? "closed";
		const now = (options.now ?? Date.now)();
		const held = options.isHeld?.() === true;
		const policy = tierPolicy();
		// The waits are part of the key where they show: a cache over the last queue change froze them at that age.
		const key = [
			skinEpoch(),
			tierRevision(),
			overlay,
			held,
			options.getNavigateKey?.(),
			options.getSendNowKey?.(),
			...(policy.queueRowDetail ? messages.map((message) => formatQueueAge(now - message.enqueuedAt)) : []),
		].join("|");
		if (!dirty && cachedWidth === width && cachedKey === key) return cachedLines;
		cachedLines = overlay === "queue-navigator" ? [] : lines(width, overlay, held, now);
		cachedWidth = width;
		cachedKey = key;
		dirty = false;
		return cachedLines;
	};

	const lines = (width: number, overlay: string, held: boolean, now: number): string[] => {
		const theme = pancodeTheme();
		const policy = tierPolicy();
		const safe = Math.max(1, width);
		// These are composer keys, so they say nothing while an overlay owns the keyboard.
		const navigate = overlay === "closed" ? options.getNavigateKey?.() : undefined;
		const sendNow = overlay === "closed" ? options.getSendNowKey?.() : undefined;
		const review = `${navigate && navigate.length > 0 ? navigate : "/help"} review`;
		const keyHint = (text: string): string => theme.fg("keyboardHint", text);
		const separator = dotSep(theme);
		const head = messages[0];
		if (head === undefined) return [];

		if (policy.queueRows === 0) {
			// The top composer rail already renders `› N queued` at compact; keep the above-editor row only while held,
			// omitting repeated prompt text now owned by the transcript preview tail.
			if (!held) return [];
			const left = [
				`${slotGlyph(theme, head)} ${theme.fg("body", `${messages.length} queued`)}`,
				theme.fg("warning", HELD_WORDS),
			].join(separator);
			return [edgeRow(left, overlay === "closed" ? keyHint(review) : "", safe)];
		}

		// When not held, the top composer rail directly beneath already owns `› N queued · <key> review`,
		// so omit the redundant `Queue N` header rule and save a vertical row. Keep the header while held,
		// showing only the send-now key (the top composer rail still owns `<key> review`).
		const rows: string[] = [];
		if (held) {
			const title = `Queue ${messages.length}`;
			const titleWidth = visibleWidth(`${title} ${GLYPH.sep} ${HELD_WORDS}`) + 2;
			const sendNowHint = overlay === "closed" && sendNow && sendNow.length > 0 ? `${sendNow} send now` : "";
			const showSendNow = sendNowHint.length > 0 && titleWidth + visibleWidth(sendNowHint) + 6 <= safe;
			const heading = `${theme.style("sectionHeading", title, { bold: true })}${separator}${theme.fg("warning", HELD_WORDS)}`;
			rows.push(
				rule(theme, safe, {
					left: heading,
					leftRaw: true,
					...(showSendNow
						? { right: keyHint(sendNowHint), rightRaw: true, rightTail: theme.fg("divider", GLYPH.rule) }
						: {}),
				}),
			);
		}
		if (!policy.queueRowDetail) {
			// Standard omits ordinary local text rows (owned by the transcript preview tail) and keeps attributed peer rows.
			const peerMessages = messages.filter(
				(message): message is QueuedChatMessage & { origin: string } => message.origin !== undefined,
			);
			for (const message of peerMessages.slice(0, policy.queueRows)) {
				const glyph = slotGlyph(theme, message);
				const origin = sanitizeCallTargetText(message.origin);
				const text = peerDisplay(message);
				const body =
					text.length > 0
						? `${theme.fg("annotation", `${origin}:`)} ${theme.fg("body", text)}`
						: theme.fg("annotation", origin);
				rows.push(fitLine(`${glyph} ${body}`, safe));
			}
			const hiddenPeers = peerMessages.length - policy.queueRows;
			if (hiddenPeers > 0) rows.push(fitLine(`  ${theme.fg("annotation", `+${hiddenPeers} more`)}`, safe));
			return rows;
		}
		for (const [index, message] of messages.slice(0, policy.queueRows).entries()) {
			const glyph = slotGlyph(theme, message);
			const num = theme.fg("annotation", `#${message.shortId ?? index + 1}`);
			const mode = `${queueSlotWord(message)}${queueEntryMarks(message)}`;
			const modeText = queueSlotWord(message) === "steer" ? theme.fg("attention", mode) : theme.fg("body", mode);
			const age = theme.fg("annotation", formatQueueAge(now - message.enqueuedAt));
			if (message.origin !== undefined) {
				const origin = sanitizeCallTargetText(message.origin);
				const text = peerDisplay(message);
				const peerTail =
					text.length > 0
						? `${theme.fg("annotation", `${origin}:`)} ${theme.fg("body", text)}`
						: theme.fg("annotation", origin);
				rows.push(edgeRow(`${glyph} ${num} ${modeText}  ${peerTail}`, age, safe));
			} else {
				rows.push(edgeRow(`${glyph} ${num} ${modeText}`, age, safe));
			}
		}
		const hidden = messages.length - policy.queueRows;
		if (hidden > 0) rows.push(fitLine(`  ${theme.fg("annotation", `+${hidden} more`)}`, safe));
		return rows;
	};

	return {
		setMessages(nextMessages): void {
			messages = [...nextMessages];
			dirty = true;
		},
		render,
		invalidate(): void {
			dirty = true;
		},
	};
}
