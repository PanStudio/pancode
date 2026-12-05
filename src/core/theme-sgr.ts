// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { ColorDepth } from "./terminal-preferences.js";
import { isSemanticRole, type RoleState, roleDimsWithoutColor, type SemanticRole } from "./theme-roles.js";
import {
	ANSI16,
	type PancodeToken as NamedColorToken,
	type PaletteColor,
	paletteProjection,
	type Rgb,
	type ThemeBackground,
} from "./theme-token-hex.js";

/**
 * The one place palette colors become SGR parameters. A paint request is a pair, a foreground, a background, either
 * or both, and its answer carries the exact parameters that close it, so a span ends what it opened instead of a full
 * reset that would strip the color from the rest of a row.
 */
export interface SgrColor {
	/** The palette family, which picks the depth 16 entry; absent for an operator's own `#rrggbb`. */
	readonly name?: PaletteColor;
	readonly rgb: Rgb;
	readonly xterm: number;
	/** An unskinned palette projection uses terminal-owned ink when the ground is unknown. */
	readonly useHostInk?: boolean;
}
interface SgrPair {
	readonly fg?: PaletteColor | SgrColor;
	readonly bg?: PaletteColor | SgrColor;
	/** A mark and a label can share a palette family; only the mark gets the host hue on unknown ground. */
	readonly fgRole?: SemanticRole | NamedColorToken;
	readonly state?: RoleState;
	readonly bold?: boolean;
}
/** SGR parameters without the `ESC [` and `m`; empty when the pair paints nothing at this depth. */
export interface Sgr {
	readonly open: string;
	readonly close: string;
}

/** These roles paint identity or structural marks, not information-bearing words. */
const PALETTE_MARKS = new Set<SemanticRole | NamedColorToken>([
	"border",
	"separator",
	"divider",
	"gutter",
	"quoteRail",
	"transcriptRule",
	"listMarker",
	"scrollMarker",
	"composerRail",
	"attentionRail",
	"meterFill",
	"activityLow",
	"activityMedium",
	"activityHigh",
	"meterFree",
	"meterReserve",
	"meterSystem",
	"meterTools",
	"meterResults",
	"meterAgents",
	"meterSkills",
	"meterMemory",
	"meterProject",
	"meterConversation",
	"toolGlyph",
	"wordmark",
	"wordmarkCode",
	"frame",
	"frameStrong",
]);
/** A bare palette family has no role to distinguish a label from a mark. Keep only mark-only inks in color. */
const MARK_ONLY_INKS = new Set<PaletteColor>(["border", "divider", "meterTrack", "cyanDeep"]);

/** Backgrounds PanCode paints behind text. Any other background in a pair is the selection badge's inverse pair. */
export const OWNED_BACKGROUNDS: ReadonlySet<PaletteColor> = new Set<PaletteColor>([
	"surface",
	"selectionSurface",
	"yoloSurface",
]);

// The cube's levels are not evenly spaced, so rounding on a linear scale lands a shade lighter and can lose the contrast
// the color was chosen to hold.
const XTERM_CUBE_LEVELS = [0, 95, 135, 175, 215, 255] as const;
/** The nearest entry of the 6x6x6 xterm cube. */
export function rgbXterm(rgb: Rgb): number {
	const cube = (channel: number): number => {
		let nearest = 0;
		let best = Number.POSITIVE_INFINITY;
		for (const [index, level] of XTERM_CUBE_LEVELS.entries()) {
			const away = Math.abs(level - channel);
			if (away < best) {
				best = away;
				nearest = index;
			}
		}
		return nearest;
	};
	return 16 + 36 * cube(rgb[0]) + 6 * cube(rgb[1]) + cube(rgb[2]);
}

export function hexRgb(hex: string): Rgb {
	return [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16)) as unknown as Rgb;
}

function project(color: PaletteColor | SgrColor, background: ThemeBackground | null): SgrColor {
	if (typeof color !== "string") return color;
	const [hex, xterm] = paletteProjection(color, background);
	return {
		name: color,
		rgb: hexRgb(hex),
		xterm,
		useHostInk: true,
	};
}

