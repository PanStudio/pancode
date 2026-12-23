// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// What moves on the Research pages besides the mark: a cover comes alive under the pointer, and the topics filter the articles.
const root = document.documentElement,
	calm = matchMedia("(prefers-reduced-motion: reduce)"),
	list = document.querySelector("#articles");

// One canvas for all covers. It goes to the cover under the pointer and draws the same picture, so nothing jumps.
if (matchMedia("(hover: hover)").matches) {
	const canvas = document.createElement("canvas");
	canvas.ariaHidden = "true";
	let ready,
		art,
		drawCover,
		box,
		queued = false,
		still = false,
		last = 0,
		inside = false,
		opened = 0;
	const at = [0, 0],
		to = [0, 0];
	const wake = () => {
		if (!queued) requestAnimationFrame(draw);
		queued = true;
	};
	const draw = (now) => {
		queued = false;
		const dt = still ? 0.016 : Math.min(0.05, (now - last) / 1000 || 0.016),
			ease = Math.min(1, dt * 6);
		last = now;
		let gap = (inside ? 1 : 0) - opened;
		opened += gap * ease * 0.7;
		for (const i of [0, 1]) {
			const left = (inside ? to[i] : 0) - at[i];
			at[i] += left * ease;
			gap = Math.max(Math.abs(gap), Math.abs(left));
		}
		drawCover(art, box.dataset.cover, {
			width: canvas.clientWidth,
			height: canvas.clientHeight,
			night: root.dataset.theme !== "light",
			look: at,
			opened,
		});
		canvas.classList.add("on");
		const rest = Math.abs(opened) + Math.abs(at[0]) + Math.abs(at[1]);
		// Under a pointer that rests the cover is finished and stays as it is.
		still = inside && gap <= 0.001;
		if (still) return;
		if (inside || rest > 0.01) wake();
		else {
			canvas.classList.remove("on");
			canvas.remove();
			box = null;
		}
	};
	const enter = async (next) => {
		if (calm.matches) return;
		ready ??= Promise.all([import("./research-art.js?v=1469ed2655"), import("./research-covers.js?v=ce517d6d6f")]).then(async ([a, c]) => {
			art = await a.createEnamel(canvas, { alpha: false });
			({ drawCover } = c);
		});
		await ready;
		if (!art || !next.matches(":hover, :has(+ .words :hover)")) return;
		inside = true;
		if (box !== next) {
			box = next;
			opened = at[0] = at[1] = 0;
			canvas.classList.remove("on");
			box.append(canvas);
			art.size(canvas.clientWidth, canvas.clientHeight, Math.min(devicePixelRatio || 1, 2));
		}
		wake();
	};
	new MutationObserver(() => box && wake()).observe(root, { attributeFilter: ["data-theme"] });
	for (const item of document.querySelectorAll(".story, .story-head")) {
		const next = item.querySelector("[data-cover]");
		item.addEventListener("pointerenter", () => enter(next));
		item.addEventListener("pointerleave", () => {
			inside = false;
			if (box) wake();
		});
		item.addEventListener("pointermove", (e) => {
			const r = next.getBoundingClientRect();
			to[0] = Math.max(-1.2, Math.min(1.2, ((e.clientX - r.left) / r.width) * 2 - 1));
			to[1] = Math.max(-1.2, Math.min(1.2, ((e.clientY - r.top) / r.height) * 2 - 1));
			if (box) wake();
		});
	}
}

if (list) {
	const links = [...list.querySelectorAll(".filter a")],
		names = links.map((a) => a.hash.slice(1)),
		stories = [...list.querySelectorAll(".story")],
		status = list.querySelector("[role=status]");
	stories.forEach((story, i) => {
		story.style.viewTransitionName = `story-${i}`;
	});
	const show = (name) => {
		const topic = names.includes(name) && name !== "articles" ? name : "";
		list.querySelector(".stories").dataset.topic = topic;
		for (const a of links) a.ariaCurrent = a.hash === `#${topic || "articles"}` ? "true" : null;
		// The stories of one topic are all shown large, on alternating sides.
		let n = 0;
		for (const story of stories) {
			story.hidden = Boolean(topic) && story.dataset.topic !== topic;
			story.classList.toggle("big", Boolean(topic) && !story.hidden);
			story.classList.toggle("turned", Boolean(topic) && !story.hidden && n++ % 2 === 1);
		}
		status.textContent = topic ? links[names.indexOf(topic)].dataset.line : "";
	};
	const go = (name) => {
		const near = list.getBoundingClientRect().top < innerHeight * 0.5;
		if (near && !calm.matches && document.startViewTransition) document.startViewTransition(() => show(name));
		else show(name);
		list.scrollIntoView({ behavior: calm.matches ? "instant" : "smooth" });
	};
	document.addEventListener("click", (e) => {
		const a = e.target.closest('main a[href^="#"]');
		if (!a || !names.includes(a.hash.slice(1)) || e.ctrlKey || e.metaKey || e.shiftKey) return;
		e.preventDefault();
		if (a.hash !== location.hash) history.pushState(null, "", a.hash);
		go(a.hash.slice(1));
	});
	addEventListener("popstate", () => show(location.hash.slice(1)));
	addEventListener("hashchange", () => show(location.hash.slice(1)));
	if (names.includes(location.hash.slice(1))) {
		show(location.hash.slice(1));
		list.scrollIntoView({ behavior: "instant" });
	}
}
