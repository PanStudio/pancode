// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// The turn off the walk: from the tower's north wall down to the water, once round the outer walls, and up again to where
// it left. What PanCode enforces is on the walls, and the workers' lights on the water before them do it.
import { EAST, FRONT, FRONT2, NORTH, on, R, V, WEST } from "./city.js?v=4917ad5a09";
import { MARK, stopCam } from "./city-path.js?v=7ab8d2d582";

const D = Math.PI / 180;
export const FROM = "checks";
export const AT = { verify: 1.2, context: 2.6, admit: 4, built: 5.5, contain: 7, measure: 8.4 };
export const LAST = 9.6;
const HOLD = 0.24;
// The middle of each wall at the water line, and the way the camera faces it.
const WALLS = {
	verify: { at: [0, -28], az: -180, on: NORTH },
	context: { at: [28, 0], az: -270, on: EAST },
	admit: { at: [0, 28], az: -360, on: FRONT },
	contain: { at: [-28, 0], az: -450, on: WEST },
	measure: { at: [0, -28], az: -540, on: NORTH },
};
// A phone stands before the left half of a wall.
const aside = (tall) => (tall ? -5.4 : 0);
export function keys(tall) {
	const k = [[0, stopCam(FROM, tall)]];
	const stop = (name) => {
		const { at, az } = WALLS[name],
			x = aside(tall),
			c = { az, el: 13, s: tall ? 21.5 : 19, w: tall ? 9.9 : 30.4, fov: 36 };
		c.t = [at[0] + x * Math.cos(az * D), tall ? 4.2 : 4.6, at[1] - x * Math.sin(az * D)];
		for (const [i, zoom] of [
			[-1, 1.03],
			[0, 1],
			[1, 0.98],
		])
			k.push([AT[name] + i * HOLD, { ...c, s: c.s * zoom, w: c.w * zoom, az: az - i * 1.2 }]);
	};
	const corner = (b, az) => k.push([b, { t: [0, 5, 0], az, el: 17, s: tall ? 112 : 58, w: tall ? 0 : 84, fov: 38 }]);
	stop("verify");
	corner(1.9, -225);
	stop("context");
	corner(3.3, -315);
	stop("admit");
	k.push([4.75, { t: [0, 8, 4], az: -360, el: 56, s: tall ? 130 : 80, fov: 30 }]);
	k.push([AT.built - 0.35, MARK], [AT.built + 0.35, MARK]);
	k.push([6.3, { t: [-8, 7, 0], az: -412, el: 36, s: tall ? 100 : 56, fov: 36 }]);
	stop("contain");
	corner(7.7, -495);
	stop("measure");
	const c = stopCam(FROM, tall);
	k.push([LAST, { ...c, az: c.az - 360 }]);
	return k;
}
export const planeOf = (name) => {
	const s = on(WALLS[name].on, name, 0, 0, 1, 1, "");
	return { p: s.o, n: s.n };
};
// The north wall is passed twice and shows the second picture on the way back.
export const screensFor = (tall) =>
	tall
		? [
				{ ...on(NORTH, "verify", 4, 1, 8.2, V, "unchecked-t"), from: -400 },
				on(EAST, "context", 4, 1, 8.2, V, "context-t"),
				on(FRONT, "admit", 4, 1, 8.2, V, "workers-t"),
				on(WEST, "contain", 4, 1, 8.2, V, "sandbox-t"),
				{ ...on(NORTH, "measure", 4, 1, 8.2, V, "climbed-t"), to: -400 },
			]
		: [
				{ ...on(NORTH, "verify", 14.9, 4.9, 12.3, R, "unchecked"), from: -400 },
				on(EAST, "context", 14.9, 4.4, 12.3, R, "context"),
				on(FRONT2, "admit", 0.9, 4.4, 11.6, R, "workers"),
				on(WEST, "contain", 14.9, 4.4, 12.3, R, "sandbox"),
				{ ...on(NORTH, "measure", 14.9, 4.9, 12.3, R, "climb"), to: -400 },
			];

const AMBER = [1, 0.635, 0.302],
	GREEN = [0.043, 0.925, 0.733],
	AZURE = [0.29, 0.66, 1],
	GREY = [0.42, 0.5, 0.54],
	RED = [0.95, 0.35, 0.28];
