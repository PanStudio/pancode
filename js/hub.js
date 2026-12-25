// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// PanHub's shop: search and filters over the cards, the view of one package at its own address, and what the scene hears of both.
import { drawing } from "./hub-mark.js?v=1d407beb26";
import { stage } from "./hub-stage.js?v=1964093426";

const find = (selector, from = document) => from.querySelector(selector);
const all = (selector, from = document) => [...from.querySelectorAll(selector)];
const calm = matchMedia("(prefers-reduced-motion: reduce)");
const root = document.documentElement;
const input = find("#hub-query");
const clearing = find("[data-hub-clear]");
// A word matches where one begins, so `test` finds tests and not latest.
const plain = (text) =>
	` ${text
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, " ")
		.trim()}`;
const groups = all("[data-hub-group]").map((section) => ({
	section,
	cards: all("[data-hub-ref]", section).map((card) => {
		const view = card.nextElementSibling;
		return {
			card,
			view,
			item: card.parentElement,
			ref: card.dataset.hubRef,
			area: section.dataset.hubDomain,
			code: find(".command-line code", card),
			// What a package is not for would match exactly the wrong searches.
			text: plain(
				[
					find("h3", section).textContent,
					...[".hub-kind", "h2", ".hub-view-say", ".hub-inside"].map((part) => find(part, view)?.textContent ?? ""),
					card.dataset.hubLineage,
					find(".hub-maker", card).textContent,
				].join(" "),
			),
		};
	}),
}));
const cards = groups.flatMap((group) => group.cards);
const byId = new Map(cards.map((item) => [item.card.id, item]));
const chips = all("[data-hub-facet]");
const active = {};
let scene = null;

// Cards that stay glide to their new places, cards that come back rise into theirs.
const glide = (change) => {
	if (calm.matches) return change();
	const seen = (b) => b.width && b.bottom > -200 && b.top < innerHeight + 200;
	const before = new Map(cards.map(({ card }) => [card, card.getBoundingClientRect()]));
	change();
	const css = getComputedStyle(root);
	const timing = {
		duration: Number.parseFloat(css.getPropertyValue("--motion-base")) * 1.6,
		easing: css.getPropertyValue("--motion-ease"),
	};
	for (const [card, from] of before) {
		const to = card.getBoundingClientRect();
		if (!seen(to)) continue;
		if (!from.width || !seen(from)) card.animate([{ opacity: 0, transform: "translateY(24px)" }, {}], timing);
		else if (from.x !== to.x || from.y !== to.y)
			card.animate([{ transform: `translate(${from.x - to.x}px,${from.y - to.y}px)` }, {}], timing);
	}
};
const apply = () => {
	const words = plain(input.value).split(" ").filter(Boolean);
	const narrowed = words.length > 0 || Object.values(active).some(Boolean);
	const fits = ({ card, text }) =>
		words.every((word) => text.includes(` ${word}`)) &&
		chips.every(({ dataset: { hubFacet: facet } }) => {
			const held = card.dataset[`hub${facet[0].toUpperCase()}${facet.slice(1)}`];
			return !active[facet] || held.split(" ").includes(active[facet]);
		});
	const found = new Set();
	glide(() => {
		for (const { section, cards } of groups) {
			for (const item of cards) {
				item.card.hidden = !fits(item);
				if (!item.card.hidden) found.add(item.ref);
			}
			for (const item of cards) item.item.hidden = all("[data-hub-ref]", item.item).every((card) => card.hidden);
			const left = cards.filter((item) => !item.card.hidden).length;
			section.hidden = !left;
			find("[data-hub-group-count]", section).textContent = String(left);
		}
		for (const chip of chips)
			chip.setAttribute("aria-pressed", String((active[chip.dataset.hubFacet] ?? "") === chip.dataset.hubValue));
		// The results take the place of the front of the shop, and the search bar keeps its place in the window.
		const bar = find(".hub-bar");
		const at = bar.getBoundingClientRect().top;
		find("[data-hub-store]").hidden = narrowed;
		const moved = find(".hub-shop").getBoundingClientRect().top;
		if (narrowed && moved < at) scrollBy({ top: moved - at, behavior: "instant" });
		find("[data-hub-count]").textContent = found.size
			? `${found.size} of ${cards.length} packages`
			: "No package matches";
		find("[data-hub-none]").hidden = found.size > 0;
		clearing.hidden = !input.value && !narrowed;
	});
	scene?.found(narrowed ? found : null);
};
const clear = () => {
	input.value = "";
	for (const facet of Object.keys(active)) active[facet] = "";
	apply();
};
input.addEventListener("input", apply);
input.addEventListener("keydown", (event) => {
	if (event.key !== "Enter") return;
	event.preventDefault();
	scrollBy({ top: find(".hub-shop").getBoundingClientRect().top - find(".mast").offsetHeight + 1 });
});
clearing.addEventListener("click", () => {
	clear();
	input.focus();
});
find(".hub-shop").addEventListener("keydown", (event) => {
	if (event.key !== "Escape" || clearing.hidden) return;
	event.preventDefault();
	clear();
});
find("[data-hub-facets]").addEventListener("click", ({ target }) => {
	const { hubFacet: facet, hubValue: value, hubScope: scope } = target.dataset;
	if (facet) {
		active[facet] = value;
		apply();
	} else if (scope !== undefined) {
		for (const button of all("[data-hub-scope]")) button.setAttribute("aria-pressed", String(button === target));
		for (const { card, code, ref } of cards) {
			code.textContent = `pancode hub install ${ref}${scope}`;
			find(".copy", card).dataset.copy = code.textContent;
		}
	}
});

