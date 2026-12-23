// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// The Research pages as HTML: the topics, each a part of the mark, and the front page from content/research.json.
import { FACETS } from "./js/docs-scene.js";

// Each topic is one subsystem and one part of the mark: a facet, or the sign between the facets.
const PATHS = {
	memory: "M6.04 10.72L30.45 60L18 60A14 14 0 0 1 4 46L4 18A14 14 0 0 1 6.04 10.72Z",
	drivers: "M18 4L46 4A14 14 0 0 1 54.34 6.76L46.55 22.5L17.45 22.5L9.66 6.76A14 14 0 0 1 18 4Z",
	scheduling: "M33.55 60L57.96 10.72A14 14 0 0 1 60 18L60 46A14 14 0 0 1 46 60L33.55 60Z",
	accounting: "M19.93 27.5L44.07 27.5L32 51.87L19.93 27.5Z",
	protection:
		"M6.04 10.72A14 14 0 0 1 9.66 6.76L17.45 22.5H46.55L54.34 6.76A14 14 0 0 1 57.96 10.72L33.55 60H30.45ZM19.93 27.5L32 51.87L44.07 27.5Z",
};
export const topics = [
	{ id: "drivers", name: "Drivers", line: "Model routes and the prompt cache" },
	{ id: "memory", name: "Memory", line: "What Panos keeps, recalls and summarizes" },
	{ id: "scheduling", name: "Scheduling", line: "Reviewers, local workers and competing patches" },
	{ id: "protection", name: "Protection", line: "The sandbox, the safety judge and your approval" },
	{ id: "accounting", name: "Accounting", line: "Checks, completion and run records" },
];
const svg = (attrs, inner) => `<svg ${attrs} viewBox="4 4 56 56" aria-hidden="true" focusable="false">${inner}</svg>`;
export const glyph = (id) =>
	svg(
		`class="part part-${id}"`,
		Object.entries(PATHS)
			.filter(([name]) => name !== "protection" || name === id)
			.map(([name, d]) => `<path${name === id ? ' class="is"' : ""} fill-rule="evenodd" d="${d}"/>`)
			.join(""),
	);
const whole = () => {
	const names = { memory: "left", drivers: "top", scheduling: "right", accounting: "point" },
		ramps = Object.entries(FACETS).map(
			([name, { g, c }]) =>
				`<linearGradient id="stone-${name}" gradientUnits="userSpaceOnUse" x1="${g[0]}" y1="${g[1]}" x2="${g[2]}" y2="${g[3]}"><stop stop-color="${c[0]}"/><stop offset="1" stop-color="${c[1]}"/></linearGradient>`,
		);
	return svg(
		'class="whole"',
		`<defs>${ramps.join("")}</defs>${Object.entries(names)
			.map(([id, name]) => `<path fill="url(#stone-${name})" d="${PATHS[id]}"/>`)
			.join("")}`,
	);
};
export function researchFront(escape) {
	return {
		"research-stone": whole(),
		"research-topics": topics
			.map(
				(t) =>
					`<li class="at-${t.id}"><a href="#${t.id}" data-topic="${t.id}">${glyph(t.id)}<b>${escape(t.name)}</b><span>${escape(t.line)}</span></a></li>`,
			)
			.join(""),
	};
}
