// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// Fills docs-home.html, the entry to every guide and tutorial, from content/steps.json and the two catalogs. The
// pieces a browser without WebGL shows are drawn flat from the same outlines as the scene.
import { FACETS, fit, PIECES, TALL, WIDE } from "./js/docs-scene.js";

const round = (n) => +n.toFixed(2);
const outline = (piece) => `M${piece.poly.map((point) => point.map(round).join(" ")).join("L")}Z`;
const gradients = (name) =>
	Object.entries(FACETS)
		.map(
			([facet, { g, c }]) =>
				`<linearGradient id="${name}-${facet}" x1="${g[0]}" y1="${g[1]}" x2="${g[2]}" y2="${g[3]}" gradientUnits="userSpaceOnUse"><stop stop-color="${c[0]}"/><stop offset="1" stop-color="${c[1]}"/></linearGradient>`,
		)
		.join("");
/** The pieces on their threads, each a link to its step. `places` is where scene.js hangs them. */
function hanging(name, places, viewBox, labels) {
	const middle = ({ box }) => [(box[0] + box[2]) / 2, (box[1] + box[3]) / 2];
	const threads = PIECES.map((piece) => {
		const [x, y, size] = places[piece.step];
		const [cx, cy] = middle(piece);
		const top = piece.poly.filter((point) => point[1] < piece.box[1] + 4.5).sort((a, b) => a[0] - b[0]);
		return [top[0], top.at(-1)]
			.map((point) => `M${round((piece.side || 1) * x + (point[0] - cx) * size)} ${round(y + (point[1] - cy) * size)}V-40`)
			.join("");
	});
	const pieces = PIECES.map((piece, i) => {
		const [x, y, size] = places[piece.step];
		const [cx, cy] = middle(piece);
		const { id, text, spoken } = labels[i];
		const at = fit(piece, (text.length * 0.5 * 1.75) / 2.4);
		return `<a href="#${id}" aria-label="${spoken}${text}" transform="translate(${round((piece.side || 1) * x - cx * size)} ${round(y - cy * size)}) scale(${size})"><path fill="url(#${name}-${piece.facet})" d="${outline(piece)}"/><text x="${round(at.u)}" y="${round(at.v + 0.6)}">${text}</text></a>`;
	});
	return `<svg class="flat ${name}" viewBox="${viewBox}"><defs>${gradients(name)}</defs><path class="thread" d="${threads.join("")}"/>${pieces.join("")}</svg>`;
}

/** The slots of docs-home.html. Guides and tutorials carry `url`, `title` and their one line, `line`. */
export function docsHome({ steps, guides, tutorials, commands, escapeHtml }) {
	const row = (item) =>
		`<li><a href="${item.url}">${escapeHtml(item.title)}</a>${item.time ? `<span class="minutes">${escapeHtml(item.time)}</span>` : ""}`;
	const links = (items) =>
		`<ul class="links">${items.map((item) => `${row(item)}<p>${escapeHtml(item.line)}</p></li>`).join("")}</ul>`;
	const prose = (text) => escapeHtml(text).replace(/`([^`]+)`/g, "<code>$1</code>");
	const pick = (list, key, value, step) => {
		const item = list.find((candidate) => candidate[key] === value);
		if (!item) throw new Error(`content/steps.json: step ${step.id} names an unknown page: ${value}`);
		return item;
	};
	const labels = steps.flatMap((step, i) =>
		step.labels.map((text, side) => ({
			id: step.id,
			text: escapeHtml(text),
			spoken: i ? ["Guide: ", "Tutorial: "][side] : "Guide and tutorial: ",
		})),
	);
	if (labels.length !== PIECES.length)
		throw new Error(`content/steps.json has ${labels.length} labels for ${PIECES.length} pieces.`);
	const groups = (items, key) =>
		[...new Set(items.map((item) => item[key]))]
			.map(
				(group) =>
					`<h3>${escapeHtml(group)}</h3><ul class="rows">${items
						.filter((item) => item[key] === group)
						.map((item) => `${row(item)}</li>`)
						.join("")}</ul>`,
			)
			.join("");
	const minutes = tutorials.map((item) => Number.parseInt(item.time, 10));
	return {
		"docs-order": `<ol>${steps
			.map(
				(step) =>
					`<li>${labels.flatMap((label, piece) => (label.id === step.id ? `<a href="#${label.id}" data-piece="${piece}"><span class="sr-only">${label.spoken}</span>${label.text}</a>` : [])).join("")}</li>`,
			)
			.join("")}</ol>${hanging("wide", WIDE, "-67 -26 134 50", labels)}${hanging("tall", TALL, "-29.5 -4 59 97", labels)}`,
		"docs-follow": `<div class="follow" aria-hidden="true"><svg viewBox="-15 0 94 64"><defs>${gradients("follow")}</defs>${PIECES.map((piece) => `<path data-step="${piece.step}" data-side="${piece.side}" fill="url(#follow-${piece.facet})" d="${outline(piece)}"/>`).join("")}<image class="whole" href="/assets/brand/pancode-mark.svg" width="64" height="64"/></svg></div>`,
		"docs-steps": steps
			.map((step, i) => {
				const next = steps[i + 1];
				return `<section class="step" id="${step.id}" data-name="${escapeHtml(step.name)}" aria-labelledby="${step.id}-title">
<div class="west"><h2 id="${step.id}-title">${escapeHtml(step.title)}</h2><p class="say">${prose(step.text)}</p>${i ? "" : commands}<h3>Guides</h3>${links(step.guides.map((path) => pick(guides, "path", path, step)))}</div>
<div class="east"><h3>Tutorials</h3>${links(step.tutorials.map((slug) => pick(tutorials, "slug", slug, step)))}<p class="on"><button type="button" class="done" aria-pressed="false" hidden><span class="tick" aria-hidden="true"></span><span>Mark as done</span></button><a href="#${next?.id ?? "all"}">Next: ${escapeHtml(next?.name ?? "All guides and tutorials")}</a></p></div>
</section>`;
			})
			.join("\n"),
		"docs-guides": groups(guides, "group"),
		"docs-tutorials": groups(tutorials, "category"),
		"docs-minutes": `${Math.min(...minutes)} to ${Math.max(...minutes)}`,
		"docs-counts": `${guides.length} guides and ${tutorials.length} tutorials`,
	};
}