/** An operator's own color at depth 16: the nearest ANSI hue, or the terminal foreground when it has little hue. */
function ansiHue([red, green, blue]: Rgb): string {
	const max = Math.max(red, green, blue);
	const min = Math.min(red, green, blue);
	if (max === 0 || (max - min) / max < 0.25) return "39";
	const span = max - min;
	const hue =
		max === red
			? (((green - blue) / span) * 60 + 360) % 360
			: max === green
				? ((blue - red) / span) * 60 + 120
				: ((red - green) / span) * 60 + 240;
	if (hue < 20 || hue >= 330) return "31";
	if (hue < 70) return "33";
	if (hue < 160) return "32";
	if (hue < 200) return "36";
	if (hue < 260) return "34";
	return "35";
}

function hostForeground(name: PaletteColor, { fgRole, state, bold }: SgrPair): string {
	const canDim = !bold && state !== "error" && state !== "warning" && state !== "success";
	const mark = fgRole === undefined ? MARK_ONLY_INKS.has(name) : PALETTE_MARKS.has(fgRole);
	if (mark) {
		const slot = ANSI16[name].sgr;
		return !canDim && slot === "39;2" ? "39" : slot;
	}
	const quiet =
		fgRole !== undefined && isSemanticRole(fgRole)
			? roleDimsWithoutColor(fgRole, state)
			: name.endsWith("Supporting") || name.endsWith("Subdued");
	return canDim && quiet ? "39;2" : "39";
}

function slotSgr(open: string): Sgr {
	return { open, close: open === "39;2" ? "22;39" : "39" };
}

function foreground(color: SgrColor, depth: ColorDepth, scheme: ThemeBackground | null, pair: SgrPair): Sgr {
	if (depth === "none") return { open: "", close: "" };
	if (scheme === null && color.useHostInk && color.name !== undefined) return slotSgr(hostForeground(color.name, pair));
	if (depth === "16") {
		const slot = color.name === undefined ? undefined : ANSI16[color.name];
		const sgr = slot === undefined ? ansiHue(color.rgb) : ((scheme === "dark" ? slot.dark : undefined) ?? slot.sgr);
		return slotSgr(sgr);
	}
	return {
		open: depth === "truecolor" ? `38;2;${color.rgb[0]};${color.rgb[1]};${color.rgb[2]}` : `38;5;${color.xterm}`,
		close: "39",
	};
}

function backgroundSgr(color: SgrColor, depth: ColorDepth, scheme: ThemeBackground | null): Sgr {
	// A fixed surface could hide nested text in the terminal's own ink. With no known ground or usable palette,
	// leave the row transparent and distinguish the selection band by underline.
	if (scheme === null || depth === "none" || depth === "16") {
		return color.name === "selectionSurface" ? { open: "4", close: "24" } : { open: "", close: "" };
	}
	return {
		open: depth === "truecolor" ? `48;2;${color.rgb[0]};${color.rgb[1]};${color.rgb[2]}` : `48;5;${color.xterm}`,
		close: "49",
	};
}

/**
 * Opening and closing parameters for one paint request at one depth. `background` is the terminal background the
 * palette is projected for (`null` when unknown). The badge pair (`onSelection` on `selectionBadge`) is inverse with
 * bold at depth 16, at depth none and on an unknown background, where its ink measured 3.95:1.
 */
export function sgrFor(pair: SgrPair, depth: ColorDepth, background: ThemeBackground | null): Sgr {
	const bg = pair.bg === undefined ? undefined : project(pair.bg, background);
	if (bg !== undefined && (bg.name === undefined || !OWNED_BACKGROUNDS.has(bg.name))) {
		if (depth === "none") return { open: "1;7", close: "22;27" };
		if (depth === "16" || background === null) return { open: "1;7", close: "27;22" };
	}
	const parts = [
		...(pair.fg === undefined ? [] : [foreground(project(pair.fg, background), depth, background, pair)]),
		...(bg === undefined ? [] : [backgroundSgr(bg, depth, background)]),
	].filter((part) => part.open.length > 0);
	return { open: parts.map((part) => part.open).join(";"), close: parts.map((part) => part.close).join(";") };
}
