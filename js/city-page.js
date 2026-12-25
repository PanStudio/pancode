// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { createCity, jobsAt, light, screensFor, WALL_OF } from "./city.js?v=4917ad5a09";
import { AT, blend, cameraAt, LAST, stopCam, TALL, WIDE } from "./city-path.js?v=7ab8d2d582";

const root = document.documentElement,
	$ = (s) => document.querySelector(s);
const city$ = $("#city"),
	stage = $(".stage"),
	tour = $("#tour"),
	end$ = $("#start");
const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x)),
	smooth = (a, b, x) => {
		const t = clamp((x - a) / (b - a));
		return t * t * (3 - 2 * t);
	};

const stopsIn = (list, at) =>
	[...document.querySelectorAll(list)].map((el) => ({
		el,
		name: el.dataset.stop,
		at: at[el.dataset.stop] ?? 0,
		dusk: el.classList.contains("dusk"),
	}));
const stops = stopsIn(".stage > [data-stop]", AT);
const SLATE = [0.082, 0.11, 0.122],
	CREAM = [0.965, 0.945, 0.902],
	FILMS = ["ask", "steer", "switch", "checks", "arena", "climb"];
let plan = { s: 70 },
	keys = WIDE,
	tall = false,
	aspect = 1.6,
	track = 1,
	header = 0;
function layout() {
	const w = stage.clientWidth,
		h = stage.clientHeight;
	aspect = w / h;
	header = parseFloat(getComputedStyle(stage).top);
	tall = matchMedia("(max-width: 820px) and (max-aspect-ratio: 1)").matches;
	keys = tall ? TALL : WIDE;
	track = city$.offsetHeight - parseFloat(getComputedStyle(city$).paddingBottom) - h;
	const m = tall ? Math.min(w - 36, h * 0.5) : Math.min(h * 0.84, w * 0.5),
		cy = tall ? Math.max(m / 2 + 74, h * 0.4) : h * 0.525;
	plan = { s: (56 * h) / m, sx: 0, sy: 1 - (2 * cy) / h }; // 56 units of stone across m pixels
	stage.style.setProperty("--m", `${m}px`);
	stage.style.setProperty("--mx", `${(w - m) / 2}px`);
	stage.style.setProperty("--my", `${cy - m / 2}px`);
}
// Draw a heading glyph by glyph where the browser set it, so what the scene shows covers it to the pixel.
function paint(city, el, name, cam, plane) {
	const base = stage.getBoundingClientRect(),
		glyphs = [],
		r = document.createRange(),
		cs = getComputedStyle(el),
		walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT),
		dpr = Math.min(devicePixelRatio || 1, 2);
	for (let n = walk.nextNode(); n; n = walk.nextNode())
		for (let i = 0; i < n.data.length; i++) {
			if (!n.data[i].trim()) continue;
			r.setStart(n, i);
			r.setEnd(n, i + 1);
			const b = r.getBoundingClientRect();
			glyphs.push([n.data[i], b.left - base.left, b.top - base.top, b.width, b.height]);
		}
	const pad = 12,
		x = Math.floor(Math.min(...glyphs.map((g) => g[1]))) - pad,
		y = Math.floor(Math.min(...glyphs.map((g) => g[2]))) - pad,
		X = Math.ceil(Math.max(...glyphs.map((g) => g[1] + g[3]))) + pad,
		Y = Math.ceil(Math.max(...glyphs.map((g) => g[2] + g[4]))) + pad;
	const cv = document.createElement("canvas");
	cv.width = Math.round((X - x) * dpr);
	cv.height = Math.round((Y - y) * dpr);
	const c = cv.getContext("2d");
	c.scale(dpr, dpr);
	c.font = `${cs.fontWeight} ${cs.fontSize} "Big Shoulders"`;
	c.textBaseline = "alphabetic";
	c.fillStyle = "#000";
	const M = c.measureText("x"),
		k = M.fontBoundingBoxAscent / (M.fontBoundingBoxAscent + M.fontBoundingBoxDescent);
	for (const [t, gx, gy, , gh] of glyphs) c.fillText(t, gx - x, gy - y + gh * k);
	city.setPaint(name, cv, { x, y, w: X - x, h: Y - y, vw: stage.clientWidth, vh: stage.clientHeight }, cam, plane);
}

