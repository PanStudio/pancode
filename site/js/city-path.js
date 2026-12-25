// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// The way through: past the two front walls, in along the canal, once around the tower at roof height, straight up until
// the plan is the mark, then down and once around the outer walls to where it began.
const D = Math.PI / 180;
// Every stop is a wall seen nearly square on. `w` is the least width that has to fit, whatever the window's shape.
const W_AZ = -63.65,
	N_AZ = -180,
	E_AZ = -296.35;
export const AT = {
	ask: 1.15,
	steer: 2.2,
	switch: 4.35,
	routes: 5.35,
	checks: 6.55,
	arena: 7.8,
	mark: 9.4,
	memory: 10.8,
	ssh: 12.1,
	climb: 13.4,
	resume: 14.4,
	install: 15.9,
};
export const LAST = AT.install + 0.12;
const HOLD = 0.2; // half of the stretch around a stop where the camera only drifts
const WIDE_STOPS = {
	ask: { t: [-6.2, 6.8, 28], az: 9, el: 2, s: 12.4, w: 18.4, fov: 38 },
	steer: { t: [9.5, 6.8, 28], az: -7, el: 2, s: 12.4, w: 18.4, fov: 38 },
	switch: { t: [-3.06, 18.9, 13.7], az: W_AZ + 5, el: 5, s: 14, w: 18.4, fov: 36 },
	routes: { t: [-9, 18.9, 1.7], az: W_AZ - 4, el: 5, s: 14, w: 18.4, fov: 36 },
	checks: { t: [0, 20.4, -4.5], az: N_AZ + 4, el: 4, s: 14.8, w: 23, fov: 36 },
	arena: { t: [5.86, 18.5, 8.05], az: E_AZ - 4, el: 4, s: 16, w: 25.2, fov: 36 },
	memory: { t: [-28, 6.6, 0], az: -450 - 4, el: 2, s: 16, w: 26.4, fov: 38 },
	ssh: { t: [0, 7.6, -28], az: -540 + 5, el: 2, s: 19, w: 27, fov: 38 },
	climb: { t: [28, 6.4, -6.5], az: -630 + 5, el: 2, s: 14.4, w: 18.4, fov: 38 },
	resume: { t: [28, 6.4, 6.5], az: -630 - 5, el: 2, s: 14.4, w: 18.4, fov: 38 },
};
const TALL_STOPS = {
	ask: { t: [-7.6, 5.7, 28], az: 5, el: 2, s: 15.2, w: 6.9, fov: 40 },
	steer: { t: [7.7, 5.7, 28], az: -5, el: 2, s: 15.2, w: 6.9, fov: 40 },
	switch: { t: [-3.06, 18.4, 13.7], az: W_AZ + 4, el: 6, s: 15.6, w: 7.1, fov: 40 },
	routes: { t: [-9, 18.4, 1.7], az: W_AZ - 3, el: 6, s: 15.6, w: 7.1, fov: 40 },
	checks: { t: [0, 19.7, -4.5], az: N_AZ + 3, el: 22, s: 15.6, w: 7.1, fov: 40 },
	arena: { t: [8.6, 18.4, 2.5], az: E_AZ - 3, el: 6, s: 15.6, w: 7.1, fov: 40 },
	memory: { t: [-28, 5.7, 0], az: -450 - 4, el: 2, s: 15.2, w: 6.9, fov: 40 },
	ssh: { t: [0, 7.6, -28], az: -540 + 4, el: 2, s: 19, w: 8.6, fov: 40 },
	climb: { t: [28, 5.7, -6.5], az: -630 + 4, el: 2, s: 15.2, w: 6.9, fov: 40 },
	resume: { t: [28, 5.7, 6.5], az: -630 - 4, el: 2, s: 15.2, w: 6.9, fov: 40 },
};
export const stopCam = (name, tall) => (tall ? TALL_STOPS : WIDE_STOPS)[name];
export const MARK = { t: [0, 13, 0], az: -360, el: 90, s: 70, fov: 3, fit: 1 };
function keys(tall) {
	const S = tall ? TALL_STOPS : WIDE_STOPS,
		k = [];
	const stop = (name) => {
		const c = S[name],
			b = AT[name]; // a slow push in while the wall is read
		k.push(
			[b - HOLD, { ...c, s: c.s * 1.035, w: c.w * 1.035, az: c.az * 1 + (c.az > W_AZ && c.az < 60 ? 1.2 : 1) }],
			[b, c],
			[b + HOLD, { ...c, s: c.s * 0.975, w: c.w * 0.975, az: c.az - 1 }],
		);
	};
	k.push([
		0,
		tall
			? { t: [0.4, 8.8, 9.7], az: 20, el: 5, s: 68.9, w: 34, fov: 34 }
			: { t: [-14.1, 12.2, 19.8], az: 31, el: 5, s: 40.4, w: 66, fov: 32 },
	]);
	stop("ask");
	stop("steer");
	const c = tall ? 72 : 60;
	k.push(
		[2.85, { t: [-0.6, 5.2, 19], az: 5, el: 1.5, s: 11, fov: c }],
		[3.2, { t: [-7, 5.4, 8], az: 20, el: 1, s: 12, fov: c }],
		[3.55, { t: [-6.8, 11.5, 7.6], az: 14, el: 11, s: 12, fov: c }],
		[3.82, { t: [-5.4, 16, 9.6], az: -22, el: 10, s: 14, fov: 54 }],
	);
	stop("switch");
	stop("routes");
	k.push([5.95, { t: [-2, 17, 0], az: -122, el: 13, s: tall ? 46 : 27, fov: 38 }]);
	stop("checks");
	k.push([7.17, { t: [2, 17, 0], az: -238, el: 13, s: tall ? 46 : 27, fov: 38 }]);
	stop("arena");
	const m = AT.mark;
	k.push([m - 1, { t: [0, 10, 0], az: -335, el: 62, s: tall ? 130 : 82, fov: 30 }], [m - 0.4, MARK], [m + 0.3, MARK]);
	k.push([m + 0.85, { t: [-10, 8, -3], az: -425, el: 34, s: tall ? 74 : 44, fov: 36 }]);
	stop("memory");
	k.push([11.45, { t: [-6, 6, -6], az: -499, el: 12, s: tall ? 96 : 60, fov: 38 }]);
	stop("ssh");
	k.push([12.75, { t: [6, 8, -6], az: -586, el: 14, s: tall ? 118 : 74, fov: 38 }]);
	stop("climb");
	stop("resume");
	k.push([14.98, { t: [8, 9, 10], az: -672, el: 7, s: tall ? 70 : 44, fov: 36 }]);
	const home = tall
		? { t: [0.6, 27, 26], az: 12 - 720, el: 2.6, s: 80, fov: 34 }
		: { t: [-20, 17.5, 26], az: 17 - 720, el: 2.4, s: 50, w: 76, fov: 34 };
	k.push([AT.install - 0.5, home], [LAST, home]); // home before the install text shows
	return k;
}
export const WIDE = keys(false),
	TALL = keys(true);

