// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { terminalBackground, terminalBackgroundColor, terminalColorVersion } from "../../core/terminal-background.js";
import { type ColorDepth, colorDepth } from "../../core/terminal-preferences.js";
import {
	DEFAULT_THEME_CONTEXT,
	isSemanticRole,
	projectsYolo,
	type RoleState,
	resolveRole,
	roleDimsWithoutColor,
	type SemanticRole,
	type ThemeContext,
} from "../../core/theme-roles.js";
import { hexRgb, OWNED_BACKGROUNDS, rgbXterm, type Sgr, type SgrColor, sgrFor } from "../../core/theme-sgr.js";
import {
	ANSI16,
	NAMED_TOKEN_COLOR,
	type PancodeToken as NamedColorToken,
	type PaletteColor,
	paletteProjection,
	TERMINAL_PALETTE,
	type ThemeBackground,
} from "../../core/theme-token-hex.js";
import { adaptPalette, type ProjectedColor } from "./contrast.js";

export type { ColorDepth } from "../../core/terminal-preferences.js";
export * from "../../core/theme-roles.js";
export type { Sgr } from "../../core/theme-sgr.js";
export type { ThemeBackground } from "../../core/theme-token-hex.js";
/** Semantic roles plus the named colors a roster member may configure. */
export type PancodeToken = SemanticRole | NamedColorToken;

const PALETTES = new Map<ThemeBackground | null, Record<PaletteColor, ProjectedColor>>();
let palettesVersion = terminalColorVersion();
let overrides: Record<string, { dark: string; light: string }> | undefined;
let epoch = 0;
/** Moves with a skin or a terminal background change; painted-row caches key on it. */
export function skinEpoch(): number {
	return epoch + terminalColorVersion();
}
export function setPaletteSkin(palette: typeof overrides): void {
	overrides =
		palette === undefined
			? undefined
			: Object.fromEntries(Object.entries(palette).map(([name, pair]) => [name, { ...pair }]));
	PALETTES.clear();
	epoch += 1;
}
/** Any SGR sequence; built from the escape code so the source carries no control character. */
const SGR_SEQUENCE = new RegExp(`${String.fromCharCode(27)}\\[[\\d;]*m`, "gu");
function palette(background: ThemeBackground | null): Record<PaletteColor, ProjectedColor> {
	if (palettesVersion !== terminalColorVersion()) {
		palettesVersion = terminalColorVersion();
		PALETTES.clear();
	}
	let colors = PALETTES.get(background);
	if (colors === undefined) {
		const projected = Object.fromEntries(
			(Object.keys(TERMINAL_PALETTE) as PaletteColor[]).map((name): [PaletteColor, ProjectedColor] => {
				const override = overrides?.[name]?.[background ?? "dark"];
				const [hex, xterm] = override === undefined ? paletteProjection(name, background) : [override, 0];
				const rgb = hexRgb(hex);
				return [name, { rgb, xterm: override === undefined ? xterm : rgbXterm(rgb) }];
			}),
		) as Record<PaletteColor, ProjectedColor>;
		// The reported color solves only the palette of the scheme it belongs to, so
		// a theme pinned to the other scheme keeps its declared projection.
		const reported = background !== null && background === terminalBackground() ? terminalBackgroundColor() : null;
		colors =
			reported === null || background === null
				? projected
				: adaptPalette(projected, reported, background, new Set(Object.keys(overrides ?? {}) as PaletteColor[]));
		PALETTES.set(background, colors);
	}
	return colors;
}

// A synchronous render scope also reaches theme callbacks made when a selector
// was constructed. It never persists autonomy in the application-wide theme.
let renderContext: ThemeContext = DEFAULT_THEME_CONTEXT;
export function withThemeContext<T>(context: ThemeContext, render: () => T): T {
	const previous = renderContext;
	renderContext = context;
	try {
		return render();
	} finally {
		renderContext = previous;
	}
}
/**
 * Desaturated, color-blind-safe 8-category palette for the context meter and
 * board (unknown, dark, light projections as `[hex, xterm]`). Every category
 * has a distinct hue with zero green-vs-teal pairs; accent teal stays reserved
 * for live and cached state.
 */
