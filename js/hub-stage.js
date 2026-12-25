// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// Where the blocks of the relief stand: together as the mark at the top of the page, then area by area on the tiles below it.
// The pointer raises what is under it, a search raises what it finds. hub-scene.js draws; hub.js says what was found.
import { clamp, mix, smooth } from "./docs-scene.js?v=2e4087dd98";
import { cells, emblem } from "./hub-mark.js?v=1d407beb26";
import { createRelief } from "./hub-scene.js?v=26f2ca89b9";

const root = document.documentElement;
const calm = matchMedia("(prefers-reduced-motion: reduce)");
const INK = [0.62, 0.78, 1, 0.9];
const out = (t) => 1 - (1 - clamp(t)) ** 3;
// Past its mark and back, once: how a block arrives.
const spring = (t) => (t <= 0 ? 0 : t >= 1 ? 1 : 1 - Math.exp(-6 * t) * Math.cos(9 * t));

/** rows: [{ ref, kind, name, area }] in the catalog's order. go(ref, box) opens a package from where its block stands. Returns null without WebGL. */
export async function stage(rows, go) {
	const canvas = document.querySelector("#hub-view");
	const home = document.querySelector(".hub-stage");
	const tag = document.querySelector(".hub-tag");
	const tiles = new Map([...document.querySelectorAll("[data-hub-tile]")].map((el) => [el.dataset.hubTile, el]));
	const counts = Object.fromEntries([...tiles.keys()].map((id) => [id, rows.filter((row) => row.area === id).length]));
	const cut = cells(counts);
	const taken = {};
	const blocks = rows.map((row) => {
		const { facet, cells: own } = cut[row.area];
		taken[row.area] = (taken[row.area] ?? -1) + 1;
		return {
			facet,
			poly: own[taken[row.area]],
			paint(x) {
				for (const { poly, tone } of emblem(row.kind, row.name)) {
					x.globalAlpha = INK[tone];
					x.beginPath();
					for (const p of poly) x.lineTo(...p);
					x.fill();
				}
			},
		};
	});
	const S = await createRelief(canvas, blocks);
	if (!S) return null;
	const boxes = Object.fromEntries(
		Object.entries(cut).map(([id, { cells: own }]) => {
			const points = own.flat();
			const xs = points.map((p) => p[0]);
			const ys = points.map((p) => p[1]);
			return [id, [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]];
		}),
	);
	const state = blocks.map((_, i) => ({
		lift: 0,
		dim: 0,
		hot: 0,
		far: Math.hypot(S.parts[i].cx - 32, S.parts[i].cy - 40),
	}));
	let W = 1;
	let H = 1;
	// How much taller the canvas is than the window (hub.css).
	let spare = 0;
	let drawn = 0;
	let up = false;
	let mark = { x: 0, y: 0, u: 1 };
	let places = {};
	let foot = 0;
	// How far each area is on its way from the mark to its tile, 0 to 1.
	const moved = Object.fromEntries([...tiles.keys()].map((id) => [id, 0]));
	let found = null;
	let warm = null;
	let hover = -1;
	const eye = { x: 0, y: 0, z: 1 };
	const lean = [0, 0];
	const push = [0, 0];
	let pointer = null;
	let born = null;
	let awake = 0;
	let running = false;
	let before = 0;
	let pace = 16;
	let resting = false;
	let poses = [];
	const page = (el) => {
		const b = el.getBoundingClientRect();
		return { x: b.left, y: b.top + scrollY, w: b.width, h: b.height };
	};
	const layout = () => {
		W = root.clientWidth;
		H = innerHeight;
		spare = canvas.offsetHeight - H;
		S.size(W, canvas.offsetHeight, Math.min(devicePixelRatio || 1, W * H > 1.8e6 ? 1.25 : W < 700 ? 2 : 1.6));
		const b = page(home);
		mark = { x: b.x + b.w / 2, y: b.y + b.h / 2, u: Math.min(b.w, b.h) / 56 };
		places = {};
		foot = mark.y + mark.u * 40;
		for (const [id, el] of tiles) {
			const r = page(el.querySelector(".hub-tile-stage"));
			if (!r.w) continue;
			const [x0, y0, x1, y1] = boxes[id];
			const u = Math.min(r.w / (x1 - x0), r.h / (y1 - y0), mark.u * 1.1) * 0.8;
			foot = Math.max(foot, r.y + r.h);
			places[id] = {
				x: r.x + r.w / 2 - ((x0 + x1) / 2) * u,
				y: r.y + r.h / 2 - ((y0 + y1) / 2) * u,
				u,
				// An area leaves when its tile comes into view, and at the latest while the mark still shows.
				at: Math.min(r.y - H * 0.72, mark.y + mark.u * 8),
			};
		}
		wake();
	};
	const pose = (i, now, dt) => {
		const s = state[i];
		const p = S.parts[i];
		const there = places[rows[i].area];
		const age = born === null ? 0 : (now - born) / 1000;
		const still = calm.matches;
		const e = smooth(0, 1, clamp(moved[rows[i].area] * 1.5 - (s.far / 40) * 0.5));
		const a = { x: mark.x + (p.cx - 32) * mark.u, y: mark.y + (p.cy - 32) * mark.u, u: mark.u };
		const b = there ? { x: there.x + p.cx * there.u, y: there.y + p.cy * there.u, u: there.u } : a;
		const wave = still
			? 0.5 + 0.5 * Math.sin(i * 2.4)
			: 0.5 + 0.5 * Math.sin(age * 0.55 + p.cx * 0.16 + i * 2.4) * Math.cos(age * 0.31 - p.cy * 0.11);
		const size = Math.min(1, mark.u / 9);
		const rest = mix(mix(20, 96, wave ** 1.6) * size, mix(12, 40, wave) * clamp(b.u / 8, 0.5, 1.2), e);
		// The hand: the block under it stands highest and its neighbours follow.
		let near = 0;
		if (pointer && !still) {
			const d = Math.hypot(pointer.x - s.x, pointer.y - s.y) / (mix(a.u, b.u, e) * 15);
			near = clamp(1 - d) ** 2;
		}
		const hit = found ? found.has(rows[i].ref) : true;
		const want = found
			? hit
				? 118 * size
				: 3
			: rest + near * 46 * size + (hover === i ? 34 * size : 0) + (warm === rows[i].area ? 26 : 0);
		const k = still || !dt ? 1 : 1 - Math.exp(-dt * 9);
		s.lift += (want - s.lift) * k;
		s.dim += ((hit ? 0 : 1) - s.dim) * k;
		s.hot += ((hover === i || (found && hit) || warm === rows[i].area ? 1 : 0) - s.hot) * k;
		const rise = still ? 1 : spring((age - 0.25 - s.far * 0.02) / 1.5);
		const u = mix(a.u, b.u, e);
		return {
			// Down first, then across, so nothing passes over the words beside the mark.
			x: mix(a.x, b.x, smooth(0.45, 1, e)),
			y: mix(a.y, b.y, smooth(0, 0.8, e)) - scrollY,
			u,
			up: s.lift * rise + Math.sin(Math.PI * e) * 110 * size,
			hot: s.hot,
			dim: s.dim,
			ink: (still ? 1 : out((age - 0.5 - s.far * 0.02) / 0.8)) * smooth(3.4, 5, p.r * u * 0.3) * (1 - s.dim * 0.7),
		};
	};
	const under = () => {
		if (!pointer) return -1;
		let best = -1;
		for (const [i, o] of poses.entries()) {
			const k = eye.z / (eye.z - o.up);
			const x = (eye.x + (pointer.x - eye.x) / k - o.x) / o.u + S.parts[i].cx;
			const y = (eye.y + (pointer.y - eye.y) / k - o.y) / o.u + S.parts[i].cy;
			const inside = blocks[i].poly.every(([a, b], j, all) => {
				const [c, d] = all[(j + 1) % all.length];
				return (c - a) * (y - b) - (d - b) * (x - a) >= -0.05;
			});
			if (inside && (best < 0 || o.up > poses[best].up)) best = i;
		}
		return best;
	};
	const name = () => {
		tag.hidden = hover < 0;
		canvas.parentElement.classList.toggle("hub-pointing", hover >= 0);
		if (hover < 0) return;
		const t = S.top(poses[hover], eye);
		const left = t.x > W - 200;
		tag.dataset.side = left ? "left" : "right";
		tag.style.transform = `translate(${(t.x + (left ? -1 : 1) * S.parts[hover].r * poses[hover].u).toFixed(1)}px,${t.y.toFixed(1)}px)`;
	};
	const frame = (now) => {
		if (resting && born !== null) {
			running = false;
			return;
		}
		// A frame can carry a time from before the call that asked for it.
		const dt = Math.min(0.25, Math.max(0, now - before) / 1000);
		pace += (Math.min(200, now - before) - pace) * 0.12;
		before = now;
		// Where frames come slowly the blocks still answer, and stand still in between.
		let busy = !calm.matches && (now - awake < (pace > 45 ? 1500 : 9000) || now - born < 3200);
		for (const j of [0, 1]) {
			push[j] *= Math.exp(-dt * 1.4);
			lean[j] += (push[j] - lean[j]) * (1 - Math.exp(-dt * 5));
		}
		for (const id in moved) {
			const goal = +(scrollY > places[id]?.at);
			moved[id] = calm.matches || born === null ? goal : clamp(moved[id] + (goal ? dt : -dt) / 1.1);
			busy ||= moved[id] !== goal;
		}
		// The spare height lies ahead of the scroll, so what comes into the window before the next picture is on this one.
		if (scrollY !== drawn) up = scrollY < drawn;
		drawn = scrollY;
		const above = up ? spare : 0;
		const shown = scrollY < foot + above;
		canvas.style.visibility = shown ? "" : "hidden";
		if (shown) {
			const t = clamp(scrollY / mark.y);
			eye.x = mix(mark.x + W * 0.2, W * 0.5, t) + lean[0] * W * 0.22;
			eye.y = mix(mark.y + H * 0.16, H * 0.55, t) + lean[1] * H * 0.25;
			eye.z = Math.max(760, Math.min(1250, W * 0.8));
			poses = rows.map((_, i) => pose(i, now, dt));
			for (const [i, o] of poses.entries()) Object.assign(state[i], S.top(o, eye));
			S.draw(
				poses.map((o) => ({ ...o, y: o.y + above })),
				{ ...eye, y: eye.y + above },
			);
			// The picture lies on the page where it was drawn, so between two frames it scrolls with the page.
			canvas.style.transform = `translateY(${scrollY - above}px)`;
			const over = under();
			if (over !== hover) {
				hover = over;
				if (hover >= 0) {
					tag.firstElementChild.textContent = `${rows[hover].name}, ${rows[hover].kind}`;
				}
			}
			name();
			// The first picture is the mark as it was, whole; the blocks rise from there, however long that picture took.
			if (born === null) {
				root.classList.add("hub-drawn");
				born = awake = performance.now();
				busy = !calm.matches;
			}
		} else {
			busy = false;
			if (hover >= 0) {
				hover = -1;
				name();
			}
		}
		if (busy) requestAnimationFrame(frame);
		else running = false;
	};
	const wake = () => {
		awake = performance.now();
		if (running) return;
		running = true;
		before = awake;
		requestAnimationFrame(frame);
	};
	const paint = () => {
		S.theme(root.dataset.theme !== "light", getComputedStyle(root).getPropertyValue("--hub-shade").trim());
		wake();
	};
	new MutationObserver(paint).observe(root, { attributeFilter: ["data-theme"] });
	addEventListener("scroll", wake, { passive: true });
	addEventListener("resize", layout);
	new ResizeObserver(layout).observe(document.querySelector("main"));
	calm.addEventListener("change", wake);
	addEventListener(
		"pointermove",
		(event) => {
			if (event.pointerType !== "mouse") return;
			const on = event.target.closest?.(".hub-stage, [data-hub-tile], .hub-front");
			const last = pointer;
			pointer = on ? { x: event.clientX, y: event.clientY } : null;
			if (last && pointer) {
				push[0] = clamp(push[0] + ((pointer.x - last.x) / W) * 1.6, -1, 1);
				push[1] = clamp(push[1] + ((pointer.y - last.y) / H) * 1.6, -1, 1);
			}
			if (pointer || last) wake();
		},
		{ passive: true },
	);
	document.addEventListener("pointerleave", () => {
		pointer = null;
		wake();
	});
	home.addEventListener("click", (event) => {
		if (hover < 0) return;
		event.preventDefault();
		const at = S.top(poses[hover], eye);
		const size = S.parts[hover].r * poses[hover].u * 1.4;
		go(rows[hover].ref, { left: at.x - size / 2, top: at.y - size / 2, width: size });
	});
	for (const [id, el] of tiles)
		for (const [type, value] of [
			["pointerenter", id],
			["pointerleave", null],
			["focusin", id],
			["focusout", null],
		])
			el.addEventListener(type, () => {
				warm = value;
				wake();
			});
	paint();
	layout();
	return {
		found(refs) {
			found = refs;
			wake();
		},
		/** While a package is open over the page the scene waits. */
		rest(on) {
			resting = on;
			pointer = null;
			wake();
		},
	};
}
