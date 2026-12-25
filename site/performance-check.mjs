#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const site = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(site, "../apps/pancode-gui/package.json"));
const { chromium } = require("playwright-core");
const { values } = parseArgs({
	options: {
		url: { type: "string", default: "http://localhost:4321" },
		out: { type: "string", default: join(tmpdir(), "pancode-site-review", "performance.json") },
		chrome: { type: "string" },
		baseline: { type: "boolean", default: false },
		// Extra routes, comma-separated, such as a guide with captures.
		paths: { type: "string", default: "" },
	},
});
const browser = await chromium.launch({ executablePath: values.chrome ?? process.env.PANCODE_CHROME, headless: true });
const paths = ["/", "/docs.html", "/docs/install.html", ...values.paths.split(",").filter(Boolean)];
const results = [];
const scroll = [];
try {
	for (const path of paths) {
		const context = await browser.newContext({
			viewport: { width: 390, height: 844 },
			deviceScaleFactor: 2,
			reducedMotion: "no-preference",
		});
		const page = await context.newPage();
		const session = await context.newCDPSession(page);
		await session.send("Network.enable");
		await session.send("Network.setCacheDisabled", { cacheDisabled: true });
		await session.send("Network.emulateNetworkConditions", {
			offline: false,
			latency: 100,
			downloadThroughput: 250000,
			uploadThroughput: 125000,
		});
		await session.send("Emulation.setCPUThrottlingRate", { rate: 4 });
		await page.addInitScript(() => {
			window.__pancodePerformance = { lcp: 0, cls: 0 };
			new PerformanceObserver((list) => {
				for (const entry of list.getEntries()) window.__pancodePerformance.lcp = entry.startTime;
			}).observe({ type: "largest-contentful-paint", buffered: true });
			new PerformanceObserver((list) => {
				for (const entry of list.getEntries()) if (!entry.hadRecentInput) window.__pancodePerformance.cls += entry.value;
			}).observe({ type: "layout-shift", buffered: true });
		});
		await page.goto(`${values.url}${path}?__static=1`, { waitUntil: "networkidle" });
		await page.waitForTimeout(1000);
		const metrics = await page.evaluate(() => {
			const resources = performance.getEntriesByType("resource");
			return {
				...window.__pancodePerformance,
				fcp: performance.getEntriesByName("first-contentful-paint")[0]?.startTime ?? 0,
				bytes: resources.reduce((sum, r) => sum + r.transferSize, 0),
				requests: resources.length,
				images: [...document.images]
					.filter((img) => img.complete && img.naturalWidth)
					.map((img) => ({ src: new URL(img.currentSrc).pathname, width: img.naturalWidth })),
				resources: resources.map((r) => ({ path: new URL(r.name).pathname, bytes: r.transferSize, duration: r.duration })),
			};
		});
		results.push({ path, ...metrics });
		console.log(
			`${path}: FCP ${Math.round(metrics.fcp)} ms; LCP ${Math.round(metrics.lcp)} ms; CLS ${metrics.cls.toFixed(4)}; ${(metrics.bytes / 1024).toFixed(1)} KiB in ${metrics.requests} requests`,
		);
		if (!values.baseline) {
			assert.ok(metrics.fcp > 0 && metrics.fcp < 2500, "FCP budget");
			assert.ok(metrics.lcp > 0 && metrics.lcp < 3000, "LCP budget");
			assert.ok(metrics.cls < 0.1, "Layout stability budget");
		}
		await context.close();
	}
	// How evenly frames come while the page scrolls, reported and not enforced. ?plain is the docs page as it is without WebGL.
	for (const path of [...paths, "/docs.html?plain", "/hub.html", "/research.html"])
		for (const { width, height, deviceScaleFactor, rate } of [
			{ width: 1440, height: 900, deviceScaleFactor: 1, rate: 1 },
			{ width: 390, height: 844, deviceScaleFactor: 2, rate: 4 },
		]) {
			const context = await browser.newContext({
				viewport: { width, height },
				deviceScaleFactor,
				reducedMotion: "no-preference",
			});
			const page = await context.newPage();
			const session = await context.newCDPSession(page);
			await session.send("Emulation.setCPUThrottlingRate", { rate });
			await page.goto(`${values.url}${path}`, { waitUntil: "networkidle" });
			await page.waitForTimeout(1000);
			const distance = await page.evaluate(() => {
				window.__pancodeScroll = { frames: [], tasks: [] };
				const { frames, tasks } = window.__pancodeScroll;
				new PerformanceObserver((list) => tasks.push(...list.getEntries())).observe({ type: "longtask" });
				requestAnimationFrame(function tick(now) {
					frames.push(now);
					requestAnimationFrame(tick);
				});
				return document.documentElement.scrollHeight - innerHeight;
			});
			await session.send("Input.synthesizeScrollGesture", {
				x: width / 2,
				y: height / 2,
				yDistance: -distance,
				speed: 5000,
				gestureSourceType: "mouse",
			});
			const metrics = await page.evaluate(() => {
				const { frames, tasks } = window.__pancodeScroll;
				const gaps = frames
					.slice(1)
					.map((now, i) => now - frames[i])
					.sort((a, b) => a - b);
				const scene = document.documentElement.classList.contains("live") && document.querySelector("canvas");
				const gl = scene && document.createElement("canvas").getContext("webgl2");
				return {
					renderer: gl ? gl.getParameter(gl.getExtension("WEBGL_debug_renderer_info").UNMASKED_RENDERER_WEBGL) : null,
					pixels: scrollY,
					frames: gaps.length,
					median: gaps[Math.floor(gaps.length * 0.5)],
					p95: gaps[Math.floor(gaps.length * 0.95)],
					worst: gaps.at(-1),
					// The clock is rounded to 0.1 ms, so a frame on time can read 16.8 and two of them 33.4.
					over16: gaps.filter((gap) => gap > 17).length,
					over33: gaps.filter((gap) => gap > 34).length,
					longTasks: tasks.map((task) => task.duration),
				};
			});
			scroll.push({ path, viewport: `${width}x${height}`, ...metrics });
			console.log(
				`${path} at ${width}x${height}: scrolled ${metrics.pixels} px in ${metrics.frames} frames; median ${metrics.median.toFixed(1)} ms; p95 ${metrics.p95.toFixed(1)} ms; worst ${metrics.worst.toFixed(1)} ms; ${metrics.over16} over 16.7 ms; ${metrics.over33} over 33 ms; ${metrics.longTasks.length} long tasks`,
			);
			await context.close();
		}
} finally {
	await browser.close();
	const out = resolve(values.out);
	await mkdir(dirname(out), { recursive: true });
	await writeFile(
		out,
		`${JSON.stringify(
			{
				conditions:
					"Local dev server, cold cache, 390px at DPR 2, 2 Mbps download, 100ms latency, 4x CPU slowdown. Lab observations; not field Core Web Vitals.",
				scrollConditions:
					"No network limit. One pass down the page at 5000 px per second; 390px at DPR 2 with 4x CPU slowdown, 1440px at DPR 1 without. A renderer named SwiftShader draws the scenes on the CPU: compare two builds, not machines.",
				results,
				scroll,
			},
			null,
			2,
		)}\n`,
	);
}