const CONTEXT_CATEGORY_PALETTE: Readonly<
	Partial<
		Record<SemanticRole, readonly [readonly [string, number], readonly [string, number], readonly [string, number]]>
	>
> = {
	meterSystem: [
		["#5c7fa3", 67],
		["#739ac4", 110],
		["#365a82", 24],
	],
	meterTools: [
		["#7c73a8", 103],
		["#9b90cc", 140],
		["#514785", 61],
	],
	meterAgents: [
		["#a06d94", 132],
		["#be89b2", 175],
		["#78446c", 96],
	],
	meterSkills: [
		["#b3745d", 131],
		["#d18d73", 173],
		["#8a4b35", 131],
	],
	meterProject: [
		["#a68e4d", 143],
		["#c4aa68", 179],
		["#7a6326", 94],
	],
	meterMemory: [
		["#709068", 65],
		["#8cad83", 108],
		["#44663d", 65],
	],
	meterConversation: [
		["#838d98", 102],
		["#a2adb8", 145],
		["#505a65", 59],
	],
	meterResults: [
		["#948377", 102],
		["#b3a194", 144],
		["#66574c", 59],
	],
};

/**
 * Interactive accent discipline overrides:
 * - Teal marks only the live and current thing (selection, running turn, composer).
 * - Tool verbs use body weight (neutral reading, non-bold).
 * - Blue stays for ids and links.
 */
const INTERACTIVE_ROLE_OVERRIDES: Readonly<
	Partial<Record<SemanticRole, { readonly color: PaletteColor; readonly bold: boolean }>>
> = {
	link: { color: "orangeReading", bold: false },
	citation: { color: "orangeSupporting", bold: false },
	skillIdentity: { color: "orangeReading", bold: false },
	workerIdentity: { color: "orangeReading", bold: true },
	toolCapability: { color: "orangeReading", bold: false },
	toolGlyph: { color: "neutralSupporting", bold: false },
	toolAction: { color: "neutralReading", bold: false },
	transcriptObserveAction: { color: "neutralReading", bold: false },
	transcriptKnowledgeAction: { color: "neutralReading", bold: false },
	transcriptExternalAction: { color: "neutralReading", bold: false },
	transcriptHelperAction: { color: "neutralReading", bold: false },
	shellAction: { color: "neutralReading", bold: false },
	dispatchAction: { color: "neutralReading", bold: false },
	shadowDispatchAction: { color: "neutralReading", bold: false },
	skillAction: { color: "neutralReading", bold: false },
	mcpAction: { color: "neutralReading", bold: false },
	extensionAction: { color: "neutralReading", bold: false },
	contextAction: { color: "neutralReading", bold: false },
	decisionAction: { color: "neutralReading", bold: false },
	artifactAction: { color: "neutralReading", bold: false },
};

function tokenStyle(token: PancodeToken, context: ThemeContext, state?: RoleState) {
	if (!isSemanticRole(token)) return { color: NAMED_TOKEN_COLOR[token], bold: false };
	if (state === undefined || state === "normal") {
		const override = INTERACTIVE_ROLE_OVERRIDES[token];
		if (override !== undefined) return override;
	}
	return resolveRole(token, context, state);
}

export const SGR_RESET = "\u001b[0m";
const SGR_DIM = "\u001b[2m";
export const SGR_BOLD = "\u001b[1m";
/** Normal intensity: ends bold and dim together. */
export const SGR_BOLD_OFF = "\u001b[22m";
export const SGR_ITALIC = "\u001b[3m";

