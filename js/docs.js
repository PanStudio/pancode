// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
(() => {
	const article = document.querySelector("#doc");
	if (!article) return;
	const search = document.querySelector("#doc-search");
	const hits = document.querySelector("#search-hits");
	const menu = document.querySelector(".docs-menu");
	const status = document.querySelector("#search-status");
	if (menu) {
		const compact = matchMedia("(max-width: 850px)");
		menu.open = !compact.matches;
		compact.addEventListener("change", (event) => {
			menu.open = !event.matches;
		});
	}
	for (const panel of document.querySelectorAll(".docs-menu, .doc-toc-mobile")) {
		panel.addEventListener("keydown", (event) => {
			if (event.key !== "Escape" || event.defaultPrevented || !panel.open) return;
			const summary = panel.querySelector("summary");
			if (!summary.getClientRects().length) return;
			panel.open = false;
			summary.focus();
		});
	}
	const mobileContents = article.querySelector(".doc-toc-mobile");
	mobileContents?.addEventListener("click", (event) => {
		if (event.target.closest("a") && !event.ctrlKey && !event.metaKey) mobileContents.open = false;
	});
	if (search && hits) {
		document.querySelector("#guide-search").hidden = false;
		const ready = fetch("/content/index.json")
			.then((response) => {
				if (!response.ok) throw new Error("Search index is unavailable");
				return response.json();
			})
			.then((index) => {
				const requested = new URLSearchParams(location.search).get("d");
				const legacy = requested && index.find((item) => item.path === requested);
				if (legacy) location.replace(`${legacy.url}${location.hash}`);
				return index;
			})
			.catch(() => {
				status.textContent = "Search is unavailable. Browse the guides below.";
			});
		const clear = () => {
			search.value = "";
			hits.replaceChildren();
			status.textContent = "";
		};
		search.addEventListener("keydown", (event) => {
			if (event.key === "ArrowDown" && hits.querySelector("a")) {
				event.preventDefault();
				hits.querySelector("a").focus();
			} else if (event.key === "Escape" && search.value) {
				event.preventDefault();
				clear();
			}
		});
		hits.addEventListener("keydown", (event) => {
			const links = [...hits.querySelectorAll("a")];
			const current = links.indexOf(document.activeElement);
			if (current < 0) return;
			if (event.key === "ArrowDown" || event.key === "ArrowUp") {
				event.preventDefault();
				const next = current + (event.key === "ArrowDown" ? 1 : -1);
				(next < 0 ? search : links[Math.min(next, links.length - 1)]).focus();
			} else if (event.key === "Escape") {
				event.preventDefault();
				search.focus();
				clear();
			}
		});
		search.addEventListener("input", async () => {
			const index = await ready;
			if (!index) return;
			const query = search.value.trim().toLowerCase();
			hits.replaceChildren();
			if (query.length < 2) {
				status.textContent = "";
				return;
			}
			const rank = (item) => {
				const title = item.title.toLowerCase();
				return (
					(title === query ? 100 : title.startsWith(query) ? 60 : title.includes(query) ? 40 : 0) +
					(item.path.toLowerCase().includes(query) ? 30 : 0) +
					((item.headings || []).join(" ").toLowerCase().includes(query) ? 10 : 0) +
					(item.path.startsWith("guide/") ? 5 : 0)
				);
			};
			const found = index
				.filter((item) =>
					`${item.title} ${item.excerpt} ${(item.headings || []).join(" ")} ${item.path}`.toLowerCase().includes(query),
				)
				.sort((a, b) => rank(b) - rank(a))
				.slice(0, 10);
			status.textContent = found.length
				? `Showing ${found.length} ${found.length === 1 ? "guide" : "guides"}.`
				: "No matching guides. Try a command or setting.";
			for (const item of found) {
				const row = document.createElement("li"),
					link = document.createElement("a"),
					path = document.createElement("small");
				link.href = item.url;
				const match = item.title.toLowerCase().indexOf(query);
				if (match >= 0) {
					const mark = document.createElement("mark");
					mark.textContent = item.title.slice(match, match + query.length);
					link.append(item.title.slice(0, match), mark, item.title.slice(match + query.length));
				} else link.textContent = item.title;
				path.textContent = item.group;
				link.append(path);
				row.append(link);
				hits.append(row);
			}
		});
	}
	const toc = [...document.querySelectorAll(".docs-toc a, .doc-toc-mobile a")];
	const headings = [...article.querySelectorAll("h2[id], .guide-step > div > h3[id]")];
	if (headings.length && toc.length) {
		let queued = false;
		let active;
		const update = () => {
			queued = false;
			const header = parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop) + 8;
			let current = headings[0];
			for (const heading of headings) {
				if (heading.getBoundingClientRect().top > header) break;
				current = heading;
			}
			// Short final sections cannot always scroll above the sticky header.
			if (scrollY > 0 && innerHeight + scrollY >= document.documentElement.scrollHeight - 2) current = headings.at(-1);
			if (current.id === active) return;
			active = current.id;
			for (const link of toc) {
				if (link.hash === `#${active}`) link.setAttribute("aria-current", "location");
				else link.removeAttribute("aria-current");
			}
		};
		const schedule = () => {
			if (queued) return;
			queued = true;
			requestAnimationFrame(update);
		};
		// The article is static; one animation-frame update keeps both table-of-contents views in sync.
		window.addEventListener("scroll", schedule, { passive: true });
		window.addEventListener("resize", schedule);
		document.fonts.ready.then(schedule);
		schedule();
	}
})();
