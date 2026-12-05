// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Theme-scoped OKLCH motion painters.
 *
 * Every SGR color emitted for motion lives here under `src/interactive/theme/`, reading its
 * endpoints dynamically from `roleRgb(theme, role)` so `adaptPalette` contrast solutions and
 * unknown-background host-ink fallbacks apply automatically. Static fallbacks return plain
 * semantic tokens whenever motion is disabled, color depth is 16/none/NO_COLOR, or the terminal
 * background is unknown.
 */

import { type Color, colorToOklch, mixColors, oklchColor, rgbColor, styleText } from "../../engine/tui.js";
import { easePancode, tuiMotionAllowed } from "../motion.js";
import { GLYPH } from "./glyphs.js";
import { type PaintMods, type PancodeTheme, type PancodeToken, roleRgb } from "./tokens.js";

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });
// Guard RTL / Arabic / Hebrew text so per-grapheme ANSI wraps never disrupt terminal bidi shaping.
const RTL_OR_ARABIC = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/u;

/** True when `theme` can paint 24-bit OKLCH motion ramps (truecolor + known terminal background). */
export function hasTruecolorMotionPalette(theme: PancodeTheme): boolean {
	return theme.truecolor && roleRgb(theme, "wordmark") !== null;
}

function roleColor(theme: PancodeTheme, role: PancodeToken): Color | null {
	if (!theme.truecolor) return null;
	const rgb = roleRgb(theme, role);
	return rgb === null ? null : rgbColor(rgb[0], rgb[1], rgb[2]);
}

function liftOklchLightness(color: Color, deltaL: number): Color {
	const lch = colorToOklch(color);
	return oklchColor(Math.min(0.96, Math.max(0.05, lch.l + deltaL)), lch.c * 0.85, lch.h);
}

/**
 * Three-facet cool PanCode brand-spectrum shimmer (Brand Emerald -> OKLCH Teal bridge -> Brand Azure)
 * sweeping at constant font weight across a short active status phrase.
 *
 * Never toggles bold per character and never adds warm amber to healthy working states.
 */
export function paintBrandShimmer(
	theme: PancodeTheme,
	text: string,
	phase: number,
	baseRole: PancodeToken = "fieldValue",
): string {
	if (text.length === 0) return "";
	if (!tuiMotionAllowed() || !theme.truecolor || RTL_OR_ARABIC.test(text)) return theme.fg(baseRole, text);
	const base = roleColor(theme, baseRole);
	const pan = roleColor(theme, "wordmark");
	const code = roleColor(theme, "wordmarkCode");
	if (base === null || pan === null || code === null) return theme.fg(baseRole, text);

	const graphemes = Array.from(GRAPHEME_SEGMENTER.segment(text), ({ segment }) => segment);
	const halfBand = 5.5;
	const pad = 6;
	const normalized = ((phase % 1) + 1) % 1;
	const head = normalized * (graphemes.length + pad * 2) - pad;
	let out = "";
	for (let index = 0; index < graphemes.length; index += 1) {
		const grapheme = graphemes[index] as string;
		const distance = Math.abs(index - head);
		if (distance > halfBand) {
			out += styleText(grapheme, { fg: base }, "truecolor");
			continue;
		}
		const envelope = 0.5 * (1 + Math.cos((Math.PI * distance) / halfBand));
		const spectrumPos = (index - head + halfBand) / (halfBand * 2);
		const accent = mixColors(pan, code, spectrumPos, "oklch");
		const mixed = mixColors(base, accent, envelope, "oklch");
		out += styleText(grapheme, { fg: mixed }, "truecolor");
	}
	return out;
}

/**
 * One-shot perceptual OKLCH transition between two semantic roles using PanCode's easing curve.
 * Settles identically to `theme.style(toRole, text, mods)` once `progress >= 1` or when static.
 */
export function paintRoleTransition(
	theme: PancodeTheme,
	text: string,
	fromRole: PancodeToken,
	toRole: PancodeToken,
	progress: number,
	mods: Omit<PaintMods, "fg"> = {},
): string {
	if (text.length === 0) return "";
	const clamped = Math.max(0, Math.min(1, progress));
	if (!tuiMotionAllowed() || !theme.truecolor || clamped >= 1 || fromRole === toRole) {
		return theme.style(toRole, text, mods);
	}
	const from = roleColor(theme, fromRole);
	const to = roleColor(theme, toRole);
	if (from === null || to === null) return theme.style(toRole, text, mods);
	if (clamped <= 0) return theme.style(fromRole, text, mods);
	const mixed = mixColors(from, to, easePancode(clamped), "oklch");
	return styleText(
		text,
		{
			fg: mixed,
			...(mods.bold === true ? { bold: true } : {}),
			...(mods.italic === true ? { italic: true } : {}),
			...(mods.underline === true ? { underline: true } : {}),
			...(mods.dim === true ? { dim: true } : {}),
			...(mods.inverse === true ? { inverse: true } : {}),
		},
		"truecolor",
	);
}