/** End-of-sequence default foreground, including compound reset SGRs. */
function sgrResetsForeground(code: string): boolean {
	const values = code.slice(2, -1).split(";").map(Number);
	let reset = false;
	for (let index = 0; index < values.length; index += 1) {
		const value = values[index];
		if (value === 0 || value === 39) reset = true;
		else if (value === 38 || value === 48 || value === 58) {
			if (value === 38) reset = false;
			index += values[index + 1] === 2 ? 4 : values[index + 1] === 5 ? 2 : 0;
		} else if (value !== undefined && ((value >= 30 && value <= 37) || (value >= 90 && value <= 97))) reset = false;
	}
	return reset;
}

export interface PaintMods {
	fg?: PancodeToken;
	state?: RoleState;
	bg?: PancodeToken;
	bold?: boolean;
	italic?: boolean;
	underline?: boolean;
	dim?: boolean;
	/** Swap ink and ground. A colored mark fills the cell; terminal-default ink uses the terminal's inverse pair. */
	inverse?: boolean;
}

export interface PancodeTheme {
	readonly depth: ColorDepth;
	/** `depth === "truecolor"`, for painters that blend their own ramps. */
	readonly truecolor: boolean;
	readonly context: ThemeContext;
	paint(text: string, mods: PaintMods): string;
	/** The parameters `paint` opens with and the exact ones that close them, for spans that must not reset a row. */
	sgr(mods: PaintMods): Sgr;
	fg(token: PancodeToken, text: string, state?: RoleState): string;
	bg(token: PancodeToken, text: string): string;
	style(token: PancodeToken, text: string, mods?: Omit<PaintMods, "fg">): string;
	fgSequence(token: PancodeToken): string;
	/** Reading foreground resumes after inline resets, preserving syntax and backgrounds. */
	base(role: SemanticRole, text: string): string;
}

interface DepthOptions {
	depth?: ColorDepth;
	/** Picks 24-bit color (`true`) or indexed color (`false`) at the terminal's declared depth. */
	truecolor?: boolean;
	/** `false` paints without color; `true` paints color even where the environment declines it. */
	color?: boolean;
}

function resolveDepth(options: DepthOptions): ColorDepth {
	if (options.depth !== undefined) return options.depth;
	if (options.color === false) return "none";
	let depth = colorDepth();
	if (depth === "none" && options.color === true) {
		const term = process.env.TERM;
		depth = colorDepth({ ...process.env, NO_COLOR: "", TERM: term === "dumb" || term === "unknown" ? "" : term });
	}
	if (options.truecolor === true) return "truecolor";
	return options.truecolor === false && depth === "truecolor" ? "256" : depth;
}

/** Supporting and subdued text and chrome dim when there is no color; bold text never does. */
function dimsWithoutColor(token: PancodeToken, state: RoleState | undefined): boolean {
	if (!isSemanticRole(token)) return ANSI16[NAMED_TOKEN_COLOR[token]].sgr.endsWith(";2");
	return roleDimsWithoutColor(token, state);
}

/** Frames, dividers and meter tracks measured 2.69 to 3.66:1 over an owned background; this step holds 4.54 or more. */
const RECEDING = new Set<PaletteColor>(["border", "divider", "meterTrack"]);

/** SGR parameter groups, so `38;2;r;g;b` stays whole while repeated attributes collapse. */
function sgrGroups(parameters: string): string[] {
	if (parameters.length === 0) return [];
	const values = parameters.split(";");
	const groups: string[] = [];
	for (let index = 0; index < values.length; index += 1) {
		const value = values[index] ?? "";
		const color = value === "38" || value === "48" || value === "58";
		const size = color ? (values[index + 1] === "2" ? 5 : values[index + 1] === "5" ? 3 : 1) : 1;
		groups.push(values.slice(index, index + size).join(";"));
		index += size - 1;
	}
	return groups;
}
const joinGroups = (...lists: string[][]): string => [...new Set(lists.flat())].join(";");

/** An intensity reset ends a dim that `base` must then resume. */
function sgrResetsIntensity(code: string): boolean {
	const parameters = code.slice(2, -1);
	if (parameters === "") return true;
	// A compound can reset intensity and then request bold or dim for the nested span.
	let reset = false;
	for (const group of sgrGroups(parameters)) {
		if (group === "" || group === "0" || group === "22") reset = true;
		else if (group === "1" || group === "2") reset = false;
	}
	return reset;
}

