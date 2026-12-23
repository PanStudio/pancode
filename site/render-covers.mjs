#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// The pictures of the Research pages, taken from js/research-covers.js: each article's cover in both themes and two sizes, its
// share picture, and the open mark for a browser without WebGL. Offline; run it after a change to a cover, a title or the engraving.
//   node site/render-covers.mjs [--only <slug>|stone] [--chrome <path>]
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const site = dirname(fileURLToPath(import.meta.url)),
	out = join(site, "assets/research"),
	{ values } = parseArgs({ options: { chrome: { type: "string" }, only: { type: "string" } } }),
	{ chromium } = createRequire(join(site, "../apps/pancode-gui/package.json"))("playwright-core"),
	articles = JSON.parse(await readFile(join(site, "content/research.json"), "utf8")).filter(
		(item) => !values.only || item.slug === values.only,
	),
	types = { ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2", ".html": "text/html" };
await mkdir(out, { recursive: true });
const browser = await chromium.launch({
	executablePath: values.chrome ?? process.env.PANCODE_CHROME ?? "/usr/bin/google-chrome",
	headless: true,
	args: [
		"--use-angle=swiftshader",
		"--enable-unsafe-swiftshader",
		"--ignore-gpu-blocklist",
		"--font-render-hinting=none",
	],
});
const art = async (name) => readFile(join(site, "art", name), "utf8");
const share = `<!doctype html><html data-theme="dark"><link rel="stylesheet" href="/css/brand.css"><link rel="stylesheet" href="/css/site.css"><style>
body{display:grid;grid-template:630px/540px 660px;min-height:0;padding:0;overflow:hidden}
div{display:flex;flex-direction:column;justify-content:space-between;padding:46px 40px 46px 46px}
h1{font:800 92px/.92 var(--font-display);letter-spacing:var(--tracking-display);text-wrap:balance}
p{display:flex;align-items:center;gap:14px}.mark{width:56px}.wordmark{width:196px}img{order:2}</style>
<body><img alt=""><div><h1></h1><p>${await art("mark.svg")}${await art("wordmark.svg")}</p></div></body></html>`;
// Runs inside the page: the drawing functions the loop below calls.
const setup = async () => {
	const { createEnamel, hex, openMark } = await import("/js/research-art.js"),
		{ drawCover } = await import("/js/research-covers.js"),
		big = document.createElement("canvas"),
		enamel = await createEnamel(big, { keep: true, map: 2048 });
	// Drawn at twice the size and scaled down once, so the engraving stays clean.
	const shrink = (w, h, type, quality) => {
		const c = document.createElement("canvas");
		c.width = w;
		c.height = h;
		const x = c.getContext("2d");
		x.imageSmoothingQuality = "high";
		x.drawImage(big, 0, 0, w, h);
		return c.toDataURL(type, quality);
	};
	window.cover = (slug, night) => {
		enamel.size(1440, 960, 2);
		drawCover(enamel, slug, { width: 1440, height: 960, night });
		return [shrink(1440, 960, "image/webp", 0.8), shrink(720, 480, "image/webp", 0.8)];
	};
	window.stone = (night) => {
		const css = getComputedStyle(document.documentElement),
			ink = (n) => hex(css.getPropertyValue(`--pancode-${n}`).trim());
		enamel.size(1100, 1100, 2);
		enamel.draw({
			lens: { u: 1100 / 64 / 2.2, x: 550, y: 550 },
			light: [-0.55, 0.85, 0.95],
			wall: { z: -34, shade: night ? 0.8 : 0.4, soft: 0.03 },
			plates: openMark({ sign: (night ? ["ink1", "ink3"] : ["slate4", "slate2"]).map(ink), paper: [0, 0, 0] }).plates,
			night,
			reach: 84,
		});
		return shrink(1100, 1100, "image/webp", 0.82);
	};
	window.share = async (slug, title) => {
		enamel.size(660, 630, 2);
		drawCover(enamel, slug, { width: 660, height: 630, night: true });
		const img = document.querySelector("img");
		img.src = shrink(660, 630, "image/png");
		document.querySelector("h1").textContent = title;
		await Promise.all([img.decode(), document.fonts.load('800 98px "Big Shoulders"'), document.fonts.ready]);
	};
};
const open = async () => {
	const page = await browser.newPage({ viewport: { width: 1200, height: 630 } });
	await page.route("http://covers.local/**", async (route) => {
		const path = new URL(route.request().url()).pathname;
		if (path === "/") return route.fulfill({ contentType: "text/html", body: share });
		await route.fulfill({ contentType: types[extname(path)], body: await readFile(join(site, path)) });
	});
	await page.goto("http://covers.local/");
	await page.evaluate(setup);
	return page;
};
const save = async (name, url) => writeFile(join(out, name), Buffer.from(url.slice(url.indexOf(",") + 1), "base64"));
const render = async (page, { slug, title }) => {
	for (const theme of ["dark", "light"]) {
		const [large, small] = await page.evaluate(([s, night]) => window.cover(s, night), [slug, theme === "dark"]);
		await save(`${slug}-${theme}-1440.webp`, large);
		await save(`${slug}-${theme}-720.webp`, small);
	}
	await page.evaluate(([s, t]) => window.share(s, t), [slug, title]);
	await page.screenshot({ path: join(out, `${slug}-share.png`) });
	console.log(`rendered ${slug}`);
};
try {
	const queue = [...articles];
	const work = async () => {
		const page = await open();
		for (let item = queue.shift(); item; item = queue.shift()) await render(page, item);
		return page;
	};
	// Three pages share the queue; software rendering keeps a core or two busy each.
	const [page] = await Promise.all([work(), work(), work()]);

	if (!values.only || values.only === "stone")
		for (const theme of ["dark", "light"])
			await save(`stone-${theme}.webp`, await page.evaluate((night) => window.stone(night), theme === "dark"));
} finally {
	await browser.close();
}
