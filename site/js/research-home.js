// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// The mark in front of the title: it arrives whole, comes apart into its five parts, and goes further apart as the page moves on.
// Every part is a topic; the links beside the picture do the same work without it.
import { chain, clamp, createEnamel, hex, mix, outline, PARTS, place, TOPICS } from "./research-art.js";

const $ = (s) => document.querySelector(s),
	root = document.documentElement,
	calm = matchMedia("(prefers-reduced-motion: reduce)"),
	stage = $(".cover"),
	canvas = $(".cover canvas"),
	links = Object.fromEntries(TOPICS.map((t) => [t, $(`.cover a[data-topic="${t}"]`)]));

// Where each part goes when the mark opens, how it turns, and the engraving: centre, lines per unit.
const POSE = {
	memory: { by: [-15, -5, 8], turn: [0.2, 0.05, 0.05], tune: [4, 64, 1.15, 1] },
	drivers: { by: [1, 15, 4], turn: [0.05, -0.2, -0.03], tune: [32, 44, 3.4, 1] },
	protection: { by: [0, 1, -12], turn: [0, 0, 0], tune: [32, 32, 1.35, 1] },
	accounting: { by: [1, -5, 27], turn: [0.12, 0.02, 0.05], tune: [32, 52, 1.7, 1] },
	scheduling: { by: [15, -5, 8], turn: [-0.14, 0.05, -0.05], tune: [32, 32, 1.05, 1] },
};
const PLATES = 7;

