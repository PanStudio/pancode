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

	// Hero terminal. The page ships the session's final screen. Replay plays the recording's own scenes from
	// its first screen: the welcome, the first turn, /model typed into the composer as the status line's model
	// changes, then the second turn. Every row is in the page already; the replay only reveals it in order.
	const term = document.querySelector("[data-term]");
	const replay = term?.querySelector("[data-term-replay]");
	const rows = term ? [...term.querySelectorAll(".tui-screen > .t-row")] : [];
	const input = term?.querySelector("[data-term-input]");
	const model = term?.querySelector("[data-model-from]");
	const prompt = input?.textContent ?? "";
	const finalModel = model?.textContent ?? "";
	let timers = [];
	const later = (ms, fn) => timers.push(window.setTimeout(fn, ms));
	const finishTerm = () => {
		for (const id of timers) clearTimeout(id);
		timers = [];
		for (const row of rows) row.classList.add("is-in");
		if (input) input.textContent = prompt;
		if (model) {
			model.textContent = finalModel;
			model.classList.remove("is-switched");
		}
		if (term) {
			term.dataset.term = "done";
			delete term.dataset.scene;
		}
		if (replay) {
			replay.textContent = "Replay";
			replay.setAttribute("aria-pressed", "false");
		}
	};
	const startReplay = () => {
		if (!term || !rows.length || reduced.matches) return;
		finishTerm();
		for (const row of rows) row.classList.remove("is-in");
		if (model) model.textContent = model.dataset.modelFrom;
		term.dataset.term = "replay";
		term.dataset.scene = "welcome";
		if (replay) {
			replay.textContent = "Show the end";
			replay.setAttribute("aria-pressed", "true");
		}
		const beat = (n) => rows.filter((row) => row.dataset.beat === String(n));
		let at = 1600;
		const reveal = (group, gap) => {
			for (const row of group) {
				later(at, () => row.classList.add("is-in"));
				at += gap;
			}
		};
		later(at, () => {
			term.dataset.scene = "session";
		});
		at += 200;
		reveal(beat(1), 420);
		at += 500;
		const command = input?.dataset.termInput ?? "";
		for (let i = 1; i <= command.length; i++) {
			later(at, () => {
				if (input) input.textContent = command.slice(0, i);
			});
			at += 55;
		}
		at += 450;
		later(at, () => {
			if (input) input.textContent = prompt;
			if (model) {
				model.textContent = finalModel;
				model.classList.add("is-switched");
			}
		});
		at += 900;
		reveal(beat(2), 420);
		later(at + 200, finishTerm);
	};
	if (term) finishTerm();
	const syncReplayControl = () => {
		if (replay) replay.hidden = reduced.matches;
	};
	if (replay) {
		replay.addEventListener("click", () => {
			if (term?.dataset.term === "replay") finishTerm();
			else startReplay();
		});
		syncReplayControl();
	}
	document.addEventListener("visibilitychange", () => {
		if (document.hidden && term?.dataset.term === "replay") finishTerm();
	});

	reduced.addEventListener("change", () => {
		syncReplayControl();
		if (!reduced.matches) return;
		settleStages();
		finishTerm();
	});
})();
