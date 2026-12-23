// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
(() => {
	const find = (selector, from = document) => from.querySelector(selector);
	const all = (selector, from = document) => [...from.querySelectorAll(selector)];
	const input = find("#hub-query");
	const facets = find("[data-hub-facets]");
	if (!input || !facets) return;
	// A word matches where one begins, so `test` finds tests and not latest.
	const plain = (text) =>
		` ${text
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, " ")
			.trim()}`;
	const areas = find(".hub-areas");
	const groups = all("[data-hub-group]").map((section) => ({
		section,
		area: find(`a[href="#${section.id}"]`, areas).parentElement,
		rows: all("[data-hub-ref]", section).map((row) => ({
			row,
			code: find(".command-line code", row),
			// What a package is not for would match exactly the wrong searches.
			text: plain(
				[find("h2", section), ...all("summary, div:not([data-hub-limits]) > dd", row)]
					.map((el) => el.textContent)
					.join(" "),
			),
		})),
	}));
	const rows = groups.flatMap((group) => group.rows);
	const chips = all("[data-hub-facet]");
	const active = {};
	const apply = () => {
		const words = plain(input.value).split(" ").filter(Boolean);
		const fits = ({ row, text }) =>
			words.every((word) => text.includes(` ${word}`)) &&
			chips.every(({ dataset: { hubFacet: facet } }) => {
				const held = row.dataset[`hub${facet[0].toUpperCase()}${facet.slice(1)}`];
				return !active[facet] || held.split(" ").includes(active[facet]);
			});
		for (const chip of chips)
			chip.setAttribute("aria-pressed", String((active[chip.dataset.hubFacet] ?? "") === chip.dataset.hubValue));
		let shown = 0;
		for (const { section, area, rows } of groups) {
			for (const item of rows) item.row.hidden = !fits(item);
			const left = rows.filter((item) => !item.row.hidden).length;
			section.hidden = !left;
			area.toggleAttribute("data-empty", !left);
			find("[data-hub-group-count]", area).textContent = String(left);
			shown += left;
		}
		find("[data-hub-count]").textContent = shown ? `${shown} of ${rows.length} packages` : "No package matches";
		find("[data-hub-none]").hidden = shown > 0;
		find("[data-hub-clear]").hidden = !input.value && !Object.values(active).some(Boolean);
	};
	const clear = () => {
		input.value = "";
		for (const facet of Object.keys(active)) active[facet] = "";
		apply();
	};
	input.addEventListener("input", apply);
	find("[data-hub-clear]").addEventListener("click", () => {
		clear();
		input.focus();
	});
	find(".hub-rail").addEventListener("keydown", (event) => {
		if (event.key !== "Escape" || find("[data-hub-clear]").hidden) return;
		event.preventDefault();
		clear();
	});
	facets.addEventListener("click", ({ target }) => {
		const { hubFacet: facet, hubValue: value, hubScope: scope } = target.dataset;
		if (facet) {
			active[facet] = value;
			apply();
		} else if (scope !== undefined) {
			for (const button of all("[data-hub-scope]")) button.setAttribute("aria-pressed", String(button === target));
			for (const { row, code } of rows) {
				code.textContent = `pancode hub install ${row.dataset.hubRef}${scope}`;
				find(".copy", row).dataset.copy = code.textContent;
			}
		}
	});
	// A link to a package or an area the filter hides shows the whole list again.
	document.addEventListener("click", ({ target }) => {
		const hash = target.closest('.hub a[href^="#"]')?.hash;
		if (hash && document.getElementById(hash.slice(1))?.closest("[hidden]")) clear();
	});
	// The point beside the areas stands at the one being read.
	const seen = new IntersectionObserver(
		(entries) => {
			for (const { isIntersecting, target } of entries) {
				if (!isIntersecting) continue;
				for (const [index, { section, area }] of groups.entries()) {
					find("a", area).setAttribute("aria-current", String(section === target));
					if (section === target) areas.style.setProperty("--at", index);
				}
			}
		},
		{ rootMargin: "-25% 0px -70%" },
	);
	for (const { section } of groups) seen.observe(section);
	// Wide, the rail shows everything; narrow, its areas and filters fold under one line.
	const wide = matchMedia("(min-width: 901px)");
	const unfold = () => {
		find("[data-hub-more]").open = wide.matches;
	};
	wide.addEventListener("change", unfold);
	unfold();
	if (input.value) apply();
})();
