// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { PancodePulse, PULSE_SIZE } from "../shell/PancodeMark.js";
import { STATUS_GLYPHS, type StatusTone } from "./status-model.js";

export type { StatusTone } from "./status-model.js";
export { STATUS_GLYPHS as TONE_GLYPHS, toneForOutcome } from "./status-model.js";

export function StatusMark({
	tone = "neutral",
	glyph = STATUS_GLYPHS[tone],
	label,
	detail,
	title,
	live = false,
}: {
	tone?: StatusTone;
	/** A more specific state can share a tone, as queued and canceled do. */
	glyph?: string;
	label: string;
	detail?: string;
	title?: string;
	/**
	 * PanCode, a worker or a tool is doing this right now, so the mark carries the PanCode spinner instead of
	 * the tone's glyph. Pass it only for live work. A recorded or replayed state that merely reads
	 * "running" keeps its glyph, because a spinner would claim activity nothing is performing.
	 */
	live?: boolean;
}) {
	return (
		<span className="status-mark" data-tone={tone} data-live={live ? "yes" : undefined} title={title}>
			<span className="status-mark__glyph" aria-hidden="true">
				{live ? <PancodePulse size={PULSE_SIZE.inline} /> : glyph}
			</span>
			{label}
			{detail ? <span className="status-mark__detail">{detail}</span> : null}
		</span>
	);
}
