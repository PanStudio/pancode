// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// The mark in front of the title: it closes, comes apart into its five parts, and goes further apart as the page moves on.
// Every part is a topic; the links beside the picture do the same work without it.
import { clamp, createEnamel, hex, openMark, outline, TOPICS } from "./research-art.js?v=1469ed2655";

const $ = (s) => document.querySelector(s),
	root = document.documentElement,
	calm = matchMedia("(prefers-reduced-motion: reduce)"),
	stage = $(".front"),
	canvas = $(".front canvas"),
	links = Object.fromEntries(TOPICS.map((t) => [t, $(`.front a[data-topic="${t}"]`)]));

async function start() {
	const art = await createEnamel(canvas);
	if (!art) return;
	let W,
		H,
		X = 0,
		night,
		paper,
		sign,
		lens,
		pixel,
		queued = false,
		seen = true,
		born = 0,
		last = 0;
	const hot = Object.fromEntries(TOPICS.map((t) => [t, 0])),
		at = { x: 0, y: 0 },
		to = { x: 0, y: 0 };
	let over = null,
		fronts = [];
	const layout = () => {
		const box = stage.getBoundingClientRect(),
			spot = $(".stone").getBoundingClientRect();
		const middle = spot.left - box.left + spot.width / 2,
			reach = spot.width * 1.35;
		// The canvas is only as wide as the parts and their shadows go.
		X = Math.max(0, Math.round(middle - reach));
		W = Math.min(Math.round(box.width), Math.round(middle + reach)) - X;
		H = Math.round(box.height);
		canvas.style.left = `${X}px`;
		canvas.style.width = `${W}px`;
		art.size(W, H, Math.min(devicePixelRatio || 1, 2, Math.sqrt(2.4e6 / (W * H))));
		lens = { u: spot.width / 64, x: middle - X, y: spot.top - box.top + spot.height / 2 };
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
	const draw = (now) => {
		queued = false;
		const dt = Math.min(0.05, (now - last) / 1000 || 0.016),
			still = calm.matches,
			t = still ? 60 : born ? Math.max(0, now - born) / 1000 : 0,
			past = still ? 0 : clamp(scrollY / (H * 0.85));
		last = now;
		at.x += (to.x - at.x) * Math.min(1, dt * 5);
		at.y += (to.y - at.y) * Math.min(1, dt * 5);
		let busy = !still && born > 0;
		for (const part of TOPICS) {
			const gap = (over === part ? 1 : 0) - hot[part];
			hot[part] += gap * (still ? 1 : Math.min(1, dt * 7));
			busy ||= Math.abs(gap) > 0.01;
		}
		const mark = openMark({ t, past, at, hot, sign, paper, sway: still ? 0 : clamp((t - 3) / 3) });
		fronts = mark.fronts;
		// The parts rise a little faster than the page, so none meets the foot of the picture.
		pixel = art.draw({
			lens: { ...lens, y: lens.y - past * H * 0.2 },
			light: [-0.55 + at.x * 0.7, 0.85 - at.y * 0.5, 0.95],
			wall: { z: -34, shade: (night ? 0.8 : 0.4) * clamp(mark.open), soft: 0.03 },
			plates: mark.plates,
			night,
			reach: 84 + past * 40,
		});
		if (busy && seen) wake();
	};
	const wake = () => {
		if (!queued) requestAnimationFrame(draw);
		queued = true;
	};
	const pick = (x, y) => {
		if (!pixel) return null;
		const inPoly = (poly) =>
			poly.reduce((on, a, i) => {
				const b = poly[(i + 1) % poly.length];
				return a[1] > y !== b[1] > y && x < ((b[0] - a[0]) * (y - a[1])) / (b[1] - a[1]) + a[0] ? !on : on;
			}, false);
		return (
			[...fronts].sort((a, b) => b.m[14] - a.m[14]).find((s) => outline(s.part, s.m, pixel).some(inPoly))?.part ?? null
		);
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
			to.x = (x / box.width) * 2 - 1;
			to.y = (y / H) * 2 - 1;
		}
		const part = link ? link.dataset.topic : e.target.closest("a, p") ? null : pick(x - X, y);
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
			part = pick(e.clientX - box.left - X, e.clientY - box.top);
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
		stage.classList.remove("drawn");
	});
	colours();
	layout();
	// The picture of the open mark stays until the first frame, which looks the same, has been drawn.
	const first = () => {
		if (!art.ready()) return setTimeout(first, 30);
		stage.classList.add("drawn");
		born = performance.now();
		wake();
	};
	first();
}
start();
