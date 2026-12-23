// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// What the reader has done, and where every piece hangs for each place on the page. The scene itself is docs-scene.js.
import { clamp, createScene, mix, PIECES, smooth, TALL, WIDE } from "./docs-scene.js";

// Addresses from before this page: ?d= named a guide, and /docs.html held the install guide with its sections.
const guide = new URLSearchParams(location.search).get("d");
if (/^guide\/[a-z0-9-]+\.md$/.test(guide)) location.replace(`/docs/${guide.slice(0, -3)}.html${location.hash}`);
else if (location.hash.length > 1 && !document.getElementById(decodeURIComponent(location.hash.slice(1))))
	location.replace(`/docs/install.html${location.hash}`);

const $ = (s) => document.querySelector(s),
	$$ = (s) => [...document.querySelectorAll(s)],
	root = document.documentElement,
	calm = matchMedia("(prefers-reduced-motion: reduce)");

// The menu names the side the reader came for.
const side = () => {
	const here = location.hash === "#tutorials" ? "/docs.html#tutorials" : "/docs.html";
	for (const a of $$('.mast nav a[href^="/docs.html"]')) a.ariaCurrent = a.getAttribute("href") === here ? "page" : null;
};
addEventListener("hashchange", side);
side();

// What the reader has done, kept on their machine.
const KEY = "pancode-learn",
	steps = $$(".step");
let done = new Set();
try {
	done = new Set(JSON.parse(localStorage.getItem(KEY) ?? "[]").filter((x) => steps.some((s) => s.id === x)));
} catch {
	/* A blocked or damaged store only means nothing is remembered. */
}
const main = $("main"),
	go = $("#go"),
	first = go.textContent,
	mark = () => {
		steps.forEach((s) => {
			const b = s.querySelector(".done"),
				on = done.has(s.id);
			b.hidden = false;
			b.setAttribute("aria-pressed", on);
			b.lastElementChild.textContent = on ? "Done" : "Mark as done";
		});
		const next = steps.find((s) => !done.has(s.id));
		if (done.size && next) {
			go.href = `#${next.id}`;
			go.textContent = `Continue with ${next.dataset.name}`;
		} else {
			go.href = "#start";
			go.textContent = first;
		}
		go.hidden = !next;
	};
for (const s of steps)
	s.querySelector(".done").addEventListener("click", () => {
		if (!done.delete(s.id)) done.add(s.id);
		try {
			localStorage.setItem(KEY, JSON.stringify([...done]));
		} catch {
			/* Same as above. */
		}
		mark();
		again();
	});
mark();

let wake = () => {},
	again = () => {};
if (root.classList.contains("live"))
	live().catch((e) => {
		console.error(e);
		plain();
	});
else plain();
// Without WebGL a small flat mark stays in sight instead: empty places ahead, the current step's piece set apart, the ones behind and the done ones in place.
function plain() {
	root.classList.remove("live");
	const pieces = $$(".follow path"),
		whole = $(".whole"),
		all = $("#all");
	const follow = () => {
		let at = -1;
		steps.forEach((s, i) => {
			if (s.getBoundingClientRect().top < innerHeight * 0.55) at = i;
		});
		if (all.getBoundingClientRect().top < innerHeight * 0.75) at = steps.length;
		for (const e of pieces) {
			const k = +e.dataset.step;
			e.setAttribute("class", k === at ? "now" : k < at || done.has(steps[k].id) ? "in" : "ahead");
		}
		whole.classList.toggle("on", at === steps.length || done.size === steps.length);
	};
	wake = again = follow;
	addEventListener("scroll", follow, { passive: true });
	follow();
}

