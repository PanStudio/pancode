// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// The cover of every article: plates of the mark set around its question. render-covers.mjs takes the still pictures from here, and
// the front page draws the same cover live under the pointer. A frame is 64 units high and as wide as it is asked to be.
import { chain, hex, mix, PARTS, place, TOPICS } from "./research-art.js";

const P = Object.fromEntries(
	Object.entries({
		graphite1: "#0e1113",
		graphite3: "#1b2124",
		graphite5: "#2a3236",
		graphite6: "#40494e",
		graphite7: "#6a757a",
		ink1: "#ebeff2",
		ink3: "#a0a9ae",
		green400: "#07e4b4",
		green600: "#06b28c",
		green800: "#015541",
		green900: "#002f22",
		green950: "#001a12",
		green200: "#61f0c6",
		green100: "#a6f5d9",
		green50: "#dcfaee",
		teal400: "#28c6da",
		teal700: "#0b7f9c",
		azure50: "#eff6fd",
		azure100: "#d3e8fe",
		azure200: "#aed5fd",
		azure300: "#7dbdfd",
		azure600: "#1472bd",
		azure800: "#093f6c",
		azure900: "#0a263f",
		azure950: "#061320",
		amber50: "#fdf0d9",
		amber300: "#f2b106",
		amber700: "#765400",
		amber950: "#201300",
		orange400: "#ffa24d",
		orange700: "#a8500a",
		cream1: "#fbf8f1",
		cream2: "#f6f1e6",
		cream3: "#eee8da",
		cream4: "#dfd9cb",
		cream5: "#c3bdb0",
		slate2: "#363f43",
		slate4: "#727c82",
	}).map(([k, v]) => [k, hex(v)]),
);
const blend = (a, b, t) => a.map((x, i) => mix(x, b[i], t));
const range = (n, f) => Array.from({ length: n }, (_, i) => f(i));
// The engraving of each part when a cover does not choose its own.
const TUNE = {
	memory: [4, 64, 1.1, 1],
	drivers: [32, 44, 3.2, 1],
	protection: [32, 32, 1.3, 1],
	accounting: [32, 52, 1.6, 1],
	scheduling: [32, 32, 1, 1],
};
// A stack of one part: how many plates, how far apart, and what each does besides.
const stack = (part, n, gap, seat, each = () => ({})) =>
	range(n, (i) => {
		const { by = [0, 0, 0], turn = [0, 0, 0], ...rest } = each(i);
		return { part, m: chain(seat, place([by[0], by[1], -i * gap + by[2]], ...turn)), ...rest };
	});

