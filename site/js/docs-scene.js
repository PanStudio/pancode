// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// The mark as fifteen pieces of glass on threads: one in the middle and seven mirrored pairs. Seen from the eye they close into
// the exact mark. No library. createScene(canvas, labels) draws whatever poses it is given; docs-home.js decides the poses, and the build draws the same pieces
// flat for a browser without WebGL. By day the glass colours the light that passes through it; at night it gives the light.
const sub = (a, b) => a.map((x, i) => x - b[i]),
	mul = (a, k) => a.map((x) => x * k),
	dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]],
	norm = (a) => mul(a, 1 / (Math.hypot(...a) || 1));
const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
export const mix = (a, b, t) => a + (b - a) * t,
	clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x)),
	smooth = (a, b, x) => {
		const t = clamp((x - a) / (b - a));
		return t * t * (3 - 2 * t);
	};

export const EYE = 14,
	S = 3.3 / 28; // How far the eye stands from the mark, and world units per unit of the mark's 64 unit grid.
const FLOOR = -5.6,
	LIGHT = norm([-0.34, 1, 0.3]);

// The mark, with the numbers of assets/brand/pancode-mark.svg: outline, gradient ends, gradient colours.
const arc = (cx, cy, a0, a1, n = 24) =>
	Array.from({ length: n + 1 }, (_, i) => {
		const a = ((a0 + ((a1 - a0) * i) / n) * Math.PI) / 180;
		return [cx + 14 * Math.cos(a), cy + 14 * Math.sin(a)];
	});
const LEFT = [...arc(18, 46, 90, 180), ...arc(18, 18, 180, 211.35, 12).slice(0, -1), [6.04, 10.72], [30.45, 60]],
	TOP = [
		[9.66, 6.76],
		...arc(18, 18, 233.4, 270, 12).slice(1),
		...arc(46, 18, 270, 306.6, 12).slice(0, -1),
		[54.34, 6.76],
		[46.55, 22.5],
		[17.45, 22.5],
	];
export const FACETS = {
	left: { g: [6, 8, 26, 58], c: ["#0becbb", "#08d4a7"] },
	top: { g: [12, 6, 52, 22], c: ["#07e4b4", "#28c6da"] },
	right: { g: [58, 8, 38, 58], c: ["#28c6da", "#4aa8ff"] },
	point: { g: [32, 26, 32, 56], c: ["#ffa24d", "#f2b106"] },
};

// Straight cuts, each parallel to one of the mark's own edges. A cut keeps the side where the number is negative.
const K = 24.41 / 49.28,
	above = (y) => (p) => p[1] - y,
	below = (y) => (p) => y - p[1],
	leftOf = (x, y) => (p) => p[0] - x + K * (p[1] - y),
	rightOf = (x, y) => (p) => -leftOf(x, y)(p),
	west = (p) => p[0] - 32;
const keep = (poly, f) =>
	poly.flatMap((p, i) => {
		const q = poly[(i + 1) % poly.length],
			a = f(p),
			b = f(q),
			out = a <= 0 ? [p] : [];
		if (a * b < 0) {
			const t = a / (a - b);
			out.push([mix(p[0], q[0], t), mix(p[1], q[1], t)]);
		}
		return out;
	});
const cut = (poly, ...fs) => fs.reduce(keep, poly);
const HALF = [
	["top", cut(TOP, west, above(13))],
	["top", cut(TOP, west, below(13))],
	["left", cut(LEFT, above(28.5))],
	["left", cut(LEFT, below(28.5), above(38.5))],
	["left", cut(LEFT, below(38.5), above(48), leftOf(12, 60))],
	["left", cut(LEFT, below(48), leftOf(12, 60))],
	["left", cut(LEFT, rightOf(12, 60))],
];
const DEPTH = [0.97, 1.08, 0.9, 1.03, 0.93, 1.1, 0.98];
const signed = (p) =>
	p.reduce((s, a, i) => {
		const b = p[(i + 1) % p.length];
		return s + a[0] * b[1] - a[1] * b[0];
	}, 0) / 2;