// Monotone cubic through the keys, so nothing overshoots into a wall.
const LOG = new Set(["s", "fov"]),
	FIELDS = ["az", "el", "s", "fov"];
const slopes = new WeakMap();
function table(ks, plan, aspect) {
	const had = slopes.get(ks);
	if (had && had.s === plan.s && had.a === aspect) return had;
	const xs = ks.map((k) => k[0]),
		n = xs.length,
		h = xs.map((x, i) => xs[i + 1] - x),
		rows = {};
	const cs = ks.map(([, c]) => ({ ...c, s: c.fit ? plan.s : Math.max(c.s, (c.w ?? 0) / aspect) }));
	const add = (name, ys) => {
		const d = ys.map((y, i) => (ys[i + 1] - y) / h[i]);
		rows[name] = [
			ys,
			ys.map((_, k) => {
				if (k === 0 || k === n - 1) return 0;
				const a = d[k - 1],
					b = d[k];
				if (a * b <= 0) return 0;
				const w1 = 2 * h[k] + h[k - 1],
					w2 = h[k] + 2 * h[k - 1];
				return (w1 + w2) / (w1 / a + w2 / b);
			}),
		];
	};
	for (const f of FIELDS)
		add(
			f,
			cs.map((c) => (LOG.has(f) ? Math.log(c[f]) : c[f])),
		);
	for (const i of [0, 1, 2])
		add(
			i,
			cs.map((c) => c.t[i]),
		);
	add(
		"k",
		cs.map((c) => (c.fit ? 1 : 0)),
	);
	const made = { s: plan.s, a: aspect, xs, h, rows };
	slopes.set(ks, made);
	return made;
}
export function cameraAt(ks, b, plan, aspect = 1.6) {
	const { xs, h, rows } = table(ks, plan, aspect),
		n = xs.length;
	let i = 0;
	while (i < n - 2 && b > xs[i + 1]) i++;
	const t = Math.min(1, Math.max(0, (b - xs[i]) / h[i])),
		t2 = t * t,
		t3 = t2 * t;
	const at = (name) => {
		const [y, m] = rows[name];
		return (
			(2 * t3 - 3 * t2 + 1) * y[i] +
			(t3 - 2 * t2 + t) * h[i] * m[i] +
			(3 * t2 - 2 * t3) * y[i + 1] +
			(t3 - t2) * h[i] * m[i + 1]
		);
	};
	const k = at("k");
	return {
		az: at("az"),
		el: at("el"),
		s: Math.exp(at("s")),
		fov: Math.exp(at("fov")),
		t: [at(0), at(1), at(2)],
		sx: (plan.sx ?? 0) * k,
		sy: (plan.sy ?? 0) * k,
	};
}
export const blend = (a, b, k) => {
	const o = {};
	for (const f of ["az", "el", "sx", "sy"]) o[f] = (a[f] ?? 0) + ((b[f] ?? 0) - (a[f] ?? 0)) * k;
	for (const f of ["s", "fov"]) o[f] = Math.exp(Math.log(a[f]) + (Math.log(b[f]) - Math.log(a[f])) * k);
	o.t = a.t.map((c, i) => c + (b.t[i] - c) * k);
	return o;
};
export const eyeOf = (c) => {
	const d = c.s / 2 / Math.tan((c.fov * D) / 2);
	return [
		c.t[0] + d * Math.sin(c.az * D) * Math.cos(c.el * D),
		c.t[1] + d * Math.sin(c.el * D),
		c.t[2] + d * Math.cos(c.az * D) * Math.cos(c.el * D),
	];
};