// Each cover: (night, k: how far it is opened by the pointer, 0 to 1) => { ground, plates, body }.
const COVERS = {
	// The plates behind stay together; only the newest are apart.
	drivers: (night, k) => ({
		ground: night ? [P.azure950, blend(P.azure950, P.teal700, 0.42)] : [P.azure50, blend(P.cream1, P.teal400, 0.42)],
		cut: 0,
		tune: [-10, 90, 5, 1],
		plates: [
			...stack("drivers", 20, 1.2, place([-15, -4, 0], 0.86, 0.34, -0.1, 1.5), () => ({ c: [P.green400, P.teal400] })),
			...stack("drivers", 3, 8.5 + k * 3, place([15 + k * 3, 4, 17 + k * 3], 0.86, 0.34, -0.1, 1.5), (i) => ({
				c: i ? [P.green400, P.teal400] : [P.orange400, P.amber300],
			})),
		],
	}),
	// A shelf of files; three of them stand out.
	"system-one-decisions": (night, k) => ({
		ground: night ? [P.graphite1, P.graphite3] : [P.cream1, P.cream3],
		cut: 2,
		tune: [32, 32, 0.5, 1],
		body: [0.34, -0.36, 0.1],
		plates: range(63, (i) => {
			const x = i % 9,
				y = Math.floor(i / 9),
				up = { 21: 1, 32: 1.25, 40: 0.8 }[i] ?? 0;
			return {
				part: "drivers",
				m: place([(x - 4) * 16, (3 - y) * 9.6, -10 + up * (12 + k * 7)], 0, 0, 0, up ? 0.36 : 0.31),
				t: up ? 4 : 2,
				c: up ? undefined : night ? [P.graphite6, P.graphite5] : [P.cream3, P.cream5],
				tune: [32, 44, 1.6, 1],
			};
		}),
	}),
	// A hand of results: most are kept, the old ones slide out.
	memory: (night, k) => ({
		ground: night ? [P.green950, P.green900] : [P.green50, P.green100],
		cut: 1,
		tune: [90, 84, 0.45, 1],
		plates: range(9, (i) => {
			const gone = i > 5 ? i - 5 : 0,
				a = -0.72 + i * 0.2 + k * (i - 4) * 0.03;
			return {
				part: "memory",
				m: chain(
					place([-6 + gone * 1.5, -26 - gone * (3 + k * 2.4), 15 - i * 3.2], 0.2, 0.12, -a),
					place([0, 22, 0], 0, 0, 0.42, 0.96),
				),
				c: gone ? (night ? [P.graphite7, P.graphite5] : [P.cream1, P.cream5]) : undefined,
			};
		}),
	}),
	// The same turn again and again, and one that differs.
	"proactive-memory": (night, k) => ({
		ground: night ? [blend(P.green900, P.graphite1, 0.3), P.green800] : [P.green200, P.green50],
		cut: 1,
		tune: [32, 32, 0.4, 1],
		body: [-0.2, 0.18, 0],
		plates: range(10, (i) => ({
			part: "memory",
			m: chain(
				place([0, 0, (i % 2) * 5 - 3], 0, 0, (i * Math.PI) / 5 + k * 0.16),
				place([-15.5 - k * 2, 5, 0], 0.5, 0, 0.42, 0.62),
			),
			c: i === 7 ? [P.orange400, P.amber300] : undefined,
		})),
	}),
	// The plates shrink; the small amber fact on each keeps its size.
	"context-and-retrieval": (night, k) => ({
		ground: night ? [P.graphite1, P.green950] : [P.cream1, P.green50],
		cut: 3,
		part: 2,
		tune: [32, 32, 0.5, 0.42],
		body: [-0.1, 0.08, 0],
		plates: range(5, (i) => {
			const s = 1.02 * 0.7 ** i,
				x = [-31, -3, 15.5, 28.5, 38][i] + k * (i - 2) * 1.2;
			return [
				{ part: "memory", m: place([x, 0, 0], 0.34, 0.06, 0, s), t: 2.2 },
				{
					part: "accounting",
					m: place([x + [-4, -3, -1.6, -0.8, 0][i], [-8, -5.4, -3.6, -2.4, -1.6][i], 9 + k * 3], 0.34, 0.06, 0, 0.26),
					t: 5,
					tune: [32, 52, 0.7, 1],
				},
			];
		}).flat(),
	}),
	// The coder's plate and the reviewer's, face to face.
	scheduling: (night, k) => ({
		ground: night ? [P.azure950, P.azure900] : [P.azure50, P.azure200],
		cut: 2,
		tune: [32, 32, 0.42, 1],
		plates: [
			...stack("scheduling", 9, 1.6 + k * 0.8, place([15 + k * 2, -1, -2], -0.6, 0.1, 0.03, 0.98)),
			...stack("memory", 5, 1.6 + k * 0.8, place([-15 - k * 2, -1, -2], 0.6, 0.1, -0.03, 0.98), () => ({
				c: night ? [P.ink1, P.ink3] : [P.slate4, P.slate2],
				cut: 3,
				tune: [32, 32, 1.1, 1],
			})),
		],
	}),
	// Workers in their lanes, one ahead.
	"fleets-and-local-models": (night, k) => ({
		ground: night ? [P.azure800, P.azure600] : [P.azure300, P.azure100],
		cut: 2,
		tune: [32, 32, 0.36, 1],
		body: [0.36, -0.32, 0.2],
		plates: range(7, (i) => {
			const ahead = [2, 9, 4, 19, 11, 0, 7][i] * (1 + k * 0.35);
			return stack("scheduling", 4, 1.3, place([(i - 3) * 17.5, -16 + ahead, 2 + ahead * 0.35], 0, 0, 0.23, 0.74), () => ({
				c: i === 3 ? [P.orange400, P.amber300] : night ? [P.azure200, P.azure300] : [P.azure600, P.azure800],
			}));
		}).flat(),
	}),
	// Gate behind gate, and one call waiting before them.
	protection: (night, k) => ({
		ground: night ? [P.graphite1, P.graphite5] : [P.cream2, P.cream4],
		cut: 3,
		part: 2,
		tune: [32, 32, 0.9, 0.6],
		body: [-0.4, 0.2, 0.04],
		plates: [
			...range(6, (i) => ({
				part: "protection",
				m: place([-3, 1, 10 - i * (8.5 + k * 1.6)], 0, 0, 0, 1.02),
				t: 2.4,
				c: night ? [P.ink1, P.ink3] : [P.slate4, P.slate2],
			})),
			{ part: "accounting", m: place([5, -4.5, 26 + k * 5], 0, 0, 0, 0.72), t: 3 },
		],
	}),
	// A true stack, and the last edit that has slipped away from it.
	accounting: (night, k) => ({
		ground: night ? [P.amber950, blend(P.amber950, P.amber700, 0.5)] : [P.amber50, blend(P.cream1, P.orange400, 0.42)],
		cut: 4,
		tune: [32, 70, 0.7, 1],
		plates: [
			...stack("accounting", 11, 1.9, place([-8, -6, -2], -0.66, 0.42, 0.06, 1.75)),
			{
				part: "accounting",
				m: place([14 + k * 5, 8 + k * 1.5, 19], -0.5, 0.36, -0.42 - k * 0.14, 1.75),
				c: night ? [P.ink1, P.ink3] : [P.slate4, P.slate2],
				cut: 3,
				tune: [32, 32, 1, 1],
			},
		],
	}),
	// The mark shut, every part in its place.
	"sealed-run-records": (night, k) => ({
		ground: night ? [P.orange700, P.amber700] : [P.amber300, P.orange400],
		cut: 4,
		tune: [32, 32, 0.55, 1],
		body: [-0.42 + k * 0.2, 0.3 - k * 0.12, 0.1],
		plates: TOPICS.flatMap((part) =>
			stack(part, 7, 1.15, place([PARTS[part].at[0] - 32, 32 - PARTS[part].at[1], 6]), () => ({
				c: part === "protection" ? (night ? [P.graphite3, P.graphite1] : [P.cream1, P.cream3]) : undefined,
				t: 1.1,
			})),
		),
	}),
	// The reference stays level; the results turn a little more each time.
	"scientific-and-hpc-workflows": (night, k) => ({
		ground: night ? [P.graphite1, P.amber950] : [P.cream1, P.amber50],
		cut: 4,
		tune: [32, 96, 0.6, 1],
		body: [0.42, -0.3, 0.16],
		plates: range(9, (i) => {
			const x = (i - 4) * 13.5,
				off = Math.max(0, i - 2) * (1 + k * 0.3);
			return [
				{
					part: "accounting",
					m: place([x, -3, -10], 0, 0, 0, 0.86),
					c: night ? [P.graphite6, P.graphite5] : [P.cream3, P.cream5],
					t: 1.4,
				},
				{ part: "accounting", m: place([x + off * 0.4, -3 + off * 1.5, 1 + off * 1.8], 0, 0, -off * 0.1, 0.86), t: 1.4 },
			];
		}).flat(),
	}),
};
export const SLUGS = Object.keys(COVERS);
// look: where the pointer is over the cover, -1 to 1. opened: 0 at rest.
export function drawCover(art, slug, { width, height, night, look = [0, 0], opened = 0 }) {
	const c = COVERS[slug](night, opened),
		[yaw, pitch, roll] = c.body ?? [0, 0, 0],
		body = place([0, 0, 0], yaw + look[0] * 0.12, pitch + look[1] * 0.1, roll);
	art.draw({
		lens: { u: height / 64, x: width / 2, y: height / 2 },
		light: [-0.6 + look[0] * 0.8, 0.8 - look[1] * 0.7, 0.95],
		wall: {
			z: -34,
			shade: night ? 0.72 : 0.42,
			soft: 0.022,
			ground: c.ground[0],
			ground2: c.ground[1],
			cut: c.cut,
			part: c.part,
			tune: c.tune,
		},
		plates: c.plates.map((p) => ({ t: 0.9, tune: TUNE[p.part], ...p, m: chain(body, p.m) })),
		night,
		reach: 105,
	});
}