const CLOCK = 12; // where the scene's time starts, which is the moment in its picture
let going = null,
	from = null,
	visit = 0,
	visitCam = null; // a block picked on the plan: 0 above it, 1 at its wall
const TOUR = ["ask", "steer", "routes", "ssh"];
let turn = null; // the way down to the water and round the walls, while someone is on it; `q` is how far along
function go(name) {
	const c = stopCam(name, tall),
		turn = Math.round((-360 - c.az) / 360) * 360;
	going = name;
	visitCam = { ...c, az: c.az + turn, s: Math.max(c.s, c.w / aspect), sx: 0, sy: 0 };
	tour.hidden = false;
	$("#up").focus({ preventScroll: true });
}
function leave() {
	if (turn) turn.leaving = true;
	if (!going) return;
	from = $(`[data-go=${going}]`);
	going = null;
}

const set = (el, prop, v) => {
	if (el[`_${prop}`] !== v) {
		el[`_${prop}`] = v;
		el.style.setProperty(prop, v);
	}
};
// The theme is the light. It moves toward the page's `data-theme` a little each frame, and the camera knows nothing of it.
const aimDark = () => (root.dataset.theme === "dark" ? 1 : 0);
let dark = aimDark();
const state = { b: 0, px: 0, py: 0, tx: 0, ty: 0 };
function frame(city, b, time, away = 0, ptr = [0, 0], bare = false) {
	const q = turn?.q ?? 0,
		low = turn ? away * turn.nightAt(q) : 0; // on the turn it is night, whatever the hour of the walk
	const m = b - AT.mark,
		dawn = smooth(-1.15, -0.5, b - AT.install),
		night = smooth(6.1, AT.mark - 0.6, b) * (1 - dawn),
		dusk = 1 - (1 - night) * (1 - dark) * (1 - low),
		tau = smooth(0, 6.5, b) * (1 - 0.75 * dawn),
		flat = smooth(-0.78, -0.42, m) * (1 - smooth(0.32, 0.55, m)) * (1 - smooth(0, 0.12, away));
	let cam = cameraAt(keys, b, plan, aspect);
	const up = smooth(-1.5, -0.8, m) * (1 - smooth(0.5, 1.1, m)),
		calm = (b < 0.6 ? 1 : 0.45) * (1 - up);
	cam.az += ptr[0] * -2.2 * calm;
	cam.el = Math.min(90, cam.el + ptr[1] * 0.8 * calm);
	if (away > 0 && visitCam) cam = blend(cam, visitCam, away * away * (3 - 2 * away));
	const size = 1 - smooth(-1.1, -0.65, m) * (1 - smooth(-0.35, 0, m)),
		open = 1 - smooth(-2.5, -1.1, m) * (1 - away) * (1 - smooth(0.5, 1, m));
	const fg = smooth(0.15, 0.45, dusk) > 0.5 ? "var(--pancode-cream2)" : "var(--pancode-slate1)";
	const letters = {},
		k = smooth(0.15, 0.45, dusk),
		far = m > 0 ? 1 - smooth(-1.05, -0.65, b - AT.install) : 0;
	for (const s of stops) {
		const d = b - s.at;
		let text;
		if (s.name === "hero") text = 1 - smooth(0.06, 0.3, b);
		else if (s.name === "mark") text = smooth(-0.34, -0.14, m) * (1 - smooth(0.22, 0.36, m)) * (1 - smooth(0, 0.3, away));
		else text = smooth(-0.42, -0.2, d) * (1 - smooth(0.22, 0.42, d));
		if (turn) text *= 1 - smooth(0, 0.3, away);
		let ink = s.name === "hero" ? 1 - smooth(1.2, 1.9, b) : smooth(-0.8, -0.4, d) * (1 - smooth(0.4, 0.75, d));
		if (going === s.name) {
			text = Math.max(text, smooth(0.75, 1, away));
			ink = Math.max(ink, smooth(0.35, 0.7, away));
		} else if (away > 0.3) ink = 0;
		if (s.name !== "mark" && ink > 0.002)
			letters[s.name] = [
				...(s.dusk && !(tall && s.name === "checks") ? CREAM : SLATE.map((c, i) => c + (CREAM[i] - c) * k)),
				ink,
			];
		set(s.el, "opacity", text.toFixed(3));
		set(s.el, "visibility", text > 0.01 ? "visible" : "hidden");
		if (!s.dusk) set(s.el, "--ink", fg);
	}
	let jobs = jobsAt(time, size, open, far),
		plain = flat;
	if (turn) {
		plain = turn.flatAt(q) * away;
		if (away > 0.2) jobs = turn.lights(q, time, tall, smooth(0.2, 1, away));
		for (const s of turn.stops) {
			const d = q - s.at;
			const text = smooth(-0.44, -0.22, d) * (1 - smooth(0.24, 0.44, d)) * smooth(0.6, 1, away);
			const ink = smooth(-0.75, -0.4, d) * (1 - smooth(0.4, 0.75, d)) * smooth(0.3, 0.7, away);
			if (s.name !== "built" && ink > 0.002) letters[s.name] = [...CREAM, ink];
			set(s.el, "opacity", text.toFixed(3));
			set(s.el, "visibility", text > 0.01 ? "visible" : "hidden");
		}
	}
	city.roll();
	city.draw(
		cam,
		light(tau, Math.max(night, low), plain, dark),
		time,
		jobs,
		bare ? {} : letters,
		m > 0 || (turn && q > 1 && q < turn.LAST - 1),
	);
	set(end$, "opacity", smooth(-0.6, -0.42, b - AT.install).toFixed(3));
	set(city$, "--fg", fg);
	set(tour, "opacity", smooth(0.7, 1, away).toFixed(3));
}

