// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Read-only scrolling "What's new" release-notes page for interactive upgrades and `/whatsnew` (#54). */

import type { WhatsNewSection } from "../core/changelog.js";
import { readPancodeVersion } from "../core/package-root.js";
import { asciiOnly, screenReaderMode } from "../core/terminal-preferences.js";
import { isKeyRelease, matchesKey, type OverlayHandle, type TUI } from "../engine/tui.js";
import { appendNotice, type CommandOutputSink } from "./command-output.js";
import { buildResponsiveHint, ScrollingBody, showPancodeOverlayFrame } from "./overlay-frame.js";
import { markdownRows } from "./overlays/list-overlay-model.js";
import { GLYPH, pancodeTheme } from "./theme/index.js";

const RELEASE_TAG_BASE = "https://github.com/PanStudio/pancode/releases/tag/v";

interface OpenWhatsNewOverlayOptions {
	readonly to?: string;
	readonly noticeSink: CommandOutputSink;
	readonly onClose?: () => void;
}

class WhatsNewBody extends ScrollingBody {
	constructor(
		render: (width: number) => string[],
		requestRender: () => void,
		private readonly onClose?: () => void,
	) {
		super(render, requestRender);
	}

	override handleInput(data: string): void {
		if (isKeyRelease(data)) return;
		if (matchesKey(data, "escape") || matchesKey(data, "enter")) {
			this.onClose?.();
			return;
		}
		super.handleInput(data);
	}
}

function releaseTagUrl(version: string): string {
	return `${RELEASE_TAG_BASE}${version.replace(/^v/u, "")}`;
}

function renderWhatsNewLines(sections: ReadonlyArray<WhatsNewSection>, to: string, width: number): string[] {
	const theme = pancodeTheme();
	const lines: string[] = [];
	for (let index = 0; index < sections.length; index++) {
		const section = sections[index];
		if (!section) continue;
		if (index > 0) lines.push("");
		lines.push(theme.style("sectionHeading", `PanCode ${section.version}`, { bold: true }));
		lines.push(...markdownRows(section.markdown, width));
	}
	if (lines.length > 0) lines.push("");
	lines.push(theme.fg("annotation", `Full changelog: ${releaseTagUrl(to)}`));
	return lines;
}

function accessibleWhatsNewText(sections: ReadonlyArray<WhatsNewSection>, to: string): string {
	const parts = [
		`What's new in PanCode ${to}`,
		...sections.map((section) => `PanCode ${section.version}\n${section.markdown}`),
		`Full changelog: ${releaseTagUrl(to)}`,
	];
	return parts.join("\n\n");
}

/**
 * Mount the read-only "What's new" overlay, or append the same sections as one notice in
 * screen-reader or ASCII mode (#54). Esc or Enter closes; arrows and PgUp/PgDn scroll.
 */
export function openWhatsNewOverlay(
	tui: TUI,
	sections: ReadonlyArray<WhatsNewSection>,
	opts: OpenWhatsNewOverlayOptions,
): OverlayHandle | null {
	const to = opts.to ?? sections[0]?.version ?? readPancodeVersion();
	if (asciiOnly() || screenReaderMode()) {
		appendNotice("info", accessibleWhatsNewText(sections, to), opts.noticeSink);
		tui.requestRender();
		return null;
	}
	const body = new WhatsNewBody(
		(width) => renderWhatsNewLines(sections, to, width),
		() => tui.requestRender(),
		opts.onClose,
	);
	return showPancodeOverlayFrame(tui, body, {
		markerId: "whats-new",
		title: `What's new in PanCode ${to}`,
		adaptiveHeight: true,
		footerHint: (innerWidth) =>
			buildResponsiveHint([
				...(body.overflows()
					? [
							{ key: `${GLYPH.up}${GLYPH.down}`, verb: "scroll", critical: true },
							{ key: "PgUp/PgDn", verb: "page", short: "pg" },
						]
					: []),
				{ key: "Enter/Esc", verb: "close", short: "close", critical: true },
			])(innerWidth),
	});
}
