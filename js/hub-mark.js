// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// The two drawings PanHub makes from the mark. cells() cuts the mark into one piece per package, area by area, for the scene
// and for a browser without WebGL. emblem() draws a package's face: its kind is the outline, its name is where the mark's
// channel cuts that outline. Both hold for any number of packages.
import { FACETS, PIECES } from "./docs-scene.js?v=2e4087dd98";

const SLOPE = 24.41 / 49.28; // The mark's own edge, across for each unit down.
const area = (poly) =>
	poly.reduce((sum, [x, y], i) => {
		const [u, v] = poly[(i + 1) % poly.length];
		return sum + x * v - u * y;
	}, 0) / 2;
/** The part of a convex outline where a·x + b·y <= c. */
const keep = (poly, [a, b, c]) =>
	poly.flatMap((p, i) => {
		const q = poly[(i + 1) % poly.length];
		const from = a * p[0] + b * p[1] - c;
		const to = a * q[0] + b * q[1] - c;
		const out = from <= 0 ? [p] : [];
		if (from * to < 0) out.push([0, 1].map((k) => p[k] + ((q[k] - p[k]) * from) / (from - to)));
		return out;
	});
const flip = ([a, b, c]) => [-a, -b, -c];
/** An outline as the data of an SVG path. */
export const outlinePath = (poly) => `M${poly.map((point) => point.map((n) => +n.toFixed(1)).join(" ")).join("L")}Z`;
/** The outline moved inward by d on every side. */
export const inset = (poly, d) =>
	poly.reduce((out, [x, y], i) => {
		const [u, v] = poly[(i + 1) % poly.length];
		const l = Math.hypot(u - x, v - y);
		if (l < 1e-6) return out;
		const n = [(v - y) / l, (x - u) / l];
		return keep(out, [...n, n[0] * x + n[1] * y - d]);
	}, poly);
/** Where an outline has the most room, and how much. */
export const room = (poly) => {
	const xs = poly.map((p) => p[0]);
	const ys = poly.map((p) => p[1]);
	let at = [(Math.min(...xs) + Math.max(...xs)) / 2, (Math.min(...ys) + Math.max(...ys)) / 2, -1];
	let step = Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)) / 2;
	const free = (x, y) =>
		Math.min(
			...poly.map(([a, b], i) => {
				const [c, d] = poly[(i + 1) % poly.length];
				return ((c - a) * (y - b) - (d - b) * (x - a)) / (Math.hypot(c - a, d - b) || 1);
			}),
		);
	for (; step > 0.05; step /= 1.6)
		for (let i = -3; i <= 3; i++)
			for (let j = -3; j <= 3; j++) {
				const x = at[0] + (i * step) / 3;
				const y = at[1] + (j * step) / 3;
				const r = free(x, y);
				if (r > at[2]) at = [x, y, r];
			}
	return at;
};
// A facet of the mark is convex, so it is the hull of the pieces the docs scene cuts it into.
const hull = (points) => {
	const sorted = [...points].sort((p, q) => p[0] - q[0] || p[1] - q[1]);
	const half = (list) => {
		const out = [];
		for (const p of list) {
			while (out.length > 1) {
				const [a, b] = out.slice(-2);
				if ((b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]) > 1e-9) break;
				out.pop();
			}
			out.push(p);
		}
		return out.slice(0, -1);
	};
	return [...half(sorted), ...half(sorted.reverse())];
};
export const OUTLINES = Object.fromEntries(
	Object.keys(FACETS).map((facet) => [facet, hull(PIECES.filter((p) => p.facet === facet).flatMap((p) => p.poly))]),
);

// The three directions of the mark's edges. A cut takes the one that leaves the fullest pieces.
const WAYS = [
	[0, 1],
	[1, -SLOPE],
	[1, SLOPE],
];
const slice = (poly, share, [a, b]) => {
	const along = poly.map(([x, y]) => a * x + b * y);
	let low = Math.min(...along);
	let high = Math.max(...along);
	const whole = area(poly);
	for (let i = 0; i < 40; i++) {
		const c = (low + high) / 2;
		if (area(keep(poly, [a, b, c])) < whole * share) low = c;
		else high = c;
	}
	return [keep(poly, [a, b, low]), keep(poly, flip([a, b, low]))];
};
const slack = (poly) =>
	poly.reduce((sum, [x, y], i) => {
		const [u, v] = poly[(i + 1) % poly.length];
		return sum + Math.hypot(u - x, v - y);
	}, 0) **
		2 /
	area(poly);
const split = (poly, n, ways = WAYS) => {
	if (n < 2) return [poly];
	const first = n >> 1;
	const best = ways
		.map((way) => slice(poly, first / n, way))
		.sort((p, q) => Math.max(...p.map(slack)) - Math.max(...q.map(slack)))[0];
	return [...split(best[0], first), ...split(best[1], n - first)];
};
// Which facet holds which areas, top to bottom.
const HOLDS = {
	left: ["developer-tools"],
	top: ["planning-and-teamwork"],
	right: ["science-and-data", "documents-and-knowledge", "communications"],
	point: ["papers-and-writing"],
};
/** One cell of the mark for every package. `counts` is packages by area; the result is outlines by area, in the 64 unit grid. */
export function cells(counts) {
	const out = {};
	for (const [facet, areas] of Object.entries(HOLDS)) {
		let rest = OUTLINES[facet];
		let left = areas.reduce((sum, id) => sum + counts[id], 0);
		for (const id of areas) {
			const [own, after] = counts[id] < left ? slice(rest, counts[id] / left, WAYS[0]) : [rest, []];
			out[id] = { facet, cells: split(own, counts[id]) };
			rest = after;
			left -= counts[id];
		}
	}
	return out;
}

