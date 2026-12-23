// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
(() => {
	const root = document.documentElement;
	const system = matchMedia("(prefers-color-scheme: light)");
	system.addEventListener("change", () => {
		let saved;
		try {
			saved = localStorage.getItem("pancode-theme");
		} catch {
			/* Storage is optional. */
		}
		const requested = new URLSearchParams(location.search).get("theme");
		if (
			document.querySelector('meta[name="pancode-default-theme"]')?.content === "system" &&
			!["light", "dark"].includes(saved) &&
			!["light", "dark"].includes(requested)
		)
			applyTheme(system.matches ? "light" : "dark", false);
	});
	const announcement = document.createElement("p");
	announcement.className = "sr-only";
	announcement.setAttribute("role", "status");
	document.body.append(announcement);

	function applyTheme(theme, persist = true) {
		root.dataset.theme = theme;
		try {
			if (persist) localStorage.setItem("pancode-theme", theme);
		} catch {
			// The palette works even when storage is unavailable.
		}
		const paper = getComputedStyle(root).getPropertyValue("--paper").trim();
		for (const meta of document.querySelectorAll('meta[name="theme-color"]')) meta.content = paper;
		for (const button of document.querySelectorAll("[data-theme-toggle]")) {
			button.setAttribute("aria-label", theme === "light" ? "Switch to dark theme" : "Switch to light theme");
		}
	}
	applyTheme(root.dataset.theme || "dark", false);
	for (const button of document.querySelectorAll("[data-theme-toggle]")) {
		button.addEventListener("click", () => applyTheme(root.dataset.theme === "light" ? "dark" : "light"));
	}

	const menus = [...document.querySelectorAll(".nav-more")];
	for (const menu of menus) {
		menu.addEventListener("focusout", () =>
			requestAnimationFrame(() => {
				if (!menu.contains(document.activeElement)) menu.open = false;
			}),
		);
		menu.addEventListener("toggle", () => {
			if (menu.open) for (const other of menus) if (other !== menu) other.open = false;
		});
	}
	document.addEventListener("click", (event) => {
		for (const menu of menus) if (!menu.contains(event.target)) menu.open = false;
	});
	document.addEventListener("keydown", (event) => {
		if (event.key !== "Escape") return;
		for (const menu of menus) {
			if (!menu.open) continue;
			menu.open = false;
			menu.querySelector("summary").focus();
		}
	});

	for (const pre of document.querySelectorAll("pre")) {
		if (!pre.querySelector("code") || pre.classList.contains("no-copy")) continue;
		const button = document.createElement("button");
		button.type = "button";
		button.className = "copy code-copy";
		button.textContent = "Copy";
		button.setAttribute("aria-label", "Copy code example");
		button.dataset.copy = pre.textContent.trim();
		let block = pre.closest(".code-block");
		if (!block) {
			block = document.createElement("div");
			block.className = "code-block";
			pre.before(block);
			block.append(pre);
		}
		block.append(button);
	}
	for (const button of document.querySelectorAll("[data-copy-from]")) {
		const source = document.querySelector(button.dataset.copyFrom);
		if (source) button.dataset.copy = source.textContent.trim();
	}
	const copyTimers = new WeakMap();
	const feedback = parseFloat(getComputedStyle(root).getPropertyValue("--motion-feedback")) || 1800;
	for (const button of document.querySelectorAll("[data-copy]")) {
		button.hidden = false;
		button.addEventListener("click", async () => {
			const previous = button.dataset.copyLabel ?? button.textContent;
			button.dataset.copyLabel = previous;
			const label = (text) => {
				button.textContent = text;
			};
			clearTimeout(copyTimers.get(button));
			try {
				await navigator.clipboard.writeText(button.dataset.copy || "");
				label("Copied");
				button.dataset.copyState = "success";
				announcement.textContent = "Copied to clipboard.";
			} catch {
				label("Copy failed");
				button.dataset.copyState = "error";
				announcement.textContent = "Copy failed. Select and copy the command text.";
			}
			copyTimers.set(
				button,
				window.setTimeout(() => {
					label(previous);
					delete button.dataset.copyState;
				}, feedback),
			);
		});
	}
	// Asset links carry a ?v= cache key, so match the path rather than the raw attribute.
	const captures = [...document.querySelectorAll('a[href^="/assets/"]')].filter(
		(link) => new URL(link.href).pathname.endsWith(".png") && link.querySelector("img"),
	);
	if (captures.length && "HTMLDialogElement" in window && "showModal" in HTMLDialogElement.prototype) {
		const viewer = document.createElement("dialog");
		viewer.className = "media-dialog";
		viewer.setAttribute("aria-labelledby", "media-title");
		viewer.setAttribute("aria-describedby", "media-caption");
		viewer.innerHTML = `<div class="media-header"><h2 id="media-title">PanCode</h2><button class="media-close" type="button" aria-label="Close screenshot">Close</button></div><div class="image-view"><img alt="" decoding="async"></div><div class="media-footer"><p class="caption" id="media-caption"></p><div class="media-controls"><button type="button" data-media="previous" aria-label="Previous screenshot">Previous</button><button type="button" data-media="next" aria-label="Next screenshot">Next</button><button type="button" data-media="zoom" aria-pressed="false">Actual size</button><a data-media="original" target="_blank" rel="noopener">Open original</a></div></div>`;
		// Crawlers that render the page see this link before any capture opens.
		viewer.querySelector('[data-media="original"]').href = captures[0].href;
		document.body.append(viewer);
		const image = viewer.querySelector("img");
		const viewport = viewer.querySelector(".image-view");
		const zoom = viewer.querySelector('[data-media="zoom"]');
		let current = 0;
		let opener;
		const fit = () => {
			delete viewport.dataset.zoom;
			zoom.setAttribute("aria-pressed", "false");
			zoom.textContent = "Actual size";
			viewport.scrollTo(0, 0);
		};
		const title = viewer.querySelector("#media-title");
		const show = (position) => {
			current = (position + captures.length) % captures.length;
			const link = captures[current];
			const source = link.querySelector("img");
			// The dialog is named for what it shows: the figure's short caption without its tags, download
			// or step number, cut to its first sentence, then its place in the set. The long alt stays the
			// description.
			const caption = link.closest("figure")?.querySelector("figcaption")?.cloneNode(true);
			for (const extra of caption?.querySelectorAll(".tag, .cast-download, .step-number, a[download]") ?? [])
				extra.remove();
			let label = (caption?.textContent ?? "")
				.trim()
				.replace(/\s+/g, " ")
				.split(/(?<=\.)\s/)[0];
			if (label.length > 72) label = `${label.slice(0, 71).replace(/\s+\S*$/, "")}…`;
			// The place in the set leads, so a narrow header that cuts the name never cuts the count.
			title.textContent = `${captures.length > 1 ? `${current + 1} of ${captures.length} · ` : ""}${label || "Screenshot"}`;
			// Load the full WebP only when a reader opens the viewer; keep the original PNG available.
			image.src = source.getAttribute("src");
			image.alt = source.alt;
			image.width = Number(source.getAttribute("width"));
			image.height = Number(source.getAttribute("height"));
			viewer.querySelector("#media-caption").textContent = source.alt;
			viewer.querySelector('[data-media="original"]').href = link.href;
			fit();
		};
		for (const [position, link] of captures.entries())
			link.addEventListener("click", (event) => {
				if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
				event.preventDefault();
				opener = link;
				show(position);
				viewer.showModal();
				viewer.querySelector(".media-close").focus();
			});
		viewer.querySelector(".media-close").addEventListener("click", () => viewer.close());
		viewer.querySelector('[data-media="previous"]').addEventListener("click", () => show(current - 1));
		viewer.querySelector('[data-media="next"]').addEventListener("click", () => show(current + 1));
		for (const control of viewer.querySelectorAll('[data-media="previous"], [data-media="next"]'))
			control.hidden = captures.length < 2;
		zoom.addEventListener("click", () => {
			if (viewport.dataset.zoom) fit();
			else {
				viewport.dataset.zoom = "actual";
				zoom.setAttribute("aria-pressed", "true");
				zoom.textContent = "Fit view";
			}
		});
		viewer.addEventListener("keydown", (event) => {
			if (!viewport.dataset.zoom && ["ArrowLeft", "ArrowRight"].includes(event.key)) {
				event.preventDefault();
				show(current + (event.key === "ArrowRight" ? 1 : -1));
			}
		});
		viewer.addEventListener("click", (event) => {
			if (event.target !== viewer) return;
			const box = viewer.getBoundingClientRect();
			if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom)
				viewer.close();
		});
		viewer.addEventListener("close", () => opener?.focus({ preventScroll: true }));
	}
	// Capture sequences: one frame at a time behind a tab list. The frames share
	// one grid cell, so switching never moves the page. Without script every
	// frame stays visible in order.
	for (const [number, sequence] of [...document.querySelectorAll("[data-sequence]")].entries()) {
		const frames = [...sequence.querySelectorAll(".guide-frame")];
		const tabs = document.createElement("div");
		tabs.className = "guide-tabs";
		tabs.setAttribute("role", "tablist");
		tabs.setAttribute("aria-label", sequence.querySelector("figcaption")?.textContent.trim() || "Screens");
		const buttons = frames.map((frame, index) => {
			const button = document.createElement("button");
			button.type = "button";
			button.id = `sequence-${number}-tab-${index}`;
			button.setAttribute("role", "tab");
			button.setAttribute("aria-controls", frame.id);
			button.textContent = `${index + 1}. ${frame.dataset.label}`;
			frame.setAttribute("role", "tabpanel");
			frame.setAttribute("aria-labelledby", button.id);
			tabs.append(button);
			return button;
		});
		const select = (index, focus = false) => {
			for (const [position, button] of buttons.entries()) {
				const active = position === index;
				button.setAttribute("aria-selected", String(active));
				button.tabIndex = active ? 0 : -1;
				frames[position].dataset.active = String(active);
				frames[position].inert = !active;
			}
			if (focus) buttons[index].focus();
		};
		tabs.addEventListener("click", (event) => {
			const button = event.target.closest("[role=tab]");
			if (button) select(buttons.indexOf(button));
		});
		tabs.addEventListener("keydown", (event) => {
			const current = buttons.indexOf(document.activeElement);
			const next = { ArrowRight: current + 1, ArrowLeft: current - 1, Home: 0, End: buttons.length - 1 }[event.key];
			if (current < 0 || next === undefined) return;
			event.preventDefault();
			select((next + buttons.length) % buttons.length, true);
		});
		// The frames become tab panels, so the list stops being a list.
		sequence.querySelector(".guide-frames")?.setAttribute("role", "none");
		sequence.prepend(tabs);
		sequence.dataset.sequence = "ready";
		select(0);
	}
	// Tab sets: install commands per method or shell. Panels are the children
	// marked data-tab; without script every panel stays visible under its own
	// label. Windows visitors start on the Windows panel, which shows both the
	// native PowerShell and WSL 2 choices without guessing between them. A link
	// to a heading inside a panel opens that panel.
	const windows = /Windows/i.test(navigator.userAgentData?.platform ?? navigator.userAgent);
	for (const [number, set] of [...document.querySelectorAll("[data-tabs]")].entries()) {
		const panels = [...set.children].filter((child) => child.hasAttribute("data-tab"));
		if (panels.length < 2) continue;
		const list = document.createElement("div");
		list.className = "tab-list";
		list.setAttribute("role", "tablist");
		list.setAttribute("aria-label", set.dataset.tabs);
		const buttons = panels.map((panel, index) => {
			panel.id ||= `tabs-${number}-panel-${index}`;
			const button = document.createElement("button");
			button.type = "button";
			button.id = `${panel.id}-tab`;
			button.setAttribute("role", "tab");
			button.setAttribute("aria-controls", panel.id);
			button.textContent = panel.dataset.tab;
			if (panel.dataset.tabTag) {
				const tag = document.createElement("span");
				tag.className = "tag";
				tag.textContent = panel.dataset.tabTag;
				button.append(" ", tag);
			}
			panel.setAttribute("role", "tabpanel");
			panel.setAttribute("aria-labelledby", button.id);
			list.append(button);
			return button;
		});
		const select = (index, focus = false) => {
			for (const [position, button] of buttons.entries()) {
				const active = position === index;
				button.setAttribute("aria-selected", String(active));
				button.tabIndex = active ? 0 : -1;
				panels[position].hidden = !active;
			}
			if (focus) buttons[index].focus();
		};
		list.addEventListener("click", (event) => {
			const button = event.target.closest("[role=tab]");
			if (button) select(buttons.indexOf(button));
		});
		list.addEventListener("keydown", (event) => {
			const current = buttons.indexOf(document.activeElement);
			const next = { ArrowRight: current + 1, ArrowLeft: current - 1, Home: 0, End: buttons.length - 1 }[event.key];
			if (current < 0 || next === undefined) return;
			event.preventDefault();
			select((next + buttons.length) % buttons.length, true);
		});
		const linked = () => {
			const target = location.hash.length > 1 && document.getElementById(decodeURIComponent(location.hash.slice(1)));
			return target ? panels.findIndex((panel) => panel.contains(target)) : -1;
		};
		addEventListener("hashchange", () => {
			const index = linked();
			if (index >= 0) select(index);
		});
		panels[0].before(list);
		set.dataset.tabsReady = "";
		const platform = windows ? panels.findIndex((panel) => panel.dataset.tabPlatform === "windows") : -1;
		select([linked(), platform, 0].find((index) => index >= 0));
	}
	// Search over every guide and tutorial, from the header of any page. A title counts most, then the line about
	// the page, then every word of its text. The word list loads when the field is first used.
	const find = document.querySelector("[data-find]");
	const found = document.querySelector("[data-found]");
	if (find && found) {
		const field = find.querySelector("input");
		const [status, none] = found.querySelectorAll("p");
		const lists = [...found.querySelectorAll("ul")];
		const behind = [...document.body.children].filter((el) => el.matches("main, footer, .skip"));
		const plain = (text) => text.toLowerCase().replace(/’/g, "'");
		const words = () => plain(field.value).split(/\s+/).filter(Boolean);
		// A word matches where it begins; a longer one may also match inside another.
		const at = (text, word) => {
			const start = text.search(new RegExp(`(?<![a-z0-9])${word.replace(/[^a-z0-9]/g, "\\$&")}`));
			return start >= 0 || word.length < 4 ? start : text.indexOf(word);
		};
		const score = (item, terms) => {
			const title = plain(item.title);
			const line = plain(item.excerpt);
			let total = 0;
			for (const term of terms) {
				const place = at(title, term);
				const worth =
					place === 0 ? 12 : place > 0 ? 10 : at(line, term) >= 0 ? 4 : ` ${item.words}`.includes(` ${term}`) ? 1 : 0;
				if (!worth) return 0;
				total += worth;
			}
			return total;
		};
		const marked = (tag, text, terms) => {
			const el = document.createElement(tag);
			let end = 0;
			const places = terms.map((term) => [at(plain(text), term), term.length]).filter(([start]) => start >= 0);
			for (const [start, length] of places.sort((a, b) => a[0] - b[0])) {
				if (start < end) continue;
				const mark = document.createElement("mark");
				mark.textContent = text.slice(start, start + length);
				el.append(text.slice(end, start), mark);
				end = start + length;
			}
			el.append(text.slice(end));
			return el;
		};
		let index;
		let best;
		const load = () => {
			index ??= fetch("/content/search.json").then((response) => {
				if (!response.ok) throw new Error("The search list did not load");
				return response.json();
			});
			return index;
		};
		const show = (on) => {
			found.hidden = !on;
			for (const el of behind) el.inert = on;
			root.style.overflow = on ? "hidden" : "";
		};
		const search = async () => {
			const terms = words();
			if (!terms.length) return show(false);
			let items = [];
			let message = `No guide or tutorial matches “${field.value.trim()}”.`;
			try {
				items = await load();
			} catch {
				index = undefined;
				message = "Search did not load. Try again, or use the full list under Docs.";
			}
			if (words().join() !== terms.join()) return;
			const hits = items
				.map((item) => ({ item, total: score(item, terms) }))
				.filter((hit) => hit.total)
				.sort((a, b) => b.total - a.total)
				.map((hit) => hit.item);
			best = hits[0]?.url;
			for (const [side, list] of lists.entries()) {
				const mine = hits.filter((item) => item.url.startsWith("/tutorials/") === (side === 1));
				list.parentElement.hidden = !mine.length;
				list.replaceChildren(
					...mine.map((item) => {
						const row = document.createElement("li");
						const link = marked("a", item.title, terms);
						link.href = item.url;
						row.append(link, marked("p", item.excerpt, terms));
						row.classList.toggle("top", item.url === best);
						return row;
					}),
				);
			}
			status.textContent = `${hits.length} result${hits.length === 1 ? "" : "s"}`;
			none.textContent = message;
			none.hidden = hits.length > 0;
			found.scrollTop = 0;
			show(true);
		};
		const clear = () => {
			field.value = "";
			show(false);
		};
		// The full hint does not fit beside the menu on a phone; the label still says what is searched.
		if (matchMedia("(max-width: 640px)").matches) field.placeholder = "Search";
		find.hidden = false;
		field.addEventListener("focus", () => load().catch(() => {}), { once: true });
		field.addEventListener("input", search);
		find.addEventListener("submit", (event) => {
			event.preventDefault();
			if (best && !found.hidden) location.href = best;
		});
		found.addEventListener("click", (event) => {
			if (event.target.closest("a")) clear();
		});
		document.addEventListener("keydown", (event) => {
			const typing = document.activeElement?.matches("input, textarea, select");
			if (event.key === "/" && !typing && !event.ctrlKey && !event.metaKey && !event.altKey) {
				event.preventDefault();
				field.select();
			} else if (event.key === "Escape" && !found.hidden) {
				clear();
				field.focus();
			} else if (/^Arrow(?:Up|Down)$/.test(event.key) && !found.hidden) {
				const links = [...found.querySelectorAll("a")];
				const next = links.indexOf(document.activeElement) + (event.key === "ArrowDown" ? 1 : -1);
				event.preventDefault();
				(next < 0 ? field : links[Math.min(next, links.length - 1)])?.focus();
			}
		});
		// A page restored by the Back button keeps its field, so it shows the same results.
		addEventListener("pageshow", () => {
			if (field.value) search();
		});
	}

	const wideNav = matchMedia("(min-width: 1181px)");
	wideNav.addEventListener("change", () => {
		if (wideNav.matches)
			for (const menu of menus) {
				if (menu.contains(document.activeElement)) document.querySelector(".nav a[aria-current], .brand").focus();
				menu.open = false;
			}
	});
	const reduced = matchMedia("(prefers-reduced-motion: reduce)");
	let reveals;
	function finishReveals() {
		reveals?.disconnect();
		for (const el of document.querySelectorAll("[data-reveal]")) el.dataset.reveal = "visible";
	}
	if (!reduced.matches && "IntersectionObserver" in window) {
		// The observer's first report classifies each element from layout the browser
		// already computed: anything that starts above the fold is left alone, the rest
		// waits hidden until it scrolls in. Measuring here would force a reflow.
		const seen = new WeakSet();
		reveals = new IntersectionObserver(
			(entries) => {
				for (const entry of entries) {
					const el = entry.target;
					const first = !seen.has(el);
					seen.add(el);
					if (first && entry.boundingClientRect.top < entry.rootBounds.bottom) reveals.unobserve(el);
					else if (entry.isIntersecting) {
						el.dataset.reveal = "visible";
						reveals.unobserve(el);
					} else if (first) el.dataset.reveal = "pending";
				}
			},
			{ threshold: 0.08, rootMargin: "0px 0px -32px 0px" },
		);
		for (const el of document.querySelectorAll(
			".section-heading, .guide-step, .guide-capture, .guide-sequence, .guide-diagram, .guide-result",
		))
			reveals.observe(el);
	}
	reduced.addEventListener("change", () => {
		if (reduced.matches) finishReveals();
	});
	document.addEventListener("focusin", (event) => {
		const el = event.target.closest('[data-reveal="pending"]');
		if (el) {
			el.dataset.reveal = "visible";
			reveals?.unobserve(el);
		}
	});

	// Sticky pillar index: highlight the pillar section currently in view.
	const pillarIndex = document.querySelector(".pillar-index");
	const pillarLinks = pillarIndex ? [...pillarIndex.querySelectorAll('a[href^="#"]')] : [];
	const pillarSections = pillarLinks
		.map((link) => ({ link, section: document.getElementById(link.getAttribute("href").slice(1)) }))
		.filter((item) => item.section);
	if (pillarSections.length && "IntersectionObserver" in window) {
		let queued = false;
		let active = null;
		const updatePillars = () => {
			queued = false;
			const styles = getComputedStyle(root);
			const rem = parseFloat(styles.fontSize) || 16;
			const toPx = (value) => (value.endsWith("rem") ? parseFloat(value) * rem : parseFloat(value) || 0);
			const offset = Math.max(
				toPx(styles.getPropertyValue("--header").trim()) + toPx(styles.getPropertyValue("--index").trim()) + 48,
				innerHeight * 0.35,
			);
			const firstRect = pillarSections[0].section.getBoundingClientRect();
			const lastRect = pillarSections.at(-1).section.getBoundingClientRect();
			let next = null;
			if (firstRect.top <= innerHeight * 0.65 && lastRect.bottom > offset) {
				next = pillarSections[0].section.id;
				for (const { section } of pillarSections) {
					if (section.getBoundingClientRect().top > offset) break;
					next = section.id;
				}
			}
			if (next === active) return;
			active = next;
			const list = pillarIndex.querySelector("ol");
			for (const { link, section } of pillarSections) {
				if (section.id === active) {
					link.setAttribute("aria-current", "true");
					const item = link.closest("li");
					if (list && item && list.scrollWidth > list.clientWidth) {
						const left = item.offsetLeft - (list.clientWidth - item.offsetWidth) / 2;
						list.scrollTo({ left: Math.max(0, left), behavior: reduced.matches ? "auto" : "smooth" });
					}
				} else link.removeAttribute("aria-current");
			}
		};
		const schedulePillars = () => {
			if (queued) return;
			queued = true;
			requestAnimationFrame(updatePillars);
		};
		window.addEventListener("scroll", schedulePillars, { passive: true });
		window.addEventListener("resize", schedulePillars);
		const initPillars = new IntersectionObserver(() => {
			initPillars.disconnect();
			updatePillars();
		});
		initPillars.observe(pillarIndex);
	}
})();