function colorFor(
	token: PancodeToken,
	scope: ThemeContext,
	background: ThemeBackground | null,
	state?: RoleState,
	overOwned = false,
): SgrColor {
	let name = tokenStyle(token, scope, state).color;
	if ((state === undefined || state === "normal") && isSemanticRole(token) && overrides?.[name] === undefined) {
		const categoryColors = CONTEXT_CATEGORY_PALETTE[token];
		if (categoryColors !== undefined) {
			const [hex, xterm] = categoryColors[background === "dark" ? 1 : background === "light" ? 2 : 0];
			return {
				rgb: hexRgb(hex),
				xterm,
				name,
				useHostInk: false,
			};
		}
	}
	if (background !== null && (overOwned || projectsYolo(scope)) && RECEDING.has(name)) name = "neutralSubdued";
	return {
		...palette(background)[name],
		name,
		useHostInk: overrides?.[name] === undefined,
	};
}

function foregroundSequence(
	token: PancodeToken,
	scope: ThemeContext,
	depth: ColorDepth,
	background: ThemeBackground | null,
): string {
	const { open } = sgrFor({ fg: colorFor(token, scope, background), fgRole: token }, depth, background);
	return open.length > 0 ? `\u001b[${open}m` : "";
}

export function fgSequence(token: PancodeToken, depth: ColorDepth = colorDepth()): string {
	return foregroundSequence(token, DEFAULT_THEME_CONTEXT, depth, terminalBackground());
}

export function createPancodeTheme(
	options: DepthOptions & { background?: ThemeBackground | null; context?: ThemeContext } = {},
): PancodeTheme {
	const depth = resolveDepth(options);
	// Shared themes outlive a light and dark switch, so a theme with no pinned
	// background reads the live one, once per reported change.
	let followed = options.background === undefined ? terminalBackground() : options.background;
	let followedVersion = terminalColorVersion();
	const currentBackground = (): ThemeBackground | null => {
		if (options.background === undefined && followedVersion !== terminalColorVersion()) {
			followedVersion = terminalColorVersion();
			followed = terminalBackground();
		}
		return followed;
	};
	const context = () => options.context ?? renderContext;
	const sgr = (mods: PaintMods): Sgr => {
		const scope = context();
		const background = currentBackground();
		const bold = mods.bold ?? (mods.fg !== undefined && tokenStyle(mods.fg, scope, mods.state).bold === true);
		const dim =
			mods.dim === true || (depth === "none" && !bold && mods.fg !== undefined && dimsWithoutColor(mods.fg, mods.state));
		const bg = mods.bg === undefined ? undefined : colorFor(mods.bg, scope, background);
		const bgName = bg?.name;
		const overOwned = bgName !== undefined && OWNED_BACKGROUNDS.has(bgName);
		// On unknown ground an explicit skin surface already uses its dark swatch. Paint its ink from the same pair.
		const skinnedSurface = overOwned && overrides?.[bgName] !== undefined;
		const projection = background ?? (skinnedSurface && (depth === "truecolor" || depth === "256") ? "dark" : null);
		const pair = sgrFor(
			{
				...(mods.fg === undefined
					? {}
					: { fg: colorFor(mods.fg, scope, projection, mods.state, overOwned), fgRole: mods.fg }),
				...(mods.state === undefined ? {} : { state: mods.state }),
				bold,
				...(bg === undefined ? {} : { bg }),
			},
			depth,
			projection,
		);
		const open = [bold ? "1" : "", dim ? "2" : "", mods.italic ? "3" : "", mods.underline ? "4" : ""].filter(Boolean);
		const close = [bold || dim ? "22" : "", mods.italic ? "23" : "", mods.underline ? "24" : ""].filter(Boolean);
		if (mods.inverse) {
			open.push("7");
			close.push("27");
		}
		return { open: joinGroups(open, sgrGroups(pair.open)), close: joinGroups(sgrGroups(pair.close), close) };
	};
	const paint = (text: string, mods: PaintMods): string => {
		const { open } = sgr(mods);
		return open.length === 0 ? text : `\u001b[${open}m${text}${SGR_RESET}`;
	};
	const fgOpen = (token: PancodeToken): string => foregroundSequence(token, context(), depth, currentBackground());
	return {
		depth,
		truecolor: depth === "truecolor",
		get context() {
			return context();
		},
		paint,
		sgr,
		fg: (token, text, state) => paint(text, { fg: token, ...(state === undefined ? {} : { state }) }),
		bg: (token, text) => paint(text, { bg: token }),
		style: (token, text, mods = {}) => paint(text, { ...mods, fg: token }),
		fgSequence: fgOpen,
		base: (role, text) => {
			if (text.length === 0) return text;
			// Without color a quiet role's dim is its place on the ladder, resumed after an inner intensity reset.
			if (depth === "none") {
				if (!dimsWithoutColor(role, undefined)) return text;
				const resumed = text.replace(SGR_SEQUENCE, (code) => (sgrResetsIntensity(code) ? `${code}${SGR_DIM}` : code));
				return `${SGR_DIM}${resumed}${SGR_RESET}`;
			}
			const foreground = fgOpen(role);
			// A reset already restores the terminal's own ink. Leave nested spans intact.
			if (foreground === "\u001b[39m") return `${foreground}${text}${SGR_RESET}`;
			const dims = sgrGroups(foreground.slice(2, -1)).includes("2");
			const resumed = text.replace(SGR_SEQUENCE, (code) => {
				if (dims) {
					// Dim ink is terminal-default. A lone 22 leaves a nested syntax color in force; restore only dim.
					if (!sgrResetsIntensity(code)) return code;
					return `${code}${sgrResetsForeground(code) ? foreground : SGR_DIM}`;
				}
				return sgrResetsForeground(code) ? `${code}${foreground}` : code;
			});
			return `${foreground}${resumed}${SGR_RESET}`;
		},
	};
}