export interface RailSweepOptions {
	fromRole: PancodeToken;
	toRole: PancodeToken;
	/** 0..1 progress of the one-shot OKLCH tone crossfade between `fromRole` and `toRole`. */
	toneProgress: number;
	/** 0..1 position of a single arrival light pass across `totalWidth`, or `null` when idle. */
	sweepPhase: number | null;
	glyph?: string;
	bold?: boolean;
}

/**
 * Paint a segment of a structural rail with a one-shot OKLCH tone transition and optional
 * single-pass Emerald -> Teal -> Azure arrival sweep. Never loops; falls back cleanly to static
 * role paint outside truecolor or when reduced motion is active.
 */
export function paintRailSweep(
	theme: PancodeTheme,
	columns: number,
	offset: number,
	totalWidth: number,
	options: RailSweepOptions,
): string {
	const count = Math.max(0, Math.floor(columns));
	if (count === 0) return "";
	const glyph = options.glyph ?? GLYPH.laneRule;
	const bold = options.bold ?? true;
	const toneT = Math.max(0, Math.min(1, options.toneProgress));
	const sweep = options.sweepPhase;
	if (!tuiMotionAllowed() || !theme.truecolor) {
		return theme.style(options.toRole, glyph.repeat(count), { bold });
	}
	const from = roleColor(theme, options.fromRole);
	const to = roleColor(theme, options.toRole);
	if (from === null || to === null) return theme.style(options.toRole, glyph.repeat(count), { bold });
	if (sweep === null && (toneT <= 0 || toneT >= 1 || options.fromRole === options.toRole)) {
		return theme.style(toneT <= 0 ? options.fromRole : options.toRole, glyph.repeat(count), { bold });
	}
	const pan = roleColor(theme, "wordmark");
	const code = roleColor(theme, "wordmarkCode");
	const base = toneT <= 0 ? from : toneT >= 1 ? to : mixColors(from, to, easePancode(toneT), "oklch");
	if (sweep === null || pan === null || code === null) {
		return styleText(glyph.repeat(count), { fg: base, ...(bold ? { bold: true } : {}) }, "truecolor");
	}
	const band = 9;
	const span = Math.max(1, totalWidth);
	const head = Math.max(0, Math.min(1, sweep)) * (span + band * 2) - band;
	let out = "";
	for (let index = 0; index < count; index += 1) {
		const column = offset + index;
		const distance = Math.abs(column - head);
		if (distance > band) {
			out += styleText(glyph, { fg: base, ...(bold ? { bold: true } : {}) }, "truecolor");
			continue;
		}
		const envelope = 0.5 * (1 + Math.cos((Math.PI * distance) / band));
		const local = (column - head + band) / (band * 2);
		const wave = mixColors(pan, code, local, "oklch");
		out += styleText(
			glyph,
			{ fg: mixColors(base, wave, envelope, "oklch"), ...(bold ? { bold: true } : {}) },
			"truecolor",
		);
	}
	return out;
}

/**
 * One-shot cold-boot diagonal OKLCH lightness sheen across the block PAN/CODE wordmark,
 * with a subtle warm ∀-bar glint on the inverted-A crossbar of PAN. Returns `null` when static
 * (reduced motion, non-truecolor, unknown ground, or `progress` outside `(0, 1)`), signalling
 * the caller to paint the exact static wordmark ramp.
 */
export function paintWelcomeSweep(
	theme: PancodeTheme,
	lines: readonly string[],
	progress: number,
	horizontal = false,
): string[] | null {
	if (!tuiMotionAllowed() || !theme.truecolor || progress <= 0 || progress >= 1) return null;
	const pan = roleColor(theme, "wordmark");
	const code = roleColor(theme, "wordmarkCode");
	if (pan === null || code === null) return null;
	const spark = roleColor(theme, "warning");
	const eased = easePancode(progress);
	const maxCols = lines.reduce((max, line) => Math.max(max, [...line].length), 0);
	const diagMax = maxCols + lines.length * 1.6;
	const head = eased * (diagMax + 12) - 6;
	const deltaL = colorToOklch(pan).l > 0.65 ? 0.16 : 0.2;

	return lines.map((line, rowIdx) => {
		if (line.trim() === "") return line;
		const chars = [...line];
		const rowU = rowIdx / Math.max(1, lines.length - 1);
		let out = "";
		for (let col = 0; col < chars.length; col += 1) {
			const glyph = chars[col] as string;
			if (glyph === " ") {
				out += " ";
				continue;
			}
			const baseU = horizontal ? col / Math.max(1, chars.length - 1) : rowU;
			const base = mixColors(pan, code, baseU, "oklch");
			const distance = Math.abs(col + rowIdx * 1.6 - head);
			if (distance > 6) {
				out += styleText(glyph, { fg: base }, "truecolor");
				continue;
			}
			const envelope = 0.5 * (1 + Math.cos((Math.PI * distance) / 6));
			const isForAllBar = !horizontal && rowIdx === 1 && col >= 6 && col <= Math.min(14, Math.floor(chars.length * 0.65));
			const lit =
				isForAllBar && spark !== null
					? mixColors(base, spark, envelope * 0.7, "oklch")
					: liftOklchLightness(base, envelope * deltaL);
			out += styleText(glyph, { fg: lit }, "truecolor");
		}
		return out;
	});
}