const centre = (p) => {
	let x = 0,
		y = 0,
		A = 0;
	p.forEach((a, i) => {
		const b = p[(i + 1) % p.length],
			c = a[0] * b[1] - a[1] * b[0];
		A += c;
		x += (a[0] + b[0]) * c;
		y += (a[1] + b[1]) * c;
	});
	return [x / (3 * A), y / (3 * A)];
};
const piece = (step, side, facet, raw, k) => {
	const poly = signed(raw) < 0 ? raw : [...raw].reverse(),
		c = centre(poly),
		xs = poly.map((p) => p[0]),
		ys = poly.map((p) => p[1]);
	return { step, side, facet, poly, c, k, box: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)] };
};
export const PIECES = [
	piece(
		0,
		0,
		"point",
		[
			[19.93, 27.5],
			[44.07, 27.5],
			[32, 51.87],
		],
		0.92,
	),
	...HALF.flatMap(([facet, poly], i) => [
		piece(i + 1, -1, facet, poly, DEPTH[i]),
		piece(
			i + 1,
			1,
			facet === "left" ? "right" : facet,
			poly.map(([x, y]) => [64 - x, y]),
			DEPTH[i],
		),
	]),
];

// Where the pieces hang before they are placed, in grid units from the middle of the stage: x, y, size, turn, tilt. The left side mirrors the right.
export const WIDE = [
	[0, 1.5, 1.06, 0, 0],
	[22.5, -17.5, 1.05, 0.1, 0.03],
	[23, -5, 0.98, -0.14, -0.02],
	[57, -12.5, 1.08, 0.2, 0],
	[41.5, -3.5, 1, -0.12, 0.03],
	[55, 7.5, 0.98, 0.16, -0.03],
	[42, 15, 1.02, -0.16, 0.02],
	[23, 14, 1.02, 0.16, -0.02],
];
export const TALL = [
	[0, 11, 0.9, 0.08, 0],
	[13.2, 27, 1.05, 0.1, 0.03],
	[12.8, 38, 1.02, -0.1, -0.02],
	[21.7, 51.6, 1, 0.16, 0],
	[9.5, 50, 0.98, -0.1, 0.03],
	[9.7, 65.2, 1.02, 0.1, -0.03],
	[20.2, 76, 0.98, -0.12, 0.02],
	[9.6, 81.5, 0.92, 0.14, -0.02],
];