/** True when `value` names one of the theme's own tokens, so it can be painted as one. */
export function isPancodeToken(value: string): value is PancodeToken {
	return isSemanticRole(value) || Object.hasOwn(NAMED_TOKEN_COLOR, value);
}

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/u;

/**
 * The 24-bit color a theme paints a role in, or null for terminal-default ink or below truecolor. A painter that
 * blends between two roles reads its end points here, so a ramp starts and ends on the theme's own inks.
 */
export function roleRgb(
	theme: PancodeTheme,
	role: NonNullable<PaintMods["fg"]>,
): readonly [number, number, number] | null {
	const found = /38;2;(\d+);(\d+);(\d+)/u.exec(theme.sgr({ fg: role }).open);
	return found ? [Number(found[1]), Number(found[2]), Number(found[3])] : null;
}

/**
 * Paint text in a configured `#rrggbb` color.
 *
 * A council roster member may carry one. A roster color is the operator's own
 * choice rather than a token from the palette, which is why a literal color
 * reaches the screen here and nowhere else. Returns the text unchanged when
 * color is disabled or the value is not a six-digit hex color, so a caller can
 * fall back to a token without inspecting the string twice. Indexed color gets
 * the nearest entry in the 6x6x6 xterm cube, and a 16-color terminal the
 * nearest ANSI hue.
 */
export function paintHex(text: string, hex: string, options: Omit<DepthOptions, "depth"> = {}): string {
	if (!HEX_COLOR.test(hex)) return text;
	const rgb = hexRgb(hex);
	const { open } = sgrFor({ fg: { rgb, xterm: rgbXterm(rgb) } }, resolveDepth(options), terminalBackground());
	return open.length === 0 ? text : `\u001b[${open}m${text}${SGR_RESET}`;
}