// A package's face. Three outlines on the mark's grid, with its corner and its slope.
const round = (corners) =>
	corners.flatMap(([x, y, r], i) => {
		if (!r) return [[x, y]];
		const at = (q) => {
			const d = [q[0] - x, q[1] - y];
			const l = Math.hypot(...d);
			return [x + (d[0] / l) * r, y + (d[1] / l) * r];
		};
		const a = at(corners.at(i - 1));
		const b = at(corners[(i + 1) % corners.length]);
		return Array.from({ length: 9 }, (_, k) => {
			const t = k / 8;
			return [0, 1].map((j) => (1 - t) ** 2 * a[j] + 2 * t * (1 - t) * [x, y][j] + t * t * b[j]);
		});
	});
const SHAPES = {
	// One stone that comes to the mark's point.
	skill: round([
		[4, 4, 12],
		[60, 4, 12],
		[60, 22, 5],
		[40, 62, 5],
		[24, 62, 5],
		[4, 22, 5],
	]),
	// The whole rounded square: several things in one.
	plugin: round([
		[4, 4, 15],
		[60, 4, 15],
		[60, 60, 15],
		[4, 60, 15],
	]),
	// Six sides, the shape of a nut: it fastens onto PanCode.
	extension: round([
		[17.5, 3, 3],
		[46.5, 3, 3],
		[61, 32, 3],
		[46.5, 61, 3],
		[17.5, 61, 3],
		[3, 32, 3],
	]),
};
const seed = (text) => {
	let h = 2166136261;
	for (const c of text) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
	return () => {
		h = Math.imul(h ^ (h >>> 15), 2246822507);
		h = Math.imul(h ^ (h >>> 13), 3266489909);
		h ^= h >>> 16;
		return (h >>> 0) / 4294967296;
	};
};
/** The pieces of a package's emblem: { poly, d, tone, side }, tone 0 to 3 from light to deep, side l, r or m. Left and right mirror, as in the mark. */
export function emblem(kind, name) {
	const next = seed(`${kind}:${name}`);
	const pick = (list) => list[Math.floor(next() * list.length)];
	const down = [1, -SLOPE];
	// Two mirrored slants that meet at height y: opening upward like the mark's channel, or downward.
	const arms = (y, up) => {
		const s = up ? 1 : -1;
		return [
			[down[0], s * SLOPE, 32 + s * SLOPE * y],
			[-down[0], s * SLOPE, -32 + s * SLOPE * y],
		];
	};
	const up = next() < 0.62;
	const meet = up ? pick(kind === "skill" ? [32, 37, 42, 47, 52] : [39, 45, 51, 57, 63]) : pick([-6, 2, 8, 14, 20]);
	const pair = arms(meet, up);
	const inner = pair.reduce(keep, SHAPES[kind]);
	const outer = [pair[0], pair[1]].map((line) => keep(SHAPES[kind], flip(line)));
	const parts = [];
	const bars = (poly, ys, mirrored) => {
		let rest = poly;
		for (const y of ys) {
			parts.push({ poly: keep(rest, [0, 1, y]), mirrored });
			rest = keep(rest, [0, -1, -y]);
		}
		parts.push({ poly: rest, mirrored });
	};
	const HEIGHTS = [17, 21, 25, 29, 33, 37, 41, 45];
	const two = () => {
		const a = pick(HEIGHTS.slice(0, 4));
		return [a, a + pick([11, 14, 17])];
	};
	const cutsIn = next() < 0.3 ? two() : [pick(HEIGHTS)];
	const cutsOut = next() < 0.38 ? [] : next() < 0.3 ? two() : [pick(HEIGHTS)];
	bars(inner, cutsIn, false);
	const inside = parts.length;
	bars(outer[0], cutsOut, true);
	const first = pick([0, 1, 2, 3]);
	const stride = pick([1, 3]);
	const second = pick([0, 1, 2]);
	return parts.flatMap(({ poly, mirrored }, i) => {
		const tone = i < inside ? (first + i * stride) % 4 : (first + 2 + second + (i - inside)) % 4;
		const body = poly.length > 2 ? inset(poly, 1.5) : [];
		if (body.length < 3 || area(body) < 14) return [];
		const piece = (outline, side) => ({ poly: outline, d: outlinePath(outline), tone, side });
		if (!mirrored) return [piece(body, "m")];
		return [piece(body, "r"), piece(body.map(([x, y]) => [64 - x, y]).reverse(), "l")];
	});
}
/** The same emblem as the paths of an SVG with 64 units to a side. */
export const drawing = (kind, name) =>
	emblem(kind, name)
		.map(({ d, tone, side }) => `<path class="t${tone} ${side}" d="${d}"/>`)
		.join("");
