#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { cardFile, headlines } from "./cards/catalog.mjs";

const site = dirname(fileURLToPath(import.meta.url));
const root = resolve(site, "..");
const { values } = parseArgs({ options: { chrome: { type: "string" }, out: { type: "string" } } });
const chrome = resolve(values.chrome ?? process.env.PANCODE_CHROME ?? "/usr/bin/google-chrome");
if (!existsSync(chrome)) throw new Error(`Chrome was not found at ${chrome}; pass --chrome <path>.`);
const requireFromGui = createRequire(join(root, "apps/pancode-gui/package.json"));
const { chromium } = requireFromGui("playwright-core");
const manifestPath = join(root, "assets/media-manifest.json");
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
const exportsById = new Map(manifest.socialExports.map((card) => [card.id, card]));
const browser = await chromium.launch({
	executablePath: chrome,
	headless: true,
	args: ["--font-render-hinting=none", "--disable-gpu"],
});
try {
	for (const card of manifest.socialExports) {
		// The section exports share the two link templates. Render each template only once.
		if (!/^social-(link|square)-(dark|light)$/.test(card.id)) continue;
		const viewport = card.dimensions;
		const context = await browser.newContext({
			viewport,
			deviceScaleFactor: 1,
			locale: "en-US",
			timezoneId: "UTC",
		});
		try {
			const page = await context.newPage();
			await page.goto(pathToFileURL(join(root, card.template)).href, { waitUntil: "load" });
			const theme = await page.locator("html").getAttribute("data-theme");
			const square = viewport.width === viewport.height;
			for (const name of square ? ["square"] : Object.keys(headlines)) {
				const file = cardFile(name, theme);
				const title = square ? headlines.landing.replaceAll("\n", " ") : headlines[name];
				await page.evaluate(
					async ({ name, title, theme }) => {
						document.body.className = name;
						document.querySelector("h1").textContent = title;
						document.querySelector(".scene").src = `${name}-${theme}.webp`;
						await Promise.all([...document.images].map((image) => image.decode()));
						await document.fonts.load('800 98px "Big Shoulders"');
						await document.fonts.ready;
						for (const element of document.querySelectorAll("img, h1")) {
							const bounds = element.getBoundingClientRect();
							if (bounds.x < 0 || bounds.y < 0 || bounds.bottom > innerHeight || bounds.right > innerWidth)
								throw new Error(`${name} clips ${element.tagName} outside its export dimensions.`);
						}
					},
					{ name, title, theme },
				);
				await page.screenshot({ path: join(values.out ?? join(site, "assets"), file), scale: "css" });
				const id = `social-${name === "landing" ? "link" : name}-${theme}`;
				const suffix = theme === "light" ? "-light" : "";
				exportsById.set(id, {
					...card,
					id,
					output: `site/assets/${file}`,
					role: id === card.id ? card.role : `${card.role} for ${name}`,
					altTextSeed: `PanCode: ${title.replaceAll("\n", " ")}`,
					sources: [
						card.template,
						"site/cards/catalog.mjs",
						`site/cards/${name}-${theme}.webp`,
						"site/render-cards.mjs",
						"site/css/cards.css",
						"site/css/brand.css",
						"site/assets/fonts/big-shoulders.woff2",
						`assets/brand/pancode-mark${suffix}.svg`,
						`assets/brand/pancode-wordmark${suffix}.svg`,
					],
				});
				console.log(`rendered ${file} at ${viewport.width}x${viewport.height}`);
			}
		} finally {
			await context.close();
		}
	}
} finally {
	await browser.close();
}
if (!values.out) {
	manifest.socialExports = [...exportsById.values()];
	writeFileSync(manifestPath, `${JSON.stringify(manifest, null, "\t")}\n`);
	const recorded = spawnSync("python3", [join(root, "scripts/maint/media-assets.py"), "--record-hashes"], {
		cwd: root,
		stdio: "inherit",
	});
	if (recorded.error) throw recorded.error;
	if (recorded.status !== 0) process.exit(recorded.status ?? 1);
}