const ease = (t) => {
	const x = Math.min(1, Math.max(0, t));
	return x * x * (3 - 2 * x);
};
const mix = (a, b, t) => a.map((c, i) => c + (b[i] - c) * t);
// A light is [x, z, heading, size, colour, wake]: x along the wall and z out from it, both from its middle.
const moored = (x, z, size, colour, heading = 0) => [x, z, heading, size, colour, 0];
const sailing = (at, t, size, colour) => {
	const [x, z] = at(t),
		[X, Z] = at(t + 0.04);
	return [x, z, Math.atan2(z - Z, X - x), size, colour, Math.hypot(X - x, Z - z) > 0.004 ? 1 : 0];
};
const SCENES = {
	// Through the check it turns green. A change turns it amber, and it has to go through once more.
	verify(time) {
		const T = 13,
			t = time % T,
			gate = 5.2;
		const at = (s) => {
			if (s < 4.5) return [-11 + 18.6 * ease(s / 4.5), 3.6];
			if (s < 6) return [7.6, 3.6];
			if (s < 9) {
				const a = ((s - 6) / 3) * 2 * Math.PI;
				return [4.8 + 2.8 * Math.cos(a), 3.6 + 1.9 * Math.max(0, Math.sin(a))];
			}
			return [7.6 + 0.375 * (s - 9) ** 2, 3.6];
		};
		const through = ease((at(t)[0] - gate + 0.4) / 0.8),
			green = t < 5.1 ? through : t < 6 ? 1 - ease((t - 5.1) / 0.5) : t < 7.5 ? 0 : through;
		const out = [sailing(at, t, 1.35 * Math.min(1, t / 0.5, (T - t) / 0.6), mix(AMBER, GREEN, green))];
		const opens = Math.max(ease(1 - Math.abs(t - 3) * 1.4), ease(1 - Math.abs(t - 8.3) * 1.4));
		for (const s of [-1, 1])
			for (const i of [0, 1, 2]) out.push(moored(gate, 3.6 + s * (1.15 + i * 0.75), 0.5, mix(AZURE, GREEN, opens)));
		const change = (s) => [11 - 2.6 * ease((s - 3.6) / 1.5), 6.4 - 2.2 * ease((s - 3.6) / 1.5)];
		if (t > 3.6 && t < 5.8) out.push(sailing(change, t, 0.7 * (1 - ease((t - 5.2) / 0.6)), RED));
		return out;
	},
	// The oldest shrink to a marker in their place. One is called back whole.
	context(time) {
		const T = 16,
			t = time % T,
			fade = Math.min(1, (T - t) / 0.8),
			place = (i) => -10.5 + i * 2.15,
			out = [];
		for (let i = 0; i < 9; i++) {
			const here = ease((t - i * 0.7) / 0.6) * fade,
				gone = i < 5 ? ease((t - 7.2 - i * 0.35) / 0.7) : 0,
				called = i === 2 ? ease((t - 11.2) / 0.5) * (1 - ease((t - 13.2) / 0.5)) : 0;
			const colour = mix(mix(AMBER, GREY, gone), GREEN, called);
			if (here > 0) out.push(moored(place(i), 3.7, (1.2 - 0.86 * gone + 0.18 * called) * here, colour));
		}
		const back = (s) => {
			const f = ease((s - 11.6) / 1.8);
			return [place(2) + (place(9) - place(2)) * f, 3.7 + 2.3 * Math.sin(f * Math.PI)];
		};
		if (t > 11.6)
			out.push(sailing(back, t, 1.2 * Math.min(1, (t - 11.6) / 0.4) * fade, mix(GREEN, AMBER, ease((t - 13) / 0.4))));
		return out;
	},
	// Two places at the mouth of the channel. The rest wait in line until one comes home.
	admit(time) {
		const every = 3.4,
			now = Math.floor(time / every),
			line = (k) => [1.6 + k * 1.75, 3.6 + Math.sin(k * 0.9) * 0.45],
			out = [];
		for (let n = now - 3; n <= now + 6; n++) {
			const age = time - n * every,
				place = [n % 2 ? 0.72 : -0.72, -1.4];
			const at = (s) => {
				if (s < 0) {
					const k = -s / every,
						next = Math.floor(k),
						f = ease(((1 - k + next) * every - every + 1.1) / 1.1);
					return line(next).map((v, i) => line(next + 1)[i] + (v - line(next + 1)[i]) * f);
				}
				if (s < 2 * every) return place.map((v, i) => line(0)[i] + (v - line(0)[i]) * ease(s / 1.2));
				const f = (s - 2 * every) / 3;
				return [place[0] - 11 * f * f, place[1] + 3.4 * Math.min(1, f * 1.8)];
			};
			const home = ease((age - 2 * every + 1.4) / 0.8),
				size = 1.15 * Math.min(1, Math.max(0, 6 + age / every)) * (1 - ease((age - 2 * every - 2.2) / 0.8));
			const light = sailing(at, age, size, mix(AMBER, GREEN, home));
			if (!light[5]) light[2] = age < 0 ? Math.PI : Math.PI / 2;
			if (size > 0) out.push(light);
		}
		return out;
	},
	// It turns back at the line, and what lies outside is out of reach.
	contain(time) {
		const [w, d, mid] = [7.5, 2.3, 3.9],
			sweep = (x) => 1 - 4 * Math.abs((x % 1) - 0.5),
			at = (s) => [sweep(s / 9) * (w - 0.9), mid + sweep(s / 5.3 + 0.2) * (d - 0.8)],
			[x, z] = at(time),
			out = [sailing(at, time, 1.3, AMBER)];
		const post = (px, pz) => {
			const near = ease(1 - Math.hypot(px - x, pz - z) / 2.1);
			out.push(moored(px, pz, 0.42 + near * 0.3, mix(AZURE, RED, near)));
		};
		for (const s of [-1, 1]) {
			for (let i = 0; i <= 12; i++) post(-w + (w * i) / 6, mid + s * d);
			for (const i of [-1, 0, 1]) post(s * w, mid + (d * i) / 2);
		}
		for (const [px, pz] of [
			[-10.4, 3.2],
			[10.6, 2.4],
			[11.8, 5.2],
		])
			out.push(moored(px, pz, 0.9, GREY, 0.6));
		return out;
	},
	// Base and change run in turn, seven times. Then the change is kept.
	measure(time) {
		const pair = 2.2,
			runs = 7,
			T = runs * pair + 4.5,
			t = time % T,
			fade = Math.min(1, (T - t) / 0.7),
			won = ease((t - runs * pair - 0.4) / 0.8),
			out = [];
		const lanes = [
			[2.7, 0, 0.5, AMBER, GREY],
			[5.1, 0.5, 0.4, AZURE, GREEN],
		];
		for (const [z, start, takes, colour, after] of lanes) {
			const f = ((t % pair) / pair - start) / takes;
			if (t < runs * pair && f > 0 && f < 1)
				out.push([-10.5 + 15 * ease(f), z, 0, 1.15 * Math.min(1, f * 8, (1 - f) * 8), colour, 1]);
			for (let i = 0; i < runs; i++) {
				const done = ease((t - (i + start + takes) * pair) * 4) * fade;
				if (done > 0) out.push(moored(5.6 + i * 0.95, z, 0.62 * done, mix(colour, after, won), Math.PI / 2));
			}
		}
		return out;
	},
};
// From above: branches come down the channels, wait at the tower, and go in one at a time.
const LANES = [
	[
		[-20.8, -16],
		[-15.8, -6],
		[-12.5, 0.5],
		[-8.4, 9],
	],
	[
		[20.8, -16],
		[15.8, -6],
		[12.5, 0.5],
		[8.4, 9],
	],
	[
		[0, 30],
		[0, 25],
		[-1, 23.4],
		[-4.6, 16.6],
	],
];
function built(time) {
	const T = 12;
	return LANES.flatMap((lane, l) =>
		[0, 1, 2].map((k) => {
			const t = (time + (l * 4) / 3 + k * 4) % T;
			const at = (s) => {
				const f = Math.min(0.9999, 0.78 * ease(s / 6) + 0.22 * ease((s - 9.5) / 1.5)) * (lane.length - 1),
					i = Math.floor(f);
				return lane[i].map((v, c) => v + (lane[i + 1][c] - v) * (f - i));
			};
			return sailing(at, t, 1.5 * Math.min(1, t / 0.5, (T - t) / 0.8), mix(AMBER, GREEN, ease((t - 8.6) / 0.6)));
		}),
	);
}
export function lights(q, time, tall, shown) {
	const out = [],
		put = (k, x, z, [heading, size, colour, wake]) =>
			out.push(x, z, heading, Math.max(0, size * k * shown), ...colour, wake);
	for (const [name, scene] of Object.entries(SCENES)) {
		const k = 1 - ease((Math.abs(q - AT[name]) - 0.45) / 0.27);
		if (k <= 0) continue;
		const { at, az } = WALLS[name],
			c = Math.cos(az * D),
			s = Math.sin(az * D);
		for (const [along, z, heading, ...rest] of scene(time)) {
			// On a phone the line stands on the near side of the channel, and the others close up.
			const turned = tall && name === "admit",
				x = turned ? -0.8 * along : tall ? aside(tall) + 0.43 * along : along;
			put(k * (tall ? 0.72 : 1), at[0] + x * c + z * s, at[1] - x * s + z * c, [
				(turned ? Math.PI - heading : heading) + az * D,
				...rest,
			]);
		}
	}
	const k = 1 - ease((Math.abs(q - AT.built) - 0.4) / 0.5);
	if (k > 0) for (const [x, z, ...rest] of built(time)) put(k, x, z, rest);
	return out.length ? new Float32Array(out) : null;
}
// Night falls on the way down and lifts on the way up, to the light the walk is in at that wall.
export const nightAt = (q) => ease((q - 0.1) / 0.8) * (1 - ease((q - LAST + 0.9) / 0.8));
export const flatAt = (q) => ease((q - AT.built + 0.75) / 0.33) * (1 - ease((q - AT.built - 0.42) / 0.33));
