// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
(() => {
	const reduced = matchMedia("(prefers-reduced-motion: reduce)");
	const relief = document.querySelector(".relief");
	if (relief) {
		mountRelief(relief);
		return;
	}

	function mountRelief(svg) {
		if (!("IntersectionObserver" in window)) return;
		const hero = svg.closest("section");
		const plate = svg.querySelector("[data-die]");
		const bed = svg.querySelector(".die-platen");
		const light = svg.querySelector("#relief-light");
		const channel = svg.querySelector(".die-channel");
		const pieces = [...svg.querySelectorAll("[data-piece]")];
		const offsets = { left: [-7, 2], top: [0, -6], right: [7, 2], point: [0, 3] };
		const control = hero.querySelector(".relief-control");
		const proofs = hero.querySelector(".relief-proofs");
		const duration = 2200;
		const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
		let elapsed = reduced.matches ? duration : 0;
		let frame = 0;
		let previous = 0;
		let inView = false;
		let proofsInView = false;
		let printed = false;
		let split = false;
		let targetX = 0;
		let targetY = 0;
		let x = 0;
		let y = 0;
		let spread = 0;
		let travel = 0;
		let bounds;

		function syncProofs() {
			if (printed) return;
			if (reduced.matches) {
				printed = true;
				delete proofs.dataset.impress;
				return;
			}
			const ready = elapsed >= duration * 0.75 || scrollY > 60 || !inView;
			proofs.dataset.impress = ready && proofsInView && !document.hidden ? "printing" : "waiting";
		}
		function draw(time) {
			frame = 0;
			const dt = previous ? Math.min(time - previous, 64) : 16;
			previous = time;
			const still = reduced.matches;
			elapsed = still ? duration : Math.min(duration, elapsed + dt);
			const t = elapsed / duration;
			const ease = t * t * (3 - 2 * t);
			const follow = still ? 1 : 1 - Math.exp(-dt / 105);
			x += ((still ? 0 : targetX) - x) * follow;
			y += ((still ? 0 : targetY) - y) * follow;
			const targetSpread = split ? 1 : still ? 0 : travel * 0.72;
			spread += (targetSpread - spread) * follow;
			const rest = ease * 0.12;
			const open = rest + (1 - rest) * (spread + (1 - spread) * Math.sin(t * Math.PI) ** 2 * 0.92);
			for (const piece of pieces) {
				const [u, v] = offsets[piece.dataset.piece];
				piece.setAttribute("transform", `translate(${u * open} ${v * open})`);
			}

			// Project the cut and its registration bed onto the same plane. Pitch changes the
			// visible separation; the engraved curves stay attached to the face of the stone.
			const angle = -0.025 - ease * 0.36 + x * 0.26;
			const pitch = 0.96 - ease * 0.23 + y * 0.14 - (still ? 0 : travel * 0.08);
			const scale = 5.85 + ease * 0.78;
			const a = scale * Math.cos(angle);
			const b = scale * pitch * Math.sin(angle);
			const c = -scale * Math.sin(angle);
			const d = scale * pitch * Math.cos(angle);
			const left = 310 - (a + c) * 32;
			const top = 208 - (b + d) * 32 - open * 8;
			const matrix = `matrix(${a} ${b} ${c} ${d} ${left} `;
			plate.setAttribute("transform", `${matrix}${top})`);
			bed.setAttribute("transform", `${matrix}${top + 35 + (1 - pitch) * 165})`);
			light.setAttribute("gradientTransform", `translate(${x * 18 + (1 - ease) * 42} ${y * 8})`);
			channel.setAttribute("stroke-dashoffset", 100 * (1 - clamp((open - 0.12) / 0.7, 0, 1)));
			syncProofs();
			if (!still && (t < 1 || Math.abs(targetX - x) + Math.abs(targetY - y) + Math.abs(targetSpread - spread) > 0.001))
				queue();
			else previous = 0;
		}
		function queue() {
			if (!frame && inView && !document.hidden) frame = requestAnimationFrame(draw);
		}
		function sync() {
			if (!inView || document.hidden) {
				cancelAnimationFrame(frame);
				frame = previous = 0;
			} else queue();
			syncProofs();
		}
		function measure() {
			bounds = svg.getBoundingClientRect();
			travel = clamp((innerHeight * 0.05 - bounds.top) / Math.max(1, bounds.height), 0, 1);
			queue();
		}
		function fit() {
			svg.setAttribute("viewBox", boundsForPhone.matches ? "0 30 620 397" : "0 0 620 490");
			measure();
		}
		function aim(u, v) {
			if (reduced.matches) return;
			targetX = u;
			targetY = v;
			queue();
		}
		control.hidden = false;
		control.addEventListener("click", () => {
			split = !split;
			control.setAttribute("aria-pressed", String(split));
			queue();
		});
		hero.addEventListener("pointermove", (event) => {
			if (event.pointerType === "touch" || !inView || !bounds) return;
			aim(
				clamp((event.clientX - bounds.left) / bounds.width, 0, 1) * 2 - 1,
				clamp((event.clientY - bounds.top) / bounds.height, 0, 1) * 2 - 1,
			);
		});
		hero.addEventListener("pointerleave", () => aim(0, 0));
		hero.addEventListener("focusin", (event) => {
			aim(event.target === control ? -0.65 : 0.65, 0.25);
			if (proofs.contains(event.target)) {
				printed = true;
				delete proofs.dataset.impress;
			}
		});
		hero.addEventListener("focusout", () => aim(0, 0));
		proofs.addEventListener("animationend", (event) => {
			if (event.animationName !== "relief-impression" || !event.target.closest(".proof-change")) return;
			printed = true;
			delete proofs.dataset.impress;
		});
		const observer = new IntersectionObserver((entries) => {
			for (const entry of entries) {
				if (entry.target === svg) inView = entry.isIntersecting;
				else proofsInView = entry.isIntersecting;
			}
			if (inView) measure();
			sync();
		});
		observer.observe(svg);
		observer.observe(proofs);
		addEventListener("scroll", () => inView && measure(), { passive: true });
		const boundsForPhone = matchMedia("(max-width: 767px)");
		new ResizeObserver(fit).observe(svg);
		document.addEventListener("visibilitychange", sync);
		reduced.addEventListener("change", sync);
		syncProofs();
	}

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