async function live() {
	await Promise.race([document.fonts.load("500 46px Commissioner"), new Promise((r) => setTimeout(r, 1500))]);
	const canvas = $("#view"),
		links = $$(".order ol a"),
		S = createScene(
			canvas,
			links.map((a) => a.lastChild.textContent),
		);
	if (!S) return plain();
	const paint = () => {
		const cs = getComputedStyle(root),
			at = (n) => cs.getPropertyValue(`--scene-${n}`).trim();
		S.theme({
			sky: at("sky"),
			haze: at("haze"),
			near: at("near"),
			line: at("line"),
			night: root.dataset.theme !== "light",
		});
		wake();
	};
	paint();
	new MutationObserver(paint).observe(root, { attributeFilter: ["data-theme"] });
	canvas.addEventListener("webglcontextlost", (e) => {
		e.preventDefault();
		plain();
	});
	let W,
		H,
		small,
		head,
		lens,
		end,
		top0,
		spots = [],
		words = [0, 0],
		sigma,
		hero,
		tops,
		marks,
		R,
		band,
		slot;
	const n = steps.length,
		all = $("#all"),
		heroEl = $(".hero"),
		lead = $(".lead");
	function layout() {
		W = root.clientWidth;
		H = canvas.clientHeight;
		small = W <= 860;
		head = $(".mast").offsetHeight;
		S.size(W, H, Math.min(devicePixelRatio || 1, W * H > 2.2e6 ? 1.25 : 2));
		if (small) {
			band = parseFloat(getComputedStyle($(".step")).scrollMarginTop) + 6;
			const u = (band - 48) / 58;
			lens = { u, x: W / 2, y: head + band / 2 - 4 };
			end = lens;
			R = W - 28;
			top0 = { u: (W - 70) / 58, x: W / 2, y: 0 };
			sigma = Math.min((W - 14) / 58, 8.4);
			slot = $(".go").offsetTop + $(".go").offsetHeight + 24;
			root.style.setProperty("--slot-top", `${slot - head}px`);
			root.style.setProperty("--slot", `${sigma * 95}px`);
			hero = { x: W / 2, y: slot };
			top0.y = slot + sigma * 46;
		} else {
			const col = $(".west").offsetWidth,
				edge = $(".step .west").getBoundingClientRect().left;
			R = W - 2 * (edge + col + 22);
			lens = { u: Math.min((R * 0.7) / 56, ((H - head) * 0.6) / 56), x: W / 2, y: head + (H - head) * 0.52 };
			end = { u: Math.min((R * 0.84) / 56, ((H - head) * 0.66) / 56), x: W / 2, y: head + (H - head) * 0.5 };
			const h1 = $("h1").offsetTop,
				top = head + 4;
			sigma = Math.min((h1 - top) / 48.5, (W - 24) / 128);
			hero = { x: W / 2, y: (top + h1) / 2 - 4 };
			top0 = {
				u: done.size === n ? (h1 - top - 30) / 58 : Math.min((7.4 * sigma) / 10.6, (h1 - top) / 60),
				x: W / 2,
				y: hero.y,
			};
		}
		words = small ? [-9e3, -9e3] : [lead.offsetTop + lead.offsetParent.offsetTop, heroEl.offsetTop + heroEl.offsetHeight];
		const y = (e) => {
			const b = e.getBoundingClientRect();
			return b.top + scrollY;
		};
		tops = steps.map((s) => y(s) + (small ? -head - band + 10 : s.offsetHeight / 2 - (H + head) / 2));
		tops.push(y(all) - head - (small ? band : 0));
		marks = [0, ...tops];
		spots = place();
		wake();
	}
	// First view: the loose pieces make room for the ones already in place.
	function place() {
		const wide = small ? 1 : clamp((W / 2 - 16) / (65.5 * sigma), 1, 1.5);
		const at = (small ? TALL : WIDE).map((o) => [o[0] * sigma * wide, o[1] * sigma]),
			kept = (k) => done.has(steps[k].id);
		if (small || !done.size) return at;
		const box = PIECES.filter((P) => P.side >= 0).map((P) => {
			const o = WIDE[P.step],
				k = kept(P.step) ? top0.u : sigma * o[2] * 1.04,
				h = [((P.box[2] - P.box[0]) / 2) * k, ((P.box[3] - P.box[1]) / 2) * k];
			return kept(P.step)
				? { x: ((P.box[0] + P.box[2]) / 2 - 32) * k, y: ((P.box[1] + P.box[3]) / 2 - 32) * k, h, fixed: true }
				: { x: at[P.step][0], y: at[P.step][1], h, fixed: !P.step };
		});
		const maxY = 24.5 * sigma,
			maxX = W / 2 - 14;
		for (let t = 0; t < 160; t++)
			for (const a of box)
				if (!a.fixed) {
					for (const b of box) {
						if (a === b) continue;
						const dx = a.x - b.x,
							dy = a.y - b.y,
							ox = a.h[0] + b.h[0] + (b.fixed ? 14 : -8) - Math.abs(dx),
							oy = a.h[1] + b.h[1] + (b.fixed ? 10 : -8) - Math.abs(dy);
						if (ox > 0 && oy > 0) {
							if (ox < oy) a.x += (b.fixed ? 1 : Math.sign(dx) || 1) * ox * 0.3;
							else a.y += (Math.sign(dy) || 1) * oy * 0.3;
						}
					}
					a.x = clamp(a.x, a.h[0] + 6, maxX - a.h[0]);
					a.y = clamp(a.y, a.h[1] - maxY, maxY - a.h[1]);
				}
		return box.map((b, k) => (kept(k) ? at[k] : [b.x, b.y]));
	}
	// The place on the page as a number: -1 at the top, 0 to 7 at the steps, 8 at the full list.
	const where = () => {
		const s = scrollY;
		let i = 0;
		while (i < marks.length - 1 && s >= marks[i + 1]) i++;
		if (i === marks.length - 1) return n;
		const f = (s - marks[i]) / Math.max(1, marks[i + 1] - marks[i]);
		return i - 1 + f;
	};
	const pose = (i, p, L, drop) => {
		const P = PIECES[i],
			k = P.step,
			m = P.side,
			o = (small ? TALL : WIDE)[k],
			c = P.c,
			half = [(P.box[2] - P.box[0]) / 2, (P.box[3] - P.box[1]) / 2],
			off = [(P.box[0] + P.box[2]) / 2 - c[0], (P.box[1] + P.box[3]) / 2 - c[1]];
		const home = { x: L.x + (c[0] - 32) * L.u, y: L.y + (c[1] - 32) * L.u, s: 1, yaw: 0, pitch: 0 };
		const s0 = (o[2] * sigma) / L.u,
			hang = {
				x: hero.x + (m || 1) * spots[k][0] - off[0] * sigma * o[2],
				y: hero.y + spots[k][1] - off[1] * sigma * o[2] - scrollY,
				s: s0,
				yaw: (m || 1) * o[3],
				pitch: o[4],
			};
		const want = small
				? Math.min((R * 0.4) / half[0] / 2, (band - 62) / half[1] / 2, 8.4) / L.u
				: Math.min((R * 0.36) / half[0] / 2, (H * 0.24) / half[1] / 2, sigma * 1.25) / L.u,
			sz = k ? want : small ? 1.25 : 1.5;
		const show = k
			? {
					x: L.x + m * (R / 2 - half[0] * sz * L.u) - off[0] * sz * L.u,
					y: small ? L.y - off[1] * sz * L.u : mix(home.y, L.y, 0.35),
					s: sz,
					yaw: m * 0.2,
					pitch: 0,
				}
			: { x: L.x, y: L.y, s: sz, yaw: 0.16, pitch: 0 };
		const up = {
			x: small ? home.x : home.x + (home.x - L.x) * 0.25,
			y: head - (half[1] + off[1]) * L.u + mix(-40, small ? 6 : 24, smooth(k - 2.1, k - 1.5, p)),
			s: 1,
			yaw: m * 0.12,
			pitch: 0,
		};
		const kept = done.has(steps[k].id),
			blend = (a, b, t) => Object.fromEntries(Object.keys(a).map((j) => [j, mix(a[j], b[j], t)]));
		const atHome = kept && (!small || done.size === n),
			inn = kept ? 1 : k ? smooth(k - 0.88, k - 0.3, p) : small ? smooth(-0.4, -0.08, p) : smooth(-0.36, -0.04, p),
			set = kept ? 1 : smooth(k + 0.3, k + 0.8, p),
			leave = atHome ? 1 : small ? smooth(-0.5, -0.16, p) : k ? smooth(-0.96 + k * 0.02, -0.5, p) : smooth(-0.9, -0.42, p);
		const r = blend(hang, blend(blend(up, show, inn), home, set), leave);
		if (drop < 1) {
			const t = clamp(drop * 1.9 - k * 0.12),
				e = 1 - (1 - t) ** 3;
			r.y = mix(r.y - H * 0.9, r.y, e);
		}
		return { ...r, home: set * leave, kept, named: Math.max(inn, 1 - leave), leave };
	};
	// Movement of the pointer leans the viewer a little; at rest everything returns to its line.
	const lean = [0, 0],
		push = [0, 0];
	let last = null,
		awake = 0,
		p = 0,
		drop = calm.matches || scrollY > 40 ? 1 : 0,
		hot = -1,
		dirty = true,
		running = false,
		before = 0;
	const heat = PIECES.map(() => 0);
	addEventListener(
		"pointermove",
		(e) => {
			if (last && e.timeStamp - last.t < 120 && !calm.matches && e.pointerType === "mouse") {
				push[0] = clamp(push[0] + ((e.clientX - last.x) / W) * 3, -1, 1);
				push[1] = clamp(push[1] - ((e.clientY - last.y) / H) * 2, -1, 1);
				wake();
			}
			last = { x: e.clientX, y: e.clientY, t: e.timeStamp };
		},
		{ passive: true },
	);
	links.forEach((a, i) => {
		const set = (v) => () => {
			hot = v;
			wake();
		};
		a.addEventListener("pointerenter", set(i));
		a.addEventListener("pointerleave", set(-1));
		a.addEventListener("focus", set(i));
		a.addEventListener("blur", set(-1));
	});

	function render(now, dt) {
		const fin = done.size === n,
			away = smooth(-0.95, -0.25, p),
			closing = smooth(n - 0.55, n - 0.05, p),
			L = {
				u: mix(mix(top0.u, lens.u, away), end.u, closing),
				x: lens.x,
				y: mix(mix(top0.y - scrollY, lens.y, away), end.y, closing),
			},
			t = now / 1000,
			live = calm.matches ? 0 : clamp(1 - (now - awake - 2500) / 3000),
			whole = Math.max(closing, fin ? 1 - away : 0);
		const poses = PIECES.map((P, i) => {
			const o = pose(i, p, L, drop),
				sway = live * (1 - o.home);
			heat[i] = calm.matches
				? +(hot === i)
				: heat[i] + ((hot >= 0 && PIECES[hot].step === P.step ? 1 : 0) - heat[i]) * (1 - Math.exp(-dt * 12));
			const size = o.s * L.u;
			o.yaw += Math.sin(t * 0.7 + i * 1.7) * 0.05 * sway;
			o.y += Math.sin(t * 0.6 + i * 1.3) * 2.2 * sway;
			const flat = Math.max(whole, small && o.kept ? 1 - away : 0);
			return {
				...o,
				flat,
				ink: Math.max(1 - o.leave, smooth(4.7, 5.1, size)) * o.named * Math.max(1 - whole, heat[i]),
				hot: heat[i],
			};
		});
		// A thread stops at the top edge once everything it would cross is in place.
		const closed = [1, 2, 3].map((k) => poses[k * 2].home);
		poses.forEach((o, i) => {
			const k = PIECES[i].step;
			o.home = whole
				? whole
				: k === 0
					? Math.min(closed[0], closed[1])
					: k === 1 || k === 3
						? 0
						: k === 2
							? Math.min(o.home, closed[0])
							: Math.min(o.home, ...closed);
		});
		// The name of a piece in place steps back while a loose piece hangs in front of it.
		if (p > -0.3)
			poses.forEach((o, i) => {
				PIECES.forEach((P, j) => {
					const c = poses[j];
					if (P.side !== PIECES[i].side || c.s <= 1.02 || o.s >= c.s || !c.named) return;
					const w = ((P.box[2] - P.box[0]) / 2) * c.s * L.u,
						h = ((P.box[3] - P.box[1]) / 2) * c.s * L.u,
						reach = Math.max(Math.abs(o.x - c.x) / (w + 34), Math.abs(o.y - c.y) / (h + 8));
					o.ink *= smooth(0.72, 1, reach);
				});
			});
		const edge = small ? 0 : (W - R) / 2 - 22;
		const out = S.draw(
			L,
			poses,
			lean.map((x) => x * 1.5),
			{
				from: small ? 2 * W : edge,
				to: small ? -W : W - edge,
				by: small ? 1 : smooth(-1, -0.75, p),
				top: words[0] - scrollY,
				bottom: words[1] - scrollY,
				thread: small ? 0.5 : 0.85,
			},
		);
		if (small) {
			const bottom = Math.max(head + band, slot + sigma * 95 - scrollY),
				away = Math.min(0, all.getBoundingClientRect().top - head - band);
			root.style.setProperty("--t", `${Math.max(head - 14, slot - scrollY - 14)}px`);
			root.style.setProperty("--b", `${bottom}px`);
			canvas.style.transform = away ? `translateY(${Math.max(away, -H)}px)` : "";
		}
		out.forEach((poly, i) => {
			const a = links[i],
				xs = poly.map((v) => v[0]),
				ys = poly.map((v) => v[1]),
				x0 = Math.min(...xs),
				y0 = Math.min(...ys),
				w = Math.max(...xs) - x0,
				h = Math.max(...ys) - y0,
				seen = drop >= 1 && y0 > head - h * 0.4 && y0 < H && p < n - 0.4 && w > 24;
			a.style.visibility = seen ? "visible" : "hidden";
			if (!seen) return;
			a.style.width = `${w.toFixed(1)}px`;
			a.style.height = `${h.toFixed(1)}px`;
			a.style.transform = `translate(${x0.toFixed(1)}px,${y0.toFixed(1)}px)`;
			a.style.clipPath = `polygon(${poly.map((v) => `${(v[0] - x0).toFixed(1)}px ${(v[1] - y0).toFixed(1)}px`).join()})`;
		});
	}
	function frame(now) {
		if (!root.classList.contains("live")) {
			running = false;
			return;
		}
		const dt = Math.min(0.05, (now - before) / 1000);
		before = now;
		let busy = false;
		lean.forEach((x, i) => {
			push[i] *= Math.exp(-dt * 2.6);
			lean[i] += (push[i] - x) * (1 - Math.exp(-dt * 7));
			if (Math.abs(lean[i]) < 2e-4 && Math.abs(push[i]) < 2e-4) lean[i] = push[i] = 0;
			else busy = true;
		});
		const g = calm.matches ? Math.round(where()) : where();
		if (calm.matches) p = g;
		else {
			p += (g - p) * (1 - Math.exp(-dt * 11));
			if (Math.abs(g - p) < 1e-4) p = g;
			else busy = true;
		}
		if (drop < 1) {
			drop = Math.min(1, drop + dt / 1.5);
			busy = true;
		}
		if (dirty || busy || (!calm.matches && now - awake < 5500)) {
			dirty = false;
			if (!main.inert) render(now, dt);
			requestAnimationFrame(frame);
		} else running = false;
	}
	wake = () => {
		awake = performance.now();
		dirty = true;
		if (!running) {
			running = true;
			before = awake;
			requestAnimationFrame(frame);
		}
	};
	again = layout;
	addEventListener("scroll", wake, { passive: true });
	addEventListener("resize", layout);
	new ResizeObserver(layout).observe($("main"));
	calm.addEventListener("change", wake);
	layout();
	p = where();
}
