// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Terminal projection of the shared identity; startup never reads a website asset. */
export type ThemeBackground = "dark" | "light";
export type Hex = `#${string}`;
export type Rgb = readonly [number, number, number];

const CUBE = [0, 95, 135, 175, 215, 255] as const;
/** The fixed xterm color at an index in 16-255. */
export function xtermRgb(index: number): Rgb {
	if (index >= 232) {
		const value = 8 + (index - 232) * 10;
		return [value, value, value];
	}
	const cube = index - 16;
	return [CUBE[Math.floor(cube / 36)] ?? 0, CUBE[Math.floor(cube / 6) % 6] ?? 0, CUBE[cube % 6] ?? 0];
}

export function relativeLuminance(rgb: Rgb): number {
	const channel = (value: number): number => {
		const unit = value / 255;
		return unit <= 0.04045 ? unit / 12.92 : ((unit + 0.055) / 1.055) ** 2.4;
	};
	return 0.2126 * channel(rgb[0]) + 0.7152 * channel(rgb[1]) + 0.0722 * channel(rgb[2]);
}

/** WCAG contrast between two relative luminances; callers solving many pairs compute each luminance once. */
export function contrastRatio(x: number, y: number): number {
	return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

type Projection = readonly [Hex, number];
type RampColor = readonly [Projection, Projection, Projection];

// Each triplet is unknown, dark, light. The middle-luminance fallback remains visible on either ground.
const subdued: RampColor = [
	["#76746f", 243],
	["#9e9d97", 246],
	["#6a6863", 241],
];
const supporting: RampColor = [
	["#76746f", 243],
	["#a6a297", 247],
	["#53514b", 239],
];
const reading: RampColor = [
	["#76746f", 243],
	["#d6d2c7", 252],
	["#2d2c28", 236],
];
const focal: RampColor = [
	["#767572", 243],
	["#e4e2dc", 254],
	["#1f1e1a", 234],
];
const strong: RampColor = [
	["#767572", 243],
	["#f1eee6", 255],
	["#0f0e0c", 232],
];
const leaf: RampColor = [
	["#4e804d", 65],
	["#61e165", 77],
	["#1c6a21", 22],
];
const amber: RampColor = [
	["#966e04", 243],
	["#f2b106", 214],
	["#765400", 94],
];
const red: RampColor = [
	["#c15149", 131],
	["#ff6b60", 203],
	["#ac0512", 124],
];
const rule: RampColor = [
	["#76756f", 243],
	["#837f76", 244],
	["#77746b", 243],
];
const violet: RampColor = [
	["#7b6ea0", 98],
	["#c3affe", 147],
	["#6343a6", 61],
];

/** The key names are the published extension skin vocabulary, not instructions to render that hue.
 * Indexed green and leaf step down on light so words clear both the selection wash and a cream terminal. */
export const TERMINAL_PALETTE = {
	neutralSubdued: subdued,
	neutralSupporting: supporting,
	neutralReading: reading,
	neutralFocal: focal,
	neutralStrong: strong,
	ivorySubdued: subdued,
	ivorySupporting: supporting,
	ivoryReading: reading,
	ivoryFocal: focal,
	ivoryStrong: strong,
	cyanSupporting: [
		["#028467", 29],
		["#06b28c", 36],
		["#015541", 23],
	],
	cyanReading: [
		["#018467", 29],
		["#08d4a7", 43],
		["#00755b", 23],
	],
	cyanFocal: [
		["#018567", 29],
		["#07e4b4", 43],
		["#00755b", 23],
	],
	cyanStrong: [
		["#028568", 29],
		["#0becbb", 50],
		["#015541", 23],
	],
	turquoise: [
		["#54789c", 63],
		["#7dbdfd", 111],
		["#0d5d9d", 25],
	],
	cyanDeep: violet,
	orangeSupporting: [
		["#4278ad", 32],
		["#aed5fd", 153],
		["#0d5d9d", 25],
	],
	orangeReading: [
		["#4278ad", 32],
		["#7dbdfd", 111],
		["#0d5d9d", 25],
	],
	// Light steps down to azure700: azure600 measures 4.47:1 on the light composer surface.
	orangeFocal: [
		["#1178c8", 32],
		["#4aa8ff", 75],
		["#0d5d9d", 25],
	],
	orangeStrong: [
		["#4278ad", 32],
		["#aed5fd", 153],
		["#093f6c", 24],
	],
	successSupporting: leaf,
	success: leaf,
	syntaxLiteral: violet,
	warningSupporting: amber,
	warning: amber,
	errorSupporting: red,
	error: red,
	border: rule,
	meterTrack: rule,
	divider: rule,
	// Desaturated, color-blind-safe 8-category context meter hues (unknown, dark, light).
	// No two categories rely on green-vs-teal; accent teal stays reserved for live and cached state.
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
		["#838d98", 109],
		["#a2adb8", 145],
		["#505a65", 60],
	],
	meterResults: [
		["#948377", 138],
		["#b3a194", 144],
		["#66574c", 95],
	],
	// Transcript verbs by category (product spec §6): observe blue, write orange, shell amber, dispatch violet,
	// knowledge green, external pink. Teal stays for the live and current thing, so no category takes it.
	verbObserve: [
		["#1178c8", 32],
		["#4aa8ff", 75],
		["#0d5d9d", 25],
	],
	verbWrite: [
		["#c4661a", 166],
		["#ff9447", 209],
		["#a34b06", 130],
	],
	verbShell: amber,
	verbDispatch: violet,
	verbKnowledge: leaf,
	verbExternal: [
		["#b8508e", 132],
		["#ff7ac6", 212],
		["#a8306f", 125],
	],
	surface: [
		["#0b0b0a", 232],
		["#0b0b0a", 232],
		["#f2efe9", 255],
	],
	selectionSurface: [
		["#001a12", 232],
		["#001a12", 232],
		["#dcfaee", 255],
	],
	yoloSurface: [
		["#201300", 233],
		["#201300", 233],
		["#fdf0d9", 230],
	],
	onAccent: [
		["#000000", 16],
		["#000000", 16],
		["#ffffff", 231],
	],
} as const satisfies Record<string, RampColor>;

