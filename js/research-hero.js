// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
(() => {
	const hero = document.querySelector(".research-hero");
	if (!hero || !("IntersectionObserver" in window)) return;
	const svg = hero.querySelector(".research-die");
	const plate = svg.querySelector("[data-research-die]");
	const bed = svg.querySelector(".research-die-platen");
	const light = svg.querySelector("#research-die-light");
	const channel = svg.querySelector(".research-die-channel");
	const pieces = svg.querySelectorAll("[data-research-piece]");
	const offsets = { left: [-7, 2], top: [0, -6], right: [7, 2], point: [0, 3] };
	const control = hero.querySelector(".research-hero-control");
	const reduced = matchMedia("(prefers-reduced-motion: reduce)");
	const narrow = matchMedia("(max-width: 767px)");
	const duration = 2200;
	const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
	let elapsed = reduced.matches ? duration : 0;
	let frame = 0;
	let previous = 0;
	let inView = false;
	let exploded = false;
	let targetX = 0;
	let targetY = 0;
	let x = 0;
	let y = 0;
	let spread = 0;
	let travel = 0;
	let bounds;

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
		const targetSpread = exploded ? 1 : still ? 0 : travel * 0.72;
		spread += (targetSpread - spread) * follow;
		const rest = ease * 0.12;
		const open = rest + (1 - rest) * (spread + (1 - spread) * Math.sin(t * Math.PI) ** 2 * 0.92);
		for (const piece of pieces) {
			const [u, v] = offsets[piece.dataset.researchPiece];
			piece.setAttribute("transform", `translate(${u * open} ${v * open})`);
		}

		// Project the die and its registration bed onto parallel planes. The engraving moves
		// with the face; the raking light moves across it.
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
		if (!still && (t < 1 || Math.abs(targetX - x) + Math.abs(targetY - y) + Math.abs(targetSpread - spread) > 0.001))
			queue();
		else previous = 0;
	}
	function queue() {
		if (!frame && inView && !document.hidden) frame = requestAnimationFrame(draw);
	}
	function measure() {
		if (!inView || document.hidden) return;
		bounds = svg.getBoundingClientRect();
		travel = clamp((innerHeight * 0.05 - bounds.top) / Math.max(1, bounds.height), 0, 1);
		queue();
	}
	function sync() {
		if (inView && !document.hidden) measure();
		else {
			cancelAnimationFrame(frame);
			frame = previous = 0;
		}
	}
	function fit() {
		svg.setAttribute("viewBox", narrow.matches ? "0 30 620 397" : "0 0 620 490");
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
		exploded = !exploded;
		control.setAttribute("aria-pressed", String(exploded));
		queue();
	});
	hero.addEventListener("pointermove", (event) => {
		if (reduced.matches || event.pointerType === "touch" || !inView || !bounds) return;
		aim(
			clamp((event.clientX - bounds.left) / bounds.width, 0, 1) * 2 - 1,
			clamp((event.clientY - bounds.top) / bounds.height, 0, 1) * 2 - 1,
		);
	});
	hero.addEventListener("pointerleave", () => aim(0, 0));
	hero.addEventListener("focusin", (event) => aim(event.target === control ? -0.65 : 0.65, 0.25));
	hero.addEventListener("focusout", () => aim(0, 0));
	new IntersectionObserver(([entry]) => {
		inView = entry.isIntersecting;
		sync();
	}).observe(svg);
	fit();
	narrow.addEventListener("change", fit);
	addEventListener("resize", measure, { passive: true });
	addEventListener("scroll", () => !reduced.matches && measure(), { passive: true });
	document.addEventListener("visibilitychange", sync);
	reduced.addEventListener("change", sync);
})();