const HEAD = "#version 300 es\nprecision highp float;\n",
	COMMON = `uniform vec3 eye, sky, haze, near, line; uniform float night;
vec3 room(vec3 d){ float h=d.y; return h>0. ? mix(haze,sky,smoothstep(-.02,.42,h)) : mix(haze,near,smoothstep(0.,-.55,h)); }
`;
const SH = {
	bg: [
		"in vec2 p; uniform mat4 inv; out vec3 d; void main(){ gl_Position=vec4(p,1.,1.); vec4 a=inv*vec4(p,1.,1.), b=inv*vec4(p,-1.,1.); d=a.xyz/a.w-b.xyz/b.w; }",
		`${COMMON} in vec3 d; out vec4 o; void main(){ o=vec4(room(normalize(d)),1.); }`,
	],
	pool: [
		"in vec3 p; in vec4 c; uniform mat4 vp; uniform vec2 at; out vec4 vc; out vec3 w; void main(){ w=p+vec3(at.x,0.,at.y); vc=c; gl_Position=vp*vec4(w,1.); }",
		`${COMMON} uniform vec3 clear; uniform vec2 row; in vec4 vc; in vec3 w; out vec4 o; void main(){ float x=gl_FragCoord.x, aside=max(smoothstep(clear.x+60.,clear.x-20.,x),smoothstep(clear.y-60.,clear.y+20.,x)), s=vc.a*vc.a*(3.-2.*vc.a), far=smoothstep(60.,16.,distance(w,eye)); float k=s*far*(1.-aside*clear.z)*(1.-.92*smoothstep(row.y-30.,row.y+10.,gl_FragCoord.y)*smoothstep(row.x+30.,row.x-10.,gl_FragCoord.y));
		o=vec4(night>.5 ? (1.-(1.-vc.rgb)/.496)*k*.34 : mix(vec3(1.),vc.rgb,k),1.); }`,
	],
	thread: [
		"in vec3 p; in vec3 q; in vec4 e; uniform mat4 vp; uniform vec2 res; uniform float wpx; out vec3 w; out vec2 h; void main(){ vec4 a=vp*vec4(p,1.), b=vp*vec4(q,1.); w=mix(p,q,e.x); h=e.zw; vec4 c=mix(a,b,e.x); vec2 d=normalize((b.xy/max(b.w,.01)-a.xy/max(a.w,.01))*res+1e-5); gl_Position=c+vec4(vec2(-d.y,d.x)*e.y*wpx/res*c.w,0.,0.); }",
		`${COMMON} uniform vec4 mark; in vec3 w; in vec2 h; out vec4 o; void main(){ vec2 m=gl_FragCoord.xy; float over=step(mark.x,m.x)*step(m.x,mark.z)*step(m.y,mark.w); float a=(night>.5?.34:.40)*h.y*(1.-h.x*over)*smoothstep(46.,14.,distance(w,eye)); o=vec4(line*a,a); }`,
	],
	glass: [
		"in vec3 p; in vec2 uv; in vec3 n; in vec2 k; uniform mat4 vp, m; out vec2 t; out vec3 w, N; out vec2 e; void main(){ t=uv; e=k; vec4 q=m*vec4(p,1.); w=q.xyz; N=mat3(m)*n; gl_Position=vp*q; }",
		`${COMMON} uniform vec4 g; uniform vec3 ca, cb; uniform float pass, flat1, ink1, hot; uniform sampler2D names; uniform vec4 label, luv; in vec2 t; in vec3 w, N; in vec2 e; out vec4 o;
		void main(){ vec2 gd=g.zw-g.xy; float f=clamp(dot(t-g.xy,gd)/dot(gd,gd),0.,1.); vec3 c=mix(ca,cb,f), v=normalize(eye-w), n=normalize(N); float nv=dot(n,v), loose=1.-flat1; bool rim=e.y>.5, face=!rim&&nv>0.;
		vec3 T=pow(c,vec3(rim ? (nv>0.?1.5:.35) : clamp(1./max(abs(nv),.35),1.,1.9)*.92)); if(!rim&&nv<0.) T=vec3(1.); else if(night>.5) T=vec3(rim?.35:.14);
		float ink=0.; if(face){ vec2 q=(t-label.xy)/label.zw; if(q.x>0.&&q.y>0.&&q.x<1.&&q.y<1.) ink=texture(names,luv.xy+q*luv.zw).a*ink1; }
		if(pass<.5){ o=vec4(face ? mix(T,vec3(0.),flat1) : mix(T,vec3(1.),flat1),1.); o.rgb=mix(o.rgb,vec3(.03,.13,.15),ink*.9); return; }
		vec3 r=reflect(-v,n); float fr=.04+.96*pow(1.-abs(nv),5.), sky=smoothstep(-.1,.8,r.y), bar=smoothstep(.16,.02,abs(fract(r.x*.9+r.y*.5+.2)-.5))*.55+smoothstep(.05,.0,abs(fract(r.x*.9+r.y*.5+.38)-.5))*.35;
		vec3 a=vec3(0.); if(nv>0.||rim) a+=fr*(sky*.55+bar*.5)*vec3(.95,.98,1.); if(face){ a+=c*.05+bar*.10+smoothstep(.045,.0,e.x)*.30+c*hot*.16; } if(rim) a+=c*(nv>0.?.30:.10); a*=loose;
		if(night>.5&&(face||rim)) a=mix(a*.55+c*(rim ? (nv>0.?1.02:.40) : mix(.84,1.,smoothstep(.16,.0,e.x))),vec3(0.),flat1);
		if(face) a+=c*flat1; o=vec4(a*(1.-ink),1.); }`,
	],
};
const mat = (a, b) => {
	const o = new Float32Array(16);
	for (let c = 0; c < 4; c++)
		for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
	return o;
};

