// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// The overview's hero. The for-all channel is drawn as light, the four facets of the stone lock around it,
// and the light behind the stone leaks through the channel toward the pointer, the focused control or the
// command just copied. The script opts the hero into the pinned scene with data-live; where CSS agrees
// (--hero-mode: live), scrolling carries the stone to the centre, splits it along its channel and opens
// the PanCode window inside, which then steps through three highlights. The words, the command and the
// captures are complete without any of it.
(() => {
	const hero = document.querySelector("[data-hero]");
	const canvas = hero?.querySelector(".hero-light");
	const ctx = canvas?.getContext("2d");
	if (!ctx) return;
	const root = document.documentElement;
	const reduced = matchMedia("(prefers-reduced-motion: reduce)");
	const stage = hero.querySelector(".hero-stage");
	const copy = hero.querySelector(".hero-copy");
	const words = copy.querySelector(".hero-words");
	const stone = stage.querySelector(".hero-stone");
	const svg = stone.querySelector("svg");
	const arms = [...svg.querySelectorAll(".hero-trace-arm")];
	const bar = svg.querySelector(".hero-trace-bar");
	const trace = svg.querySelector(".hero-trace");
	const sheen = svg.querySelector("#hero-stone-sheen");
	const reel = hero.querySelector(".hero-reel");
	const frame = reel.querySelector(".hero-frame");
	const shots = [...reel.querySelectorAll(".hero-shot")];
	const steps = reel.querySelector(".hero-steps");
	const buttons = [...steps.querySelectorAll("button")];
	const reelCaption = reel.querySelector(".hero-reel-caption");
	const caption = reelCaption.querySelector(".hero-caption");
	const shape = (id) => new Path2D(svg.querySelector(`#hero-stone-${id}`).getAttribute("d"));
	const square = shape("square");
	// Each facet leaves the channel along `out` (stone units), follows the pointer by `depth` and, when the
	// window comes through, parts along `open`. The point stays behind the window as its warm core.
	const facets = [
		["left", [-0.896, 0.444], 0.9, [-1, 0]],
		["top", [0, -1], 0.5, [0, -1]],
		["right", [0.896, 0.444], 0.9, [1, 0]],
		["point", [0, 1], 1.4, [0, 0]],
	].map(([name, out, depth, open], index) => ({
		el: svg.querySelector(`[data-facet="${name}"]`),
		path: shape(`shape-${name}`),
		out,
		depth,
		open,
		index,
	}));
	const clamp = (value, low = 0, high = 1) => Math.min(high, Math.max(low, value));
	const ramp = (value, from, to) => clamp((value - from) / (to - from));
	const smooth = (t) => t * t * (3 - 2 * t);
	const settle = (t) => 1 - (1 - t) ** 3;
	const buffer = () => {
		const element = document.createElement("canvas");
		return { canvas: element, ctx: element.getContext("2d") };
	};
	const mask = buffer();
	const blurA = buffer();
	const blurB = buffer();
	const motes = buffer();

	let colors;
	let dark = true;
	const readColors = () => {
		const style = getComputedStyle(hero);
		const rgb = (name) => {
			const hex = style.getPropertyValue(name).trim().replace("#", "");
			const full = hex.length === 3 ? [...hex].map((c) => c + c).join("") : hex;
			return [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16) || 0);
		};
		dark = root.dataset.theme !== "light";
		colors = Object.fromEntries(
			["core-a", "core-b", "ray-pan", "ray-mid", "ray-code", "ray-warm", "mote"].map((name) => [
				name,
				rgb(`--hero-${name}`),
			]),
		);
	};
	const tone = ([r, g, b], alpha) => `rgba(${r},${g},${b},${alpha})`;

	// Scroll through the pinned scene in stage heights: the stone travels, then opens, then the window steps.
	const TRAVEL = [0.45, 0.92];
	const OPEN = [0.88, 1.4];
	const STEPS = [
		[1.4, 1.55],
		[1.55, 1.75],
		[1.92, 2.12],
	];
	const STEP_AT = [1.48, 1.85, 2.2];

	let mode = "static";
	let W = 0;
	let H = 0;
	let dpr = 1;
	let base = { x: 0, y: 0, size: 1 };
	let pane = { x: 0, y: 0, w: 0, h: 0 };
	let heroTop = 0;
	let pin = 0;
	let range = 0;
	let delay = 0;
	let stacked = false;
	const measure = () => {
		const style = getComputedStyle(hero);
		mode = style.getPropertyValue("--hero-mode").trim();
		W = stage.clientWidth;
		H = stage.clientHeight;
		dpr = Math.min(devicePixelRatio || 1, 1.5);
		canvas.width = Math.round(W * dpr);
		canvas.height = Math.round(H * dpr);
		for (const item of [mask, blurA, blurB]) {
			item.canvas.width = Math.ceil(W / 4);
			item.canvas.height = Math.ceil(H / 4);
		}
		motes.canvas.width = Math.ceil(W / 2);
		motes.canvas.height = Math.ceil(H / 2);
		base = {
			x: stone.offsetLeft + stone.offsetWidth / 2,
			y: stone.offsetTop + stone.offsetHeight / 2,
			size: stone.offsetWidth || 1,
		};
		pane = frame.offsetWidth
			? {
					x: frame.offsetLeft + frame.offsetWidth / 2,
					y: frame.offsetTop + frame.offsetHeight / 2,
					w: frame.offsetWidth,
					h: frame.offsetHeight,
				}
			: { x: W / 2, y: H / 2, w: W * 0.7, h: H * 0.5 };
		heroTop = hero.getBoundingClientRect().top + scrollY;
		pin = parseFloat(getComputedStyle(stage).top) || 0;
		range = Math.max(1, hero.offsetHeight - H);
		// The scene waits for words longer than the stage. Where the stone stands above them, it scrolls away
		// with them and comes back once their last line has passed.
		const top = copy.offsetTop + words.offsetTop;
		stacked = base.y + base.size / 2 <= top;
		delay = stacked
			? Math.max(0, (top + words.offsetHeight - 0.3 * H) / H - TRAVEL[0])
			: Math.max(0, copy.offsetHeight - H) / H;
		seedMotes();
	};

	const depth = () => (mode === "live" ? clamp(scrollY - heroTop + pin, 0, range) / H : 0);

	let pointer = null;
	let aimed = null;
	let light = null;
	let part = 0;
	let tilt = [0, 0];
	let started = 0;
	let sweepAt = -1e9;
	let sparkAt = -1e9;
	let themeAt = -1e9;
	let shown = -1;
	let wipe = null;
	let field = [];
	function seedMotes() {
		const count = Math.min(90, Math.round((W * H) / 14000));
		field = Array.from({ length: count }, () => ({
			x: Math.random() * W,
			y: Math.random() * H,
			vx: (Math.random() - 0.5) * 0.012,
			vy: -0.004 - Math.random() * 0.012,
			r: 0.5 + Math.random() * 1.1,
			phase: Math.random() * Math.PI * 2,
		}));
	}

	const triangle = (f) => {
		const centre = [50, 38];
		const points = [
			[-110, -25],
			[210, -25],
			[50, 245],
		].map(([x, y]) => `${centre[0] + (x - centre[0]) * f}% ${centre[1] + (y - centre[1]) * f}%`);
		return `polygon(${points.join(", ")})`;
	};
	const present = (current) => {
		if (current === shown) return;
		shown = current;
		for (const [index, shot] of shots.entries()) shot.setAttribute("aria-hidden", String(index !== current));
		for (const [index, button] of buttons.entries()) button.setAttribute("aria-pressed", String(index === current));
		caption.textContent = shots[current].dataset.caption;
	};
	// Outside the pinned scene a step wipes its capture in through the mark's point, or swaps it at once.
	const select = (index) => {
		if (mode === "live") {
			window.scrollTo({
				top: heroTop - pin + (STEP_AT[index] + delay) * H,
				behavior: reduced.matches ? "auto" : "smooth",
			});
			return;
		}
		if (index === shown) return;
		for (const [position, shot] of shots.entries()) {
			shot.style.zIndex = position === index ? "2" : position === shown ? "1" : "0";
			if (position !== index && position !== shown) shot.style.clipPath = triangle(0);
		}
		wipe = reduced.matches ? null : { index, from: performance.now() };
		shots[index].style.clipPath = wipe ? triangle(0) : "none";
		present(index);
		wake();
	};

	const reset = () => {
		stone.style.transform = "";
		frame.style.transform = "";
		frame.style.opacity = "";
		reelCaption.style.opacity = "";
		delete reel.dataset.open;
		for (const facet of facets) {
			facet.el.style.transform = "";
			facet.el.style.opacity = "";
		}
		for (const path of [...arms, bar]) path.style.strokeDashoffset = "";
		bar.style.stroke = "";
		trace.style.opacity = "";
		sheen.setAttribute("gradientTransform", "translate(-24 -24)");
		for (const [index, shot] of shots.entries()) {
			shot.style.clipPath = index === shown ? "none" : triangle(0);
			shot.style.zIndex = index === shown ? "1" : "0";
		}
		for (const button of buttons) button.style.removeProperty("--fill");
	};

	// The light: a mask of the open channel, smeared away from the light's position in six doubling passes,
	// so the rays run from the light through the channel and on toward whatever the light is aimed at.
	const drawLight = (now, state) => {
		const { C, S, offsets, L, intensity, glow, open, spark, motesOn } = state;
		const u = S / 56;
		const m = mask.ctx;
		const mw = mask.canvas.width;
		const mh = mask.canvas.height;
		m.setTransform(1, 0, 0, 1, 0, 0);
		m.globalCompositeOperation = "source-over";
		m.globalAlpha = 1;
		m.clearRect(0, 0, mw, mh);
		m.setTransform(u / 4, 0, 0, u / 4, (C.x - 32 * u) / 4, (C.y - 32 * u) / 4);
		const across = m.createLinearGradient(4, 0, 60, 0);
		across.addColorStop(0, tone(colors["ray-pan"], 1));
		across.addColorStop(0.5, tone(colors["ray-mid"], 1));
		across.addColorStop(1, tone(colors["ray-code"], 1));
		m.fillStyle = across;
		m.fill(square);
		if (spark > 0) {
			m.globalAlpha = spark;
			m.fillStyle = tone(colors["ray-warm"], 1);
			m.fillRect(4, 21.5, 56, 7);
			m.globalAlpha = 1;
		}
		m.globalCompositeOperation = "destination-out";
		for (const facet of facets) {
			const [x, y] = offsets[facet.index];
			m.translate(x, y);
			m.fill(facet.path);
			m.translate(-x, -y);
		}
		if (open > 0) {
			m.setTransform(1, 0, 0, 1, 0, 0);
			m.globalCompositeOperation = "source-over";
			m.globalAlpha = open * 0.7;
			const rim = 6;
			m.fillStyle = across;
			const { x, y, w, h } = pane;
			m.fillRect((x - w / 2 - rim) / 4, (y - h / 2 - rim) / 4, (w + rim * 2) / 4, (h + rim * 2) / 4);
			m.globalAlpha = 1;
		}
		m.setTransform(1, 0, 0, 1, 0, 0);
		m.globalCompositeOperation = "destination-in";
		const falloff = m.createRadialGradient(L.x / 4, L.y / 4, 0, L.x / 4, L.y / 4, (S * 0.9 + open * W * 0.5) / 4);
		falloff.addColorStop(0, tone(colors.mote, 0.06));
		falloff.addColorStop(1, tone(colors.mote, 0.012));
		m.fillStyle = falloff;
		m.fillRect(0, 0, mw, mh);

		let src = mask;
		let dst = blurA;
		for (let pass = 0; pass < 6; pass++) {
			const f = 1 + 0.05 * 2 ** pass;
			const d = dst.ctx;
			d.setTransform(1, 0, 0, 1, 0, 0);
			d.globalCompositeOperation = "copy";
			d.globalAlpha = 1;
			d.drawImage(src.canvas, 0, 0);
			d.globalCompositeOperation = "lighter";
			d.globalAlpha = 0.55;
			d.setTransform(f, 0, 0, f, (L.x / 4) * (1 - f), (L.y / 4) * (1 - f));
			d.drawImage(src.canvas, 0, 0);
			src = dst;
			dst = dst === blurA ? blurB : blurA;
		}

		ctx.setTransform(1, 0, 0, 1, 0, 0);
		ctx.globalCompositeOperation = "source-over";
		ctx.globalAlpha = 1;
		ctx.clearRect(0, 0, canvas.width, canvas.height);
		ctx.globalCompositeOperation = dark ? "lighter" : "source-over";
		ctx.globalAlpha = clamp(intensity * (dark ? 1 : 0.85));
		ctx.imageSmoothingEnabled = true;
		ctx.drawImage(src.canvas, 0, 0, canvas.width, canvas.height);

		// The facets keep their own colours: light only hazes them.
		ctx.save();
		ctx.setTransform(dpr * u, 0, 0, dpr * u, dpr * (C.x - 32 * u), dpr * (C.y - 32 * u));
		ctx.globalCompositeOperation = "destination-out";
		ctx.globalAlpha = 0.86;
		for (const facet of facets) {
			const [x, y] = offsets[facet.index];
			ctx.translate(x, y);
			ctx.fill(facet.path);
			ctx.translate(-x, -y);
		}
		ctx.restore();

		if (dark && glow > 0.002) {
			// The lit channel itself, crisp, wherever the facets stand, glowing across their edges.
			ctx.save();
			ctx.setTransform(dpr * u, 0, 0, dpr * u, dpr * (C.x - 32 * u), dpr * (C.y - 32 * u));
			ctx.clip(square);
			const gap = new Path2D();
			gap.rect(-64, -64, 192, 192);
			for (const facet of facets) {
				const [x, y] = offsets[facet.index];
				gap.addPath(facet.path, new DOMMatrix([1, 0, 0, 1, x, y]));
			}
			const core = ctx.createLinearGradient(4, 0, 60, 0);
			core.addColorStop(0, tone(colors["core-a"], 1));
			core.addColorStop(1, tone(colors["core-b"], 1));
			ctx.globalCompositeOperation = "lighter";
			ctx.globalAlpha = glow;
			ctx.shadowColor = tone(colors["ray-mid"], 0.8);
			ctx.shadowBlur = 12 * dpr;
			ctx.fillStyle = core;
			ctx.fill(gap, "evenodd");
			ctx.restore();
		}

		if (motesOn) {
			const mc = motes.ctx;
			const mw2 = motes.canvas.width;
			const mh2 = motes.canvas.height;
			mc.globalCompositeOperation = "source-over";
			mc.globalAlpha = 1;
			mc.clearRect(0, 0, mw2, mh2);
			mc.fillStyle = tone(colors.mote, 1);
			for (const mote of field) {
				mc.globalAlpha = 0.55 + 0.45 * Math.sin(now / 900 + mote.phase);
				mc.beginPath();
				mc.arc(mote.x / 2, mote.y / 2, mote.r, 0, Math.PI * 2);
				mc.fill();
			}
			mc.globalAlpha = 1;
			mc.globalCompositeOperation = "destination-in";
			mc.drawImage(src.canvas, 0, 0, mw2, mh2);
			mc.drawImage(src.canvas, 0, 0, mw2, mh2);
			ctx.globalCompositeOperation = "lighter";
			ctx.globalAlpha = clamp(intensity);
			ctx.drawImage(motes.canvas, 0, 0, canvas.width, canvas.height);
		}
	};

	let last = 0;
	let raf = 0;
	const render = (now) => {
		raf = 0;
		const still = reduced.matches;
		const dt = still ? 1000 : Math.min(64, now - (last || now));
		last = now;
		if (!started) started = now;
		const t = still ? 1e9 : now - started;
		const scrolled = depth();
		const p = scrolled - delay;
		const travel = smooth(ramp(p, ...TRAVEL));
		const opening = ramp(p, ...OPEN);
		const open = smooth(opening);

		const target = mode === "live" ? pane : { x: base.x, y: base.y };
		const goal = Math.min(W * (W < 700 ? 0.62 : 0.4), H * 0.58, Math.max(pane.w * 0.5, 240)) / base.size;
		const k = 1 + (goal - 1) * travel;
		const from = { x: base.x, y: base.y - (stacked ? Math.min(scrolled, TRAVEL[0] + delay) * H : 0) };
		const C = { x: from.x + (target.x - from.x) * travel, y: from.y + (target.y - from.y) * travel };
		const S = base.size * k;
		const u = S / 56;
		stone.style.transform = mode === "live" ? `translate(${C.x - base.x}px, ${C.y - base.y}px) scale(${k})` : "";

		// Where the light is aimed: the focused control, the pointer, or a slow drift when nobody is near.
		const rect = stage.getBoundingClientRect();
		let aim = null;
		if (aimed?.isConnected) {
			const box = aimed.getBoundingClientRect();
			aim = { x: box.left + box.width / 2 - rect.left, y: box.top + box.height / 2 - rect.top };
		} else if (pointer && now - pointer.at < 6000) aim = { x: pointer.x - rect.left, y: pointer.y - rect.top };
		const rest = { x: C.x - 0.05 * S, y: C.y + 0.34 * S };
		let goalLight = rest;
		let nearness = 0;
		if (aim && !still) {
			const dx = aim.x - C.x;
			const dy = aim.y - C.y;
			const d = Math.hypot(dx, dy) || 1;
			const reach = clamp(d / (S * 0.8));
			goalLight = { x: C.x - (dx / d) * 0.36 * S * reach, y: C.y - (dy / d) * 0.36 * S * reach };
			nearness = 1 - ramp(d / S, 0.3, 1.05);
		} else if (!still) {
			goalLight = { x: rest.x + Math.sin(now / 5200) * 0.2 * S, y: rest.y + Math.cos(now / 7300) * 0.06 * S };
		}
		goalLight = {
			x: goalLight.x + (pane.x - goalLight.x) * open,
			y: goalLight.y + (pane.y - goalLight.y) * open,
		};
		const ease = still ? 1 : 1 - Math.exp(-dt / 260);
		light = light && !still ? light : { ...goalLight };
		light.x += (goalLight.x - light.x) * ease;
		light.y += (goalLight.y - light.y) * ease;
		part += (nearness * (1 - travel) - part) * ease;
		const lean = aim && !still ? [clamp((aim.x - C.x) / W, -1, 1), clamp((aim.y - C.y) / H, -1, 1)] : [0, 0];
		tilt = [tilt[0] + (lean[0] - tilt[0]) * ease, tilt[1] + (lean[1] - tilt[1]) * ease];

		// Facets: in from outside the channel, parted by a near pointer, leaning with it, then split open.
		const parts = {
			left: (pane.w / 2 + 14 - 1.55 * u) / u,
			top: (pane.h / 2 + 14 - 9.5 * u) / u,
			right: (pane.w / 2 + 14 - 1.55 * u) / u,
			point: 0,
		};
		const offsets = facets.map((facet) => {
			const arrive = settle(ramp(t, 1050 + facet.index * 110, 1850 + facet.index * 110));
			const away = 16 * (1 - arrive) + part * 1.8;
			const split = Math.max(0, parts[facet.el.dataset.facet]) * settle(opening);
			const x = facet.out[0] * away + facet.depth * tilt[0] + facet.open[0] * split;
			const y = facet.out[1] * away + facet.depth * tilt[1] + facet.open[1] * split;
			facet.el.style.transform = x || y ? `translate(${x}px, ${y}px)` : "";
			facet.el.style.opacity = arrive < 1 ? String(arrive) : "";
			return [x, y];
		});

		// The channel drawn as light before the stone exists; on paper it fades once the facets have landed.
		const drawn = smooth(ramp(t, 200, 1100));
		for (const arm of arms) arm.style.strokeDashoffset = drawn < 1 ? String(100 - drawn * 100) : "";
		// The bar strikes warm, as it does in the terminal's welcome, and cools once the stone has closed.
		const barDrawn = smooth(ramp(t, 950, 1350));
		bar.style.strokeDashoffset = barDrawn < 1 ? String(100 - barDrawn * 100) : "";
		bar.style.stroke = t < 1800 ? "var(--hero-spark)" : "";
		const lit = smooth(ramp(t, 1500, 2700));
		const fade = 1 - (dark ? lit : ramp(t, 1900, 2600));
		trace.style.opacity = (dark ? fade < 1 : fade > 0) ? String(fade) : "";

		const sweep = [ramp(t, 2300, 3300), ramp(now, sweepAt, sweepAt + 1000)].find((v) => v > 0 && v < 1);
		const along = sweep && !still ? -24 + 88 * sweep : -24;
		sheen.setAttribute("gradientTransform", `translate(${along} ${along})`);

		const themed = still ? 1 : smooth(ramp(now, themeAt + 120, themeAt + 820));
		const intensity =
			lit *
			themed *
			(1 + 0.25 * travel + 1.1 * Math.sin(Math.PI * open)) *
			(1 - 0.55 * open) *
			(1 + 0.06 * Math.sin(now / 1900)) *
			(1 + part * 0.5);

		if (mode === "live") {
			const shut = open <= 0;
			frame.style.transform = shut ? "" : `scale(${0.16 + 0.84 * settle(open)})`;
			frame.style.opacity = shut ? "" : String(ramp(open, 0.2, 0.55));
			reelCaption.style.opacity = shut ? "" : String(ramp(open, 0.75, 1));
			if (open >= 0.98) reel.dataset.open = "";
			else delete reel.dataset.open;
			const reveal = STEPS.map(([from, to], index) => (index ? smooth(ramp(p, from, to)) : 1));
			for (const [index, shot] of shots.entries()) {
				shot.style.zIndex = String(index);
				shot.style.clipPath = index ? triangle(reveal[index]) : "none";
			}
			const dwell = [
				[STEPS[0][0], STEPS[1][1]],
				[STEPS[1][1], STEPS[2][1]],
				[STEPS[2][1], range / H - delay],
			];
			for (const [index, button] of buttons.entries())
				button.style.setProperty("--fill", String(ramp(p, ...dwell[index])));
			present(reveal[2] >= 0.5 ? 2 : reveal[1] >= 0.5 ? 1 : 0);
		} else if (wipe) {
			const f = settle(ramp(now, wipe.from, wipe.from + 560));
			shots[wipe.index].style.clipPath = f < 1 ? triangle(f) : "none";
			if (f >= 1) wipe = null;
		}

		for (const mote of field) {
			mote.x += mote.vx * dt + (light.x - mote.x) * 0.00002 * dt;
			mote.y += mote.vy * dt;
			if (mote.y < -4) mote.y = H + 4;
			if (mote.x < -4) mote.x = W + 4;
			if (mote.x > W + 4) mote.x = -4;
		}
		drawLight(now, {
			C,
			S,
			offsets,
			L: light,
			intensity,
			glow: lit * themed * 0.92 * (1 - settle(opening)) ** 2,
			open,
			spark: still ? 0 : 1 - ramp(now, sparkAt, sparkAt + 1400),
			motesOn: dark && !still && intensity > 0.05,
		});
		if (running()) raf = requestAnimationFrame(render);
	};

	let inView = false;
	const running = () => !reduced.matches && inView && !document.hidden;
	// A running scene renders every frame; a still one renders once per change of size, theme or mode.
	function wake() {
		if (!raf && running()) raf = requestAnimationFrame(render);
	}
	const paint = () => {
		if (!raf) raf = requestAnimationFrame(render);
	};
	const relayout = () => {
		const before = mode;
		measure();
		if (mode !== before) reset();
		paint();
	};
	hero.dataset.live = "";
	readColors();
	measure();
	present(0);
	for (const [index, shot] of shots.entries()) {
		shot.hidden = false;
		shot.style.clipPath = index ? triangle(0) : "none";
	}
	steps.hidden = false;
	const resized = new ResizeObserver(relayout);
	resized.observe(stage);
	resized.observe(copy);
	new IntersectionObserver(([entry]) => {
		inView = entry.isIntersecting;
		wake();
	}).observe(hero);
	document.addEventListener("visibilitychange", wake);
	// The loop reads `reduced` every frame, and reading a query's state can swallow its change event, so a
	// second query that is never read listens for the change.
	matchMedia(reduced.media).addEventListener("change", () => {
		started = 0;
		measure();
		reset();
		paint();
	});
	new MutationObserver(() => {
		readColors();
		themeAt = performance.now();
		sweepAt = themeAt;
		paint();
	}).observe(root, { attributes: true, attributeFilter: ["data-theme"] });

	// The window's captures load after the page has, or as soon as the visitor heads toward them.
	const openReel = () => {
		if ("reel" in hero.dataset) return;
		hero.dataset.reel = "";
		relayout();
	};
	if (document.readyState === "complete") openReel();
	else addEventListener("load", () => setTimeout(openReel, 600), { once: true });
	addEventListener("scroll", openReel, { once: true, passive: true });

	const track = (event) => {
		pointer = { x: event.clientX, y: event.clientY, at: performance.now() };
		wake();
	};
	addEventListener("pointermove", track, { passive: true });
	addEventListener("pointerdown", track, { passive: true });
	root.addEventListener("pointerleave", () => {
		pointer = null;
	});
	hero.addEventListener("focusin", (event) => {
		aimed = event.target.matches(":focus-visible") ? event.target : null;
		const step = buttons.indexOf(event.target);
		if (step >= 0 && mode === "live" && depth() - delay < OPEN[1] && aimed) select(step);
	});
	hero.addEventListener("focusout", () => {
		aimed = null;
	});
	hero.addEventListener("click", (event) => {
		if (event.target.closest("[data-copy]")) {
			sparkAt = performance.now();
			sweepAt = sparkAt;
			wake();
		}
	});
	steps.addEventListener("click", (event) => {
		const step = buttons.indexOf(event.target.closest("button"));
		if (step >= 0) select(step);
	});
})();