function start() {
	const art = createEnamel(canvas);
	if (!art) return root.classList.add("still");
	let W,
		H,
		night,
		paper,
		sign,
		lens,
		pixel,
		frame,
		seen = true,
		born = 0,
		last = 0;
	const hot = Object.fromEntries(TOPICS.map((t) => [t, 0])),
		at = { x: 0, y: 0 },
		to = { x: 0, y: 0 };
	let over = null,
		shapes = [];
	const layout = () => {
		const box = stage.getBoundingClientRect(),
			spot = $(".stone").getBoundingClientRect();
		W = Math.round(box.width);
		H = Math.round(box.height);
		art.size(W, H, Math.min(devicePixelRatio || 1, 2, Math.sqrt(3.2e6 / (W * H))));
		lens = { u: spot.width / 64, x: spot.left - box.left + spot.width / 2, y: spot.top - box.top + spot.height / 2 };
		wake();
	};
	const colours = () => {
		const css = getComputedStyle(root),
			ink = (n) => hex(css.getPropertyValue(`--pancode-${n}`).trim());
		night = root.dataset.theme !== "light";
		paper = hex(css.getPropertyValue("--paper").trim());
		sign = night ? [ink("ink1"), ink("ink3")] : [ink("slate4"), ink("slate2")];
		wake();
	};
	const spring = (t) => (t <= 0 ? 0 : 1 - Math.exp(-4.6 * t) * (Math.cos(4.4 * t) + 0.75 * Math.sin(4.4 * t)));
	const draw = (now) => {
		frame = 0;
		const dt = Math.min(0.05, (now - last) / 1000 || 0.016),
			still = calm.matches,
			t = still ? 60 : (now - born) / 1000,
			past = still ? 0 : clamp(scrollY / (H * 0.85)),
			flat = 1 - clamp((t - 0.15) / 0.7);
		last = now;
		at.x += (to.x - at.x) * Math.min(1, dt * 5);
		at.y += (to.y - at.y) * Math.min(1, dt * 5);
		const sway = still ? 0 : Math.min(1, Math.max(0, t - 2) / 3),
			open = spring(t - 0.35),
			body = place(
				[0, 0, 0],
				(-0.44 + at.x * 0.2 - past * 0.42 + Math.sin(t * 0.42) * 0.045 * sway) * open,
				(0.27 + at.y * 0.12 + past * 0.2 + Math.sin(t * 0.31 + 1) * 0.03 * sway) * open,
				0.05 * open,
			),
			plates = [];
		shapes = [];
		let busy = !still;
		TOPICS.forEach((part, k) => {
			const p = POSE[part],
				goal = over === part ? 1 : 0;
			hot[part] += (goal - hot[part]) * (still ? 1 : Math.min(1, dt * 7));
			busy ||= Math.abs(goal - hot[part]) > 0.01;
			const h = hot[part],
				o = spring(t - 0.35 - k * 0.06),
				far = o * (1 + past * 0.9),
				[ax, ay] = PARTS[part].at,
				gap = mix(0.86, 2 + h * 2.1 + past * 3.4 + Math.sin(t * 0.6 + k * 1.3) * 0.16 * sway, clamp(o, 0, 1.2)),
				seat = chain(
					body,
					place(
						[ax - 32 + p.by[0] * far * (1 + h * 0.12), 32 - ay + p.by[1] * far * (1 + h * 0.12), p.by[2] * far + h * 9 * o],
						p.turn[0] * o + h * 0.2,
						p.turn[1] * o - h * 0.12,
						p.turn[2] * o,
					),
				);
			const c = part === "protection" ? sign.map((x) => x.map((v, i) => mix(v, paper[i], flat))) : undefined;
			for (let i = 0; i < PLATES; i++)
				plates.push({ part, m: chain(seat, place([0, 0, -i * gap])), t: 0.8, tune: p.tune, flat, hot: h, c });
			shapes.push({ part, m: plates.at(-PLATES).m, z: plates.at(-PLATES).m[14] });
		});
		pixel = art.draw({
			lens,
			light: [-0.55 + at.x * 0.7, 0.85 - at.y * 0.5, 0.95],
			wall: { z: -34, shade: (night ? 0.8 : 0.4) * clamp(open, 0, 1), soft: 0.03 },
			plates,
			night,
			reach: 84 + past * 50,
		});
		if (busy && seen) wake();
	};
	const wake = () => {
		frame ||= requestAnimationFrame(draw);
	};
	const pick = (x, y) => {
		if (!pixel) return null;
		const inPoly = (poly) =>
			poly.reduce((on, a, i) => {
				const b = poly[(i + 1) % poly.length];
				return a[1] > y !== b[1] > y && x < ((b[0] - a[0]) * (y - a[1])) / (b[1] - a[1]) + a[0] ? !on : on;
			}, false);
		return [...shapes].sort((a, b) => b.z - a.z).find((s) => outline(s.part, s.m, pixel).some(inPoly))?.part ?? null;
	};
	const point = (part) => {
		if (part === over) return;
		over = part;
		for (const t of TOPICS) links[t].classList.toggle("on", t === part);
		wake();
	};
	stage.addEventListener("pointermove", (e) => {
		if (e.pointerType === "touch") return;
		const box = stage.getBoundingClientRect(),
			x = e.clientX - box.left,
			y = e.clientY - box.top,
			link = e.target.closest?.("a[data-topic]");
		if (!calm.matches) {
			to.x = (x / W) * 2 - 1;
			to.y = (y / H) * 2 - 1;
		}
		const part = link ? link.dataset.topic : e.target.closest("a, p") ? null : pick(x, y);
		stage.style.cursor = part && !link ? "pointer" : "";
		point(part);
	});
	stage.addEventListener("pointerleave", () => {
		to.x = to.y = 0;
		point(null);
	});
	stage.addEventListener("click", (e) => {
		if (e.target.closest("a")) return;
		const box = stage.getBoundingClientRect(),
			part = pick(e.clientX - box.left, e.clientY - box.top);
		if (part) links[part].click();
	});
	for (const t of TOPICS) {
		links[t].addEventListener("focus", () => links[t].matches(":focus-visible") && point(t));
		links[t].addEventListener("blur", () => point(null));
	}
	new IntersectionObserver(([e]) => {
		seen = e.isIntersecting;
		if (seen) wake();
	}).observe(stage);
	new MutationObserver(colours).observe(root, { attributeFilter: ["data-theme"] });
	new ResizeObserver(layout).observe(stage);
	addEventListener("scroll", () => seen && wake(), { passive: true });
	canvas.addEventListener("webglcontextlost", (e) => {
		e.preventDefault();
		root.classList.remove("live");
		root.classList.add("still");
	});
	colours();
	layout();
	born = performance.now();
	draw(born);
	root.classList.add("live");
}
try {
	start();
} catch (e) {
	root.classList.add("still");
	throw e;
}