export function createScene(canvas, labels) {
	const gl = canvas.getContext("webgl2", { antialias: true, alpha: false, powerPreference: "low-power" });
	if (!gl) return null;
	const P = {};
	for (const [n, src] of Object.entries(SH)) {
		const p = gl.createProgram();
		src.forEach((s, i) => {
			const o = gl.createShader(i ? gl.FRAGMENT_SHADER : gl.VERTEX_SHADER);
			gl.shaderSource(o, HEAD + s);
			gl.compileShader(o);
			if (!gl.getShaderParameter(o, gl.COMPILE_STATUS)) throw new Error(`${n}: ${gl.getShaderInfoLog(o)}`);
			gl.attachShader(p, o);
		});
		gl.linkProgram(p);
		if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
		const u = {};
		for (let i = 0; i < gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS); i++) {
			const a = gl.getActiveUniform(p, i).name;
			u[a] = gl.getUniformLocation(p, a);
		}
		P[n] = { p, u };
	}
	const mesh = (prog, spec, data) => {
		const v = gl.createVertexArray(),
			b = gl.createBuffer(),
			st = spec.reduce((s, a) => s + a[1], 0);
		gl.bindVertexArray(v);
		gl.bindBuffer(gl.ARRAY_BUFFER, b);
		gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(data), gl.STATIC_DRAW);
		let o = 0;
		for (const [n, c] of spec) {
			const l = gl.getAttribLocation(P[prog].p, n);
			if (l >= 0) {
				gl.enableVertexAttribArray(l);
				gl.vertexAttribPointer(l, c, gl.FLOAT, false, st * 4, o * 4);
			}
			o += c;
		}
		return { v, b, n: data.length / st };
	};
	const bg = mesh("bg", [["p", 2]], [-1, -1, 3, -1, -1, 3]),
		threads = mesh(
			"thread",
			[
				["p", 3],
				["q", 3],
				["e", 4],
			],
			[],
		);

	// One piece: its front on the rays from the eye, the same outline further along them, and the rims between. Local to its centre.
	const parts = PIECES.map((s) => {
		const { poly, c, k } = s,
			n = poly.length,
			F = FACETS[s.facet],
			on = ([u, v], z) => [(u - 32) * S * z, (32 - v) * S * z, EYE * (1 - z)],
			A = poly.map((p) => on(p, k)),
			B = poly.map((p) => on(p, k * 1.026)),
			mid = on(c, k),
			d = [],
			put = (p, uv, nn, e) => d.push(...sub(p, mid), ...uv, ...nn, ...e);
		for (let i = 0; i < n; i++) {
			const j = (i + 1) % n,
				ed = sub(A[j], A[i]),
				h = Math.hypot(...cross(ed, sub(mid, A[i]))) / Math.hypot(...ed);
			put(mid, c, [0, 0, 1], [h, 0]);
			put(A[i], poly[i], [0, 0, 1], [0, 0]);
			put(A[j], poly[j], [0, 0, 1], [0, 0]);
			put(on(c, k * 1.026), c, [0, 0, -1], [9, 0]);
			put(B[j], poly[j], [0, 0, -1], [9, 0]);
			put(B[i], poly[i], [0, 0, -1], [9, 0]);
			let nn = norm(cross(ed, sub(B[i], A[i])));
			if (dot(nn, sub(A[i], mid)) < 0) nn = mul(nn, -1);
			for (const [p, uv] of [
				[A[i], poly[i]],
				[B[i], poly[i]],
				[B[j], poly[j]],
				[A[i], poly[i]],
				[B[j], poly[j]],
				[A[j], poly[j]],
			])
				put(p, uv, nn, [0, 1]);
		}
		const gd = [F.g[2] - F.g[0], F.g[3] - F.g[1]],
			t = clamp(((c[0] - F.g[0]) * gd[0] + (c[1] - F.g[1]) * gd[1]) / (gd[0] ** 2 + gd[1] ** 2)),
			ca = hex(F.c[0]),
			cb = hex(F.c[1]),
			col = ca.map((x, i) => mix(x, cb[i], t));
		const top = A.map((a) => sub(a, mid)).sort((a, b) => b[1] - a[1]),
			t0 = top[0],
			t1 = top.find((q) => Math.abs(q[0] - t0[0]) > 0.5 && q[1] > t0[1] - 0.5);
		return {
			g: F.g,
			ca,
			cb,
			mid,
			hang: t1 ? [t0, t1] : [t0],
			mesh: mesh(
				"glass",
				[
					["p", 3],
					["uv", 2],
					["n", 3],
					["k", 2],
				],
				d,
			),
			pool: mesh(
				"pool",
				[
					["p", 3],
					["c", 4],
				],
				pool(
					A,
					col.map((x) => mix(1, x, 0.62)),
				),
			),
		};
	});

	// The names, drawn once into one texture and set in the glass.
	const tex = gl.createTexture(),
		rowH = 64,
		TW = 1024;
	{
		const c = document.createElement("canvas");
		c.width = TW;
		c.height = 512;
		const x = c.getContext("2d");
		x.font = `500 46px ${getComputedStyle(document.documentElement).getPropertyValue("--font-ui") || "sans-serif"}`;
		x.textBaseline = "middle";
		x.fillStyle = "#fff";
		labels.forEach((text, i) => {
			const w = x.measureText(text).width + 8,
				X = (i % 2) * 512,
				Y = (i >> 1) * rowH;
			x.fillText(text, X + 4, Y + rowH / 2 + 3);
			const f = fit(PIECES[i], w / rowH);
			parts[i].label = [f.u - (f.h * w) / rowH / 2, f.v - f.h / 2, (f.h * w) / rowH, f.h];
			parts[i].luv = [X / TW, Y / 512, w / TW, rowH / 512];
		});
		gl.bindTexture(gl.TEXTURE_2D, tex);
		gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, c);
		gl.generateMipmap(gl.TEXTURE_2D);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
		const e = gl.getExtension("EXT_texture_filter_anisotropic");
		if (e) gl.texParameterf(gl.TEXTURE_2D, e.TEXTURE_MAX_ANISOTROPY_EXT, 8);
	}

	let W = 1,
		H = 1,
		dpr = 1,
		light = null;
	return {
		parts,
		// The room in the colours of the page: { sky, haze, near, line } as #rrggbb, and whether it is night.
		theme({ sky, haze, near, line, night }) {
			light = { sky: hex(sky), haze: hex(haze), near: hex(near), line: hex(line), night: night ? 1 : 0 };
		},
		size(w, h, r) {
			W = w;
			H = h;
			dpr = r;
			canvas.width = Math.round(w * r);
			canvas.height = Math.round(h * r);
		},
		// lens: the finished mark in CSS pixels, { u: pixels per grid unit, x, y: its centre }. lean: how far the eye steps aside, in world units.
		// poses[i]: { x, y, s, yaw, pitch, flat, ink, hot, home }: where the piece's centre lands, its size against the finished mark, and its turn.
		// text: where the words are. The floor stays free of colour left of `from`, right of `to`, and between `top` and `bottom`.
		draw(lens, poses, lean = [0, 0], text = { from: 0, to: W, by: 0, top: H, bottom: H, thread: 1 }) {
			const f = (lens.u * EYE) / S,
				pos = [lean[0], lean[1], EYE],
				z = norm(sub(pos, [0, 0, 1])),
				x = norm(cross([0, 1, 0], z)),
				y = cross(z, x),
				n = 0.3,
				far = 120;
			const v = new Float32Array([
					x[0],
					y[0],
					z[0],
					0,
					x[1],
					y[1],
					z[1],
					0,
					x[2],
					y[2],
					z[2],
					0,
					-dot(x, pos),
					-dot(y, pos),
					-dot(z, pos),
					1,
				]),
				p = new Float32Array(16);
			p[0] = (2 * f) / W;
			p[5] = (2 * f) / H;
			p[8] = 1 - (2 * lens.x) / W;
			p[9] = (2 * lens.y) / H - 1;
			p[10] = -(far + n) / (far - n);
			p[11] = -1;
			p[14] = (-2 * far * n) / (far - n);
			const vp = mat(p, v);
			const pi = new Float32Array(16);
			pi[0] = 1 / p[0];
			pi[5] = 1 / p[5];
			pi[12] = p[8] / p[0];
			pi[13] = p[9] / p[5];
			pi[14] = -1;
			pi[11] = 1 / p[14];
			pi[15] = p[10] / p[14];
			const inv = mat(new Float32Array([...x, 0, ...y, 0, ...z, 0, ...pos, 1]), pi);
			const set = parts.map((s, i) => {
				const o = poses[i],
					d = (PIECES[i].k * EYE) / o.s,
					c = [((o.x - lens.x) * d) / f, ((lens.y - o.y) * d) / f, EYE - d],
					a = Math.cos(o.yaw),
					b = Math.sin(o.yaw),
					q = Math.cos(o.pitch),
					r = Math.sin(o.pitch),
					m = new Float32Array([a, 0, -b, 0, b * r, q, a * r, 0, b * q, -r, a * q, 0, ...c, 1]);
				return {
					s,
					i,
					o,
					d,
					c,
					m,
					on: ([X, Y, Z]) => [
						m[0] * X + m[4] * Y + m[8] * Z + c[0],
						m[1] * X + m[5] * Y + m[9] * Z + c[1],
						m[2] * X + m[6] * Y + m[10] * Z + c[2],
					],
				};
			});
			gl.viewport(0, 0, canvas.width, canvas.height);
			const use = (name) => {
					const { p: pr, u } = P[name];
					gl.useProgram(pr);
					if (u.vp) gl.uniformMatrix4fv(u.vp, false, vp);
					if (u.eye) gl.uniform3fv(u.eye, pos);
					for (const k of ["sky", "haze", "near", "line"]) if (u[k]) gl.uniform3fv(u[k], light[k]);
					if (u.night) gl.uniform1f(u.night, light.night);
					return u;
				},
				go = (m) => {
					gl.bindVertexArray(m.v);
					gl.drawArrays(gl.TRIANGLES, 0, m.n);
				};
			gl.disable(gl.BLEND);
			let u = use("bg");
			gl.uniformMatrix4fv(u.inv, false, inv);
			go(bg);
			gl.enable(gl.BLEND);
			gl.blendFunc(light.night ? gl.ONE : gl.ZERO, light.night ? gl.ONE : gl.SRC_COLOR);
			u = use("pool");
			gl.uniform3f(u.clear, text.from * dpr, text.to * dpr, text.by);
			gl.uniform2f(u.row, (H - text.top) * dpr, (H - text.bottom) * dpr);
			for (const { s, c } of set) {
				const mv = sub(c, s.mid),
					t = mv[1] / LIGHT[1];
				gl.uniform2f(u.at, mv[0] - LIGHT[0] * t, mv[2] - LIGHT[2] * t);
				go(s.pool);
			}
			const lines = set.flatMap(({ s, o, on }) =>
				s.hang.flatMap((h) => {
					const a = on(h),
						b = [a[0], 26, a[2]];
					return [
						[0, -1],
						[0, 1],
						[1, 1],
						[0, -1],
						[1, 1],
						[1, -1],
					].flatMap((e) => [...a, ...b, ...e, o.home ?? 0, text.thread]);
				}),
			);
			gl.bindVertexArray(threads.v);
			gl.bindBuffer(gl.ARRAY_BUFFER, threads.b);
			gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(lines), gl.DYNAMIC_DRAW);
			threads.n = lines.length / 10;
			gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
			u = use("thread");
			gl.uniform2f(u.res, canvas.width, canvas.height);
			gl.uniform1f(u.wpx, Math.max(1, dpr * 0.8));
			gl.uniform4f(
				u.mark,
				(lens.x - 28.2 * lens.u) * dpr,
				0,
				(lens.x + 28.2 * lens.u) * dpr,
				(H - lens.y + 28.2 * lens.u) * dpr,
			);
			go(threads);
			u = use("glass");
			gl.bindTexture(gl.TEXTURE_2D, tex);
			gl.uniform1i(u.names, 0);
			for (const { s, o, m } of [...set].sort((a, b) => b.d - a.d)) {
				gl.uniformMatrix4fv(u.m, false, m);
				gl.uniform4fv(u.g, s.g);
				gl.uniform3fv(u.ca, s.ca);
				gl.uniform3fv(u.cb, s.cb);
				gl.uniform4fv(u.label, s.label ?? [0, 0, 1, 1]);
				gl.uniform4fv(u.luv, s.luv ?? [0, 0, 0, 0]);
				gl.uniform1f(u.flat1, o.flat);
				gl.uniform1f(u.ink1, o.ink);
				gl.uniform1f(u.hot, o.hot ?? 0);
				for (const a of [0, 1]) {
					gl.blendFunc(a ? gl.ONE : gl.ZERO, a ? gl.ONE : gl.SRC_COLOR);
					gl.uniform1f(u.pass, a);
					go(s.mesh);
				}
			}
			gl.bindVertexArray(null);
			// Where each outline landed on screen, for the links that lie over the pieces.
			return set.map(({ i, on, s }) =>
				PIECES[i].poly.map((q) => {
					const w = on(sub([(q[0] - 32) * S * PIECES[i].k, (32 - q[1]) * S * PIECES[i].k, EYE * (1 - PIECES[i].k)], s.mid)),
						c = [0, 1, 3].map((r) => vp[r] * w[0] + vp[r + 4] * w[1] + vp[r + 8] * w[2] + vp[r + 12]);
					return [((c[0] / c[2] + 1) * W) / 2, ((1 - c[1] / c[2]) * H) / 2];
				}),
			);
		},
	};
}
// A line of text of one common height, set where the piece has the most room for it; smaller only when it does not fit.
export function fit({ poly, c }, r) {
	const inside = (p, m) =>
		poly.every((a, i) => {
			const b = poly[(i + 1) % poly.length],
				l = Math.hypot(b[0] - a[0], b[1] - a[1]);
			return ((b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0])) / l < -m;
		});
	for (let h = 2.55; h > 1; h -= 0.1) {
		let best = null;
		for (let i = -8; i <= 8; i++)
			for (let j = -10; j <= 10; j++) {
				const u = c[0] + i * 0.5,
					v = c[1] + j * 0.8,
					w = (h * r) / 2,
					q = h * 0.34,
					ok = [
						[u - w, v - q],
						[u + w, v - q],
						[u + w, v + q],
						[u - w, v + q],
					].every((p) => inside(p, 0.8)),
					cost = Math.abs(i) + Math.abs(j);
				if (ok && (!best || cost < best.cost)) best = { h, u, v, cost };
			}
		if (best) return best;
	}
	return { h: 1, u: c[0], v: c[1] };
}
// Light through one piece on the floor: the outline carried along the light, softer the higher the piece hangs.
function pool(pts, col) {
	const out = [],
		f = pts.map((p) => {
			const t = (p[1] - FLOOR) / LIGHT[1];
			return [p[0] - LIGHT[0] * t, p[2] - LIGHT[2] * t];
		}),
		blur = 0.1 + (pts.reduce((s, p) => s + p[1] - FLOOR, 0) / pts.length) * 0.085,
		cx = f.reduce((s, p) => s + p[0], 0) / f.length,
		cz = f.reduce((s, p) => s + p[1], 0) / f.length,
		L = signed(f) > 0 ? f : [...f].reverse(),
		n = L.length,
		v = (x, z, k) => out.push(x, FLOOR, z, ...col.map((c) => mix(1, c, 0.8)), k);
	const nrm = L.map((p, i) => {
			const q = L[(i + 1) % n],
				d = [q[0] - p[0], q[1] - p[1]],
				l = Math.hypot(...d) || 1;
			return [d[1] / l, -d[0] / l];
		}),
		at = (i, k) => {
			const p = L[i],
				m = [nrm[i][0] + nrm[(i + n - 1) % n][0], nrm[i][1] + nrm[(i + n - 1) % n][1]],
				l = Math.hypot(...m) || 1,
				r = k > 0 ? blur : -Math.min(blur, Math.hypot(p[0] - cx, p[1] - cz) * 0.55);
			return [p[0] + (m[0] / l) * r, p[1] + (m[1] / l) * r];
		};
	for (let i = 0; i < n; i++) {
		const j = (i + 1) % n,
			a = at(i, -1),
			b = at(j, -1),
			A = at(i, 1),
			B = at(j, 1);
		v(cx, cz, 1);
		v(...a, 1);
		v(...b, 1);
		v(...a, 1);
		v(...A, 0);
		v(...B, 0);
		v(...a, 1);
		v(...B, 0);
		v(...b, 1);
	}
	return out;
}
