#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// The pictures of the city's stops, drawn by the page itself: node site/render-city.mjs [--only hero,ask] [--url <preview>].
// They stand in for the scene without WebGL or motion, and the opening's also until the scene can be drawn. Until that one is
// here, a flat drawing of the same frame does: it is a few kilobytes of css/city.css, so the page never opens on an empty sky.
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const site = dirname(fileURLToPath(import.meta.url));
const { chromium } = createRequire(join(site, "../apps/pancode-gui/package.json"))("playwright-core");
const { values } = parseArgs({
	options: {
		url: { type: "string", default: "http://127.0.0.1:4330" },
		only: { type: "string" },
		chrome: { type: "string", default: process.env.PANCODE_CHROME ?? "/usr/bin/google-chrome" },
	},
});
// The opening as flat shapes, from the scene's own geometry and the colours it was drawn in. Runs in the page.
async function sketch(tall) {
	const { HEIGHTS, OUTLINES, screensFor, view } = await import("/js/city.js"),
		{ cameraAt, TALL, WIDE } = await import("/js/city-path.js");
	const from = document.querySelector("#view"),
		copy = document.createElement("canvas"),
		H = 100,
		aspect = from.width / from.height,
		W = H * aspect,
		{ eye, VP } = view(cameraAt(tall ? TALL : WIDE, 0, { s: 70 }, aspect), aspect);
	window.__seek(0, window.__clock, 0, undefined, true);
	copy.width = Math.round(4 * W);
	copy.height = 4 * H;
	const c = copy.getContext("2d", { willReadFrequently: true });
	c.imageSmoothingQuality = "high";
	c.drawImage(from, 0, 0, copy.width, copy.height);
	const to = ([x, y, z]) => {
		const [X, Y, w] = [0, 1, 3].map((r) => VP[r] * x + VP[4 + r] * y + VP[8 + r] * z + VP[12 + r]);
		return [((X / w + 1) / 2) * W, ((1 - Y / w) / 2) * H];
	};
	const path = (points) => `M${points.map((p) => to(p).map((v) => +v.toFixed(1))).join("L")}z`;
	// A shape in the middle colour of what it covers, so what stands before it does not count, or nothing when it is out of sight.
	const flat = (points) => {
		const shape = new Path2D(path(points)),
			seen = [];
		for (let y = 0; y < H; y += 0.5)
			for (let x = 0; x < W; x += 0.5)
				if (c.isPointInPath(shape, x, y)) seen.push(c.getImageData(4 * x, 4 * y, 1, 1).data);
		seen.sort((a, b) => a[0] + a[1] + a[2] - b[0] - b[1] - b[2]);
		return seen.length > 60 ? `<path fill="${hex(seen[seen.length >> 1])}" d="${path(points)}"/>` : "";
	};
	const hex = (rgb) => `#${[0, 1, 2].map((i) => Math.round(rgb[i]).toString(16).padStart(2, "0")).join("")}`;
	const fade = (id, stops, box) =>
		`<linearGradient id="${id}" gradientUnits="userSpaceOnUse" ${box}>${stops.map(([at, fill]) => `<stop offset="${+at.toFixed(2)}" stop-color="${fill}"/>`).join("")}</linearGradient>`;
	const rows = [0, 0.2, 0.4, 0.5, 0.6, 0.8, 0.99].map((at) => {
		const { data } = c.getImageData(2, Math.floor(at * copy.height), 8, 4),
			middle = [0, 1, 2].map((i) => data.filter((_, k) => k % 4 === i).sort((a, b) => a - b)[16]);
		return [at, hex(middle)];
	});
	const near = (o) => Math.min(...o.map(([x, z]) => Math.hypot(x - eye[0], z - eye[2])));
	let defs = fade("s", rows, `x1="0" x2="0" y1="0" y2="${H}"`),
		water = "",
		stone = "";
	for (const b of [0, 1, 2, 3].sort((a, b) => near(OUTLINES[b]) - near(OUTLINES[a]))) {
		// A corner in as few points as look round.
		const o = OUTLINES[b].filter((p, i, all) => {
				const [q, r] = [all.at(i - 1), all[(i + 1) % all.length]];
				return i % 6 === 0 || Math.hypot(p[0] - q[0], p[1] - q[1]) > 2 || Math.hypot(p[0] - r[0], p[1] - r[1]) > 2;
			}),
			h = HEIGHTS[b],
			mid = [0, 1].map((k) => o.reduce((sum, p) => sum + p[k], 0) / o.length),
			next = (i) => o[(i + 1) % o.length],
			faces = o.map((p, i) => {
				const q = next(i),
					n = [q[1] - p[1], p[0] - q[0]],
					out = Math.sign(n[0] * (p[0] - mid[0]) + n[1] * (p[1] - mid[1]));
				return out * (n[0] * (eye[0] - p[0]) + n[1] * (eye[2] - p[1])) > 0;
			}),
			first = faces.findIndex((seen, i) => seen && !faces.at(i - 1)),
			chain = [];
		for (let i = first; faces[i % o.length] && chain.length < o.length; i++)
			chain.push([o[i % o.length], next(i % o.length)]);
		const line = [chain[0][0], ...chain.map(([, q]) => q)],
			band = (y) => [...line.map(([x, z]) => [x, 0, z]), ...line.map(([x, z]) => [x, y, z]).reverse()],
			xs = line.map(([x, z]) => to([x, h, z])[0]),
			[x0, x1] = [xs[0], xs.at(-1)];
		const stops = chain
			.flatMap(([p, q]) =>
				[0.1, 0.9].map((k) => {
					const [x, y] = to([p[0] + (q[0] - p[0]) * k, h * 0.98, p[1] + (q[1] - p[1]) * k]),
						edge = to([k < 0.5 ? p[0] : q[0], h, k < 0.5 ? p[1] : q[1]])[0];
					return [(edge - x0) / (x1 - x0), hex(c.getImageData(4 * x, 4 * y, 1, 1).data)];
				}),
			)
			.filter(([, fill]) => fill !== "#000000");
		defs += fade(`b${b}`, stops, `x1="${x0.toFixed(1)}" x2="${x1.toFixed(1)}"`);
		water += `<path fill="url(#b${b})" d="${path(band(-h))}"/>`;
		stone += `<path fill="url(#b${b})" d="${path(band(h))}"/>`;
		for (const s of screensFor(tall)) {
			if (s.own !== b || s.stop === "arena" || s.n[0] * (eye[0] - s.o[0]) + s.n[2] * (eye[2] - s.o[2]) <= 0) continue;
			const at = (u, v) => [s.o[0] + s.u[0] * u, s.o[1] + v, s.o[2] + s.u[2] * u];
			stone += flat([at(0, 0), at(s.w, 0), at(s.w, s.h), at(0, s.h)]);
		}
		if (eye[1] > h) stone += flat(o.map(([x, z]) => [x, h, z]));
	}
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W.toFixed(1)} ${H}"><defs>${defs}</defs><path fill="url(#s)" d="M0 0h${W.toFixed(1)}v${H}H0z"/><g opacity=".35">${water}</g>${stone}</svg>`;
	return `data:image/svg+xml,${svg.replace(/[^\w.,:/=;+-]/g, (sign) => `%${sign.charCodeAt().toString(16)}`)}`;
}
const HEADER = 72;
// The walls on the turn off the walk, each at a moment that shows what its lights do. It is always night there, so one
// picture serves both themes.
const TURN = { verify: 4.6, context: 10, admit: 13, contain: 4, measure: 12 };
// The opening's picture is wider than any common window, so it always fits by height, as its camera does.
const sizes = {
	wide: { stop: [1440, 900], hero: [1920, 800], scale: 1.5 },
	tall: { stop: [390, 844], hero: [675, 844], scale: 2 },
};
const css = join(site, "css/city.css");
let style = await readFile(css, "utf8");
const browser = await chromium.launch({
	executablePath: values.chrome,
	args: ["--use-angle=vulkan", "--ignore-gpu-blocklist"],
});
for (const [size, { scale, ...boxes }] of Object.entries(sizes))
	for (const theme of ["light", "dark"]) {
		const page = await browser.newPage({ deviceScaleFactor: scale, reducedMotion: "no-preference" });
		await page.addInitScript(() => localStorage.setItem("pancode-analytics-consent", "denied"));
		await page.setViewportSize({ width: boxes.stop[0], height: boxes.stop[1] + HEADER });
		await page.goto(`${values.url}/?theme=${theme}&__static=1`);
		await page.waitForFunction(() => window.__seek);
		await page.evaluate(() => scrollTo(0, 9));
		await page.waitForFunction(() => window.__all);
		const at = await page.evaluate(() => ({ hero: 0, ...window.__at }));
		const all = [...Object.keys(at).filter((stop) => stop !== "mark"), ...Object.keys(TURN)];
		// The turn comes last, because it hangs its own pictures on the walls.
		for (const name of all.filter((stop) => !values.only || values.only.split(",").includes(stop))) {
			if (name in TURN && theme === "light") continue;
			const [width, height] = boxes[name] ?? boxes.stop;
			await page.setViewportSize({ width, height: height + HEADER });
			await page.waitForTimeout(300);
			if (name in TURN) {
				await page.evaluate(([stop, time]) => window.__turn(stop, time, true), [name, TURN[name]]);
				await page.waitForTimeout(1200);
			}
			const picture = await page.evaluate(
				async ([b, stop, time]) => {
					if (time) await window.__turn(stop, time, true);
					else window.__seek(b, window.__clock, 0, undefined, true);
					return document.querySelector("#view").toDataURL("image/webp", 0.74);
				},
				[at[name], name, TURN[name]],
			);
			const file = `${name}-${size}${theme === "dark" && !(name in TURN) ? "-dark" : ""}.webp`;
			await writeFile(join(site, "assets/city/still", file), Buffer.from(picture.split(",")[1], "base64"));
			if (name === "hero") {
				const drawn = await page.evaluate(`(${sketch})(${size === "tall"})`);
				style = style.replace(new RegExp(`(${file}\\),\\s*url\\()data:[^)]*`), (_, head) => head + drawn);
			}
			console.log(`${file} ${width}x${height}`);
		}
		await page.close();
	}
await browser.close();
await writeFile(css, style);