// The screens in the first view.
const opening = () => ["verify", ...["ask", "steer"].map((name) => (tall ? `${name}-t` : name))];

async function start() {
	const fork = $(".turn"),
		live = root.classList.contains("live");
	if (live) fork.open = true; // its walls are laid out with the others, and a closed one would not be
	layout();
	await document.fonts.load('800 100px "Big Shoulders"');
	let city = null;
	if (live) {
		try {
			city = await createCity($("#view"), "/assets/city/", opening());
		} catch (e) {
			console.warn(e);
		}
	}
	if (!city) {
		root.classList.remove("live");
		if (live || !fork.open) fork.open = location.hash === "#engineering"; // a reload does not open it by itself
		for (const b of document.querySelectorAll("[data-go]")) b.disabled = true;
		return;
	}
	// Pixels, not density, are what a small GPU pays for.
	const budget = () => Math.min(devicePixelRatio || 1, 2, Math.sqrt(3.4e6 / (stage.clientWidth * stage.clientHeight)));
	let after = null, // the next block of the tour, while the camera is still on its way out of this one
		scale = budget(),
		shown = null,
		size = "";
	const fit = async (again) => {
		if (!again && size === `${stage.clientWidth}x${stage.clientHeight}`) return;
		size = `${stage.clientWidth}x${stage.clientHeight}`;
		layout();
		city.resize(Math.round(stage.clientWidth * scale), Math.round(stage.clientHeight * scale));
		if (again === "scale") return;
		if (shown !== tall) {
			if (turn) rejoin();
			shown = tall;
			const t = tall ? "-t" : "",
				rest = await city.show(screensFor(tall), opening());
			// The tower's screens are in the first view; the rest wait until someone scrolls.
			(window.requestIdleCallback ?? setTimeout)(() => rest([`switch${t}`, `routes${t}`]));
			const all = () =>
				rest().then(() => {
					window.__all = true;
				});
			if (scrollY > 0) all();
			else addEventListener("scroll", all, { once: true, passive: true });
		}
		for (const s of stops) {
			const h = s.el.querySelector("[data-paint]");
			if (h) paint(city, h, s.name, cameraAt(keys, s.at, plan, aspect), WALL_OF[s.name]);
		}
		if (turn) letter();
		root.classList.add("lit");
	};
	const letter = () => {
		for (const s of turn.stops) {
			const h = s.el.querySelector("[data-paint]");
			if (h) paint(city, h, s.name, cameraAt(turn.way, s.at, plan, aspect), turn.planeOf(s.name));
		}
	};
	const along = () => clamp((header - city$.getBoundingClientRect().top) / track);
	const scrollAlong = (share) =>
		scrollTo({ top: scrollY + city$.getBoundingClientRect().top - header + track * share, behavior: "instant" });
	// The turn has the page's scroll to itself. The walk keeps its place at the wall, where both ends of the turn lead.
	let glide = null;
	const ride = (to) => {
		glide = { from: turn.q, to, t: 0 };
		scrollAlong(to / turn.LAST);
	};
	const turnOff = async () => {
		const way = await import("./city-turn.js?v=bc6f405bcb"),
			wall = AT[way.FROM];
		if (turn) {
			turn.leaving = false; // asked for again on the way back
			return;
		}
		going = after = null;
		turn = { ...way, q: 0, way: way.keys(tall), stops: stopsIn(".turn [data-stop]", way.AT) };
		if (Math.abs(state.b - wall) > 0.6) state.b = wall;
		city$.classList.add("off");
		layout();
		letter();
		const rest = await city.show([...screensFor(tall).filter((s) => s.own === 3), ...way.screensFor(tall)], []);
		rest();
		ride(way.AT.verify);
		tour.hidden = false;
		$("#up").focus({ preventScroll: true });
	};
	const rejoin = () => {
		for (const s of turn.stops) {
			set(s.el, "opacity", "0");
			set(s.el, "visibility", "hidden");
		}
		// Whoever used the buttons gets the link back that led here, once the wall shows it again.
		if (tour.contains(document.activeElement))
			requestAnimationFrame(() => requestAnimationFrame(() => $(".fork a").focus({ preventScroll: true })));
		state.b = AT[turn.FROM];
		turn = glide = visitCam = null;
		visit = 0;
		tour.hidden = true;
		city.show(screensFor(tall), []);
		city$.classList.remove("off");
		layout();
		scrollAlong(state.b / LAST);
		if (location.hash === "#engineering") history.replaceState(null, "", location.pathname + location.search);
	};
	document.addEventListener("click", (e) => {
		const link = e.target.closest?.("a[href*='#']");
		if (!link || link.pathname !== location.pathname || e.ctrlKey || e.metaKey || e.shiftKey) return;
		if (link.hash === "#engineering") {
			e.preventDefault();
			if (location.hash !== link.hash) history.pushState(null, "", link.hash);
			turnOff();
		} else if (turn) rejoin();
	});
	addEventListener("popstate", () => {
		if (location.hash === "#engineering") turnOff();
		else leave();
	});
	for (const b of document.querySelectorAll("[data-go]")) b.addEventListener("click", () => go(b.dataset.go));
	let last = 0,
		born = 0,
		slow = 0,
		visible = true,
		manual = false;
	await fit(true);
	new ResizeObserver(() => fit()).observe(stage);
	state.b = along() * LAST;
	if (location.hash === "#engineering") turnOff();
	$("#up").addEventListener("click", leave);
	$("#next").addEventListener("click", () => {
		if (turn) ride(turn.stops.find((s) => s.at > turn.q + 0.3)?.at ?? turn.LAST);
		else after = TOUR[(TOUR.indexOf(going) + 1) % TOUR.length];
	});
	addEventListener("keydown", (e) => {
		if (e.key === "Escape") leave();
	});
	addEventListener(
		"pointermove",
		(e) => {
			if (e.pointerType === "mouse") {
				state.tx = (e.clientX / innerWidth) * 2 - 1;
				state.ty = (e.clientY / innerHeight) * 2 - 1;
			}
		},
		{ passive: true },
	);
	new IntersectionObserver(([e]) => {
		visible = e.isIntersecting;
	}).observe(stage);
	const films = (b, away) => {
		for (const stop of FILMS)
			city.play(
				stop + (tall ? "-t" : ""),
				!document.hidden && (going === stop ? away > 0.6 : away < 0.2 && Math.abs(b - AT[stop]) < 0.34),
			);
	};
	window.__seek = (b, t, v = 0, name, bare) => {
		manual = true;
		going = null;
		if (name) go(name);
		state.b = b;
		dark = aimDark();
		frame(city, b, t, v, [0, 0], bare);
		city.gl.finish();
	};
	// Draws any place on the turn, for its stills and checks, as __seek does on the walk.
	window.__turn = async (name, t, bare) => {
		if (!turn) await turnOff();
		manual = true;
		turn.q = turn.AT[name] ?? name;
		visitCam = cameraAt(turn.way, turn.q, plan, aspect);
		dark = aimDark();
		frame(city, AT[turn.FROM], t, 1, [0, 0], bare);
		city.gl.finish();
	};
	window.__at = AT;
	window.__clock = CLOCK;
	window.__last = LAST;
	const tick = (now) => {
		requestAnimationFrame(tick);
		born ||= now;
		if (manual || !visible) {
			last = now;
			return;
		}
		const took = now - last,
			dt = Math.min(0.1, took / 1000 || 0.016),
			target = turn ? AT[turn.FROM] : along() * LAST;
		last = now;
		state.b += (target - state.b) * (1 - Math.exp(-dt * 7));
		state.px += (state.tx - state.px) * (1 - Math.exp(-dt * 3));
		state.py += (state.ty - state.py) * (1 - Math.exp(-dt * 3));
		if (going && Math.abs(target - AT.mark) > 0.5) leave();
		if (turn) {
			const to = along() * turn.LAST;
			if (glide && Math.abs(to - glide.to) > 0.03) glide = null; // the reader scrolled
			if (glide) {
				glide.t += dt / 2.2;
				turn.q = glide.from + (glide.to - glide.from) * smooth(0, 1, glide.t);
				if (glide.t >= 1) glide = null;
			} else turn.q += (to - turn.q) * (1 - Math.exp(-dt * 7));
			visitCam = cameraAt(turn.way, turn.q, plan, aspect);
			if (turn.leaving && Math.abs(visitCam.az - stopCam(turn.FROM, tall).az) > 200) visitCam.az += 360;
			const ends = to < 0.03 ? turn.q < 0.05 : to > turn.LAST - 0.03 && turn.q > turn.LAST - 0.05;
			if (turn.leaving ? visit <= 0 : ends && !glide) rejoin();
		}
		const aim = (turn ? !turn.leaving : going && !after) ? 1 : 0;
		visit += Math.sign(aim - visit) * Math.min(Math.abs(aim - visit), dt / (after ? 1.1 : 1.9));
		if (after && visit <= 0.35) {
			const n = after;
			after = null;
			go(n);
		}
		if (!going && !turn && visit <= 0 && !tour.hidden) {
			tour.hidden = true;
			if (from && getComputedStyle(from).visibility === "visible") from.focus({ preventScroll: true });
			from = null;
		}
		dark += Math.sign(aimDark() - dark) * Math.min(Math.abs(aimDark() - dark), dt / 1.5);
		films(state.b, visit);
		frame(city, state.b, CLOCK + (now - born) / 1000, visit, [state.px, state.py]);
		// Give up resolution before giving up smoothness.
		slow = took > 24 && took < 200 ? slow + 1 : Math.max(0, slow - 0.5);
		if (slow > 24 && scale > 0.8) {
			scale = Math.max(0.8, scale * 0.82);
			slow = 0;
			fit("scale");
		}
	};
	requestAnimationFrame(tick);
}
start();
