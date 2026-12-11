// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
(() => {
	const filter = document.querySelector("[data-hub-filter]");
	if (!filter) return;
	const [input, count] = [filter.querySelector("input"), filter.querySelector("[data-hub-count]")];
	const chips = [...filter.querySelectorAll(".hub-chip")];
	const groups = [...document.querySelectorAll("[data-hub-group]")];
	const total = document.querySelectorAll("[data-hub-ref]").length;
	const active = { kind: "", lineage: "" };
	const apply = () => {
		const words = input.value.toLowerCase().split(/\s+/).filter(Boolean);
		for (const c of chips) c.setAttribute("aria-pressed", String(active[c.dataset.hubFacet] === c.dataset.hubValue));
		let shown = 0;
		for (const group of groups) {
			let n = 0;
			for (const row of group.querySelectorAll("[data-hub-ref]")) {
				const { hubText, hubKind, hubLineage } = row.dataset;
				const ok =
					(!active.kind || hubKind === active.kind) &&
					(!active.lineage || hubLineage === active.lineage) &&
					words.every((w) => hubText.toLowerCase().includes(w));
				row.hidden = !ok;
				if (ok) n++;
			}
			group.hidden = !n;
			group.querySelector("[data-hub-group-count]").textContent = String(n);
			shown += n;
		}
		count.textContent = shown
			? `${shown} of ${total} packages`
			: `No package matches. ${total} packages in all; clear the filter to see them.`;
	};
	input.addEventListener("input", apply);
	filter.addEventListener("keydown", (e) => {
		if (e.key !== "Escape" || (!input.value && !active.kind && !active.lineage)) return;
		e.preventDefault();
		input.value = "";
		Object.assign(active, { kind: "", lineage: "" });
		apply();
	});
	filter.addEventListener("click", ({ target }) => {
		const chip = target.closest(".hub-chip");
		if (!chip) return;
		active[chip.dataset.hubFacet] = chip.dataset.hubValue;
		apply();
	});
	filter.hidden = false;
	if (input.value) apply();
})();
