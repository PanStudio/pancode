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

const topic = (item) => {
	const found = topics.find((t) => t.name === item.category);
	if (!found) throw new Error(`Research article ${item.slug} names an unknown topic: ${item.category}`);
	return found;
};
const STATES = { works: "Works today", planned: "Study planned", open: "Open question" };
// The state comes from the registry and must agree with the text: a study is planned only where the article says so.
export function checkState(item, markdown) {
	if (!STATES[item.state])
		throw new Error(`Research article ${item.slug} needs a state: ${Object.keys(STATES).join(", ")}.`);
	const says = markdown.includes("**Planned, not yet run.**");
	if (says !== (item.state === "planned") || says !== Boolean(item.study?.change && item.study.count))
		throw new Error(`Research article ${item.slug}: its state, its study and its text disagree about a planned study.`);
}
const state = (item) =>
	`<span class="state state-${item.state}"><svg viewBox="0 0 12 11" aria-hidden="true" focusable="false"><path d="M1 1H11L6 10Z"/>${item.state === "planned" ? '<path class="half" d="M6 1V10L1 1Z"/>' : ""}</svg>${STATES[item.state]}</span>`;
const pictures = (slug, sizes, eager = false) =>
	["dark", "light"]
		.map(
			(theme) =>
				`<img class="on-${theme}" src="/assets/research/${slug}-${theme}-720.webp" srcset="/assets/research/${slug}-${theme}-720.webp 720w, /assets/research/${slug}-${theme}-1440.webp 1440w" sizes="${sizes}" width="1440" height="960" alt=""${eager ? "" : ' loading="lazy"'} decoding="async">`,
		)
		.join("");
const picture = (item, sizes, eager) =>
	`<div class="picture" data-cover="${item.slug}">${pictures(item.slug, sizes, eager)}</div>`;
const story = (item, esc, { sizes, id = "", tag = "h3", label = "", rel = "", text = item.finding }) =>
	`<li class="story" data-topic="${topic(item).id}"${id && ` id="${id}"`}>${picture(item, sizes)}<div class="words">${label && `<p class="which">${label}</p>`}<${tag}><a href="${item.url}"${rel && ` rel="${rel}"`}>${esc(item.title)}</a></${tag}><p class="line">${esc(text)}</p><p class="facts"><span class="topic">${glyph(topic(item).id)}${esc(item.category)}</span>${state(item)}</p><p class="facts"><span>${esc(item.time)} read</span>${item.updated ? `<span>Updated ${item.updated}</span>` : ""}</p></div></li>`;

export function researchFront(items, esc) {
	const first = new Set(),
		wide = "(max-width: 48rem) 100vw, 62vw",
		sizes = [wide, ...Array(2).fill("(max-width: 48rem) 100vw, 47vw")],
		planned = items.filter((item) => item.state === "planned");
	for (const item of items)
		if (!item.finding) throw new Error(`Research article ${item.slug} needs a finding or a limit.`);
	return {
		"research-stone": `${whole()}${["dark", "light"].map((theme) => `<img class="still-${theme}" src="/assets/research/stone-${theme}.webp" width="1100" height="1100" alt="" loading="lazy">`).join("")}`,
		"research-topics": topics
			.map(
				(t) =>
					`<li class="at-${t.id}"><a href="#${t.id}" data-topic="${t.id}">${glyph(t.id)}<b>${esc(t.name)}</b><span>${esc(t.line)}</span></a></li>`,
			)
			.join(""),
		"research-filter": topics
			.map(
				(t) =>
					`<li><a href="#${t.id}" data-topic="${t.id}" data-line="${esc(t.line)}">${glyph(t.id)}${esc(t.name)}</a></li>`,
			)
			.join(""),
		"research-stories": items
			.map((item, i) => {
				const { id } = topic(item),
					named = !first.has(id);
				first.add(id);
				return story(item, esc, {
					sizes: sizes[i] ?? "(max-width: 48rem) 100vw, 38vw",
					id: named ? id : "",
					text: i ? item.finding : item.description,
				});
			})
			.join(""),
		"research-studies": planned
			.map(
				(item) =>
					`<tr><th scope="row">${glyph(topic(item).id)}<a href="${item.url}#planned-evaluation">${esc(item.title)}</a></th><td data-label="What changes">${esc(item.study.change)}</td><td data-label="What we count">${esc(item.study.count)}</td></tr>`,
			)
			.join(""),
	};
}

// An article of Research: its header with the cover, and what to read after it.
export function researchArticle(item, items, esc, { published }) {
	const at = items.findIndex((other) => other.slug === item.slug),
		near = [
			[items[at + 1], "Next", "next"],
			[items[at - 1], "Previous", "prev"],
		].filter(([other]) => other),
		kin = items.filter(
			(other) => other.category === item.category && other.slug !== item.slug && !near.some(([n]) => n === other),
		),
		cards = [...near, ...kin.map((other) => [other, `Also on ${item.category.toLowerCase()}`, ""])].slice(0, 4);
	return {
		"research-cover": picture(item, "(max-width: 60rem) 100vw, 56vw", true),
		"research-topic": `<a href="/research.html#${topic(item).id}">${glyph(topic(item).id)}${esc(item.category)}</a>`,
		"research-state": state(item),
		"research-time": `${esc(item.time)} read`,
		"research-published": published ? `<span>Published ${published}</span>` : "",
		"research-next": cards
			.map(([other, label, rel]) => story(other, esc, { sizes: "(max-width: 48rem) 100vw, 24vw", label, rel }))
			.join(""),
	};
}