export type PaletteColor = keyof typeof TERMINAL_PALETTE;

// ANSI slots are operator-defined. Use normal foreground for reading, not bright black;
// tint marks and labels, not the surrounding paragraph. Hue never carries a verdict alone.
const DIM = { sgr: "39;2" } as const;
const INK = { sgr: "39" } as const;
const CYAN = { sgr: "36", dark: "96" } as const;
const PURPLE = { sgr: "35", dark: "95" } as const;
const GREEN = { sgr: "32", dark: "92" } as const;
const AMBER = { sgr: "33", dark: "93" } as const;
const RED = { sgr: "31", dark: "91" } as const;
const BLUE = { sgr: "34", dark: "94" } as const;
export const ANSI16: Readonly<Record<PaletteColor, { readonly sgr: string; readonly dark?: string }>> = {
	neutralSubdued: DIM,
	neutralSupporting: INK,
	neutralReading: INK,
	neutralFocal: INK,
	neutralStrong: INK,
	ivorySubdued: DIM,
	ivorySupporting: INK,
	ivoryReading: INK,
	ivoryFocal: INK,
	ivoryStrong: INK,
	cyanSupporting: CYAN,
	cyanReading: CYAN,
	cyanFocal: CYAN,
	cyanStrong: CYAN,
	turquoise: BLUE,
	cyanDeep: PURPLE,
	orangeSupporting: BLUE,
	orangeReading: BLUE,
	orangeFocal: BLUE,
	orangeStrong: BLUE,
	successSupporting: GREEN,
	success: GREEN,
	syntaxLiteral: PURPLE,
	warningSupporting: AMBER,
	warning: AMBER,
	errorSupporting: RED,
	error: RED,
	border: DIM,
	meterTrack: DIM,
	divider: DIM,
	meterSystem: BLUE,
	meterTools: PURPLE,
	meterAgents: PURPLE,
	meterSkills: RED,
	meterProject: AMBER,
	meterMemory: GREEN,
	meterConversation: INK,
	meterResults: DIM,
	// Sixteen slots hold fewer hues than six categories and the live teal: write and shell share yellow on a light
	// ground, dispatch and external are magenta told apart only by brightness, and each class keeps its gutter mark.
	verbObserve: BLUE,
	verbWrite: { sgr: "33" },
	verbShell: AMBER,
	verbDispatch: { sgr: "35" },
	verbKnowledge: GREEN,
	verbExternal: { sgr: "95" },
	surface: INK,
	selectionSurface: INK,
	yoloSurface: INK,
	onAccent: INK,
};

export function paletteProjection(color: PaletteColor, background: ThemeBackground | null = null): Projection {
	return TERMINAL_PALETTE[color][background === "dark" ? 1 : background === "light" ? 2 : 0];
}

/** Named color tokens painted by the theme and accepted as configured roster colors. */
export const NAMED_TOKEN_COLOR = {
	editor: "cyanFocal",
	editorDanger: "error",
	editorAction: "orangeFocal",
	editorYoloBackground: "yoloSurface",
	editorYoloText: "ivoryFocal",
	accent: "cyanFocal",
	accentDeep: "cyanReading",
	action: "orangeFocal",
	emphasis: "neutralFocal",
	tool: "neutralReading",
	agent: "turquoise",
	success: "success",
	warning: "warning",
	error: "error",
	info: "turquoise",
	reason: "neutralSupporting",
	dim: "neutralSupporting",
	muted: "neutralReading",
	title: "neutralStrong",
	frame: "border",
	frameStrong: "cyanReading",
} as const satisfies Record<string, PaletteColor>;
export type PancodeToken = keyof typeof NAMED_TOKEN_COLOR;

// Generated from site/design-system.json by site/tokens.mjs. Edit the source, then regenerate.
/** Each theme's page ground and primary text, for a terminal that paints PanCode's ground. */
export const BRAND_GROUND = {
	dark: { paper: "#0e1113", ink: "#ebeff2" },
	light: { paper: "#f6f1e6", ink: "#151c1f" },
} as const satisfies Record<ThemeBackground, { readonly paper: Hex; readonly ink: Hex }>;
// End of generated rows.
