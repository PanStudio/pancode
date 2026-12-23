// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const file = (path) => fileURLToPath(new URL(path, import.meta.url));
export async function designSystem() {
	return JSON.parse(await readFile(file("design-system.json"), "utf8"));
}
/** The site's own faces and scale, type.json; `type` in design-system.json is what PanCode's own window and the brand kit ship. */
export async function siteType() {
	return JSON.parse(await readFile(file("type.json"), "utf8"));
}
/** Font files and license texts every consumer of the identity ships, in publication order. */
export function fontFiles(design) {
	return [...design.type.faces.map((face) => face.file), ...design.type.licenses];
}
const TERMINAL_GROUND_FILE = file("../src/core/theme-token-hex.ts");
const TERMINAL_GROUND_START =
	"// Generated from site/design-system.json by site/tokens.mjs. Edit the source, then regenerate.";
const TERMINAL_GROUND_END = "// End of generated rows.";
/** src/core/theme-token-hex.ts with its generated rows, each theme's paper and ink, taken from design-system.json. */
export async function terminalGroundSource() {
	const { palette, themes } = await designSystem();
	const color = (theme, role) => {
		const value = palette[themes[theme][role]];
		if (!value) throw new Error(`themes.${theme}.${role} names no sanctioned color.`);
		return value;
	};
	const rows = [
		TERMINAL_GROUND_START,
		"/** Each theme's page ground and primary text, for a terminal that paints PanCode's ground. */",
		"export const BRAND_GROUND = {",
		...["dark", "light"].map(
			(theme) => `\t${theme}: { paper: "${color(theme, "paper")}", ink: "${color(theme, "ink")}" },`,
		),
		"} as const satisfies Record<ThemeBackground, { readonly paper: Hex; readonly ink: Hex }>;",
		TERMINAL_GROUND_END,
	].join("\n");
	const source = await readFile(TERMINAL_GROUND_FILE, "utf8");
	const start = source.indexOf(TERMINAL_GROUND_START);
	const end = source.indexOf(TERMINAL_GROUND_END);
	if (start < 0 || end < start) throw new Error("src/core/theme-token-hex.ts lost its generated-rows markers.");
	return source.slice(0, start) + rows + source.slice(end + TERMINAL_GROUND_END.length);
}
/** The tokens as CSS, set in the site's type unless another is given. */
export async function tokenCSS(set) {
	const design = await designSystem();
	const type = set ?? (await siteType());
	const { palette, themes, code, space, layout, radius, elevation, glow, motion, defaultTheme } = design;
	if (!["dark", "light", "system"].includes(defaultTheme))
		throw new Error("defaultTheme must be dark, light, or system.");
	const initial = defaultTheme === "light" ? "light" : "dark";
	const sanctioned = (color) => {
		if (!palette[color]) throw new Error(`Unknown sanctioned color: ${color}`);
		return `var(--pancode-${color})`;
	};
	const lines = (entries, prefix = "") =>
		Object.entries(entries)
			.map(([key, value]) => `\t--${prefix}${key}: ${value};`)
			.join("\n");
	const codeRoles = (name) => {
		const { syntax, "accent-soft": accentSoft, ...roles } = code[name];
		return [
			`\t--code: ${sanctioned(roles.surface)};`,
			`\t--code-sunk: ${sanctioned(roles.sunk)};`,
			`\t--code-border: ${sanctioned(roles.border)};`,
			`\t--code-control: ${sanctioned(roles.control)};`,
			`\t--code-accent: ${sanctioned(roles.accent)};`,
			`\t--code-accent-soft: ${sanctioned(accentSoft)};`,
			`\t--code-ink: ${sanctioned(roles.text)};`,
			`\t--code-muted: ${sanctioned(roles.muted)};`,
			...Object.entries(syntax).map(([key, color]) => `\t--syntax-${key}: ${sanctioned(color)};`),
		].join("\n");
	};
	const theme = (name) =>
		[
			`\tcolor-scheme: ${name};`,
			...Object.entries(themes[name]).map(([key, color]) => `\t--${key}: ${sanctioned(color)};`),
			codeRoles(name),
			lines(elevation[name], "elevation-"),
			lines(glow[name], "glow-"),
		].join("\n");
	const family = (role) => `"${type.families[role].family}", ${type.families[role].fallback}`;
	// The spectrum mixes the two themed roles, so one declaration follows the theme on the root element.
	const { spectrum } = design;
	if (!themes.dark[spectrum.from] || !themes.dark[spectrum.to])
		throw new Error("spectrum.from and spectrum.to must name semantic roles.");
	const stops = spectrum.stops.map((stop, i) => {
		const share = Number.parseFloat(stop);
		const value =
			share === 0
				? `var(--${spectrum.from})`
				: share === 100
					? `var(--${spectrum.to})`
					: `color-mix(in ${spectrum.space}, var(--${spectrum.from}), var(--${spectrum.to}) ${stop})`;
		return `\t--spectrum-${i + 1}: ${value};`;
	});
	// The ramp mixes themed roles too, so it is declared once on the root.
	const { ramp } = design;
	const rampStops = `var(--${ramp.from}), var(--${ramp.to})`;
	const identity = [
		`\t--ramp: linear-gradient(90deg, ${rampStops});`,
		`\t--ramp-down: linear-gradient(180deg, ${rampStops});`,
		`\t--ramp-diagonal: linear-gradient(135deg, ${rampStops});`,
	];
	const threads = Object.entries(spectrum.threads).map(([name, stop]) => {
		if (!stops[stop - 1]) throw new Error(`spectrum thread ${name} names a missing stop ${stop}.`);
		return `\t--thread-${name}: var(--spectrum-${stop});`;
	});
	return `/* Generated from design-system.json by tokens.mjs. Edit the source, then regenerate. */
${type.faces
	.map(
		(face) =>
			`@font-face { font-family: "${face.family}"; font-style: ${face.style}; font-weight: ${face.weight}; font-display: swap; src: url("../assets/fonts/${face.file}") format("woff2"); }`,
	)
	.join("\n")}
:root {
${lines(palette, "pancode-")}
${theme(initial)}
	--font-display: ${family("display")};
	--font-ui: ${family("text")};
	--font-mono: ${family("mono")};
${Object.entries(type.scale)
	.map(
		([key, step]) =>
			`\t--type-${key}: ${step.weight} ${step.size} / ${step.line} var(--font-${step.face === "text" ? "ui" : step.face});\n\t--tracking-${key}: ${step.tracking};`,
	)
	.join("\n")}
${lines(layout)}
${lines(space, "space-")}
	--radius-xs: ${radius.xs};
	--radius-sm: ${radius.sm};
	--radius: ${radius.md};
	--radius-lg: ${radius.lg};
	--radius-pill: ${radius.pill};
${lines(motion, "motion-")}
${stops.join("\n")}
${threads.join("\n")}
${identity.join("\n")}
	--selection-bg: var(--selection);
	--selection-ink: var(--on-selection);
	--menu-shadow: var(--elevation-2);
}
html[data-theme="dark"] {
${theme("dark")}
}
html[data-theme="light"] {
${theme("light")}
}
${
	defaultTheme === "system"
		? `@media (prefers-color-scheme: light) {
	html:not([data-theme]) {
${theme("light")}
	}
}`
		: ""
}
`;
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const css = await tokenCSS();
	const ground = await terminalGroundSource();
	if (process.argv.includes("--check")) {
		if ((await readFile(file("css/brand.css"), "utf8")) !== css)
			throw new Error("brand.css differs from the sanctioned tokens. Run node site/tokens.mjs.");
		if ((await readFile(TERMINAL_GROUND_FILE, "utf8")) !== ground)
			throw new Error("src/core/theme-token-hex.ts differs from the sanctioned tokens. Run node site/tokens.mjs.");
	} else {
		await writeFile(file("css/brand.css"), css);
		await writeFile(TERMINAL_GROUND_FILE, ground);
	}
}
