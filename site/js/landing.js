// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
(() => {
	const reduced = matchMedia("(prefers-reduced-motion: reduce)");

	// The hero route fan draws once when it enters view and settles without looping.
	const stages = [...document.querySelectorAll(".pan-stage")];
	let stageObserver;
	const settleStages = () => {
		stageObserver?.disconnect();
		for (const stage of stages) stage.dataset.pan = "idle";
	};
	if (stages.length && !reduced.matches && "IntersectionObserver" in window) {
		const reachable = (entry, share) =>
			entry.boundingClientRect.height * share <= (entry.rootBounds?.height ?? innerHeight) + 1;
		for (const stage of stages) stage.dataset.pan = "pending";
		stageObserver = new IntersectionObserver(
			(entries) => {
				for (const entry of entries) {
					if (!entry.isIntersecting) continue;
					if (entry.intersectionRatio < 0.25 && reachable(entry, 0.25)) continue;
					stageObserver.unobserve(entry.target);
					requestAnimationFrame(() => {
						entry.target.dataset.pan = "idle";
					});
				}
			},
			{ threshold: [0, 0.25] },
		);
		for (const stage of stages) stageObserver.observe(stage);
	} else settleStages();

	// Hero terminal: the final frame is visible on first paint; Replay plays the rows once on demand.
	const term = document.querySelector(".term[data-term]");
	const rows = term ? [...term.querySelectorAll(".t-row")] : [];
	const replay =
		term?.closest(".hero-stage")?.querySelector("[data-term-replay]") ?? term?.querySelector("[data-term-replay]");
	let timer = 0;
	const finishTerm = () => {
		clearTimeout(timer);
		timer = 0;
		for (const row of rows) row.classList.add("is-in");
		if (term) term.dataset.term = "done";
		if (replay) {
			replay.textContent = "Replay";
			replay.setAttribute("aria-pressed", "false");
		}
	};
	const startReplay = () => {
		if (!term || !rows.length || reduced.matches) return;
		clearTimeout(timer);
		for (const row of rows) row.classList.remove("is-in");
		term.dataset.term = "replay";
		if (replay) {
			replay.textContent = "Show all";
			replay.setAttribute("aria-pressed", "true");
		}
		let index = 0;
		const next = () => {
			rows[index++]?.classList.add("is-in");
			if (index < rows.length) timer = window.setTimeout(next, 180);
			else finishTerm();
		};
		timer = window.setTimeout(next, 120);
	};
	if (term) finishTerm();
	const syncReplayControl = () => {
		if (!replay) return;
		replay.hidden = reduced.matches;
	};
	if (replay) {
		replay.addEventListener("click", () => {
			if (term?.dataset.term === "replay") finishTerm();
			else startReplay();
		});
		syncReplayControl();
	}

	reduced.addEventListener("change", () => {
		syncReplayControl();
		if (!reduced.matches) return;
		settleStages();
		finishTerm();
	});
})();