// One package, in a dialog of its own. Its address is the one its card has always had.
const dialog = document.createElement("dialog");
dialog.className = "hub-dialog";
find("main").append(dialog);
let shown = null;
const show = (item, box) => {
	if (shown === item) return;
	const last = shown;
	last?.card.after(last.view);
	shown = item;
	scene?.rest(Boolean(item));
	if (!item) {
		dialog.close();
		// The dialog gives the focus back to what opened it. A package opened by its address has only its card.
		if (document.activeElement === document.body) find("h3 a", last.card).focus({ preventScroll: true });
		return;
	}
	dialog.append(item.view);
	dialog.setAttribute("aria-label", find("h2", item.view).textContent);
	if (!dialog.open) dialog.showModal();
	dialog.scrollTop = 0;
	if (!box?.width || calm.matches) return;
	// The face comes from where it was chosen.
	const face = find(".hub-face", item.view);
	const to = face.getBoundingClientRect();
	const css = getComputedStyle(root);
	const timing = {
		duration: Number.parseFloat(css.getPropertyValue("--motion-entry")),
		easing: css.getPropertyValue("--motion-ease"),
	};
	face.animate(
		[{ transform: `translate(${box.left - to.left}px,${box.top - to.top}px) scale(${box.width / to.width})` }, {}],
		timing,
	);
	find(".hub-view-text", item.view).animate([{ opacity: 0, transform: "translateY(24px)" }, {}], timing);
};
const route = (box) => show(byId.get(location.hash.slice(1)) ?? null, box);
const leave = () => {
	if (byId.has(location.hash.slice(1))) history.replaceState(null, "", location.pathname + location.search);
	show(null);
};
dialog.addEventListener("cancel", (event) => {
	event.preventDefault();
	leave();
});
dialog.addEventListener("click", (event) => {
	const link = event.target.closest("a");
	if (event.target === dialog || link?.matches(".hub-close")) {
		event.preventDefault();
		leave();
	} else if (
		link?.hash &&
		!byId.has(link.hash.slice(1)) &&
		link.origin === location.origin &&
		link.pathname === location.pathname
	)
		show(null);
});
const open = (id, box) => {
	history.pushState(null, "", `#${id}`);
	route(box);
};
document.addEventListener("click", (event) => {
	const link = event.target.closest?.('.hub a[href^="#"]');
	const id = link?.getAttribute("href").slice(1);
	if (!id || event.defaultPrevented || event.metaKey || event.ctrlKey || event.shiftKey) return;
	if (byId.has(id)) {
		event.preventDefault();
		const face = find(".hub-face", link.closest("article, .hub-big, .hub-job li") ?? link);
		open(id, face?.getBoundingClientRect());
	} else if (document.getElementById(id)?.closest("[hidden]")) clear();
});
addEventListener("popstate", () => route());
addEventListener("hashchange", () => route());

// A name gives a package its face, here for a package nobody has written yet.
const own = find("#hub-own");
const commands = find("[data-hub-own]");
own.parentElement.hidden = false;
own.addEventListener("input", () => {
	const name =
		own.value
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-|-$/g, "") || "my-skill";
	find(".hub-own-face svg").innerHTML = drawing("skill", name);
	commands.textContent = `pancode hub package ./${name}\npancode hub register ./${name}\npancode hub install skill:${name}`;
	commands.closest(".command-line").querySelector(".copy").dataset.copy = commands.textContent;
});

if (root.classList.contains("live"))
	try {
		scene = await stage(
			cards.map(({ ref, area }) => ({ ref, area, kind: ref.split(":")[0], name: ref.split(":")[1] })),
			(ref, box) => open(ref.replace(":", "-"), box),
		);
	} catch (error) {
		console.error(error);
	}
if (!scene) root.classList.remove("live");
// What the reader did while the scene was being made.
if (input.value || !clearing.hidden) apply();
if (shown) scene?.rest(true);
route();
